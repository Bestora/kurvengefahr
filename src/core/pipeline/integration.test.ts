// Full-pipeline invariants with the REAL WASM module (loaded from disk bytes): generate → place →
// clip → optimize → emit. Coarse contracts only — exact geometry belongs to the crate's own tests.
// Requires crate/pkg (built by predev/prebuild; `npm run build:wasm` if stale).
import { beforeAll, describe, expect, it } from 'vitest'
import '../../elements/shapes'
import { initWasmForTests } from '../wasm/nodeTestInit'
import { defaultRectParams } from '../../elements/shapes'
import { IDENTITY_TRANSFORM, type DocElement, type Geometry, type PrusaProfile, type Stroke } from '../types'
import { PRUSA_MK4, GRBL_PLOTTER } from '../../store/profiles'
import { buildPageGeometry, expandPassesPerPen, runPipeline, runPipelineGeometry } from './index'
import { SEG } from './planTypes'
import { applyEffectsWasm } from '../wasm/effects'
import { clipToRegion, drawableRegion } from './clip'
import { optimizeGeometry } from './optimize'
import { plotStartInPage } from './toMachine'
import { emit } from './emit'

beforeAll(async () => {
  await initWasmForTests()
})

function profile(over: Partial<PrusaProfile> = {}): PrusaProfile {
  return {
    ...structuredClone(PRUSA_MK4),
    bed: { width: 100, height: 80 },
    penOffset: { x: 0, y: 0, z: 0 },
    ...over,
  }
}

const rectElement = (x: number, y: number, w: number, h: number): DocElement => ({
  id: `rect-${x}-${y}`,
  type: 'rect',
  transform: { ...IDENTITY_TRANSFORM, x, y },
  params: { ...defaultRectParams(w, h) },
  pen: 0,
})

const stroke = (pts: [number, number][], pen = 0, over: Partial<Stroke> = {}): Stroke => ({
  points: pts.map(([x, y]) => ({ x, y })),
  pen,
  reversible: true,
  ...over,
})

/** Canonical multiset key of a stroke's ink (endpoints, orientation-insensitive). */
const inkKeys = (geom: Geometry) =>
  geom
    .map((s) => {
      const ends = [s.points[0], s.points[s.points.length - 1]]
        .map((p) => `${p.x.toFixed(3)},${p.y.toFixed(3)}`)
        .sort()
      return `${s.pen}|${ends.join('~')}`
    })
    .sort()

describe('generate → place → clip', () => {
  it('keeps every clipped point inside the drawable region, offset and origin included', () => {
    // 10 mm pen offset + bottom-left origin: the unreachable strip is at the page top for y.
    const p = profile({ origin: 'bottom-left', penOffset: { x: 10, y: 8, z: 0 } })
    const region = drawableRegion(p)
    // A rect straddling the region boundary: part of its outline is reachable, part is not.
    const page = buildPageGeometry([rectElement(-30, -30, 90, 80)])
    expect(page.length).toBeGreaterThan(0)
    const clipped = clipToRegion(page, region)
    expect(clipped.length).toBeGreaterThan(0)
    for (const s of clipped)
      for (const pt of s.points) {
        expect(pt.x).toBeGreaterThanOrEqual(region.x0 - 1e-3)
        expect(pt.x).toBeLessThanOrEqual(region.x1 + 1e-3)
        expect(pt.y).toBeGreaterThanOrEqual(region.y0 - 1e-3)
        expect(pt.y).toBeLessThanOrEqual(region.y1 + 1e-3)
      }
  })
})

describe('optimize', () => {
  const scattered: Geometry = [
    stroke([[50, 50], [60, 50]], 1),
    stroke([[5, 5], [10, 5]], 0),
    stroke([[90, 70], [80, 70]], 1),
    stroke([[30, 20], [20, 20]], 0),
    // A locked chain: fixed direction, must stay contiguous and in order.
    stroke([[70, 10], [75, 10]], 0, { group: 9, reversible: false }),
    stroke([[75, 10], [75, 15]], 0, { group: 9, reversible: false }),
  ]

  it('keeps pen groups contiguous in palette order and chains intact', async () => {
    const p = profile()
    const out = await optimizeGeometry(scattered, plotStartInPage(p), [0, 1])
    // Pens partition the output: all pen-0 strokes, then all pen-1 strokes.
    expect(out.map((s) => s.pen)).toEqual([0, 0, 0, 0, 1, 1])
    // The chain is contiguous and in original drawing order/direction.
    const chain = out.map((s, i) => (s.group ? i : -1)).filter((i) => i >= 0)
    expect(chain[1]).toBe(chain[0] + 1)
    expect(out[chain[0]].points[0]).toMatchObject({ x: 70, y: 10 })
    expect(out[chain[1]].points.at(-1)).toMatchObject({ x: 75, y: 15 })
  })

  it('reorders and flips but never adds, drops, or moves ink', async () => {
    const out = await optimizeGeometry(scattered, plotStartInPage(profile()), [0, 1])
    expect(inkKeys(out)).toEqual(inkKeys(scattered))
  })
})

