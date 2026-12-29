import { basketDigest } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Tx } from '../../src/db/pool';
import { beneficiaries } from '../../src/modules/ledger/tiers/beneficiaries';
import { allocate, previewBenefits } from '../../src/modules/ledger/tiers/benefits';
import { calculateWeek } from '../../src/modules/ledger/tiers/close';
import { projectQualification } from '../../src/modules/ledger/tiers/events';
import { classify, lockOrder } from '../../src/modules/ledger/tiers/qualification';
import { moveCredit } from '../../src/modules/operations/credit';
import { enableSandboxCommission } from '../../src/modules/payments/commission-snapshot';
import { queueSettlement } from '../../src/modules/payments/revision-settlement';
import { accept, api, checkoutOne, deliverEvent, drain, getOrderAs, placeConfirmedOrder,
  releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as catalog, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const { people: p, markets: { pilot: marketId } } = SANDBOX_IDS;
const makerId = catalog.makers.a;
const listingVersionId = catalog.versions.maamoul;
const week = { makerId, localStart: '2026-12-07' };

describe('P05-07D settled reductions without activation', () => {
  let sb: Sandbox;
  const tx = <T>(fn: (c: Tx) => Promise<T>) => withTx(sb.deps.pool, fn);
  const rows = async (sql: string, args: unknown[] = []) => (await sb.deps.pool.query(sql, args)).rows;
  /** STAND-IN for a stop just before P03-08 makes the paid change the agreement: that step's own job is lost. */
  const notYetActive = async () => {
    const [{ id, order_id: orderId }] = await rows('SELECT id, seller_order_id AS order_id FROM revision_settlements');
    await tx(c => queueSettlement(c, { id, orderId }, 'activate', sb.clock.now(), sb.clock.now()));
    await rows("UPDATE jobs SET status='done' WHERE operation_key LIKE 'revision.settle:%:activate'");
  };
  const classifySale = (id: string) => tx(async c => classify(c, await lockOrder(c, id), sb.clock.now()));
  const preview = () => tx(c => previewBenefits(c, week, sb.clock));
  const project = (event: string) => tx(c => projectQualification(c, sb.clock, event));
  const current = async () => (await rows(`SELECT q.counts,q.retained_product_minor AS basis,q.reason
    FROM qualification_current c JOIN qualification_events q ON q.id=c.event_id`));
  const start = new Date('2026-12-01T05:00Z');

  beforeEach(async () => {
    ({ sb } = await freshWorld({ clockIso: '2026-12-08T15:00Z' }));
    await setupPayment(sb, p.buyer1);
    await rows(`INSERT INTO tier_policies(scope_type,scope_id,version,first_threshold,second_threshold,
      effective_at,timezone,immediate_exception,author_id,reason,created_at)
      VALUES('global','global',1,1,2,$1,'America/New_York',false,$2,'fixture',$1)`,
    [new Date('2026-11-02T05:00Z'), p.founderA]);
    await rows(`INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,
      maker_id,plan,effective_from,recorded_at) VALUES('fixture',gen_random_uuid(),'plan',1,$1,'premium',$2,$2)`,
    [makerId, start]);
  });
  afterEach(async () => { await sb?.app.close(); });

  async function acquisition(c: Tx) {
    const { rows: [pair] } = await c.query(`WITH link AS (
        INSERT INTO maker_links(maker_id,purpose,token_digest,key_version,status,issued_by,issued_at)
        VALUES($1,'storefront',repeat('1',64),1,'active',$2,$3) RETURNING id
      ), context AS (
        INSERT INTO referral_contexts(link_id,maker_id,token_digest,session_digest,state,created_at,expires_at,closed_at)
        SELECT id,$1,repeat('2',64),repeat('3',64),'consumed',$3,$3::timestamptz+interval '720 hours',$3 FROM link
        RETURNING id,link_id
      ) INSERT INTO customer_acquisitions(customer_id,maker_id,link_id,context_id,identity_digest,signup_ref,created_at)
        SELECT $4,$1,link_id,id,repeat('4',64),'fixture',$3 FROM context RETURNING id`, [makerId, p.makerA, start, p.buyer1]);
    await c.query(`INSERT INTO acquisition_events(acquisition_id,version,kind,maker_id,customer_id,at)
      VALUES ($1,1,'acquired',$2,$3,$4)`, [pair.id, makerId, p.buyer1, start]);
    await c.query('INSERT INTO acquisition_accounts VALUES ($1,$2,1)', [pair.id, p.buyer1]);
  }

  async function delivery(quantity: number) {
    expect((await api(sb, p.makerA, 'PUT', '/v1/maker/fulfillment', { enabled: true,
      listingIds: [catalog.listings.maamoul], postalCodes: ['21236'], feeMinor: 450, etaMinutes: 45 })).status).toBe(200);
    const address = { line1: '10 Test Avenue', city: 'Nottingham', region: 'MD', postalCode: '21236' };
    const { body: { offers } } = await api(sb, p.buyer1, 'POST', '/v1/checkout/preview', { marketId, sellers: [
      { makerId, lines: [{ listingVersionId, quantity }], fulfillment: { method: 'delivery', address } }] });
    expect(offers).toMatchObject([{ totalMinor: 1908 * quantity + 450 }]);
    return api(sb, p.buyer1, 'POST', '/v1/checkouts', { marketId, clientIntentId: randomUUID(),
      basketDigest: basketDigest(offers), offers: [{ offerId: offers[0].offerId, digest: offers[0].digest }] });
  }

  async function agreed(kind: 'food' | 'discount' | 'cheaper delivery' | 'topup' | 'mixed', boxes = 1) {
    const quantity = kind === 'food' || kind === 'mixed' ? 2 : boxes;
    const checkout = kind === 'cheaper delivery' ? await delivery(quantity) : await checkoutOne(sb, p.buyer1,
      { makerId, listingVersionId, quantity, expectedTotalMinor: 1908 * quantity });
    expect(checkout.status).toBe(201);
    const id: string = checkout.body.orders[0].sellerOrderId;
    await tx(c => enableSandboxCommission(c, sb.deps, id));
    const credit = { marketId, currency: 'USD' as const, orderId: id };
    const reservationId = randomUUID();
    if (kind === 'mixed') await tx(c => moveCredit(c, sb.deps, p.buyer1,
      { ...credit, kind: 'reserve', id: reservationId, amountMinor: 500, tender: 'mixed' }));
    await releaseToMaker(sb);
    expect((await accept(sb, p.makerA, id)).status).toBe(202);
    if (kind === 'mixed') await tx(c => moveCredit(c, sb.deps, p.founderA,
      { ...credit, kind: 'apply', id: randomUUID(), reservationId }));
    await drain(sb);
    const path = '/v1/orders/' + id;
    const request = await api(sb, p.buyer1, 'POST', path + '/changes', { expectedVersion: 1, note: 'Synthetic adjustment' });
    expect(request.status).toBe(201);
    const terms = kind === 'food' ? { lines: [{ listingVersionId, quantity: 1 }], deltaMinor: -1908 }
      : kind === 'cheaper delivery' ? { deliveryMinor: 0, deltaMinor: 106 * quantity - 450 }
      : kind === 'mixed' ? { deltaMinor: -3604 }
      : { deltaMinor: kind === 'discount' ? (quantity === 2 ? -299 : -300) : 300 };
    const revision = await api(sb, p.makerA, 'POST', path + '/revisions',
      { expectedVersion: 1, changeId: request.body.changeId, ...terms });
    expect(revision.status).toBe(201);
    for (const actor of [p.buyer1, p.makerA]) {
      const vote = await api(sb, actor, 'POST', path + '/revisions/' + revision.body.revisionId + '/votes',
        { expectedVersion: revision.body.version, decision: 'approve' });
      expect(vote.status).toBe(200);
    }
    return id;
  }

  async function complete(id: string, dispatch = false) {
    const path = '/v1/orders/' + id;
    if (dispatch) {
      const { version } = (await getOrderAs(sb, p.makerA, id)).body;
      expect((await api(sb, p.makerA, 'POST', path + '/start-delivery', { expectedVersion: version })).status).toBe(200);
    }
    const { code } = (await api(sb, p.buyer1, 'GET', path + '/handoff-code')).body;
    expect((await api(sb, p.makerA, 'POST', path + '/handoffs/code', { code })).status).toBe(200);
    return (await rows("SELECT id FROM outbox WHERE event_type='order.completed' AND aggregate_id=$1", [id]))[0].id as string;
  }

  async function settled() {
    const [e] = await rows(`SELECT e.id FROM outbox e JOIN refunds r ON r.id=e.aggregate_id
      JOIN revision_settlement_links l ON l.refund_reservation_id=r.reservation_id WHERE e.event_type='refund.settled'`);
    return e.id as string;
  }

  it.each(['ordered', 'reversed'])('uses the DL-52 product once before handover with %s event delivery', async mode => {
    const id = await agreed('food');
    const active = mode === 'ordered'; // once with the change in force (P03-08), once handed over before that
    if (!active) await notYetActive();
    await drain(sb);
    const refund = await settled();
    sb.clock.advance(1000);
    const completion = await complete(id);
    await drain(sb);
    for (const event of mode === 'ordered' ? [refund, completion] : [completion, refund]) await project(event);
    await project(refund);
    expect(await current()).toMatchObject([{ counts: true, basis: 1800 }]);
    expect((await preview()).applications).toMatchObject([{ orderId: id, retainedBasisMinor: 1800 }]);
    expect(await rows("SELECT payload->>'delta' AS delta FROM outbox WHERE event_type='qualification.changed'"))
      .toEqual([{ delta: '1' }]);
    expect(await rows('SELECT state FROM order_revisions')).toEqual([{ state: active ? 'activated' : 'settling' }]);
    expect(await rows('SELECT net_product_minor FROM seller_orders')).toEqual([{ net_product_minor: 3600 }]);
    if (active) return;
    await rows(`INSERT INTO audit_events(actor_kind,action,subject_type,subject_id,market_id,after,reason,at)
      SELECT actor_kind,action,subject_type,subject_id,market_id,after,reason,at FROM audit_events
      WHERE action='order.change_settlement_review' AND reason='refunded_before_handover'`);
    await expect(classifySale(id)).rejects.toThrow(/reduction/);
  });

  it.each([['discount', 1], ['cheaper delivery', 1], ['cheaper delivery', 2]] as const)(
    'blocks stale benefit evidence then uses the exact product for %s with quantity %i', async (kind, boxes) => {
    const id = await agreed(kind, boxes);
    await project(await complete(id, kind === 'cheaper delivery'));
    expect((await preview()).applications).toMatchObject([{ retainedBasisMinor: 1800 * boxes }]);
    sb.clock.advance(1000);
    await drain(sb);
    await expect(preview()).rejects.toThrow(/stale|beneficiary/);
    await project(await settled());
    // The $3.00 discount includes $0.17 of fees. Removing $4.50 delivery can raise product by $1 per box.
    const basis = kind === 'discount' ? 1517 : 1900 * boxes;
    expect(await current()).toMatchObject([{ counts: true, basis }]);
    expect((await preview()).applications).toMatchObject([{ orderId: id, retainedBasisMinor: basis }]);
    expect(await rows(`SELECT payload->>'delta' AS delta FROM outbox WHERE event_type='qualification.changed'
      ORDER BY aggregate_version`)).toEqual([{ delta: '1' }, { delta: '0' }]);
  });

  it('sees Finance retry settlement while an allocation waits and never persists the old product', async () => {
    const id = await agreed('discount', 2);
    sb.fake.scriptRefunds('fail');
    await drain(sb);
    const [failed] = await rows("SELECT id FROM refunds WHERE status='failed'");
    await project(await complete(id));
    await drain(sb);
    expect(await current()).toMatchObject([{ counts: true, basis: 3600 }]);
    sb.clock.advance(6 * 86_400_000);
    await tx(c => calculateWeek(c, week, sb.clock));
    const run = () => tx(c => allocate(c, week, sb.clock));
    const holder = await sb.deps.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE qualification_current IN ROW EXCLUSIVE MODE');
      const waiting = run().catch((error: unknown) => error);
      await expect.poll(async () => (await holder.query(`SELECT 1 FROM pg_locks WHERE NOT granted
        AND relation='qualification_current'::regclass AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rowCount).toBe(1);
      sb.clock.advance(1000);
      expect((await api(sb, p.founderA, 'POST', '/v1/ops/refunds/' + failed.id + '/retry',
        { reason: 'Verified failed discount refund' })).status).toBe(201);
      sb.clock.advance(1000);
      await drain(sb);
      expect(await rows('SELECT status FROM refunds ORDER BY attempt_no')).toEqual([{ status: 'superseded' }, { status: 'settled' }]);
      await holder.query('COMMIT');
      expect(await waiting).toMatchObject({ message: expect.stringMatching(/stale|beneficiary/) });
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect(await rows('SELECT * FROM benefit_applications')).toHaveLength(0);
    const event = await settled();
    await project(event);
    await project(event);
    expect(await current()).toMatchObject([{ counts: true, basis: 3318 }]);
    expect((await run()).applications).toMatchObject([{ orderId: id, retainedBasisMinor: 3318, created: true }]);
    expect((await run()).applications).toMatchObject([{ orderId: id, retainedBasisMinor: 3318, created: false }]);
  });

  it('credits the card and wallet portions once and keeps only the remaining mixed product', async () => {
    const source = await placeConfirmedOrder(sb, p.buyer1, { makerId, makerPersonId: p.makerA,
      listingVersionId: catalog.versions.brownies, expectedTotalMinor: 2120 });
    await complete(source);
    const credit = await api(sb, p.support, 'POST', '/v1/ops/approvals/goodwill-credits',
      { orderId: source, amountMinor: 2000, reason: 'Synthetic allowance' });
    expect(credit.status).toBe(201);
    const { requestId, termsHash } = credit.body;
    const response = await api(sb, p.founderB, 'POST', '/v1/ops/approvals/' + requestId + '/decisions',
      { termsHash, decision: 'approve' });
    expect(response.body.status).toBe('approved');
    await drain(sb);
    const id = await agreed('mixed');
    await project(await complete(id));
    sb.clock.advance(1000);
    await drain(sb);
    expect(await rows(`SELECT amount_minor-credit_minor AS cash,credit_minor AS credit FROM refund_reservations
      WHERE seller_order_id=$1 AND settled_at IS NOT NULL`, [id])).toEqual([{ cash: 3316, credit: 288 }]);
    await project(await settled());
    expect(await current()).toMatchObject([{ counts: true, basis: 200 }]);
    expect((await preview()).applications).toMatchObject([{ orderId: id, retainedBasisMinor: 200 }]);
  });

  async function returnBalance(id: string, amountMinor: number) {
    sb.clock.advance(1000);
    const approval = await api(sb, p.support, 'POST', '/v1/ops/approvals/manual-refunds',
      { orderId: id, amountMinor, reason: 'Synthetic return of balance' });
    expect(approval.status).toBe(201);
    const { requestId, termsHash } = approval.body;
    const decision = await api(sb, p.founderB, 'POST', '/v1/ops/approvals/' + requestId + '/decisions',
      { termsHash, decision: 'approve' });
    expect(decision.body.status).toBe('approved');
    await drain(sb);
    const [remedy] = await rows(`SELECT e.id FROM outbox e JOIN refunds r ON r.id=e.aggregate_id
      JOIN refund_reservations b ON b.id=r.reservation_id WHERE e.event_type='refund.settled' AND b.remedy_key=$1`,
    ['manual-refund:' + requestId]);
    await project(remedy.id);
  }

  it('keeps one acquired anniversary across a late discount and a full return of the rest', async () => {
    await tx(acquisition);
    const id = await agreed('discount');
    const completion = await complete(id);
    await project(completion);
    const milestones = () => rows('SELECT * FROM acquisition_milestones');
    const first = await milestones();
    expect(first).toMatchObject([{ state: 'effective', seller_order_id: id }]);
    sb.clock.advance(1000);
    await drain(sb);
    await project(await settled());
    expect(await current()).toMatchObject([{ counts: true, basis: 1517 }]);
    const result = await tx(c => beneficiaries(c, week, sb.clock, true));
    expect(result.current.acquired).toBe(1);
    expect(result.orders).toEqual([]);
    await returnBalance(id, 1608);
    await project(completion);
    expect(await current()).toEqual([{ counts: false, basis: 0, reason: 'full_product_refund' }]);
    expect(await milestones()).toEqual(first);
    expect(await rows("SELECT retained_product_minor FROM qualification_events WHERE producer='verified_completion'"))
      .toEqual([{ retained_product_minor: 1800 }]);
  });

  it('keeps pending money out and requires complete evidence for a late provider success', async () => {
    const id = await agreed('food');
    sb.fake.scriptRefunds('pending');
    await drain(sb);
    await project(await complete(id));
    await drain(sb);
    expect(await current()).toMatchObject([{ counts: true, basis: 3600 }]);
    const [pending] = await rows('SELECT provider_object_id AS ref FROM refunds');
    sb.clock.advance(1000);
    sb.fake.settleRefund(pending.ref, 'succeeded');
    await deliverEvent(sb, 'refund.updated', pending.ref);
    await drain(sb);
    await project(await settled());
    expect(await current()).toMatchObject([{ counts: true, basis: 1800 }]);
    expect((await preview()).applications).toMatchObject([{ retainedBasisMinor: 1800 }]);
    await rows("UPDATE revision_settlements SET evidence='{}'");
    await expect(classifySale(id)).rejects.toThrow(/reduction/);
    await expect(preview()).rejects.toThrow(/reduction|beneficiary/);
  });

  it.each(['food', 'topup'] as const)('leaves the original basis intact for dropped or compensated %s', async kind => {
    const id = await agreed(kind);
    if (kind === 'food') sb.fake.scriptRefunds('fail'); else await notYetActive();
    await drain(sb);
    const completion = await complete(id);
    await drain(sb);
    await project(completion);
    const basis = kind === 'food' ? 3600 : 1800;
    expect(await current()).toMatchObject([{ counts: true, basis }]);
    expect((await preview()).applications).toMatchObject([{ retainedBasisMinor: basis }]);
    if (kind === 'food') expect(await rows('SELECT refund_dropped(id) AS dropped FROM refund_reservations'))
      .toEqual([{ dropped: true }]);
    else {
      expect(await rows('SELECT * FROM revision_settlement_compensations')).toHaveLength(1);
      await returnBalance(id, 1908);
      expect(await current()).toEqual([{ counts: false, basis: 0, reason: 'full_product_refund' }]);
    }
  });
});
