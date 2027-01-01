// Per-browser camera rig: describes this physical cutter + camera holder (camera URL, soft limit,
// px->mm calibration, knife offset, mark layout, last found marks / affine). Deliberately NOT in the
// document or machine profile — documents are undoable, exported and shared; the rig is not.
// Persisted to localStorage under one key; the loader never throws (Outcome + per-field sanitizing).
import { create } from 'zustand'
import { PROXIES_AT_HOME_MARKS, PROXIES_AT_HOME_SHEET, type MarkLayout, type PageSize } from '../core/registration'
import type { Affine, CamMatrix, Pt } from '../core/wasm/registration'
import type { Outcome } from './persistence/schema'

export const CAMERA_RIG_KEY = 'kg-camera-rig'
export const CURRENT_RIG_SCHEMA = 3

/** Explicit cutter positioning mode: manual (plain plotting) or camera registration. */
export type CameraMode = 'manual' | 'registration'

/** px->mm calibration; only valid for this image size. */
export interface CamCal {
  m: CamMatrix
  w: number
  h: number
}

export interface CameraRig {
  mode: CameraMode
  url: string
  softLimitMm: number
  cam: CamCal | null
  /** mm, added to every cut point. */
  knifeOffset: Pt
  marks: MarkLayout
  /** The printed sheet the marks sit on; its top-left corner is the page origin. */
  sheet: PageSize
  /** Machine-mm mark positions of the last sheet. */
  lastMarks: MarkLayout | null
  lastAffine: Affine | null
}

const DEFAULTS: CameraRig = {
  mode: 'manual',
  url: '',
  softLimitMm: 490.75,
  cam: null,
  knifeOffset: { x: 0, y: 0 },
  marks: PROXIES_AT_HOME_MARKS,
  sheet: PROXIES_AT_HOME_SHEET,
  lastMarks: null,
  lastAffine: null,
}

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const posInt = (v: unknown): v is number => fin(v) && Number.isInteger(v) && v > 0
const finArr = (v: unknown, n: number): v is number[] => Array.isArray(v) && v.length === n && v.every(fin)

const pt = (v: unknown): Pt | null => (isObj(v) && fin(v.x) && fin(v.y) ? { x: v.x, y: v.y } : null)

function layout(v: unknown): MarkLayout | null {
  if (!isObj(v)) return null
  const square = pt(v.square)
  // Before the corners could sit on either side they were named topRight / bottomLeft.
  const cornerX = pt(v.cornerX ?? v.topRight)
  const cornerY = pt(v.cornerY ?? v.bottomLeft)
  return square && cornerX && cornerY ? { square, cornerX, cornerY } : null
}

function camCal(v: unknown): CamCal | null {
  return isObj(v) && finArr(v.m, 4) && posInt(v.w) && posInt(v.h)
    ? { m: [v.m[0], v.m[1], v.m[2], v.m[3]], w: v.w, h: v.h }
    : null
}

export function loadRig(raw: unknown): Outcome<CameraRig> {
  if (!isObj(raw)) return { status: 'invalid', message: 'Camera rig settings are not an object.' }
  const version = fin(raw.schemaVersion) ? raw.schemaVersion : 1
  if (version > CURRENT_RIG_SCHEMA) {
    return { status: 'unsupported', message: `Camera rig settings use schema ${version}, newer than ${CURRENT_RIG_SCHEMA}.` }
  }
  const url = typeof raw.url === 'string' ? raw.url : DEFAULTS.url
  // Schemas 1-2 had no explicit mode: infer from whether a camera URL was set.
  const mode: CameraMode =
    raw.mode === 'manual' || raw.mode === 'registration'
      ? raw.mode
      : url
        ? 'registration'
        : DEFAULTS.mode
  return {
    status: 'ok',
    value: {
      mode,
      url,
      softLimitMm: fin(raw.softLimitMm) ? raw.softLimitMm : DEFAULTS.softLimitMm,
      cam: camCal(raw.cam),
      knifeOffset: pt(raw.knifeOffset) ?? DEFAULTS.knifeOffset,
      marks: layout(raw.marks) ?? DEFAULTS.marks,
      // Schema 1 had no sheet: its layouts were made for the A4 default.
      sheet:
        isObj(raw.sheet) && fin(raw.sheet.width) && fin(raw.sheet.height) && raw.sheet.width > 0 && raw.sheet.height > 0
          ? { width: raw.sheet.width, height: raw.sheet.height }
          : DEFAULTS.sheet,
      lastMarks: layout(raw.lastMarks),
      lastAffine: finArr(raw.lastAffine, 6) ? (raw.lastAffine as Affine) : null,
    },
  }
}

const read = (): CameraRig => {
  try {
    const s = localStorage.getItem(CAMERA_RIG_KEY)
    if (s) {
      const o = loadRig(JSON.parse(s))
      if (o.status === 'ok') return o.value
    }
  } catch {
    // ignore (no/blocked storage, bad JSON) - fall back to defaults
  }
  return DEFAULTS
}

export const useCameraRig = create<CameraRig & { patch(p: Partial<CameraRig>): void }>((set, get) => ({
  ...read(),
  patch: (p) => {
    const { patch: _patch, ...rig } = { ...get(), ...p }
    try {
      localStorage.setItem(CAMERA_RIG_KEY, JSON.stringify({ schemaVersion: CURRENT_RIG_SCHEMA, ...rig }))
    } catch {
      // ignore - setting still applies for this session
    }
    set(p)
  },
}))
