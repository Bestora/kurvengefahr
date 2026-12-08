// Per-type inspectors for the content elements: handwriting / text / generative / raster / logo.
import { useEffect, useState } from 'react'
import {
  Ban,
  ChevronDown,
  ChevronUp,
  Circle,
  Code,
  Dices,
  Eye,
  EyeOff,
  Hammer,
  Lasso,
  Paintbrush,
  Square,
  Trash2,
  X,
} from 'lucide-react'
import { useDoc } from '../../store/document'
import { useRasterRegions } from '../../store/rasterRegions'
import { useUI } from '../../store/ui'
import { useLogoTools } from '../../store/logoTools'
import { promptDialog } from '../../store/dialogs'
import { useGeneration, regenerate, needsManualRegen } from '../../core/generation'
import { substitution_note } from '../../core/wasm'
import { pressureEnabled } from '../../core/types'
import type { HandwritingParams } from '../../elements/handwriting'
import type { LogoParams } from '../../elements/logo'
import { analyzeLogo, type LogoParamDecl } from '../../elements/logo/analysis'
import {
  OUTLINE_FILL_PATTERNS,
  SEEDED_METHODS,
  type OutlineFillPattern,
  type RasterMethodParams,
  type RasterParams,
  type RasterMethod,
  type RasterRegion,
  type RegionMode,
  type RegionShapeKind,
} from '../../elements/raster'
import { penWidthMm } from '../../canvas/penWidth'
import type { ModelParams, ModelProjection } from '../../elements/model'
import {
  HERSHEY_FONTS,
  OUTLINE_FONTS,
  type TextParams,
  type TextMode,
  type TextAlign,
} from '../../elements/text'
import {
  GEN_KINDS,
  LSYSTEM_PRESETS,
  SEEDED_KINDS,
  type GenerativeParams,
  type GenKind,
} from '../../elements/generative'
import {
  Button,
  IconButton,
  Field,
  SectionTitle,
  Banner,
  controlClass,
  textareaClass,
  cx,
} from '../primitives'
import { Num, SliderNum } from './controls'
import { HatchControls } from './hatch'
import { GenerationNote } from './GenerationNote'
import { OrbitPreview } from './OrbitPreview'

export function HandwritingInspector({ id, params }: { id: string; params: HandwritingParams }) {
  const setParams = useDoc((s) => s.setParams)
  const update = (patch: Partial<HandwritingParams>) => setParams(id, { ...params, ...patch })
  const setLayout = (patch: Partial<HandwritingParams['layout']>) =>
    update({ layout: { ...params.layout, ...patch } })
  const setStyle = (patch: Partial<HandwritingParams['style']>) =>
    update({ style: { ...params.style, ...patch } })

  // Stateless, model-independent: warn about characters the model can't draw.
  const subs = substitution_note(params.text)
  // Dirty = params edited since the last generation (and nothing currently running).
  const busy = useGeneration((s) => !!s.status[id])
  const dirty = !busy && needsManualRegen(id, 'handwriting', params)

  return (
    <>
      <SectionTitle>Handwriting</SectionTitle>
      <GenerationNote id={id} reserveIdle={false} />
      {dirty && (
        <Banner
          action={
            <Button variant="primary" className="h-7 px-2.5 text-xs" onClick={() => regenerate(id)}>
              Regenerate
            </Button>
          }
        >
          ● Edited — preview is out of date
        </Banner>
      )}
      <Field full>
        <textarea
          className={textareaClass}
          rows={3}
          value={params.text}
          onChange={(e) => update({ text: e.target.value })}
        />
      </Field>
      {subs && (
        <Banner variant="warn">
          <span title="The model's alphabet is limited; these were remapped.">
            ⚠ Substituted: {subs}
          </span>
        </Banner>
      )}
      <Num label="Font (mm)" value={params.layout.fontSizeMm} step={0.5}
        onChange={(v) => setLayout({ fontSizeMm: v })} />
      <Num label="Line height" value={params.layout.lineHeightEm} step={0.1}
        onChange={(v) => setLayout({ lineHeightEm: v })} />
      <Num label="Wrap (mm)" value={params.layout.maxWidthMm} step={5}
        onChange={(v) => setLayout({ maxWidthMm: v })} />
      <Num label="Slant (°)" value={params.layout.slantDeg} step={1}
        onChange={(v) => setLayout({ slantDeg: v })} />
      <Num label="Word gap (em)" value={params.layout.wordSpacingEm} step={0.05}
        title="Space between words, in ems of the font size."
        onChange={(v) => setLayout({ wordSpacingEm: Math.max(0, v) })} />
      <Num label="Paragraph gap (em)" value={params.layout.paragraphSpacingEm} step={0.1}
        title="Extra vertical space after a hard line break, in ems."
        onChange={(v) => setLayout({ paragraphSpacingEm: Math.max(0, v) })} />
      <Field label="Align">
        <select
          className={controlClass}
          value={params.layout.align}
          onChange={(e) => setLayout({ align: e.target.value as HandwritingParams['layout']['align'] })}
        >
          <option value="left">left</option>
          <option value="center">center</option>
          <option value="right">right</option>
          <option value="justify">justify</option>
        </select>
      </Field>
      <div className="my-3 flex flex-col gap-2.5">
        <Field
          label="Neatness"
          title="Neatness. Lower = looser/more natural, higher = neater and more legible."
        >
          <div className="flex items-center gap-2">
            <input
              type="range"
              className="min-w-0 flex-1"
              min={0}
              max={2.5}
              step={0.05}
              value={params.style.bias}
              onChange={(e) => setStyle({ bias: parseFloat(e.target.value) })}
            />
            <span className="min-w-[2.6em] text-right text-xs tabular-nums text-muted">
              {params.style.bias.toFixed(2)}
            </span>
          </div>
        </Field>
        <Field
          label="Global optimize"
          title="Off: plot strokes in natural reading order (one locked unit). On: let the optimizer reorder this element's strokes with everything else."
        >
          <input
            type="checkbox"
            className="h-4 w-4 justify-self-start"
            checked={params.globalOptimize}
            onChange={(e) => update({ globalOptimize: e.target.checked })}
          />
        </Field>
      </div>
      <Button
        className="w-full"
        title="Re-roll the letterforms and regenerate"
        onClick={() => {
          setStyle({ seed: Math.floor(Math.random() * 1e9) })
          regenerate(id)
        }}
      >
        <Dices size={15} /> Re-roll
      </Button>
    </>
  )
}

