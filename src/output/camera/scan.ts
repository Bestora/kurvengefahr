// Camera scan mode: lens-distortion fitting, serpentine sweep planning, and feather-blended tile
// stitching in page space. Pure TS (pixel undistortion itself lives in Rust WASM `undistort_rgba`).
import { toMachine } from '../../core/pipeline/toMachine'
import type { MachineProfile } from '../../core/types'
import { undistortRgba, type CamMatrix, type Pt } from '../../core/wasm/registration'
import type { CamCal, LensDistortion, ScanArea } from '../../store/cameraRig'
import { beyondSoftLimit, CARRIAGE_AXIS } from '../hpgl/softLimit'
import type { Frame } from './capture'
import { FEED_LIMIT_MM, RegistrationError, plausibleCam, settle, type RigIO } from './register'

/** Longest dimension of the stitched workplace scan image in px (caps memory to <= ~32 MB). */
export const MAX_STITCH_DIM = 2048

const mmPerPx = (m: CamMatrix) => Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]))

function invert2x2(m: CamMatrix): CamMatrix | null {
  const [a, b, c, d] = m
  const det = a * d - b * c
  if (Math.abs(det) < 1e-12) return null
  return [d / det, -b / det, -c / det, a / det]
}

/** Map an undistorted pixel coordinate to the corresponding raw (distorted) pixel coordinate.
 *  Uses half-diagonal normalization (`r <= 1` everywhere, matching `crate/src/registration.rs::undistort_rgba`). */
export function distortPoint(p: Pt, w: number, h: number, lens: LensDistortion): Pt {
  const cx = w * 0.5
  const cy = h * 0.5
  const rNorm = Math.hypot(w, h) * 0.5
  const xn = (p.x - cx) / rNorm
  const yn = (p.y - cy) / rNorm
  const r2 = xn * xn + yn * yn
  const factor = 1 + (lens.k1 + lens.k2 * r2) * r2
  return { x: cx + xn * factor * rNorm, y: cy + yn * factor * rNorm }
}

/** Invert radial distortion for a single detected raw pixel coordinate (Newton iterations). */
export function undistortPoint(raw: Pt, w: number, h: number, lens: LensDistortion): Pt {
  if (Math.abs(lens.k1) < 1e-12 && Math.abs(lens.k2) < 1e-12) return raw
  const cx = w * 0.5
  const cy = h * 0.5
  const rNorm = Math.hypot(w, h) * 0.5
  const xd = (raw.x - cx) / rNorm
  const yd = (raw.y - cy) / rNorm
  const rd = Math.hypot(xd, yd)
  if (rd < 1e-12) return raw
  let ru = rd
  for (let i = 0; i < 10; i++) {
    const r2 = ru * ru
    const f = ru * (1 + (lens.k1 + lens.k2 * r2) * r2) - rd
    const df = 1 + (3 * lens.k1 + 5 * lens.k2 * r2) * r2
    if (Math.abs(df) < 1e-9) break
    ru -= f / df
    if (ru < 0) ru = 0
  }
  const scale = ru / rd
  return { x: cx + xd * scale * rNorm, y: cy + yd * scale * rNorm }
}

/** Fit least-squares 2x2 matrix `J` mapping `du[i] -> dh[i]`; returns null when degenerate. */
function fitCameraLeastSquares(du: Pt[], dh: Pt[]): CamMatrix | null {
  let uxx = 0
  let uxy = 0
  let uyy = 0
  let hxu = 0
  let hxv = 0
  let hyu = 0
  let hyv = 0
  for (let i = 0; i < du.length; i++) {
    const { x: u, y: v } = du[i]
    const { x: hx, y: hy } = dh[i]
    uxx += u * u
    uxy += u * v
    uyy += v * v
    hxu += hx * u
    hxv += hx * v
    hyu += hy * u
    hyv += hy * v
  }
  const det = uxx * uyy - uxy * uxy
  if (Math.abs(det) < 1e-12) return null
  const inv00 = uyy / det
  const inv01 = -uxy / det
  const inv11 = uxx / det
  return [
    hxu * inv00 + hxv * inv01,
    hxu * inv01 + hxv * inv11,
    hyu * inv00 + hyv * inv01,
    hyu * inv01 + hyv * inv11,
  ]
}

export interface DistortionSample {
  /** Raw (distorted) pixel coordinate of the square mark. */
  raw: Pt
  /** Head displacement relative to the center shot, in machine mm. */
  delta: Pt
}

