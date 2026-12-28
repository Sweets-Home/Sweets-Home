import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx, type Tx } from '../../../src/db/pool';
import { addStock } from '../../../src/modules/inventory/stock';
import { ACCOUNTS, postJournal } from '../../../src/modules/ledger/journals';
import { applyChargeSnapshot } from '../../../src/modules/payments/attempts';
import { handoffCodeFor } from '../../../src/modules/handoff/code';
import {
  inspectPayout, recordPayoutCycle, recordPayoutSignal, schedulePayout, type PayoutSignal, type ReserveOffset,
} from '../../../src/modules/ledger/payouts';
import { projectQualification } from '../../../src/modules/ledger/tiers/events';
import { investigation } from '../../../src/modules/ledger/tiers/trace';
import { enableSandboxCommission } from '../../../src/modules/payments/commission-snapshot';
import { queueSettlement } from '../../../src/modules/payments/revision-settlement';
import { accept, api, checkoutOne, drain, getOrderAs, placeConfirmedOrder, releaseToMaker, setupPayment, type Sandbox } from '../../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../../src/sandbox/seed';
import { freshWorld } from '../../helpers/sandbox';

const { people: P, markets } = SANDBOX_IDS;
const scope = { makerId: C.makers.a, marketId: markets.pilot, currency: 'USD' };
const cycle = {
  version: 'basic-v1', plan: 'basic', cadence: 'fortnightly', effectiveAt: new Date('2026-12-01T05:00Z'),
  anchor: '2026-12-16', cutoffDaysBefore: 0, cutoffTime: '00:00', runTime: '09:00', minimumMinor: 1,
} as const;
const observedAt = new Date('2026-12-14T15:00Z');
const clock = () => new Date('2026-12-16T06:00Z');
const available = (payableId: string, reference = 'fake-availability') => ({
  kind: 'available', payableId, reference, observedAt, amountMinor: 1680,
} as const);

