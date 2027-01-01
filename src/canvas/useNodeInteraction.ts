// Shared canvas interaction for a positioned node (ElementNode, ContainerNode): click-select, the
// grid-snapped multi-node drag (one anchor drives a shared delta), and resize/rotate commit that
// bakes scale into params for shape types (containers/handwriting keep scale in the transform).
// Extracted so a container and an ordinary element drag through exactly the same gesture (one step).
//
// Container members are the exception: their stored transform is *container-local*, but the canvas
// works in page space, so a member drags/transforms solo (no shared gesture) and commits through the
// inverse of its container chain — keeping it pinned under the container while editing in place.
import { useRef } from 'react'
import type Konva from 'konva'
import type { DocElement, Transform } from '../core/types'
import { applyScale, bakesScale, bakesScaleSign } from '../elements/registry'
import { useDoc } from '../store/document'
import { beginGesture, endGesture } from '../store/history'
import { composeTransforms, effectiveTransform, invertTransform } from '../core/pipeline/place'
import { snap } from './snap'
import { consumeLongPress } from './longPress'

const IDENTITY: Transform = { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 }

// The single active group-drag gesture, shared by every (non-member) node. Konva's Transformer drags
// *every* selected node, so each fires onDragMove; the first to start becomes the anchor (owns grid
// snapping + one shared delta), the rest re-assert that delta each frame.
let dragGesture: {
  anchorId: string
  starts: Map<string, { x: number; y: number }>
  dx: number
  dy: number
} | null = null

export interface NodeHandlers {
  onMouseDown: (e: Konva.KonvaEventObject<MouseEvent>) => void
  onTouchStart: (e: Konva.KonvaEventObject<TouchEvent>) => void
  onClick: () => void
  onTap: () => void
  onDragStart: () => void
  onDragMove: (e: Konva.KonvaEventObject<DragEvent>) => void
  onDragEnd: (e: Konva.KonvaEventObject<DragEvent>) => void
  onTransformEnd: (e: Konva.KonvaEventObject<Event>) => void
}

/** Decide how a transform commit should handle `(sx, sy)` for an element type. When `applyScale`
 *  only bakes magnitudes (e.g. raster, model, rect), negative signs stay on the transform so flips
 *  aren't lost on resize/rotate. */
export function resolveScaleCommit(
  type: string,
  sx: number,
  sy: number,
): { bake: boolean; nextSx: number; nextSy: number } {
  if (!bakesScale(type)) return { bake: false, nextSx: sx, nextSy: sy }
  const keepSign = !bakesScaleSign(type)
  const nextSx = keepSign ? (sx < 0 ? -1 : 1) : 1
  const nextSy = keepSign ? (sy < 0 ? -1 : 1) : 1
  const magChanged = Math.abs(Math.abs(sx) - 1) > 1e-6 || Math.abs(Math.abs(sy) - 1) > 1e-6
  const signNeedsBake = !keepSign && (sx < 0 || sy < 0)
  if (magChanged || signNeedsBake) return { bake: true, nextSx, nextSy }
  return { bake: false, nextSx: sx, nextSy: sy }
}

/** The effective page transform of a container member's *parent* (its container chain) — what to
 *  invert to turn a page-space node transform back into the member's stored container-local one. */
function parentChain(element: DocElement): Transform {
  if (!element.parent) return IDENTITY
  const { elements } = useDoc.getState()
  const byId = new Map(elements.map((e) => [e.id, e]))
  const parent = byId.get(element.parent)
  return parent ? effectiveTransform(parent, byId) : IDENTITY
}