export function GenerativeInspector({ id, params }: { id: string; params: GenerativeParams }) {
  const setParams = useDoc((s) => s.setParams)
  const up = (patch: Partial<GenerativeParams>) => setParams(id, { ...params, ...patch })
  const k = params.kind
  return (
    <>
      <SectionTitle>Generative</SectionTitle>
      <Field label="Pattern">
        <select className={controlClass} value={k} onChange={(e) => up({ kind: e.target.value as GenKind })}>
          {GEN_KINDS.map((g) => (
            <option key={g.key} value={g.key}>
              {g.name}
            </option>
          ))}
        </select>
      </Field>
      <Num label="Width (mm)" value={params.width} step={5} onChange={(v) => up({ width: Math.max(1, v) })} />
      <Num label="Height (mm)" value={params.height} step={5} onChange={(v) => up({ height: Math.max(1, v) })} />

      {k === 'spirograph' && (
        <>
          <SliderNum label="Outer radius" min={5} max={120} step={1} value={params.outerR} onChange={(v) => up({ outerR: v })} />
          <SliderNum label="Inner radius" min={2} max={120} step={1} value={params.innerR} onChange={(v) => up({ innerR: v })} />
          <SliderNum label="Pen offset" min={0} max={120} step={1} value={params.penOffset} onChange={(v) => up({ penOffset: v })} />
        </>
      )}
      {k === 'lsystem' && (
        <>
          <Field label="Curve">
            <select className={controlClass} value={params.preset} onChange={(e) => up({ preset: e.target.value })}>
              {LSYSTEM_PRESETS.map((pre) => (
                <option key={pre} value={pre}>
                  {pre[0].toUpperCase() + pre.slice(1)}
                </option>
              ))}
            </select>
          </Field>
          <SliderNum label="Iterations" min={0} max={8} step={1} value={params.iterations} int onChange={(v) => up({ iterations: v })} />
          <SliderNum label="Angle (°)" min={0} max={180} step={1} value={params.angle} hardMax onChange={(v) => up({ angle: v })} />
        </>
      )}
      {k === 'truchet' && (
        <>
          <SliderNum label="Cell (mm)" min={3} max={40} step={1} value={params.cell} onChange={(v) => up({ cell: v })} />
          <Field label="Tile">
            <select className={controlClass} value={params.style} onChange={(e) => up({ style: e.target.value })}>
              <option value="arcs">Arcs</option>
              <option value="lines">Diagonals</option>
            </select>
          </Field>
        </>
      )}
      {k === 'voronoi' && (
        <SliderNum label="Points" min={3} max={1500} step={1} value={params.points} int onChange={(v) => up({ points: v })} />
      )}
      {k === 'flow' && (
        <>
          <SliderNum label="Spacing (mm)" min={0.5} max={20} step={0.5} value={params.spacing} onChange={(v) => up({ spacing: v })} />
          <SliderNum label="Length (steps)" min={2} max={2000} step={1} value={params.steps} int onChange={(v) => up({ steps: v })} />
          <SliderNum label="Detail" min={0.005} max={0.2} step={0.005} value={params.noiseScale} onChange={(v) => up({ noiseScale: v })} />
        </>
      )}

      {SEEDED_KINDS.has(k) && (
        <Button className="mt-3 w-full" title="Re-roll the random arrangement" onClick={() => up({ seed: Math.floor(Math.random() * 1e9) })}>
          <Dices size={15} /> Re-roll
        </Button>
      )}
    </>
  )
}

