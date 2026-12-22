// Shared numeric controls (Num, SliderNum) + pen palette UI (PenSwatch, PenSelect).
import { useEffect, useState } from 'react'
import { useDoc } from '../../store/document'
import { MIN_PEN_WIDTH_MM, penWidthMm } from '../../canvas/penWidth'
import { Field, controlClass, cx } from '../primitives'

// Display value rounded to a sensible number of decimals (full precision is still stored and
// editable — this only affects what's shown when not actively typing). mm/degrees/scale read fine at
// 2 places; a finer-stepped field (e.g. 0.005) shows enough to resolve its step. Trailing zeros are
// trimmed (140, not 140.00).
const display = (v: number, decimals = 2) =>
  Number.isFinite(v) ? String(Number(v.toFixed(decimals))) : '0'

const decimalsOf = (step: number) => {
  const i = String(step).indexOf('.')
  return i < 0 ? 0 : String(step).length - i - 1
}
/** Decimals to display for a field: 2 by default, more only if the step is finer. */
const displayDecimals = (step: number) => Math.max(2, decimalsOf(step))

/** Parse a user-typed decimal number, accepting both `.` and `,` as the decimal separator
 *  (and Unicode minus `−`). Rejects strings with stray characters so `0,5` does not silently
 *  parse as `0` like `parseFloat("0,5")` does. */
export function parseNum(raw: string): number {
  const s = raw.trim().replace(/\u2212/g, '-').replace(',', '.')
  if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(s)) return NaN
  const n = Number(s)
  return Object.is(n, -0) ? 0 : n
}

// A numeric field that uses `type="text"` so intermediate states ("-", "1.", "") survive while
// typing (type="number" reports an empty value mid-typing, which clobbers negatives). It keeps
// a local string while focused and only commits valid numbers; ArrowUp/Down step like a number
// input. On blur it re-syncs to the canonical value.
export function Num({
  label,
  value,
  step = 1,
  min,
  int = false,
  onChange,
  title,
}: {
  label: string
  value: number
  step?: number
  min?: number
  int?: boolean
  onChange: (v: number) => void
  title?: string
}) {
  const dec = int ? 0 : displayDecimals(step)
  const [text, setText] = useState(() => display(value, dec))
  const [focused, setFocused] = useState(false)

  // Mirror external changes (canvas drag, selection switch) only when not actively editing.
  useEffect(() => {
    if (!focused) setText(display(value, dec))
  }, [value, focused, dec])

  const clampNum = (n: number) => {
    const v = int ? Math.round(n) : n
    return min !== undefined ? Math.max(min, v) : v
  }
  const commit = (raw: string) => {
    const n = parseNum(raw)
    if (Number.isFinite(n)) onChange(clampNum(n))
  }

  const stepBy = (dir: number) => {
    const parsed = parseNum(text)
    const base = Number.isFinite(parsed) ? parsed : value
    const next = clampNum(Number(((Number.isFinite(base) ? base : 0) + dir * step).toFixed(6)))
    setText(String(next))
    onChange(next)
  }

  return (
    <Field label={label} title={title}>
      <input
        type="text"
        inputMode={int ? 'numeric' : 'decimal'}
        className={controlClass}
        value={text}
        onFocus={() => setFocused(true)}
        onBlur={(e) => {
          setFocused(false)
          commit(e.target.value)
        }}
        onChange={(e) => {
          setText(e.target.value)
          commit(e.target.value)
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowUp') {
            e.preventDefault()
            stepBy(1)
          } else if (e.key === 'ArrowDown') {
            e.preventDefault()
            stepBy(-1)
          } else if (e.key === 'Enter') {
            const n = parseNum(e.currentTarget.value)
            if (Number.isFinite(n)) {
              const clamped = clampNum(n)
              onChange(clamped)
              setText(display(clamped, dec))
            } else {
              setText(display(value, dec))
            }
          }
        }}
      />
    </Field>
  )
}

/** Compact, right-aligned number input that pairs with a slider (narrow — the inspector column is
 *  tight). Mirrors {@link Num}'s local-edit-then-commit behaviour. */
export const numFieldClass =
  'w-[3.6em] shrink-0 rounded-md border border-border bg-surface px-1 h-8 text-sm text-right ' +
  'tabular-nums text-text outline-none transition-colors hover:border-border-strong ' +
  'focus-visible:border-accent focus-visible:ring-2 focus-visible:ring-accent/35'

/** A slider with an inline editable number box. The slider's `max` is a *soft* bound — typing a
 *  larger value is allowed (and the thumb just pins at max) unless `hardMax`. `int` rounds. This is
 *  the default raster knob: drag for feel, type for precision, exceed the range when you want to. */
