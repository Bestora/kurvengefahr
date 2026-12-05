// On-canvas overlay for the selected raster element's regions (method overrides + exclusions):
// renders every region and resize handle directly in page coordinates via `localToPage` /
// `pageToLocal` (mirroring `NodeEditLayer`, avoiding nested Group transform/hit-canvas drift and
// keeping stroke/handle sizes screen-constant under arbitrary move, rotate, scale, or flip).
// Unselected regions only hit-test on their outline (`fillEnabled={false}`) so dragging the
// underlying image over a region's interior works freely; once selected, the region is draggable
// and exposes its resize handles. All drag gestures wrap in beginGesture / endGesture so undo
// collapses each drag into one step.
import { Fragment, useEffect, useRef } from 'react'
import { Circle, Line } from 'react-konva'
import type Konva from 'konva'
import { useDoc } from '../store/document'
import { beginGesture, endGesture } from '../store/history'
import { useRasterRegions } from '../store/rasterRegions'
import { effectiveTransform, localToPage } from '../core/pipeline/place'
import { isCoarsePointer } from '../ui/mobile'
import type { RasterParams, RasterRegion, RasterRegionShape } from '../elements/raster'
import {
  moveRegionByAnchorPage,
  regionAnchoredPageGeometry,
  regionAnchorLocal,
  regionOutlinePagePoints,
  resizeEllipseHandlePage,
  resizeRectCornerPage,
  type EllipseHandleKey,
  type RectCornerKey,
} from './rasterRegionGeom'

const METHOD_STROKE = '#2563eb'
const METHOD_FILL = 'rgba(37, 99, 235, 0.10)'
const METHOD_FILL_SEL = 'rgba(37, 99, 235, 0.18)'
const EXCLUDE_STROKE = '#e5484d'
const EXCLUDE_FILL = 'rgba(229, 72, 77, 0.12)'
const EXCLUDE_FILL_SEL = 'rgba(229, 72, 77, 0.22)'
const DISABLED_STROKE = '#9ca3af'