export function TextInspector({ id, params }: { id: string; params: TextParams }) {
  const setParams = useDoc((s) => s.setParams)
  const up = (patch: Partial<TextParams>) => setParams(id, { ...params, ...patch })
  const fonts = params.mode === 'outline' ? OUTLINE_FONTS : HERSHEY_FONTS
  const setMode = (mode: TextMode) => {
    // Font keys differ per mode; reset to that mode's default if the current one doesn't apply.
    const list = mode === 'outline' ? OUTLINE_FONTS : HERSHEY_FONTS
    const font = list.some((f) => f.key === params.font) ? params.font : list[0].key
    up({ mode, font })
  }
  return (
    <>
      <SectionTitle>Text</SectionTitle>
      <textarea
        className={cx(textareaClass, 'min-h-[3.5rem]')}
        value={params.text}
        placeholder="Type text…"
        onChange={(e) => up({ text: e.target.value })}
      />
      <Field label="Style">
        <select className={controlClass} value={params.mode} onChange={(e) => setMode(e.target.value as TextMode)}>
          <option value="single">Single-line (plotter)</option>
          <option value="outline">Outline</option>
        </select>
      </Field>
      <Field label="Font">
        <select className={controlClass} value={params.font} onChange={(e) => up({ font: e.target.value })}>
          {fonts.map((f) => (
            <option key={f.key} value={f.key}>
              {f.name}
            </option>
          ))}
        </select>
      </Field>
      <Num label="Size (mm)" value={params.size} step={1} onChange={(v) => up({ size: Math.max(0.5, v) })} />
      <Num label="Letter spacing (mm)" value={params.letterSpacing} step={0.5}
        onChange={(v) => up({ letterSpacing: v })} />
      <Num label="Line spacing" value={params.lineSpacing} step={0.1}
        onChange={(v) => up({ lineSpacing: Math.max(0.5, v) })} />
      <Num label="Wrap (mm)" value={params.maxWidth} step={5}
        title="Wrap long lines at this width. 0 = no wrapping (break lines manually)."
        onChange={(v) => up({ maxWidth: Math.max(0, v) })} />
      <Field label="Align">
        <select className={controlClass} value={params.align} onChange={(e) => up({ align: e.target.value as TextAlign })}>
          <option value="left">Left</option>
          <option value="center">Center</option>
          <option value="right">Right</option>
          <option value="justify" disabled={params.maxWidth <= 0}>Justify</option>
        </select>
      </Field>
      {params.mode === 'outline' && (
        <HatchControls hatch={params.hatch} onChange={(h) => up({ hatch: h })} />
      )}
    </>
  )
}

/** Human label for each stylization method (drives the picker). */
const METHOD_LABELS: Record<RasterMethod, string> = {
  none: 'None',
  contours: 'Outline tracing',
  outlinefill: 'Outline & fill',
  centerline: 'Centreline (line art)',
  contourmap: 'Topographic lines',
  hatch: 'Tonal hatching',
  pressurehatch: 'Pressure hatch',
  scanlines: 'Squiggle scanlines',
  tsp: 'TSP art (one line)',
  voronoi: 'Voronoi mosaic',
  flowfield: 'Flow field',
  spiral: 'Spiral',
}

const REGION_SHAPES: { kind: RegionShapeKind; label: string; Icon: typeof Square }[] = [
  { kind: 'rect', label: 'Rect', Icon: Square },
  { kind: 'ellipse', label: 'Ellipse', Icon: Circle },
  { kind: 'polygon', label: 'Lasso', Icon: Lasso },
]

/** Shared method picker + per-method parameter controls — drives both the base image and each
 *  `'method'` region override so they stay 100% in sync. */
