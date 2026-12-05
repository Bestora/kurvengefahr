// Pure page-space geometry & interaction math for raster region overlays: maps normalized [0,1]
// image-space region shapes to/from page mm through the element's effective transform so canvas
// hit-testing, moving, and resizing stay accurate under any translation, rotation, scale, or flip.
import type { Transform } from '../core/types'
import { localToPage, pageToLocal } from '../core/pipeline/place'
import type { RasterRegionShape } from '../elements/raster'

const ELLIPSE_SEGMENTS = 64

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

export function translateShape(shape: RasterRegionShape, dx: number, dy: number): RasterRegionShape {
  if (shape.kind === 'rect') {
    const x = clamp(shape.x + dx, 0, Math.max(0, 1 - shape.w))
    const y = clamp(shape.y + dy, 0, Math.max(0, 1 - shape.h))
    return { kind: 'rect', x, y, w: shape.w, h: shape.h }
  }
  if (shape.kind === 'ellipse') {
    const cx = clamp(shape.cx + dx, 0, 1)
    const cy = clamp(shape.cy + dy, 0, 1)
    return { kind: 'ellipse', cx, cy, rx: shape.rx, ry: shape.ry }
  }
  // Keep polygon inside [0, 1] by clamping the translation delta against its bbox.
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const p of shape.points) {
    minX = Math.min(minX, p.x)
    minY = Math.min(minY, p.y)
    maxX = Math.max(maxX, p.x)
    maxY = Math.max(maxY, p.y)
  }
  const cdx = clamp(dx, -minX, 1 - maxX)
  const cdy = clamp(dy, -minY, 1 - maxY)
  return { kind: 'polygon', points: shape.points.map((p) => ({ x: p.x + cdx, y: p.y + cdy })) }
}

/** Reference anchor point for a region shape in image-local mm (used as the Konva node's `(x, y)`
 *  position so dragging a selected region updates cleanly in page space without shifting its
 *  relative vertex array). */
export function regionAnchorLocal(shape: RasterRegionShape, tw: number, th: number): { x: number; y: number } {
  if (shape.kind === 'rect') return { x: shape.x * tw, y: shape.y * th }
  if (shape.kind === 'ellipse') return { x: shape.cx * tw, y: shape.cy * th }
  const first = shape.points[0]
  return first ? { x: first.x * tw, y: first.y * th } : { x: 0, y: 0 }
}

/** Flatten a region's closed outline into page-space `[x0, y0, x1, y1, ...]` coordinates. */
export function regionOutlinePagePoints(
  shape: RasterRegionShape,
  tw: number,
  th: number,
  t: Transform,
): number[] {
  const flat: number[] = []
  if (shape.kind === 'rect') {
    const x0 = shape.x * tw
    const y0 = shape.y * th
    const x1 = (shape.x + shape.w) * tw
    const y1 = (shape.y + shape.h) * th
    for (const [lx, ly] of [
      [x0, y0],
      [x1, y0],
      [x1, y1],
      [x0, y1],
    ]) {
      const p = localToPage(t, lx, ly)
      flat.push(p.x, p.y)
    }
    return flat
  }
  if (shape.kind === 'ellipse') {
    const cx = shape.cx * tw
    const cy = shape.cy * th
    const rx = shape.rx * tw
    const ry = shape.ry * th
    for (let i = 0; i < ELLIPSE_SEGMENTS; i++) {
      const a = (i / ELLIPSE_SEGMENTS) * Math.PI * 2
      const p = localToPage(t, cx + Math.cos(a) * rx, cy + Math.sin(a) * ry)
      flat.push(p.x, p.y)
    }
    return flat
  }
  for (const pt of shape.points) {
    const p = localToPage(t, pt.x * tw, pt.y * th)
    flat.push(p.x, p.y)
  }
  return flat
}

/** Page-space anchor + vertex offsets relative to that anchor for a draggable region `<Line>`. */
export function regionAnchoredPageGeometry(
  shape: RasterRegionShape,
  tw: number,
  th: number,
  t: Transform,
): { anchor: { x: number; y: number }; points: number[] } {
  const aLoc = regionAnchorLocal(shape, tw, th)
  const anchor = localToPage(t, aLoc.x, aLoc.y)
  const abs = regionOutlinePagePoints(shape, tw, th, t)
  const points = new Array<number>(abs.length)
  for (let i = 0; i < abs.length; i += 2) {
    points[i] = abs[i] - anchor.x
    points[i + 1] = abs[i + 1] - anchor.y
  }
  return { anchor, points }
}

