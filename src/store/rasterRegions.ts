// Transient UI state + pointer interaction for drawing and selecting raster image regions
// (method overrides and exclusion areas). Mirrors `canvas/drawing.ts`: lives outside the document
// store so live drag ticks only re-render the region overlay, and commits cleanly via `setParams`.
import { create } from 'zustand'
import { useDoc } from './document'
import { useTools } from './tools'
import { usePreview } from './preview'
import { effectiveTransform, pageToLocal } from '../core/pipeline/place'
import { simplifyPolyline } from '../core/wasm/shapes'
import {
  defaultRasterMethodParams,
  type RasterMethodParams,
  type RasterParams,
  type RasterRegion,
  type RasterRegionShape,
  type RegionMode,
  type RegionShapeKind,
} from '../elements/raster'

export interface NormPt {
  x: number
  y: number
}

export type RegionDraft =
  | { kind: 'rect'; a: NormPt; b: NormPt }
  | { kind: 'ellipse'; a: NormPt; b: NormPt }
  | { kind: 'polygon'; pts: NormPt[] }
  | null

interface RasterRegionsStore {
  /** Selected region id on the currently selected raster element, or null. */
  selectedRegionId: string | null
  /** Active interactive region-draw session on the canvas, or null. */
  drawing: { elementId: string; mode: RegionMode; shape: RegionShapeKind } | null
  /** Sticky preferred shape kind for drawing new regions. */
  shapeKind: RegionShapeKind
  /** Live in-progress drag preview (normalized 0..1 image coords). */
  draft: RegionDraft

  selectRegion: (id: string | null) => void
  setShapeKind: (shape: RegionShapeKind) => void
  startDraw: (elementId: string, mode: RegionMode) => void
  cancelDraw: () => void
  setDraft: (draft: RegionDraft) => void
  clear: () => void
}

export const useRasterRegions = create<RasterRegionsStore>((set, get) => ({
  selectedRegionId: null,
  drawing: null,
  shapeKind: 'rect',
  draft: null,

  selectRegion: (selectedRegionId) => set({ selectedRegionId }),
  setShapeKind: (shapeKind) =>
    set((s) => ({
      shapeKind,
      drawing: s.drawing ? { ...s.drawing, shape: shapeKind } : null,
      draft: null,
    })),
  startDraw: (elementId, mode) => {
    if (usePreview.getState().active) usePreview.getState().exit()
    if (useTools.getState().tool !== 'select') useTools.getState().setTool('select')
    set({ drawing: { elementId, mode, shape: get().shapeKind }, draft: null })
  },
  cancelDraw: () => set({ drawing: null, draft: null }),
  setDraft: (draft) => set({ draft }),
  clear: () => set({ selectedRegionId: null, drawing: null, draft: null }),
}))

const clamp01 = (v: number) => Math.min(1, Math.max(0, v))

/** Map a page-mm point into clamped normalized [0,1]×[0,1] coords on the target raster element. */
function pageToNorm(elementId: string, pagePt: { x: number; y: number }): { pt: NormPt; tw: number; th: number } | null {
  const { elements } = useDoc.getState()
  const el = elements.find((e) => e.id === elementId)
  if (!el || el.type !== 'raster') return null
  const p = el.params as RasterParams
  if (p.targetWidthMm <= 0 || p.targetHeightMm <= 0) return null
  const t = el.parent ? effectiveTransform(el, new Map(elements.map((e) => [e.id, e]))) : el.transform
  const loc = pageToLocal(t, pagePt.x, pagePt.y)
  return {
    pt: { x: clamp01(loc.x / p.targetWidthMm), y: clamp01(loc.y / p.targetHeightMm) },
    tw: p.targetWidthMm,
    th: p.targetHeightMm,
  }
}

/** Shift-constrain a box drag in physical mm so a square/circle stays physically regular. */
function constrainSquare(a: NormPt, b: NormPt, tw: number, th: number): NormPt {
  const dx = (b.x - a.x) * tw
  const dy = (b.y - a.y) * th
  const s = Math.max(Math.abs(dx), Math.abs(dy))
  return {
    x: clamp01(a.x + (Math.sign(dx || 1) * s) / tw),
    y: clamp01(a.y + (Math.sign(dy || 1) * s) / th),
  }
}

/** Seed method params for a newly drawn region: prefer the base image's method when active,
 *  otherwise the most recent method region's settings, otherwise defaults (never `'none'`). */
function seedMethodParams(p: RasterParams): RasterMethodParams {
  const src: RasterMethodParams =
    p.method !== 'none'
      ? p
      : ([...(p.regions ?? [])].reverse().find((r) => r.mode === 'method' && r.method !== 'none') ??
        defaultRasterMethodParams())
  return {
    method: src.method === 'none' ? 'contours' : src.method,
    invert: src.invert,
    seed: src.seed,
    passes: src.passes,
    threshold: src.threshold,
    simplifyTol: src.simplifyTol,
    minArea: src.minArea,
    spacing: src.spacing,
    angle: src.angle,
    levels: src.levels,
    amplitude: src.amplitude,
    frequency: src.frequency,
    pressureContrast: src.pressureContrast,
    detail: src.detail,
    flowSteps: src.flowSteps,
    fillPattern: src.fillPattern,
    fillOverlap: src.fillOverlap,
  }
}