function RasterMethodControls({
  params,
  onChange,
  activePenWidth,
  pressureOn,
  allowNone = false,
}: {
  params: RasterMethodParams
  onChange: (patch: Partial<RasterMethodParams>) => void
  activePenWidth: number
  pressureOn: boolean
  allowNone?: boolean
}) {
  const m = params.method
  const seeded = SEEDED_METHODS.has(m)
  const fillPatternDef =
    OUTLINE_FILL_PATTERNS.find((p) => p.id === params.fillPattern) ?? OUTLINE_FILL_PATTERNS[0]
  const fillStepMm = Number((activePenWidth * (1 - params.fillOverlap)).toFixed(2))
  const methods = (Object.keys(METHOD_LABELS) as RasterMethod[]).filter((k) => allowNone || k !== 'none')

  return (
    <>
      <Field label="Method" title="How the image is turned into pen strokes.">
        <select
          className={controlClass}
          value={m}
          onChange={(e) => onChange({ method: e.target.value as RasterMethod })}
        >
          {methods.map((k) => (
            <option key={k} value={k}>{METHOD_LABELS[k]}</option>
          ))}
        </select>
      </Field>

      {m === 'outlinefill' && (
        <>
          <Field label="Fill pattern" title="How the interior of each traced shape is filled (spaced from the pen's stroke width).">
            <select
              className={controlClass}
              value={fillPatternDef.id}
              onChange={(e) => onChange({ fillPattern: e.target.value as OutlineFillPattern })}
            >
              {OUTLINE_FILL_PATTERNS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </Field>
          <SliderNum
            label="Overlap (%)"
            min={0}
            max={90}
            step={5}
            int
            hardMax
            value={Math.round(params.fillOverlap * 100)}
            title="Percentage of the pen width overlapped between adjacent fill lines. 0% = edge-to-edge; higher = denser overdraw."
            onChange={(v) => onChange({ fillOverlap: v / 100 })}
          />
          <p className="-mt-1 mb-2 text-2xs tabular-nums text-faint">
            Pen {Number(activePenWidth.toFixed(2))} mm · step {fillStepMm} mm
          </p>
          {fillPatternDef.hasAngle && (
            <SliderNum
              label="Angle (°)"
              min={0}
              max={180}
              step={5}
              hardMax
              value={params.angle}
              title="Direction of the fill lines."
              onChange={(v) => onChange({ angle: v })}
            />
          )}
        </>
      )}
      {(m === 'contours' || m === 'outlinefill' || m === 'centerline') && (
        <>
          <SliderNum label="Threshold" min={0} max={255} step={1} value={params.threshold} hardMax int
            title="Luma cutoff: pixels darker than this become ink. Lower = less ink, higher = more."
            onChange={(v) => onChange({ threshold: v })} />
          <SliderNum label="Smoothing (mm)" min={0} max={5} step={0.1} value={params.simplifyTol}
            title={m === 'centerline'
              ? 'Simplify the traced centrelines (mm). Higher = smoother and fewer points.'
              : 'Elastic-band smoothing strength: how far (mm) the traced line may be pulled taut from the pixel edge. 0 = faithful/jagged; higher = smoother and simpler. Sharp corners are kept.'}
            onChange={(v) => onChange({ simplifyTol: v })} />
        </>
      )}
      {(m === 'contours' || m === 'outlinefill') && (
        <SliderNum label="Despeckle (px²)" min={0} max={100} step={1} value={params.minArea} int
          title="Drop traced contours smaller than this many pixels² (removes specks)."
          onChange={(v) => onChange({ minArea: v })} />
      )}

      {m === 'contourmap' && (
        <SliderNum label="Levels" min={1} max={12} step={1} value={params.levels} hardMax int
          title="Number of evenly-spaced tone thresholds drawn as iso-lines (like a contour map)."
          onChange={(v) => onChange({ levels: v })} />
      )}

      {m === 'hatch' && (
        <>
          <SliderNum label="Spacing (mm)" min={0.2} max={8} step={0.1} value={params.spacing}
            title="Distance between hatch lines. Smaller = denser, darker tone." onChange={(v) => onChange({ spacing: v })} />
          <SliderNum label="Angle (°)" min={0} max={180} step={5} value={params.angle} hardMax
            title="Base hatch angle; successive tone bands cross it for an engraving look." onChange={(v) => onChange({ angle: v })} />
          <SliderNum label="Tone bands" min={1} max={16} step={1} value={params.levels} hardMax int
            title="How many darkness bands accrue cross-hatch passes, each at its own evenly-spread angle. More = finer tonal range."
            onChange={(v) => onChange({ levels: v })} />
        </>
      )}

      {m === 'pressurehatch' && (
        <>
          <SliderNum label="Spacing (mm)" min={0.2} max={8} step={0.1} value={params.spacing}
            title="Distance between hatch lines. Tone comes from pen pressure, not line density, so this just sets the rake's coarseness." onChange={(v) => onChange({ spacing: v })} />
          <SliderNum label="Angle (°)" min={0} max={180} step={5} value={params.angle} hardMax
            title="Direction of the hatch lines." onChange={(v) => onChange({ angle: v })} />
          <SliderNum label="Contrast" min={0} max={4} step={0.1} value={params.pressureContrast ?? 1} hardMax
            title="Stretch or compress the darkness-to-pressure range around mid grey. Above 1 boosts contrast (for flat source images); below 1 flattens it. 1 is a straight map."
            onChange={(v) => onChange({ pressureContrast: v })} />
          {!pressureOn && (
            <Banner variant="warn">
              This machine profile has no pen pressure, so every line plots at full strength.
            </Banner>
          )}
        </>
      )}

      {m === 'scanlines' && (
        <>
          <SliderNum label="Spacing (mm)" min={0.4} max={8} step={0.1} value={params.spacing}
            title="Distance between scanlines." onChange={(v) => onChange({ spacing: v })} />
          <SliderNum label="Amplitude (mm)" min={0} max={10} step={0.1} value={params.amplitude}
            title="How tall the squiggle gets in the darkest areas. Unbounded — type past the slider to let lines cross." onChange={(v) => onChange({ amplitude: v })} />
          <SliderNum label="Frequency" min={0.1} max={20} step={0.5} value={params.frequency}
            title="How tight the squiggle is (waves per unit length)." onChange={(v) => onChange({ frequency: v })} />
        </>
      )}

      {m === 'spiral' && (
        <>
          <SliderNum label="Pitch (mm)" min={0.3} max={8} step={0.1} value={params.spacing}
            title="Radial gap between successive spiral turns." onChange={(v) => onChange({ spacing: v })} />
          <SliderNum label="Amplitude (mm)" min={0} max={10} step={0.1} value={params.amplitude}
            title="How far the line swells in/out in the darkest areas. Unbounded — type past the slider to let turns cross." onChange={(v) => onChange({ amplitude: v })} />
          <SliderNum label="Frequency" min={0.1} max={20} step={0.5} value={params.frequency}
            title="How fast the line oscillates along the spiral." onChange={(v) => onChange({ frequency: v })} />
        </>
      )}

      {m === 'tsp' && (
        <SliderNum label="Density" min={0} max={1} step={0.01} value={params.detail} hardMax
          title="How many points the single line threads through (weighted toward dark areas). Higher = more detail but slower."
          onChange={(v) => onChange({ detail: v })} />
      )}
      {m === 'voronoi' && (
        <SliderNum label="Density" min={0} max={1} step={0.01} value={params.detail} hardMax
          title="How many Voronoi cells (points weighted toward dark areas). Higher = finer mosaic."
          onChange={(v) => onChange({ detail: v })} />
      )}

      {m === 'flowfield' && (
        <>
          <SliderNum label="Density" min={0} max={1} step={0.01} value={params.detail} hardMax
            title="How many streamlines are seeded (weighted toward dark areas)." onChange={(v) => onChange({ detail: v })} />
          <SliderNum label="Angle (°)" min={0} max={180} step={5} value={params.angle} hardMax
            title="Direction the flow falls back to in flat (edgeless) regions." onChange={(v) => onChange({ angle: v })} />
          <SliderNum label="Length" min={4} max={400} step={1} value={params.flowSteps} hardMax int
            title="Maximum streamline length (integration steps)." onChange={(v) => onChange({ flowSteps: v })} />
        </>
      )}

      {seeded && (
        <Field label="Seed" title="Random arrangement. Re-roll for a different one.">
          <div className="flex min-w-0 items-center gap-2">
            <input
              className={cx(controlClass, 'min-w-0 flex-1')}
              type="text"
              inputMode="numeric"
              value={params.seed}
              onChange={(e) => {
                const v = parseInt(e.target.value, 10)
                if (Number.isFinite(v)) onChange({ seed: Math.max(0, v) })
              }}
            />
            <IconButton
              aria-label="Re-roll seed"
              title="Re-roll: new random arrangement"
              onClick={() => onChange({ seed: Math.floor(Math.random() * 1e9) })}
            >
              <Dices size={16} />
            </IconButton>
          </div>
        </Field>
      )}

      {m !== 'none' && (
        <>
          <Num
            label="Passes"
            title="Number of full passes to plot for this method (1 = single pass)."
            value={params.passes}
            step={1}
            min={1}
            int
            onChange={(v) => onChange({ passes: v })}
          />
          <Field label="Invert" title="Swap ink and paper (render the light areas instead of the dark).">
            <input
              type="checkbox"
              className="h-4 w-4 justify-self-start"
              checked={params.invert}
              onChange={(e) => onChange({ invert: e.target.checked })}
            />
          </Field>
        </>
      )}
    </>
  )
}

/** Per-image area overrides (apply a different method) and exclusions. */
function RasterRegionsSection({
  id,
  params,
  onChange,
  activePenWidth,
  pressureOn,
}: {
  id: string
  params: RasterParams
  onChange: (patch: Partial<RasterParams>) => void
  activePenWidth: number
  pressureOn: boolean
}) {
  const selectedRegionId = useRasterRegions((s) => s.selectedRegionId)
  const drawing = useRasterRegions((s) => s.drawing)
  const shapeKind = useRasterRegions((s) => s.shapeKind)
  const selectRegion = useRasterRegions((s) => s.selectRegion)
  const setShapeKind = useRasterRegions((s) => s.setShapeKind)
  const startDraw = useRasterRegions((s) => s.startDraw)
  const cancelDraw = useRasterRegions((s) => s.cancelDraw)

  const regions = params.regions ?? []
  const isDrawingHere = drawing?.elementId === id
  const selected = regions.find((r) => r.id === selectedRegionId) ?? null
  // Collapsed by default when no regions exist; open by default whenever regions are defined.
  const [open, setOpen] = useState(() => regions.length > 0)

  useEffect(() => {
    if (isDrawingHere || selected) setOpen(true)
  }, [isDrawingHere, selected])

  const setRegions = (next: RasterRegion[]) =>
    onChange({ regions: next.length ? next : undefined })
  const updateRegion = (rid: string, patch: Partial<RasterRegion>) =>
    setRegions(regions.map((r) => (r.id === rid ? { ...r, ...patch } : r)))
  const removeRegion = (rid: string) => {
    if (selectedRegionId === rid) selectRegion(null)
    setRegions(regions.filter((r) => r.id !== rid))
  }
  const moveRegion = (index: number, delta: -1 | 1) => {
    const target = index + delta
    if (target < 0 || target >= regions.length) return
    const next = regions.slice()
    ;[next[index], next[target]] = [next[target], next[index]]
    setRegions(next)
  }

  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        title="Select areas on the image to apply a different tracing method or exclude them. Regions stack in order: later regions override earlier ones."
        onClick={() => setOpen((o) => !o)}
        className="mb-2 mt-5 flex w-full cursor-pointer items-center gap-1.5 text-left text-2xs font-semibold uppercase tracking-wider text-muted transition-colors hover:text-text outline-none focus-visible:text-text"
      >
        <span aria-hidden className={cx('inline-block transition-transform', open && 'rotate-90')}>
          ▶
        </span>
        <span>Regions</span>
        {regions.length > 0 && (
          <span className="ml-auto font-mono text-2xs font-normal tabular-nums text-faint">
            {regions.length}
          </span>
        )}
      </button>
      {open && (
        <>
          <div className="mb-1.5 flex gap-1.5">
            <Button
              variant={isDrawingHere && drawing?.mode === 'method' ? 'primary' : 'default'}
              className="h-7 min-w-0 flex-1 px-2 text-xs"
              title="Drag on the image to select an area that uses its own image method"
              onClick={() =>
                isDrawingHere && drawing?.mode === 'method' ? cancelDraw() : startDraw(id, 'method')
              }
            >
              <Paintbrush size={13} /> Method area
            </Button>
            <Button
              variant={isDrawingHere && drawing?.mode === 'exclude' ? 'primary' : 'default'}
              className="h-7 min-w-0 flex-1 px-2 text-xs"
              title="Drag on the image to exclude an area from tracing"
              onClick={() =>
                isDrawingHere && drawing?.mode === 'exclude' ? cancelDraw() : startDraw(id, 'exclude')
              }
            >
              <Ban size={13} /> Exclude area
            </Button>
          </div>

          <div
            role="radiogroup"
            aria-label="Region shape"
            className="mb-2 grid grid-cols-3 gap-0.5 rounded-md border border-border bg-bg p-0.5"
          >
            {REGION_SHAPES.map(({ kind, label, Icon }) => (
              <button
                key={kind}
                type="button"
                role="radio"
                aria-checked={shapeKind === kind}
                title={`Draw region as ${label.toLowerCase()}`}
                onClick={() => setShapeKind(kind)}
                className={cx(
                  'flex items-center justify-center gap-1 rounded px-1.5 py-1 text-xs font-medium transition-colors outline-none',
                  'focus-visible:ring-2 focus-visible:ring-accent/45',
                  shapeKind === kind ? 'bg-surface text-text shadow-panel' : 'text-muted hover:text-text',
                )}
              >
                <Icon size={12} aria-hidden />
                {label}
              </button>
            ))}
          </div>

          {isDrawingHere && drawing && (
            <Banner
              action={
                <IconButton
                  className="h-6 w-6"
                  aria-label="Cancel drawing region"
                  title="Cancel (Esc)"
                  onClick={cancelDraw}
                >
                  <X size={13} />
                </IconButton>
              }
            >
              Drag on the image to draw {drawing.mode === 'exclude' ? 'an excluded' : 'a method'} area.
            </Banner>
          )}

          {regions.length > 0 && (
            <ul className="mb-2 flex flex-col gap-1">
              {regions.map((r, idx) => {
                const isSel = r.id === selectedRegionId
                const ShapeIcon = REGION_SHAPES.find((s) => s.kind === r.shape.kind)?.Icon ?? Square
                return (
                  <li
                    key={r.id}
                    onClick={() => selectRegion(isSel ? null : r.id)}
                    className={cx(
                      'flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition-colors',
                      isSel ? 'border-accent-border bg-accent-subtle' : 'border-border bg-surface hover:bg-bg',
                    )}
                  >
                    <span
                      className={cx(
                        'h-2.5 w-2.5 shrink-0 rounded-full',
                        !r.enabled
                          ? 'bg-zinc-300'
                          : r.mode === 'exclude'
                            ? 'bg-accent-solid'
                            : 'bg-blue-600',
                      )}
                      aria-hidden
                    />
                    <ShapeIcon size={12} className="shrink-0 text-faint" aria-hidden />
                    <span className={cx('min-w-0 flex-1 truncate font-medium', !r.enabled && 'text-faint line-through')}>
                      {r.mode === 'exclude' ? 'Exclude' : METHOD_LABELS[r.method]}
                    </span>
                    {regions.length > 1 && (
                      <>
                        <IconButton
                          className="h-6 w-6"
                          aria-label="Move region down"
                          title="Move earlier (lower priority)"
                          disabled={idx === 0}
                          onClick={(e) => {
                            e.stopPropagation()
                            moveRegion(idx, -1)
                          }}
                        >
                          <ChevronUp size={13} />
                        </IconButton>
                        <IconButton
                          className="h-6 w-6"
                          aria-label="Move region up"
                          title="Move later (higher priority)"
                          disabled={idx === regions.length - 1}
                          onClick={(e) => {
                            e.stopPropagation()
                            moveRegion(idx, 1)
                          }}
                        >
                          <ChevronDown size={13} />
                        </IconButton>
                      </>
                    )}
                    <IconButton
                      className="h-6 w-6"
                      aria-label={r.enabled ? 'Disable region' : 'Enable region'}
                      title={r.enabled ? 'Disable region' : 'Enable region'}
                      onClick={(e) => {
                        e.stopPropagation()
                        updateRegion(r.id, { enabled: !r.enabled })
                      }}
                    >
                      {r.enabled ? <Eye size={13} /> : <EyeOff size={13} />}
                    </IconButton>
                    <IconButton
                      className="h-6 w-6 hover:text-accent-text"
                      aria-label="Delete region"
                      title="Delete region"
                      onClick={(e) => {
                        e.stopPropagation()
                        removeRegion(r.id)
                      }}
                    >
                      <Trash2 size={13} />
                    </IconButton>
                  </li>
                )
              })}
            </ul>
          )}

          {selected && (
            <div className="mb-2 rounded-md border border-border bg-bg/60 p-2">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-2xs font-semibold uppercase tracking-wider text-muted">
                  Selected region
                </span>
                <button
                  type="button"
                  className="text-2xs text-muted hover:text-text"
                  onClick={() => selectRegion(null)}
                >
                  Done
                </button>
              </div>
              <Field label="Action" title="Apply a specific tracing method in this area, or exclude it entirely.">
                <select
                  className={controlClass}
                  value={selected.mode}
                  onChange={(e) => updateRegion(selected.id, { mode: e.target.value as RegionMode })}
                >
                  <option value="method">Apply method</option>
                  <option value="exclude">Exclude area</option>
                </select>
              </Field>
              {selected.mode === 'method' && (
                <RasterMethodControls
                  params={selected}
                  onChange={(patch) => updateRegion(selected.id, patch)}
                  activePenWidth={activePenWidth}
                  pressureOn={pressureOn}
                />
              )}
              <p className="mt-1 text-2xs text-faint">
                Drag the region on the canvas to move{selected.shape.kind !== 'polygon' ? ' or pull handles to resize' : ''}.
              </p>
            </div>
          )}
        </>
      )}
    </>
  )
}

