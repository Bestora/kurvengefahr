// The raster image element. The source image lives as a blob in IndexedDB (see store/images.ts);
// the document only stores its `imageId` plus the stylization params. Like handwriting, this is an
// **async** type — tracing runs in a Web Worker (loading the blob + decoding the image are async,
// and stylizing a few-MP image is too heavy for the main thread). The controller drives the worker,
// fills the registry cache, and re-renders; `generateLocal` just reads the cached strokes.
//
// One image, many renderings: `method` picks a stylization (outline tracing, hatching, TSP art,
// flow field, spiral, topographic contours, squiggle scanlines). Each is a self-contained Rust routine
// producing the same `Stroke[]`; the params object below is the *union* of every method's knobs, and
// the inspector shows only the active method's subset. All of it is marshalled to Rust as one JSON
// blob (see the vectorize worker) — `raster::Params` is the authoritative schema.
import { registerElement } from '../registry'

/** Stylization method. Each maps to a Rust routine in `crate/src/raster/`. */
export type RasterMethod =
  | 'none' // do nothing (useful when only selected regions should trace)
  | 'contours' // faithful outline tracing
  | 'outlinefill' // pen-width-respecting outline + selectable interior fill
  | 'centerline' // skeleton/centreline tracing for line art (one stroke per line)
  | 'contourmap' // topographic iso-tone lines
  | 'hatch' // engraving-style tonal cross-hatch
  | 'pressurehatch' // even single hatch; tone rides on per-point pen pressure (darker = harder)
  | 'scanlines' // squiggle scanlines (wiggle ∝ darkness)
  | 'tsp' // one continuous line threaded through a density-weighted point cloud
  | 'voronoi' // Voronoi mosaic of a density-weighted point cloud (small cells where dark)
  | 'flowfield' // streamlines flowing along the image's edges
  | 'spiral' // one radially-modulated Archimedean spiral

/** Fill pattern for the `outlinefill` method. Add new patterns to `OUTLINE_FILL_PATTERNS` below
 *  and to `FillPattern` in `crate/src/raster/outline_fill.rs`. */
export type OutlineFillPattern = 'concentric' | 'spiral' | 'lines'

export interface OutlineFillPatternDef {
  id: OutlineFillPattern
  label: string
  /** Whether this pattern takes a fill direction angle (drives the inspector's Angle control). */
  hasAngle?: boolean
}

/** Registry of selectable fill patterns for `outlinefill` (order = dropdown order). */
export const OUTLINE_FILL_PATTERNS: readonly OutlineFillPatternDef[] = [
  { id: 'concentric', label: 'Concentric' },
  { id: 'spiral', label: 'Concentric spiral' },
  { id: 'lines', label: 'Straight lines', hasAngle: true },
]

/** Methods that use a random seed (so the inspector offers a re-roll). */
export const SEEDED_METHODS: ReadonlySet<RasterMethod> = new Set(['tsp', 'voronoi', 'flowfield'])

/** Mode of a raster region: apply a different image method in that area, or exclude it entirely. */
export type RegionMode = 'method' | 'exclude'
/** Shape primitives for selecting a raster region (stored in normalized 0..1 image coords). */
export type RegionShapeKind = 'rect' | 'ellipse' | 'polygon'

export type RasterRegionShape =
  | { kind: 'rect'; x: number; y: number; w: number; h: number }
  | { kind: 'ellipse'; cx: number; cy: number; rx: number; ry: number }
  | { kind: 'polygon'; points: { x: number; y: number }[] }

/** Method-specific tracing knobs shared by both the base image and every `'method'` region. */
export interface RasterMethodParams {
  method: RasterMethod
  /** Flip ink/paper (trace the light areas instead). Shared by all methods. */
  invert: boolean
  /** Seed for the randomized methods (tsp/flowfield). */
  seed: number
  /** Number of plot passes for this method (integer ≥ 1). */
  passes: number

  // --- contours / contourmap / outlinefill ---
  /** Luma threshold 0..255; ink = darker (contours / outlinefill). */
  threshold: number
  /** Elastic-band smoothing / RDP tolerance in mm (contours / outlinefill). */
  simplifyTol: number
  /** Despeckle: drop traced contours under this many px² (contours / outlinefill). */
  minArea: number

  // --- hatch / scanlines / spiral / contourmap ---
  /** Line spacing / spiral pitch in mm. */
  spacing: number
  /** Base hatch / flow / outlinefill line angle in degrees. */
  angle: number
  /** Tone bands (hatch cross-hatch depth; contourmap iso-levels). */
  levels: number
  /** Wiggle amplitude in mm (scanlines / spiral). */
  amplitude: number
  /** Wiggle frequency (scanlines / spiral). */
  frequency: number
  /** Pressure hatch: contrast of the darkness→pressure map (1 = linear, >1 expands, <1 compresses). */
  pressureContrast: number

