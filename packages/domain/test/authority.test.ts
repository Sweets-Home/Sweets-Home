import { describe, expect, it } from 'vitest';
import { goodwillApprovalSlots, manualRefundApprovalSlots } from '../src';

describe('manual refund authority', () => {
  it.each([
    [1, [['SUP', 'LEAD', 'OWN']]],
    [1500, [['SUP', 'LEAD', 'OWN']]],
    [1501, [['LEAD', 'OWN']]],
    [7500, [['LEAD', 'OWN']]],
    [7501, [['LEAD', 'OWN'], ['FIN']]],
    [25000, [['LEAD', 'OWN'], ['FIN']]],
    [25001, [['OWN'], ['FIN']]],
  ])('requires the USD slots for %i minor units', (amount, slots) => {
    expect(manualRefundApprovalSlots(amount)).toEqual(slots);
  });
});

describe('goodwill authority', () => {
  it.each([
    [1500, [['SUP', 'LEAD', 'OWN']]],
    [1501, [['LEAD', 'OWN']]],
    [7500, [['LEAD', 'OWN']]],
    [7501, [['LEAD', 'OWN'], ['FIN']]],
    [25000, [['LEAD', 'OWN'], ['FIN']]],
    [25001, [['OWN'], ['FIN']]],
    [Number.MAX_SAFE_INTEGER, [['OWN'], ['FIN']]],
  ])('requires the USD slots for %i minor units', (amount, slots) => {
    expect(goodwillApprovalSlots(amount)).toEqual(slots);
  });

  it.each([0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1])('rejects invalid minor units %s in both policies', (amount) => {
    expect(() => manualRefundApprovalSlots(amount)).toThrow();
    expect(() => goodwillApprovalSlots(amount)).toThrow();
  });
});
