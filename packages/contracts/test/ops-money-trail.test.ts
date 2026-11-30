import { describe, expect, it, vi } from 'vitest';
import { createApiClient, fixtureMoneyTrail, MoneyTrail, ReconciliationRun } from '../src';

describe('staff money trail contract', () => {
  it('rejects malformed journal, payable and adjustment projections while preserving legacy absence', () => {
    const { journals, makerPayable, adjustments, ...legacy } = fixtureMoneyTrail();
    expect(MoneyTrail.parse(legacy)).toEqual(legacy);
    expect(MoneyTrail.parse({ ...legacy, journals: [], makerPayable: null, adjustments: [] })).toMatchObject({
      journals: [], makerPayable: null, adjustments: [],
    });
    expect(MoneyTrail.safeParse({ ...legacy, journals: [{ ...journals![0], postedAt: 'yesterday' }] }).success).toBe(false);
    expect(MoneyTrail.safeParse({ ...legacy, makerPayable: { ...makerPayable, amountMinor: '1680' } }).success).toBe(false);
    expect(MoneyTrail.safeParse({ ...legacy, adjustments: [{ ...adjustments![0], amountMinor: -70.1 }] }).success).toBe(false);
  });

  it('keeps synthetic movements, payable and references internally consistent', () => {
    const trail = fixtureMoneyTrail();
    for (const movement of trail.providerTransactions) expect(movement.feeMinor + movement.netMinor).toBe(movement.amountMinor);
    expect(trail.charges[0].amountMinor).toBe(trail.totalMinor);
    expect(trail.refunds[0].amountMinor).toBe(trail.totalMinor);
    expect(trail.adjustments![0].amountMinor).toBe(-trail.providerTransactions[0].feeMinor);
    expect(trail.makerPayable?.status).toBe('reversed');
    expect(trail.journals!.slice(0, 2).map((row) => row.providerRef)).toEqual([
      trail.charges[0].providerObjectId, trail.refunds[0].providerRefundId,
    ]);
  });

  it('requires a reconciliation boundary to be an instant with an explicit offset', () => {
    const run = {
      runId: 'spring', marketId: 'm1', localDate: '2026-03-08', timeZone: 'America/New_York',
      rangeFrom: '2026-03-08T05:00:00.000Z', rangeTo: '2026-03-09T04:00:00.000Z',
      imported: false, matched: 0, openExceptions: [],
    };
    expect(ReconciliationRun.parse(run)).toEqual(run);
    expect(ReconciliationRun.safeParse({ ...run, rangeFrom: '2026-03-08' }).success).toBe(false);
    expect(ReconciliationRun.safeParse({ ...run, rangeTo: '2026-03-09T04:00:00' }).success).toBe(false);
  });

  it('uses a scoped order path and reads the binding R2-14g fields', async () => {
    const data = fixtureMoneyTrail();
    const fake = vi.fn(async () => Response.json(data));
    const client = createApiClient({ baseUrl: 'https://fixture.invalid', getToken: () => 'synthetic', fetchImpl: fake });
    expect(await client.ops.moneyTrail('o2')).toEqual(data);
    expect(fake).toHaveBeenCalledWith('https://fixture.invalid/v1/ops/orders/o2/money-trail', expect.objectContaining({
      method: 'GET', headers: expect.objectContaining({ authorization: 'Bearer synthetic' }),
    }));
  });
});
