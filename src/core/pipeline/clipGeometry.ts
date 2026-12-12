// Container geometry + the non-destructive effect stage. A container (`group`/`clip`) has no
// registered generator; its local geometry is its members composed together — a group unions them,
// a clip additionally clips them to a mask member — each member placed by its own container-local
// transform (recursing, pen stamped). `place(…, container.transform)` in buildPageGeometry then
// lifts it to the page, so the container transforms as one nested object.
//
// `effectedLocal` is the single accessor everything that composes/plots/renders uses: it takes the
// pre-effect base geometry (a generator's output, or a container composition of already-effected
// members) and applies the element's own effect stack (Rust). So a member's effects apply inside its
// container, then the container's effects apply over the combined result — a group/clip warp is one
// coherent field. `elementLocalGeometry` is an alias for it.
import type { DocElement, Geometry, Point, Transform } from '../types'
import { generateLocal, getEffectCache, getProvisionalExtent, isContainer, isMultiPen, setEffectCache } from '../../elements/registry'
import { applyMatrix, multiplyMatrix, place, transformToMatrix, type Matrix } from './place'
import { clipToPolygon } from './clip'
import { applyEffectsWasm } from '../wasm/effects'
import { applyDash } from './dash'
import { rectGeometry, ellipseGeometry, polygonGeometry } from '../wasm/shapes'
import { pathOutlineStrokes, type RectParams, type EllipseParams, type PolygonParams, type PathParams } from '../../elements/shapes'

const CLOSE_EPS = 1e-3
const isClosed = (s: { points: Point[] }) =>
  s.points.length >= 3 &&
  Math.hypot(s.points[0].x - s.points[s.points.length - 1].x, s.points[0].y - s.points[s.points.length - 1].y) < CLOSE_EPS

const NO_MEMBERS: Map<string, DocElement[]> = new Map()

/** The element's boundary contours (outline only, no fill), local mm — the clip mask region. Shapes
 *  use their outline; any other type falls back to its closed generated contours (e.g. text outline). */
function maskOutlineLocal(el: DocElement): Geometry {
  if (el.type === 'rect') {
    const p = el.params as RectParams
    return rectGeometry(p.w, p.h, p.cornerRadius)
  }
  if (el.type === 'ellipse') {
    const p = el.params as EllipseParams
    return ellipseGeometry(p.rx, p.ry)
  }
  if (el.type === 'polygon') {
    const p = el.params as PolygonParams
    return polygonGeometry(Math.max(0, p.rx), Math.max(0, p.ry), Math.max(3, Math.floor(p.sides)), p.star, p.innerRatio)
  }
  if (el.type === 'path') {
    const p = el.params as PathParams
    return pathOutlineStrokes(p.contours.filter((c) => c.closed))
  }
  return generateLocal(el).filter(isClosed)
}

/** Pre-effect local geometry: a `clip` computes its clipped composition, a `group` its plain
 *  composition (members placed by their container-local transforms, recursing — each already
 *  effected), everything else uses its registered generator. Exported for the ghost wireframe, which
 *  shows this un-warped shape under an effected element. */
export function baseLocal(el: DocElement, membersOf: Map<string, DocElement[]> = NO_MEMBERS): Geometry {
  if (el.type === 'clip') return clipLocalGeometry(el, membersOf)
  if (el.type === 'group') return groupLocalGeometry(el, membersOf)
  return generateLocal(el)
}

/** Effected local geometry — what the canvas shows and the pipeline plots. Applies the element's
 *  effect stack (Rust) to its base geometry, memoized while the base ref and the `effects` array ref
 *  are both unchanged (so unrelated re-renders skip the effect pass). Returns the base untouched when
 *  there are no enabled effects. `membersOf` is only needed for containers. */
export function effectedLocal(el: DocElement, membersOf: Map<string, DocElement[]> = NO_MEMBERS): Geometry {
  const base = baseLocal(el, membersOf)
  const effects = el.effects
  if (!effects || !effects.some((f) => f.enabled)) return base
  const hit = getEffectCache(el.id)
  if (hit && hit.base === base && hit.effects === effects) return hit.geom
  const geom = applyEffectsWasm(base, effects)
  setEffectCache(el.id, { base, effects, geom })
  return geom
}

/** The local geometry callers compose/plot/render with — effected. */
export const elementLocalGeometry = effectedLocal

