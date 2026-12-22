import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx, type Pool, type Tx } from '../../src/db/pool';
import { jobHandlers } from '../../src/jobs/registry';
import { enqueueJob, runDueJobs } from '../../src/platform/jobs';
import { handoffCodeFor } from '../../src/modules/handoff/code';
import { ACCOUNTS, postJournal } from '../../src/modules/ledger/journals';
import { projectQualification } from '../../src/modules/ledger/tiers/events';
import { moveCredit } from '../../src/modules/operations/credit';
import { getOrder } from '../../src/modules/orders/repo';
import { applyChargeSnapshot, claimDispatch, getAttempt, prepareAttempt, transmitAndApply } from '../../src/modules/payments/attempts';
import { enableSandboxCommission, resolveConfirmedSplit } from '../../src/modules/payments/commission-snapshot';
import { PAYMENT_POLICY } from '../../src/policy';
import { accept, api, checkout, createSandbox, deliverEvent, drain, placeConfirmedOrder, releaseToMaker, setupPayment,
  type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as catalog, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const { people: p, markets: { pilot } } = SANDBOX_IDS;
const makerId = catalog.makers.a;
const one = { makerId, expectedTotalMinor: 2120, lines: [{ listingVersionId: catalog.versions.brownies, quantity: 1 }] };
const two = { makerId, expectedTotalMinor: 5936, lines: [...one.lines, { listingVersionId: catalog.versions.maamoul, quantity: 2 }] };
const other = { makerId: catalog.makers.b, expectedTotalMinor: 1590, lines: [{ listingVersionId: catalog.versions.ghorayeba, quantity: 1 }] };

describe('P05-06 isolated confirmation and payment recovery', () => {
  let sb: Sandbox;
  let db: Pool;
  const run = <T>(fn: (tx: Tx) => Promise<T>) => withTx(db, fn);
  const rows = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows;
  const snapshots = () => rows('SELECT * FROM commission_snapshots ORDER BY maker_id');
  const attemptFor = async (id: string) => getAttempt(db, (await rows('SELECT id FROM payment_attempts WHERE seller_order_id=$1', [id]))[0].id);
  const enable = (id: string) => run(tx => enableSandboxCommission(tx, sb.deps, id));
  const restart = async () => {
    await sb.app.close();
    sb = await createSandbox({ pool: db, config: sb.deps.config, clock: sb.clock, fake: sb.fake });
  };
  beforeEach(async () => {
    ({ sb } = await freshWorld());
    db = sb.deps.pool;
    await setupPayment(sb, p.buyer1);
  });
  afterEach(async () => { vi.restoreAllMocks(); await sb?.app.close(); });

  async function acquisition(buyer: string = p.buyer1) {
    const at = new Date('2026-12-06T15:00:00Z');
    return withTx(db, async tx => {
      const { rows: [pair] } = await tx.query<{ id: string }>(`WITH link AS (
        INSERT INTO maker_links(maker_id,purpose,token_digest,key_version,status,issued_by,issued_at)
        VALUES($1,'storefront',repeat('1',64),1,'active',$2,$3) RETURNING id
      ), context AS (
        INSERT INTO referral_contexts(link_id,maker_id,token_digest,session_digest,state,created_at,expires_at,closed_at)
        SELECT id,$1,repeat('2',64),repeat('3',64),'consumed',$3,$3::timestamptz+interval '720 hours',$3 FROM link
        RETURNING id,link_id
      ) INSERT INTO customer_acquisitions(customer_id,maker_id,link_id,context_id,identity_digest,signup_ref,created_at)
        SELECT $4,$1,link_id,id,repeat('4',64),'fixture',$3 FROM context RETURNING id`, [makerId, p.makerA, at, buyer]);
      await tx.query(`INSERT INTO acquisition_events(acquisition_id,version,kind,maker_id,customer_id,at)
        VALUES ($1,1,'acquired',$2,$3,$4)`, [pair.id, makerId, buyer, at]);
      await tx.query('INSERT INTO acquisition_accounts VALUES ($1,$2,1)', [pair.id, buyer]);
      return { source: 'acquired', bps: 800, acquisitionId: pair.id, acquisitionVersion: 1, milestoneId: null } as const;
    });
  }

  const policy = async () => (await rows(`INSERT INTO tier_policies(scope_type,scope_id,version,first_threshold,second_threshold,
    effective_at,timezone,author_id,reason,created_at)
    VALUES('global','global',1,3,5,'2026-12-07T05:00:00Z','America/New_York',$1,'fixture','2026-12-01T00:00:00Z') RETURNING id`,
  [p.founderA]))[0].id;
  const plan = async (maker: string = makerId, ref = 'basic', until: Date | null = null, from = sb.clock.now()) =>
    (await rows(`INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,maker_id,plan,effective_from,
      effective_to,recorded_at) VALUES ('fixture',$1,$2,1,$3,$4,$5,$6,$7) RETURNING id`,
    [maker + ref, ref, maker, ref === 'premium' ? 'premium' : 'basic', from, until, sb.clock.now()]))[0].id;
  async function accepted(active = true, purchase = one) {
    const result = await checkout(sb, p.buyer1, { sellers: [purchase] });
    const id: string = result.body.orders[0].sellerOrderId;
    if (active) await enable(id);
    await releaseToMaker(sb);
    expect((await accept(sb, p.makerA, id)).status).toBe(202);
    return id;
  }
  async function prepare(id: string) {
    const order = await getOrder(db, id);
    const attempt = await run(tx => prepareAttempt(tx, { orderId: id, operationId: order.paymentOperationId!,
      attemptNo: 1, predecessorId: null, now: sb.clock.now() }, sb.deps));
    if (!attempt) throw new Error('attempt not prepared');
    return attempt;
  }
  async function complete(id: string) {
    const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, id);
    expect((await api(sb, p.makerA, 'POST', '/v1/orders/' + id + '/handoffs/code', { code })).status).toBe(200);
  }

  it('keeps ordinary checkout unchanged without opt-in and rejects enrollment after dispatch', async () => {
    await acquisition();
    const id = await accepted(false);
    await drain(sb);
    expect(await getOrder(db, id)).toMatchObject({ status: 'confirmed', commissionBps: 1600 });
    await expect(enable(id)).rejects.toThrow(/commission_enrollment_closed/);
    expect(await snapshots()).toEqual([]);
  });

  it('binds two seller orders independently, freezes the accepted terms, and survives a worker restart and duplicate success', async () => {
    const pair = await acquisition();
    const policyId = await policy();
    const entitlementId = await plan();
    await plan(other.makerId, 'premium');
    const checkoutResult = await checkout(sb, p.buyer1, { sellers: [two, other] });
    const [a, b] = [makerId, other.makerId].map(maker => checkoutResult.body.orders.find((o: { makerId: string }) => o.makerId === maker).sellerOrderId as string);
    await Promise.all([enable(a), enable(b)]);
    await releaseToMaker(sb);
    expect((await accept(sb, p.makerA, a)).status).toBe(202);
    expect((await accept(sb, p.makerB, b)).status).toBe(202);
    const before = await getOrder(db, a);
    await restart();
    await drain(sb);
    const attempt = await attemptFor(a);
    const snapshot = await sb.fake.retrievePayment(attempt.providerObjectId!);
    await restart();
    const replay = () => run(tx => applyChargeSnapshot(tx, sb.deps, { attemptId: attempt.id, snapshot }));
    expect(await Promise.all([replay(), replay()])).toEqual(['duplicate', 'duplicate']);
    expect(await snapshots()).toMatchObject([
      { seller_order_id: a, source: 'acquired', acquisition_id: pair.acquisitionId, milestone_id: null, entitlement_id: entitlementId,
        policy_id: policyId, plan: 'basic', applied_bps: 800, basis_minor: 5600, commission_minor: 448, maker_payable_minor: 5152,
        estimate_bps: 1600, estimate_commission_minor: 896 },
      { seller_order_id: b, source: 'marketplace', acquisition_id: null, plan: 'premium', applied_bps: 1600, commission_minor: 240,
        maker_payable_minor: 1260 },
    ]);
    expect(await getOrder(db, a)).toMatchObject({ terms: before.terms, totalMinor: 5936, makerPayableMinor: 5152, commissionMinor: 448 });
    expect(await rows(`SELECT l.basis_minor,l.commission_minor FROM commission_snapshot_lines l
      JOIN commission_snapshots s ON s.id=l.snapshot_id WHERE seller_order_id=$1 ORDER BY l.basis_minor`, [a]))
      .toEqual([{ basis_minor: 2000, commission_minor: 160 }, { basis_minor: 3600, commission_minor: 288 }]);
    expect(await rows("SELECT amount_minor,status FROM payables ORDER BY maker_id"))
      .toEqual([{ amount_minor: 5152, status: 'pending' }, { amount_minor: 1260, status: 'pending' }]);
    expect(await rows("SELECT id FROM journals WHERE kind='capture'")).toHaveLength(2);
    expect(sb.fake.calls.createCharge.map(c => c.amountMinor).sort()).toEqual([1590, 5936]);
  });

  it('rejects a restore fence and missing evidence before dispatch, including direct claims', async () => {
    const id = await accepted(false);
    const fenced = { ...sb.deps, config: { ...sb.deps.config, RESTORE_FENCE: '1' as const } };
    await expect(run(tx => enableSandboxCommission(tx, fenced, id))).rejects.toThrow();
    await enable(id);
    const attempt = await prepare(id);
    await expect(run(tx => claimDispatch(tx, attempt.id, sb.clock.now()))).rejects.toThrow();
    await expect(transmitAndApply(fenced, attempt)).rejects.toThrow();
    await expect(transmitAndApply(sb.deps, attempt)).rejects.toThrow(/entitlement/);
    await plan();
    await expect(transmitAndApply(sb.deps, attempt)).rejects.toThrow(/policy/);
    expect((await attemptFor(id)).dispatchedAt).toBeNull();
    expect(sb.fake.calls.createCharge).toHaveLength(0);
    await policy();
    await drain(sb);
    expect(await snapshots()).toMatchObject([{ source: 'marketplace', applied_bps: 1600 }]);
  });

  it('refuses enrollment without a transaction and an existing capture before first submission', async () => {
    await policy();
    await plan();
    const id = await accepted(false);
    const client = await db.connect();
    try { await expect(enableSandboxCommission(client, sb.deps, id)).rejects.toThrow(/transaction/i); }
    finally { client.release(); }
    await enable(id);
    const attempt = await prepare(id);
    await run(tx => postJournal(tx, { economicEventKey: 'capture:' + randomUUID(), kind: 'capture',
      currency: 'USD', providerRef: 'fake-historical', sellerOrderId: id, now: sb.clock.now(), postings: [
        { account: ACCOUNTS.processorClearing, amountMinor: 2120 }, { account: ACCOUNTS.makerPayable, amountMinor: -2120, ownerId: makerId },
      ] }));
    await expect(transmitAndApply(sb.deps, attempt)).rejects.toThrow(/commission_capture_conflict/);
    expect((await attemptFor(id)).dispatchedAt).toBeNull();
    expect(sb.fake.calls.createCharge).toHaveLength(0);
  });

  it('resolves again at confirmation, even if the plan changed after the only submission', async () => {
    const change = new Date(+sb.clock.now() + 6 * 60_000);
    await policy();
    await plan(makerId, 'basic', change);
    const premiumId = await plan(makerId, 'premium', null, change);
    await acquisition();
    const id = await accepted();
    sb.fake.scriptCharges('processing');
    await drain(sb);
    const attempt = await attemptFor(id);
    sb.clock.set(change.toISOString());
    sb.fake.settleCharge(attempt.providerObjectId!, 'succeeded');
    const event = await deliverEvent(sb, 'charge.updated', attempt.providerObjectId!);
    expect(event.status).toBe(200);
    await drain(sb);
    expect(await snapshots()).toMatchObject([{ plan: 'premium', entitlement_id: premiumId, applied_bps: 800, decided_at: change }]);
    expect(sb.fake.calls.createCharge).toHaveLength(1);
  });

  it('reconciles a lost response by attempt metadata even within the replay window and never re-creates a charge', async () => {
    await policy();
    await plan();
    const id = await accepted();
    sb.fake.scriptCharges('lost_response');
    await drain(sb);
    const original = await attemptFor(id);
    expect(original.status).toBe('unknown');
    const replay = vi.spyOn(sb.fake, 'replayCreate');
    const reconcile = vi.spyOn(sb.fake, 'reconcilePayment');
    await restart();
    sb.clock.advance(PAYMENT_POLICY.reconcileFirstDelayMs);
    await drain(sb);
    expect(reconcile).toHaveBeenCalledWith(expect.objectContaining({ attemptId: original.id }));
    expect(replay).not.toHaveBeenCalled();
    expect(sb.fake.calls.createCharge).toHaveLength(1);
    expect(await attemptFor(id)).toMatchObject({ id: original.id, status: 'succeeded' });
    expect(await snapshots()).toHaveLength(1);
  });

  it.each(['entitlement', 'payable', 'journal', 'other capture'])('holds the verified original on a %s conflict and never downgrades or retries it', async conflict => {
    await policy();
    await plan();
    await acquisition();
    const id = await accepted();
    sb.fake.scriptCharges('processing');
    await drain(sb);
    const attempt = await attemptFor(id);
    const objectId = attempt.providerObjectId!;
    if (conflict === 'entitlement') await plan(makerId, 'premium');
    if (conflict === 'payable') await rows(`INSERT INTO payables (seller_order_id,maker_id,currency,amount_minor,status,created_at)
      VALUES ($1,$2,'USD',1680,'pending',$3)`, [id, makerId, sb.clock.now()]);
    if (conflict === 'journal' || conflict === 'other capture') await run(tx => postJournal(tx, {
      economicEventKey: 'capture:' + (conflict === 'journal' ? attempt.id : randomUUID()), kind: 'capture',
      currency: 'USD', providerRef: objectId, sellerOrderId: id, now: sb.clock.now(), postings: [
        { account: ACCOUNTS.processorClearing, amountMinor: 111 }, { account: ACCOUNTS.commissionRevenue, amountMinor: -111 },
      ] }));
    sb.fake.settleCharge(objectId, 'succeeded');
    const snapshot = await sb.fake.retrievePayment(objectId);
    expect(await run(tx => applyChargeSnapshot(tx, sb.deps, { attemptId: attempt.id, snapshot }))).toBe('commission_review');
    await restart();
    const read = vi.spyOn(sb.fake, 'retrievePayment');
    sb.clock.advance(PAYMENT_POLICY.reconcileFirstDelayMs);
    await drain(sb);
    expect(read).toHaveBeenCalledExactlyOnceWith(objectId);
    expect(await rows("SELECT id FROM audit_events WHERE action='commission.capture_reconciled' AND subject_id=$1", [attempt.id])).toHaveLength(1);
    const stale = { ...snapshot, status: 'failed' as const, failureCode: 'card_declined' };
    await run(tx => applyChargeSnapshot(tx, sb.deps, { attemptId: attempt.id, snapshot: stale }));
    expect(await attemptFor(id)).toMatchObject({ id: attempt.id, providerObjectId: objectId, status: 'unknown', operationKey: attempt.operationKey });
    expect(await getOrder(db, id)).toMatchObject({ status: 'accepted', paymentStatus: 'unknown', commissionBps: 1600 });
    expect(await rows("SELECT status FROM reservations WHERE seller_order_id=$1", [id])).toEqual([{ status: 'held' }]);
    expect(await rows('SELECT status,reason,provider_object_id FROM payment_reconciliation_exceptions'))
      .toEqual([{ status: 'open', reason: 'commission_review_required', provider_object_id: objectId }]);
    expect(await rows("SELECT after FROM audit_events WHERE action='commission.capture_review' AND subject_id=$1", [attempt.id]))
      .toMatchObject([{ after: { status: 'succeeded', objectId, amountMinor: 2120, currency: 'USD', operationKey: attempt.operationKey } }]);
    expect(await snapshots()).toHaveLength(0);
    expect(await rows('SELECT amount_minor FROM payables')).toEqual(conflict === 'payable' ? [{ amount_minor: 1680 }] : []);
    expect(await rows("SELECT id FROM journals WHERE kind='capture'")).toHaveLength(conflict === 'journal' || conflict === 'other capture' ? 1 : 0);
    expect(sb.fake.calls.createCharge).toHaveLength(1);
  });

  it.each(['failed', 'returned'])('earns no commission or payable on a %s charge', async outcome => {
    await policy();
    await plan();
    const id = await accepted();
    sb.fake.scriptCharges(outcome === 'failed' ? 'fail' : 'processing');
    await drain(sb);
    if (outcome === 'returned') {
      const objectId = (await attemptFor(id)).providerObjectId!;
      const response = await api(sb, p.buyer1, 'POST', '/v1/orders/' + id + '/cancel', { expectedVersion: (await getOrder(db, id)).version });
      expect(response.body.cancellationRequested).toBe(true);
      sb.fake.settleCharge(objectId, 'succeeded');
      await deliverEvent(sb, 'charge.updated', objectId);
      await drain(sb);
      expect(sb.fake.calls.createRefund).toHaveLength(1);
      expect(await rows("SELECT id FROM journals WHERE kind='capture_to_return'")).toHaveLength(1);
    } else expect((await attemptFor(id)).status).toBe('definite_failure');
    expect(await snapshots()).toEqual([]);
    expect(await rows("SELECT id FROM journals WHERE kind='capture'")).toEqual([]);
    expect(await rows('SELECT id FROM payables')).toEqual([]);
  });

  it('reverses the actual maker split on maker cancellation and keeps its original snapshot', async () => {
    await policy();
    await plan();
    await acquisition();
    const id = await accepted();
    await drain(sb);
    const before = await snapshots();
    const response = await api(sb, p.makerA, 'POST', '/v1/orders/' + id + '/maker-cancel',
      { expectedVersion: (await getOrder(db, id)).version, reason: 'Synthetic cancellation', disposition: 'waste' });
    expect(response.body.status).toBe('canceled');
    await drain(sb);
    expect(await snapshots()).toEqual(before);
    expect(await rows("SELECT amount_minor,status FROM payables")).toEqual([{ amount_minor: 1840, status: 'reversed' }]);
    const entries = await rows(`SELECT j.kind,p.account,p.amount_minor FROM postings p JOIN journals j ON j.id=p.journal_id
      WHERE j.seller_order_id=$1 AND account IN ($2,$3) ORDER BY j.kind,p.account`, [id, ACCOUNTS.makerPayable, ACCOUNTS.commissionRevenue]);
    expect(entries).toEqual([
      { kind: 'capture', account: ACCOUNTS.makerPayable, amount_minor: -1840 },
      { kind: 'capture', account: ACCOUNTS.commissionRevenue, amount_minor: -160 },
      { kind: 'maker_cancel_reversal', account: ACCOUNTS.makerPayable, amount_minor: 1840 },
      { kind: 'maker_cancel_reversal', account: ACCOUNTS.commissionRevenue, amount_minor: 160 },
      { kind: 'maker_processor_cost', account: ACCOUNTS.makerPayable, amount_minor: 91 },
    ]);
    expect(sb.fake.calls.createRefund.map(r => r.amountMinor)).toEqual([2120]);
  });

  it('uses only the net card contribution and keeps the full acquired basis on mixed credit', async () => {
    const source = await placeConfirmedOrder(sb, p.buyer1, { makerId, makerPersonId: p.makerA,
      listingVersionId: catalog.versions.maamoul, quantity: 2, expectedTotalMinor: 3816 });
    await complete(source);
    const proposal = await api(sb, p.support, 'POST', '/v1/ops/approvals/goodwill-credits',
      { orderId: source, amountMinor: 500, reason: 'Synthetic allowance' });
    const { requestId, termsHash } = proposal.body;
    const decision = await api(sb, p.founderB, 'POST', '/v1/ops/approvals/' + requestId + '/decisions', { termsHash, decision: 'approve' });
    expect(decision.body.status).toBe('approved');
    await drain(sb);
    await policy();
    await plan();
    await acquisition();
    const orderId: string = (await checkout(sb, p.buyer1, { sellers: [one] })).body.orders[0].sellerOrderId;
    await enable(orderId);
    const common = { marketId: pilot, currency: 'USD' as const, orderId };
    const reservationId = randomUUID();
    await run(tx => moveCredit(tx, sb.deps, p.buyer1, { ...common, kind: 'reserve', amountMinor: 500, id: reservationId, tender: 'mixed' }));
    await releaseToMaker(sb);
    await accept(sb, p.makerA, orderId);
    await run(tx => moveCredit(tx, sb.deps, p.founderA, { ...common, kind: 'apply', id: randomUUID(), reservationId }));
    await drain(sb);
    expect(sb.fake.calls.createCharge.map(c => c.amountMinor)).toEqual([3816, 1620]);
    expect(await snapshots()).toMatchObject([{ seller_order_id: orderId, basis_minor: 2000, commission_minor: 160, maker_payable_minor: 1840 }]);
    const lines = await rows(`SELECT account,amount_minor FROM postings p JOIN journals j ON p.journal_id=j.id
      WHERE j.seller_order_id=$1 AND j.kind='capture'`, [orderId]);
    expect(Object.fromEntries(lines.map(line => [line.account, line.amount_minor]))).toEqual({
      [ACCOUNTS.processorClearing]: 1620, 'liability:platform_purchase_credit': 500, [ACCOUNTS.makerPayable]: -1840,
      [ACCOUNTS.commissionRevenue]: -160, [ACCOUNTS.serviceFeeRevenue]: -120,
    });
  });

  it('requires projection of the first paid completion, then uses its local anniversary and confirmation entitlement', async () => {
    await policy();
    const anniversary = new Date('2027-12-07T15:05:00Z');
    await plan(makerId, 'basic', new Date(+anniversary + 1));
    await plan(makerId, 'premium', null, new Date(+anniversary + 1));
    await acquisition();
    const id = await accepted();
    await drain(sb);
    await complete(id);
    const order = await getOrder(db, id);
    expect(order.completedAt).toEqual(new Date('2026-12-07T15:05:00Z'));
    const attempt = await attemptFor(id);
    const resolve = (at: Date) => run(tx => resolveConfirmedSplit(tx, order, attempt.id, at));
    await expect(resolve(sb.clock.now())).rejects.toThrow(/projection/);
    const [event] = await rows("SELECT id FROM outbox WHERE event_type='order.completed' AND aggregate_id=$1", [id]);
    await run(tx => projectQualification(tx, sb.clock, event.id));
    const [milestone] = await rows('SELECT id FROM acquisition_milestones');
    expect(await resolve(new Date(+anniversary - 1))).toMatchObject({ milestoneId: milestone.id, bps: 800 });
    expect(await resolve(anniversary)).toMatchObject({ milestoneId: milestone.id, plan: 'basic', bps: 1000 });
    expect(await resolve(new Date(+anniversary + 1))).toMatchObject({ milestoneId: milestone.id, plan: 'premium', bps: 800 });
    expect(await snapshots()).toMatchObject([{ applied_bps: 800, milestone_id: null }]);
  });

  it('does not reprice or recapture an amended original on delivery of the first success again', async () => {
    await policy();
    await plan();
    const id = await accepted();
    await drain(sb);
    const before = await snapshots();
    const at = (offset: number) => new Date(+sb.clock.now() + 300 + offset);
    const [first] = await rows(`INSERT INTO order_invoices(seller_order_id,maker_id,market_id,customer_id,version,lines,
      currency,net_product_minor,service_fee_minor,delivery_minor,tax_minor,total_minor,delta_minor,issued_at,created_at)
      VALUES($1,$2,$3,$4,1,'[]','USD',2000,120,0,0,2120,0,$5,$5) RETURNING id`,
    [id, makerId, pilot, p.buyer1, at(-300)]);
    const [revision] = await rows(`INSERT INTO order_revisions(seller_order_id,maker_id,market_id,customer_id,version,
      base_version,base_agreement,proposed_snapshot,currency,delta_minor,terms_digest,policy_version,deadline_at,
      state,actor_id,created_at,resolved_at)
      VALUES($1,$2,$3,$4,2,1,'{}','{}','USD',0,repeat('d',64),'fixture',$5,'activated',$6,$7,$8) RETURNING id`,
    [id, makerId, pilot, p.buyer1, at(-5), p.makerA, at(-20), at(-10)]);
    await db.query(`INSERT INTO revision_settlements(revision_id,seller_order_id,market_id,currency,amount_minor,
      operation_key,state,created_at,updated_at,settled_at)
      VALUES($1,$2,$3,'USD',0,gen_random_uuid(),'succeeded',$4,$4,$4)`, [revision.id, id, pilot, at(-10)]);
    const [second] = await rows(`INSERT INTO order_invoices(seller_order_id,maker_id,market_id,customer_id,version,lines,
      currency,net_product_minor,service_fee_minor,delivery_minor,tax_minor,total_minor,delta_minor,issued_at,created_at,
      revision_id,previous_invoice_id,original_invoice_id,old_total_minor,customer_approved_by,maker_approved_by)
      VALUES($1,$2,$3,$4,2,'[]','USD',1500,90,530,0,2120,0,$5,$5,$6,$7,$7,2120,$4,$8) RETURNING id`,
    [id, makerId, pilot, p.buyer1, at(-10), revision.id, first.id, p.makerA]);
    await db.query(`INSERT INTO order_agreements(seller_order_id,maker_id,market_id,customer_id,active_invoice_version,created_at,updated_at)
      VALUES($1,$2,$3,$4,2,$5,$5)`, [id, makerId, pilot, p.buyer1, at(-10)]);
    sb.clock.advance(301);
    await deliverEvent(sb, 'charge.updated', (await attemptFor(id)).providerObjectId!);
    await drain(sb);
    expect(await snapshots()).toEqual(before);
    expect(before).toMatchObject([{ basis_minor: 2000, commission_minor: 320 }]);
    expect(sb.fake.calls.createCharge).toHaveLength(1);
    expect(await rows("SELECT id FROM journals WHERE kind='capture'")).toHaveLength(1);
    expect(await rows("SELECT amount_minor FROM payables")).toEqual([{ amount_minor: 1680 }]);
  });

  // Hold a real publication lock past the worker's lease while it owns the job row.
  async function expireDuringPublication() {
    const holder = await db.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE entitlement_facts IN ROW EXCLUSIVE MODE');
      const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() AS pid');
      const pending = runDueJobs(sb.deps, jobHandlers);
      try {
        await vi.waitFor(async () => {
          const waiting = await rows(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
            AND $1::int=ANY(pg_blocking_pids(pid))`, [pid]);
          expect(waiting.length).toBeGreaterThan(0);
        }, { interval: 10, timeout: 3500 });
        sb.clock.advance(61_000);
      } finally {
        await holder.query('COMMIT');
        await pending;
      }
    } finally {
      holder.release();
    }
  }

  it('rolls back the dispatch marker if the lease expires behind a publication lock', async () => {
    await policy();
    await plan();
    const id = await accepted();
    await expireDuringPublication();
    const first = await attemptFor(id);
    expect(sb.fake.calls.createCharge).toHaveLength(0);
    await drain(sb);
    expect(first.dispatchedAt).toBeNull();
    expect(await attemptFor(id)).toMatchObject({ id: first.id, status: 'succeeded' });
    expect(sb.fake.calls.createCharge).toHaveLength(1);
    expect(await snapshots()).toHaveLength(1);
  });

  it.each(['reconciliation', 'provider event'])('rolls back an expired %s worker before posting a verified success', async worker => {
    await policy();
    await plan();
    const id = await accepted();
    sb.fake.scriptCharges('processing');
    await drain(sb);
    const original = await attemptFor(id);
    sb.fake.settleCharge(original.providerObjectId!, 'succeeded');
    if (worker === 'reconciliation') sb.clock.advance(PAYMENT_POLICY.reconcileFirstDelayMs);
    else expect((await deliverEvent(sb, 'charge.updated', original.providerObjectId!)).status).toBe(200);
    await expireDuringPublication();
    expect((await attemptFor(id)).status).toBe(original.status);
    expect(await snapshots()).toHaveLength(0);
    expect(await rows("SELECT id FROM journals WHERE kind='capture'")).toHaveLength(0);
    expect(await rows("SELECT id FROM payables")).toHaveLength(0);
    expect((await getOrder(db, id)).status).toBe('accepted');
    await drain(sb);
    expect(await attemptFor(id)).toMatchObject({ id: original.id, status: 'succeeded' });
    expect(await snapshots()).toHaveLength(1);
    expect(sb.fake.calls.createCharge).toHaveLength(1);
  });

  it('rereads a conflict discovered during ordinary reconciliation after restart and keeps the hold', async () => {
    await policy();
    await plan();
    const id = await accepted();
    sb.fake.scriptCharges('processing');
    await drain(sb);
    const original = await attemptFor(id);
    await plan(makerId, 'premium');
    sb.fake.settleCharge(original.providerObjectId!, 'succeeded');
    sb.clock.advance(PAYMENT_POLICY.reconcileFirstDelayMs);
    await drain(sb);
    expect((await attemptFor(id)).status).toBe('unknown');
    expect(await rows("SELECT id FROM audit_events WHERE action='commission.capture_review'")).toHaveLength(1);
    await restart();
    const read = vi.spyOn(sb.fake, 'retrievePayment');
    sb.clock.advance(PAYMENT_POLICY.reconcileFirstDelayMs * 3);
    await drain(sb);
    expect(read).toHaveBeenCalledExactlyOnceWith(original.providerObjectId);
    expect(await rows("SELECT id FROM audit_events WHERE action='commission.capture_reconciled'")).toHaveLength(1);
    expect(await rows("SELECT status FROM payment_reconciliation_exceptions")).toEqual([{ status: 'open' }]);
    expect(await attemptFor(id)).toMatchObject({ id: original.id, status: 'unknown', providerObjectId: original.providerObjectId });
    expect(await snapshots()).toHaveLength(0);
    expect(sb.fake.calls.createCharge).toHaveLength(1);
  });

  it('refuses a mismatched review key before it can dispatch another order', async () => {
    await policy();
    await plan();
    const id = await accepted();
    const attempt = await prepare(id);
    const now = sb.clock.now();
    await rows("UPDATE jobs SET due_at=$2 WHERE operation_key=$1", [attempt.operationKey, new Date(+now + 60_000)]);
    await run(tx => enqueueJob(tx, { kind: 'payment.reconcile', operationKey: 'payment.commission_review:' + randomUUID(),
      payload: { attemptId: attempt.id }, dueAt: now, now }));
    await drain(sb);
    expect(sb.fake.calls.createCharge).toHaveLength(0);
    expect((await attemptFor(id)).dispatchedAt).toBeNull();
    expect(await snapshots()).toHaveLength(0);
  });

  it('does not complete a review reread on a stale provider result', async () => {
    await policy();
    await plan();
    const id = await accepted();
    sb.fake.scriptCharges('processing');
    await drain(sb);
    const attempt = await attemptFor(id);
    const stale = await sb.fake.retrievePayment(attempt.providerObjectId!);
    await plan(makerId, 'premium');
    sb.fake.settleCharge(attempt.providerObjectId!, 'succeeded');
    sb.clock.advance(PAYMENT_POLICY.reconcileFirstDelayMs);
    await drain(sb);
    const reads = vi.spyOn(sb.fake, 'retrievePayment').mockResolvedValueOnce(stale);
    sb.clock.advance(PAYMENT_POLICY.reconcileFirstDelayMs);
    await drain(sb);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(await rows("SELECT id FROM audit_events WHERE action='commission.capture_reconciled'")).toHaveLength(0);
    sb.clock.advance(PAYMENT_POLICY.reconcileFirstDelayMs);
    await drain(sb);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(await rows("SELECT id FROM audit_events WHERE action='commission.capture_reconciled'")).toHaveLength(1);
    expect(await rows('SELECT status FROM payment_reconciliation_exceptions')).toEqual([{ status: 'open' }]);
    expect(sb.fake.calls.createCharge).toHaveLength(1);
  });

  it('preserves original enrollment on retry after a confirmed decline', async () => {
    await policy();
    await plan();
    await acquisition();
    const id = await accepted();
    sb.fake.scriptCharges('fail');
    await drain(sb);
    expect((await attemptFor(id)).status).toBe('definite_failure');
    expect((await api(sb, p.buyer1, 'POST', '/v1/orders/' + id + '/payment-retry', {})).status).toBe(202);
    await restart();
    await drain(sb);
    expect((await getOrder(db, id)).commissionBps).toBe(800);
    expect(await snapshots()).toHaveLength(1);
    expect(await rows("SELECT id FROM journals WHERE kind='capture'")).toHaveLength(1);
    expect(sb.fake.calls.createCharge).toHaveLength(2);
  });
});
