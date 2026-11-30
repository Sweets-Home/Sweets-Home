import { describe, expect, it } from 'vitest';
import {
  addMs, allocateLargestRemainder, applyBps, assertMinor, basketFingerprint,
  divRoundHalfUp, isOpen, localDayRange, localTimeWithOffset, priceSellerOrder,
  STAFF_ROLES, type StaffRole,
} from '../src';

const MAX = Number.MAX_SAFE_INTEGER;
const pricing = { orderDiscountMinor: 0, serviceFeeBps: 600, commissionBps: 1600, deliveryMinor: 0, taxMinor: 0 };

describe('integer and allocation boundaries', () => {
  it.each([NaN, Infinity, -Infinity, 1.5, MAX + 1, -MAX - 1])('rejects unsafe minor units %s', (value) => {
    expect(() => assertMinor(value)).toThrow(RangeError);
  });

  it('accepts signed safe minor units for ledger consumers', () => {
    expect(() => assertMinor(-MAX)).not.toThrow();
    expect(() => assertMinor(MAX)).not.toThrow();
    expect(() => assertMinor(0)).not.toThrow();
  });

  it('rounds at the safe-number boundary without unsafe intermediate arithmetic', () => {
    expect(divRoundHalfUp(MAX, 2)).toBe(4503599627370496);
    expect(applyBps(MAX, 10000)).toBe(MAX);
    expect(applyBps(MAX, 600)).toBe(540431955284459);
    expect(() => applyBps(MAX, MAX)).toThrow(RangeError);
  });

  it('rejects negative or invalid division/rate inputs', () => {
    expect(() => divRoundHalfUp(-1, 2)).toThrow(RangeError);
    expect(() => divRoundHalfUp(1, 0)).toThrow(RangeError);
    expect(() => applyBps(-1, 0)).toThrow(RangeError);
    expect(() => applyBps(1, -1)).toThrow(RangeError);
    expect(() => applyBps(1, 0.5)).toThrow(RangeError);
  });

  it('allocates exactly even when summed weights/products exceed safe Number arithmetic', () => {
    const result = allocateLargestRemainder(5, [{ id: 'B', weight: MAX }, { id: 'A', weight: MAX }]);
    expect(Object.fromEntries(result)).toEqual({ A: 3, B: 2 });
  });

  it('keeps ID tie-breaks and total conservation across permutations', () => {
    const shares = [{ id: 'C', weight: 3 }, { id: 'B', weight: 3 }, { id: 'A', weight: 3 }];
    for (const entries of [shares, [...shares].reverse(), [shares[1], shares[0], shares[2]]]) {
      const result = allocateLargestRemainder(5, entries);
      expect(Object.fromEntries(result)).toEqual({ A: 2, B: 2, C: 1 });
      expect([...result.values()].reduce((sum, n) => sum + n, 0)).toBe(5);
    }
  });

  it('rejects duplicate/empty IDs and negative weights even for zero totals', () => {
    expect(() => allocateLargestRemainder(0, [{ id: 'A', weight: -1 }])).toThrow(RangeError);
    expect(() => allocateLargestRemainder(0, [{ id: '', weight: 0 }])).toThrow(RangeError);
    expect(() => allocateLargestRemainder(0, [{ id: 'A', weight: 1 }, { id: 'A', weight: 1 }])).toThrow(RangeError);
    expect(() => allocateLargestRemainder(1, [])).toThrow(RangeError);
    expect(() => allocateLargestRemainder(1, [{ id: 'A', weight: 0 }])).toThrow(RangeError);
    expect(allocateLargestRemainder(0, []).size).toBe(0);
  });
});

describe('pricing invariants', () => {
  it('supports zero-value and fully discounted lines without allocating phantom fees', () => {
    const zero = priceSellerOrder({ ...pricing, lines: [{ lineId: 'free', unitPriceMinor: 0, quantity: 1 }] });
    expect(zero.totalMinor).toBe(0);
    const p = priceSellerOrder({ ...pricing, orderDiscountMinor: 2000, deliveryMinor: 150, taxMinor: 20,
      lines: [{ lineId: 'L', unitPriceMinor: 2000, quantity: 1 }] });
    expect(p).toMatchObject({ netProductMinor: 0, serviceFeeMinor: 0, commissionMinor: 0, totalMinor: 170, makerPayableMinor: 150 });
  });

  it('rejects invalid prices, quantities, duplicate IDs and unsafe aggregate totals', () => {
    const line = { lineId: 'A', unitPriceMinor: 100, quantity: 1 };
    expect(() => priceSellerOrder({ ...pricing, lines: [{ ...line, unitPriceMinor: -1 }] })).toThrow(RangeError);
    expect(() => priceSellerOrder({ ...pricing, lines: [{ ...line, quantity: MAX + 1 }] })).toThrow(RangeError);
    expect(() => priceSellerOrder({ ...pricing, lines: [line, line] })).toThrow(RangeError);
    expect(() => priceSellerOrder({ ...pricing, lines: [{ ...line, unitPriceMinor: MAX, quantity: 2 }] })).toThrow(RangeError);
    expect(() => priceSellerOrder({ ...pricing, serviceFeeBps: 0, commissionBps: 0,
      lines: [{ ...line, unitPriceMinor: MAX }, { ...line, lineId: 'B', unitPriceMinor: 1 }] })).toThrow(RangeError);
    expect(() => priceSellerOrder({ ...pricing, serviceFeeBps: 0, commissionBps: 0, deliveryMinor: 1,
      lines: [{ ...line, unitPriceMinor: MAX }] })).toThrow(RangeError);
  });

  it('conserves each allocated component and the complete customer charge', () => {
    const p = priceSellerOrder({ ...pricing, orderDiscountMinor: 333, taxMinor: 171, deliveryMinor: 800, lines: [
      { lineId: 'C', unitPriceMinor: 1333, quantity: 1 },
      { lineId: 'A', unitPriceMinor: 1333, quantity: 1 },
      { lineId: 'B', unitPriceMinor: 1334, quantity: 1 },
    ] });
    for (const key of ['discountMinor', 'serviceFeeMinor', 'commissionMinor'] as const) {
      expect(p.lines.reduce((sum, line) => sum + line[key], 0)).toBe(p[key]);
    }
    expect(p.lines.reduce((sum, line) => sum + line.netMinor, 0)).toBe(p.netProductMinor);
    expect(p.makerPayableMinor + p.platformGrossMinor + p.taxMinor).toBe(p.totalMinor);
  });
});

