import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx } from '../../src/db/pool';
import { handoffCodeFor } from '../../src/modules/handoff/code';
import * as ledger from '../../src/modules/ledger/journals';
import * as payables from '../../src/modules/ledger/payables';
import * as postings from '../../src/modules/ledger/postings';
import { cancelledChangeIds } from '../../src/modules/ledger/payouts/cancelled-changes';
import { lockPayoutScope, recordPayoutCycle, recordPayoutSignal, type PayoutScope } from '../../src/modules/ledger/payouts/inputs';
import { api, drain, getOrderAs, placeConfirmedOrder, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const { makerA, buyer1 } = SANDBOX_IDS.people;
const { ACCOUNTS } = ledger;
const scope = { makerId: C.makers.a, marketId: SANDBOX_IDS.markets.pilot, currency: 'USD' };
let sb: Sandbox;

async function sale(...deltas: number[]) {
  sb.clock.advance(31 * 60_000);
  const id = await placeConfirmedOrder(sb, buyer1, {
    makerId: scope.makerId, makerPersonId: makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908,
  });
  const base = '/v1/orders/' + id;
  for (const [index, deltaMinor] of deltas.entries()) {
    sb.clock.advance(1);
    const expectedVersion = index + 1;
    const change = await api(sb, buyer1, 'POST', base + '/changes', { expectedVersion, note: 'Synthetic' });
    expect(change.status).toBe(201);
    const revision = await api(sb, makerA, 'POST', base + '/revisions',
      { expectedVersion, changeId: change.body.changeId, deltaMinor });
    expect(revision.status).toBe(201);
    const { revisionId, version } = revision.body;
    for (const person of [buyer1, makerA]) {
      expect((await api(sb, person, 'POST', base + '/revisions/' + revisionId + '/votes',
        { expectedVersion: version, decision: 'approve' })).status).toBe(200);
    }
    await drain(sb);
    expect((await sb.deps.pool.query('SELECT state FROM order_revisions WHERE id=$1', [revisionId])).rows)
      .toEqual([{ state: 'activated' }]);
  }
  return id;
}

async function cancel(id: string) {
  const { body: { version } } = await getOrderAs(sb, makerA, id);
  sb.clock.advance(1);
  const response = await api(sb, makerA, 'POST', '/v1/orders/' + id + '/maker-cancel',
    { reason: 'Synthetic', disposition: 'waste', expectedVersion: version });
  expect(response).toMatchObject({ status: 200, body: { status: 'canceled', cancelReason: 'maker_canceled' } });
  await drain(sb);
}

const changes = async (id: string) => (await sb.deps.pool.query<{ id: string; amount: number; reason: string }>(
  `SELECT id, amount_minor AS amount, reason FROM maker_adjustments WHERE seller_order_id=$1 ORDER BY created_at, reason`, [id],
)).rows;

const proof = (ids: string[], requested: PayoutScope = scope, asOf?: Date) => withTx(sb.deps.pool, async tx => {
  await lockPayoutScope(tx, scope);
  await tx.query('SELECT id FROM seller_orders WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [ids]);
  for (const table of ['payment_attempts', 'payables']) {
    await tx.query(`SELECT id FROM ${table} WHERE seller_order_id=ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [ids]);
  }
  return cancelledChangeIds(tx, requested, ids, asOf ?? sb.clock.now());
});

describe('P06-12Q · proof of reversed price changes on maker cancellation', () => {
  beforeEach(async () => {
    ({ sb } = await freshWorld());
    await setupPayment(sb, buyer1);
  });
  afterEach(async () => { vi.restoreAllMocks(); await sb.app.close(); });

  it.each([
    { deltas: [300], amounts: [238, -238] },
    { deltas: [-300], amounts: [-238, 238] },
    { deltas: [300, -500], amounts: [238, -397, 159] },
  ])('identifies only the changes and explicit reversal for $deltas', async ({ deltas, amounts }) => {
    const id = await sale(...deltas);
    expect(await proof([id])).toEqual(new Set());
    const before = sb.clock.now();
    await cancel(id);
    const all = await changes(id);
    const prices = all.filter(a => a.reason === 'order_change' || a.reason === 'order_change_reversed');
    expect(prices.map(a => a.amount)).toEqual(amounts);
    expect(all).toContainEqual(expect.objectContaining({ reason: 'unrecovered_processor_cost', amount: -85 }));
    expect(await proof([id], scope, before)).toEqual(new Set());
    const expected = new Set(prices.map(a => a.id));
    expect(await proof([id])).toEqual(expected);
    expect(await proof([id, id])).toEqual(expected);
  });

  it('checks every order separately in the requested maker, market and currency', async () => {
    const valid = await sale(300);
    await cancel(valid);
    const other = await sale(-300);
    await cancel(other);
    const expected = new Set((await changes(valid)).filter(a => a.reason.startsWith('order_change')).map(a => a.id));
    expect(await proof([])).toEqual(new Set());
    expect(await proof([valid])).toEqual(expected);
    expect(await proof([valid, other])).toEqual(new Set([
      ...expected, ...(await changes(other)).filter(a => a.reason.startsWith('order_change')).map(a => a.id),
    ]));
    for (const mismatch of [{ makerId: C.makers.b }, { marketId: SANDBOX_IDS.markets.london }, { currency: 'GBP' }]) {
      expect(await proof([valid], { ...scope, ...mismatch })).toEqual(new Set());
    }
    await sb.deps.pool.query(`INSERT INTO maker_adjustments(adjustment_key,maker_id,seller_order_id,currency,amount_minor,reason,created_at)
      VALUES($1,$2,$3,'USD',1,'order_change',$4)`, [randomUUID(), scope.makerId, other, sb.clock.now()]);
    expect(await proof([valid, other])).toEqual(expected);
  });

  it.each(['order_change', 'order_change_reversed'])('rejects the whole set if %s is already allocated', async reason => {
    const id = await sale(300);
    await cancel(id);
    const item = (await changes(id)).find(a => a.reason === reason)!;
    const other = await sale();
    const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, other);
    expect((await api(sb, makerA, 'POST', '/v1/orders/' + other + '/handoffs/code', { code })).status).toBe(200);
    // Seal a synthetic batch with a real earned payable and one side of the canceled order's pair.
    await withTx(sb.deps.pool, async tx => {
      await recordPayoutCycle(tx, scope, {
        version: 'test', plan: 'basic', cadence: 'fortnightly', effectiveAt: new Date('2026-12-01T05:00Z'),
        anchor: '2026-12-16', cutoffDaysBefore: 0, cutoffTime: '00:00', runTime: '09:00', minimumMinor: 1,
      });
      const { rows: [earned] } = await tx.query('SELECT id,amount_minor FROM payables WHERE seller_order_id=$1', [other]);
      await recordPayoutSignal(tx, scope, { kind: 'available', payableId: earned.id, reference: 'synthetic',
        amountMinor: earned.amount_minor, observedAt: new Date('2026-12-14T15:00Z') });
      const batch = randomUUID();
      await tx.query(`INSERT INTO payout_batches (id,maker_id,market_id,currency,version,run_date,cutoff_at,
        scheduled_at,run_at,item_count,offset_minor,net_minor) VALUES ($1,$2,$3,'USD','test','2026-12-16',
        '2026-12-16T05:00Z','2026-12-16T06:00Z','2026-12-16T14:00Z',2,0,$4)`,
        [batch, scope.makerId, scope.marketId, earned.amount_minor + item.amount]);
      await tx.query(`INSERT INTO payout_items (batch_id,position,payable_id,availability_ref,adjustment_id,amount_minor)
        VALUES ($1,1,$2,'synthetic',NULL,$3), ($1,2,NULL,NULL,$4,$5)`, [batch, earned.id, earned.amount_minor, item.id, item.amount]);
    });
    expect(await proof([id], scope, new Date('2026-12-16T07:00Z'))).toEqual(new Set());
  });

  it('requires the payable reversal on the cancellation itself', async () => {
    const id = await sale(300);
    vi.spyOn(payables, 'reversePayable').mockResolvedValueOnce(true);
    await cancel(id);
    expect((await changes(id)).map(a => a.reason)).toContain('order_change_reversed');
    expect(await proof([id])).toEqual(new Set());
  });

  it('rejects a different cancellation reason even with matching postings', async () => {
    const id = await sale(300);
    await cancel(id);
    await sb.deps.pool.query("UPDATE seller_orders SET cancel_reason='customer_canceled' WHERE id=$1", [id]);
    expect(await proof([id])).toEqual(new Set());
  });

  it('rechecks the applied price when the extra payment has also been returned', async () => {
    const id = await sale(300);
    await cancel(id);
    const { rows: [extra] } = await sb.deps.pool.query(`SELECT l.payment_attempt_id FROM revision_settlement_links l
      JOIN revision_settlements s ON s.id=l.settlement_id JOIN order_revisions v ON v.id=s.revision_id
      WHERE v.seller_order_id=$1 AND l.payment_attempt_id IS NOT NULL`, [id]);
    await withTx(sb.deps.pool, tx => ledger.postJournal(tx, {
      economicEventKey: 'revision-return:' + extra.payment_attempt_id, kind: 'revision_return', sellerOrderId: id,
      currency: scope.currency, now: sb.clock.now(), postings: [
        { account: ACCOUNTS.revisionUnapplied, amountMinor: 300 }, { account: ACCOUNTS.refundObligation, amountMinor: -300 },
      ],
    }));
    expect(await proof([id])).toEqual(new Set());
  });

  it.each(['revision_applied', 'maker_cancel_changes'])('rejects an unrecognized %s journal', async kind => {
    const id = await sale(300);
    await cancel(id);
    await withTx(sb.deps.pool, tx => ledger.postJournal(tx, {
      economicEventKey: randomUUID(), kind, sellerOrderId: id, currency: scope.currency, now: sb.clock.now(),
      postings: [{ account: ACCOUNTS.taxPayable, amountMinor: 1 }, { account: ACCOUNTS.serviceFeeRevenue, amountMinor: -1 }],
    }));
    expect(await proof([id])).toEqual(new Set());
  });

  it('rejects an extra purported reversal even if the combined adjustments still sum to zero', async () => {
    const id = await sale(300);
    await cancel(id);
    await sb.deps.pool.query(`INSERT INTO maker_adjustments(adjustment_key,maker_id,seller_order_id,currency,amount_minor,reason,created_at)
      VALUES($1,$2,$3,'USD',-1,'order_change_reversed',$4), ($5,$2,$3,'USD',1,'order_change',$4)`,
      [randomUUID(), scope.makerId, id, sb.clock.now(), randomUUID()]);
    expect(await proof([id])).toEqual(new Set());
  });

  it('requires an explicit nonzero reversal even when the original price changes add up to zero', async () => {
    const id = await sale(300, -300);
    await cancel(id);
    expect((await changes(id)).filter(a => a.reason === 'order_change_reversed')).toEqual([]);
    expect(await proof([id])).toEqual(new Set());
  });

  it('rejects a missing reversal journal and adjustment', async () => {
    const id = await sale(300);
    const omit = vi.spyOn(postings, 'postMakerCancelChanges').mockResolvedValueOnce(undefined);
    await cancel(id);
    expect(omit).toHaveBeenCalledOnce();
    expect((await changes(id)).filter(a => a.reason === 'order_change_reversed')).toEqual([]);
    expect(await proof([id])).toEqual(new Set());
  });

  it('cannot use the processor charge to make an incorrect price reversal add up to zero', async () => {
    const id = await sale(300);
    vi.spyOn(postings, 'postMakerCancelChanges').mockImplementationOnce(async (tx, { order, now }) => {
      const key = 'maker-cancel-changes:' + id;
      const { journalId } = await ledger.postJournal(tx, {
        economicEventKey: key, kind: 'maker_cancel_changes', sellerOrderId: id, currency: order.currency, now,
        postings: [
          { account: ACCOUNTS.makerPayable, ownerId: order.makerId, amountMinor: 238 },
          { account: ACCOUNTS.commissionRevenue, amountMinor: 45 },
          { account: ACCOUNTS.serviceFeeRevenue, amountMinor: 17 },
          { account: ACCOUNTS.refundObligation, amountMinor: -300 },
        ],
      });
      await tx.query(`INSERT INTO maker_adjustments
        (adjustment_key,maker_id,seller_order_id,currency,amount_minor,reason,journal_id,created_at)
        VALUES ($1,$2,$3,$4,-153,'order_change_reversed',$5,$6)`, [key, order.makerId, id, order.currency, journalId, now]);
    });
    await cancel(id);
    expect((await changes(id)).map(a => a.amount)).toEqual([238, -153, -85]);
    expect(await proof([id])).toEqual(new Set());
  });

  it.each(['split', 'owner', 'time'] as const)('rejects a balanced reversal with the wrong %s', async fault => {
    const id = await sale(-300);
    const write = ledger.postJournal;
    let injected = false;
    vi.spyOn(ledger, 'postJournal').mockImplementation((tx, input) => {
      if (input.kind !== 'maker_cancel_changes') return write(tx, input);
      injected = true;
      return write(tx, { ...input,
        now: fault === 'time' ? new Date(input.now.getTime() + 1) : input.now,
        postings: input.postings.map(line => {
          if (line.account === ACCOUNTS.commissionRevenue && fault === 'owner') return { ...line, ownerId: scope.makerId };
          if (line.account === ACCOUNTS.commissionRevenue && fault === 'split') return { ...line, amountMinor: line.amountMinor + 1 };
          if (line.account === ACCOUNTS.serviceFeeRevenue && fault === 'split') return { ...line, amountMinor: line.amountMinor - 1 };
          return line;
        }),
      });
    });
    await cancel(id);
    expect(injected).toBe(true);
    sb.clock.advance(2);
    expect((await changes(id)).filter(a => a.reason.startsWith('order_change')).map(a => a.amount)).toEqual([-238, 238]);
    expect(await proof([id])).toEqual(new Set());
  });
});
