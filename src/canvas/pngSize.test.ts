import { describe, expect, it } from 'vitest'
import { pngSizeMm } from './pngSize'

/** Minimal PNG header: signature, IHDR, optional pHYs, IDAT (CRCs are not checked). */
function png(w: number, h: number, dpi?: number, unit = 1): Uint8Array {
  const chunk = (type: string, data: number[]) => {
    const len = data.length
    return [len >>> 24, (len >>> 16) & 255, (len >>> 8) & 255, len & 255,
      ...[...type].map((c) => c.charCodeAt(0)), ...data, 0, 0, 0, 0]
  }
  const u32 = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]
  const ppm = dpi ? Math.round(dpi / 0.0254) : 0
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...chunk('IHDR', [...u32(w), ...u32(h), 8, 6, 0, 0, 0]),
    ...(dpi ? chunk('pHYs', [...u32(ppm), ...u32(ppm), unit]) : []),
    ...chunk('IDAT', [0]),
  ])
}

describe('pngSizeMm', () => {
  it('sizes a 360 dpi A4 sheet at true size', () => {
    const s = pngSizeMm(png(2976, 4209, 360))!
    expect(s.widthMm).toBeCloseTo(210, 0)
    expect(s.heightMm).toBeCloseTo(297, 0)
  })
  it('ignores missing pHYs, screen resolutions and unitless aspect ratios', () => {
    expect(pngSizeMm(png(800, 600))).toBeNull()
    expect(pngSizeMm(png(800, 600, 72))).toBeNull()
    expect(pngSizeMm(png(800, 600, 144))).toBeNull()
    expect(pngSizeMm(png(800, 600, 300, 0))).toBeNull()
    expect(pngSizeMm(new Uint8Array([0xff, 0xd8, 0xff]))).toBeNull()
  })
})