describe('effects', () => {
  it('carries a TS effect spec across the JSON seam to the Rust dispatch', () => {
    // A closed 10mm square, outset by 2mm — guards the camelCase field naming and the match arm.
    const square: Geometry = [stroke([[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]])]
    const out = applyEffectsWasm(square, [{ type: 'offset', enabled: true, offsetMm: 2 }])
    expect(out.length).toBeGreaterThan(0)
    const xs = out.flatMap((s) => s.points.map((p) => p.x))
    expect(Math.min(...xs)).toBeCloseTo(-2, 1)
    expect(Math.max(...xs)).toBeCloseTo(12, 1)
  })
})

describe('the full chain to G-code', () => {
  it('emits coordinates that stay within the machine bed', async () => {
    const p = profile({ origin: 'bottom-left', penOffset: { x: 6, y: 4, z: 1 } })
    const page = buildPageGeometry([rectElement(-15, -10, 120, 100), rectElement(20, 20, 30, 20)])
    const clipped = clipToRegion(page, drawableRegion(p))
    const ordered = await optimizeGeometry(clipped, plotStartInPage(p), [0])
    const gcode = emit(ordered, p)

    const coords = [...gcode.matchAll(/^G[01] X(-?[\d.]+) Y(-?[\d.]+)/gm)].map((m) => ({
      x: Number(m[1]),
      y: Number(m[2]),
    }))
    expect(coords.length).toBeGreaterThan(0)
    for (const c of coords) {
      // Nozzle coords = pen target − offset; pen targets live in bed ∩ (bed + offset), so the
      // commanded nozzle position must stay on the bed.
      expect(c.x).toBeGreaterThanOrEqual(-1e-3)
      expect(c.x).toBeLessThanOrEqual(p.bed.width + 1e-3)
      expect(c.y).toBeGreaterThanOrEqual(-1e-3)
      expect(c.y).toBeLessThanOrEqual(p.bed.height + 1e-3)
    }
  })

  it('expands per-element and per-stroke passes into full passes per pen without extra pen swaps', async () => {
    const geom: Geometry = [
      stroke([[10, 10], [20, 10]], 0, { passes: 3 }),
      stroke([[10, 20], [20, 20]], 0, { passes: 1 }),
      stroke([[10, 30], [20, 30]], 0, { passes: 2 }),
      stroke([[30, 10], [40, 10]], 1, { passes: 2 }),
    ]
    const expanded = expandPassesPerPen(geom)
    expect(expanded.map((s) => s.pen)).toEqual([0, 0, 0, 0, 0, 0, 1, 1])
    // Pass 1: y=10,20,30; Pass 2: y=10,30; Pass 3: y=10 (full passes per pen, not per-stroke).
    expect(expanded.slice(0, 6).map((s) => s.points[0].y)).toEqual([10, 20, 30, 10, 30, 10])

    const pens = [
      { id: 0, name: 'Black', color: '#000', width: 0.4 },
      { id: 1, name: 'Red', color: '#f00', width: 0.4 },
    ]
    const prusaRes = await runPipelineGeometry(geom, profile({ pens }))
    expect(prusaRes.kind).toBe('gcode')
    if (prusaRes.kind === 'gcode') {
      // Exactly one pen-change pause between Black and Red.
      expect(prusaRes.gcode.match(/Change to Red/g)).toHaveLength(1)
      // 3 + 1 + 2 + 2 = 8 pen-down moves (Z0.000).
      expect(prusaRes.gcode.match(/^G1 Z0\.000 /gm)).toHaveLength(8)
    }

    // Per-element `passes` flows through runPipeline (buildPageGeometry → optimize → expandPassesPerPen).
    const el1: DocElement = { ...rectElement(10, 10, 10, 10), pen: 0, passes: 3 }
    const el2: DocElement = { ...rectElement(40, 10, 10, 10), pen: 1, passes: 2 }
    const grblProfile = { ...structuredClone(GRBL_PLOTTER), pens }
    const grblRes = await runPipeline([el1, el2], grblProfile)
    expect(grblRes.kind).toBe('grbl')
    if (grblRes.kind === 'grbl') {
      expect(grblRes.optimized.map((s) => s.pen)).toEqual([0, 0, 0, 1, 1])
      const swaps = Array.from(grblRes.tape.kind).filter((k) => k === SEG.pausePenswap)
      expect(swaps).toHaveLength(1)
    }
  })
})
