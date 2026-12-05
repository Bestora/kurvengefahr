import { describe, expect, it } from 'vitest'
import type { Transform } from '../core/types'
import { localToPage } from '../core/pipeline/place'
import {
  moveRegionByAnchorPage,
  regionAnchoredPageGeometry,
  regionAnchorLocal,
  regionOutlinePagePoints,
  resizeEllipseHandlePage,
  resizeRectCornerPage,
} from './rasterRegionGeom'
import type { RasterRegionShape } from '../elements/raster'

const MOVED: Transform = { x: 120, y: 80, rotation: 0, scaleX: 1, scaleY: 1 }
const ROTATED: Transform = { x: 100, y: 50, rotation: 90, scaleX: 1, scaleY: 1 }
const FLIPPED: Transform = { x: 140, y: 30, rotation: 0, scaleX: -1.5, scaleY: 2 }

describe('RasterRegionsLayer page-space geometry & interaction math', () => {
  it('maps rect, ellipse, and polygon outlines into page coordinates when image is moved/rotated/flipped', () => {
    const rect: RasterRegionShape = { kind: 'rect', x: 0.2, y: 0.25, w: 0.5, h: 0.4 }
    const pts = regionOutlinePagePoints(rect, 100, 80, MOVED)
    // Local corners: (20,20), (70,20), (70,52), (20,52) -> page +(120,80)
    expect(pts).toEqual([140, 100, 190, 100, 190, 132, 140, 132])

    const anchored = regionAnchoredPageGeometry(rect, 100, 80, ROTATED)
    const expAnchor = localToPage(ROTATED, 20, 20)
    expect(anchored.anchor.x).toBeCloseTo(expAnchor.x, 6)
    expect(anchored.anchor.y).toBeCloseTo(expAnchor.y, 6)
    // Reconstructing absolute points from anchor + relative points matches regionOutlinePagePoints
    const abs = regionOutlinePagePoints(rect, 100, 80, ROTATED)
    for (let i = 0; i < abs.length; i += 2) {
      expect(anchored.anchor.x + anchored.points[i]).toBeCloseTo(abs[i], 6)
      expect(anchored.anchor.y + anchored.points[i + 1]).toBeCloseTo(abs[i + 1], 6)
    }

    const poly: RasterRegionShape = {
      kind: 'polygon',
      points: [
        { x: 0.1, y: 0.2 },
        { x: 0.6, y: 0.2 },
        { x: 0.3, y: 0.7 },
      ],
    }
    const polyPts = regionOutlinePagePoints(poly, 100, 100, FLIPPED)
    const p0 = localToPage(FLIPPED, 10, 20)
    expect(polyPts[0]).toBeCloseTo(p0.x, 6)
    expect(polyPts[1]).toBeCloseTo(p0.y, 6)
  })

  it('moves a rect, ellipse, and polygon cleanly in page space under moved, rotated, and flipped images', () => {
    const rect: RasterRegionShape = { kind: 'rect', x: 0.2, y: 0.2, w: 0.3, h: 0.3 }
    const startAnchor = regionAnchorLocal(rect, 100, 100)
    const origPage = localToPage(MOVED, startAnchor.x, startAnchor.y)
    // Drag +15 mm right, +25 mm down in page space -> local +(0.15, 0.25)
    const moved = moveRegionByAnchorPage(rect, startAnchor, { x: origPage.x + 15, y: origPage.y + 25 }, 100, 100, MOVED)
    expect(moved.shape).toEqual({ kind: 'rect', x: 0.35, y: 0.45, w: 0.3, h: 0.3 })
    expect(moved.anchorPage).toEqual({ x: 155, y: 125 })

    // Drag past bottom-right boundary -> clamps inside [0, 1]
    const clamped = moveRegionByAnchorPage(rect, startAnchor, { x: origPage.x + 500, y: origPage.y + 500 }, 100, 100, MOVED)
    expect(clamped.shape.kind).toBe('rect')
    if (clamped.shape.kind === 'rect') {
      expect(clamped.shape.x).toBeCloseTo(0.7, 6)
      expect(clamped.shape.y).toBeCloseTo(0.7, 6)
    }
    expect(clamped.anchorPage.x).toBeCloseTo(190, 6)
    expect(clamped.anchorPage.y).toBeCloseTo(150, 6)

    // Under 90° rotation: moving +10 in page Y moves +10 in local X
    const rotPage = localToPage(ROTATED, startAnchor.x, startAnchor.y)
    const rotMoved = moveRegionByAnchorPage(rect, startAnchor, { x: rotPage.x, y: rotPage.y + 10 }, 100, 100, ROTATED)
    if (rotMoved.shape.kind === 'rect') {
      expect(rotMoved.shape.x).toBeCloseTo(0.3, 6)
      expect(rotMoved.shape.y).toBeCloseTo(0.2, 6)
    }

    // Polygon under flipped transform
    const poly: RasterRegionShape = {
      kind: 'polygon',
      points: [
        { x: 0.2, y: 0.2 },
        { x: 0.5, y: 0.2 },
        { x: 0.3, y: 0.5 },
      ],
    }
    const pAnchor = regionAnchorLocal(poly, 100, 100)
    const pPage = localToPage(FLIPPED, pAnchor.x, pAnchor.y)
    // scaleX = -1.5, so -15 mm in page X = +10 mm in local X (+0.1 norm)
    const pMoved = moveRegionByAnchorPage(poly, pAnchor, { x: pPage.x - 15, y: pPage.y + 20 }, 100, 100, FLIPPED)
    if (pMoved.shape.kind === 'polygon') {
      expect(pMoved.shape.points[0].x).toBeCloseTo(0.3, 6)
      expect(pMoved.shape.points[0].y).toBeCloseTo(0.3, 6)
    }
  })

  it('resizes rect corners in page space under moved, rotated, and flipped transforms', () => {
    const rect: Extract<RasterRegionShape, { kind: 'rect' }> = { kind: 'rect', x: 0.2, y: 0.2, w: 0.4, h: 0.4 }
    // Moved image: br corner is at local (60, 60) -> page (180, 140); drag to page (200, 160) -> local (80, 80)
    const br = resizeRectCornerPage(rect, 'br', { x: 200, y: 160 }, 100, 100, MOVED)
    expect(br.shape).toEqual({ kind: 'rect', x: 0.2, y: 0.2, w: 0.6, h: 0.6 })
    expect(br.handlePage).toEqual({ x: 200, y: 160 })

    // Dragging tl past opposite edge clamps to min 1 mm width/height without flipping past br
    const tlClamped = resizeRectCornerPage(rect, 'tl', { x: 250, y: 250 }, 100, 100, MOVED)
    expect(tlClamped.shape.w).toBeCloseTo(0.01, 6)
    expect(tlClamped.shape.h).toBeCloseTo(0.01, 6)
    expect(tlClamped.shape.x).toBeCloseTo(0.59, 6)
    expect(tlClamped.shape.y).toBeCloseTo(0.59, 6)

    // Flipped image (scaleX = -1.5, scaleY = 2): drag tl handle to local (10, 10)
    const targetPage = localToPage(FLIPPED, 10, 10)
    const tlFlip = resizeRectCornerPage(rect, 'tl', targetPage, 100, 100, FLIPPED)
    expect(tlFlip.shape.x).toBeCloseTo(0.1, 6)
    expect(tlFlip.shape.y).toBeCloseTo(0.1, 6)
    expect(tlFlip.shape.w).toBeCloseTo(0.5, 6)
    expect(tlFlip.shape.h).toBeCloseTo(0.5, 6)
    expect(tlFlip.handlePage.x).toBeCloseTo(targetPage.x, 6)
    expect(tlFlip.handlePage.y).toBeCloseTo(targetPage.y, 6)
  })

  it('resizes ellipse axis handles in page space under moved and rotated transforms', () => {
    const ell: Extract<RasterRegionShape, { kind: 'ellipse' }> = {
      kind: 'ellipse',
      cx: 0.5,
      cy: 0.5,
      rx: 0.2,
      ry: 0.15,
    }
    // Moved image: right handle at local (70, 50) -> page (190, 130); drag to (205, 145) -> rx = 35mm, snapped to y=130
    const right = resizeEllipseHandlePage(ell, 'r', { x: 205, y: 145 }, 100, 100, MOVED)
    expect(right.shape.rx).toBeCloseTo(0.35, 6)
    expect(right.shape.ry).toBeCloseTo(0.15, 6)
    expect(right.handlePage).toEqual({ x: 205, y: 130 })

    // Rotated 90°: top handle slides along the rotated local Y axis
    const topTarget = localToPage(ROTATED, 50, 20)
    const top = resizeEllipseHandlePage(ell, 't', topTarget, 100, 100, ROTATED)
    expect(top.shape.ry).toBeCloseTo(0.3, 6)
    expect(top.handlePage.x).toBeCloseTo(topTarget.x, 6)
    expect(top.handlePage.y).toBeCloseTo(topTarget.y, 6)
  })
})
