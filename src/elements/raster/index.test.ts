import { beforeAll, describe, expect, it } from 'vitest'
import { vectorize_image } from '../../../crate/pkg/kg_core.js'
import { initWasmForTests } from '../../core/wasm/nodeTestInit'
import { partLabel, usesPenWidth } from '../registry'
import {
  OUTLINE_FILL_PATTERNS,
  defaultRasterParams,
  sanitizeRasterParams,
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
