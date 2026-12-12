// SVG import: turn the Rust-parsed shapes (mm geometry + source colour + fill darkness) into native
// `path` elements. The heavy lifting (parse, flatten, occlusion boolean) is in Rust; here we only
// map paint → pen, fill darkness → hatch density, and drop the result onto the page (one undo step).
import { useDoc } from '../store/document'
import { importSvgRaw, type SvgImportShape } from '../core/wasm/shapes'
import { cornerNode, type Contour, type Hatch, type HatchPattern, type PathParams } from '../elements/shapes'
import type { MachineProfile } from '../core/types'

/** usvg resolves physical units to px at this dpi, so px → mm for a physical SVG is 25.4/96. */
export const USVG_DPI = 96
export const MM_PER_IN = 25.4

const PHYS_LEN_RE = /^\s*\+?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?\s*(mm|cm|in|pt|pc)\s*$/i

/** Extract the opening `<svg …>` tag after stripping XML comments and prolog, or null. */
function rootSvgOpenTag(bytes: Uint8Array): string | null {
  const text = new TextDecoder().decode(bytes)
  const stripped = text.replace(/<!--[\s\S]*?-->/g, '')
  const m = stripped.match(/<svg\b[^>]*>/i)
  return m ? m[0] : null
}

/** Does the SVG declare a physical size (mm/cm/in/pt/pc) on its root `<svg>` `width` or `height`
 *  (attribute or inline `style`) rather than pixels/user-units? Used so the import dialog can
 *  default to true 1:1 (no DPI needed). */