export function RasterInspector({ id, params }: { id: string; params: RasterParams }) {
  const setParams = useDoc((s) => s.setParams)
  // Every edit re-traces live (debounced, off-thread), so there's no manual Regenerate — just patch.
  const up = (patch: Partial<RasterParams>) => setParams(id, { ...params, ...patch })
  const pressureOn = useDoc((s) => pressureEnabled(s.profile))
  const activePenWidth = useDoc((s) => {
    const el = s.elements.find((e) => e.id === id)
    return penWidthMm(s.profile.pens.find((p) => p.id === el?.pen))
  })

  return (
    <>
      <SectionTitle>Image</SectionTitle>
      <GenerationNote id={id} />
      {!params.imageId && (
        <Banner variant="warn">⚠ Image data missing — re-import this image.</Banner>
      )}
      <RasterMethodControls
        params={params}
        onChange={up}
        activePenWidth={activePenWidth}
        pressureOn={pressureOn}
        allowNone
      />

      <RasterRegionsSection
        key={id}
        id={id}
        params={params}
        onChange={up}
        activePenWidth={activePenWidth}
        pressureOn={pressureOn}
      />

      <SliderNum label="Width (mm)" min={1} max={400} step={1} value={params.targetWidthMm} int
        onChange={(v) => up({ targetWidthMm: v })} />
      <SliderNum label="Height (mm)" min={1} max={400} step={1} value={params.targetHeightMm} int
        onChange={(v) => up({ targetHeightMm: v })} />
      <Field label="Show source" title="Draw the faint source image under the strokes (display only — doesn't affect the plot).">
        <input
          type="checkbox"
          className="h-4 w-4 justify-self-start"
          checked={params.showUnderlay}
          onChange={(e) => up({ showUnderlay: e.target.checked })}
        />
      </Field>
    </>
  )
}

