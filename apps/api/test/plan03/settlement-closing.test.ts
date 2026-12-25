import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx, type Pool } from '../../src/db/pool';
import { sources } from '../../src/modules/ledger/payouts/eligibility';
import { ProviderUnavailableError } from '../../src/modules/payments/provider';
import { api, drain, placeConfirmedOrder, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS, STOCK_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

// P03-FIX-7 · An extra payment of an agreed change that was marked as sent, never reached the bank, and may not be sent again.
// Synthetic people and food, fake payments.

const P = SANDBOX_IDS.people;
const MARKET = SANDBOX_IDS.markets.pilot;
const SEC = 1000;
const MIN = 60 * SEC;
type Row = Record<string, any>;

describe('P03-FIX-7 an extra payment that never reached the bank', () => {
  let sb: Sandbox;
  let db: Pool;

  const call = (person: string, method: 'GET' | 'POST', url: string, body?: unknown) => api(sb, person, method, url, body);
  async function expectStatus(result: ReturnType<typeof call>, status: number) {
    const response = await result;
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    return response.body;
  }
  const rows = async (sql: string, ...values: unknown[]) => (await db.query(sql, values)).rows as Row[];
  const later = async (ms: number) => { sb.clock.advance(ms); await drain(sb); };
  const topup = async (revision: Row) => (await rows(`SELECT a.* FROM payment_attempts a JOIN revision_settlements s ON s.id = a.revision_settlement_id
    WHERE s.revision_id = $1`, revision.revisionId))[0];

  const order = () => placeConfirmedOrder(sb, P.buyer1, {
    makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908, quantity: 1 });
  /** One more box, agreed by both. No worker has run. */
  async function agreed(orderId: string): Promise<Row> {
    const { changeId } = await expectStatus(call(P.buyer1, 'POST', `/v1/orders/${orderId}/changes`, { expectedVersion: 1, note: 'Synthetic change' }), 201);
    const revision = await expectStatus(call(P.makerA, 'POST', `/v1/orders/${orderId}/revisions`, { expectedVersion: 1, changeId, deltaMinor: 1908,
      lines: [{ listingVersionId: C.versions.maamoul, quantity: 2, unitPriceMinor: 1800 }] }), 201);
    for (const person of [P.makerA, P.buyer1]) {
      await expectStatus(call(person, 'POST', `/v1/orders/${orderId}/revisions/${revision.revisionId}/votes`, { expectedVersion: revision.version, decision: 'approve' }), 200);
    }
    return revision;
  }
  /** The worker saves that it sends the payment, and the request is lost before the bank sees it. The bank knows nothing about it. */
  async function lostOnTheWay(revision: Row) {
    const lost = vi.spyOn(sb.fake, 'createCharge').mockImplementationOnce(async () => { throw new ProviderUnavailableError('synthetic: connection lost'); });
    try { await drain(sb); } finally { lost.mockRestore(); }
    expect(await topup(revision)).toMatchObject({ status: 'unknown', dispatched_at: expect.any(Date), provider_object_id: null });
  }
  async function handOver(orderId: string) {
    const { code } = await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}/handoff-code`), 200);
    await expectStatus(call(P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code }), 200);
    await drain(sb);
  }
  /** Until every job about the payment has finished or given up. */
  async function untilNothingRuns(revision: Row) {
    const { id } = await topup(revision);
    for (let i = 0; i < 40; i++) {
      await later(MIN);
      const open = await rows(`SELECT 1 FROM jobs WHERE status NOT IN ('done', 'dead') AND (payload->>'attemptId' = $1
        OR payload->>'settlementId' = (SELECT revision_settlement_id::text FROM payment_attempts WHERE id = $1::uuid))`, id);
      if (!open.length) return;
    }
    throw new Error('jobs about the payment are still open');
  }
  async function now(orderId: string, revision: Row) {
    const scope = { makerId: C.makers.a, marketId: MARKET, currency: 'USD' };
    const { payables } = await withTx(db, (tx) => sources(tx, scope, [orderId], sb.clock.now(), sb.clock.now()));
    return {
      change: (await rows('SELECT state FROM order_revisions WHERE id = $1', revision.revisionId))[0].state,
      payment: (await topup(revision)).status,
      extraBox: (await rows('SELECT state FROM revision_holds WHERE revision_id = $1', revision.revisionId)).map((hold) => hold.state),
      stockHeld: (await rows('SELECT held FROM stock_items WHERE id = $1', STOCK_IDS.maamoul))[0].held,
      payout: { earned: payables[0].status, held: payables[0].exception },
    };
  }

  const setMaker = (status: string) => db.query('UPDATE makers SET status = $2 WHERE id = $1', [C.makers.a, status]);
  /** Every reason why the same payment may not be sent again. */
  const REASONS: [string, (orderId: string) => Promise<unknown>][] = [
    ['the maker is suspended until the 5 minutes are over', async () => {
      await setMaker('restricted');
      try { for (let i = 0; i < 11; i++) await later(30 * SEC); } finally { await setMaker('active'); }
    }],
    ['nobody is restricted, and no worker runs until the 5 minutes are over', async () => { await later(6 * MIN); }],
    ['nobody is restricted, and the bank cannot be reached until the 5 minutes are over', async () => {
      const down = async () => { throw new ProviderUnavailableError('synthetic: bank unreachable'); };
      const spies = [vi.spyOn(sb.fake, 'createCharge').mockImplementation(down), vi.spyOn(sb.fake, 'reconcilePayment').mockResolvedValue({ status: 'uncertain' })];
      try { for (let i = 0; i < 11; i++) await later(30 * SEC); } finally { for (const spy of spies) spy.mockRestore(); }
    }],
    ['nobody is restricted, and the order is handed over at once', async (orderId) => { await handOver(orderId); }],
  ];

  beforeAll(async () => {
    ({ sb } = await freshWorld({ clockIso: '2027-01-04T15:00:00.000Z' }));
    db = sb.deps.pool;
    await setupPayment(sb, P.buyer1);
    await expectStatus(call(P.makerA, 'POST', `/v1/listings/${C.listings.maamoul}/stock`, { quantity: 50, reason: 'Synthetic batch for this suite' }), 200);
  }, 240_000);
  afterAll(async () => { await sb?.app.close(); });
  beforeEach(() => { sb.clock.advance(31 * MIN); }); // past the duplicate-basket window of the case before

  it.each(REASONS)('does not stay open for good when %s', async (_why, forbid) => {
    const orderId = await order();
    const { held } = (await rows('SELECT held FROM stock_items WHERE id = $1', STOCK_IDS.maamoul))[0];
    const revision = await agreed(orderId);
    const charged = sb.fake.chargeCount();
    await lostOnTheWay(revision);
    await forbid(orderId);
    if ((await rows('SELECT status FROM seller_orders WHERE id = $1', orderId))[0].status !== 'completed') await handOver(orderId);
    await untilNothingRuns(revision);
    await later(72 * 60 * MIN); // past the payout wait

    expect(sb.fake.chargeCount()).toBe(charged);
    expect(await rows(`SELECT status, count(*)::int AS n FROM jobs WHERE kind = 'payment.reconcile' AND payload->>'attemptId' = $1 GROUP BY 1`, (await topup(revision)).id)).toEqual([{ status: 'dead', n: 1 }]);
    expect(await rows(`SELECT reason FROM audit_events WHERE action = 'order.change_settlement_review' AND subject_id = $1`, revision.revisionId)).toEqual([{ reason: 'outcome_unknown' }]);
    expect(await now(orderId, revision)).toEqual({ change: 'failed', payment: 'definite_failure', extraBox: ['released'], stockHeld: held, payout: { earned: 'earned', held: false } });
  });
});
