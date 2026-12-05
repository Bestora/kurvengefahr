import { describe, expect, it } from 'vitest'
import { displayPenWidthMm, MIN_PEN_WIDTH_MM, PEN_WIDTH_MM, penWidthMm } from './penWidth'

describe('penWidthMm', () => {
  it('defaults to PEN_WIDTH_MM when absent or non-positive', () => {
    expect(penWidthMm(undefined)).toBe(PEN_WIDTH_MM)
    expect(penWidthMm({})).toBe(PEN_WIDTH_MM)
    expect(penWidthMm({ width: 0 })).toBe(PEN_WIDTH_MM)
    expect(penWidthMm({ width: -0.5 })).toBe(PEN_WIDTH_MM)
    expect(penWidthMm({ width: Number.NaN })).toBe(PEN_WIDTH_MM)
  })

  it('clamps positive widths below MIN_PEN_WIDTH_MM up to the floor', () => {
    expect(penWidthMm({ width: 0.01 })).toBe(MIN_PEN_WIDTH_MM)
    expect(penWidthMm({ width: 0.25 })).toBe(0.25)
    expect(penWidthMm({ width: 1.5 })).toBe(1.5)
  })
})

describe('displayPenWidthMm', () => {
  it('returns the full nominal width when pressure is disabled', () => {
    expect(displayPenWidthMm(0, false, 0.8)).toBe(0.8)
    expect(displayPenWidthMm(0.5, false, 1.2)).toBe(1.2)
  })

  it('scales nominal width from 20% to 100% when pressure is enabled', () => {
    expect(displayPenWidthMm(0, true, 1.0)).toBeCloseTo(0.2)
    expect(displayPenWidthMm(0.5, true, 1.0)).toBeCloseTo(0.6)
    expect(displayPenWidthMm(1, true, 1.0)).toBeCloseTo(1.0)
    expect(displayPenWidthMm(1.5, true, 0.8)).toBeCloseTo(0.8)
    expect(displayPenWidthMm(-1, true, 0.8)).toBeCloseTo(0.16)
  })
})
