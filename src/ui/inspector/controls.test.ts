import { describe, expect, it } from 'vitest'
import { parseNum } from './controls'

describe('parseNum', () => {
  it('parses dot and comma decimals, negatives, and unicode minus', () => {
    expect(parseNum('0.5')).toBe(0.5)
    expect(parseNum('0,5')).toBe(0.5)
    expect(parseNum('-0.3')).toBe(-0.3)
    expect(parseNum('-0,3')).toBe(-0.3)
    expect(parseNum(',5')).toBe(0.5)
    expect(parseNum('-,5')).toBe(-0.5)
    expect(parseNum('1,25')).toBe(1.25)
    expect(parseNum('−0,75')).toBe(-0.75)
    expect(parseNum('1.')).toBe(1)
    expect(parseNum('1,')).toBe(1)
    expect(Object.is(parseNum('-0'), 0)).toBe(true)
  })

  it('rejects incomplete or malformed input instead of truncating', () => {
    expect(parseNum('')).toBeNaN()
    expect(parseNum('-')).toBeNaN()
    expect(parseNum('.')).toBeNaN()
    expect(parseNum(',')).toBeNaN()
    expect(parseNum('1,2,3')).toBeNaN()
    expect(parseNum('1.2.3')).toBeNaN()
    expect(parseNum('0-1')).toBeNaN()
    expect(parseNum('1a')).toBeNaN()
  })
})
