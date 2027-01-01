// Camera registration and scan runtime: runs the registration flow (`output/camera/register.ts`)
// and scan sweep (`output/camera/scan.ts`) against the real rig - the HP-GL head through the one
// `HeadHold` per port (shared with the machine tab's Go-to-fiducial, so two holds never fight over
// the head), frames over HTTP, marks/undistortion via WASM - and keeps the measured page -> machine
// affine (until one cutting job consumes it) plus the latest stitched scan image for the workplace
// preview. Rig settings (mode, URL, calibration, per-machine lens distortion, scan area, soft limit,
// last marks) live in `cameraRig`; this store is never persisted. Every head move sets `headAway`,
// which locks plotting until the head is home again; the plot session also refuses while a run is
// busy, and these actions refuse while it plots.
import { create } from 'zustand'
import { withOffset } from '../core/registration'
import type { MachineProfile } from '../core/types'
import { affineStrain, findMarks, frameDiff, undistortRgba, type Affine, type Pt } from '../core/wasm/registration'
import { captureFrame, type Frame } from '../output/camera/capture'
import { calibrateCamera, FEED_LIMIT_MM, findSquare, plausibleCam, registerSheet, RegistrationError, settle, type RigIO, type Seen } from '../output/camera/register'
import { calibrateLens as runCalibrateLens, scanSweep, type Stitcher } from '../output/camera/scan'
import { HeadHold } from '../output/hpgl/headHold'
import type { FlowLineTransport } from '../output/serial/transport'
import { hasLensDistortion, lensFor, useCameraRig, type CameraRig, type LensDistortion } from './cameraRig'
import { useDoc } from './document'
import { usePlotSession } from './plotSession'
import { currentHpgl, useSerial } from './serial'

export type RegPhase = 'idle' | 'busy' | 'ready' | 'error'

export interface ScanImage {
  canvas: HTMLCanvasElement
  x: number
  y: number
  width: number
  height: number
  /** Bumped after each stitched tile so Konva refreshes the image layer in real time. */
  version: number
}

interface RegistrationStore {
  phase: RegPhase
  affine: Affine | null
  /** Live status (where the head goes), then the outcome or error. English. */
  message: string | null
  /** Steps of the running / last action, oldest first. */
  log: string[]
  /** Where the head was last sent (machine mm); null = at the origin. The cutter reports nothing. */
  head: Pt | null
  /** Marks measured by the running / last action. */
  found: Seen[]
  /** Series drift; cutting asks for confirmation first. */
  warning: string | null
  /** Object URL of the latest frame (the previous one is revoked). */
  frameUrl: string | null
  /** Most recent stitched workplace scan image, or null. */
  scanImage: ScanImage | null
  /** Progress while sweeping scan tiles, or null when idle. */
  scanProgress: { done: number; total: number } | null
  /** Find and measure the sheet's marks; stores them as the rig's last marks/affine. */
  measure(): Promise<void>
  /** Camera px -> mm calibration at the current head position. */
  calibrate(): Promise<void>
  /** Probe the square mark across the FOV to fit radial lens distortion + camera matrix. */
  calibrateLens(): Promise<void>
  /** Re-render the last captured raw frame with updated lens distortion (no network fetch). */
  previewLens(lens: LensDistortion): void
  /** Sweep and stitch the configured scan area onto the workplace preview. */
  scan(): Promise<void>
  /** Clear the stitched scan overlay from the workplace preview. */
  clearScan(): void
  jog(dx: number, dy: number): Promise<void>
  /** Move the head to absolute machine mm. */
  goTo(p: Pt): Promise<void>
  /** Fetch one frame, nothing else. */
  snapshot(): Promise<void>
  home(): Promise<void>
  /** Abort the running action; the head goes home. */
  cancel(): void
  /** A cutting job used the registration up. */
  consume(): void
}

/** The cut's page -> machine map: the registration plus the knife offset (or origin flip + knife
 *  offset in Scan mode so cuts align with the scanned image). Manual mode = plain plot. */