export function RasterRegionsLayer({ pxPerMm }: { pxPerMm: number }) {
  const elements = useDoc((s) => s.elements)
  const selectedIds = useDoc((s) => s.selectedIds)
  const setParams = useDoc((s) => s.setParams)
  const selectedRegionId = useRasterRegions((s) => s.selectedRegionId)
  const drawing = useRasterRegions((s) => s.drawing)
  const draft = useRasterRegions((s) => s.draft)
  const selectRegion = useRasterRegions((s) => s.selectRegion)

  const moveDragRef = useRef<{
    regionId: string
    startShape: RasterRegionShape
    startAnchorLocal: { x: number; y: number }
  } | null>(null)
  const hoverStageRef = useRef<Konva.Stage | null>(null)

  const clearHoverCursor = () => {
    const st = hoverStageRef.current
    if (st) {
      st.container().style.cursor = ''
      hoverStageRef.current = null
    }
  }

  useEffect(() => clearHoverCursor, [])

  const el =
    selectedIds.length === 1 ? (elements.find((e) => e.id === selectedIds[0]) ?? null) : null
  const rasterId = el?.type === 'raster' ? el.id : null

  // Clear region UI state whenever selection leaves the raster element.
  useEffect(() => {
    const st = useRasterRegions.getState()
    if (!rasterId) {
      clearHoverCursor()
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
  const handleR = 4.5 / pxPerMm
  const borderHitStrokePx = isCoarsePointer() ? 24 : 16
  const hitR = (isCoarsePointer() ? 16 : 9) / pxPerMm
  const hitCircle = (ctx: Konva.Context, shape: Konva.Shape) => {
    ctx.beginPath()
    ctx.arc(0, 0, hitR, 0, Math.PI * 2, false)
    ctx.closePath()
    ctx.fillStrokeShape(shape)
  }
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
    const strokeWidthPx = selected ? 2 : 1.4
    const dashPx = selected ? undefined : [5, 3.5]

    // Unselected regions never capture drags over their interior (so dragging the image itself
    // still works freely): `fillEnabled={false}` ensures Konva's hit canvas only paints the
    // outline stroke (`hitStrokeWidth`), and pressing on the border selects the region immediately
    // (mirroring how `ElementNode` and `NodeEditLayer` select on mousedown/touchstart so slight
    // pointer drift during a click never drops selection).
    if (!selected) {
      const pagePts = regionOutlinePagePoints(r.shape, tw, th, t)
      const selectFromBorder = (e: Konva.KonvaEventObject<Event>) => {
        e.cancelBubble = true
        clearHoverCursor()
        selectRegion(r.id)
      }
      return (
        <Fragment key={r.id}>
          <Line key={`${r.id}-fill`} points={pagePts} closed fill={fill} listening={false} />
          <Line
            key={`${r.id}-border`}
            points={pagePts}
            closed
            fillEnabled={false}
            stroke={stroke}
            strokeWidth={strokeWidthPx}
            strokeScaleEnabled={false}
            dash={dashPx}
            lineCap="round"
            lineJoin="round"
            hitStrokeWidth={borderHitStrokePx}
            listening={interactive}
            onMouseEnter={(e) => {
              const stage = e.target.getStage()
              if (stage) {
                hoverStageRef.current = stage
                stage.container().style.cursor = 'pointer'
              }
            }}
            onMouseLeave={clearHoverCursor}
            onMouseDown={(e) => {
              if (e.evt.button !== 0) return
              selectFromBorder(e)
            }}
            onTouchStart={(e) => {
              if (e.evt.touches.length !== 1) return
              selectFromBorder(e)
            }}
            onClick={selectFromBorder}
            onTap={selectFromBorder}
          />
        </Fragment>
      )
    }

    // Selected region: rendered at its page-space anchor with relative vertices so dragging moves
    // smoothly in page space while resize handles track live.
    const { anchor, points: relPts } = regionAnchoredPageGeometry(r.shape, tw, th, t)
    const body = (
      <Line
        key={`${r.id}-sel`}
        x={anchor.x}
        y={anchor.y}
        points={relPts}
        closed
        fill={fill}
        stroke={stroke}
        strokeWidth={strokeWidthPx}
        strokeScaleEnabled={false}
        lineJoin="round"
        listening={interactive}
        draggable={interactive}
        onPointerDown={stopBubble}
        onDragStart={(e) => {
          e.cancelBubble = true
          moveDragRef.current = {
            regionId: r.id,
            startShape: r.shape,
            startAnchorLocal: regionAnchorLocal(r.shape, tw, th),
          }
          beginGesture()
        }}
        onDragMove={(e) => {
          e.cancelBubble = true
          const drag = moveDragRef.current
          if (!drag || drag.regionId !== r.id) return
          const res = moveRegionByAnchorPage(
            drag.startShape,
            drag.startAnchorLocal,
            { x: e.target.x(), y: e.target.y() },
            tw,
            th,
            t,
          )
          e.target.position(res.anchorPage)
          updateRegionShape(r.id, res.shape)
        }}
        onDragEnd={(e) => {
          e.cancelBubble = true
          const drag = moveDragRef.current
          if (drag && drag.regionId === r.id) {
            const res = moveRegionByAnchorPage(
              drag.startShape,
              drag.startAnchorLocal,
              { x: e.target.x(), y: e.target.y() },
              tw,
              th,
              t,
            )
            e.target.position(res.anchorPage)
            updateRegionShape(r.id, res.shape)
          }
          moveDragRef.current = null
          endGesture()
        }}
      />
    )

    if (r.shape.kind === 'rect') {
      const sh = r.shape
      const x0 = sh.x * tw
      const y0 = sh.y * th
      const x1 = (sh.x + sh.w) * tw
      const y1 = (sh.y + sh.h) * th
      const corners: { k: RectCornerKey; pos: { x: number; y: number } }[] = [
        { k: 'tl', pos: localToPage(t, x0, y0) },
        { k: 'tr', pos: localToPage(t, x1, y0) },
        { k: 'br', pos: localToPage(t, x1, y1) },
        { k: 'bl', pos: localToPage(t, x0, y1) },
      ]
      return (
        <Fragment key={r.id}>
          {body}
          {interactive &&
            corners.map((c) => (
              <Circle
                key={`${r.id}-${c.k}`}
                x={c.pos.x}
                y={c.pos.y}
                radius={handleR}
                hitRadius={hitR}
                hitFunc={hitCircle}
                fill="#ffffff"
                stroke={stroke}
                strokeWidth={lw}
                draggable
                onPointerDown={stopBubble}
                onDragStart={(e) => {
                  e.cancelBubble = true
                  beginGesture()
                }}
                onDragMove={(e) => {
                  e.cancelBubble = true
                  const res = resizeRectCornerPage(sh, c.k, { x: e.target.x(), y: e.target.y() }, tw, th, t)
                  e.target.position(res.handlePage)
                  updateRegionShape(r.id, res.shape)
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
      const handles: { k: EllipseHandleKey; pos: { x: number; y: number } }[] = [
        { k: 'l', pos: localToPage(t, cx - rx, cy) },
        { k: 'r', pos: localToPage(t, cx + rx, cy) },
        { k: 't', pos: localToPage(t, cx, cy - ry) },
        { k: 'b', pos: localToPage(t, cx, cy + ry) },
      ]
      return (
        <Fragment key={r.id}>
          {body}
          {interactive &&
            handles.map((h) => (
              <Circle
                key={`${r.id}-${h.k}`}
                x={h.pos.x}
                y={h.pos.y}
                radius={handleR}
                hitRadius={hitR}
                hitFunc={hitCircle}
                fill="#ffffff"
                stroke={stroke}
                strokeWidth={lw}
                draggable
                onPointerDown={stopBubble}
                onDragStart={(e) => {
                  e.cancelBubble = true
                  beginGesture()
                }}
                onDragMove={(e) => {
                  e.cancelBubble = true
                  const res = resizeEllipseHandlePage(sh, h.k, { x: e.target.x(), y: e.target.y() }, tw, th, t)
                  e.target.position(res.handlePage)
                  updateRegionShape(r.id, res.shape)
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

    return <Fragment key={r.id}>{body}</Fragment>
  }

  const renderDraft = () => {
    if (!hasDraft || !draft || !drawing) return null
    const stroke = drawing.mode === 'exclude' ? EXCLUDE_STROKE : METHOD_STROKE
    const fill = drawing.mode === 'exclude' ? EXCLUDE_FILL_SEL : METHOD_FILL_SEL
    let draftShape: RasterRegionShape | null = null
    if (draft.kind === 'rect') {
      draftShape = {
        kind: 'rect',
        x: Math.min(draft.a.x, draft.b.x),
        y: Math.min(draft.a.y, draft.b.y),
        w: Math.abs(draft.b.x - draft.a.x),
        h: Math.abs(draft.b.y - draft.a.y),
      }
    } else if (draft.kind === 'ellipse') {
      draftShape = {
        kind: 'ellipse',
        cx: (draft.a.x + draft.b.x) / 2,
        cy: (draft.a.y + draft.b.y) / 2,
        rx: Math.abs(draft.b.x - draft.a.x) / 2,
        ry: Math.abs(draft.b.y - draft.a.y) / 2,
      }
    } else if (draft.pts.length >= 2) {
      draftShape = { kind: 'polygon', points: draft.pts }
    }
    if (!draftShape) return null
    const pts = regionOutlinePagePoints(draftShape, tw, th, t)
    return (
      <Line
        points={pts}
        closed
        fill={fill}
        stroke={stroke}
        strokeWidth={2}
        strokeScaleEnabled={false}
        dash={[5, 3.5]}
        lineJoin="round"
        listening={false}
      />
    )
  }

  return (
    <>
      {regions.map(renderRegion)}
      {renderDraft()}
    </>
  )
}
