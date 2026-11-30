import { describe, expect, it } from 'vitest';
import { allocateLargestRemainder, applyBps, divRoundHalfUp, isOpen } from '../src';

describe('divRoundHalfUp / applyBps', () => {
  it('rounds half up', () => {
    expect(divRoundHalfUp(5, 2)).toBe(3);
    expect(divRoundHalfUp(4, 2)).toBe(2);
    expect(divRoundHalfUp(14, 10)).toBe(1);
    expect(divRoundHalfUp(15, 10)).toBe(2);
  });
  it('applies basis points to minor units', () => {
    expect(applyBps(2000, 600)).toBe(120);
    expect(applyBps(3667, 600)).toBe(220); // 220.02
    expect(applyBps(3667, 1600)).toBe(587); // 586.72
  });
  it('rejects non-integer money', () => {
    expect(() => applyBps(10.5, 600)).toThrow(RangeError);
  });
});

describe('allocateLargestRemainder', () => {
  it('splits $0.05 across three equal lines as 2/2/1 (ascending ID wins ties)', () => {
    const r = allocateLargestRemainder(5, [{ id: 'C', weight: 1 }, { id: 'A', weight: 1 }, { id: 'B', weight: 1 }]);
    expect(Object.fromEntries(r)).toEqual({ A: 2, B: 2, C: 1 });
  });
  it('works for zero-exponent (JPY 5) and three-exponent (KWD 0.005) currencies', () => {
    expect([...allocateLargestRemainder(5, [{ id: 'a', weight: 1 }, { id: 'b', weight: 1 }, { id: 'c', weight: 1 }]).values()]).toEqual([2, 2, 1]);
  });
  it('allocates F10 coupon $3.33 over $25 and $15 lines as $2.08 / $1.25', () => {
    const r = allocateLargestRemainder(333, [{ id: 'line-1', weight: 2500 }, { id: 'line-2', weight: 1500 }]);
    expect(Object.fromEntries(r)).toEqual({ 'line-1': 208, 'line-2': 125 });
  });
  it('returns zeros when there is nothing to allocate', () => {
    expect(Object.fromEntries(allocateLargestRemainder(0, [{ id: 'a', weight: 0 }]))).toEqual({ a: 0 });
  });
});

describe('isOpen', () => {
  it('uses now < deadline', () => {
    const deadline = new Date('2026-12-07T15:05:00.000Z');
    expect(isOpen(new Date('2026-12-07T15:04:59.999Z'), deadline)).toBe(true);
    expect(isOpen(deadline, deadline)).toBe(false);
  });
});