export function cutMap(
  rig: Pick<CameraRig, 'mode' | 'knifeOffset'>,
  affine: Affine | null,
  profile?: Pick<MachineProfile, 'origin' | 'bed'>,
): { map: Affine | null; error: string | null } {
  if (rig.mode === 'manual') return { map: null, error: null }
  if (rig.mode === 'scan') {
    const { x: ox, y: oy } = rig.knifeOffset
    if (ox === 0 && oy === 0) return { map: null, error: null }
    if (profile?.origin === 'bottom-left') {
      return { map: [1, 0, ox, 0, -1, profile.bed.height + oy], error: null }
    }
    return { map: [1, 0, ox, 0, 1, oy], error: null }
  }
  if (!affine) return { map: null, error: 'Measure the sheet first.' }
  return { map: withOffset(affine, rig.knifeOffset), error: null }
}

const ORIGIN: Pt = { x: 0, y: 0 }
let hold: HeadHold | null = null
let holdLink: FlowLineTransport | null = null
let holdLimit: number | null = null
/** The running action's; replaced per action. */
let abort = new AbortController()
/** Last raw (un-undistorted) frame for instant live preview updates when tweaking lens sliders. */
let lastRawFrame: Frame | null = null
let previewSeq = 0

/** The port's one head hold, rebuilt when the port or the soft limit changed. The limit guards
 *  the camera bracket, so it applies in both registration and scan modes. */
export function headHold(): HeadHold {
  const link = currentHpgl()
  const { profile } = useDoc.getState()
  // Plain Error, not RegistrationError: registerSheet's fast path would swallow it and search on.
  if (!link || profile.kind !== 'hpgl') throw new Error('Connect the HP-GL cutter first.')
  const rig = useCameraRig.getState()
  const limit = rig.mode !== 'manual' ? rig.softLimitMm : null
  if (hold && link === holdLink && limit === holdLimit) return hold
  hold?.stop()
  if (link !== holdLink) link.onDisconnect(() => linkGone(link))
  hold = new HeadHold(link, profile, limit)
  holdLink = link
  holdLimit = limit
  return hold
}

/** A hold never outlives its port. */
function linkGone(link: FlowLineTransport) {
  if (link !== holdLink) return
  hold?.stop()
  hold = null
  holdLink = null
  useRegistration.setState({ head: null })
  if (useRegistration.getState().phase !== 'busy') return
  const gone = new Error('The plotter disconnected.')
  abort.abort(gone)
  useRegistration.setState({ phase: 'error', message: gone.message })
}

/** Head to the origin, hold released. Never throws: a dead port can't take the command, and the
 *  cutter drives home on silence anyway. */
export async function goHome(): Promise<void> {
  if (!currentHpgl()) return
  try {
    await headHold().home()
  } catch {
    hold?.stop()
  }
  useSerial.getState().setHeadAway(false)
  useRegistration.setState({ head: null })
}

function activeLens(): LensDistortion {
  return lensFor(useCameraRig.getState(), useDoc.getState().profile.id)
}

function applyLens(raw: Frame, lens: LensDistortion): Frame {
  if (!hasLensDistortion(lens)) return raw
  const rgba = undistortRgba(raw.rgba, raw.width, raw.height, lens.k1, lens.k2)
  return { ...raw, rgba }
}

function showFrameUrl(url: string) {
  const prev = useRegistration.getState().frameUrl
  if (prev) URL.revokeObjectURL(prev)
  useRegistration.setState({ frameUrl: url })
}

function showFrame(raw: Frame, lens = activeLens()) {
  if (typeof URL.createObjectURL !== 'function') return
  if (!hasLensDistortion(lens)) {
    showFrameUrl(URL.createObjectURL(raw.blob))
    return
  }
  renderCorrectedPreview(raw, lens)
}

function renderCorrectedPreview(raw: Frame, lens: LensDistortion) {
  if (typeof URL.createObjectURL !== 'function' || typeof document === 'undefined') return
  const seq = ++previewSeq
  const rgba = undistortRgba(raw.rgba, raw.width, raw.height, lens.k1, lens.k2)
  const canvas = document.createElement('canvas')
  canvas.width = raw.width
  canvas.height = raw.height
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), raw.width, raw.height), 0, 0)
  canvas.toBlob((blob) => {
    if (!blob || seq !== previewSeq) return
    showFrameUrl(URL.createObjectURL(blob))
  }, 'image/jpeg', 0.9)
}

