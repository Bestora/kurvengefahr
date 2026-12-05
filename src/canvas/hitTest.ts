// Pure geometric hit-testing for the Konva canvas layer, replacing Konva's pixel-reading
// `hitCanvas` (`getImageData`) lookup. Privacy-hardened browsers (Brave Shields fingerprinting
// protection, Firefox resistFingerprinting, etc.) add noise to `getImageData()`, which corrupts
// Konva's color-key matching and sends its spiral search marching across the whole canvas onto
// distant shapes. Geometric hit-testing never reads pixels, is immune to canvas farbling, and
// stays exact under arbitrary pan, zoom, rotation, scale, and flip.
import type Konva from 'konva'

type Mat = [number, number, number, number, number, number]

const pointsBoundsCache = new WeakMap<number[], [number, number, number, number]>()

/** Cached local-space AABB `[minX, minY, maxX, maxY]` for a Konva `Line` points array. */
function lineBounds(pts: number[]): [number, number, number, number] {
  const cached = pointsBoundsCache.get(pts)
  if (cached) return cached
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (let i = 0; i < pts.length; i += 2) {
    const x = pts[i]
    const y = pts[i + 1]
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
  }
  const b: [number, number, number, number] = [minX, minY, maxX, maxY]
  pointsBoundsCache.set(pts, b)
  return b
}

function invertMat(m: Mat): Mat | null {
  const [a, b, c, d, e, f] = m
  const det = a * d - b * c
  if (Math.abs(det) < 1e-12) return null
  const ia = d / det
  const ib = -b / det
  const ic = -c / det
  const id = a / det
  return [ia, ib, ic, id, -(ia * e + ic * f), -(ib * e + id * f)]
}

/** Squared distance from point `(px, py)` to segment `(ax, ay)-(bx, by)`. */
export function distSqPointToSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax
  const dy = by - ay
  const lenSq = dx * dx + dy * dy
  if (lenSq <= 1e-12) {
    const ex = px - ax
    const ey = py - ay
    return ex * ex + ey * ey
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq))
  const cx = ax + t * dx
  const cy = ay + t * dy
  const ex = px - cx
  const ey = py - cy
  return ex * ex + ey * ey
}

/** Even-odd ray-casting test for point `(px, py)` inside flat polygon `[x0, y0, x1, y1, ...]`. */
export function pointInPolygon(px: number, py: number, pts: number[]): boolean {
  const n = pts.length >> 1
  if (n < 3) return false
  let inside = false
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = pts[i * 2]
    const yi = pts[i * 2 + 1]
    const xj = pts[j * 2]
    const yj = pts[j * 2 + 1]
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) {
      inside = !inside
    }
  }
  return inside
}

/** Whether a Konva node has a non-identity local transform (used to reuse a Group's inverse). */
function hasLocalTransform(node: Konva.Node): boolean {
  const a = node.attrs
  return !!(
    a.x ||
    a.y ||
    a.rotation ||
    (a.scaleX !== undefined && a.scaleX !== 1) ||
    (a.scaleY !== undefined && a.scaleY !== 1) ||
    a.offsetX ||
    a.offsetY ||
    a.skewX ||
    a.skewY
  )
}

function hitStrokeRawWidth(shape: Konva.Shape): number {
  if (!shape.hasHitStroke()) return 0
  const hsw = shape.hitStrokeWidth()
  if (hsw === 'auto') return shape.strokeWidth() || 0
  return typeof hsw === 'number' && Number.isFinite(hsw) ? hsw : 0
}