export interface LensFitResult {
  lens: LensDistortion
  cam: CamCal
  rmsMm: number
}

/** Fit radial distortion `(k1, k2)` and camera matrix `J` from shots of the same mark moved across
 *  the field of view. Uses the center sample as anchor: `J · (u_center - u_i) ≈ delta_i`. */
export function fitLensDistortion(samples: DistortionSample[], w: number, h: number): LensFitResult | null {
  if (samples.length < 5) return null
  const center = samples[0]

  const evalLens = (lens: LensDistortion): { cam: CamCal; rmsMm: number } | null => {
    const u0 = undistortPoint(center.raw, w, h, lens)
    const du: Pt[] = []
    const dh: Pt[] = []
    for (let i = 1; i < samples.length; i++) {
      const ui = undistortPoint(samples[i].raw, w, h, lens)
      du.push({ x: u0.x - ui.x, y: u0.y - ui.y })
      dh.push({ x: samples[i].delta.x - center.delta.x, y: samples[i].delta.y - center.delta.y })
    }
    const m = fitCameraLeastSquares(du, dh)
    if (!m) return null
    const cal: CamCal = { m, w, h }
    if (!plausibleCam(cal)) return null
    let err2 = 0
    for (let i = 0; i < du.length; i++) {
      const px = m[0] * du[i].x + m[1] * du[i].y - dh[i].x
      const py = m[2] * du[i].x + m[3] * du[i].y - dh[i].y
      err2 += px * px + py * py
    }
    return { cam: cal, rmsMm: Math.sqrt(err2 / du.length) }
  }

  let bestLens: LensDistortion = { k1: 0, k2: 0 }
  let best = evalLens(bestLens)
  if (!best) return null

  // Fit 1-parameter radial k1 (k2 = 0) inside the monotonic range for half-diagonal r <= 1:
  // with k2 = 0, d/dr(r * (1 + k1 * r^2)) = 1 + 3*k1*r^2 > 0 everywhere when k1 > -1/3.
  const K1_MIN = -0.33
  const K1_MAX = 0.5
  for (let k1 = K1_MIN; k1 <= K1_MAX + 1e-9; k1 += 0.02) {
    const l = { k1, k2: 0 }
    const res = evalLens(l)
    if (res && res.rmsMm < best.rmsMm) {
      best = res
      bestLens = l
    }
  }
  for (const step of [0.01, 0.0025, 0.0005]) {
    for (let iter = 0; iter < 12; iter++) {
      let improved = false
      for (const dk of [-step, step]) {
        const candK1 = { k1: Math.max(K1_MIN, Math.min(K1_MAX, bestLens.k1 + dk)), k2: 0 }
        const r1 = evalLens(candK1)
        if (r1 && r1.rmsMm < best.rmsMm - 1e-9) {
          best = r1
          bestLens = candK1
          improved = true
        }
      }
      if (!improved) break
    }
  }

  return {
    lens: {
      k1: Math.round(bestLens.k1 * 10000) / 10000,
      k2: Math.round(bestLens.k2 * 10000) / 10000,
    },
    cam: best.cam,
    rmsMm: best.rmsMm,
  }
}