/** Stamp an element's per-element pass count onto its strokes (skipped for raster elements, whose
 *  strokes already carry per-method / per-region pass counts from the vectorizer). */
export function applyPasses(geom: Geometry, el: DocElement): Geometry {
  if (el.type === 'raster') return geom
  const n = Math.max(1, Math.round(el.passes ?? 1))
  return n > 1 ? geom.map((s) => ({ ...s, passes: n })) : geom
}

/** A group's local geometry: each member placed by its (group-local) transform, the member's pen
 *  stamped on (unless the member is itself multi-pen), recursing for nested containers. No mask —
 *  just the union, ready for `place(…, group.transform)` in the pipeline / on the canvas. */
export function groupLocalGeometry(group: DocElement, membersOf: Map<string, DocElement[]>): Geometry {
  const out: Geometry = []
  for (const child of membersOf.get(group.id) ?? []) {
    if (child.hidden) continue // hidden member makes no marks
    const childPressure = isMultiPen(child.type) ? undefined : child.pressure
    const local = applyPasses(applyDash(place(elementLocalGeometry(child, membersOf), child.transform, childPressure), child), child)
    const stamped = isMultiPen(child.type) ? local : local.map((s) => ({ ...s, pen: child.pen }))
    out.push(...stamped)
  }
  return out
}

/** A clip's local geometry: each non-mask member placed by its transform (recursing for nested
 *  clips, child pen stamped), clipped to the mask's boundary rings. Per-stroke pens preserved. */
export function clipLocalGeometry(clip: DocElement, membersOf: Map<string, DocElement[]>): Geometry {
  const members = membersOf.get(clip.id) ?? []
  const mask = members.find((m) => m.clipRole === 'mask')
  if (!mask) return []
  const rings = place(maskOutlineLocal(mask), mask.transform)
    .map((s) => s.points)
    .filter((pts) => pts.length >= 3)
  if (!rings.length) return []

  const out: Geometry = []
  for (const child of members) {
    if (child.clipRole === 'mask') continue // the mask (found above) clips even when hidden
    if (child.hidden) continue // hidden content member makes no marks
    const childPressure = isMultiPen(child.type) ? undefined : child.pressure
    const local = applyPasses(applyDash(place(elementLocalGeometry(child, membersOf), child.transform, childPressure), child), child)
    const stamped = isMultiPen(child.type) ? local : local.map((s) => ({ ...s, pen: child.pen }))
    out.push(...clipToPolygon(stamped, rings))
  }
  return out
}

export interface PageBounds {
  x0: number
  y0: number
  x1: number
  y1: number
}

/** Page-space AABB of an element: combines its placed post-effect geometry with any declared
 *  viewport/physical frame (`provisionalExtent`, e.g. SVG group bounds, raster box, 3D model box),
 *  recursing into child frames for containers. Returns null only if an element has neither points
 *  nor a frame. */
export function elementPageBounds(
  el: DocElement,
  membersOf: Map<string, DocElement[]> = NO_MEMBERS,
  pageTransform: Transform = el.transform,
): PageBounds | null {
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  const grow = (x: number, y: number) => {
    if (x < x0) x0 = x
    if (y < y0) y0 = y
    if (x > x1) x1 = x
    if (y > y1) y1 = y
  }
  const addExtent = (node: DocElement, m: Matrix) => {
    const ext = getProvisionalExtent(node.type, node.params)
    if (ext && ext.w > 0 && ext.h > 0) {
      for (const pt of [
        { x: 0, y: 0 },
        { x: ext.w, y: 0 },
        { x: ext.w, y: ext.h },
        { x: 0, y: ext.h },
      ]) {
        const q = applyMatrix(m, pt)
        grow(q.x, q.y)
      }
    }
    if (isContainer(node.type)) {
      for (const child of membersOf.get(node.id) ?? []) {
        if (child.hidden || child.clipRole === 'mask') continue
        addExtent(child, multiplyMatrix(m, transformToMatrix(child.transform)))
      }
    }
  }
  for (const s of place(elementLocalGeometry(el, membersOf), pageTransform))
    for (const p of s.points) grow(p.x, p.y)
  addExtent(el, transformToMatrix(pageTransform))
  return Number.isFinite(x0) ? { x0, y0, x1, y1 } : null
}