describe('basket identity and deadline boundaries', () => {
  it('tracks quantities and line order without changing the input basket', () => {
    const a = [{ makerId: 'A', lines: [{ listingVersionId: 'v2', quantity: 1 }, { listingVersionId: 'v1', quantity: 2 }] }];
    const copy = structuredClone(a);
    expect(basketFingerprint(a)).toBe(basketFingerprint([{ ...a[0], lines: [...a[0].lines].reverse() }]));
    expect(basketFingerprint(a)).not.toBe(basketFingerprint([{ ...a[0], lines: [{ listingVersionId: 'v2', quantity: 2 }, a[0].lines[1]] }]));
    expect(a).toEqual(copy);
  });

  it('keeps delimiter-bearing identities distinct', () => {
    expect(basketFingerprint([{ makerId: 'A:B', lines: [{ listingVersionId: 'C', quantity: 1 }] }]))
      .not.toBe(basketFingerprint([{ makerId: 'A', lines: [{ listingVersionId: 'B:C', quantity: 1 }] }]));
  });

  it('rejects empty identities and nonpositive/fractional quantities', () => {
    expect(() => basketFingerprint([{ makerId: '', lines: [{ listingVersionId: 'v', quantity: 1 }] }])).toThrow(RangeError);
    expect(() => basketFingerprint([{ makerId: 'A', lines: [{ listingVersionId: '', quantity: 1 }] }])).toThrow(RangeError);
    expect(() => basketFingerprint([{ makerId: 'A', lines: [{ listingVersionId: 'v', quantity: 0 }] }])).toThrow(RangeError);
    expect(() => basketFingerprint([{ makerId: 'A', lines: [{ listingVersionId: 'v', quantity: 1.5 }] }])).toThrow(RangeError);
  });

  it('adds time without mutation and refuses invalid or unrepresentable dates', () => {
    const before = new Date('2026-01-01T00:00:00Z');
    expect(addMs(before, 1).toISOString()).toBe('2026-01-01T00:00:00.001Z');
    expect(before.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(() => addMs(before, 0.5)).toThrow(RangeError);
    expect(() => addMs(new Date(8640000000000000), 1)).toThrow(RangeError);
    expect(() => isOpen(new Date('invalid'), before)).toThrow(RangeError);
  });

  it('exports only the seven planned role identifiers as role primitives', () => {
    const owner: StaffRole = 'OWN';
    expect(owner).toBe('OWN');
    expect(STAFF_ROLES).toEqual(['OWN', 'ADM', 'OPS', 'SUP', 'LEAD', 'COMP', 'FIN']);
  });
});

describe('calendar input and IANA boundary cases', () => {
  it.each(['2026-02-30', '2026-02-29', '2026-13-01', '2026-00-01', '2026-2-03', 'not-a-date'])('rejects non-dates %s', (day) => {
    expect(() => localDayRange(day, 'America/New_York')).toThrow(RangeError);
  });

  it('handles leap days and years below100 without Date.UTC century coercion', () => {
    expect(localDayRange('2028-02-29', 'UTC')).toEqual({ from: new Date('2028-02-29T00:00:00Z'), to: new Date('2028-03-01T00:00:00Z'), hours: 24 });
    expect(localDayRange('0099-01-01', 'UTC')).toEqual({ from: new Date('0099-01-01T00:00:00Z'), to: new Date('0099-01-02T00:00:00Z'), hours: 24 });
  });

  it('supports half-hour transitions and a midnight skipped by DST', () => {
    expect(localDayRange('2026-10-04', 'Australia/Lord_Howe')).toEqual({ from: new Date('2026-10-03T13:30:00Z'), to: new Date('2026-10-04T13:00:00Z'), hours: 23.5 });
    expect(localDayRange('2018-11-04', 'America/Sao_Paulo')).toEqual({ from: new Date('2018-11-04T03:00:00Z'), to: new Date('2018-11-05T02:00:00Z'), hours: 23 });
  });

  it('rejects skipped local dates and invalid instant/timezone inputs', () => {
    expect(() => localDayRange('2011-12-30', 'Pacific/Apia')).toThrow(RangeError);
    expect(() => localDayRange('2026-01-01', 'Invalid/Zone')).toThrow(RangeError);
    expect(() => localTimeWithOffset(new Date('invalid'), 'UTC')).toThrow(RangeError);
  });
});