export function SliderNum({
  label, title, min, max, step, value, onChange, hardMax = false, int = false, disabled = false,
}: {
  label: string
  title?: string
  min: number
  max: number
  step: number
  value: number
  onChange: (v: number) => void
  hardMax?: boolean
  int?: boolean
  disabled?: boolean
}) {
  const dec = int ? 0 : displayDecimals(step)
  const [text, setText] = useState(() => display(value, dec))
  const [focused, setFocused] = useState(false)
  // Mirror external changes (slider drag, regenerate, selection switch) only when not typing.
  useEffect(() => {
    if (!focused) setText(display(value, dec))
  }, [value, focused, dec])

  const clampNum = (n: number) => {
    let v = int ? Math.round(n) : n
    v = Math.max(min, v)
    return hardMax ? Math.min(max, v) : v
  }
  const commit = (raw: string) => {
    const n = parseNum(raw)
    if (Number.isFinite(n)) onChange(clampNum(n))
  }
  const sliderVal = Math.min(max, Math.max(min, value))

  return (
    <Field label={label} title={title}>
      <div className={cx('flex min-w-0 items-center gap-1.5', disabled && 'opacity-40')}>
        <input
          type="range"
          className="min-w-0 flex-1"
          min={min}
          max={max}
          step={step}
          value={sliderVal}
          disabled={disabled}
          onChange={(e) => onChange(clampNum(parseFloat(e.target.value)))}
        />
        <input
          type="text"
          inputMode="decimal"
          className={numFieldClass}
          value={text}
          disabled={disabled}
          onFocus={() => setFocused(true)}
          onBlur={(e) => {
            setFocused(false)
            commit(e.target.value)
          }}
          onChange={(e) => {
            setText(e.target.value)
            commit(e.target.value)
          }}
        />
      </div>
    </Field>
  )
}

/** Default colours offered when adding a pen — a readable, distinct cycle. */
export const PEN_PALETTE = ['#1a1a1a', '#E5484D', '#2563EB', '#16A34A', '#D97706', '#7C3AED', '#0891B2', '#DB2777']

export function PenSwatch({ color }: { color: string }) {
  return (
    <span
      className="h-3.5 w-3.5 shrink-0 rounded-sm border border-black/15"
      style={{ background: color }}
      aria-hidden
    />
  )
}

/** Compact numeric input for a pen's stroke width (mm) with an inline `mm` suffix. Mirrors
 *  {@link Num}'s local-edit-then-commit behaviour so typing `0.25` never flickers through `0`. */
export function PenWidthInput({
  value,
  onChange,
  'aria-label': ariaLabel,
  title = 'Pen stroke width in mm (display, export, and flood fill — not sent to the machine)',
}: {
  value: number
  onChange: (v: number) => void
  'aria-label': string
  title?: string
}) {
  const step = 0.1
  const [text, setText] = useState(() => display(value))
  const [focused, setFocused] = useState(false)

  useEffect(() => {
    if (!focused) setText(display(value))
  }, [value, focused])

  const stepBy = (dir: number) => {
    const parsed = parseNum(text)
    const base = Number.isFinite(parsed) ? parsed : value
    const next = Math.max(MIN_PEN_WIDTH_MM, Number(((Number.isFinite(base) ? base : value) + dir * step).toFixed(6)))
    setText(display(next))
    onChange(next)
  }

  return (
    <div className="relative flex w-[74px] shrink-0 items-center" title={title}>
      <input
        type="text"
        inputMode="decimal"
        aria-label={ariaLabel}
        className={cx(
          'h-8 w-full rounded-md border border-border bg-surface pl-1.5 pr-7 text-right text-sm tabular-nums text-text outline-none',
          'transition-colors hover:border-border-strong focus-visible:border-accent focus-visible:ring-2 focus-visible:ring-accent/35',
        )}
        value={text}
        onFocus={() => setFocused(true)}
        onBlur={(e) => {
          setFocused(false)
          const n = parseNum(e.target.value)
          if (Number.isFinite(n) && n > 0) {
            const clamped = Math.max(MIN_PEN_WIDTH_MM, n)
            if (clamped !== value) onChange(clamped)
            setText(display(clamped))
          } else {
            setText(display(value))
          }
        }}
        onChange={(e) => {
          setText(e.target.value)
          const n = parseNum(e.target.value)
          if (Number.isFinite(n) && n >= MIN_PEN_WIDTH_MM) onChange(n)
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowUp') {
            e.preventDefault()
            stepBy(1)
          } else if (e.key === 'ArrowDown') {
            e.preventDefault()
            stepBy(-1)
          }
        }}
      />
      <span className="pointer-events-none absolute right-1.5 text-2xs text-faint" aria-hidden>
        mm
      </span>
    </div>
  )
}

/** Assign an element (or selection) to a pen. `value === null` = a mixed selection. */
export function PenSelect({ value, onChange }: { value: number | null; onChange: (pen: number) => void }) {
  const pens = useDoc((s) => s.profile.pens)
  const current = value === null ? undefined : pens.find((p) => p.id === value)
  return (
    <Field label="Pen">
      <div className="flex min-w-0 items-center gap-2">
        <PenSwatch color={current?.color ?? '#1a1a1a'} />
        <select
          className={controlClass}
          value={value ?? ''}
          onChange={(e) => onChange(Number(e.target.value))}
        >
          {value === null && <option value="">Mixed</option>}
          {pens.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} ({display(penWidthMm(p))} mm)
            </option>
          ))}
        </select>
      </div>
    </Field>
  )
}