function stitchToCanvas(stitcher: Stitcher, existing?: HTMLCanvasElement): HTMLCanvasElement {
  const canvas =
    existing && existing.width === stitcher.width && existing.height === stitcher.height
      ? existing
      : document.createElement('canvas')
  if (canvas.width !== stitcher.width || canvas.height !== stitcher.height) {
    canvas.width = stitcher.width
    canvas.height = stitcher.height
  }
  const ctx = canvas.getContext('2d')
  if (ctx) {
    ctx.putImageData(new ImageData(new Uint8ClampedArray(stitcher.rgba), stitcher.width, stitcher.height), 0, 0)
  }
  return canvas
}

function rigIO(signal: AbortSignal): RigIO {
  const captureRaw = async (): Promise<Frame> => {
    const f = await captureFrame(useCameraRig.getState().url)
    lastRawFrame = f
    showFrame(f)
    return f
  }
  return {
    at: () => hold?.at ?? null,
    moveTo: async (p) => {
      signal.throwIfAborted()
      useRegistration.setState({ message: `Moving to (${p.x.toFixed(1)}, ${p.y.toFixed(1)})…` })
      await headHold().moveTo(p)
      signal.throwIfAborted() // cancel's home() superseded this move
      useRegistration.setState({ head: p })
      useSerial.getState().setHeadAway(true)
    },
    captureRaw,
    capture: async () => applyLens(await captureRaw(), activeLens()),
    found: (m) => useRegistration.setState((s) => ({ found: [...s.found, m] })),
    detect: (f, mmPerPx) => findMarks(f.rgba, f.width, f.height, mmPerPx),
    diff: (a, b) => frameDiff(a.rgba, b.rgba),
    sleep: (ms) =>
      new Promise((resolve, reject) => {
        signal.throwIfAborted()
        const stop = () => {
          clearTimeout(t)
          reject(signal.reason)
        }
        const t = setTimeout(() => {
          signal.removeEventListener('abort', stop)
          resolve()
        }, ms)
        signal.addEventListener('abort', stop, { once: true })
      }),
  }
}