function hitTestShape(
  shape: Konva.Shape,
  pos: { x: number; y: number },
  parentMat?: Mat,
  parentInv?: Mat | null,
): boolean {
  const cls = shape.getClassName()
  // Custom `Shape` nodes (e.g. Transformer `.back`): only hit-test if it explicitly opts into
  // whole-area overdraw; all other custom Shapes on our canvas are `listening={false}`.
  if (cls === 'Shape') {
    if (shape.name() === 'back') {
      const tr = shape.getParent() as Konva.Transformer | null
      if (!tr || !tr.shouldOverdrawWholeArea?.()) return false
      const m = shape.getAbsoluteTransform().getMatrix() as Mat
      const inv = invertMat(m)
      if (!inv) return false
      const lx = inv[0] * pos.x + inv[2] * pos.y + inv[4]
      const ly = inv[1] * pos.x + inv[3] * pos.y + inv[5]
      const pad = tr.padding()
      return lx >= -pad && lx <= shape.width() + pad && ly >= -pad && ly <= shape.height() + pad
    }
    return false
  }

  let m: Mat
  let inv: Mat | null
  if (parentMat && parentInv !== undefined && !hasLocalTransform(shape)) {
    m = parentMat
    inv = parentInv
  } else {
    m = shape.getAbsoluteTransform().getMatrix() as Mat
    inv = invertMat(m)
  }
  if (!inv) return false

  const lx = inv[0] * pos.x + inv[2] * pos.y + inv[4]
  const ly = inv[1] * pos.x + inv[3] * pos.y + inv[5]

  if (cls === 'Rect') {
    const rect = shape as Konva.Rect
    const w = rect.width()
    const h = rect.height()
    if (w <= 0 || h <= 0) return false
    const rawW = hitStrokeRawWidth(rect)
    const strokeScaled = rect.strokeScaleEnabled()
    const half = rawW / 2
    const padX = strokeScaled ? half : half * (Math.abs(inv[0]) + Math.abs(inv[2]))
    const padY = strokeScaled ? half : half * (Math.abs(inv[1]) + Math.abs(inv[3]))
    if (rect.fillEnabled()) {
      return lx >= -padX && lx <= w + padX && ly >= -padY && ly <= h + padY
    }
    if (rawW <= 0) return false
    if (lx < -padX || lx > w + padX || ly < -padY || ly > h + padY) return false
    const corners = [0, 0, w, 0, w, h, 0, h]
    return hitPolylineEdges(pos, lx, ly, corners, true, half, strokeScaled, m)
  }

  if (cls === 'Circle') {
    const circle = shape as Konva.Circle
    const customR = circle.getAttr('hitRadius')
    let r = typeof customR === 'number' && Number.isFinite(customR) ? customR : circle.radius()
    if (typeof customR !== 'number') {
      const rawW = hitStrokeRawWidth(circle)
      if (rawW > 0) {
        const half = rawW / 2
        r += circle.strokeScaleEnabled() ? half : half * Math.max(Math.hypot(inv[0], inv[2]), Math.hypot(inv[1], inv[3]))
      }
    }
    return r > 0 && lx * lx + ly * ly <= r * r
  }

  if (cls === 'Ellipse') {
    const ell = shape as Konva.Ellipse
    const rx = ell.radiusX()
    const ry = ell.radiusY()
    if (rx <= 0 || ry <= 0) return false
    const norm = (lx * lx) / (rx * rx) + (ly * ly) / (ry * ry)
    if (ell.fillEnabled() && norm <= 1) return true
    const rawW = hitStrokeRawWidth(ell)
    if (rawW <= 0) return false
    const half = rawW / 2
    const padX = ell.strokeScaleEnabled() ? half : half * (Math.abs(inv[0]) + Math.abs(inv[2]))
    const padY = ell.strokeScaleEnabled() ? half : half * (Math.abs(inv[1]) + Math.abs(inv[3]))
    const outer = (lx * lx) / ((rx + padX) * (rx + padX)) + (ly * ly) / ((ry + padY) * (ry + padY))
    if (outer > 1) return false
    const irx = Math.max(0, rx - padX)
    const iry = Math.max(0, ry - padY)
    if (irx <= 0 || iry <= 0) return true
    return (lx * lx) / (irx * irx) + (ly * ly) / (iry * iry) >= 1
  }

  if (cls === 'Line') {
    const line = shape as Konva.Line
    const pts = line.points()
    if (!pts || pts.length < 4) return false
    const closed = line.closed()
    const fillOn = closed && line.fillEnabled()
    const rawW = hitStrokeRawWidth(line)
    if (!fillOn && rawW <= 0) return false

    const [minX, minY, maxX, maxY] = lineBounds(pts)
    if (fillOn && lx >= minX && lx <= maxX && ly >= minY && ly <= maxY && pointInPolygon(lx, ly, pts)) {
      return true
    }
    if (rawW <= 0) return false

    const strokeScaled = line.strokeScaleEnabled()
    const half = rawW / 2
    const padX = strokeScaled ? half : half * (Math.abs(inv[0]) + Math.abs(inv[2]))
    const padY = strokeScaled ? half : half * (Math.abs(inv[1]) + Math.abs(inv[3]))
    if (lx < minX - padX || lx > maxX + padX || ly < minY - padY || ly > maxY + padY) {
      return false
    }
    return hitPolylineEdges(pos, lx, ly, pts, closed, half, strokeScaled, m)
  }

  return false
}

