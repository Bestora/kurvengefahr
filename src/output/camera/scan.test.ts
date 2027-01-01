import { beforeAll, describe, expect, it } from 'vitest'
import { initWasmForTests } from '../../core/wasm/nodeTestInit'
import type { CamMatrix, Pt } from '../../core/wasm/registration'
import { HPGL_CUTTER } from '../../store/profiles'
import type { CamCal, ScanArea } from '../../store/cameraRig'
import type { RigIO } from './register'
import {
  Stitcher,
  distortPoint,
  fitLensDistortion,
  planScanTiles,
  scanSweep,
  scanTileStep,
  undistortPoint,
  type DistortionSample,
} from './scan'

beforeAll(async () => {
  await initWasmForTests()
})

const W = 200
const H = 160
const BASE_PROFILE = { ...structuredClone(HPGL_CUTTER), bed: { width: 200, height: 200 }, origin: 'bottom-left' as const }

function invert2x2(m: CamMatrix): CamMatrix {
  const det = m[0] * m[3] - m[1] * m[2]
  return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det]
}

describe('lens distortion math', () => {
  it('distortPoint and undistortPoint round-trip accurately', () => {
    const lens = { k1: -0.24, k2: 0.05 }
    const pts: Pt[] = [
      { x: 100, y: 80 },
      { x: 140, y: 110 },
      { x: 30, y: 25 },
      { x: 185, y: 145 },
    ]
    for (const p of pts) {
      const d = distortPoint(p, W, H, lens)
      const u = undistortPoint(d, W, H, lens)
      expect(Math.hypot(u.x - p.x, u.y - p.y)).toBeLessThan(1e-6)
    }
  })

  it('recovers barrel distortion and camera matrix from probe samples', () => {
    const trueJ: CamMatrix = [0.005, 0.1, 0.1, -0.005]
    const inv = invert2x2(trueJ)
    const trueLens = { k1: -0.22, k2: 0 }
    const deltas: Pt[] = [
      { x: 0, y: 0 },
      { x: 5, y: 0 },
      { x: -5, y: 0 },
      { x: 0, y: 5 },
      { x: 0, y: -5 },
      { x: 4, y: 4 },
      { x: 4, y: -4 },
      { x: -4, y: 4 },
      { x: -4, y: -4 },
    ]
    const samples: DistortionSample[] = deltas.map((delta) => {
      const undistorted: Pt = {
        x: W * 0.5 - (inv[0] * delta.x + inv[1] * delta.y),
        y: H * 0.5 - (inv[2] * delta.x + inv[3] * delta.y),
      }
      return { raw: distortPoint(undistorted, W, H, trueLens), delta }
    })

    const fit = fitLensDistortion(samples, W, H)
    expect(fit).not.toBeNull()
    expect(fit!.rmsMm).toBeLessThan(0.02)
    expect(Math.abs(fit!.lens.k1 - trueLens.k1)).toBeLessThan(0.04)
    for (let i = 0; i < 4; i++) {
      expect(Math.abs(fit!.cam.m[i] - trueJ[i])).toBeLessThan(0.005)
    }
  })
})

describe('planScanTiles', () => {
  it('plans a serpentine grid with zero gaps for a 90°-rotated camera', () => {
    const cam: CamCal = { m: [0, 0.1, 0.1, 0], w: 200, h: 160 } // 16 mm X × 20 mm Y
    const step = scanTileStep(cam, 0.2)!
    expect(step.stepX).toBeCloseTo(12.8, 3)
    expect(step.stepY).toBeCloseTo(16.0, 3)

    const area: ScanArea = { x: 10, y: 120, width: 30, height: 32, overlap: 0.2 }
    const tiles = planScanTiles(area, cam, BASE_PROFILE, 490)
    expect(tiles.length).toBeGreaterThan(2)
    // First row goes left-to-right; second row reverses direction (serpentine).
    const row0 = tiles.filter((t) => t.row === 0)
    const row1 = tiles.filter((t) => t.row === 1)
    expect(row0[0].col).toBe(0)
    expect(row0[row0.length - 1].col).toBeGreaterThan(0)
    expect(row1[0].col).toBe(row0.length - 1)
    expect(row1[row1.length - 1].col).toBe(0)
  })

  it('refuses scan areas exceeding the soft limit or feed limit', () => {
    const cam: CamCal = { m: [0.1, 0, 0, 0.1], w: 200, h: 160 }
    // bottom-left origin on 200 mm bed: page y = 0 => machine y = 200 > soft limit 100
    expect(() =>
      planScanTiles({ x: 0, y: 0, width: 40, height: 40, overlap: 0.15 }, cam, BASE_PROFILE, 100),
    ).toThrow(/soft limit/i)
    expect(() =>
      planScanTiles({ x: 280, y: 150, width: 50, height: 20, overlap: 0.15 }, cam, BASE_PROFILE, 490),
    ).toThrow(/feed limit/i)
  })
})