/** Konva Group event handlers for a draggable/transformable node, wired to the document store. */
export function useNodeInteraction(element: DocElement): NodeHandlers {
  const select = useDoc((s) => s.select)
  const setTransform = useDoc((s) => s.setTransform)
  const setParams = useDoc((s) => s.setParams)
  const togglePathTransform = useDoc((s) => s.togglePathTransform)

  // A full click (press + release, no drag) on the body of a path that's already the lone selection
  // flips it between control-point editing and the whole-path bounding-box Transformer (a single-path
  // affordance — multi-selection is always Transformer). We arm on press and fire on release so a
  // *drag* to move the path never flips the mode; `onDragStart` disarms once a real drag begins.
  const armed = useRef(false)
  const arm = () => {
    const { selectedIds } = useDoc.getState()
    armed.current =
      element.type === 'path' && selectedIds.length === 1 && selectedIds[0] === element.id
  }
  const fireToggle = () => {
    // The release after a touch long-press is the tail of a menu gesture, not a tap.
    const afterLongPress = consumeLongPress()
    if (armed.current && !afterLongPress) togglePathTransform(element.id)
    armed.current = false
  }

  // A clip member: convert the node's page transform back to clip-local (scale stays in the
  // transform — baking through a transformed chain is ambiguous).
  const commitMember = (node: Konva.Node) => {
    const chain = parentChain(element)
    const pageT: Transform = { x: node.x(), y: node.y(), rotation: node.rotation(), scaleX: node.scaleX(), scaleY: node.scaleY() }
    setTransform(element.id, composeTransforms(invertTransform(chain), pageT))
  }

  const commitTop = (node: Konva.Node) => {
    const sx = node.scaleX()
    const sy = node.scaleY()
    const { bake, nextSx, nextSy } = resolveScaleCommit(element.type, sx, sy)
    if (bake) {
      setParams(element.id, applyScale(element.type, element.params, sx, sy))
      node.scaleX(nextSx)
      node.scaleY(nextSy)
    }
    setTransform(element.id, { x: node.x(), y: node.y(), rotation: node.rotation(), scaleX: nextSx, scaleY: nextSy })
  }

  const isMember = !!element.parent

  return {
    onMouseDown: (e) => {
      const additive = e.evt.shiftKey || e.evt.metaKey || e.evt.ctrlKey
      armed.current = false
      if (additive) select(element.id, true)
      else if (!useDoc.getState().selectedIds.includes(element.id)) select(element.id, false)
      else arm() // already the lone selection — a plain click (no drag) toggles on release
    },
    onTouchStart: () => {
      armed.current = false
      if (!useDoc.getState().selectedIds.includes(element.id)) select(element.id)
      else arm()
    },
    onClick: fireToggle,
    onTap: fireToggle,
    onDragStart: () => {
      armed.current = false // a real drag (past Konva's drag threshold) is a move, never a toggle
      beginGesture()
      if (isMember || dragGesture) return
      const { selectedIds, elements } = useDoc.getState()
      const group = selectedIds.includes(element.id) ? selectedIds : [element.id]
      const starts = new Map<string, { x: number; y: number }>()
      for (const id of group) {
        const o = elements.find((x) => x.id === id)
        if (o) starts.set(id, { x: o.transform.x, y: o.transform.y })
      }
      dragGesture = { anchorId: element.id, starts, dx: 0, dy: 0 }
    },
    onDragMove: (e) => {
      // A clip member drags solo in page space; we store the inverse-composed local transform, so it
      // re-renders right back under the pointer.
      if (isMember) {
        const sp = snap({ x: e.target.x(), y: e.target.y() }, !!e.evt.altKey)
        e.target.position(sp)
        commitMember(e.target)
        return
      }
      const g = dragGesture
      if (g && element.id === g.anchorId) {
        const start = g.starts.get(element.id)!
        const sp = snap({ x: e.target.x(), y: e.target.y() }, !!e.evt.altKey)
        g.dx = sp.x - start.x
        g.dy = sp.y - start.y
        const stage = e.target.getStage()
        for (const [id, s] of g.starts) {
          const nx = s.x + g.dx
          const ny = s.y + g.dy
          setTransform(id, { x: nx, y: ny })
          const node = id === element.id ? e.target : stage?.findOne('#' + id)
          node?.position({ x: nx, y: ny })
        }
      } else if (g) {
        const s = g.starts.get(element.id)
        if (s) e.target.position({ x: s.x + g.dx, y: s.y + g.dy })
      } else {
        const sp = snap({ x: e.target.x(), y: e.target.y() }, !!e.evt.altKey)
        e.target.position(sp)
        setTransform(element.id, { x: sp.x, y: sp.y })
      }
    },
    onDragEnd: (e) => {
      if (isMember) commitMember(e.target)
      else setTransform(element.id, { x: e.target.x(), y: e.target.y() })
      dragGesture = null
      endGesture()
      // Ensure hit-canvas redraws after Konva finishes tearing down the drag (sibling overlays
      // moved during onDragMove while Konva suppressed hit-graph draws).
      e.target.getLayer()?.batchDraw()
    },
    onTransformEnd: (e) => {
      beginGesture()
      if (isMember) commitMember(e.target)
      else commitTop(e.target)
      endGesture()
    },
  }
}
