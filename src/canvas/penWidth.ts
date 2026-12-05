// Display pen width (mm) for the canvas, preview, exports, and flood fill. Pressure is shown as
// line weight, so every view agrees on how a stroke's pen width + pressure read on screen. This is
// *display/export only* — the machine maps pressure to a pen-down Z (see `emit`), not to a width.
import type { Pen } from '../core/types'

/** Default nominal pen-tip width (mm) at full pressure. */
export const PEN_WIDTH_MM = 0.4

/** Minimum configurable pen stroke width (mm) — keeps strokes visible on screen and valid in exports. */
export const MIN_PEN_WIDTH_MM = 0.05

/** Resolve a pen's nominal tip width (mm), falling back to {@link PEN_WIDTH_MM} when absent or invalid. */
export function penWidthMm(pen: Pick<Pen, 'width'> | undefined): number {
  const w = pen?.width
  return typeof w === 'number' && Number.isFinite(w) && w > 0 ? Math.max(MIN_PEN_WIDTH_MM, w) : PEN_WIDTH_MM
}

/** On-screen stroke width (mm) for a pressure 0..1 and nominal pen width `widthMm`. When the
 *  profile has pressure off, every stroke renders at the full nominal width (`enabled=false`).
 *  Light strokes keep a visible floor so they don't vanish at low pressure. */
export function displayPenWidthMm(pressure: number, enabled: boolean, widthMm = PEN_WIDTH_MM): number {
  const nominal = Number.isFinite(widthMm) && widthMm > 0 ? Math.max(MIN_PEN_WIDTH_MM, widthMm) : PEN_WIDTH_MM
  if (!enabled) return nominal
  const p = Math.min(1, Math.max(0, pressure))
  return nominal * (0.2 + 0.8 * p)
}
