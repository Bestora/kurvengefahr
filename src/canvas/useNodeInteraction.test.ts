import { describe, expect, it } from 'vitest'
import '../elements/raster'
import '../elements/shapes'
import { resolveScaleCommit } from './useNodeInteraction'

describe('resolveScaleCommit', () => {
  it('preserves flip signs on raster images when scale magnitude is unchanged', () => {
    expect(resolveScaleCommit('raster', 1, -1)).toEqual({ bake: false, nextSx: 1, nextSy: -1 })
    expect(resolveScaleCommit('raster', -1, 1)).toEqual({ bake: false, nextSx: -1, nextSy: 1 })
  })

  it('bakes magnitude while keeping flip signs on raster images during resize', () => {
    expect(resolveScaleCommit('raster', 1.5, -1.2)).toEqual({ bake: true, nextSx: 1, nextSy: -1 })
    expect(resolveScaleCommit('raster', -0.8, 2)).toEqual({ bake: true, nextSx: -1, nextSy: 1 })
  })

  it('keeps flip signs on shapes whose applyScale uses Math.abs', () => {
    expect(resolveScaleCommit('rect', -1.5, 1)).toEqual({ bake: true, nextSx: -1, nextSy: 1 })
    expect(resolveScaleCommit('rect', 1, -1)).toEqual({ bake: false, nextSx: 1, nextSy: -1 })
  })

  it('absorbs flip signs on paths whose applyScale multiplies signed coordinates', () => {
    expect(resolveScaleCommit('path', 1, -1)).toEqual({ bake: true, nextSx: 1, nextSy: 1 })
    expect(resolveScaleCommit('path', -1.5, 2)).toEqual({ bake: true, nextSx: 1, nextSy: 1 })
  })
})
