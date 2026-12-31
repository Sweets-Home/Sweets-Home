import { EconomicsTrace, FinancePayouts, MakerEconomics, MakerPayouts, Statement } from '@sah/contracts';
import { applyBps, basketDigest } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Tx } from '../../src/db/pool';
import { FakePayoutProvider } from '../../src/modules/ledger/execution';
import { recordPayoutDestination, sandboxBatchPayouts } from '../../src/modules/ledger/execution/bridge';
import { ACCOUNTS, postJournal } from '../../src/modules/ledger/journals';
import { postRevisionReturn } from '../../src/modules/ledger/postings';
import { inspectPayout, recordPayoutCycle, recordPayoutSignal } from '../../src/modules/ledger/payouts';
import { dispatchBatch } from '../../src/modules/ledger/payouts/batch';
import { applyRecovery, readRecovery, type RecoveryEvent } from '../../src/modules/ledger/recovery';
import { projectQualification } from '../../src/modules/ledger/tiers/events';
import { investigation, saleTrace } from '../../src/modules/ledger/tiers/trace';
import { evidenceIds } from '../../src/modules/reconciliation/money-trail';
import { assertCaseRefundDispatch } from '../../src/modules/operations/cases/execution';
import { addStock } from '../../src/modules/inventory/stock';
import { lockOrder } from '../../src/modules/orders/repo';
import { enableSandboxCommission } from '../../src/modules/payments/commission-snapshot';
import { applyRefundSnapshot } from '../../src/modules/payments/refunds';
import { runDueJobs } from '../../src/platform/jobs';
import { queueSettlement } from '../../src/modules/payments/revision-settlement';
import { accept, api, checkoutOne, drain, placeConfirmedOrder, releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

// P03-FIX-6 · What reads an order's money after its price was changed. Synthetic people and food, fake payments.
//
// `applyChange` runs the real activation of P03-08. `apply` writes the same by hand, only for what the real one must never write:
// a wrong posting, an activation without its posting, or a posting that comes late.

const { people: P, markets: M } = SANDBOX_IDS;
type Row = Record<string, any>;
const reason = 'Synthetic packing review';

let sb: Sandbox;
const tx = <T>(fn: (c: Tx) => Promise<T>) => withTx(sb.deps.pool, fn);
const rows = async (sql: string, ...args: unknown[]) => (await sb.deps.pool.query(sql, args)).rows as Row[];
async function ok(result: ReturnType<typeof api>, status = 200): Promise<any> {
  const response = await result;
  expect(response.status, JSON.stringify(response.body)).toBe(status);
  return response.body;
}
async function refused(result: ReturnType<typeof api>, code: string, status = 409) {
  const body = await ok(result, status);
  expect(body.error.code, JSON.stringify(body)).toBe(code);
}

/** Pickup boxes at 1800 and 108 service fee each. Commission is 288 and the maker's share 1512. */
const boxes = (quantity = 1) => placeConfirmedOrder(sb, P.buyer1, {
  makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 * quantity, quantity });
const oneBox = { lines: [{ listingVersionId: C.versions.maamoul, quantity: 1 }] };
async function propose(orderId: string, terms: Row): Promise<Row> {
  const [{ n }] = await rows('SELECT count(*)::int AS n FROM order_revisions WHERE seller_order_id=$1', orderId);
  const { changeId } = await ok(api(sb, P.buyer1, 'POST', `/v1/orders/${orderId}/changes`, { expectedVersion: n + 1, note: 'Synthetic change' }), 201);
  return ok(api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/revisions`, { expectedVersion: n + 1, changeId, ...terms }), 201);
}
const vote = (orderId: string, revision: Row, person: string, decision = 'approve') =>
  ok(api(sb, person, 'POST', `/v1/orders/${orderId}/revisions/${revision.revisionId}/votes`, { expectedVersion: revision.version, decision }));
/** Agreed by both. No money has moved. */
const settlementOf = async (revisionId: string) => (await rows('SELECT id FROM revision_settlements WHERE revision_id=$1', revisionId))[0];
async function agree(orderId: string, terms: Row) {
  const revision = await propose(orderId, terms);
  await vote(orderId, revision, P.buyer1);
  await vote(orderId, revision, P.makerA);
  // The activation waits here until the test asks for it: its own job is lost. The end of the order is a later wake-up.
  const { id } = await settlementOf(revision.revisionId);
  await tx(c => queueSettlement(c, { id, orderId }, 'activate', sb.clock.now(), sb.clock.now()));
  await rows("UPDATE jobs SET status='done' WHERE operation_key=$1", `revision.settle:${id}:activate`);
  return revision;
}
async function handOver(orderId: string, buyer: string = P.buyer1) {
  const { code } = await ok(api(sb, buyer, 'GET', `/v1/orders/${orderId}/handoff-code`));
  await ok(api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code }));
}
const states = async (orderId: string) => (await rows(`SELECT r.state, s.state AS money FROM order_revisions r LEFT JOIN revision_settlements s ON s.revision_id=r.id
  WHERE r.seller_order_id=$1 ORDER BY r.version`, orderId)).map(r => [r.state, r.money]);

interface Posting { key: string; kind: string; maker: number; adjusted: number; lines: { account: string; ownerId?: string; amountMinor: number }[]; now: Date }
interface Apply {
  /** An agreed price that is owed without new food terms: the change is never activated and gets no invoice. */
  moneyOnly?: boolean;
  /** Only for tests of what must NOT be recognised. */
  spoil?: (posting: Posting) => void;
  /** Activated without its posting. P03-08 must never do this. */
  unposted?: boolean;
  /** Posts what `unposted` left out, for example after the sale was already paid out. */
  late?: boolean;
}
async function applyChange(orderId: string, options: Apply = {}): Promise<{ maker: number; commission: number }> {
  if (options.spoil || options.unposted || options.late) return tx(c => apply(c, orderId, options));
  const [r] = await rows(`SELECT r.id, s.id AS settlement FROM order_revisions r JOIN revision_settlements s ON s.revision_id=r.id
    WHERE r.seller_order_id=$1 ORDER BY r.version DESC LIMIT 1`, orderId);
  await tx(c => queueSettlement(c, { id: r.settlement, orderId }, 'asked', sb.clock.now(), sb.clock.now()));
  await drain(sb);
  expect((await states(orderId)).at(-1)).toEqual([options.moneyOnly ? 'settling' : 'activated', 'succeeded']);
  const [posted] = await rows(`SELECT coalesce(sum(-p.amount_minor) FILTER (WHERE p.account=$2),0)::int AS maker, coalesce(sum(-p.amount_minor) FILTER (WHERE p.account=$3),0)::int AS commission
    FROM journals j JOIN postings p ON p.journal_id=j.id WHERE j.economic_event_key=$1`, `revision-applied:${r.id}`, ACCOUNTS.makerPayable, ACCOUNTS.commissionRevenue);
  return posted as { maker: number; commission: number };
}
async function apply(c: Tx, orderId: string, { moneyOnly = false, spoil, unposted = false, late = false }: Apply) {
  const order = await lockOrder(c, orderId);
  const now = sb.clock.now();
  const { rows: [r] } = await c.query(`SELECT r.*, s.state AS money FROM order_revisions r JOIN revision_settlements s ON s.revision_id=r.id
    WHERE r.seller_order_id=$1 AND r.state=$2`, [orderId, late ? 'activated' : 'settling']);
  expect(r?.money).toBe('succeeded');
  const [was, is] = [r.base_agreement.totals, r.proposed_snapshot.totals];
  const commission = applyBps(is.productMinor, order.commissionBps) - applyBps(was.productMinor, order.commissionBps);
  const maker = is.productMinor - was.productMinor - commission + is.deliveryMinor - was.deliveryMinor;
  const posting: Posting = { key: `revision-applied:${r.id}`, kind: 'revision_applied', maker, adjusted: maker, now, lines: [
    { account: ACCOUNTS.revisionUnapplied, amountMinor: r.delta_minor },
    { account: ACCOUNTS.makerPayable, ownerId: order.makerId, amountMinor: -maker },
    { account: ACCOUNTS.commissionRevenue, amountMinor: -commission },
    { account: ACCOUNTS.serviceFeeRevenue, amountMinor: was.serviceFeeMinor - is.serviceFeeMinor },
    { account: ACCOUNTS.taxPayable, amountMinor: was.taxMinor - is.taxMinor },
  ] };
  spoil?.(posting);
  let journalId: string | null = null;
  if (!unposted && posting.lines.some(l => l.amountMinor)) { // a change of words only posts nothing
    ({ journalId } = await postJournal(c, { economicEventKey: posting.key, kind: posting.kind, sellerOrderId: orderId, currency: order.currency,
      now: posting.now, postings: posting.lines }));
    if (posting.adjusted) await c.query(`INSERT INTO maker_adjustments(adjustment_key,maker_id,seller_order_id,currency,amount_minor,reason,journal_id,created_at)
      VALUES($1,$2,$3,$4,$5,'order_change',$6,$7)`, [posting.key, order.makerId, orderId, order.currency, posting.adjusted, journalId, posting.now]);
  }
  if (moneyOnly || late) return { journalId, maker, commission };
  const invoice = async (version: number, totals: Row, previous: Row | null, original: string | null) => (await c.query(
    `INSERT INTO order_invoices(seller_order_id,maker_id,market_id,customer_id,version,revision_id,previous_invoice_id,original_invoice_id,lines,currency,
       net_product_minor,service_fee_minor,delivery_minor,tax_minor,total_minor,old_total_minor,delta_minor,issued_at,created_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,'[]',$9,$10,$11,$12,$13,$14,$15,$16,$17,$17) RETURNING id,total_minor`,
    [orderId, order.makerId, order.marketId, order.customerId, version, previous && r.id, previous?.id ?? null, original, order.currency, totals.productMinor,
      totals.serviceFeeMinor, totals.deliveryMinor, totals.taxMinor, totals.totalMinor, previous?.total_minor ?? null, previous ? r.delta_minor : 0, now])).rows[0];
  if (r.base_version === 1) {
    await invoice(1, was, null, null);
    await c.query(`INSERT INTO order_agreements(seller_order_id,maker_id,market_id,customer_id,active_invoice_version,created_at,updated_at)
      VALUES($1,$2,$3,$4,1,$5,$5)`, [orderId, order.makerId, order.marketId, order.customerId, now]);
  }
  const { rows: chain } = await c.query('SELECT id,total_minor,version FROM order_invoices WHERE seller_order_id=$1 ORDER BY version', [orderId]);
  await invoice(chain.length + 1, is, chain.at(-1), chain[0].id);
  await c.query('UPDATE order_agreements SET active_invoice_version=$2,updated_at=$3 WHERE seller_order_id=$1', [orderId, chain.length + 1, now]);
  await c.query("UPDATE order_revisions SET state='activated',resolved_at=$2 WHERE id=$1", [r.id, now]);
  return { journalId, maker, commission };
}

/** The bank said that the refund failed, and later that it was paid after all. */
async function paidAfterAll(orderId: string) {
  const [{ ref }] = await rows(`SELECT r.provider_object_id AS ref FROM refunds r JOIN refund_reservations rr ON rr.id=r.reservation_id
    WHERE rr.seller_order_id=$1 AND rr.reason='order_change_reduction'`, orderId);
  const snapshot = { ...await sb.fake.retrieveRefund(ref), status: 'succeeded' as const };
  expect(await tx(c => applyRefundSnapshot(c, { snapshot, now: sb.clock.now() }))).toBe('mismatch');
}

describe('refunds at the original line price, on an order whose price was changed', () => {
  const STOP = 'order_change_refund_review_required';
  beforeEach(async () => {
    ({ sb } = await freshWorld());
    Object.assign(sb.deps, { caseRefundGuard: assertCaseRefundDispatch }); // test-only binding, as in case-execution
    await setupPayment(sb, P.buyer1);
  });
  afterEach(async () => { await sb?.app.close(); });

  const lineOf = async (orderId: string) => (await rows('SELECT id FROM item_snapshots WHERE seller_order_id=$1', orderId))[0].id as string;
  const missing = async (orderId: string, key: string = randomUUID()) =>
    api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/missing-items`, { lineId: await lineOf(orderId) }, { idempotencyKey: key });
  /** Everything a refund could write. */
  const money = () => rows(`SELECT (SELECT count(*) FROM journals)::int AS journals, (SELECT count(*) FROM refund_reservations)::int AS reserved,
    (SELECT count(*) FROM refunds)::int AS refunds, (SELECT count(*) FROM owed_remedies)::int AS owed, (SELECT count(*) FROM maker_adjustments)::int AS adjustments,
    (SELECT count(*) FROM audit_events)::int AS audits, (SELECT count(*) FROM notifications)::int AS notices, (SELECT count(*) FROM approval_terms_revisions)::int AS approvals`);
  async function claim(orderId: string) {
    const { caseId } = await ok(api(sb, P.buyer1, 'POST', `/v1/orders/${orderId}/cases`,
      { issue: 'missing_item', lineIds: [await lineOf(orderId)], statement: 'One package was missing' }), 201);
    const act = (who: string, expectedVersion: number, body: object, key: string = randomUUID()) =>
      api(sb, who, 'POST', `/v1/cases/${caseId}/actions`, { expectedVersion, ...body }, { idempotencyKey: key });
    const decide = (amountMinor = 1908) => act(P.founderB, 1, { type: 'decide', outcome: 'maker_debit', amountMinor, reason,
      corroboration: { kind: 'record', reference: 'packing' } });
    const read = (who: string = P.buyer1) => ok(api(sb, who, 'GET', `/v1/cases/${caseId}`));
    const inbox = async () => (await ok(api(sb, P.support, 'GET', `/v1/ops/cases?marketId=${M.pilot}`))).cases as Row[];
    return { caseId: caseId as string, act, decide, read, inbox };
  }
  /** Neither way of refunding the line writes anything, and the customer's claim stays open for staff. */
  async function stopped(orderId: string) {
    const support = await claim(orderId);
    const before = await money();
    await refused(missing(orderId), STOP);
    await refused(support.decide(), STOP);
    expect(await money()).toEqual(before);
    sb.clock.advance(30 * 86_400_000); // no deadline closes it
    await drain(sb);
    expect(await support.read()).toMatchObject({ status: 'open', decision: null });
    expect((await support.inbox()).map(c => c.caseId)).toContain(support.caseId);
    return support;
  }

  it('stops an increase that has not been charged yet, and refunds the line once that change has ended', async () => {
    const orderId = await boxes();
    await agree(orderId, { deltaMinor: 300 });
    await handOver(orderId);
    expect(await states(orderId)).toEqual([['settling', 'pending']]);
    const support = await claim(orderId);
    const key = randomUUID();
    const before = await money();
    await refused(missing(orderId, key), STOP);
    await refused(support.decide(), STOP);
    expect(await money()).toEqual(before);

    await drain(sb);
    expect(await states(orderId)).toEqual([['failed', 'failed']]);
    expect(await ok(support.decide())).toMatchObject({ status: 'awaiting_maker' });
    expect(await ok(missing(orderId, key))).toMatchObject({ amountMinor: 1908, alreadyConfirmed: false }); // the same request
  });

  it.each<[string, Row, (id: string) => Promise<unknown>, string[]]>([
    ['an agreed discount whose refund has not been sent', { deltaMinor: -300 }, async id => handOver(id), ['settling', 'pending']],
    ['an agreed discount whose refund the bank refused', { deltaMinor: -300 }, async (id) => {
      sb.fake.scriptRefunds('fail');
      await drain(sb);
      await handOver(id);
      await drain(sb);
    }, ['settling', 'action_required']],
    ['an agreed discount whose refund has no answer yet', { deltaMinor: -300 }, async (id) => {
      sb.fake.scriptRefunds('pending');
      await drain(sb);
      await handOver(id);
    }, ['settling', 'processing']],
    ['an agreed discount that was paid back', { deltaMinor: -300 }, async (id) => { await drain(sb); await handOver(id); await drain(sb); }, ['settling', 'succeeded']],
    ['an extra payment that was made and is not returned yet', { deltaMinor: 300 }, async (id) => { await drain(sb); await handOver(id); }, ['settling', 'succeeded']],
    ['an extra payment the bank is still processing', { deltaMinor: 300 }, async (id) => { sb.fake.scriptCharges('processing'); await drain(sb); await handOver(id); }, ['settling', 'processing']],
    ['an extra payment that waits for the customer', { deltaMinor: 300 }, async (id) => { sb.fake.scriptCharges('fail'); await drain(sb); await handOver(id); }, ['settling', 'action_required']],
    ['an activated increase', { deltaMinor: 300 }, async (id) => { await drain(sb); await applyChange(id); await handOver(id); }, ['activated', 'succeeded']],
    ['an activated discount', { deltaMinor: -300 }, async (id) => { await drain(sb); await applyChange(id); await handOver(id); }, ['activated', 'succeeded']],
  ])('stops %s', async (_name, terms, prepare, state) => {
    const orderId = await boxes();
    await agree(orderId, terms);
    await prepare(orderId);
    expect(await states(orderId)).toEqual([state]);
    const before = await money();
    await refused(missing(orderId), STOP);
    expect(await money()).toEqual(before);
    if (state[1] === 'succeeded' && terms.deltaMinor < 0) await stopped(orderId);
  });

  it.each<[string, (id: string) => Promise<unknown>, string]>([
    ['was declined by the customer', async (id) => {
      await vote(id, await propose(id, { deltaMinor: 300 }), P.buyer1, 'reject');
      await handOver(id);
    }, 'rejected'],
    ['nobody answered', async (id) => {
      const { deadlineAt } = await propose(id, { deltaMinor: 300 });
      sb.clock.set(deadlineAt);
      await drain(sb);
      await handOver(id);
    }, 'expired'],
    ['was open when the food was handed over', async (id) => { await propose(id, { deltaMinor: 300 }); await handOver(id); }, 'canceled'],
    ['was declined by the bank twice', async (id) => {
      const revision = await agree(id, { deltaMinor: 300 });
      sb.fake.scriptCharges('fail', 'fail');
      await drain(sb);
      const [{ ref }] = await rows('SELECT payment_method_ref AS ref FROM payment_attempts ORDER BY attempt_no DESC LIMIT 1');
      await ok(api(sb, P.buyer1, 'POST', `/v1/orders/${id}/revisions/${revision.revisionId}/payment`, { expectedVersion: revision.version, paymentMethodRef: ref }), 202);
      await drain(sb);
      await handOver(id);
    }, 'failed'],
    ['was paid and returned', async (id) => { await agree(id, { deltaMinor: 300 }); await drain(sb); await handOver(id); await drain(sb); }, 'failed'],
    ['changed the wording and no price', async (id) => { await agree(id, { deltaMinor: 0, description: 'Gift wrapped' }); await drain(sb); await applyChange(id); await handOver(id); }, 'activated'],
  ])('refunds the line as before when the change %s', async (_name, prepare, state) => {
    const orderId = await boxes();
    await prepare(orderId);
    expect((await states(orderId)).map(([s]) => s)).toEqual([state]);
    const support = await claim(orderId);
    expect(await ok(support.decide())).toMatchObject({ status: 'awaiting_maker' });
    expect(await ok(missing(orderId))).toMatchObject({ amountMinor: 1908 });
    await drain(sb);
    expect(await rows("SELECT amount_minor FROM refund_reservations WHERE reason='missing_item' AND settled_at IS NOT NULL")).toEqual([{ amount_minor: 1908 }]);
  });

  it.each<[string, [number, number], [number, number], number, [number, number]?]>([
    ['2A + 1B to 1A + 2B', [2, 1], [1, 2], 1800],
    ['3A + 1B to 1A + 3B', [3, 1], [1, 3], 1800],
    ['1A replaced by 1B', [1, 0], [0, 1], 1800],
    ['1A at 18.00 + 3B at 9.00 to 2A + 1B', [1, 3], [2, 1], 900],
    ['1A at 18.00 + 1B at 9.00 to 1A at 9.00 + 1B at 18.00', [1, 1], [1, 1], 900, [900, 1800]],
  ])('stops a refund when another number or price of each product was agreed at the same total: %s', async (_name, first, second, brownies, prices = [1800, brownies]) => {
    await tx(async (c) => {
      await c.query("SET LOCAL session_replication_role='replica'"); // the seeded prices differ; two products at one price is what this needs
      await c.query('UPDATE listing_versions SET price_minor=$2 WHERE id=$1', [C.versions.brownies, brownies]);
    });
    await tx(c => addStock(c, { personId: P.makerA, grants: [] }, { listingId: C.listings.brownies, quantity: 3, now: sb.clock.now(), reason: 'synthetic batch' }));
    const lines = ([a, b]: [number, number], priced = false) => [
      { listingVersionId: C.versions.maamoul, quantity: a, ...(priced && { unitPriceMinor: prices[0] }) },
      { listingVersionId: C.versions.brownies, quantity: b, ...(priced && { unitPriceMinor: prices[1] }) }].filter(l => l.quantity);
    const { offers } = await ok(api(sb, P.buyer1, 'POST', '/v1/checkout/preview', { marketId: M.pilot, sellers: [
      { makerId: C.makers.a, lines: lines(first), fulfillment: { method: 'pickup' } }] }));
    const checkout = await ok(api(sb, P.buyer1, 'POST', '/v1/checkouts', { marketId: M.pilot, clientIntentId: randomUUID(),
      basketDigest: basketDigest(offers), offers: [{ offerId: offers[0].offerId, digest: offers[0].digest }] }), 201);
    const orderId = checkout.orders[0].sellerOrderId as string;
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
    await drain(sb);
    await agree(orderId, { deltaMinor: 0, lines: lines(second, true) });
    await drain(sb);
    await applyChange(orderId);
    await handOver(orderId);
    expect(await states(orderId)).toEqual([['activated', 'succeeded']]);
    const before = await money();
    await refused(missing(orderId), STOP);
    expect(await money()).toEqual(before);
  });

  it.each<[string, string, boolean]>([
    ['the same line, with other words', `jsonb_set(l,'{title}','"Another name"')`, true],
    ['another product', `jsonb_set(l,'{listingId}',to_jsonb(gen_random_uuid()::text))`, false],
    ['another option of the product', `jsonb_set(l,'{optionKey}','"large"')`, false],
    ['the same food in two lines', `jsonb_set(l,'{quantity}','1') FROM generate_series(1,2)`, false], // no route can agree this; refused on purpose
  ])('compares the food of a change: %s', async (_name, line, allowed) => {
    const orderId = await boxes(2);
    await agree(orderId, { deltaMinor: 0, description: 'Gift wrapped' });
    await drain(sb);
    await applyChange(orderId);
    await tx(async (c) => {
      await c.query("SET LOCAL session_replication_role='replica'");
      const [select, from = ''] = line.split(' FROM ');
      expect((await c.query(`UPDATE order_revisions r SET proposed_snapshot=jsonb_set(proposed_snapshot,'{lines}',
        (SELECT jsonb_agg(${select}) FROM jsonb_array_elements(r.proposed_snapshot->'lines') l${from && ` CROSS JOIN ${from}`}))`)).rowCount).toBe(1);
    });
    await handOver(orderId);
    if (allowed) expect(await ok(missing(orderId))).toMatchObject({ amountMinor: 3816 });
    else await refused(missing(orderId), STOP);
  });

  it('ignores a replaced proposal', async () => {
    const orderId = await boxes();
    await propose(orderId, { deltaMinor: 300 });
    await vote(orderId, await propose(orderId, { deltaMinor: 200 }), P.buyer1, 'reject');
    await handOver(orderId);
    expect((await states(orderId)).map(([s]) => s)).toEqual(['superseded', 'rejected']);
    expect(await ok(missing(orderId))).toMatchObject({ amountMinor: 1908 });
  });

  /** Less food was agreed, its refund was refused, and all the original food was handed over: the original price stays. */
  async function dropped(quantity = 2) {
    const orderId = await boxes(quantity);
    await agree(orderId, { ...oneBox, deltaMinor: 1908 * (1 - quantity) });
    sb.fake.scriptRefunds('fail');
    await drain(sb);
    await handOver(orderId);
    await drain(sb);
    expect(await states(orderId)).toEqual([['failed', 'failed']]);
    return orderId;
  }
  async function readyToExecute(orderId: string, amountMinor: number) {
    const support = await claim(orderId);
    await ok(support.decide(amountMinor));
    expect(await ok(support.act(P.makerA, 2, { type: 'accept' }))).toMatchObject({ status: 'awaiting_execution' });
    return { ...support, execute: (key?: string) => support.act(P.founderA, 3, { type: 'execute', reason }, key) };
  }

  it('executes a case refund after a refund for less food was dropped, and replays it even if the bank then corrects itself', async () => {
    const orderId = await dropped();
    const support = await readyToExecute(orderId, 3816);
    const key = randomUUID();
    const executed = await ok(support.execute(key));
    expect(executed).toMatchObject({ status: 'verifying' });
    await paidAfterAll(orderId);
    const before = await money();
    expect(await ok(support.execute(key))).toEqual(executed);
    expect(await ok(missing(orderId))).toMatchObject({ amountMinor: 3816, alreadyConfirmed: true });
    expect((await money())[0]).toMatchObject({ journals: before[0].journals, reserved: before[0].reserved, refunds: before[0].refunds, owed: 1, adjustments: 1 });
  });

  it('stops the execution when the dropped refund turns out to be paid', async () => {
    const orderId = await dropped();
    const support = await readyToExecute(orderId, 3816);
    await paidAfterAll(orderId);
    const before = await money();
    await refused(support.execute(), STOP);
    await refused(missing(orderId), STOP);
    expect(await money()).toEqual(before);
    expect(await support.read()).toMatchObject({ status: 'awaiting_execution', version: 3 });
    expect((await support.inbox()).map(c => c.caseId)).toContain(support.caseId);
  });

  it('stops the Finance review of a decision made before the bank corrected itself', async () => {
    const orderId = await dropped(4); // over 75 dollars Finance signs too
    const support = await claim(orderId);
    expect(await ok(support.decide(7632))).toMatchObject({ status: 'awaiting_finance' });
    await paidAfterAll(orderId);
    await refused(support.act(P.founderA, 2, { type: 'finance_review', reason }), STOP);
    expect(await support.read()).toMatchObject({ status: 'awaiting_finance', version: 2 });
  });

  it('keeps sending a refund that was already created when the bank corrects the change', async () => {
    const orderId = await dropped();
    sb.fake.scriptRefunds('fail');
    expect(await ok(missing(orderId))).toMatchObject({ amountMinor: 3816, alreadyConfirmed: false });
    await drain(sb);
    const [failed] = await rows("SELECT r.id FROM refunds r JOIN refund_reservations rr ON rr.id=r.reservation_id WHERE rr.reason='missing_item' AND r.status='failed'");
    await paidAfterAll(orderId);
    expect(await ok(missing(orderId))).toMatchObject({ amountMinor: 3816, alreadyConfirmed: true });
    const retried = await api(sb, P.founderA, 'POST', `/v1/ops/refunds/${failed.id}/retry`, { reason: 'Verified failed send' });
    expect(JSON.stringify(retried.body)).not.toContain(STOP);
  });

  it.each([[300, 2208], [-300, 1608]])('still returns everything the customer paid when the maker cancels an order changed by %i', async (deltaMinor, paid) => {
    const orderId = await boxes();
    await agree(orderId, { deltaMinor });
    await drain(sb);
    const [{ version }] = await rows('SELECT version FROM seller_orders WHERE id=$1', orderId);
    await ok(api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/maker-cancel`, { expectedVersion: version, reason: 'Oven broken', disposition: 'waste' }));
    await drain(sb);
    const [{ back }] = await rows('SELECT sum(amount_minor)::int AS back FROM refund_reservations WHERE seller_order_id=$1 AND settled_at IS NOT NULL', orderId);
    expect(back).toBe(deltaMinor < 0 ? 1908 : paid); // the discount is part of the same 1908
  });
});

const makerA = { makerId: C.makers.a, marketId: M.pilot, currency: 'USD' };

/** One threshold policy, its notice and a Premium plan: what the maker's weekly page needs. */
async function economicsWorld() {
  ({ sb } = await freshWorld({ clockIso: '2026-12-08T15:00Z' }));
  await setupPayment(sb, P.buyer1);
  const origin = new Date('2026-11-02T05:00:00Z');
  await rows(`INSERT INTO tier_policies(scope_type,scope_id,version,first_threshold,second_threshold,effective_at,timezone,immediate_exception,author_id,reason,created_at)
    VALUES('global','global',1,1,2,$1,'America/New_York',false,$2,'SANDBOX FIXTURE',$1)`, origin, P.founderA);
  await rows("INSERT INTO policy_notices(policy_id,maker_id,channel,created_at) SELECT id,$1,'in_app',$2 FROM tier_policies", C.makers.a, origin);
  await rows(`INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,maker_id,plan,effective_from,recorded_at)
    VALUES('fixture',gen_random_uuid(),'plan',1,$1,'premium',$2,$2)`, C.makers.a, origin);
}
/** Accepted and paid, with its commission recorded. `delivery` adds 450 to 1908 a box. */
async function sale(quantity = 1, delivery = false) {
  let checkout;
  if (delivery) {
    await ok(api(sb, P.makerA, 'PUT', '/v1/maker/fulfillment', { enabled: true, listingIds: [C.listings.maamoul], postalCodes: ['21236'], feeMinor: 450, etaMinutes: 45 }));
    const address = { line1: '10 Test Avenue', city: 'Nottingham', region: 'MD', postalCode: '21236' };
    const { offers } = await ok(api(sb, P.buyer1, 'POST', '/v1/checkout/preview', { marketId: M.pilot, sellers: [
      { makerId: C.makers.a, lines: [{ listingVersionId: C.versions.maamoul, quantity }], fulfillment: { method: 'delivery', address } }] }));
    checkout = await api(sb, P.buyer1, 'POST', '/v1/checkouts', { marketId: M.pilot, clientIntentId: randomUUID(),
      basketDigest: basketDigest(offers), offers: [{ offerId: offers[0].offerId, digest: offers[0].digest }] });
  } else {
    checkout = await checkoutOne(sb, P.buyer1, { makerId: C.makers.a, listingVersionId: C.versions.maamoul, quantity, expectedTotalMinor: 1908 * quantity });
  }
  expect(checkout.status, JSON.stringify(checkout.body)).toBe(201);
  const orderId = checkout.body.orders[0].sellerOrderId as string;
  await tx(c => enableSandboxCommission(c, sb.deps, orderId));
  await releaseToMaker(sb);
  expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
  await drain(sb);
  return orderId;
}
async function complete(orderId: string, { stopBeforePosting = false, handedOver = async () => {} } = {}) {
  await handOver(orderId);
  await handedOver();
  // The process stops before a change that is paid back is posted: the wake-up at the end of the order is lost too.
  if (stopBeforePosting) expect(await rows(`UPDATE jobs SET status='done' WHERE status='ready' AND operation_key LIKE 'revision.settle:%:order:%' AND payload->>'orderId'=$1 RETURNING id`, orderId)).toHaveLength(1);
  await drain(sb);
  // What the qualification worker reads: the completion, and each refund that settled.
  for (const event of await rows(`SELECT e.id FROM outbox e LEFT JOIN refunds r ON r.id=e.aggregate_id AND e.event_type='refund.settled'
      LEFT JOIN refund_reservations b ON b.id=r.reservation_id
      WHERE (e.event_type='order.completed' AND e.aggregate_id=$1) OR b.seller_order_id=$1 ORDER BY e.occurred_at,e.id`, orderId)) {
    await tx(c => projectQualification(c, sb.clock, event.id));
  }
}
const depart = async (orderId: string) => {
  const [{ version }] = await rows('SELECT version FROM seller_orders WHERE id=$1', orderId);
  await ok(api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/start-delivery`, { expectedVersion: version }));
};

describe('one order whose price was changed, in the money trail, the trace and the statements', () => {
  beforeEach(economicsWorld);
  afterEach(async () => { await sb?.app.close(); });

  const issues = async (orderId: string) => (await tx(c => investigation(c, { ...makerA, orderId }, sb.fake.account))).issues;
  const trace = async (orderId: string) => EconomicsTrace.parse(await ok(api(sb, P.founderA, 'GET', `/v1/ops/economics/orders/${orderId}`)));
  const week = async () => MakerEconomics.parse(await ok(api(sb, P.makerA, 'GET', '/v1/maker/economics?week=2026-12-07')));
  const statement = () => ok(api(sb, P.makerA, 'GET', '/v1/maker/statement'));
  const balance = async (orderId: string, account: string) => Number((await rows(
    'SELECT -coalesce(sum(p.amount_minor),0) AS n FROM postings p JOIN journals j ON j.id=p.journal_id WHERE j.seller_order_id=$1 AND p.account=$2', orderId, account))[0].n);
  /** What was recorded at the sale. Nothing may rewrite it. */
  const original = async (orderId: string) => (await rows(`SELECT o.net_product_minor, o.service_fee_minor, o.delivery_minor, o.total_minor, o.commission_minor,
      o.maker_payable_minor, p.amount_minor AS payable, a.amount_minor AS paid, to_jsonb(s) AS snapshot
    FROM seller_orders o JOIN payables p ON p.seller_order_id=o.id JOIN commission_snapshots s ON s.seller_order_id=o.id
    JOIN payment_attempts a ON a.seller_order_id=o.id AND a.attempt_no=1 WHERE o.id=$1`, orderId))[0];

  it.each<[string, number, Row, { basis: number; commission: number; delivery: number; maker: number }]>([
    ['an increase', 1, { deltaMinor: 300 }, { basis: 283, commission: 45, delivery: 0, maker: 238 }],
    ['a discount', 1, { deltaMinor: -300 }, { basis: -283, commission: -45, delivery: 0, maker: -238 }],
    ['less food', 2, { ...oneBox, deltaMinor: -1908 }, { basis: -1800, commission: -288, delivery: 0, maker: -1512 }],
  ])('explains %s everywhere, next to the original figures', async (_name, quantity, terms, d) => {
    const orderId = await sale(quantity);
    const before = await original(orderId);
    await agree(orderId, terms);
    await drain(sb);
    const { maker } = await applyChange(orderId);
    expect(maker).toBe(d.maker);
    await complete(orderId);
    expect(await original(orderId)).toEqual(before);
    expect(await issues(orderId)).toEqual([]);

    const [basis, commission, payable] = [1800 * quantity, 288 * quantity, 1512 * quantity];
    const change = { version: 2, outcome: 'activated', basisDeltaMinor: d.basis, commissionDeltaMinor: d.commission,
      deliveryDeltaMinor: d.delivery, makerDeltaMinor: d.maker };
    const view = { orderId, originalCommissionMinor: commission, basisMinor: basis, correctedCommissionMinor: commission + d.commission,
      postedAdjustmentMinor: 0, requiresReview: false,
      priceChange: { changes: [change], revisedBasisMinor: basis + d.basis, revisedCommissionMinor: commission + d.commission } };
    const page = await week();
    expect(page.orders).toMatchObject([view]);
    expect(page.adjustments).toEqual([]); // the weekly bonus corrections only
    expect(JSON.stringify(page)).not.toContain('journalId');
    const finance = await trace(orderId);
    expect(finance).toMatchObject({ ...view, invoices: [{ basisMinor: basis }, { basisMinor: basis + d.basis }],
      adjustmentEvidence: [{ verified: true }] });
    expect(finance.journals.find(j => j.kind === 'revision_applied'))
      .toMatchObject({ journalId: finance.priceChange!.changes[0].journalId, commissionMinor: d.commission, makerMinor: d.maker, verified: true });
    expect(await balance(orderId, ACCOUNTS.commissionRevenue)).toBe(commission + d.commission);
    expect(await balance(orderId, ACCOUNTS.revisionUnapplied)).toBe(0);

    const paper = await statement();
    expect(() => Statement.parse(paper)).not.toThrow();
    expect(paper.lines).toMatchObject([{ productNetMinor: basis, commissionMinor: commission, makerPayableMinor: payable, payableMinor: payable,
      revised: { productNetMinor: basis + d.basis, commissionMinor: commission + d.commission, deliveryMinor: 0, makerPayableMinor: payable + d.maker } }]);
    expect(paper.adjustments).toMatchObject([{ sellerOrderId: orderId, amountMinor: d.maker, reason: 'order_change' }]);
    expect(paper.totals).toEqual({ pendingMinor: 0, earnedMinor: payable, adjustmentsMinor: d.maker, ledgerOwedToMakerMinor: payable + d.maker });
  });

  it('explains two changes one after the other', async () => {
    const orderId = await sale();
    for (const deltaMinor of [300, -200]) {
      await agree(orderId, { deltaMinor });
      await drain(sb);
      await applyChange(orderId);
    }
    await complete(orderId);
    expect(await issues(orderId)).toEqual([]);
    const finance = await trace(orderId);
    const [first, second] = finance.priceChange!.changes;
    expect([first.version, second.version]).toEqual([2, 3]);
    expect(finance.priceChange!.revisedBasisMinor).toBe(1800 + 283 + second.basisDeltaMinor);
    expect(finance.invoices.map(i => i.totalMinor)).toEqual([1908, 2208, 2008]);
    const paper = await statement();
    expect(paper.lines[0].revised.makerPayableMinor).toBe(1512 + first.makerDeltaMinor + second.makerDeltaMinor);
    expect(paper.totals.ledgerOwedToMakerMinor).toBe(paper.lines[0].revised.makerPayableMinor);
  });

  it('keeps the first change explained while a second one is open', async () => {
    const orderId = await sale();
    await agree(orderId, { deltaMinor: 300 });
    await drain(sb);
    await applyChange(orderId);
    await agree(orderId, { deltaMinor: -200 });
    const first = async () => {
      expect(await issues(orderId)).toEqual([]);
      expect(await trace(orderId)).toMatchObject({ requiresReview: false, priceChange: { changes: [{ version: 2, makerDeltaMinor: 238 }], revisedBasisMinor: 2083 } });
    };
    await first(); // agreed, no money moved
    await drain(sb);
    expect(await states(orderId)).toEqual([['activated', 'succeeded'], ['settling', 'succeeded']]);
    expect(await balance(orderId, ACCOUNTS.revisionUnapplied)).toBe(-200); // the second change's own money
    await first();
  });

  it.each<[string, number, Apply, number?]>([
    ['the first of two changes has a wrong posting', 0, { spoil: (p) => { p.adjusted += 1; } }],
    ['the second of two changes has a wrong posting', 1, { spoil: (p) => { p.adjusted += 1; } }],
    ['the second of two changes has one cent of commission too much', 1, { spoil: (p) => {
      p.lines.find(l => l.account === ACCOUNTS.commissionRevenue)!.amountMinor -= 1; p.lines.find(l => l.account === ACCOUNTS.makerPayable)!.amountMinor += 1;
    } }],
    ['the second change takes the first one back and has no posting', 1, { unposted: true }, -300],
    ['the first of two changes has no posting', 0, { unposted: true }],
    ['the second of two changes has no posting', 1, { unposted: true }],
  ])('still shows Finance and the maker the sale when %s', async (_name, bad, options, then = -200) => {
    const orderId = await sale();
    for (const [index, deltaMinor] of [300, then].entries()) {
      await agree(orderId, { deltaMinor });
      await drain(sb);
      await applyChange(orderId, index === bad ? options : {});
    }
    await complete(orderId);
    expect(await issues(orderId)).toContain('unreconciled_totals');
    const finance = await trace(orderId);
    expect(finance).toMatchObject({ requiresReview: true, priceChange: { changes: [{ version: bad ? 2 : 3 }] } });
    expect(finance.invoices).toHaveLength(3);
    expect((await week()).orders).toMatchObject([{ orderId, requiresReview: true, priceChange: { changes: [{ version: bad ? 2 : 3 }] } }]);
  });

  it.each<[string, number, Row, boolean]>([
    ['a discount paid back after the handover', 1, { deltaMinor: -300 }, true],
    ['less food paid back, when all the food was handed over', 2, { ...oneBox, deltaMinor: -1908 }, false],
  ])('explains %s without calling the change activated', async (_name, quantity, terms, afterHandover) => {
    const orderId = await sale(quantity);
    await agree(orderId, terms);
    if (!afterHandover) await drain(sb);
    // The worker splits the money at its next step: after the handover, or together with the refund's own result if that comes later.
    await complete(orderId, { handedOver: async () => { // read without the page, which opens a review for work that is still on its way
      expect((await tx(c => investigation(c, { ...makerA, orderId }, sb.fake.account))).finance.priceChange).toBeUndefined(); } });
    expect(await states(orderId)).toEqual([['settling', 'succeeded']]);
    const { maker, commission } = await applyChange(orderId, { moneyOnly: true });
    expect(await states(orderId)).toEqual([['settling', 'succeeded']]);
    expect(await issues(orderId)).toEqual([]);
    const finance = await trace(orderId);
    expect(finance).toMatchObject({ invoices: [], requiresReview: false, correctedCommissionMinor: 288 * quantity + commission,
      priceChange: { changes: [{ outcome: 'price_only', makerDeltaMinor: maker }] } });
    expect((await week()).orders).toMatchObject([{ priceChange: { changes: [{ outcome: 'price_only' }] } }]);
    expect((await statement()).lines[0]).toMatchObject({ makerPayableMinor: 1512 * quantity, revised: { makerPayableMinor: 1512 * quantity + maker } });
  });

  it('explains a discount of an order the customer cancelled after it left', async () => {
    const orderId = await sale(1, true);
    await agree(orderId, { deltaMinor: -300 });
    await depart(orderId);
    const [{ version }] = await rows('SELECT version FROM seller_orders WHERE id=$1', orderId);
    await ok(api(sb, P.buyer1, 'POST', `/v1/orders/${orderId}/cancel`, { expectedVersion: version }));
    await drain(sb);
    expect(await states(orderId)).toEqual([['settling', 'succeeded']]);
    await applyChange(orderId, { moneyOnly: true });
    expect(await issues(orderId)).toEqual([]);
    expect(await trace(orderId)).toMatchObject({ priceChange: { changes: [{ outcome: 'price_only', makerDeltaMinor: -238 }] } });
    const paper = await statement();
    expect(paper.lines[0]).toMatchObject({ payableStatus: 'reversed', payableMinor: 0, makerPayableMinor: 1962, revised: { makerPayableMinor: 1724 } });
    expect(paper.totals).toMatchObject({ earnedMinor: 0, adjustmentsMinor: 1724, ledgerOwedToMakerMinor: 1724 });
    // Only this way of ending the order leaves the whole discount to post.
    await tx(async (c) => {
      await c.query("SET LOCAL session_replication_role='replica'");
      await c.query("UPDATE seller_orders SET cancel_reason='customer_delivery_cancel_before_dispatch' WHERE id=$1", [orderId]);
      expect((await investigation(c, { ...makerA, orderId }, sb.fake.account)).issues).toContain('unreconciled_totals');
    });
  });

  it('still flags every posting that is not exactly the agreed one', async () => {
    const orderId = await sale();
    await agree(orderId, { deltaMinor: 300 });
    await drain(sb);
    const scope = { ...makerA, orderId };
    /** What Finance sees after `write`, which is then undone. */
    const after = async (write: (c: Tx) => Promise<unknown>) => {
      let seen: Awaited<ReturnType<typeof investigation>> | undefined;
      await tx(async (c) => {
        await write(c);
        seen = await investigation(c, scope, sb.fake.account);
        throw new Error('undo');
      }).catch((e: Error) => { if (e.message !== 'undo') throw e; });
      return seen!;
    };
    const spoiled = (spoil: (p: Posting) => void, more: Partial<Apply> = {}) => after(c => apply(c, orderId, { spoil, ...more }));
    const line = (p: Posting, account: string) => p.lines.find(l => l.account === account)!;
    const cent = (p: Posting, from: string, to: string) => { line(p, from).amountMinor -= 1; line(p, to).amountMinor += 1; };

    const good = await spoiled(() => undefined);
    expect(good.issues).toEqual([]);
    expect(good.finance.priceChange?.changes).toHaveLength(1);
    const wrong = (name: string, seen: typeof good, explained = 0) => {
      expect(seen.issues, name).toContain('unreconciled_totals');
      expect(seen.finance.correctedCommissionMinor, name).toBeNull();
      expect(seen.finance.priceChange?.changes ?? [], name).toHaveLength(explained);
      expect(seen.finance.adjustmentEvidence.filter(a => a.verified), name).toHaveLength(explained);
    };
    wrong('one cent from the maker to the commission', await spoiled((p) => { cent(p, ACCOUNTS.commissionRevenue, ACCOUNTS.makerPayable); p.adjusted -= 1; }));
    wrong('one cent from the commission to the service fee', await spoiled(p => cent(p, ACCOUNTS.serviceFeeRevenue, ACCOUNTS.commissionRevenue)));
    wrong('an amount in two lines', await spoiled((p) => { line(p, ACCOUNTS.commissionRevenue).amountMinor += 5; p.lines.push({ account: ACCOUNTS.commissionRevenue, amountMinor: -5 }); }));
    wrong('two lines too many', await spoiled((p) => {
      p.lines.push({ account: ACCOUNTS.commissionRevenue, amountMinor: 10 }, { account: ACCOUNTS.commissionRevenue, amountMinor: -10 });
    }));
    wrong('no maker adjustment', await spoiled((p) => { p.adjusted = 0; }));
    wrong('another adjustment amount', await spoiled((p) => { p.adjusted += 1; }));
    wrong('another kind', await spoiled((p) => { p.kind = 'goodwill'; }));
    wrong('another key', await spoiled((p) => { p.key = `revision-applied:${randomUUID()}`; }));
    wrong('before the money settled', await spoiled((p) => { p.now = new Date(+p.now - 86_400_000); }));
    wrong('an increase that was never activated', await spoiled(() => undefined, { moneyOnly: true }));
    wrong('a second posting for the same change', await after(async (c) => {
      await apply(c, orderId, {});
      await postJournal(c, { economicEventKey: `again:${orderId}`, kind: 'revision_applied', sellerOrderId: orderId, currency: 'USD', now: sb.clock.now(), postings: [
        { account: ACCOUNTS.commissionRevenue, amountMinor: -10 }, { account: ACCOUNTS.serviceFeeRevenue, amountMinor: 10 }] });
    }), 1);

    // Records that the database normally protects, changed after a correct posting.
    const forge = (options: Apply, ...sql: string[]) => after(async (c) => {
      await apply(c, orderId, options);
      await c.query("SET LOCAL session_replication_role='replica'");
      for (const s of sql) expect((await c.query(s)).rowCount).toBe(1);
    });
    const forged = (...sql: string[]) => forge({}, ...sql);
    const revision = (side: string) => `UPDATE order_revisions SET ${side}=jsonb_set(jsonb_set(${side},
      '{totals,productMinor}', to_jsonb((${side}->'totals'->>'productMinor')::int-1)),
      '{totals,serviceFeeMinor}', to_jsonb((${side}->'totals'->>'serviceFeeMinor')::int+1))`;
    const invoice = 'UPDATE order_invoices SET net_product_minor=net_product_minor-1,service_fee_minor=service_fee_minor+1 WHERE version=2';
    wrong('an invoice with another split', await forged(invoice));
    wrong('another starting price, with the same difference', await forged(revision('base_agreement'), revision('proposed_snapshot'), invoice));
    wrong('an increase that was never activated, after the order ended', await forge({ moneyOnly: true },
      `UPDATE seller_orders SET status='canceled' WHERE id='${orderId}'`));
    wrong('a maker adjustment recorded a second later', await forged("UPDATE maker_adjustments SET created_at=created_at+interval '1 second'"));
    wrong('an extra payment that was given back although the change is in force', await after(async (c) => {
      await apply(c, orderId, {});
      const { rows: [{ id }] } = await c.query('SELECT payment_attempt_id AS id FROM revision_settlement_links WHERE payment_attempt_id IS NOT NULL');
      await postRevisionReturn(c, { order: await lockOrder(c, orderId), attemptId: id, amountMinor: 300, now: sb.clock.now() });
    }));
    wrong('money that did not settle', await forged("UPDATE revision_settlements SET state='failed',settled_at=NULL"));
    wrong('another journal for the money itself', await forged(
      `UPDATE revision_settlements SET journal_id=(SELECT id FROM journals WHERE kind='capture' AND seller_order_id='${orderId}')`));

    const unposted = await after(c => apply(c, orderId, { unposted: true }));
    expect(unposted.issues, 'activated without its posting').toContain('unreconciled_totals');
  });

  it('has no revised figures when the commission record of the sale is missing', async () => { // no route shows such a sale today
    const orderId = await boxes();
    await agree(orderId, { deltaMinor: -300 });
    await drain(sb);
    await applyChange(orderId);
    await handOver(orderId);
    const seen = await tx(async c => saleTrace(c, (await evidenceIds(c, C.makers.a, [orderId]))[0], C.makers.a, sb.fake.account));
    expect(seen.issues).toContain('ambiguous_source');
    expect(seen.finance).toMatchObject({ basisMinor: null, originalCommissionMinor: null, requiresReview: true,
      priceChange: { changes: [{ basisDeltaMinor: -283 }], revisedBasisMinor: null, revisedCommissionMinor: null } });
  });

  it('leaves a sale without a change as it was', async () => {
    const orderId = await sale();
    await complete(orderId);
    const finance = await ok(api(sb, P.founderA, 'GET', `/v1/ops/economics/orders/${orderId}`));
    expect(finance).not.toHaveProperty('priceChange');
    expect((await ok(api(sb, P.makerA, 'GET', '/v1/maker/economics?week=2026-12-07'))).orders[0]).not.toHaveProperty('priceChange');
    expect((await statement()).lines[0]).not.toHaveProperty('revised');
  });
});

describe('payouts and recovery of a sale whose price was changed', () => {
  const [first, second, third] = ['2026-12-16', '2026-12-23', '2026-12-30'];
  let bank: FakePayoutProvider;
  let spare: string[];
  beforeEach(async () => {
    await economicsWorld();
    bank = new FakePayoutProvider(sb.fake.account);
    spare = [P.buyer2, P.buyer1];
    await tx(c => recordPayoutDestination(c, makerA, { provider: 'fake', environment: 'test', account: sb.fake.account, destination: 'fake_a',
      reference: randomUUID(), observedAt: sb.clock.now(), verified: true }));
    await tx(c => recordPayoutCycle(c, makerA, { version: 'v1', plan: 'premium', cadence: 'weekly', effectiveAt: new Date('2026-12-01T05:00Z'),
      anchor: first, cutoffDaysBefore: 0, cutoffTime: '00:00', runTime: '09:00', minimumMinor: 1 }));
  });
  afterEach(async () => { await sb?.app.close(); });

  const service = () => sandboxBatchPayouts(sb.deps, bank);
  const payableOf = async (orderId: string) => (await rows('SELECT id FROM payables WHERE seller_order_id=$1', orderId))[0].id as string;
  /** The bank says that this much of the sale can be paid out. */
  const fund = async (orderId: string, amountMinor = 1512) => {
    sb.clock.advance(1000);
    const payableId = await payableOf(orderId);
    await tx(c => recordPayoutSignal(c, makerA, { kind: 'available', payableId, reference: randomUUID(), observedAt: sb.clock.now(), amountMinor }));
  };
  const inspect = (date: string, account: string | null = sb.fake.account) =>
    tx(c => inspectPayout(c, makerA, date, () => new Date(date + 'T06:00Z'), account));
  const line = async (orderId: string, date = first) => (await inspect(date)).lines.find(l => l.orderId === orderId);
  async function schedule(date: string) {
    sb.clock.set(date + 'T06:00Z');
    return service().schedule(P.founderA, makerA, date);
  }
  const tick = async () => {
    sb.clock.advance(300_001);
    await runDueJobs(sb.deps, service().handlers);
  };
  async function send(allocationId: string, date: string) {
    sb.clock.set(date + 'T14:00Z');
    const order = { allocationId, attemptId: randomUUID() as string, replaces: null };
    await service().queue(P.founderA, order);
    await tick();
    return { order, async settle() {
      bank.report('payout.send:' + order.attemptId, { kind: 'paid', id: randomUUID() });
      await tick();
      await service().reconcile(P.founderA, order.attemptId);
    } };
  }
  const pay = async (allocationId: string, date: string) => (await send(allocationId, date)).settle();
  const owed = async () => (await ok(api(sb, P.makerA, 'GET', '/v1/maker/statement'))).totals.ledgerOwedToMakerMinor as number;
  /** A finished sale without a change, so that there is something else to pay. */
  async function other(amountMinor = 1512) {
    const [buyer] = spare.splice(0, 1);
    await setupPayment(sb, buyer);
    const orderId = await placeConfirmedOrder(sb, buyer, {
      makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 });
    await handOver(orderId, buyer);
    await fund(orderId, amountMinor);
    return orderId;
  }
  async function changedSale(deltaMinor: number, options: Apply = {}) {
    const orderId = await sale();
    await agree(orderId, { deltaMinor });
    await drain(sb);
    return { orderId, ...await applyChange(orderId, options) };
  }

  it.each([[300, 238], [-300, -238]])('pays a change of %i cents that was posted before the weekly payout once', async (deltaMinor, maker) => {
    const { orderId } = await changedSale(deltaMinor);
    await complete(orderId);
    await fund(orderId, 1750);
    for (const account of [null, sb.fake.account]) {
      expect(await inspect(first, account)).toMatchObject({ requiresReview: false, availableMinor: 1512 + maker,
        lines: [{ state: 'available', amountMinor: 1512 }], adjustments: [{ reason: 'order_change', amountMinor: maker }] });
    }
    const batch = await schedule(first);
    expect(batch).toMatchObject({ netMinor: 1512 + maker });
    await pay(batch!.batchId, first);
    expect(await owed()).toBe(0);
    expect(await inspect(second)).toMatchObject({ lines: [], adjustments: [], requiresReview: false });
    expect(await schedule(second)).toBeNull();
    expect((await tx(c => investigation(c, { ...makerA, orderId }, sb.fake.account))).issues).toEqual([]);
  });

  it.each([[300, 238], [-300, -238]])('settles a change of %i cents posted after the weekly payout with the next one, once', async (deltaMinor, maker) => {
    const { orderId } = await changedSale(deltaMinor, { unposted: true });
    await complete(orderId);
    await fund(orderId, 1750);
    const paid = await schedule(first);
    expect(paid).toMatchObject({ netMinor: 1512 });
    await pay(paid!.batchId, first);
    await applyChange(orderId, { late: true });
    expect(await owed()).toBe(maker);
    // Nothing else to pay yet. The difference waits, it is not lost and it does not become a payout of its own.
    expect(await inspect(second)).toMatchObject({ lines: [], adjustments: [], availableMinor: 0 });
    await other(1750);
    // Without a provider account an earlier payout cannot be proven, so Finance looks at it.
    expect(await inspect(second, null)).toMatchObject({ requiresReview: true });
    expect(await inspect(second)).toMatchObject({ requiresReview: false, availableMinor: 1512 + maker, lines: [{ amountMinor: 1512 }],
      adjustments: [{ orderId, amountMinor: maker }] });
    const batch = await schedule(second);
    expect(batch).toMatchObject({ netMinor: 1512 + maker });
    await pay(batch!.batchId, second);
    expect(await owed()).toBe(0);
    await other(1750);
    expect(await inspect(third)).toMatchObject({ availableMinor: 1512, adjustments: [], requiresReview: false });
  });

  it('holds a sale while its change is unfinished and releases an agreed discount without new terms once it is posted', async () => {
    const orderId = await sale();
    await agree(orderId, { deltaMinor: -300 });
    await drain(sb); // paid back before the handover, so the split is a step of its own
    await complete(orderId, { stopBeforePosting: true });
    await fund(orderId);
    expect(await states(orderId)).toEqual([['settling', 'succeeded']]);
    const free = await other();
    expect(await line(orderId)).toMatchObject({ state: 'held', reason: 'reconciliation' });
    expect(await inspect(first)).toMatchObject({ requiresReview: false, availableMinor: 1512, available: [{ orderId: free }] });
    await applyChange(orderId, { moneyOnly: true });
    expect(await states(orderId)).toEqual([['settling', 'succeeded']]);
    expect(await line(orderId)).toMatchObject({ state: 'available' });
    const batch = await schedule(first);
    expect(batch).toMatchObject({ netMinor: 1512 + 1274 });
    await pay(batch!.batchId, first);
    expect(await owed()).toBe(0);
  });

  const wrongPostings: [string, number, (p: Posting) => void][] = [
    ['an increase with another amount', 300, (p) => { p.adjusted += 1; }],
    ['a discount with another amount', -300, (p) => { p.adjusted += 1; }],
    ['an increase with another key', 300, (p) => { p.key = `revision-applied:${randomUUID()}`; }],
    ['a discount with a wrong split', -300, (p) => {
      p.lines.find(l => l.account === ACCOUNTS.makerPayable)!.amountMinor -= 1;
      p.lines.find(l => l.account === ACCOUNTS.commissionRevenue)!.amountMinor += 1;
      p.adjusted += 1;
    }],
  ];
  it.each(wrongPostings)('does not pay %s before Finance looked at it', async (_name, deltaMinor, spoil) => {
    const { orderId } = await changedSale(deltaMinor, { spoil });
    await complete(orderId);
    await fund(orderId, 1750);
    for (const account of [null, sb.fake.account]) {
      expect(await inspect(first, account)).toMatchObject({ requiresReview: true, adjustments: [], reviewAdjustments: [{ reason: 'order_change' }] });
    }
    expect(await schedule(first)).toBeNull();
  });

  it.each(wrongPostings)('does not carry %s to the next payout when it arrives after the weekly one', async (_name, deltaMinor, spoil) => {
    const { orderId } = await changedSale(deltaMinor, { unposted: true });
    await complete(orderId);
    await fund(orderId, 1750);
    await pay((await schedule(first))!.batchId, first);
    await applyChange(orderId, { late: true, spoil });
    await other(1750);
    expect(await inspect(second)).toMatchObject({ requiresReview: true, adjustments: [], reviewAdjustments: [{ orderId, reason: 'order_change' }] });
    expect(await schedule(second)).toBeNull();
  });

  it('pays the other sales while a discounted one waits for its handover', async () => {
    const { orderId } = await changedSale(-300);
    await other();
    expect(await line(orderId)).toMatchObject({ state: 'pending', reason: 'not_earned' });
    expect(await inspect(first)).toMatchObject({ requiresReview: false, availableMinor: 1512 });
  });

  it('waits until the bank has the extra money too', async () => {
    const { orderId } = await changedSale(300);
    await complete(orderId);
    await fund(orderId, 1749);
    await other();
    expect(await line(orderId)).toMatchObject({ state: 'pending', reason: 'provider_unavailable' });
    expect(await schedule(first)).toMatchObject({ netMinor: 1512 });
    await fund(orderId, 1750);
    expect(await line(orderId, second)).toMatchObject({ state: 'available' });
  });

  it('stops a prepared payout when a change is posted, and still closes one that was already sent', async () => {
    const { orderId } = await changedSale(300, { unposted: true });
    await complete(orderId);
    await fund(orderId, 1750);
    const batch = await schedule(first);
    const post = (c: Tx) => apply(c, orderId, { late: true });
    await tx(async (c) => {
      await post(c);
      await expect(dispatchBatch(c, batch!.batchId, sb.fake.account, () => new Date(first + 'T14:00Z'))).rejects.toThrow(/adjustments changed/);
      // The next run does not take the difference either while the first payout is open.
      expect(await inspectPayout(c, makerA, second, () => new Date(second + 'T06:00Z'), sb.fake.account))
        .toMatchObject({ requiresReview: true, adjustments: [], reviewAdjustments: [{ reason: 'order_change', amountMinor: 238 }] });
      throw new Error('undo');
    }).catch((e: Error) => { if (e.message !== 'undo') throw e; });
    const sent = await send(batch!.batchId, first);
    await tx(post);
    await sent.settle();
    expect(await owed()).toBe(238);
    await other(1750);
    expect(await inspect(second)).toMatchObject({ requiresReview: false, availableMinor: 1750 });
  });

  it('asks Finance before paying anything after a discounted order was cancelled on its way', async () => {
    const orderId = await sale(1, true);
    await agree(orderId, { deltaMinor: -300 });
    await depart(orderId);
    const [{ version }] = await rows('SELECT version FROM seller_orders WHERE id=$1', orderId);
    await ok(api(sb, P.buyer1, 'POST', `/v1/orders/${orderId}/cancel`, { expectedVersion: version }));
    await drain(sb);
    await applyChange(orderId, { moneyOnly: true });
    await other();
    expect(await inspect(first)).toMatchObject({ requiresReview: true, reviewAdjustments: [{ reason: 'order_change', amountMinor: -238 }] });
    expect(await schedule(first)).toBeNull();
  });

  it.each<[string, number, Row, number]>([
    ['a discount of 6.00', 1, { deltaMinor: -600 }, 150],
    ['one box less', 2, { ...oneBox, deltaMinor: -1908 }, 1458],
  ])('does not explain all of %s when the cancellation before departure already used a part of it, and pays the other sales', async (_name, quantity, terms, left) => {
    const orderId = await sale(quantity, true);
    await agree(orderId, terms);
    await drain(sb);
    const [{ version }] = await rows('SELECT version FROM seller_orders WHERE id=$1', orderId);
    await ok(api(sb, P.buyer1, 'POST', `/v1/orders/${orderId}/cancel`, { expectedVersion: version }));
    await drain(sb);
    expect(await states(orderId)).toEqual([['settling', 'succeeded']]);
    const unapplied = async (c: Tx) => Number((await c.query(`SELECT sum(p.amount_minor) AS n FROM postings p JOIN journals j ON j.id=p.journal_id
      WHERE j.seller_order_id=$1 AND p.account=$2`, [orderId, ACCOUNTS.revisionUnapplied])).rows[0].n);
    // 4.50 of what went back stands for the delivery fee. The rest waits for a decision and holds nothing else.
    expect(await tx(unapplied)).toBe(left);
    expect((await tx(c => investigation(c, { ...makerA, orderId }, sb.fake.account))).issues).toEqual([]);
    await other();
    for (const account of [null, sb.fake.account]) expect(await inspect(first, account)).toMatchObject({ requiresReview: false, availableMinor: 1512 });
    expect(await inspect(first)).toMatchObject({ adjustments: [], reviewAdjustments: [] });
    expect(await inspect(first, 'other_account')).toMatchObject({ requiresReview: true });
    await tx(async c => {
      // A settling revision alone does not prove that the bank returned the discount.
      await c.query("UPDATE revision_settlements SET evidence='{}' WHERE seller_order_id=$1", [orderId]);
      for (const account of [null, sb.fake.account]) {
        expect(await inspectPayout(c, makerA, first, () => new Date(first + 'T06:00Z'), account))
          .toMatchObject({ requiresReview: true, reviewAdjustments: [{ orderId, reason: 'customer_late_cancel_retained' }] });
      }
      throw new Error('undo');
    }).catch((e: Error) => { if (e.message !== 'undo') throw e; });
    await tx(async (c) => {
      await apply(c, orderId, { moneyOnly: true });
      expect(await unapplied(c)).toBe(-450);
      expect(await inspectPayout(c, makerA, first, () => new Date(first + 'T06:00Z'), sb.fake.account))
        .toMatchObject({ requiresReview: true, adjustments: [] });
      const seen = await investigation(c, { ...makerA, orderId }, sb.fake.account);
      expect(seen.issues).toContain('unreconciled_totals');
      expect(seen.finance.priceChange).toBeUndefined();
      // The money alone shows it too, whatever reason the order has.
      await c.query("SET LOCAL session_replication_role='replica'");
      await c.query("UPDATE seller_orders SET cancel_reason='customer_delivery_cancel_after_dispatch' WHERE id=$1", [orderId]);
      expect((await investigation(c, { ...makerA, orderId }, sb.fake.account)).issues).toContain('unreconciled_totals');
      throw new Error('undo');
    }).catch((e: Error) => { if (e.message !== 'undo') throw e; });
    sb.clock.set(first + 'T06:00Z');
    const maker = await ok(api(sb, P.makerA, 'GET', '/v1/maker/payouts'));
    const finance = await ok(api(sb, P.founderA, 'GET', `/v1/ops/markets/${M.pilot}/makers/${C.makers.a}/payouts`));
    for (const page of [maker, finance]) {
      expect(page).toMatchObject({ availableMinor: 1512, scheduleReason: null });
      expect(page.adjustments).toEqual([{ orderId, adjustmentId: expect.any(String), batchId: null,
        amountMinor: 1512 * quantity, reason: 'customer_late_cancel_retained' }]);
    }
    MakerPayouts.parse(maker);
    FinancePayouts.parse(finance);
    expect(await schedule(first)).toMatchObject({ netMinor: 1512 });
    expect(await rows('SELECT 1 FROM payout_items WHERE adjustment_id IS NOT NULL')).toEqual([]);
    expect(await tx(unapplied)).toBe(left);
  });

  it('refuses an imported payout of the original amount and counts the paid-back discount in a dispute', async () => {
    const { orderId } = await changedSale(-300);
    await complete(orderId);
    const [charge] = await rows('SELECT id, provider_object_id AS ref FROM payment_attempts WHERE seller_order_id=$1 AND attempt_no=1', orderId);
    const scope = { ...makerA, sellerOrderId: orderId, paymentAttemptId: charge.id, chargeRef: charge.ref, account: sb.fake.account };
    sb.clock.set('2026-12-17T15:00Z');
    const run = (event: RecoveryEvent) => tx(c => applyRecovery(c, scope, event, () => sb.clock.now()));
    const payableId = await payableOf(orderId);
    for (const amountMinor of [1512, 1274]) {
      await expect(run({ id: 'paid', actor: P.founderA, kind: 'paid', payableId, amountMinor, payoutMinor: amountMinor,
        paidAt: '2026-12-16T15:00:00Z', payoutRef: 'po_1', allocationRef: 'alloc_1' })).rejects.toThrow(/unadjusted payable/);
    }
    await run({ kind: 'dispute', actor: P.founderA, id: 'case', disputeRef: 'dp_1', amountMinor: 1908, deadline: '2026-12-25T00:00:00Z',
      reason: 'not_received', evidenceRef: 'ev_1' });
    expect(await tx(c => readRecovery(c, scope, P.founderA, () => sb.clock.now())))
      .toMatchObject({ disputes: [{ overlapMinor: 300, refundProof: [{ amountMinor: 300 }] }] });
  });
});
