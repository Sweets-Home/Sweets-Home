import { describe, expect, it } from 'vitest';
import { priceSellerOrder } from '../src';

const base = { orderDiscountMinor: 0, serviceFeeBps: 600, commissionBps: 1600, deliveryMinor: 0, taxMinor: 0 };

describe('priceSellerOrder', () => {
  it('T12: $20 pickup at 16% → customer $21.20, maker $16.80, platform $4.40', () => {
    const p = priceSellerOrder({ ...base, lines: [{ lineId: 'line-1', unitPriceMinor: 2000, quantity: 1 }] });
    expect(p).toMatchObject({ netProductMinor: 2000, serviceFeeMinor: 120, commissionMinor: 320, totalMinor: 2120, makerPayableMinor: 1680, platformGrossMinor: 440 });
  });

  it('p.15 / F1: $40 products + $8 delivery → $50.40 / $41.60 / $8.80', () => {
    const p = priceSellerOrder({ ...base, deliveryMinor: 800, lines: [{ lineId: 'line-1', unitPriceMinor: 2000, quantity: 2 }] });
    expect(p).toMatchObject({ totalMinor: 5040, makerPayableMinor: 4160, platformGrossMinor: 880 });
  });

  it('p.15: referral 8% and 10% variants', () => {
    const at8 = priceSellerOrder({ ...base, commissionBps: 800, deliveryMinor: 800, lines: [{ lineId: 'l', unitPriceMinor: 4000, quantity: 1 }] });
    const at10 = priceSellerOrder({ ...base, commissionBps: 1000, deliveryMinor: 800, lines: [{ lineId: 'l', unitPriceMinor: 4000, quantity: 1 }] });
    expect([at8.makerPayableMinor, at8.platformGrossMinor]).toEqual([4480, 560]);
    expect([at10.makerPayableMinor, at10.platformGrossMinor]).toEqual([4400, 640]);
  });

  it('F10: $3.33 coupon over $25 + $15 → buyer $38.87 = maker $30.80 + platform $8.07', () => {
    const p = priceSellerOrder({ ...base, orderDiscountMinor: 333, lines: [
      { lineId: 'line-1', unitPriceMinor: 2500, quantity: 1 },
      { lineId: 'line-2', unitPriceMinor: 1500, quantity: 1 },
    ] });
    expect(p.lines.map((l) => [l.discountMinor, l.netMinor])).toEqual([[208, 2292], [125, 1375]]);
    expect(p).toMatchObject({ netProductMinor: 3667, serviceFeeMinor: 220, commissionMinor: 587, totalMinor: 3887, makerPayableMinor: 3080, platformGrossMinor: 807 });
    expect(p.lines.reduce((s, l) => s + l.serviceFeeMinor, 0)).toBe(220);
    expect(p.lines.reduce((s, l) => s + l.commissionMinor, 0)).toBe(587);
  });

  it('rejects a discount larger than the products and empty or fractional input', () => {
    expect(() => priceSellerOrder({ ...base, orderDiscountMinor: 2001, lines: [{ lineId: 'l', unitPriceMinor: 2000, quantity: 1 }] })).toThrow(RangeError);
    expect(() => priceSellerOrder({ ...base, lines: [] })).toThrow(RangeError);
    expect(() => priceSellerOrder({ ...base, lines: [{ lineId: 'l', unitPriceMinor: 2000, quantity: 1.5 }] })).toThrow(RangeError);
  });
});
