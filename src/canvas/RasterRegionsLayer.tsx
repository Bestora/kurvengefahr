// On-canvas overlay for the selected raster element's regions (method overrides + exclusions):
// shows each region in the image's own local space (composed with any container transform), lets
// the user click to select, drag to move, drag corner handles to resize rect/ellipse regions, and
// renders the live draft while drawing a new region. All drag gestures wrap in beginGesture /
// endGesture so undo collapses each drag into one step.
import { Fragment, useEffect } from 'react'
import { Circle, Ellipse, Group, Line, Rect } from 'react-konva'
import type Konva from 'konva'
import { useDoc } from '../store/document'
import { beginGesture, endGesture } from '../store/history'
import { useRasterRegions } from '../store/rasterRegions'
import { effectiveTransform } from '../core/pipeline/place'
import type { RasterParams, RasterRegion, RasterRegionShape } from '../elements/raster'

const METHOD_STROKE = '#2563eb'
const METHOD_FILL = 'rgba(37, 99, 235, 0.10)'
const METHOD_FILL_SEL = 'rgba(37, 99, 235, 0.18)'
const EXCLUDE_STROKE = '#e5484d'
const EXCLUDE_FILL = 'rgba(229, 72, 77, 0.12)'
const EXCLUDE_FILL_SEL = 'rgba(229, 72, 77, 0.22)'
const DISABLED_STROKE = '#9ca3af'

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