export function ModelInspector({ id, params }: { id: string; params: ModelParams }) {
  const setParams = useDoc((s) => s.setParams)
  // Every edit re-renders live (debounced, off-thread) — orbit drags included.
  const up = (patch: Partial<ModelParams>) => setParams(id, { ...params, ...patch })

  return (
    <>
      <SectionTitle>3D model</SectionTitle>
      {!params.modelId && (
        <Banner variant="warn">⚠ Model data missing — re-import this STL.</Banner>
      )}
      <OrbitPreview modelId={params.modelId} params={params} commit={up} />
      {/* Below the preview (not under the header): its reserved status line doubles as the
          breathing room between the triangle-count caption and the controls. */}
      <GenerationNote id={id} />
      <Field label="Style" title="Occluded removes hidden lines (solid object); transparent draws the full wireframe.">
        <select
          className={controlClass}
          value={params.occluded ? 'occluded' : 'transparent'}
          onChange={(e) => up({ occluded: e.target.value === 'occluded' })}
        >
          <option value="occluded">Occluded</option>
          <option value="transparent">Transparent</option>
        </select>
      </Field>
      <Field label="Projection" title="Perspective foreshortens with distance; orthographic keeps parallel edges parallel (technical-drawing look).">
        <select
          className={controlClass}
          value={params.projection}
          onChange={(e) => up({ projection: e.target.value as ModelProjection })}
        >
          <option value="perspective">Perspective</option>
          <option value="orthographic">Orthographic</option>
        </select>
      </Field>
      <SliderNum label="Edge angle (°)" min={1} max={90} step={1} value={params.creaseAngle} int
        title="Edges between faces meeting at more than this angle are drawn. Lower shows more mesh detail; smooth surfaces keep just their outline."
        onChange={(v) => up({ creaseAngle: v })} />
      <SliderNum label="Width (mm)" min={1} max={400} step={1} value={params.targetWidthMm} int
        onChange={(v) => up({ targetWidthMm: v })} />
      <SliderNum label="Height (mm)" min={1} max={400} step={1} value={params.targetHeightMm} int
        onChange={(v) => up({ targetHeightMm: v })} />
    </>
  )
}

