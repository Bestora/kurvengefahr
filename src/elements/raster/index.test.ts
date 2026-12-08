import { beforeAll, describe, expect, it } from 'vitest'
import { vectorize_image } from '../../../crate/pkg/kg_core.js'
import { initWasmForTests } from '../../core/wasm/nodeTestInit'
import { partLabel, usesPenWidth } from '../registry'
import { useDoc } from '../../store/document'
import { IDENTITY_TRANSFORM } from '../../core/types'
import {
  useRasterRegions,
  regionDrawPointerDown,
  regionDrawPointerMove,
  regionDrawPointerUp,
} from '../../store/rasterRegions'
import {
  OUTLINE_FILL_PATTERNS,
  defaultRasterParams,
  sanitizeRasterParams,
  type RasterParams,
} from './index'

beforeAll(async () => {
  await initWasmForTests()
})

function solidSquareRgba(size = 40, pad = 6): Uint8Array {
  const rgba = new Uint8Array(size * size * 4)
  rgba.fill(255)
  for (let y = pad; y < size - pad; y++) {
    for (let x = pad; x < size - pad; x++) {
      const i = (y * size + x) * 4
      rgba[i] = 0
      rgba[i + 1] = 0
      rgba[i + 2] = 0
    }
  }
  return rgba
}

describe('outlinefill raster method', () => {
  it('sanitizes fillPattern and fillOverlap and backfills defaults', () => {
    const legacy = sanitizeRasterParams({ method: 'outlinefill' })
    expect(legacy.method).toBe('outlinefill')
    expect(legacy.fillPattern).toBe('concentric')
    expect(legacy.fillOverlap).toBe(0.15)

    const bad = sanitizeRasterParams({ method: 'outlinefill', fillPattern: 'unknown', fillOverlap: 2.5 })
    expect(bad.fillPattern).toBe('concentric')
    expect(bad.fillOverlap).toBe(0.95)

    const valid = sanitizeRasterParams({ method: 'outlinefill', fillPattern: 'lines', fillOverlap: 0.3 })
    expect(valid.fillPattern).toBe('lines')
    expect(valid.fillOverlap).toBe(0.3)
  })

  it('declares pen-width dependency and Outline/Fill part labels', () => {
    const p = { ...defaultRasterParams('img'), method: 'outlinefill' as const }
    expect(usesPenWidth('raster', p)).toBe(true)
    expect(usesPenWidth('raster', { ...p, method: 'contours' as const })).toBe(false)
    expect(partLabel('raster', p, 1)).toBe('Outline')
    expect(partLabel('raster', p, 2)).toBe('Fill')
  })

  it('runs every registered fill pattern through WASM and responds to penWidthMm', () => {
    const rgba = solidSquareRgba()
    const base = {
      ...defaultRasterParams('img', 40, 40, 40, 40),
      method: 'outlinefill' as const,
      threshold: 128,
      simplifyTol: 0.2,
      minArea: 4,
      fillOverlap: 0.1,
      angle: 30,
    }
    for (const def of OUTLINE_FILL_PATTERNS) {
      const thin = vectorize_image(rgba, 40, 40, JSON.stringify({ ...base, fillPattern: def.id, penWidthMm: 0.5 }))
      const thick = vectorize_image(rgba, 40, 40, JSON.stringify({ ...base, fillPattern: def.id, penWidthMm: 2.0 }))
      const thinCount = Math.max(0, thin.offsets.length - 1)
      const thickCount = Math.max(0, thick.offsets.length - 1)
      const thinPts = thin.xy.length / 2
      const thickPts = thick.xy.length / 2
      thin.free()
      thick.free()
      expect(thinCount).toBeGreaterThan(0)
      expect(thickCount).toBeGreaterThan(0)
      // Finer pen needs noticeably more ink geometry to fill the same area.
      expect(thinPts).toBeGreaterThan(thickPts)
    }
  })
})