/** Auto-calibrate lens distortion + camera matrix by moving the square mark across the FOV. */
export async function calibrateLens(
  io: RigIO,
  start: Pt,
  cam: CamCal,
  limitMm: number,
  onStatus: (msg: string) => void,
): Promise<LensFitResult> {
  if (!plausibleCam(cam)) throw new RegistrationError('Calibrate the camera first.')
  const captureRaw = io.captureRaw ?? io.capture
  const scale = mmPerPx(cam.m)
  const fovShort = Math.min(cam.w, cam.h) * scale
  // Keep the 6 mm square wholly inside the frame near the edges of the FOV.
  const reach = Math.max(2.5, Math.min(6, (fovShort - 8) * 0.45))
  const diag = reach * 0.72
  const offsets: Pt[] = [
    { x: 0, y: 0 },
    { x: reach, y: 0 },
    { x: -reach, y: 0 },
    { x: 0, y: reach },
    { x: 0, y: -reach },
    { x: diag, y: diag },
    { x: diag, y: -diag },
    { x: -diag, y: diag },
    { x: -diag, y: -diag },
  ]

  const samples: DistortionSample[] = []
  let from = io.at() ?? { x: 0, y: 0 }
  for (let i = 0; i < offsets.length; i++) {
    const d = offsets[i]
    const target = { x: start.x + d.x, y: start.y + d.y }
    const carriage = CARRIAGE_AXIS === 'y' ? target.y : target.x
    const feed = CARRIAGE_AXIS === 'y' ? target.x : target.y
    if (carriage < 0 || feed > FEED_LIMIT_MM || beyondSoftLimit(target, limitMm)) {
      if (i === 0) throw new RegistrationError('The square mark is outside the reachable area.')
      onStatus(`Skipping sample ${i + 1}: out of reach.`)
      continue
    }
    onStatus(`Lens sample ${i + 1} of ${offsets.length} at (${target.x.toFixed(1)}, ${target.y.toFixed(1)})…`)
    await io.moveTo(target)
    await settle(io, Math.hypot(target.x - from.x, target.y - from.y))
    from = target
    const rawFrame = await captureRaw()
    if (rawFrame.width !== cam.w || rawFrame.height !== cam.h) {
      throw new RegistrationError('Camera resolution changed — calibrate the camera again.')
    }
    const sq = io
      .detect(rawFrame, 0)
      .filter((m) => m.kind === 'square')
      .reduce<{ x: number; y: number } | null>((best, m) => {
        const r = Math.hypot(m.x - rawFrame.width / 2, m.y - rawFrame.height / 2)
        if (!best) return m
        const br = Math.hypot(best.x - rawFrame.width / 2, best.y - rawFrame.height / 2)
        return r <= br ? m : best
      }, null)
    if (!sq) {
      if (i === 0) throw new RegistrationError('No square mark under the camera — jog over the square first.')
      onStatus(`Skipping sample ${i + 1}: square not visible.`)
      continue
    }
    samples.push({ raw: { x: sq.x, y: sq.y }, delta: d })
  }

  const fit = fitLensDistortion(samples, cam.w, cam.h)
  if (!fit) {
    throw new RegistrationError('Could not fit lens distortion — ensure at least 5 samples see the square.')
  }
  return fit
}

export interface ScanTile {
  /** Center of the tile in page mm. */
  page: Pt
  /** Center of the tile in machine mm. */
  machine: Pt
  row: number
  col: number
}

/** Largest tile center-to-center step in page X / Y guaranteed to cover an axis-aligned rectangle
 *  with zero corner gaps at any camera rotation or mirror, shrunk by `overlap`. */
export function scanTileStep(cam: CamCal, overlap: number): { stepX: number; stepY: number } | null {
  const inv = invert2x2(cam.m)
  if (!inv) return null
  const [i00, i01, i10, i11] = inv
  const hw = cam.w * 0.5
  const hh = cam.h * 0.5
  // Note: machine Y flip (bottom-left origin) only flips sign, never magnitude.
  const ux = Math.abs(i00)
  const uy = Math.abs(i01)
  const vx = Math.abs(i10)
  const vy = Math.abs(i11)
  // Solve equal-proportion box [±hx, ±hy] inside |ux|*hx + |uy|*hy <= hw, |vx|*hx + |vy|*hy <= hh.
  const sx = 1 / Math.max(ux / hw, vx / hh, 1e-9)
  const sy = 1 / Math.max(uy / hw, vy / hh, 1e-9)
  const t = Math.min(hw / (ux * sx + uy * sy + 1e-12), hh / (vx * sx + vy * sy + 1e-12))
  const fullW = 2 * sx * t
  const fullH = 2 * sy * t
  const keep = 1 - Math.max(0, Math.min(0.5, overlap))
  return { stepX: fullW * keep, stepY: fullH * keep }
}

function centersAlong(start: number, length: number, step: number): number[] {
  const n = Math.max(1, Math.ceil(length / step))
  if (n === 1) return [start + length * 0.5]
  const out: number[] = []
  const pad = Math.min(step * 0.5, length * 0.5)
  const first = start + pad
  const last = start + length - pad
  const span = Math.max(0, last - first)
  for (let i = 0; i < n; i++) out.push(first + (span * i) / (n - 1))
  return out
}

/** Plan a serpentine (boustrophedon) tile grid covering `area` (page mm). Fails closed if any tile
 *  lies outside the machine's carriage/feed limits. */
