import { describe, expect, it } from 'vitest'
import { PROXIES_AT_HOME_MARKS } from '../core/registration'
import { loadRig, useCameraRig } from './cameraRig'

describe('loadRig', () => {
  it('falls back to defaults for garbage', () =>
    expect(loadRig('nope')).toEqual({ status: 'invalid', message: expect.any(String) }))

  it('backfills missing fields and infers mode from url on older schemas', () => {
    const o = loadRig({ schemaVersion: 1, url: 'http://cam/capture' })
    expect(o.status === 'ok' && o.value.mode).toBe('registration')
    expect(o.status === 'ok' && o.value.url).toBe('http://cam/capture')
    expect(o.status === 'ok' && o.value.softLimitMm).toBe(490.75)
    expect(o.status === 'ok' && o.value.marks).toEqual(PROXIES_AT_HOME_MARKS)
    expect(o.status === 'ok' && o.value.sheet).toEqual({ width: 297, height: 210 })
    expect(o.status === 'ok' && o.value.lastAffine).toBeNull()

    const empty = loadRig({ schemaVersion: 2, url: '' })
    expect(empty.status === 'ok' && empty.value.mode).toBe('manual')
  })

  it('preserves explicit manual mode even when a camera URL is saved', () => {
    const o = loadRig({ schemaVersion: 3, mode: 'manual', url: 'http://cam/capture' })
    expect(o.status === 'ok' && o.value.mode).toBe('manual')
    expect(o.status === 'ok' && o.value.url).toBe('http://cam/capture')
  })

  it('loads scan mode, per-machine lens distortion, and scan area safely', () => {
    const o = loadRig({
      schemaVersion: 4,
      mode: 'scan',
      distortionByMachine: { 'hpgl-1': { k1: -0.22, k2: 0.04 }, bad: { k1: 'nope', k2: 0 } },
      scanArea: { x: 10, y: 20, width: 120, height: 80, overlap: 0.2 },
    })
    expect(o.status).toBe('ok')
    if (o.status !== 'ok') return
    expect(o.value.mode).toBe('scan')
    expect(o.value.distortionByMachine).toEqual({ 'hpgl-1': { k1: -0.22, k2: 0.04 } })
    expect(o.value.scanArea).toEqual({ x: 10, y: 20, width: 120, height: 80, overlap: 0.2 })
  })

  it('drops a malformed camera matrix', () => {
    const o = loadRig({ cam: { m: [1, 2], w: 320, h: 240 } })
    expect(o.status === 'ok' && o.value.cam).toBeNull()
  })

  it('keeps a valid camera calibration and affine', () => {
    const cam = { m: [1, 0, 0, 1], w: 320, h: 240 }
    const o = loadRig({ cam, lastAffine: [1, 0, 0, 1, 2, 3] })
    expect(o.status === 'ok' && o.value.cam).toEqual(cam)
    expect(o.status === 'ok' && o.value.lastAffine).toEqual([1, 0, 0, 1, 2, 3])
  })

  it('drops malformed marks, affine, and knife offset', () => {
    const o = loadRig({ marks: { square: { x: 1, y: 2 } }, lastMarks: 5, lastAffine: [1, NaN, 0, 1, 0, 0], knifeOffset: { x: 'a' } })
    expect(o.status === 'ok' && o.value.marks).toEqual(PROXIES_AT_HOME_MARKS)
    expect(o.status === 'ok' && o.value.lastMarks).toBeNull()
    expect(o.status === 'ok' && o.value.lastAffine).toBeNull()
    expect(o.status === 'ok' && o.value.knifeOffset).toEqual({ x: 0, y: 0 })
  })

  it('reads the old topRight / bottomLeft mark names', () => {
    const o = loadRig({ marks: { square: { x: 1, y: 2 }, topRight: { x: 3, y: 2 }, bottomLeft: { x: 1, y: 4 } } })
    expect(o.status === 'ok' && o.value.marks).toEqual({ square: { x: 1, y: 2 }, cornerX: { x: 3, y: 2 }, cornerY: { x: 1, y: 4 } })
  })

  it('refuses a newer schema', () => expect(loadRig({ schemaVersion: 5 }).status).toBe('unsupported'))
})

describe('useCameraRig', () => {
  it('works without localStorage and merges patches', () => {
    expect(useCameraRig.getState().softLimitMm).toBe(490.75)
    useCameraRig.getState().patch({ url: 'x' })
    expect(useCameraRig.getState().url).toBe('x')
  })
})