function translateShape(shape: RasterRegionShape, dx: number, dy: number): RasterRegionShape {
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

export function RasterRegionsLayer({ pxPerMm }: { pxPerMm: number }) {
  const elements = useDoc((s) => s.elements)
  const selectedIds = useDoc((s) => s.selectedIds)
  const setParams = useDoc((s) => s.setParams)
  const selectedRegionId = useRasterRegions((s) => s.selectedRegionId)
  const drawing = useRasterRegions((s) => s.drawing)
  const draft = useRasterRegions((s) => s.draft)
  const selectRegion = useRasterRegions((s) => s.selectRegion)

  const el =
    selectedIds.length === 1 ? (elements.find((e) => e.id === selectedIds[0]) ?? null) : null
  const rasterId = el?.type === 'raster' ? el.id : null

  // Clear region UI state whenever selection leaves the raster element.
  useEffect(() => {
    const st = useRasterRegions.getState()
    if (!rasterId) {
      if (st.selectedRegionId || st.drawing || st.draft) st.clear()
      return
    }
    if (st.drawing && st.drawing.elementId !== rasterId) st.cancelDraw()
    const curEl = useDoc.getState().elements.find((e) => e.id === rasterId)
    const regs = (curEl?.params as RasterParams | undefined)?.regions ?? []
    if (st.selectedRegionId && !regs.some((r) => r.id === st.selectedRegionId)) {
      st.selectRegion(null)
    }
  }, [rasterId])

  if (!el || el.type !== 'raster') return null
  const p = el.params as RasterParams
  const regions = p.regions ?? []
  const hasDraft = !!drawing && drawing.elementId === el.id && !!draft
  if (regions.length === 0 && !hasDraft) return null

  const tw = p.targetWidthMm
  const th = p.targetHeightMm
  if (tw <= 0 || th <= 0) return null

  const t = el.parent ? effectiveTransform(el, new Map(elements.map((e) => [e.id, e]))) : el.transform
  const lw = 1.4 / pxPerMm
  const dash = [5 / pxPerMm, 3.5 / pxPerMm]
  const handleR = 4.5 / pxPerMm
  const interactive = !drawing

  const updateRegionShape = (regionId: string, shape: RasterRegionShape) => {
    const latest = useDoc.getState().elements.find((e) => e.id === el.id)
    if (!latest || latest.type !== 'raster') return
    const lp = latest.params as RasterParams
    const next = (lp.regions ?? []).map((r) => (r.id === regionId ? { ...r, shape } : r))
    setParams(el.id, { ...lp, regions: next })
  }

  const stopBubble = (e: Konva.KonvaEventObject<Event>) => {
    e.cancelBubble = true
  }

  const renderRegion = (r: RasterRegion) => {
    const selected = r.id === selectedRegionId
    const stroke = !r.enabled ? DISABLED_STROKE : r.mode === 'exclude' ? EXCLUDE_STROKE : METHOD_STROKE
    const fill = !r.enabled
      ? 'transparent'
      : r.mode === 'exclude'
        ? selected
          ? EXCLUDE_FILL_SEL
          : EXCLUDE_FILL
        : selected
          ? METHOD_FILL_SEL
          : METHOD_FILL
    const strokeWidth = selected ? lw * 1.4 : lw
    const regionDash = selected ? undefined : dash

    const onSelect = (e: Konva.KonvaEventObject<Event>) => {
      e.cancelBubble = true
      selectRegion(r.id)
    }

    const onDragStart = (e: Konva.KonvaEventObject<DragEvent>) => {
      e.cancelBubble = true
      selectRegion(r.id)
      beginGesture()
    }

    if (r.shape.kind === 'rect') {
      const sh = r.shape
      const x = sh.x * tw
      const y = sh.y * th
      const w = sh.w * tw
      const h = sh.h * th

      const corners = [
        { k: 'tl', cx: x, cy: y, fx: x + w, fy: y + h },
        { k: 'tr', cx: x + w, cy: y, fx: x, fy: y + h },
        { k: 'br', cx: x + w, cy: y + h, fx: x, fy: y },
        { k: 'bl', cx: x, cy: y + h, fx: x + w, fy: y },
      ]

      return (
        <Fragment key={r.id}>
          <Rect
            x={x}
            y={y}
            width={w}
            height={h}
            fill={fill}
            stroke={stroke}
            strokeWidth={strokeWidth}
            dash={regionDash}
            listening={interactive}
            draggable={interactive}
            onPointerDown={onSelect}
            onDragStart={onDragStart}
            onDragEnd={(e) => {
              e.cancelBubble = true
              const nx = e.target.x()
              const ny = e.target.y()
              const next = translateShape(sh, (nx - x) / tw, (ny - y) / th)
              if (next.kind === 'rect') {
                e.target.x(next.x * tw)
                e.target.y(next.y * th)
              }
              updateRegionShape(r.id, next)
              endGesture()
            }}
          />
          {selected && interactive &&
            corners.map((c) => (
              <Circle
                key={c.k}
                x={c.cx}
                y={c.cy}
                radius={handleR}
                fill="#ffffff"
                stroke={stroke}
                strokeWidth={lw}
                hitStrokeWidth={12 / pxPerMm}
                draggable
                onPointerDown={stopBubble}
                onDragStart={(e) => {
                  e.cancelBubble = true
                  beginGesture()
                }}
                onDragMove={(e) => {
                  e.cancelBubble = true
                  const px = clamp(e.target.x(), 0, tw)
                  const py = clamp(e.target.y(), 0, th)
                  e.target.x(px)
                  e.target.y(py)
                  const x0 = Math.min(px, c.fx)
                  const y0 = Math.min(py, c.fy)
                  const nw = Math.max(1, Math.abs(px - c.fx))
                  const nh = Math.max(1, Math.abs(py - c.fy))
                  updateRegionShape(r.id, { kind: 'rect', x: x0 / tw, y: y0 / th, w: nw / tw, h: nh / th })
                }}
                onDragEnd={(e) => {
                  e.cancelBubble = true
                  endGesture()
                }}
              />
            ))}
        </Fragment>
      )
    }

    if (r.shape.kind === 'ellipse') {
      const sh = r.shape
      const cx = sh.cx * tw
      const cy = sh.cy * th
      const rx = sh.rx * tw
      const ry = sh.ry * th

      const handles = [
        { k: 'l', hx: cx - rx, hy: cy, axis: 'x' as const },
        { k: 'r', hx: cx + rx, hy: cy, axis: 'x' as const },
        { k: 't', hx: cx, hy: cy - ry, axis: 'y' as const },
        { k: 'b', hx: cx, hy: cy + ry, axis: 'y' as const },
      ]

      return (
        <Fragment key={r.id}>
          <Ellipse
            x={cx}
            y={cy}
            radiusX={rx}
            radiusY={ry}
            fill={fill}
            stroke={stroke}
            strokeWidth={strokeWidth}
            dash={regionDash}
            listening={interactive}
            draggable={interactive}
            onPointerDown={onSelect}
            onDragStart={onDragStart}
            onDragEnd={(e) => {
              e.cancelBubble = true
              const nx = e.target.x()
              const ny = e.target.y()
              const next = translateShape(sh, (nx - cx) / tw, (ny - cy) / th)
              if (next.kind === 'ellipse') {
                e.target.x(next.cx * tw)
                e.target.y(next.cy * th)
              }
              updateRegionShape(r.id, next)
              endGesture()
            }}
          />
          {selected && interactive &&
            handles.map((h) => (
              <Circle
                key={h.k}
                x={h.hx}
                y={h.hy}
                radius={handleR}
                fill="#ffffff"
                stroke={stroke}
                strokeWidth={lw}
                hitStrokeWidth={12 / pxPerMm}
                draggable
                onPointerDown={stopBubble}
                onDragStart={(e) => {
                  e.cancelBubble = true
                  beginGesture()
                }}
                onDragMove={(e) => {
                  e.cancelBubble = true
                  if (h.axis === 'x') {
                    const px = clamp(e.target.x(), 0, tw)
                    e.target.x(px)
                    e.target.y(cy)
                    const nrx = Math.max(0.5, Math.abs(px - cx))
                    updateRegionShape(r.id, { kind: 'ellipse', cx: sh.cx, cy: sh.cy, rx: nrx / tw, ry: sh.ry })
                  } else {
                    const py = clamp(e.target.y(), 0, th)
                    e.target.x(cx)
                    e.target.y(py)
                    const nry = Math.max(0.5, Math.abs(py - cy))
                    updateRegionShape(r.id, { kind: 'ellipse', cx: sh.cx, cy: sh.cy, rx: sh.rx, ry: nry / th })
                  }
                }}
                onDragEnd={(e) => {
                  e.cancelBubble = true
                  endGesture()
                }}
              />
            ))}
        </Fragment>
      )
    }

    // Polygon (lasso)
    const sh = r.shape
    const flat: number[] = []
    for (const pt of sh.points) flat.push(pt.x * tw, pt.y * th)
    return (
      <Line
        key={r.id}
        points={flat}
        closed
        fill={fill}
        stroke={stroke}
        strokeWidth={strokeWidth}
        dash={regionDash}
        listening={interactive}
        draggable={interactive}
        onPointerDown={onSelect}
        onDragStart={onDragStart}
        onDragEnd={(e) => {
          e.cancelBubble = true
          const dx = e.target.x()
          const dy = e.target.y()
          e.target.x(0)
          e.target.y(0)
          updateRegionShape(r.id, translateShape(sh, dx / tw, dy / th))
          endGesture()
        }}
      />
    )
  }

  const renderDraft = () => {
    if (!hasDraft || !draft || !drawing) return null
    const stroke = drawing.mode === 'exclude' ? EXCLUDE_STROKE : METHOD_STROKE
    const fill = drawing.mode === 'exclude' ? EXCLUDE_FILL_SEL : METHOD_FILL_SEL
    if (draft.kind === 'rect') {
      const x = Math.min(draft.a.x, draft.b.x) * tw
      const y = Math.min(draft.a.y, draft.b.y) * th
      const w = Math.abs(draft.b.x - draft.a.x) * tw
      const h = Math.abs(draft.b.y - draft.a.y) * th
      return <Rect x={x} y={y} width={w} height={h} fill={fill} stroke={stroke} strokeWidth={lw * 1.4} dash={dash} listening={false} />
    }
    if (draft.kind === 'ellipse') {
      const cx = ((draft.a.x + draft.b.x) / 2) * tw
      const cy = ((draft.a.y + draft.b.y) / 2) * th
      const rx = (Math.abs(draft.b.x - draft.a.x) / 2) * tw
      const ry = (Math.abs(draft.b.y - draft.a.y) / 2) * th
      return <Ellipse x={cx} y={cy} radiusX={rx} radiusY={ry} fill={fill} stroke={stroke} strokeWidth={lw * 1.4} dash={dash} listening={false} />
    }
    if (draft.pts.length >= 2) {
      const flat: number[] = []
      for (const pt of draft.pts) flat.push(pt.x * tw, pt.y * th)
      return <Line points={flat} closed fill={fill} stroke={stroke} strokeWidth={lw * 1.4} dash={dash} listening={false} />
    }
    return null
  }

  return (
    <Group x={t.x} y={t.y} rotation={t.rotation} scaleX={t.scaleX} scaleY={t.scaleY}>
      {regions.map(renderRegion)}
      {renderDraft()}
    </Group>
  )
}
