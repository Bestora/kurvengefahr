import { beforeAll, describe, expect, it } from 'vitest'
import { initWasmForTests } from '../core/wasm/nodeTestInit'
import { useDoc } from '../store/document'
import { PRUSA_MK4 } from '../store/profiles'
import { buildPageGeometry } from '../core/pipeline'
import type { GroupParams } from '../elements/group'
import {
  addSvgElements,
  defaultSvgImportOptions,
  importOffset,
  MM_PER_IN,
  svgIsPhysical,
  USVG_DPI,
} from './importSvg'

const enc = (s: string) => new TextEncoder().encode(s)

function geomBounds() {
  const geom = buildPageGeometry(useDoc.getState().elements)
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (const s of geom)
    for (const p of s.points) {
      if (p.x < x0) x0 = p.x
      if (p.y < y0) y0 = p.y
      if (p.x > x1) x1 = p.x
      if (p.y > y1) y1 = p.y
    }
  return { x0, y0, x1, y1, count: geom.length }
}

beforeAll(async () => {
  await initWasmForTests()
})

describe('importOffset', () => {
  it('centres by default and keeps the SVG origin when asked', () => {
    const b = { minX: 48, minY: 14, maxX: 250, maxY: 196 }
    expect(importOffset(b, { width: 500, height: 630 }, false)).toEqual({ x: 101, y: 210 })
    expect(importOffset(b, { width: 500, height: 630 }, true)).toEqual({ x: 0, y: 0 })
  })
})

describe('svgIsPhysical', () => {
  it('detects physical units on width, height, inline style, and after long headers/comments', () => {
    expect(svgIsPhysical(enc('<svg width="100mm" height="50mm"></svg>'))).toBe(true)
    expect(svgIsPhysical(enc('<svg height="2in" viewBox="0 0 200 100"></svg>'))).toBe(true)
    expect(svgIsPhysical(enc('<svg style="width: 10cm; height: 5cm" viewBox="0 0 100 50"></svg>'))).toBe(true)
    expect(svgIsPhysical(enc(`<!-- ${'x'.repeat(5000)} --><svg width="1.5e2mm" viewBox="0 0 150 100"></svg>`))).toBe(true)
    expect(svgIsPhysical(enc('<svg width="100px" height="50px" viewBox="0 0 100 50"></svg>'))).toBe(false)
    expect(svgIsPhysical(enc('<svg viewBox="0 0 100 50"></svg>'))).toBe(false)
    expect(svgIsPhysical(enc('<svg width="100%" height="100%" viewBox="0 0 100 50"></svg>'))).toBe(false)
  })
})