export function planScanTiles(
  area: ScanArea,
  cam: CamCal,
  profile: MachineProfile,
  softLimitMm: number,
): ScanTile[] {
  if (!plausibleCam(cam)) throw new RegistrationError('Calibrate the camera first.')
  if (!(area.width > 0 && area.height > 0)) {
    throw new RegistrationError('Scan area width and height must be positive.')
  }
  const step = scanTileStep(cam, area.overlap)
  if (!step || step.stepX < 1 || step.stepY < 1) {
    throw new RegistrationError('Camera calibration is invalid — recalibrate the camera.')
  }
  const xs = centersAlong(area.x, area.width, step.stepX)
  const ys = centersAlong(area.y, area.height, step.stepY)
  const tiles: ScanTile[] = []
  for (let row = 0; row < ys.length; row++) {
    const rev = row % 2 === 1
    for (let j = 0; j < xs.length; j++) {
      const col = rev ? xs.length - 1 - j : j
      const page: Pt = { x: xs[col], y: ys[row] }
      const machine = toMachine(page, profile)
      const carriage = CARRIAGE_AXIS === 'y' ? machine.y : machine.x
      const feed = CARRIAGE_AXIS === 'y' ? machine.x : machine.y
      if (carriage < 0) {
        throw new RegistrationError(`Scan tile at (${page.x.toFixed(1)}, ${page.y.toFixed(1)}) goes behind the carriage origin.`)
      }
      if (beyondSoftLimit(machine, softLimitMm)) {
        throw new RegistrationError(`Scan tile at (${page.x.toFixed(1)}, ${page.y.toFixed(1)}) exceeds the soft limit (${softLimitMm} mm).`)
      }
      if (feed > FEED_LIMIT_MM) {
        throw new RegistrationError(`Scan tile at (${page.x.toFixed(1)}, ${page.y.toFixed(1)}) exceeds the feed limit (${FEED_LIMIT_MM} mm).`)
      }
      tiles.push({ page, machine, row, col })
    }
  }
  return tiles
}

/** Incremental feather-blended stitcher into a single page-space RGBA buffer. */
export class Stitcher {
  readonly width: number
  readonly height: number
  readonly pxPerMm: number
  readonly rgba: Uint8ClampedArray
  private readonly weights: Float32Array
  private readonly invCam: CamMatrix

  constructor(
    readonly area: ScanArea,
    private readonly cam: CamCal,
    private readonly profile: MachineProfile,
    maxDim = MAX_STITCH_DIM,
  ) {
    const inv = invert2x2(cam.m)
    if (!inv) throw new RegistrationError('Camera calibration matrix is singular.')
    this.invCam = inv
    const native = 1 / mmPerPx(cam.m)
    const longest = Math.max(area.width, area.height)
    this.pxPerMm = longest * native > maxDim ? maxDim / longest : native
    this.width = Math.max(1, Math.round(area.width * this.pxPerMm))
    this.height = Math.max(1, Math.round(area.height * this.pxPerMm))
    this.rgba = new Uint8ClampedArray(this.width * this.height * 4)
    this.weights = new Float32Array(this.width * this.height)
  }

