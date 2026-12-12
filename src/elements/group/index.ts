// The `group` element: a container whose geometry is simply its member elements composed together
// (each placed by its own group-local transform, recursing for nested containers) — computed in the
// pipeline (core/pipeline/clipGeometry.ts → groupLocalGeometry) and on the canvas by ContainerNode,
// NOT here. Like `clip` it has no generator (empty `generate` → plain sync type, never "dirty") and
// is `multiPen` so members keep their own pens. Members are normal elements tagged `parent`; a group
// (unlike a clip) has no mask. Grouping creates this with an identity transform so members keep their
// page-space positions; moving/scaling the group then transforms them all as one unit.
//
// An SVG import with a declared `viewBox`/`width`/`height` also sets optional `bounds: { w, h }`
// (in group-local mm) so the imported document's full frame is preserved for flipping, alignment,
// rotation, resizing, and selection framing without emitting any plottable marks.
import { registerElement } from '../registry'

export interface GroupParams {
  /** Optional local-mm viewport frame (`[0, 0] → [w, h]`), e.g. from an SVG's `viewBox`/`width`/`height`. */
  bounds?: { w: number; h: number }
}

export const defaultGroupParams = (): GroupParams => ({})

export function sanitizeGroupParams(raw: unknown): GroupParams {
  if (!raw || typeof raw !== 'object') return {}
  const b = (raw as Record<string, unknown>).bounds
  if (b && typeof b === 'object') {
    const w = (b as Record<string, unknown>).w
    const h = (b as Record<string, unknown>).h
    if (typeof w === 'number' && Number.isFinite(w) && w > 0 && typeof h === 'number' && Number.isFinite(h) && h > 0) {
      return { bounds: { w, h } }
    }
  }
  return {}
}

registerElement('group', {
  label: 'Group',
  generate: () => [],
  multiPen: true,
  container: true,
  isLocked: () => false,
  sanitizeParams: sanitizeGroupParams,
  provisionalExtent: (p: GroupParams) =>
    p?.bounds && p.bounds.w > 0 && p.bounds.h > 0 ? { w: p.bounds.w, h: p.bounds.h } : null,
})
