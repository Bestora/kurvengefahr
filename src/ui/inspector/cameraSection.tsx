// HP-GL machine tab: camera registration & scan mode. Mode selector (Manual / Registration / Scan),
// camera URL + live frame (with optional lens-correction grid), per-machine lens distortion controls,
// jog pad, Go to X/Y, calibration, scan area sweep, knife offset, soft limit, and mark layout.
// All actions live in `store/registration`; they need the port, and refuse while a plot runs or
// another action is busy.
import type { ReactNode } from 'react'
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, CircleSlash2 } from 'lucide-react'
import { useState } from 'react'
import {
  PROXIES_AT_HOME_MARKS,
  PROXIES_AT_HOME_SHEET,
  insetLayout,
  markInset,
  markNames,
  moveLayout,
  onSheet,
  previewOrientation,
  rotateLayout,
  squareCorner,
  squareToCorner,
  type MarkLayout,
} from '../../core/registration'
import { affineStrain } from '../../core/wasm/registration'
import { planScanTiles } from '../../output/camera/scan'
import { DEFAULT_LENS, lensFor, useCameraRig, type CameraMode, type LensDistortion, type ScanArea } from '../../store/cameraRig'
import { useDoc } from '../../store/document'
import { usePlotSession } from '../../store/plotSession'
import { useRegistration } from '../../store/registration'
import { useSerial } from '../../store/serial'
import { Banner, Button, Disclosure, Field, IconButton, SectionTitle, controlClass } from '../primitives'
import { Num } from './controls'
import { HeadMap, KnifeOffsetDiagram, MarkLayoutPicker } from './markDiagrams'

const STEPS = [1, 5, 20, 50, 100, 250]
const NEEDS_PORT = 'Connect the cutter first'
const NEEDS_URL = 'Enter the camera URL first'