describe('raster regions (method override and exclude)', () => {
  it('sanitizes regions and tracks pen-width dependency across regions', () => {
    const clean = sanitizeRasterParams({
      method: 'hatch',
      regions: [
        {
          id: 'r1',
          mode: 'method',
          enabled: true,
          shape: { kind: 'rect', x: 0.1, y: 0.2, w: 0.5, h: 0.5 },
          method: 'outlinefill',
          fillPattern: 'spiral',
          fillOverlap: 0.2,
        },
        {
          id: 'r2',
          mode: 'exclude',
          enabled: true,
          shape: { kind: 'ellipse', cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.2 },
        },
        // Malformed shape (zero width) is dropped cleanly.
        {
          id: 'bad',
          mode: 'exclude',
          shape: { kind: 'rect', x: 0.2, y: 0.2, w: 0, h: 0.2 },
        },
      ],
    })
    expect(clean.regions).toHaveLength(2)
    expect(clean.regions![0].method).toBe('outlinefill')
    expect(clean.regions![0].fillPattern).toBe('spiral')
    expect(clean.regions![1].mode).toBe('exclude')
    expect(usesPenWidth('raster', clean)).toBe(true)

    // Disabling the outlinefill region drops pen-width dependency.
    const disabled = {
      ...clean,
      regions: clean.regions!.map((r) => (r.id === 'r1' ? { ...r, enabled: false } : r)),
    }
    expect(usesPenWidth('raster', disabled)).toBe(false)
  })

  it('excludes an area and overrides a selected area with another method through WASM', () => {
    const rgba = solidSquareRgba(40, 0) // solid 40×40 black
    const params = {
      ...defaultRasterParams('img', 40, 40, 40, 40),
      method: 'scanlines' as const,
      spacing: 2,
      amplitude: 0,
      regions: [
        {
          ...defaultRasterParams('img', 40, 40, 40, 40),
          id: 'r-method',
          mode: 'method' as const,
          enabled: true,
          shape: { kind: 'rect' as const, x: 0, y: 0, w: 0.5, h: 1 },
          method: 'hatch' as const,
          spacing: 2,
          angle: 90,
          levels: 1,
        },
        {
          ...defaultRasterParams('img', 40, 40, 40, 40),
          id: 'r-exclude',
          mode: 'exclude' as const,
          enabled: true,
          shape: { kind: 'rect' as const, x: 0.6, y: 0.2, w: 0.3, h: 0.6 },
        },
      ],
    }
    const res = vectorize_image(rgba, 40, 40, JSON.stringify(params))
    const xy = res.xy
    const offsets = res.offsets
    res.free()
    expect(offsets.length).toBeGreaterThan(2)
    // No stroke point may fall strictly inside the excluded rect [24, 36] × [8, 32].
    for (let i = 0; i < xy.length; i += 2) {
      const x = xy[i]
      const y = xy[i + 1]
      expect(x > 24.2 && x < 35.8 && y > 8.2 && y < 31.8).toBe(false)
    }
  })

  it('produces zero strokes for method "none" and switches base to "none" on first apply region', () => {
    const rgba = solidSquareRgba(40, 0)
    const emptyRes = vectorize_image(
      rgba,
      40,
      40,
      JSON.stringify({ ...defaultRasterParams('img', 40, 40, 40, 40), method: 'none' }),
    )
    expect(emptyRes.xy.length).toBe(0)
    emptyRes.free()

    const prevElements = useDoc.getState().elements
    try {
      const elId = 'raster-test-1'
      useDoc.setState({
        elements: [
          {
            id: elId,
            type: 'raster',
            transform: { ...IDENTITY_TRANSFORM },
            pen: 0,
            params: { ...defaultRasterParams('img', 40, 40, 40, 40), method: 'outlinefill' },
          },
        ],
        selectedIds: [elId],
      })

      // Drawing an exclude region first must NOT change the base method.
      useRasterRegions.getState().setShapeKind('rect')
      useRasterRegions.getState().startDraw(elId, 'exclude')
      regionDrawPointerDown({ x: 2, y: 2 })
      regionDrawPointerMove({ x: 10, y: 10 })
      regionDrawPointerUp()
      let p = useDoc.getState().elements[0].params as RasterParams
      expect(p.method).toBe('outlinefill')
      expect(p.regions).toHaveLength(1)

      // Drawing the FIRST 'method' (apply) region switches base method to 'none' and gives the
      // new region the previous base method ('outlinefill').
      useRasterRegions.getState().startDraw(elId, 'method')
      regionDrawPointerDown({ x: 15, y: 15 })
      regionDrawPointerMove({ x: 35, y: 35 })
      regionDrawPointerUp()
      p = useDoc.getState().elements[0].params as RasterParams
      expect(p.method).toBe('none')
      expect(p.regions).toHaveLength(2)
      expect(p.regions![1].mode).toBe('method')
      expect(p.regions![1].method).toBe('outlinefill')

      // If the user switches base back to 'hatch' and adds a SECOND 'method' region, base stays 'hatch'.
      useDoc.getState().setParams(elId, { ...p, method: 'hatch' })
      useRasterRegions.getState().startDraw(elId, 'method')
      regionDrawPointerDown({ x: 2, y: 20 })
      regionDrawPointerMove({ x: 12, y: 35 })
      regionDrawPointerUp()
      p = useDoc.getState().elements[0].params as RasterParams
      expect(p.method).toBe('hatch')
      expect(p.regions).toHaveLength(3)
      expect(p.regions![2].method).toBe('hatch')
    } finally {
      useDoc.setState({ elements: prevElements })
      useRasterRegions.getState().clear()
    }
  })

  it('sanitizes per-method passes and stamps distinct pass counts for base vs regions in WASM', () => {
    const clean = sanitizeRasterParams({
      method: 'hatch',
      passes: 2,
      regions: [
        {
          id: 'r1',
          mode: 'method',
          enabled: true,
          shape: { kind: 'rect', x: 0, y: 0, w: 0.5, h: 1 },
          method: 'contours',
          passes: 4,
        },
        {
          id: 'r2',
          mode: 'method',
          enabled: true,
          shape: { kind: 'rect', x: 0.5, y: 0, w: 0.5, h: 1 },
          method: 'hatch',
          passes: 0,
        },
      ],
    })
    expect(clean.passes).toBe(2)
    expect(clean.regions![0].passes).toBe(4)
    expect(clean.regions![1].passes).toBe(1)

    const rgba = solidSquareRgba(40, 0)
    const params = {
      ...defaultRasterParams('img', 40, 40, 40, 40),
      method: 'scanlines' as const,
      spacing: 4,
      amplitude: 0,
      passes: 2,
      regions: [
        {
          ...defaultRasterParams('img', 40, 40, 40, 40),
          id: 'r-method',
          mode: 'method' as const,
          enabled: true,
          shape: { kind: 'rect' as const, x: 0, y: 0, w: 0.5, h: 1 },
          method: 'hatch' as const,
          spacing: 4,
          angle: 90,
          levels: 1,
          passes: 3,
        },
      ],
    }
    const res = vectorize_image(rgba, 40, 40, JSON.stringify(params))
    const passCounts = new Set(Array.from(res.passes))
    res.free()
    expect(passCounts).toEqual(new Set([2, 3]))
  })
})