  // --- tsp / flowfield ---
  /** 0..1 density of sampled points / seeds. */
  detail: number
  /** Flow streamline max length (integration steps). */
  flowSteps: number

  // --- outlinefill ---
  /** Interior fill pattern for `outlinefill` (driven by `OUTLINE_FILL_PATTERNS`). */
  fillPattern: OutlineFillPattern
  /** Overlap between adjacent fill lines as a fraction of the pen width (0..0.95). */
  fillOverlap: number
}

/** An area override or exclusion on a raster image (normalized 0..1 image coordinates). Regions
 *  stack in list order: later regions override earlier ones, and every enabled region carves out
 *  of the base image. */
export interface RasterRegion extends RasterMethodParams {
  id: string
  mode: RegionMode
  enabled: boolean
  shape: RasterRegionShape
}

export interface RasterParams extends RasterMethodParams {
  /** Key into the IndexedDB image store. The authoritative, geometry-affecting input. */
  imageId: string
  /** Stored (post-downsample) pixel dims — cached so the inspector/aspect math needs no blob. */
  naturalWidth: number
  naturalHeight: number
  /** Physical render box in mm; the pixel grid is fit into it (px→mm) and it sizes the canvas
   *  preview. Resize bakes into these (see applyScale). */
  targetWidthMm: number
  targetHeightMm: number
  /** Optional ordered area overrides (`mode: 'method'`) and exclusions (`mode: 'exclude'`). */
  regions?: RasterRegion[]

  /** Display-only: draw the faint source image under the traced strokes. Not a geometry input
   *  (see registry `viewParams`), so toggling it never re-traces. */
  showUnderlay: boolean
}

// Async (worker-backed): no synchronous `generate`. Free singletons in the optimization bag. Resize
// bakes into the physical box so tracing stays crisp at any size (and the element goes dirty →
// Regenerate, like handwriting edits). Single pen.
registerElement('raster', {
  label: 'Image',
  isLocked: () => false,
  sanitizeParams: sanitizeRasterParams,
  applyScale: (p: RasterParams, sx, sy) => ({
    ...p,
    targetWidthMm: p.targetWidthMm * Math.abs(sx),
    targetHeightMm: p.targetHeightMm * Math.abs(sy),
  }),
  // Every method re-traces live (debounced) as params change — they're all fast enough off-thread,
  // so there's no manual "Regenerate" for raster (unlike handwriting's slow model run).
  autoRegenerate: () => true,
  usesPenWidth: (p: RasterParams) =>
    p.method === 'outlinefill' ||
    (p.regions?.some((r) => r.enabled && r.mode === 'method' && r.method === 'outlinefill') ?? false),
  // Tonal hatching tags each tone band (mirrors the band angle formula in crate/src/raster/tone.rs);
  // the contour map tags each iso level; outlinefill splits Outline (1) and Fill (2).
  partLabel: (p: RasterParams, part) => {
    if (p.method === 'contourmap') return `Level ${part}`
    if (p.method === 'outlinefill') return part === 1 ? 'Outline' : 'Fill'
    if (p.method !== 'hatch') return `Part ${part}`
    const angle = (((p.angle + ((part - 1) * 180) / p.levels) % 180) + 180) % 180
    return `Band ${part} (${Math.round(angle * 10) / 10}°)`
  },
  // The mm box the trace is fit into — lets the canvas rescale stale ink to a new size during a
  // resize, instead of flashing the old size until the re-trace lands.
  provisionalExtent: (p: RasterParams) => ({ w: p.targetWidthMm, h: p.targetHeightMm }),
  // `showUnderlay` only affects display, not the strokes → keep it out of the geometry hash.
  viewParams: ['showUnderlay'],
})

const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d)
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
const VALID_METHODS: ReadonlySet<string> = new Set([
  'none', 'contours', 'outlinefill', 'centerline', 'contourmap', 'hatch', 'pressurehatch', 'scanlines',
  'tsp', 'voronoi', 'flowfield', 'spiral',
])
const VALID_FILL_PATTERNS: ReadonlySet<string> = new Set(OUTLINE_FILL_PATTERNS.map((p) => p.id))

export function defaultRasterMethodParams(): RasterMethodParams {
  return {
    method: 'contours',
    invert: false,
    seed: 1,
    passes: 1,
    threshold: 128,
    simplifyTol: 0.3,
    minArea: 8,
    spacing: 1.5,
    angle: 45,
    levels: 4,
    amplitude: 1.2,
    frequency: 5,
    pressureContrast: 1,
    detail: 0.5,
    flowSteps: 80,
    fillPattern: 'concentric',
    fillOverlap: 0.15,
  }
}