export function CameraRegistrationSection() {
  const rig = useCameraRig()
  const reg = useRegistration()
  const profile = useDoc((s) => s.profile)
  const connected = useSerial((s) => s.connected)
  const idle = usePlotSession((s) => s.phase === 'idle')
  const [step, setStep] = useState(5)
  const [target, setTarget] = useState({ x: 0, y: 0 })
  const [frameSize, setFrameSize] = useState<{ w: number; h: number } | null>(null)
  const [showGrid, setShowGrid] = useState(false)

  const registrationMode = rig.mode === 'registration'
  const scanMode = rig.mode === 'scan'
  const cameraActive = registrationMode || scanMode
  const busy = reg.phase === 'busy'
  const free = idle && !busy
  const act = free && connected && !!rig.url
  const portTitle = (t: string) => (!connected ? NEEDS_PORT : !rig.url ? NEEDS_URL : t)
  const [urlDraft, setUrlDraft] = useState<string | null>(null)
  const commitUrl = () => {
    if (urlDraft !== null) rig.patch({ url: urlDraft.trim() })
    setUrlDraft(null)
  }

  const lens = lensFor(rig, profile.id)
  const setLens = (patch: Partial<LensDistortion>) => {
    const next: LensDistortion = { ...lens, ...patch }
    rig.patch({ distortionByMachine: { ...rig.distortionByMachine, [profile.id]: next } })
    reg.previewLens(next)
  }

  const setScanArea = (patch: Partial<ScanArea>) => {
    rig.patch({ scanArea: { ...rig.scanArea, ...patch } })
  }

  const marks = rig.marks
  const inset = markInset(marks, rig.sheet)
  // The square carries the whole layout along; a corner moves alone.
  const setMark = (k: keyof MarkLayout, axis: 'x' | 'y', v: number) =>
    rig.patch({
      marks:
        k === 'square'
          ? moveLayout(marks, { ...marks.square, [axis]: v })
          : { ...marks, [k]: { ...marks[k], [axis]: v } },
    })
  const setKnifeOffset = (axis: 'x' | 'y', v: number) =>
    rig.patch({ knifeOffset: { ...useCameraRig.getState().knifeOffset, [axis]: v } })
  const sheet = rig.sheet
  // The last sheet's mark positions say nothing about a sheet printed another way.
  const relayout = (m: MarkLayout, s = sheet) => rig.patch({ marks: m, sheet: s, lastMarks: null })
  const names = markNames(marks)
  const cap = (t: string) => t[0].toUpperCase() + t.slice(1)
  const strain = reg.affine ? affineStrain(reg.affine) : null
  const mmPerPx = rig.cam ? Math.sqrt(Math.abs(rig.cam.m[0] * rig.cam.m[3] - rig.cam.m[1] * rig.cam.m[2])) : null
  const stale = !!rig.cam && !!frameSize && (rig.cam.w !== frameSize.w || rig.cam.h !== frameSize.h)
  const orient = rig.cam && !stale ? previewOrientation(rig.cam.m) : [1, 0, 0, 1]
  const swap = orient[0] === 0
  const fw = frameSize?.w ?? rig.cam?.w ?? 4
  const fh = frameSize?.h ?? rig.cam?.h ?? 3

  // Preview tile count & reachability error for scan mode (pure, cheap).
  let scanPlanError: string | null = null
  let scanTileCount: number | null = null
  if (scanMode && rig.cam) {
    try {
      scanTileCount = planScanTiles(rig.scanArea, rig.cam, profile, rig.softLimitMm).length
    } catch (e) {
      scanPlanError = e instanceof Error ? e.message : String(e)
    }
  }

  // Y runs along the carriage: +Y moves the head left. X is the feed axis.
  const jogBtn = (glyph: ReactNode, axis: 'X' | 'Y', sign: 1 | -1) => {
    const dir = axis === 'Y' ? (sign > 0 ? 'head left' : 'head right') : 'feed'
    const label = `Jog ${sign > 0 ? '+' : '-'}${axis}`
    return (
      <IconButton
        aria-label={label}
        title={act ? `${label} - ${dir} (${step} mm)` : portTitle('')}
        disabled={!act}
        onClick={() => void reg.jog(axis === 'X' ? sign * step : 0, axis === 'Y' ? sign * step : 0)}
      >
        {glyph}
      </IconButton>
    )
  }

  return (
    <>
      <SectionTitle>Camera registration</SectionTitle>
      <Field label="Mode">
        <select
          className={controlClass}
          aria-label="Camera registration mode"
          value={rig.mode}
          onChange={(e) => rig.patch({ mode: e.target.value as CameraMode })}
        >
          <option value="manual">Manual mode</option>
          <option value="registration">Registration mode</option>
          <option value="scan">Scan mode</option>
        </select>
      </Field>
      {cameraActive && (
        <>
          {location.protocol === 'https:' && (
            <Banner variant="warn">The camera is plain HTTP. Run Kurvengefahr on http://localhost to use it.</Banner>
          )}
          <Field label="Camera URL">
            <input
              className={controlClass}
              value={urlDraft ?? rig.url}
              placeholder="http://<ip>/capture"
              onChange={(e) => setUrlDraft(e.target.value)}
              onBlur={commitUrl}
              onKeyDown={(e) => e.key === 'Enter' && commitUrl()}
            />
          </Field>
          {reg.frameUrl && (
            // Shown as the operator sees the bed (see previewOrientation); raw frame until calibrated.
            <div
              className="relative mt-2 overflow-hidden rounded-md border border-border"
              style={{ aspectRatio: swap ? `${fh} / ${fw}` : `${fw} / ${fh}` }}
            >
              <img
                src={reg.frameUrl}
                alt="Camera frame"
                className="absolute left-1/2 top-1/2 max-w-none"
                style={{
                  width: swap ? `${(100 * fw) / fh}%` : '100%',
                  transform: `translate(-50%, -50%) matrix(${orient.join(', ')}, 0, 0)`,
                }}
                onLoad={(e) => setFrameSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
              />
              {showGrid && (
                <div
                  aria-hidden
                  className="pointer-events-none absolute inset-0"
                  style={{
                    backgroundImage:
                      'linear-gradient(to right, rgba(59,130,246,0.45) 1px, transparent 1px), linear-gradient(to bottom, rgba(59,130,246,0.45) 1px, transparent 1px)',
                    backgroundSize: '20% 20%',
                  }}
                />
              )}
              <div className="pointer-events-none absolute left-1/2 top-0 h-full w-px bg-accent" />
              <div className="pointer-events-none absolute left-0 top-1/2 h-px w-full bg-accent" />
            </div>
          )}
          <Button className="mt-2 w-full" disabled={!rig.url || !free} onClick={() => void reg.snapshot()}>
            Refresh
          </Button>

          <div className="mt-2 flex items-center gap-3">
            {/* Laid out as seen from the front: +Y moves the head left, +X feeds the mat in (up). */}
            <div className="grid grid-cols-3 gap-0.5">
              <span />
              {jogBtn(<ArrowUp size={16} />, 'X', 1)}
              <span />
              {jogBtn(<ArrowLeft size={16} />, 'Y', 1)}
              <IconButton aria-label="Back to origin" title={portTitle('Back to origin')} disabled={!act} onClick={() => void reg.home()}>
                <CircleSlash2 size={16} />
              </IconButton>
              {jogBtn(<ArrowRight size={16} />, 'Y', -1)}
              <span />
              {jogBtn(<ArrowDown size={16} />, 'X', -1)}
              <span />
            </div>
            <select
              className={controlClass}
              aria-label="Jog step"
              title="Jog step"
              value={step}
              onChange={(e) => setStep(Number(e.target.value))}
            >
              {STEPS.map((s) => (
                <option key={s} value={s}>
                  {s} mm
                </option>
              ))}
            </select>
          </div>
          <Num label="Go to X (mm)" value={target.x} step={1} onChange={(x) => setTarget((t) => ({ ...t, x }))} />
          <Num label="Go to Y (mm)" value={target.y} step={1} onChange={(y) => setTarget((t) => ({ ...t, y }))} />
          <div className="mt-1 flex gap-1">
            <Button className="flex-1" disabled={!act} title={portTitle('Move the head to X / Y (machine mm)')} onClick={() => void reg.goTo(target)}>
              Go to X / Y
            </Button>
            <Button disabled={!reg.head} title="Fill in the head's position" onClick={() => reg.head && setTarget(reg.head)}>
              Here
            </Button>
          </div>
          {registrationMode && rig.lastMarks && (
            <div className="mt-1 flex flex-wrap gap-1">
              {(['square', 'cornerX', 'cornerY'] as const).map((k) => (
                <Button
                  key={k}
                  disabled={!act}
                  title={portTitle(`Move the camera over the last sheet's ${markNames(rig.lastMarks!)[k]}`)}
                  onClick={() => void reg.goTo(rig.lastMarks![k])}
                >
                  {cap(markNames(rig.lastMarks!)[k])}
                </Button>
              ))}
            </div>
          )}
          <p className="mt-1 text-xs text-muted">
            Check the carriage direction once before the first search: +Y should move the head left.
          </p>

          <HeadMap
            limitMm={rig.softLimitMm}
            head={reg.head}
            viewMm={rig.cam && mmPerPx !== null ? Math.min(rig.cam.w, rig.cam.h) * mmPerPx : null}
            last={registrationMode ? rig.lastMarks : null}
            found={registrationMode ? reg.found : []}
          />

          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              disabled={!act}
              title={portTitle('Only needed again after moving the camera or changing its resolution. Teaches the app the camera scale: finds the square (under the camera, else by sweeping along Y), then moves 3 mm in X and Y and watches it shift')}
              onClick={() => void reg.calibrate()}
            >
              Calibrate camera
            </Button>
            {registrationMode && (
              <Button
                disabled={!act}
                title={portTitle(rig.cam ? 'Find and measure the sheet’s marks' : 'Calibrates the camera first, then finds and measures the sheet’s marks')}
                onClick={() => void reg.measure()}
              >
                Measure sheet
              </Button>
            )}
            {busy && <Button onClick={reg.cancel}>Cancel</Button>}
            {registrationMode && reg.affine !== null && (
              <Button disabled={!act} title={portTitle('Cut a small square on the square mark')} onClick={() => void usePlotSession.getState().startTestCut()}>
                Test cut
              </Button>
            )}
          </div>
          {mmPerPx !== null && (
            <p className="mt-1 text-xs text-muted">
              Camera: {mmPerPx.toFixed(3)} mm/px{stale && ' - Recalibrate - the camera resolution changed'}
            </p>
          )}
          {reg.log.length > 0 && (
            <ol className="mt-1 max-h-40 overflow-y-auto text-xs text-muted">
              {reg.log.map((l, i) => (
                <li key={i}>{l}</li>
              ))}
            </ol>
          )}
          {reg.message && (
            <p className={`mt-1 text-xs ${reg.phase === 'error' ? 'text-accent-text' : 'text-muted'}`}>{reg.message}</p>
          )}
          {registrationMode && strain && (
            <p className="mt-1 text-xs text-muted">
              Rotation {strain.rotDeg.toFixed(2)} deg, scale {strain.sx.toFixed(3)} x {strain.sy.toFixed(3)}, shear{' '}
              {strain.shearDeg.toFixed(2)} deg
            </p>
          )}
          {registrationMode && reg.warning && <Banner variant="warn">{reg.warning}</Banner>}

          {scanMode && (
            <>
              <SectionTitle>Scan area</SectionTitle>
              <Num label="Scan X (mm)" value={rig.scanArea.x} step={1} onChange={(x) => setScanArea({ x })} />
              <Num label="Scan Y (mm)" value={rig.scanArea.y} step={1} onChange={(y) => setScanArea({ y })} />
              <Num
                label="Width (mm)"
                value={rig.scanArea.width}
                step={1}
                onChange={(width) => width > 0 && setScanArea({ width })}
              />
              <Num
                label="Height (mm)"
                value={rig.scanArea.height}
                step={1}
                onChange={(height) => height > 0 && setScanArea({ height })}
              />
              <Num
                label="Overlap (%)"
                title="Overlap between adjacent camera tiles for feather blending (0-50%)."
                value={Math.round(rig.scanArea.overlap * 100)}
                step={5}
                onChange={(pct) => setScanArea({ overlap: Math.max(0, Math.min(50, pct)) / 100 })}
              />
              {!rig.cam && (
                <Banner variant="warn">Calibrate the camera before scanning so tile spacing and scale match.</Banner>
              )}
              {scanPlanError && <Banner variant="warn">{scanPlanError}</Banner>}
              <div className="mt-2 flex flex-wrap gap-2">
                <Button
                  variant="primary"
                  disabled={!act || !rig.cam || !!scanPlanError}
                  title={portTitle(!rig.cam ? 'Calibrate the camera first' : 'Sweep the camera over the scan area and stitch onto the workplace preview')}
                  onClick={() => void reg.scan()}
                >
                  {reg.scanProgress ? `Scanning ${reg.scanProgress.done}/${reg.scanProgress.total}…` : 'Scan area'}
                </Button>
                {reg.scanImage && (
                  <Button disabled={busy} onClick={reg.clearScan}>
                    Clear scan
                  </Button>
                )}
              </div>
              {scanTileCount !== null && !reg.scanProgress && (
                <p className="mt-1 text-xs text-muted">
                  Planned sweep: {scanTileCount} {scanTileCount === 1 ? 'tile' : 'tiles'} (shown on the canvas in blue).
                </p>
              )}
            </>
          )}

          <Disclosure label="Lens distortion">
            <p className="mb-2 text-xs text-muted">
              Saved per machine ({profile.name}). Adjust k1/k2 until straight lines in the preview look straight, or
              auto-calibrate using the square mark. Negative k1 corrects barrel distortion.
            </p>
            <Field label="Preview grid" title="Overlay a straight reference grid on the camera frame to verify lens correction.">
              <input
                type="checkbox"
                className="h-4 w-4 justify-self-start"
                checked={showGrid}
                onChange={(e) => setShowGrid(e.target.checked)}
              />
            </Field>
            <Num
              label="k1 (radial)"
              value={lens.k1}
              step={0.01}
              onChange={(v) => setLens({ k1: Math.max(-0.33, Math.min(0.5, v)) })}
            />
            <input
              type="range"
              aria-label="Lens distortion k1"
              className="mb-2 w-full"
              min={-0.33}
              max={0.5}
              step={0.005}
              value={lens.k1}
              onChange={(e) => setLens({ k1: Number(e.target.value) })}
            />
            <Num
              label="k2 (quartic)"
              value={lens.k2}
              step={0.01}
              onChange={(v) => setLens({ k2: Math.max(-0.2, Math.min(0.2, v)) })}
            />
            <input
              type="range"
              aria-label="Lens distortion k2"
              className="mb-2 w-full"
              min={-0.2}
              max={0.2}
              step={0.005}
              value={lens.k2}
              onChange={(e) => setLens({ k2: Number(e.target.value) })}
            />
            <div className="mt-1 flex flex-wrap gap-2">
              <Button
                disabled={!act}
                title={portTitle('Probe the square mark across the camera view to fit k1 automatically')}
                onClick={() => void reg.calibrateLens()}
              >
                Auto-calibrate lens
              </Button>
              <Button onClick={() => setLens(DEFAULT_LENS)}>Reset</Button>
            </div>
          </Disclosure>

          <Num label="Knife offset X (mm)" value={rig.knifeOffset.x} step={0.1}
            onChange={(v) => setKnifeOffset('x', v)} />
          <Num label="Knife offset Y (mm)" value={rig.knifeOffset.y} step={0.1}
            onChange={(v) => setKnifeOffset('y', v)} />
          <KnifeOffsetDiagram offset={rig.knifeOffset} />
          <p className="text-xs text-muted">
            Uses the jog axes: a positive X or Y shifts the cut the way the Jog +X / +Y button moves the head. If the
            test cut&apos;s white rim is wider on one side, shift the cut towards that side by half the difference.
          </p>
          <Num label="Soft limit (mm)" title="Furthest the head may travel along the carriage with the camera fitted."
            value={rig.softLimitMm} step={0.25} onChange={(v) => v > 0 && rig.patch({ softLimitMm: v })} />

          {registrationMode && (
            <>
              <SectionTitle>Mark layout</SectionTitle>
              <MarkLayoutPicker marks={marks} page={sheet} onPick={(c) => relayout(squareToCorner(marks, c, sheet))} />
              <p className="text-xs text-muted">
                The sheet as printed ({sheet.width} x {sheet.height} mm), square in the {squareCorner(marks)} corner. Click
                the corner where your print has the square.
              </p>
              {!onSheet(marks, sheet) && (
                <Banner variant="warn">The marks lie outside the sheet. Check the sheet size and the mark positions.</Banner>
              )}
              {inset === null && (
                <Banner variant="warn">These mark positions match no mark inset. Enter the template&apos;s inset to place all three marks.</Banner>
              )}
              <Num
                label="Mark inset (mm)"
                title="The template's registration mark inset - Proxies at Home puts it in the file name (5mm_inset). Places all three marks for this sheet size and corner"
                value={inset ?? NaN}
                step={1}
                onChange={(v) => v >= 0 && relayout(insetLayout(sheet, v, squareCorner(marks)))}
              />
              <Button
                className="mt-2 w-full"
                title="Quarter turn clockwise, sheet and marks together, for a sheet printed the other way up: the long side of the marks becomes the short one"
                onClick={() => relayout(rotateLayout(marks, sheet.height), { width: sheet.height, height: sheet.width })}
              >
                Rotate 90°
              </Button>
              <Disclosure label="Mark positions">
                <Num label="Sheet W (mm)" value={sheet.width} step={1} onChange={(v) => v > 0 && rig.patch({ sheet: { ...sheet, width: v } })} />
                <Num label="Sheet H (mm)" value={sheet.height} step={1} onChange={(v) => v > 0 && rig.patch({ sheet: { ...sheet, height: v } })} />
                {(['square', 'cornerX', 'cornerY'] as const).map((k) => (
                  <div key={k}>
                    <Num label={`${cap(names[k])} X (mm)`} value={marks[k].x} step={0.1} onChange={(v) => setMark(k, 'x', v)} />
                    <Num label={`${cap(names[k])} Y (mm)`} value={marks[k].y} step={0.1} onChange={(v) => setMark(k, 'y', v)} />
                  </div>
                ))}
                <p className="text-xs text-muted">Moving the square moves all three marks.</p>
                <Button className="mt-2 w-full" onClick={() => relayout(PROXIES_AT_HOME_MARKS, PROXIES_AT_HOME_SHEET)}>
                  Reset to Proxies at Home
                </Button>
              </Disclosure>
            </>
          )}
        </>
      )}
    </>
  )
}