describe('addSvgElements viewBox / width / height handling', () => {
  it('centres by the SVG viewport, preserves the frame on a group, and clips overflow', () => {
    const prev = useDoc.getState()
    try {
      useDoc.setState({
        profile: { ...structuredClone(PRUSA_MK4), bed: { width: 200, height: 100 } },
        elements: [],
        selectedIds: [],
      })
      // 100×50mm SVG with an off-centre rect at (10..30, 10..20) and an overflowing stroke line.
      // Centring the 100×50 viewport on a 200×100 bed places the group at (+50, +25), so the rect
      // lands at (60..80, 35..45) and the clipped line spans 50..150 on the bed.
      const svg = enc(
        `<svg xmlns="http://www.w3.org/2000/svg" width="100mm" viewBox="0 0 100 50">
          <rect x="10" y="10" width="20" height="10" fill="none" stroke="#000000"/>
          <line x1="-20" y1="25" x2="140" y2="25" stroke="#000000"/>
        </svg>`,
      )
      const created = addSvgElements(svg, {
        ...defaultSvgImportOptions(),
        pxToMm: MM_PER_IN / USVG_DPI,
        keepPosition: false,
      })
      expect(created).toBe(1)
      const group = useDoc.getState().elements.find((e) => e.type === 'group')!
      expect(group).toBeDefined()
      expect((group.params as GroupParams).bounds?.w).toBeCloseTo(100, 1)
      expect((group.params as GroupParams).bounds?.h).toBeCloseTo(50, 1)
      expect(group.transform.x).toBeCloseTo(50, 1)
      expect(group.transform.y).toBeCloseTo(25, 1)
      expect(useDoc.getState().selectedIds).toEqual([group.id])

      const strokes = buildPageGeometry(useDoc.getState().elements)
      expect(strokes).toHaveLength(2)
      const rectXs = strokes[0].points.map((p) => p.x)
      const rectYs = strokes[0].points.map((p) => p.y)
      expect(Math.min(...rectXs)).toBeCloseTo(60, 1)
      expect(Math.max(...rectXs)).toBeCloseTo(80, 1)
      expect(Math.min(...rectYs)).toBeCloseTo(35, 1)
      expect(Math.max(...rectYs)).toBeCloseTo(45, 1)

      const lineXs = strokes[1].points.map((p) => p.x)
      expect(Math.min(...lineXs)).toBeCloseTo(50, 1)
      expect(Math.max(...lineXs)).toBeCloseTo(150, 1)
    } finally {
      useDoc.setState({ profile: prev.profile, elements: prev.elements, selectedIds: prev.selectedIds })
    }
  })

  it('mirrors an imported DIN A4 SVG about the whole A4 document rather than just the path', () => {
    const prev = useDoc.getState()
    try {
      useDoc.setState({
        profile: { ...structuredClone(PRUSA_MK4), bed: { width: 210, height: 297 } },
        elements: [],
        selectedIds: [],
      })
      // DIN A4 (210×297 mm) SVG containing a single 40×30 mm rect near the top-left (20..60, 20..50).
      const a4 = enc(
        `<svg xmlns="http://www.w3.org/2000/svg" width="210mm" height="297mm" viewBox="0 0 210 297">
          <rect x="20" y="20" width="40" height="30" fill="none" stroke="#000000"/>
        </svg>`,
      )
      addSvgElements(a4, {
        ...defaultSvgImportOptions(),
        pxToMm: MM_PER_IN / USVG_DPI,
        keepPosition: true,
      })

      // Before mirroring: rect sits at x: 20..60, y: 20..50.
      let b = geomBounds()
      expect(b.x0).toBeCloseTo(20, 1)
      expect(b.x1).toBeCloseTo(60, 1)
      expect(b.y0).toBeCloseTo(20, 1)
      expect(b.y1).toBeCloseTo(50, 1)

      // Horizontal flip mirrors around x = 105 (centre of 210 mm A4 page) → x: 150..190, y unchanged.
      useDoc.getState().flipSelected('x')
      b = geomBounds()
      expect(b.x0).toBeCloseTo(150, 1)
      expect(b.x1).toBeCloseTo(190, 1)
      expect(b.y0).toBeCloseTo(20, 1)
      expect(b.y1).toBeCloseTo(50, 1)

      // Vertical flip mirrors around y = 148.5 (centre of 297 mm A4 page) → y: 247..277.
      useDoc.getState().flipSelected('y')
      b = geomBounds()
      expect(b.x0).toBeCloseTo(150, 1)
      expect(b.x1).toBeCloseTo(190, 1)
      expect(b.y0).toBeCloseTo(247, 1)
      expect(b.y1).toBeCloseTo(277, 1)

      // Ungrouping preserves the mirrored page coordinates while dropping the A4 frame.
      const groupId = useDoc.getState().selectedIds[0]
      useDoc.getState().ungroup(groupId)
      b = geomBounds()
      expect(b.x0).toBeCloseTo(150, 1)
      expect(b.x1).toBeCloseTo(190, 1)
      expect(b.y0).toBeCloseTo(247, 1)
      expect(b.y1).toBeCloseTo(277, 1)
    } finally {
      useDoc.setState({ profile: prev.profile, elements: prev.elements, selectedIds: prev.selectedIds })
    }
  })
})
