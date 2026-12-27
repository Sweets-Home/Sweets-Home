import { randomUUID } from 'node:crypto';
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { withTx, type Pool, type Tx } from '../../src/db/pool';
import { FakeClock } from '../../src/platform/clock';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';
import { subscriptionOfferCommand } from '../../src/modules/markets/subscription-offers';
import {
  billingAnchor, billingDue, requireCurrentSubscriptionQuote, subscriptionQuote,
} from '../../src/modules/markets/subscription-quotes';

const zone = 'America/New_York';
const jan = '2027-01-01T05:00:00.000Z';
const feb = '2027-02-01T05:00:00.000Z';
const mar = '2027-03-01T05:00:00.000Z';
const apr = '2027-04-01T04:00:00.000Z';

describe('P06-03 original local anchor', () => {
  it.each([
    ['2027-01-31T13:47:25.321Z', '2027-02-28T13:47:25.321Z', '2027-03-31T12:47:25.321Z'],
    ['2028-01-31T13:47:25.321Z', '2028-02-29T13:47:25.321Z', '2028-03-31T12:47:25.321Z'],
    ['2027-02-14T07:37:25.321Z', '2027-03-14T07:00:00.000Z', '2027-04-14T06:37:25.321Z'],
    ['2027-10-07T05:30:00.000Z', '2027-11-07T05:30:00.000Z', '2027-12-07T06:30:00.000Z'],
  ])('clamps dates, handles clock changes and restores original time for %s', (first, second, third) => {
    const anchor = billingAnchor(new Date(first), zone);
    expect(billingDue(anchor, 0).toISOString()).toBe(first);
    expect(billingDue(anchor, 1).toISOString()).toBe(second);
    expect(billingDue(anchor, 2).toISOString()).toBe(third);
    expect(anchor.timezone).toBe(zone);
  });

  it('preserves the actual enrollment instant even in the second occurrence of a repeated hour', () => {
    const anchor = billingAnchor(new Date('2027-11-07T06:30:00Z'), zone);
    expect(billingDue(anchor, 0).toISOString()).toBe('2027-11-07T06:30:00.000Z');
    expect(() => billingDue(anchor, 1.2)).toThrow();
    expect(() => billingDue(anchor, -1)).toThrow();
  });
});

const { founderA, founderB, makerA, makerB, buyer1 } = SANDBOX_IDS.people;
const marketId = SANDBOX_IDS.markets.pilot;
const makerId = CATALOG_IDS.makers.a;
const policy = { taxBps: 0, ttlMs: 300_000, version: 'example-1' };
const window = {
  opensAt: jan, endsAt: '2028-01-01T05:00:00Z', qualifiesFrom: jan, qualifiesUntil: '2028-01-01T05:00:00Z',
  currency: 'USD', regularMinor: 2999,
};
const paid = { ...window, kind: 'paid', introMinor: 1999, introMonths: 3 };
const grant = { ...window, kind: 'grant', freeMonths: 1, grantStartsAt: feb, grantEndsAt: mar, endsAt: feb };
let db: Pool;
let clock: FakeClock;
let close: () => Promise<void>;

async function publish(terms: object = paid, target: string | null = null) {
  const scope = { marketId, makerId: target, offerRef: randomUUID(), reason: 'synthetic offer' };
  const act = (action: string) => withTx(db, tx => subscriptionOfferCommand(
    tx, action === 'draft' ? founderA : founderB, clock, randomUUID(), {
      ...scope, action, ...(action === 'draft' ? { terms, expectedVersion: 0 } : { expectedVersion: 1 }),
    },
  ));
  await act('draft');
  await act('approve');
  const { body } = await act('publish');
  return { offerId: body.offerId, retire: () => act('retire') };
}
function preview(actor = makerA as string, settings = policy, key: string = randomUUID()) {
  return withTx(db, tx => subscriptionQuote(tx, actor, clock, settings, key));
}
function check(quote: unknown, actor = makerA as string, settings = policy) {
  return withTx(db, tx => requireCurrentSubscriptionQuote(tx, actor, clock, settings, quote));
}

describe('P06-03 quote receipts', () => {
  beforeEach(async () => {
    const { sb } = await freshWorld();
    close = () => sb.app.close();
    db = sb.deps.pool;
    clock = new FakeClock(jan);
    await db.query("INSERT INTO role_grants(person_id,role,granted_at) VALUES ($1,'ADM',$2)", [founderA, jan]);
  });
  afterEach(async () => { await close(); });

  it('shows February as the next renewal, April as the first full price and Basic without an offer', async () => {
    expect(await preview()).toMatchObject({ basic: { totalMinor: 0 }, premium: null });
    await publish();
    const quote = await preview();
    expect(quote.premium).toMatchObject({
      dueNow: { amountMinor: 1999, taxMinor: 0, totalMinor: 1999 },
      coverage: { startsAt: jan, endsAt: feb }, introEndsAt: apr,
      nextRenewal: { dueAt: feb, totalMinor: 1999 },
      firstFullPriceRenewal: { dueAt: apr, totalMinor: 2999 },
    });
    expect(quote.premium!.schedule.map(row => [row.dueAt, row.totalMinor])).toEqual([
      [jan, 1999], [feb, 1999], [mar, 1999], [apr, 2999],
    ]);
    clock.advance(1000);
    await expect(check(quote)).resolves.toEqual(quote);
    expect((await db.query('SELECT 1 FROM subscription_agreements')).rows).toEqual([]);
  });

  it('bounds last-minute quotes by exclusive qualification close but preserves the individual schedule', async () => {
    await publish({ ...paid, qualifiesUntil: feb });
    clock.set('2027-02-01T04:59:59.999Z');
    const quote = await preview();
    expect(quote.expiresAt).toBe(feb);
    expect(quote.premium!.introEndsAt).toBe('2027-05-01T03:59:59.999Z');
    await check(quote);
    clock.advance(1);
    await expect(check(quote)).rejects.toMatchObject({ httpStatus: 409 });
    expect((await preview()).premium).toBeNull();
  });
});