export function svgIsPhysical(bytes: Uint8Array): boolean {
  const tag = rootSvgOpenTag(bytes)
  if (!tag) return false
  for (const attr of ['width', 'height']) {
    const m = tag.match(new RegExp(`\\b${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'))
    const val = m?.[1] ?? m?.[2]
    if (val && PHYS_LEN_RE.test(val)) return true
  }
  const styleMatch = tag.match(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i)
  const style = styleMatch?.[1] ?? styleMatch?.[2]
  if (style) {
    for (const decl of style.split(';')) {
      const idx = decl.indexOf(':')
      if (idx < 0) continue
      const k = decl.slice(0, idx).trim().toLowerCase()
      const v = decl.slice(idx + 1).trim()
      if ((k === 'width' || k === 'height') && PHYS_LEN_RE.test(v)) return true
    }
  }
  return false
}

export interface SvgImportOptions {
  /** Subtract upper filled shapes from those beneath so hidden areas don't plot. */
  occlude: boolean
  /** Longest side, in mm, to scale the import into (when `pxToMm` is 0). */
  targetSize: number
  /** Millimetres per usvg px for 1:1 import; `0` = fit to `targetSize`. */
  pxToMm: number
  /** Hatch pattern for filled shapes (`'none'` = import the outline only). */
  fillStyle: HatchPattern
  /** Base hatch spacing (mm) — the densest, used for a fully black fill. */
  density: number
  /** Scale hatch spacing by each fill's darkness (lighter → sparser). */
  mapDensity: boolean
  /** Map each source colour to the nearest palette pen (else everything on pen 0). */
  colorToPen: boolean
  /** Name for the group the imported shapes are collected under (so the tree stays tidy). */
  groupName?: string
  /** Keep the SVG's own coordinates (its origin = the page origin) instead of centring on the bed. */
  keepPosition: boolean
}

export const defaultSvgImportOptions = (): SvgImportOptions => ({
  occlude: true,
  targetSize: 150,
  pxToMm: 0,
  fillStyle: 'lines',
  density: 0.8,
  mapDensity: true,
  colorToPen: true,
  keepPosition: false,
})

function hexRgb(hex: string): { r: number; g: number; b: number } {
  const h = hex.replace('#', '')
  const n = h.length === 3 ? h.split('').map((c) => c + c).join('') : h
  const v = parseInt(n, 16)
  return Number.isFinite(v) ? { r: (v >> 16) & 0xff, g: (v >> 8) & 0xff, b: v & 0xff } : { r: 0, g: 0, b: 0 }
}

/** Nearest palette pen to a packed 0xRRGGBB colour, by squared RGB distance. Returns its pen id. */
export function nearestPen(rgb: number, profile: MachineProfile): number {
  const r = (rgb >> 16) & 0xff
  const g = (rgb >> 8) & 0xff
  const b = rgb & 0xff
  let bestId = profile.pens[0]?.id ?? 0
  let bestD = Infinity
  for (const pen of profile.pens) {
    const c = hexRgb(pen.color)
    const d = (c.r - r) ** 2 + (c.g - g) ** 2 + (c.b - b) ** 2
    if (d < bestD) {
      bestD = d
      bestId = pen.id
    }
  }
  return bestId
}

function hatchFor(shape: SvgImportShape, opts: SvgImportOptions): Hatch {
  // Stroke centreline, or a fill imported "outline only" → just draw the outline.
  if (shape.kind !== 0 || opts.fillStyle === 'none') {
    return { pattern: 'none', spacing: Math.max(0.3, opts.density), angle: 45, stroke: true }
  }
  const d = Math.min(1, Math.max(0.12, shape.darkness)) // clamp so near-white isn't absurdly sparse
  const spacing = opts.mapDensity ? opts.density / d : opts.density
  return { pattern: opts.fillStyle, spacing: Math.max(0.3, spacing), angle: 45, stroke: true }
}

/** Collapse stroke-only path specs (`hatch === 'none'`) into one multi-contour path per pen, so a
 *  line-art import becomes a few editable compound paths instead of hundreds of elements. Filled
 *  shapes are left alone — merging them would let even-odd punch holes where they overlap. */
export function mergePathSpecsByPen<T extends { type: string; params: PathParams; pen: number }>(specs: T[]): T[] {
  const out: T[] = []
  const byPen = new Map<number, { spec: T; contours: Contour[] }>()
  for (const s of specs) {
    if (s.params.hatch.pattern === 'none') {
      const g = byPen.get(s.pen)
      if (g) g.contours.push(...s.params.contours)
      else byPen.set(s.pen, { spec: s, contours: [...s.params.contours] })
    } else {
      out.push(s)
    }
  }
  for (const { spec, contours } of byPen.values()) out.push({ ...spec, params: { ...spec.params, contours } })
  return out
}

/** Translation applied to imported geometry: centre the bounds on the bed, or none. */
export function importOffset(
  b: { minX: number; minY: number; maxX: number; maxY: number },
  bed: { width: number; height: number },
  keepPosition: boolean,
): { x: number; y: number } {
  if (keepPosition) return { x: 0, y: 0 }
  return { x: bed.width / 2 - (b.minX + b.maxX) / 2, y: bed.height / 2 - (b.minY + b.maxY) / 2 }
}

/** Import an SVG's bytes as native path elements. Returns the number of elements created. */
export function addSvgElements(bytes: Uint8Array, opts: SvgImportOptions): number {
  const { shapes, viewport } = importSvgRaw(bytes, opts.occlude, opts.targetSize, opts.pxToMm)
  if (!shapes.length) return 0
  const profile = useDoc.getState().profile

  // Overall bounds (mm, SVG origin). When the SVG declares a viewBox / width / height, keep the
  // shapes in SVG-local coordinates and wrap them in a bounded `group` placed at `(offX, offY)` so
  // the SVG's full document size survives after import (mirroring, aligning, rotating, resizing,
  // and selection framing act on the full SVG document rather than just the tight path bounds).
  const hasFrame = viewport.hasViewport && viewport.width > 0 && viewport.height > 0
  let bounds: { minX: number; minY: number; maxX: number; maxY: number }
  if (hasFrame) {
    bounds = { minX: 0, minY: 0, maxX: viewport.width, maxY: viewport.height }
  } else {
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const s of shapes)
      for (const ring of s.rings)
        for (const p of ring.points) {
          if (p.x < minX) minX = p.x
          if (p.y < minY) minY = p.y
          if (p.x > maxX) maxX = p.x
          if (p.y > maxY) maxY = p.y
        }
    if (!Number.isFinite(minX)) return 0
    bounds = { minX, minY, maxX, maxY }
  }
  const { x: offX, y: offY } = importOffset(bounds, profile.bed, opts.keepPosition)
  // When wrapped in a bounded group, the group's own transform supplies (offX, offY); otherwise
  // bake the offset directly into the path nodes.
  const nodeOffX = hasFrame ? 0 : offX
  const nodeOffY = hasFrame ? 0 : offY

  const specs = shapes
    .map((s) => {
      const contours: Contour[] = s.rings
        .map((ring) => ({
          nodes: ring.points.map((p) => cornerNode(p.x + nodeOffX, p.y + nodeOffY)),
          closed: s.kind === 0 ? true : ring.closed,
        }))
        .filter((c) => c.nodes.length >= 2)
      if (!contours.length) return null
      const params: PathParams = { contours, hatch: hatchFor(s, opts) }
      return { type: 'path', params, pen: opts.colorToPen ? nearestPen(s.rgb, profile) : 0 }
    })
    .filter((s): s is NonNullable<typeof s> => s !== null)

  // Stroke-only shapes collapse to one compound path per pen (fills stay individual).
  const merged = mergePathSpecsByPen(specs)
  if (!merged.length) return 0
  // Bounded SVG imports always stay in a frame-preserving group (even for 1 path); viewport-less
  // SVGs only group when multiple elements were created.
  const group = hasFrame
    ? {
        name: opts.groupName || 'SVG import',
        transform: { x: offX, y: offY },
        bounds: { w: viewport.width, h: viewport.height },
      }
    : merged.length > 1
      ? { name: opts.groupName || 'SVG import' }
      : undefined
  useDoc.getState().addElements(merged, group)
  return merged.length
}