export const useRegistration = create<RegistrationStore>((set, get) => {
  /** One action at a time, never during a plot: busy while it runs, its outcome as the message. */
  const act = async (work: (io: RigIO) => Promise<string | null>) => {
    if (get().phase === 'busy' || usePlotSession.getState().phase !== 'idle') return
    const ctl = (abort = new AbortController())
    set({ phase: 'busy', message: null, log: [], found: [], scanProgress: null })
    try {
      const message = await work(rigIO(ctl.signal))
      set({ phase: get().affine ? 'ready' : 'idle', message, scanProgress: null })
    } catch (e) {
      const err = ctl.signal.aborted ? ctl.signal.reason : e
      set({
        phase: 'error',
        message: `Failed: ${err instanceof Error ? err.message : String(err)}`,
        scanProgress: null,
      })
    }
  }

  const note = (m: string) => set({ log: [...get().log, m] })
  const moveHead = (target: (from: Pt) => Pt) =>
    act(async (io) => {
      const from = io.at() ?? ORIGIN
      const to = target(from)
      // Below the carriage origin the head hits the frame. Only moves further out are refused - a
      // head already out there can come back. The feed may run behind its origin.
      if (to.y < 0 && to.y < from.y) {
        throw new RegistrationError(`Y ${to.y.toFixed(1)} is below the origin - the head would hit the frame.`)
      }
      if (to.x > FEED_LIMIT_MM && to.x > from.x) {
        throw new RegistrationError(`X ${to.x.toFixed(1)} is past the feed limit (${FEED_LIMIT_MM} mm) - the mat would leave the rollers.`)
      }
      await io.moveTo(to)
      await settle(io, Math.hypot(to.x - from.x, to.y - from.y)) // the frame once the head is still
      return null
    })

  // The head stays on the square - a measure right after starts from that mark.
  const calibrateHere = async (io: RigIO) => {
    const at = await findSquare(io, io.at() ?? ORIGIN, useCameraRig.getState().softLimitMm, note)
    const cam = await calibrateCamera(io, at)
    useCameraRig.getState().patch({ cam })
    const s = Math.sqrt(Math.abs(cam.m[0] * cam.m[3] - cam.m[1] * cam.m[2]))
    return `Camera calibrated: ${s.toFixed(3)} mm/px, view ${(cam.w * s).toFixed(0)} x ${(cam.h * s).toFixed(0)} mm.`
  }

  const measure = () =>
    act(async (io) => {
      set({ affine: null, warning: null })
      try {
        const { cam } = useCameraRig.getState()
        const f = cam && plausibleCam(cam) ? await io.capture() : null
        if (!cam || !f || f.width !== cam.w || f.height !== cam.h) note(await calibrateHere(io))
        const r = await registerSheet(io, useCameraRig.getState(), note)
        useCameraRig.getState().patch({ lastMarks: r.marks, lastAffine: r.affine })
        set({ affine: r.affine, warning: r.warning })
        const s = affineStrain(r.affine)
        return `Sheet measured: rotated ${s.rotDeg.toFixed(2)} deg, scale ${s.sx.toFixed(4)} x ${s.sy.toFixed(4)}. Swap the camera for the knife, then cut.`
      } finally {
        // The operator swaps camera for knife at the origin; home also unblocks plotting.
        await goHome()
      }
    })

  const calibrateLens = () =>
    act(async (io) => {
      const rig = useCameraRig.getState()
      const profileId = useDoc.getState().profile.id
      const at = await findSquare(io, io.at() ?? ORIGIN, rig.softLimitMm, note)
      let cam = rig.cam
      if (!cam || !plausibleCam(cam)) {
        cam = await calibrateCamera(io, at)
      }
      const fit = await runCalibrateLens(io, at, cam, rig.softLimitMm, note)
      useCameraRig.getState().patch({
        cam: fit.cam,
        distortionByMachine: { ...useCameraRig.getState().distortionByMachine, [profileId]: fit.lens },
      })
      if (lastRawFrame) showFrame(lastRawFrame, fit.lens)
      return `Lens calibrated: k1=${fit.lens.k1.toFixed(3)}, k2=${fit.lens.k2.toFixed(3)} (RMS ${fit.rmsMm.toFixed(2)} mm).`
    })

  const scan = () =>
    act(async (io) => {
      const rig = useCameraRig.getState()
      const profile = useDoc.getState().profile
      if (!rig.cam || !plausibleCam(rig.cam)) throw new RegistrationError('Calibrate the camera first.')
      const area = { ...rig.scanArea }
      const lens = lensFor(rig, profile.id)
      let canvas: HTMLCanvasElement | undefined
      let version = 0
      try {
        const stitcher = await scanSweep(
          io,
          area,
          rig.cam,
          lens,
          profile,
          rig.softLimitMm,
          (st, done, total) => {
            if (typeof document !== 'undefined') {
              canvas = stitchToCanvas(st, canvas)
              version += 1
              set({
                scanImage: { canvas, x: area.x, y: area.y, width: area.width, height: area.height, version },
                scanProgress: { done, total },
              })
            } else {
              set({ scanProgress: { done, total } })
            }
          },
          note,
        )
        return `Scan complete: ${stitcher.width} x ${stitcher.height} px (${area.width} x ${area.height} mm).`
      } finally {
        await goHome()
      }
    })

  return {
    phase: 'idle',
    affine: null,
    message: null,
    log: [],
    head: null,
    found: [],
    warning: null,
    frameUrl: null,
    scanImage: null,
    scanProgress: null,

    measure,

    calibrate: () => act(calibrateHere),

    calibrateLens,

    previewLens: (lens) => {
      if (lastRawFrame) showFrame(lastRawFrame, lens)
    },

    scan,

    clearScan: () => set({ scanImage: null }),

    jog: (dx, dy) => moveHead((from) => ({ x: from.x + dx, y: from.y + dy })),

    goTo: (p) => moveHead(() => p),

    snapshot: () =>
      act(async (io) => {
        await io.capture()
        return null
      }),

    home: () =>
      act(async () => {
        await goHome()
        return null
      }),

    cancel: () => {
      if (usePlotSession.getState().phase !== 'idle') return // home would cut into the plot
      abort.abort(new RegistrationError('Cancelled.'))
      void goHome()
    },

    consume: () => set({ affine: null, warning: null, phase: 'idle', message: null, log: [] }),
  }
})