/** One knob for a program's `param` declaration: a slider when it declares a range, a plain
 *  number field otherwise. The element only stores *overrides* — an untouched knob follows the
 *  source default. */
function LogoParamKnob({
  decl, value, onChange,
}: {
  decl: LogoParamDecl
  value: number
  onChange: (v: number) => void
}) {
  if (decl.min !== undefined && decl.max !== undefined) {
    const span = decl.max - decl.min
    // A declared step wins ([min max step]); otherwise integer-looking ranges step by 1.
    const intish = Number.isInteger(decl.min) && Number.isInteger(decl.max) && Number.isInteger(decl.default)
    const step = decl.step ?? (intish && span >= 8 ? 1 : Math.max(span / 100, 0.01))
    const int = intish && Number.isInteger(step) && step >= 1
    return (
      <SliderNum
        label={decl.name}
        min={decl.min}
        max={decl.max}
        step={step}
        int={int}
        hardMax
        value={value}
        onChange={onChange}
      />
    )
  }
  return <Num label={decl.name} value={value} step={decl.step ?? 1} onChange={onChange} />
}

export function LogoInspector({ id, params }: { id: string; params: LogoParams }) {
  const setParams = useDoc((s) => s.setParams)
  const up = (patch: Partial<LogoParams>) => setParams(id, { ...params, ...patch })

  // Parse-only static analysis (memoized on the exact source): param knobs + seed relevance.
  const analysis = analyzeLogo(params.source)
  const setArg = (name: string, v: number) => up({ args: { ...params.args, [name]: v } })

  return (
    <>
      <SectionTitle title="A Logo turtle-graphics program. It re-runs live as you edit; distances are mm.">
        Logo program
      </SectionTitle>
      <GenerationNote id={id} reserveIdle={false} />
      {/* mb matches Field's, and collapses under a following SectionTitle's mt-5 (block flow), so
          the buttons sit right whether params/seed knobs follow or Global optimize comes next. */}
      <div className="mb-1.5 flex gap-2">
        <Button
          className="min-w-0 flex-1"
          title="Open the code editor in the panel under the canvas (or double-click the element)"
          onClick={() => useUI.getState().setCodeDockFor(id)}
        >
          <Code size={15} /> Edit code
        </Button>
        <Button
          className="min-w-0 flex-1"
          title="Save this program to the tool sidebar — click it to stamp copies in any document"
          onClick={async () => {
            const name = await promptDialog({ title: 'Save as tool', initial: 'My tool' })
            if (name) useLogoTools.getState().addTool(name, params.source)
          }}
        >
          <Hammer size={15} /> Save as tool
        </Button>
      </div>
      {analysis.params.length > 0 && (
        <>
          <SectionTitle title="Knobs declared by the program's param statements. Values live on this element; the code keeps its defaults.">
            Parameters
          </SectionTitle>
          {analysis.params.map((decl) => (
            <LogoParamKnob
              key={decl.name}
              decl={decl}
              value={params.args[decl.name] ?? decl.default}
              onChange={(v) => setArg(decl.name, v)}
            />
          ))}
        </>
      )}
      {analysis.usesRandom && (
        <Field label="Seed" title="Seed for the program's random / pick. Re-roll for a new arrangement.">
          <div className="flex min-w-0 items-center gap-2">
            <input
              className={cx(controlClass, 'min-w-0 flex-1')}
              type="text"
              inputMode="numeric"
              value={params.seed}
              onChange={(e) => {
                const v = parseInt(e.target.value, 10)
                if (Number.isFinite(v)) up({ seed: Math.max(0, v) })
              }}
            />
            <IconButton
              aria-label="Re-roll seed"
              title="Re-roll: new random arrangement"
              onClick={() => up({ seed: Math.floor(Math.random() * 1e9) })}
            >
              <Dices size={16} />
            </IconButton>
          </div>
        </Field>
      )}
      <Field
        label="Global optimize"
        title="Off: plot strokes in the order the program drew them. On: let the optimizer reorder this element's strokes with everything else."
      >
        <input
          type="checkbox"
          className="h-4 w-4 justify-self-start"
          checked={params.globalOptimize}
          onChange={(e) => up({ globalOptimize: e.target.checked })}
        />
      </Field>
    </>
  )
}