/** Translate a region from a dragged page-space anchor position back into clamped normalized coords. */
export function moveRegionByAnchorPage(
  startShape: RasterRegionShape,
  startAnchorLocal: { x: number; y: number },
  newAnchorPage: { x: number; y: number },
  tw: number,
  th: number,
  t: Transform,
): { shape: RasterRegionShape; anchorPage: { x: number; y: number } } {
  const curLocal = pageToLocal(t, newAnchorPage.x, newAnchorPage.y)
  const next = translateShape(
    startShape,
    (curLocal.x - startAnchorLocal.x) / tw,
    (curLocal.y - startAnchorLocal.y) / th,
  )
  const nextAnchorLocal = regionAnchorLocal(next, tw, th)
  return { shape: next, anchorPage: localToPage(t, nextAnchorLocal.x, nextAnchorLocal.y) }
}

export type RectCornerKey = 'tl' | 'tr' | 'br' | 'bl'

/** Resize one corner of a rect region from a dragged page-space handle position. */
export function resizeRectCornerPage(
  shape: Extract<RasterRegionShape, { kind: 'rect' }>,
  corner: RectCornerKey,
  newHandlePage: { x: number; y: number },
  tw: number,
  th: number,
  t: Transform,
): { shape: Extract<RasterRegionShape, { kind: 'rect' }>; handlePage: { x: number; y: number } } {
  const x0 = shape.x * tw
  const y0 = shape.y * th
  const x1 = (shape.x + shape.w) * tw
  const y1 = (shape.y + shape.h) * th
  const minW = Math.min(1, tw)
  const minH = Math.min(1, th)
  const loc = pageToLocal(t, newHandlePage.x, newHandlePage.y)

  const isLeft = corner === 'tl' || corner === 'bl'
  const isTop = corner === 'tl' || corner === 'tr'
  const fx = isLeft ? x1 : x0
  const fy = isTop ? y1 : y0
  const px = isLeft ? clamp(loc.x, 0, Math.max(0, fx - minW)) : clamp(loc.x, Math.min(tw, fx + minW), tw)
  const py = isTop ? clamp(loc.y, 0, Math.max(0, fy - minH)) : clamp(loc.y, Math.min(th, fy + minH), th)

  const nx0 = Math.min(px, fx)
  const ny0 = Math.min(py, fy)
  const nw = Math.max(minW, Math.abs(px - fx))
  const nh = Math.max(minH, Math.abs(py - fy))
  return {
    shape: { kind: 'rect', x: nx0 / tw, y: ny0 / th, w: nw / tw, h: nh / th },
    handlePage: localToPage(t, px, py),
  }
}

export type EllipseHandleKey = 'l' | 'r' | 't' | 'b'

/** Resize one axis of an ellipse region from a dragged page-space handle position. */
export function resizeEllipseHandlePage(
  shape: Extract<RasterRegionShape, { kind: 'ellipse' }>,
  handle: EllipseHandleKey,
  newHandlePage: { x: number; y: number },
  tw: number,
  th: number,
  t: Transform,
): { shape: Extract<RasterRegionShape, { kind: 'ellipse' }>; handlePage: { x: number; y: number } } {
  const cx = shape.cx * tw
  const cy = shape.cy * th
  const minRx = Math.min(0.5, tw)
  const minRy = Math.min(0.5, th)
  const loc = pageToLocal(t, newHandlePage.x, newHandlePage.y)

  if (handle === 'l' || handle === 'r') {
    const px = handle === 'l' ? clamp(loc.x, 0, cx) : clamp(loc.x, cx, tw)
    const nrx = Math.max(minRx, Math.abs(px - cx))
    const hx = handle === 'l' ? cx - nrx : cx + nrx
    return {
      shape: { kind: 'ellipse', cx: shape.cx, cy: shape.cy, rx: nrx / tw, ry: shape.ry },
      handlePage: localToPage(t, hx, cy),
    }
  }
  const py = handle === 't' ? clamp(loc.y, 0, cy) : clamp(loc.y, cy, th)
  const nry = Math.max(minRy, Math.abs(py - cy))
  const hy = handle === 't' ? cy - nry : cy + nry
  return {
    shape: { kind: 'ellipse', cx: shape.cx, cy: shape.cy, rx: shape.rx, ry: nry / th },
    handlePage: localToPage(t, cx, hy),
  }
}