function hitPolylineEdges(
  pos: { x: number; y: number },
  lx: number,
  ly: number,
  pts: number[],
  closed: boolean,
  half: number,
  strokeScaled: boolean,
  m: Mat,
): boolean {
  const threshSq = half * half
  const n = pts.length >> 1
  const segCount = closed ? n : n - 1
  if (strokeScaled) {
    for (let i = 0; i < segCount; i++) {
      const j = (i + 1) % n
      if (distSqPointToSegment(lx, ly, pts[i * 2], pts[i * 2 + 1], pts[j * 2], pts[j * 2 + 1]) <= threshSq) {
        return true
      }
    }
    return false
  }
  // Screen-space stroke (`strokeScaleEnabled={false}`): measure distance directly in stage px.
  const [a, b, c, d, e, f] = m
  for (let i = 0; i < segCount; i++) {
    const j = (i + 1) % n
    const ax = pts[i * 2]
    const ay = pts[i * 2 + 1]
    const bx = pts[j * 2]
    const by = pts[j * 2 + 1]
    const sax = a * ax + c * ay + e
    const say = b * ax + d * ay + f
    const sbx = a * bx + c * by + e
    const sby = b * bx + d * by + f
    if (distSqPointToSegment(pos.x, pos.y, sax, say, sbx, sby) <= threshSq) {
      return true
    }
  }
  return false
}

function hitTestContainer(container: Konva.Container, pos: { x: number; y: number }): Konva.Shape | null {
  const children = container.getChildren()
  if (!children.length) return null

  // Precompute this container's transform once so children with identity local transforms
  // (like the thousands of `<Line>`s inside `InkStrokes`) avoid redundant matrix inversions.
  const isTr = container.getClassName() === 'Transformer'
  const parentMat = isTr ? undefined : (container.getAbsoluteTransform().getMatrix() as Mat)
  const parentInv = parentMat ? invertMat(parentMat) : undefined

  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i]
    if (!child.visible() || !child.listening()) continue
    if (child.getClassName() === 'Transformer' && (child as Konva.Transformer).nodes().length === 0) {
      continue
    }
    if (child.hasChildren()) {
      const hit = hitTestContainer(child as Konva.Container, pos)
      if (hit) return hit
    } else if (hitTestShape(child as Konva.Shape, pos, parentMat, parentInv)) {
      return child as Konva.Shape
    }
  }
  return null
}

/** Find the topmost listening, visible Konva shape at stage-space `pos` without reading pixels. */
export function geometricLayerIntersection(layer: Konva.Layer, pos: { x: number; y: number }): Konva.Shape | null {
  if (!layer.isListening() || !layer.isVisible()) return null
  return hitTestContainer(layer, pos)
}