describe('earned payable allocation in PostgreSQL', () => {
  let sb: Sandbox;
  const tx = <T>(fn: (client: Tx) => Promise<T>) => withTx(sb.deps.pool, fn);
  const query = async (sql: string, args: unknown[] = []) => (await sb.deps.pool.query(sql, args)).rows;
  const signal = (event: PayoutSignal) => tx(client => recordPayoutSignal(client, scope, event));
  const preview = () => tx(client => inspectPayout(client, scope, cycle.anchor, clock));
  const allocate = (offset?: ReserveOffset) => tx(client => schedulePayout(client, scope, cycle.anchor, clock, offset));
  /** STAND-IN for a stop just before P03-08 makes the paid change the agreement: that step's own job is lost. */
  const notYetActive = async () => {
    const [{ id, order_id: orderId }] = await query('SELECT id, seller_order_id AS order_id FROM revision_settlements');
    await tx(c => queueSettlement(c, { id, orderId }, 'activate', sb.clock.now(), sb.clock.now()));
    await query("UPDATE jobs SET status='done' WHERE operation_key LIKE 'revision.settle:%:activate'");
  };
  const prepare = async (buyerId: string = P.buyer1, complete = true) => {
    await setupPayment(sb, buyerId);
    const orderId = await placeConfirmedOrder(sb, buyerId, {
      makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120,
    });
    if (complete) {
      const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, orderId);
      expect((await api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code })).status).toBe(200);
    }
    const [{ id }] = await query('SELECT id FROM payables WHERE seller_order_id=$1', [orderId]);
    return { orderId, id: id as string };
  };
  beforeEach(async () => {
    ({ sb } = await freshWorld());
    await tx(client => addStock(client, { personId: P.makerA, grants: [] }, {
      listingId: C.listings.brownies, quantity: 2, now: sb.clock.now(), reason: 'second synthetic order',
    }));
    await tx(client => recordPayoutCycle(client, scope, cycle));
  });
  afterEach(async () => { await sb?.app.close(); });


  it('holds only the sale with an unresolved payment mismatch and releases it for a later run', async () => {
    const a = await prepare();
    const b = await prepare(P.buyer2);
    await signal(available(a.id));
    await signal(available(b.id, 'unaffected'));
    const [attempt] = await query(
      "SELECT id, provider_object_id FROM payment_attempts WHERE seller_order_id=$1 AND status='succeeded'", [a.orderId],
    );
    const snapshot = await sb.fake.retrievePayment(attempt.provider_object_id);
    expect(await tx(client => applyChargeSnapshot(client, sb.deps, {
      attemptId: attempt.id, snapshot: { ...snapshot, amountMinor: snapshot.amountMinor + 1 },
    }))).toBe('mismatch');
    expect(await query("SELECT reason FROM payment_reconciliation_exceptions WHERE seller_order_id=$1 AND status='open'", [a.orderId]))
      .toEqual([{ reason: 'charge_amount_mismatch' }]);
    expect((await preview()).lines).toContainEqual(expect.objectContaining({
      payableId: a.id, state: 'held', reason: 'reconciliation', exception: true,
    }));
    expect(await allocate()).toMatchObject({ netMinor: 1680 });
    expect(await query('SELECT payable_id FROM payout_items')).toEqual([{ payable_id: b.id }]);
    await query("UPDATE payment_reconciliation_exceptions SET status='resolved' WHERE seller_order_id=$1", [a.orderId]);
    const next = await tx(client => schedulePayout(client, scope, '2026-12-30', () => new Date('2026-12-30T05:00Z')));
    expect(next).toMatchObject({ netMinor: 1680 });
    expect(await query('SELECT payable_id FROM payout_items WHERE batch_id=$1', [next!.batchId])).toEqual([{ payable_id: a.id }]);
  });

  /** One sale with an agreed change, at the step before its money moves. */
  async function changed(deltaMinor: number, smaller = false) {
    await setupPayment(sb, P.buyer1);
    const quantity = smaller ? 2 : 1;
    const orderId = await placeConfirmedOrder(sb, P.buyer1, {
      makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 * quantity, quantity });
    return { ...await agree(orderId, deltaMinor, smaller), quantity };
  }
  async function agree(orderId: string, deltaMinor: number, smaller = false) {
    const at = `/v1/orders/${orderId}`;
    const change = await api(sb, P.buyer1, 'POST', at + '/changes', { expectedVersion: 1, note: 'Synthetic change' });
    const revision = await api(sb, P.makerA, 'POST', at + '/revisions', { expectedVersion: 1, changeId: change.body.changeId, deltaMinor,
      ...(smaller ? { lines: [{ listingVersionId: C.versions.brownies, quantity: 1 }] } : {}) });
    expect(revision.status, JSON.stringify(revision.body)).toBe(201);
    for (const person of [P.buyer1, P.makerA]) {
      expect((await api(sb, person, 'POST', `${at}/revisions/${revision.body.revisionId}/votes`,
        { expectedVersion: revision.body.version, decision: 'approve' })).status).toBe(200);
    }
    const [{ id }] = await query('SELECT id FROM payables WHERE seller_order_id=$1', [orderId]);
    const deliver = async () => {
      const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, orderId);
      expect((await api(sb, P.makerA, 'POST', `${at}/handoffs/code`, { code })).status).toBe(200);
      await drain(sb);
    };
    return { id: id as string, at: `${at}/revisions/${revision.body.revisionId}`, version: revision.body.version, deliver };
  }

  type Changed = Awaited<ReturnType<typeof changed>>;
  it.each<[string, number, boolean, (sale: Changed) => Promise<unknown>]>([
    ['an extra payment that was declined twice', 300, false, async (sale) => {
      sb.fake.scriptCharges('fail', 'fail');
      await drain(sb);
      const [{ ref }] = await query('SELECT payment_method_ref AS ref FROM payment_attempts ORDER BY attempt_no DESC LIMIT 1');
      expect((await api(sb, P.buyer1, 'POST', sale.at + '/payment', { expectedVersion: sale.version, paymentMethodRef: ref })).status).toBe(202);
      await drain(sb);
    }],
    ['an extra payment nobody made in time', 300, false, async () => {
      sb.fake.scriptCharges('fail');
      await drain(sb);
      sb.clock.advance(5 * 60_000);
      await drain(sb);
    }],
    ['an extra payment returned after the handover', 300, false, async () => { await notYetActive(); await drain(sb); }],
    ['less food, handed over before its refund was sent', -2120, true, async () => undefined],
    ['less food, whose refund the bank refused', -2120, true, async () => {
      sb.fake.scriptRefunds('fail');
      await drain(sb);
    }],
  ])('pays the maker the original amount after %s', async (_name, deltaMinor, smaller, settle) => {
    const sale = await changed(deltaMinor, smaller);
    await settle(sale);
    await sale.deliver();
    expect(await query('SELECT state FROM order_revisions')).toEqual([{ state: 'failed' }]);
    await signal({ ...available(sale.id), amountMinor: 1680 * sale.quantity });
    // Also for a payout through a provider account, which waits for every refund that is still owed.
    for (const account of [null, sb.fake.account]) {
      expect((await tx(client => inspectPayout(client, scope, cycle.anchor, clock, account))).lines)
        .toEqual([expect.objectContaining({ payableId: sale.id, state: 'available' })]);
    }
    expect(await tx(client => schedulePayout(client, scope, cycle.anchor, clock, undefined, sb.fake.account))).toMatchObject({ netMinor: 1680 * sale.quantity });
  });

  it.each([
    ['an extra payment that settled', 300, false, 'revision_topup'],
    ['a reduction that settled', -300, true, 'revision_reduction'],
    ['an extra payment that was returned', 300, true, 'revision_return'],
  ] as const)('sees no mismatch and nothing to review in a sale with %s', async (_name, deltaMinor, complete, kind) => {
    const origin = new Date('2026-11-02T05:00:00Z');
    await query(`INSERT INTO tier_policies(scope_type,scope_id,version,first_threshold,second_threshold,effective_at,timezone,immediate_exception,author_id,reason,created_at)
      VALUES('global','global',1,1,2,$1,'America/New_York',false,$2,'SANDBOX FIXTURE',$1)`, [origin, P.founderA]);
    await query(`INSERT INTO policy_notices(policy_id,maker_id,channel,created_at) SELECT id,$1,'in_app',$2 FROM tier_policies`, [C.makers.a, origin]);
    await query(`INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,maker_id,plan,effective_from,recorded_at)
      VALUES('fixture',gen_random_uuid(),'plan',1,$1,'premium',$2,$2)`, [C.makers.a, origin]);
    await setupPayment(sb, P.buyer1);
    const checkout = await checkoutOne(sb, P.buyer1, { makerId: C.makers.a, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 });
    const orderId = checkout.body.orders[0].sellerOrderId as string;
    await tx(client => enableSandboxCommission(client, sb.deps, orderId));
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
    await drain(sb);

    const scoped = { ...scope, orderId };
    const issues = async () => (await tx(client => investigation(client, scoped, sb.fake.account))).issues;
    const statement = async () => (await api(sb, P.makerA, 'GET', '/v1/maker/statement')).body;
    expect(await issues()).toEqual([]);
    const before = await statement();
    // This checkout keeps invoice v1 in the confirmed order until a replacement is issued.
    const invoice = () => query(`SELECT o.net_product_minor,o.service_fee_minor,o.delivery_minor,o.tax_minor,o.total_minor,
        s.basis_minor,s.commission_minor,p.id AS payable_id,p.amount_minor,coalesce(a.active_invoice_version,1) AS version,
        to_jsonb(i) AS issued_invoice
      FROM seller_orders o JOIN commission_snapshots s ON s.seller_order_id=o.id
      JOIN payables p ON p.seller_order_id=o.id
      LEFT JOIN order_agreements a ON a.seller_order_id=o.id
      LEFT JOIN order_invoices i ON i.seller_order_id=o.id WHERE o.id=$1`, [orderId]);
    const original = await invoice();
    expect(original).toMatchObject([{ net_product_minor: 2000, service_fee_minor: 120, delivery_minor: 0, tax_minor: 0,
      total_minor: 2120, basis_minor: 2000, commission_minor: 320, amount_minor: 1680, version: 1 }]);
    const sale = await agree(orderId, deltaMinor);
    await notYetActive();
    await drain(sb);
    expect((await api(sb, P.buyer1, 'GET', sale.at + '/settlement')).body).toMatchObject({ state: 'succeeded', deltaMinor });
    expect(await statement()).toEqual(before);
    if (complete) {
      await sale.deliver();
      const [event] = await query("SELECT id FROM outbox WHERE event_type='order.completed' AND aggregate_id=$1", [orderId]);
      await tx(client => projectQualification(client, sb.clock, event.id));
      // A $3 discount returns $2.83 of product and $0.17 of fees. Refunding an extra payment leaves the sale intact.
      const reduced = kind === 'revision_reduction';
      expect(await query('SELECT seller_order_id, counts, retained_product_minor, reason FROM qualification_events'))
        .toEqual([{ seller_order_id: orderId, counts: true, retained_product_minor: reduced ? 1717 : 2000,
          reason: reduced ? 'partial_product_retained' : 'completed' }]);
    }
    expect(await invoice()).toEqual(original);

    const trail = await api(sb, P.founderA, 'GET', `/v1/ops/orders/${orderId}/money-trail`);
    expect(trail.status).toBe(200);
    expect(trail.body).toMatchObject({ openExceptions: [], adjustments: deltaMinor < 0 ? [expect.objectContaining({ reason: 'order_change', amountMinor: -238 })] : [], makerPayable: { amountMinor: 1680, status: complete ? 'earned' : 'pending' } });
    expect(trail.body.journals.map((j: { kind: string }) => j.kind)).toContain(kind);
    expect(await issues()).toEqual([]);
    expect(await query('SELECT * FROM economics_reviews')).toEqual([]);
    expect(await query("SELECT * FROM payment_reconciliation_exceptions WHERE status='open'")).toEqual([]);
    expect((await statement()).totals).toMatchObject({ [complete ? 'earnedMinor' : 'pendingMinor']: 1680, adjustmentsMinor: deltaMinor < 0 ? -238 : 0, ledgerOwedToMakerMinor: deltaMinor < 0 ? 1442 : 1680 });
    const week = await api(sb, P.makerA, 'GET', '/v1/maker/economics?week=2026-12-07');
    expect(week.status, JSON.stringify(week.body)).toBe(200);
    expect(week.body.orders).toEqual(complete ? [expect.objectContaining({ orderId, requiresReview: false, originalCommissionMinor: 320, correctedCommissionMinor: deltaMinor < 0 ? 275 : 320 })] : []);

    await signal(available(sale.id));
    if (!complete) return expect((await preview()).lines).toEqual([expect.objectContaining({ state: 'pending', reason: 'not_earned' })]);
    // The discount was split at the handover (P03-08), so nothing holds the sale any more. An unfinished one does: see the next case.
    expect((await preview()).lines).toEqual([expect.objectContaining({ payableId: sale.id, state: 'available' })]);
  });

  it('holds only the sale whose agreed change is not finished', async () => {
    const a = await prepare(P.buyer1, false);
    const b = await prepare(P.buyer2);
    const at = `/v1/orders/${a.orderId}`;
    const change = await api(sb, P.buyer1, 'POST', at + '/changes', { expectedVersion: 1, note: 'Synthetic discount' });
    const revision = await api(sb, P.makerA, 'POST', at + '/revisions', { expectedVersion: 1, changeId: change.body.changeId, deltaMinor: -300 });
    for (const person of [P.buyer1, P.makerA]) {
      expect((await api(sb, person, 'POST', `${at}/revisions/${revision.body.revisionId}/votes`,
        { expectedVersion: revision.body.version, decision: 'approve' })).status).toBe(200);
    }
    sb.fake.scriptRefunds('pending'); // the bank has not answered, so the change is not finished
    await drain(sb);
    const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, a.orderId);
    expect((await api(sb, P.makerA, 'POST', `${at}/handoffs/code`, { code })).status).toBe(200);
    await drain(sb);
    await signal(available(a.id));
    await signal(available(b.id, 'unaffected'));
    expect((await preview()).lines).toContainEqual(expect.objectContaining({ payableId: a.id, state: 'held', reason: 'reconciliation' }));
    expect(await allocate()).toMatchObject({ netMinor: 1680 });
    expect(await query('SELECT payable_id FROM payout_items')).toEqual([{ payable_id: b.id }]);
  });

  it('preserves pre-cutoff evidence through an unchanged availability refresh', async () => {
    const a = await prepare();
    await signal(available(a.id));
    expect((await preview()).availableMinor).toBe(1680);
    await signal({ ...available(a.id, 'refresh'), observedAt: new Date('2026-12-16T05:30Z') });
    expect((await preview()).availableMinor).toBe(1680);
    expect(await allocate()).toMatchObject({ netMinor: 1680 });
    expect(await query('SELECT availability_ref FROM payout_items')).toEqual([{ availability_ref: 'fake-availability' }]);
  });

  it('waits for another run after a post-cutoff revocation or insufficient balance, even if restored', async () => {
    const a = await prepare();
    const b = await prepare(P.buyer2);
    await signal(available(a.id));
    await signal(available(b.id, 'other'));
    const cutoff = new Date('2026-12-16T05:00Z');
    await signal({ ...available(a.id, 'withdrawn'), kind: 'unavailable', observedAt: cutoff });
    await signal({ ...available(b.id, 'partial'), amountMinor: 1679, observedAt: cutoff });
    expect(await allocate()).toBeNull();
    await signal({ ...available(a.id, 'restored-a'), observedAt: clock() });
    await signal({ ...available(b.id, 'restored-b'), observedAt: clock() });
    expect(await allocate()).toBeNull();
    expect(await tx(client => schedulePayout(client, scope, '2026-12-30', () => new Date('2026-12-30T05:00Z'))))
      .toMatchObject({ netMinor: 3360 });
  });

  it('rolls back a delayed offset when the run closes, timestamps in-window decisions and replays history', async () => {
    const a = await prepare();
    await signal(available(a.id));
    await query('CREATE TABLE IF NOT EXISTS payout_window_probe (id uuid DEFAULT gen_random_uuid())');
    let now = clock();
    const run = (reserve: ReserveOffset) => tx(client => schedulePayout(client, scope, cycle.anchor, () => now, reserve));
    const late = new Date('2026-12-16T15:00Z');
    const offset = { reference: 'delayed-offset', amountMinor: 840 };
    for (const result of [null, offset]) {
      now = clock();
      await expect(run(async client => {
        await client.query('INSERT INTO payout_window_probe DEFAULT VALUES');
        now = late;
        return result;
      })).rejects.toThrow(/window/);
      expect(await query('SELECT * FROM payout_window_probe')).toEqual([]);
      expect(await query('SELECT * FROM payout_batches')).toEqual([]);
    }
    now = clock();
    const decision = new Date('2026-12-16T13:59Z');
    const first = await run(async () => { now = decision; return offset; });
    expect(first).toMatchObject({ scheduledAt: decision, netMinor: 840, offsetMinor: 840 });
    now = late;
    expect(await run(async () => { throw new Error('unexpected repeat reservation'); })).toEqual(first);
  });


  it('excludes paid imports and their original adjustments after an order lock wait', async () => {
    const a = await prepare();
    const b = await prepare(P.buyer2);
    await signal(available(a.id));
    await signal(available(b.id, 'unpaid'));
    sb.clock.set('2026-12-15T10:00:00Z');
    const [{ id: lineId }] = await query('SELECT id FROM item_snapshots WHERE seller_order_id=$1', [a.orderId]);
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${a.orderId}/missing-items`, { lineId })).status).toBe(200);

    // A prior bank payment is being imported under REC's existing sale lock.
    const holder = await sb.deps.pool.connect();
    let pending: ReturnType<typeof allocate> | undefined;
    try {
      await holder.query('BEGIN');
      const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() AS pid');
      await holder.query('SELECT id FROM seller_orders WHERE id=$1 FOR UPDATE', [a.orderId]);
      await postJournal(holder, {
        economicEventKey: 'payout-paid:' + a.id, kind: 'payout_paid', providerRef: 'fake-paid',
        sellerOrderId: a.orderId, currency: 'USD', now: observedAt, postings: [
          { account: ACCOUNTS.makerPayable, ownerId: scope.makerId, amountMinor: 1680 },
          { account: ACCOUNTS.processorClearing, amountMinor: -1680 },
        ],
      });
      pending = allocate();
      void pending.catch(() => undefined);
      await vi.waitFor(async () => {
        const waiting = await query('SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid]);
        expect(waiting.length).toBeGreaterThan(0);
      }, { timeout: 5000 });
      await holder.query('COMMIT');
      expect(await pending).toMatchObject({ netMinor: 1680 });
    } finally {
      holder.release(true);
      await pending;
    }
    expect(await query('SELECT payable_id FROM payout_items')).toEqual([{ payable_id: b.id }]);
    expect((await preview()).lines).toEqual([]);
  });

  it('requires earned funds, provider availability before cutoff and an enabled destination', async () => {
    const a = await prepare();
    const b = await prepare(P.buyer2, false);
    await signal(available(b.id, 'pending'));
    expect((await preview()).lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ payableId: a.id, reason: 'provider_unavailable' }),
      expect.objectContaining({ payableId: b.id, reason: 'not_earned' }),
    ]));
    await signal({ ...available(a.id), observedAt: new Date('2026-12-16T05:00Z') });
    expect(await allocate()).toBeNull();
    await query("UPDATE makers SET provider_status='pending' WHERE id=$1", [scope.makerId]);
    const next = () => tx(client => schedulePayout(client, scope, '2026-12-30', () => new Date('2026-12-30T05:00Z')));
    expect(await next()).toBeNull();
    await query("UPDATE makers SET provider_status='enabled' WHERE id=$1", [scope.makerId]);
    expect(await next()).toMatchObject({ netMinor: 1680, runDate: '2026-12-30' });
  });

  it('applies the 48-hour boundary exclusively and never derives bank arrival from a scheduled run', async () => {
    const a = await prepare();
    const b = await prepare(P.buyer2);
    await signal({ ...available(a.id), observedAt: new Date('2026-12-08T01:00Z') });
    await signal({ ...available(b.id, 'other'), observedAt: new Date('2026-12-08T01:00Z') });
    await tx(client => recordPayoutCycle(client, scope, {
      ...cycle, version: 'boundary', effectiveAt: new Date('2026-12-02T05:00Z'),
      anchor: '2026-12-09', cutoffTime: '10:10', runTime: '14:00',
    }));
    const run = (at: Date) => tx(client => schedulePayout(client, scope, '2026-12-09', () => at));
    await expect(run(new Date('2026-12-09T15:09:59.999Z'))).rejects.toThrow(/window/);
    const batch = await run(new Date('2026-12-09T15:10Z'));
    expect(batch).toMatchObject({ netMinor: 1680, state: 'scheduled' });
    expect(batch).not.toHaveProperty('arrivalAt');
    expect(await query('SELECT payable_id FROM payout_items')).toEqual([{ payable_id: a.id }]);
  });

  it('respects independent order and destination holds while unrelated funds remain allocatable', async () => {
    const a = await prepare();
    const b = await prepare(P.buyer2);
    await signal(available(a.id));
    await signal(available(b.id, 'other'));
    const hold = { kind: 'hold', payableId: a.id, reason: 'review', observedAt, reviewAt: clock() } as const;
    await signal({ ...hold, reference: 'case-1' });
    await signal({ ...hold, reference: 'case-2' });
    await signal({ ...hold, payableId: null, reference: 'destination' });
    expect(await allocate()).toBeNull();
    const release = (holdRef: string) => signal({
      kind: 'release', reference: 'cleared-' + holdRef, holdRef, reason: 'verified', observedAt: clock(),
    });
    await release('destination');
    await release('case-1');
    expect((await preview()).lines).toContainEqual(expect.objectContaining({
      payableId: a.id, state: 'held', holds: [{ reference: 'case-2', reason: 'review', reviewAt: clock() }],
    }));
    const batch = await allocate();
    expect(batch).toMatchObject({ netMinor: 1680, state: 'scheduled', runAt: new Date('2026-12-16T14:00Z') });
    expect(await query('SELECT payable_id FROM payout_items')).toEqual([{ payable_id: b.id }]);
    await release('case-2');
    expect(await allocate()).toEqual(batch);
    await tx(client => recordPayoutCycle(client, scope, {
      ...cycle, version: 'premium-v2', plan: 'premium', cadence: 'weekly', effectiveAt: new Date('2026-12-17T00:00Z'),
      anchor: '2026-12-23',
    }));
    const next = await tx(client => schedulePayout(client, scope, '2026-12-23', () => new Date('2026-12-23T05:00Z')));
    expect(next).toMatchObject({ netMinor: 1680, version: 'premium-v2' });
    expect(await query('SELECT payable_id FROM payout_items WHERE batch_id=$1', [next!.batchId])).toEqual([{ payable_id: a.id }]);
  });

  it('serializes actual database sessions, reserves one authorized offset and retains a sealed allocation', async () => {
    const a = await prepare();
    await signal(available(a.id));
    const reserve = vi.fn<ReserveOffset>(async (_client, input) => {
      expect(input).toMatchObject({ ...scope, availableMinor: 1680 });
      return { reference: 'recovery-1', amountMinor: 840 };
    });
    const clients = await Promise.all([sb.deps.pool.connect(), sb.deps.pool.connect()]);
    try {
      const results = await Promise.all(clients.map(async (client) => {
        await client.query('BEGIN');
        const batch = await schedulePayout(client, scope, cycle.anchor, clock, reserve);
        await client.query('COMMIT');
        return batch;
      }));
      expect(results[1]).toEqual(results[0]);
      expect(results[0]).toMatchObject({ netMinor: 840, offsetMinor: 840, offsetRef: 'recovery-1' });
      expect(reserve).toHaveBeenCalledTimes(1);
    } finally {
      for (const client of clients) client.release(true);
    }
    expect(await query('SELECT count(*) FROM payout_batches')).toEqual([{ count: 1 }]);
    await expect(query('DELETE FROM payout_items')).rejects.toThrow();
    await expect(query('UPDATE payout_batches SET net_minor=1')).rejects.toThrow();
    expect(await query('SELECT status FROM payables')).toEqual([{ status: 'earned' }]);
    expect(await query("SELECT id FROM journals WHERE kind LIKE 'payout%'")).toEqual([]);
    expect(await tx(client => schedulePayout(client, scope, '2026-12-30', () => new Date('2026-12-30T05:00Z')))).toBeNull();
  });

  it('fails closed for stale, partial or mis-scoped evidence and refuses changed replays', async () => {
    const a = await prepare();
    const evidence = available(a.id);
    await signal(evidence);
    await signal(evidence);
    expect(await query('SELECT count(*) FROM payout_signals')).toEqual([{ count: 1 }]);
    await expect(signal({ ...evidence, amountMinor: 100 })).rejects.toThrow(/conflict/);
    for (const wrong of [{ currency: 'GBP' }, { marketId: markets.london }, { makerId: C.makers.b }]) {
      await expect(tx(client => recordPayoutSignal(client, { ...scope, ...wrong }, available(a.id, 'wrong')))).rejects.toThrow(/scope/);
    }
    await signal({ ...evidence, reference: 'withdrawn', kind: 'unavailable', observedAt: new Date('2026-12-15T18:00Z') });
    await expect(signal({ ...evidence, reference: 'late' })).rejects.toThrow(/stale/);
    expect(await allocate()).toBeNull();
    await signal({ ...evidence, reference: 'partial', observedAt: new Date('2026-12-15T19:00Z'), amountMinor: 1679 });
    expect(await allocate()).toBeNull();
  });


  it('carries signed maker cancellation costs until an eligible batch clears the configured minimum', async () => {
    const sale = await prepare();
    const reversed = await prepare(P.buyer2, false);
    const { body } = await getOrderAs(sb, P.makerA, reversed.orderId);
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${reversed.orderId}/maker-cancel`, {
      expectedVersion: body.version, reason: 'test cancellation', disposition: 'waste',
    })).status).toBe(200);
    expect(await preview()).toMatchObject({ availableMinor: -91 });
    expect(await allocate()).toBeNull();
    await signal(available(sale.id));
    await tx(client => recordPayoutCycle(client, scope, {
      ...cycle, version: 'minimum', effectiveAt: new Date('2026-12-03T05:00Z'), minimumMinor: 1600,
    }));
    expect(await preview()).toMatchObject({ availableMinor: 1589 });
    expect(await allocate()).toBeNull();
    expect(await query('SELECT * FROM payout_items')).toEqual([]);
    await tx(client => recordPayoutCycle(client, scope, {
      ...cycle, version: 'lower-minimum', effectiveAt: new Date('2026-12-04T05:00Z'), minimumMinor: 1589,
    }));
    expect(await allocate()).toMatchObject({ netMinor: 1589 });
    expect(await query('SELECT amount_minor FROM payout_items ORDER BY 1')).toEqual([{ amount_minor: -91 }, { amount_minor: 1680 }]);
  });

  it('pairs a missing-item adjustment with its original sale, even if reported after the eligibility cutoff', async () => {
    const a = await prepare();
    const b = await prepare(P.buyer2);
    await signal(available(a.id));
    await signal(available(b.id, 'other'));
    const [{ id: lineId }] = await query('SELECT id FROM item_snapshots WHERE seller_order_id=$1', [a.orderId]);
    sb.clock.advance(clock().getTime() - sb.clock.now().getTime());
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${a.orderId}/missing-items`, { lineId })).status).toBe(200);
    expect(await allocate()).toMatchObject({ netMinor: 1680 });
    expect(await query('SELECT amount_minor FROM payout_items ORDER BY 1')).toEqual([
      { amount_minor: -1680 }, { amount_minor: 1680 }, { amount_minor: 1680 },
    ]);
  });

  it('refuses to infer authority for an unlinked negative adjustment', async () => {
    const a = await prepare();
    await signal(available(a.id));
    await query(`INSERT INTO maker_adjustments(adjustment_key,maker_id,currency,amount_minor,reason,created_at)
      VALUES ('unverified',$1,'USD',-200,'unknown',$2)`, [scope.makerId, observedAt]);
    expect(await preview()).toMatchObject({ requiresReview: true });
    expect(await allocate()).toBeNull();
  });


  it('checks handoff evidence, even with an earned row and fake available funds', async () => {
    const a = await prepare(P.buyer1, false);
    await query(`UPDATE payables SET status='earned', earned_at=created_at, eligible_at=created_at + interval '48 hours'
      WHERE id=$1`, [a.id]);
    await signal(available(a.id));
    expect(await allocate()).toBeNull();
  });

  it('rejects an observation predating the original payable', async () => {
    const a = await prepare();
    await expect(signal({ ...available(a.id), observedAt: cycle.effectiveAt })).rejects.toThrow(/scope/);
    expect(await allocate()).toBeNull();
  });

  it('observes an uncommitted hold after waiting for the writer and keeps it until explicit release', async () => {
    const a = await prepare();
    await signal(available(a.id));
    const holder = await sb.deps.pool.connect();
    let claim: ReturnType<typeof allocate> | undefined;
    try {
      await holder.query('BEGIN');
      const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() AS pid');
      await recordPayoutSignal(holder, scope, {
        kind: 'hold', payableId: a.id, reference: 'risk', reason: 'review', observedAt, reviewAt: new Date('2026-12-15T06:00Z'),
      });
      claim = allocate();
      const deadline = Date.now() + 5000;
      while (!(await query(`SELECT pid FROM pg_stat_activity WHERE datname=current_database()
        AND wait_event_type='Lock' AND $1=ANY(pg_blocking_pids(pid))`, [pid])).length) {
        if (Date.now() > deadline) throw new Error('expected blocked payout claim');
        await delay(10);
      }
      await holder.query('COMMIT');
      expect(await claim).toBeNull();
    } finally {
      holder.release(true);
      await claim;
    }
    await expect(signal({ kind: 'release', reference: 'invalid', holdRef: 'wrong', reason: 'test', observedAt }))
      .rejects.toThrow(/not_active/);
    expect(await allocate()).toBeNull();
  });

  it('fails closed without an assigned plan or if a version is reused with changed terms', async () => {
    await tx(client => recordPayoutCycle(client, scope, cycle));
    await expect(tx(client => recordPayoutCycle(client, scope, { ...cycle, minimumMinor: 2000 }))).rejects.toThrow(/conflict/);
    await expect(tx(client => inspectPayout(client, { ...scope, makerId: C.makers.b }, cycle.anchor, clock)))
      .rejects.toThrow(/cycle_required/);
    await expect(tx(client => schedulePayout(client, scope, cycle.anchor, () => new Date('2026-12-16T14:00:01Z'))))
      .rejects.toThrow(/window/);
  });

  it('reserves post-allocation recovery for REC without duplicating a prior-sale adjustment', async () => {
    const a = await prepare();
    const b = await prepare(P.buyer2);
    await signal(available(a.id));
    sb.clock.set('2026-12-16T15:00:00Z');
    expect(await allocate()).toMatchObject({ netMinor: 1680 });
    const [{ id: lineId }] = await query('SELECT id FROM item_snapshots WHERE seller_order_id=$1', [a.orderId]);
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${a.orderId}/missing-items`, { lineId })).status).toBe(200);
    await signal({ ...available(b.id, 'second'), observedAt: sb.clock.now() });
    const next = await tx(client => schedulePayout(client, scope, '2026-12-30', () => new Date('2026-12-30T05:00Z')));
    expect(next).toMatchObject({ netMinor: 1680 });
    expect(await query('SELECT * FROM payout_items WHERE adjustment_id IS NOT NULL')).toEqual([]);
    expect(await query("SELECT amount_minor FROM maker_adjustments WHERE reason='missing_item'")).toEqual([{ amount_minor: -1680 }]);
  });

  it('rolls back offset and allocation together when reservation is invalid', async () => {
    const a = await prepare();
    await signal(available(a.id));
    await query('CREATE TABLE IF NOT EXISTS payout_rollback_probe (id uuid DEFAULT gen_random_uuid())');
    for (const amountMinor of [1681, 0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(allocate(async client => {
        await client.query('INSERT INTO payout_rollback_probe DEFAULT VALUES');
        return { reference: 'invalid', amountMinor };
      })).rejects.toThrow(/offset/);
    }
    expect(await query('SELECT * FROM payout_rollback_probe')).toEqual([]);
    expect(await query('SELECT * FROM payout_batches')).toEqual([]);
    expect(await allocate()).toMatchObject({ netMinor: 1680 });
  });
});