export function regionDrawPointerDown(pagePt: { x: number; y: number }): void {
  const { drawing } = useRasterRegions.getState()
  if (!drawing) return
  const mapped = pageToNorm(drawing.elementId, pagePt)
  if (!mapped) return
  if (drawing.shape === 'rect') {
    useRasterRegions.getState().setDraft({ kind: 'rect', a: mapped.pt, b: mapped.pt })
  } else if (drawing.shape === 'ellipse') {
    useRasterRegions.getState().setDraft({ kind: 'ellipse', a: mapped.pt, b: mapped.pt })
  } else {
    useRasterRegions.getState().setDraft({ kind: 'polygon', pts: [mapped.pt] })
  }
}

export function regionDrawPointerMove(pagePt: { x: number; y: number }, shift = false): void {
  const { drawing, draft } = useRasterRegions.getState()
  if (!drawing || !draft) return
  const mapped = pageToNorm(drawing.elementId, pagePt)
  if (!mapped) return
  if (draft.kind === 'rect' || draft.kind === 'ellipse') {
    const b = shift ? constrainSquare(draft.a, mapped.pt, mapped.tw, mapped.th) : mapped.pt
    useRasterRegions.getState().setDraft({ ...draft, b })
  } else {
    const last = draft.pts[draft.pts.length - 1]
    const dMm = Math.hypot((mapped.pt.x - last.x) * mapped.tw, (mapped.pt.y - last.y) * mapped.th)
    if (dMm >= 0.6) {
      useRasterRegions.getState().setDraft({ kind: 'polygon', pts: [...draft.pts, mapped.pt] })
    }
  }
}

export function regionDrawPointerUp(): void {
  const { drawing, draft } = useRasterRegions.getState()
  if (!drawing || !draft) return
  const el = useDoc.getState().elements.find((e) => e.id === drawing.elementId)
  if (!el || el.type !== 'raster') {
    useRasterRegions.getState().cancelDraw()
    return
  }
  const p = el.params as RasterParams
  const tw = p.targetWidthMm
  const th = p.targetHeightMm

  let shape: RasterRegionShape | null = null
  if (draft.kind === 'rect') {
    const x = Math.min(draft.a.x, draft.b.x)
    const y = Math.min(draft.a.y, draft.b.y)
    const w = Math.abs(draft.b.x - draft.a.x)
    const h = Math.abs(draft.b.y - draft.a.y)
    if (w * tw >= 1 && h * th >= 1) shape = { kind: 'rect', x, y, w, h }
  } else if (draft.kind === 'ellipse') {
    const cx = (draft.a.x + draft.b.x) / 2
    const cy = (draft.a.y + draft.b.y) / 2
    const rx = Math.abs(draft.b.x - draft.a.x) / 2
    const ry = Math.abs(draft.b.y - draft.a.y) / 2
    if (rx * tw >= 0.5 && ry * th >= 0.5) shape = { kind: 'ellipse', cx, cy, rx, ry }
  } else if (draft.pts.length >= 3) {
    const flat = new Float32Array(draft.pts.length * 2)
    draft.pts.forEach((pt, i) => ((flat[i * 2] = pt.x * tw), (flat[i * 2 + 1] = pt.y * th)))
    const kept = simplifyPolyline(flat, 0.6)
    const points: NormPt[] = []
    for (let i = 0; i < kept.length; i += 2) {
      points.push({ x: clamp01(kept[i] / tw), y: clamp01(kept[i + 1] / th) })
    }
    if (points.length >= 3) shape = { kind: 'polygon', points }
  }

  if (!shape) {
    useRasterRegions.getState().setDraft(null)
    return
  }

  const existing = p.regions ?? []
  const isFirstMethodRegion = drawing.mode === 'method' && !existing.some((r) => r.mode === 'method')
  const region: RasterRegion = {
    id: crypto.randomUUID(),
    mode: drawing.mode,
    enabled: true,
    shape,
    ...seedMethodParams(p),
  }
  const nextRegions = [...existing, region]
  // Adding the first "apply method" area switches the base image method to 'none' so only the
  // selected area traces (the user can always switch the base method back if desired).
  useDoc.getState().setParams(el.id, {
    ...p,
    ...(isFirstMethodRegion ? { method: 'none' as const } : {}),
    regions: nextRegions,
  })
  useRasterRegions.setState({ drawing: null, draft: null, selectedRegionId: region.id })
}

/** Handle Esc while drawing or selecting a raster region. Returns true if consumed. */
export function regionKey(e: KeyboardEvent): boolean {
  if (e.key !== 'Escape') return false
  const st = useRasterRegions.getState()
  if (st.draft) {
    st.setDraft(null)
    return true
  }
  if (st.drawing) {
    st.cancelDraw()
    return true
  }
  if (st.selectedRegionId) {
    st.selectRegion(null)
    return true
  }
  return false
}
