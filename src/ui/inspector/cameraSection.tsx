// HP-GL machine tab: camera registration. Camera URL + live frame, jog, calibrate / measure / test
// cut, knife offset, soft limit and the mark layout. All actions live in `store/registration`;
// they need the port, and refuse while a plot runs or another action is busy.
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
import { useCameraRig, type CameraMode } from '../../store/cameraRig'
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
  const connected = useSerial((s) => s.connected)
  const idle = usePlotSession((s) => s.phase === 'idle')
  const [step, setStep] = useState(5)
  const [target, setTarget] = useState({ x: 0, y: 0 })
  const [frameSize, setFrameSize] = useState<{ w: number; h: number } | null>(null)

  const busy = reg.phase === 'busy'
  const free = idle && !busy
  const act = free && connected && !!rig.url
  const portTitle = (t: string) => (!connected ? NEEDS_PORT : !rig.url ? NEEDS_URL : t)
  const [urlDraft, setUrlDraft] = useState<string | null>(null)
  const commitUrl = () => {
    if (urlDraft !== null) rig.patch({ url: urlDraft.trim() })
    setUrlDraft(null)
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

  const registrationMode = rig.mode === 'registration'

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
        </select>
      </Field>
      {registrationMode && (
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
          {rig.lastMarks && (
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
            last={rig.lastMarks}
            found={reg.found}
          />

          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              disabled={!act}
              title={portTitle('Only needed again after moving the camera or changing its resolution. Teaches the app the camera scale: finds the square (under the camera, else by sweeping along Y), then moves 3 mm in X and Y and watches it shift')}
              onClick={() => void reg.calibrate()}
            >
              Calibrate camera
            </Button>
            <Button
              disabled={!act}
              title={portTitle(rig.cam ? 'Find and measure the sheet’s marks' : 'Calibrates the camera first, then finds and measures the sheet’s marks')}
              onClick={() => void reg.measure()}
            >
              Measure sheet
            </Button>
            {busy && <Button onClick={reg.cancel}>Cancel</Button>}
            {reg.affine !== null && (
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
          {strain && (
            <p className="mt-1 text-xs text-muted">
              Rotation {strain.rotDeg.toFixed(2)} deg, scale {strain.sx.toFixed(3)} x {strain.sy.toFixed(3)}, shear{' '}
              {strain.shearDeg.toFixed(2)} deg
            </p>
          )}
          {reg.warning && <Banner variant="warn">{reg.warning}</Banner>}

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
  )
}