  /** Blend an **already undistorted** frame taken with the head at `headMachine` into the output. */
  addTile(frame: Pick<Frame, 'rgba' | 'width' | 'height'>, headMachine: Pt): void {
    const { width: fw, height: fh, rgba: src } = frame
    if (fw !== this.cam.w || fh !== this.cam.h) {
      throw new RegistrationError('Camera resolution changed — calibrate the camera again.')
    }
    const [a, b, c, d] = this.cam.m
    const [i00, i01, i10, i11] = this.invCam
    const hw = fw * 0.5
    const hh = fh * 0.5

    // Bounding box of the tile's 4 corners in page mm.
    let minPx = Infinity
    let maxPx = -Infinity
    let minPy = Infinity
    let maxPy = -Infinity
    for (const du of [-hw, hw]) {
      for (const dv of [-hh, hh]) {
        const mx = headMachine.x + a * du + b * dv
        const my = headMachine.y + c * du + d * dv
        const px = mx
        const py = this.profile.origin === 'bottom-left' ? this.profile.bed.height - my : my
        if (px < minPx) minPx = px
        if (px > maxPx) maxPx = px
        if (py < minPy) minPy = py
        if (py > maxPy) maxPy = py
      }
    }

    const x0 = Math.max(0, Math.floor((minPx - this.area.x) * this.pxPerMm))
    const x1 = Math.min(this.width - 1, Math.ceil((maxPx - this.area.x) * this.pxPerMm))
    const y0 = Math.max(0, Math.floor((minPy - this.area.y) * this.pxPerMm))
    const y1 = Math.min(this.height - 1, Math.ceil((maxPy - this.area.y) * this.pxPerMm))
    const featherPx = Math.max(1, Math.min(fw, fh) * 0.25)

    for (let oy = y0; oy <= y1; oy++) {
      const py = this.area.y + (oy + 0.5) / this.pxPerMm
      const my = this.profile.origin === 'bottom-left' ? this.profile.bed.height - py : py
      const dmy = my - headMachine.y
      const outRow = oy * this.width
      for (let ox = x0; ox <= x1; ox++) {
        const px = this.area.x + (ox + 0.5) / this.pxPerMm
        const dmx = px - headMachine.x
        const su = hw + i00 * dmx + i01 * dmy - 0.5
        const sv = hh + i10 * dmx + i11 * dmy - 0.5
        if (su < 0 || sv < 0 || su > fw - 1 || sv > fh - 1) continue

        const sx0 = Math.floor(su)
        const sy0 = Math.floor(sv)
        const sx1 = Math.min(fw - 1, sx0 + 1)
        const sy1 = Math.min(fh - 1, sy0 + 1)
        const fx = su - sx0
        const fy = sv - sy0
        const p00 = (sy0 * fw + sx0) * 4
        const p10 = (sy0 * fw + sx1) * 4
        const p01 = (sy1 * fw + sx0) * 4
        const p11 = (sy1 * fw + sx1) * 4
        const w00 = (1 - fx) * (1 - fy)
        const w10 = fx * (1 - fy)
        const w01 = (1 - fx) * fy
        const w11 = fx * fy

        // Skip transparent pixels (e.g. borders exposed by lens undistortion).
        const alphaSum =
          src[p00 + 3] * w00 + src[p10 + 3] * w10 + src[p01 + 3] * w01 + src[p11 + 3] * w11
        if (alphaSum < 128) continue

        const r = src[p00] * w00 + src[p10] * w10 + src[p01] * w01 + src[p11] * w11
        const g = src[p00 + 1] * w00 + src[p10 + 1] * w10 + src[p01 + 1] * w01 + src[p11 + 1] * w11
        const bl = src[p00 + 2] * w00 + src[p10 + 2] * w10 + src[p01 + 2] * w01 + src[p11 + 2] * w11

        const edge = Math.min(su + 0.5, fw - (su + 0.5), sv + 0.5, fh - (sv + 0.5))
        const tileW = Math.max(0.02, Math.min(1, edge / featherPx))
        const idx = outRow + ox
        const prevW = this.weights[idx]
        const nextW = prevW + tileW
        const mix = tileW / nextW
        const o = idx * 4
        this.rgba[o] += (r - this.rgba[o]) * mix
        this.rgba[o + 1] += (g - this.rgba[o + 1]) * mix
        this.rgba[o + 2] += (bl - this.rgba[o + 2]) * mix
        this.rgba[o + 3] = 255
        this.weights[idx] = nextW
      }
    }
  }
}

/** Sweep the camera over `area`, undistorting and stitching tiles into `stitcher`. */
export async function scanSweep(
  io: RigIO,
  area: ScanArea,
  cam: CamCal,
  lens: LensDistortion,
  profile: MachineProfile,
  softLimitMm: number,
  onTile: (stitcher: Stitcher, done: number, total: number) => void,
  onStatus: (msg: string) => void,
): Promise<Stitcher> {
  const tiles = planScanTiles(area, cam, profile, softLimitMm)
  const stitcher = new Stitcher(area, cam, profile)
  const captureRaw = io.captureRaw ?? io.capture
  const hasLens = Math.abs(lens.k1) > 1e-6 || Math.abs(lens.k2) > 1e-6
  let from = io.at() ?? { x: 0, y: 0 }

  for (let i = 0; i < tiles.length; i++) {
    const t = tiles[i]
    onStatus(`Scanning tile ${i + 1} of ${tiles.length} at (${t.page.x.toFixed(1)}, ${t.page.y.toFixed(1)}) mm…`)
    await io.moveTo(t.machine)
    await settle(io, Math.hypot(t.machine.x - from.x, t.machine.y - from.y))
    from = t.machine
    const raw = await captureRaw()
    if (raw.width !== cam.w || raw.height !== cam.h) {
      throw new RegistrationError('Camera resolution changed — calibrate the camera again.')
    }
    const frame = hasLens
      ? { ...raw, rgba: undistortRgba(raw.rgba, raw.width, raw.height, lens.k1, lens.k2) }
      : raw
    stitcher.addTile(frame, t.machine)
    onTile(stitcher, i + 1, tiles.length)
  }
  return stitcher
}