function sanitizeMethodParams(p: Record<string, any>, d: RasterMethodParams): RasterMethodParams {
  return {
    method: VALID_METHODS.has(p.method) ? p.method : d.method,
    invert: typeof p.invert === 'boolean' ? p.invert : d.invert,
    seed: Math.max(0, Math.floor(num(p.seed, d.seed))),
    passes: Math.max(1, Math.round(num(p.passes, d.passes))),
    threshold: clamp(num(p.threshold, d.threshold), 0, 255),
    simplifyTol: Math.max(0, num(p.simplifyTol, d.simplifyTol)),
    minArea: Math.max(0, num(p.minArea, d.minArea)),
    spacing: Math.max(0.1, num(p.spacing, d.spacing)),
    angle: num(p.angle, d.angle),
    levels: clamp(Math.floor(num(p.levels, d.levels)), 1, 16),
    amplitude: Math.max(0, num(p.amplitude, d.amplitude)),
    frequency: Math.max(0.1, num(p.frequency, d.frequency)),
    pressureContrast: clamp(num(p.pressureContrast, d.pressureContrast), 0, 4),
    detail: clamp(num(p.detail, d.detail), 0, 1),
    flowSteps: clamp(Math.floor(num(p.flowSteps, d.flowSteps)), 4, 4000),
    fillPattern: VALID_FILL_PATTERNS.has(p.fillPattern) ? p.fillPattern : d.fillPattern,
    fillOverlap: clamp(num(p.fillOverlap, d.fillOverlap), 0, 0.95),
  }
}

function sanitizeRegionShape(raw: unknown): RasterRegionShape | null {
  if (!raw || typeof raw !== 'object') return null
  const s = raw as Record<string, any>
  if (s.kind === 'rect') {
    const x = clamp(num(s.x, 0), 0, 1)
    const y = clamp(num(s.y, 0), 0, 1)
    const w = clamp(num(s.w, 0), 0, 1 - x)
    const h = clamp(num(s.h, 0), 0, 1 - y)
    return w > 1e-4 && h > 1e-4 ? { kind: 'rect', x, y, w, h } : null
  }
  if (s.kind === 'ellipse') {
    const cx = clamp(num(s.cx, 0.5), 0, 1)
    const cy = clamp(num(s.cy, 0.5), 0, 1)
    const rx = clamp(num(s.rx, 0), 0, 1)
    const ry = clamp(num(s.ry, 0), 0, 1)
    return rx > 1e-4 && ry > 1e-4 ? { kind: 'ellipse', cx, cy, rx, ry } : null
  }
  if (s.kind === 'polygon' && Array.isArray(s.points)) {
    const points = s.points
      .filter((pt: unknown): pt is { x: number; y: number } => !!pt && typeof pt === 'object')
      .map((pt) => ({ x: clamp(num((pt as any).x, 0), 0, 1), y: clamp(num((pt as any).y, 0), 0, 1) }))
    return points.length >= 3 ? { kind: 'polygon', points } : null
  }
  return null
}

function sanitizeRegions(raw: unknown): RasterRegion[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const dm = defaultRasterMethodParams()
  const out: RasterRegion[] = []
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue
    const o = r as Record<string, any>
    const shape = sanitizeRegionShape(o.shape)
    if (!shape) continue
    out.push({
      id: typeof o.id === 'string' && o.id ? o.id : crypto.randomUUID(),
      mode: o.mode === 'exclude' ? 'exclude' : 'method',
      enabled: typeof o.enabled === 'boolean' ? o.enabled : true,
      shape,
      ...sanitizeMethodParams(o, dm),
    })
  }
  return out.length ? out : undefined
}

/** Coerce arbitrary (persisted/imported, possibly older or malformed) params into a valid
 *  `RasterParams`. Keeps the element even if `imageId` is missing (it renders as a placeholder; the
 *  blob's existence is the storage layer's concern, not the sanitizer's). */
export function sanitizeRasterParams(raw: unknown): RasterParams {
  const d = defaultRasterParams('')
  const p = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>
  const regions = sanitizeRegions(p.regions)
  return {
    imageId: typeof p.imageId === 'string' ? p.imageId : '',
    naturalWidth: Math.max(0, num(p.naturalWidth, d.naturalWidth)),
    naturalHeight: Math.max(0, num(p.naturalHeight, d.naturalHeight)),
    targetWidthMm: Math.max(0, num(p.targetWidthMm, d.targetWidthMm)),
    targetHeightMm: Math.max(0, num(p.targetHeightMm, d.targetHeightMm)),
    ...sanitizeMethodParams(p, d),
    ...(regions ? { regions } : {}),
    showUnderlay: typeof p.showUnderlay === 'boolean' ? p.showUnderlay : d.showUnderlay,
  }
}

export function defaultRasterParams(
  imageId: string,
  naturalWidth = 0,
  naturalHeight = 0,
  targetWidthMm = 100,
  targetHeightMm = 100,
): RasterParams {
  return {
    imageId,
    naturalWidth,
    naturalHeight,
    targetWidthMm,
    targetHeightMm,
    ...defaultRasterMethodParams(),
    showUnderlay: true,
  }
}