describe('Stitcher and scanSweep', () => {
  it('stitches rotated overlapping tiles back to the true page-space image', async () => {
    // Ground-truth page pattern: red on left half (x < 25), blue on right half (x >= 25),
    // dark square at page (20, 170).
    const cam: CamCal = { m: [0, 0.25, 0.25, 0], w: 120, h: 120 } // 30 × 30 mm view
    const inv = invert2x2(cam.m)
    const area: ScanArea = { x: 10, y: 150, width: 40, height: 40, overlap: 0.2 }

    const samplePage = (px: number, py: number): [number, number, number] => {
      if (px >= 18 && px <= 22 && py >= 168 && py <= 172) return [10, 10, 10]
      if (px < 30) return [220, 40, 40]
      return [40, 60, 220]
    }

    let head: Pt = { x: 0, y: 0 }
    const io: RigIO = {
      at: () => head,
      moveTo: async (p) => {
        head = p
      },
      capture: async () => {
        const rgba = new Uint8Array(cam.w * cam.h * 4)
        for (let v = 0; v < cam.h; v++) {
          for (let u = 0; u < cam.w; u++) {
            const du = u + 0.5 - cam.w * 0.5
            const dv = v + 0.5 - cam.h * 0.5
            const mx = head.x + cam.m[0] * du + cam.m[1] * dv
            const my = head.y + cam.m[2] * du + cam.m[3] * dv
            const px = mx
            const py = BASE_PROFILE.bed.height - my
            const [r, g, b] = samplePage(px, py)
            const i = (v * cam.w + u) * 4
            rgba[i] = r
            rgba[i + 1] = g
            rgba[i + 2] = b
            rgba[i + 3] = 255
          }
        }
        return { rgba, width: cam.w, height: cam.h, blob: new Blob([]) }
      },
      detect: () => [],
      diff: () => 0,
      sleep: async () => {},
    }

    let updates = 0
    const st = await scanSweep(
      io,
      area,
      cam,
      { k1: 0, k2: 0 },
      BASE_PROFILE,
      490,
      (_s, done, total) => {
        updates++
        expect(done).toBe(updates)
        expect(total).toBeGreaterThan(1)
      },
      () => {},
    )

    expect(updates).toBeGreaterThan(1)
    expect(st).toBeInstanceOf(Stitcher)
    const pixelAt = (px: number, py: number) => {
      const ox = Math.floor((px - area.x) * st.pxPerMm)
      const oy = Math.floor((py - area.y) * st.pxPerMm)
      const o = (oy * st.width + ox) * 4
      return [st.rgba[o], st.rgba[o + 1], st.rgba[o + 2], st.rgba[o + 3]]
    }
    // Red left side, blue right side, dark square at (20, 170).
    const left = pixelAt(15, 160)
    const right = pixelAt(45, 180)
    const sq = pixelAt(20, 170)
    expect(left[3]).toBe(255)
    expect(left[0]).toBeGreaterThan(200)
    expect(left[2]).toBeLessThan(80)
    expect(right[2]).toBeGreaterThan(200)
    expect(right[0]).toBeLessThan(80)
    expect(sq[0]).toBeLessThan(30)
    expect(sq[1]).toBeLessThan(30)
    expect(sq[2]).toBeLessThan(30)
    void inv
  })
})
