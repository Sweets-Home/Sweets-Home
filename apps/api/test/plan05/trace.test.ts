import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Pool, type Tx } from '../../src/db/pool';
import { FakePayoutProvider } from '../../src/modules/ledger/execution';
import { recordPayoutDestination, sandboxBatchPayouts } from '../../src/modules/ledger/execution/bridge';
import { ACCOUNTS, postJournal } from '../../src/modules/ledger/journals';
import { recordPayoutCycle, recordPayoutSignal, type PayoutSignal } from '../../src/modules/ledger/payouts';
import { calculateWeek } from '../../src/modules/ledger/tiers/close';
import { projectQualification } from '../../src/modules/ledger/tiers/events';
import { apply } from '../../src/modules/ledger/tiers/post';
import { reprice } from '../../src/modules/ledger/tiers/recompute';
import { enableSandboxCommission } from '../../src/modules/payments/commission-snapshot';
import { runDueJobs } from '../../src/platform/jobs';
import { recordAudit } from '../../src/platform/audit';
import { handoffCodeFor } from '../../src/modules/handoff/code';
import { accept, api, checkoutOne, createSandbox, drain, releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';
import { prepare } from '../payments/partial-refunds/fixture';

const { people: p, markets: { pilot } } = SANDBOX_IDS;
const makerId = CATALOG_IDS.makers.a;
const scope = { makerId, marketId: pilot, currency: 'USD' };
const key = { makerId, localStart: '2026-12-07' };
const fin = p.founderA;
const first = '2026-12-16';
const origin = new Date('2026-11-02T05:00:00Z');

describe('P05-12 scoped economics evidence and authoritative replay', () => {
  let sb: Sandbox;
  let db: Pool;
  let fake: FakePayoutProvider;
  let grantId: string;
  const tx = <T>(fn: (c: Tx) => Promise<T>) => withTx(db, fn);
  const rows = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows;
  const now = () => sb.clock.now();

  const service = () => sandboxBatchPayouts(sb.deps, fake);
  const send = (allocationId: string, replaces: string | null = null) => ({ allocationId, attemptId: randomUUID(), replaces });
  const tick = async () => {
    sb.clock.advance(300001);
    await runDueJobs(sb.deps, service().handlers);
  };
  const signal = (s: PayoutSignal) => tx(c => recordPayoutSignal(c, scope, s));
  const destination = (name: string) => tx(c => recordPayoutDestination(c, scope, {
    provider: 'fake', environment: 'test', account: sb.fake.account, destination: name,
    reference: randomUUID(), observedAt: now(), verified: true,
  }));
  beforeEach(async () => {
    ({ sb } = await freshWorld({ clockIso: '2026-12-08T15:00Z' }));
    db = sb.deps.pool;
    fake = new FakePayoutProvider(sb.fake.account);
    grantId = (await rows("SELECT id FROM role_grants WHERE role='FIN' AND person_id=$1", [fin]))[0].id;
    await destination('fake_a');
    await tx(c => recordPayoutCycle(c, scope, { version: 'v1', plan: 'premium', cadence: 'weekly',
      effectiveAt: new Date('2026-12-01T05:00Z'), anchor: first, cutoffDaysBefore: 0,
      cutoffTime: '00:00', runTime: '09:00', minimumMinor: 1 }));
    await db.query(`INSERT INTO tier_policies(scope_type,scope_id,version,first_threshold,second_threshold,
      effective_at,timezone,immediate_exception,author_id,reason,created_at)
      VALUES('global','global',1,1,2,$1,'America/New_York',false,$2,'fixture',$1)`, [origin, fin]);
    await db.query(`INSERT INTO policy_notices(policy_id,maker_id,channel,created_at)
      SELECT id,$1,'in_app',$2 FROM tier_policies`, [makerId, origin]);
    await db.query(`INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,
      maker_id,plan,effective_from,recorded_at) VALUES('fixture',gen_random_uuid(),'plan',1,$1,'premium',$2,$2)`,
    [makerId, origin]);
  });
  afterEach(async () => { await sb?.app.close(); });

  async function sale(price: number, tier = true) {
    const f = await prepare(sb, [{ unitPriceMinor: price, quantity: 1 }], 0, 0, 0);
    if (tier) await tx(c => enableSandboxCommission(c, sb.deps, f.orderId));
    await f.complete();
    if (tier) {
      const [event] = await rows("SELECT id FROM outbox WHERE event_type='order.completed' AND aggregate_id=$1", [f.orderId]);
      await tx(c => projectQualification(c, sb.clock, event.id));
    }
    const [payable] = await rows('SELECT * FROM payables WHERE seller_order_id=$1', [f.orderId]);
    return { orderId: f.orderId, payableId: payable.id as string, amount: payable.amount_minor as number };
  }
  const fund = (payableId: string, amountMinor: number) => signal({
    kind: 'available', reference: randomUUID(), observedAt: now(), payableId, amountMinor,
  });

  async function plan(price = 10000) {
    const original = await sale(price);
    const other = await sale(5000);
    sb.clock.set('2026-12-14T15:00Z');
    const week = await tx(c => calculateWeek(c, key, sb.clock));
    const [e] = await rows("SELECT id FROM outbox WHERE event_type='tier.week_closed' AND aggregate_id=$1", [week.id]);
    const result = await tx(c => reprice(c, key, e.id, sb.clock));
    const credit = await command(original.orderId, result.recalculationId);
    return { ...original, other, credit };
  }

  // Test-only authority. No user, route or worker can create this fixture.
  async function command(orderId: string, batchId: string, cap = 200, recourse: string = randomUUID(),
    expiresAt = '2027-01-01T00:00:00.000Z') {
    const [l] = await rows(`SELECT l.*,r.input_version FROM correction_lines l JOIN tier_recalculations r
      ON r.id=l.recalculation_id WHERE seller_order_id=$1 AND r.id=$2`, [orderId, batchId]);
    const lineId = l.id as string;
    const inputVersion = l.input_version as number;
    const authorizationId = randomUUID();
    const proof = { ...scope, orderId, inputVersion, grantId, applicationId: l.replacement_application_id,
      makerDeltaMinor: l.maker_delta_minor, expiresAt,
      recourseRef: l.maker_delta_minor < 0 ? recourse : null, offsetLimitMinor: l.maker_delta_minor < 0 ? cap : 0 };
    await db.query(`INSERT INTO audit_events(id,actor_id,actor_kind,action,subject_type,subject_id,market_id,after,at)
      VALUES($1,$2,'person','fixture.tier_authorized','correction_line',$3,$4,$5,$6)`,
    [authorizationId, fin, lineId, pilot, proof, now()]);
    return { ...scope, lineId, inputVersion, authorizationId, actorId: String(fin) };
  }
  type Request = Awaited<ReturnType<typeof command>>;
  const post = (input: Request) => tx(c => apply(c, sb.deps, input));
  async function schedule(date = first) {
    sb.clock.set(date + 'T06:00Z');
    const batch = await service().schedule(fin, scope, date);
    sb.clock.set(date + 'T14:00Z');
    return batch!;
  }
  async function pay(id: string) {
    const order = send(id);
    await service().queue(fin, order);
    await tick();
    fake.report('payout.send:' + order.attemptId, { kind: 'paid', id: randomUUID() });
    await tick();
    await service().reconcile(fin, order.attemptId);
  }


  const maker = (suffix = '', person: string | null = p.makerA) =>
    api(sb, person, 'GET', '/v1/maker/economics?week=2026-12-07' + suffix);
  const trace = (id: string, person: string | null = fin) => api(sb, person, 'GET', '/v1/ops/economics/orders/' + id);
  const recheck = (id: string, idempotencyKey: string = randomUUID(), person: string = fin, extra: object = {}) =>
    api(sb, person, 'POST', '/v1/ops/economics/reviews/' + id + '/recheck',
      { reason: 'source corrected', expectedVersion: 1, ...extra }, { idempotencyKey });

  it('compares maker, Finance, journal and the actual paid allocation without exposing identities', async () => {
    const f = await plan();
    await fund(f.payableId, 8800);
    const result = await post(f.credit);
    const before = await maker();
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({ qualified: 2, thresholds: [1, 2], plan: 'premium', earnedBps: 1200,
      marketplace: 2, acquired: 0, benefitWeek: key.localStart, state: 'closed', version: 1,
      startsAt: '2026-12-07T05:00:00.000Z', endsAt: '2026-12-14T05:00:00.000Z', adjustments: [400] });
    const line = before.body.orders.find((o: any) => o.orderId === f.orderId);
    expect(line).toMatchObject({ source: 'marketplace', originalCommissionMinor: 1600, correctedCommissionMinor: 1200,
      retainedBasisMinor: 10000, postedAdjustmentMinor: 400, plannedCommissionMinor: 1200 });
    expect(line.corrections[0]).toMatchObject({ lineId: f.credit.lineId, state: 'awaiting_next_payout' });
    expect(before.body.orders.find((o: any) => o.orderId === f.other.orderId))
      .toMatchObject({ originalCommissionMinor: 800, correctedCommissionMinor: 800,
        postedAdjustmentMinor: 0, plannedCommissionMinor: 600 });
    expect(before.body).toMatchObject({ highestTierReached: true, unitsToNextTier: 0,
      benefitStartsAt: '2026-12-07T05:00:00.000Z', benefitEndsAt: '2026-12-14T05:00:00.000Z' });
    expect(before.body.policies[0]).toMatchObject({ noticeAt: origin.toISOString() });
    const batch = await schedule();
    await pay(batch.batchId);
    const view = await trace(f.orderId);
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ orderId: f.orderId, originalCommissionMinor: 1600, correctedCommissionMinor: 1200,
      corrections: [{ journalId: result.journalId, adjustmentId: result.adjustmentId, state: 'paid',
        batchId: batch.batchId, actualBankArrivalAt: null }], reviews: [] });
    expect(view.body.weeks[0].policies[0]).toMatchObject({ authorId: fin, noticeAt: origin.toISOString() });
    expect(view.body.weeks[0].members.map((m: any) => m.orderId).sort()).toEqual([f.orderId, f.other.orderId].sort());
    expect(view.body.confirmationPolicy).toMatchObject({ authorId: fin, noticeAt: origin.toISOString() });
    expect(view.body.snapshotLines).toMatchObject([{ basisMinor: 10000, commissionMinor: 1600 }]);
    expect(view.body.providerReferences[0]).toBeTruthy();
    const [sum] = await rows(`SELECT (-sum(p.amount_minor))::bigint AS amount FROM postings p JOIN journals j ON j.id=p.journal_id
      WHERE j.seller_order_id=$1 AND p.account=$2`, [f.orderId, ACCOUNTS.commissionRevenue]);
    expect(sum.amount).toBe(view.body.correctedCommissionMinor);
    const old = await api(sb, p.makerA, 'GET', '/v1/maker/statement');
    expect(old.body.adjustments).toMatchObject([{ amountMinor: 400, sellerOrderId: f.orderId }]);
    expect(old.body.lines.find((o: any) => o.sellerOrderId === f.orderId).commissionMinor).toBe(1600);
    const published = JSON.stringify((await maker()).body);
    for (const hidden of [p.buyer1, fin, grantId, f.credit.authorizationId, view.body.providerReferences[0],
      'customerId', 'actorId', 'providerRef', 'authorId', 'recourseRef', 'identityDigest']) expect(published).not.toContain(hidden);
    expect(await rows("SELECT * FROM audit_events WHERE action='economics.trace_read' AND subject_id=$1", [f.orderId]))
      .toMatchObject([{ actor_id: fin, market_id: pilot }]);
  });

  it('pins the page and historical calculation through same-clock posting, policy revision and restart', async () => {
    const f = await plan();
    const firstPage = await maker('&limit=1');
    expect(firstPage.status).toBe(200);
    const cursor = firstPage.body.nextCursor;
    expect(cursor).toBeTruthy();
    const suffix = '&limit=1&cursor=' + encodeURIComponent(cursor);
    const before = await maker(suffix);
    expect(before.status).toBe(200);
    const [r] = await rows('SELECT recalculation_id FROM correction_lines WHERE id=$1', [f.credit.lineId]);
    await post(await command(before.body.orders[0].orderId, r.recalculation_id));
    sb.clock.advance(1000);
    await db.query(`INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,
      maker_id,plan,effective_from,recorded_at) VALUES('fixture',gen_random_uuid(),'plan',2,$1,'basic',$2,$3)`,
    [makerId, origin, now()]);
    await db.query(`INSERT INTO tier_policies(scope_type,scope_id,version,first_threshold,second_threshold,
      effective_at,timezone,immediate_exception,author_id,reason,created_at)
      VALUES('global','global',2,3,5,$1,'America/New_York',true,$2,'new terms',$1)`, [now(), fin]);
    const restarted = await createSandbox({ pool: db, clock: sb.clock });
    try {
      const page = await api(restarted, p.makerA, 'GET', '/v1/maker/economics?week=2026-12-07' + suffix);
      expect(page.body).toEqual(before.body);
      expect(page.body.orders[0].orderId).not.toBe(firstPage.body.orders[0].orderId);
      expect(page.body.nextCursor).toBeNull();
    } finally { await restarted.app.close(); }
    expect((await maker()).body).toMatchObject({ plan: 'premium', earnedBps: 1200, thresholds: [1, 2] });
    expect((await maker(suffix, p.makerB)).status).toBe(404);
    expect((await maker('&limit=51')).status).toBe(422);
    expect((await maker('&makerId=' + makerId, p.makerB)).status).toBe(422);
    expect((await maker('&limit=1&cursor=' + randomUUID())).status).toBe(404);
  });

  it('shows provisional progress and a closed Basic award for next Monday without generating projections on reads', async () => {
    await db.query(`INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,
      maker_id,plan,effective_from,recorded_at) VALUES('fixture',gen_random_uuid(),'plan',2,$1,'basic',$2,$2)`,
    [makerId, origin]);
    const f = await sale(10000);
    expect((await maker()).body).toMatchObject({ state: 'provisional', qualified: 1, plan: 'basic',
      benefitWeek: '2026-12-14', earnedBps: 1500 });
    expect(await rows('SELECT * FROM maker_weeks')).toHaveLength(0);
    sb.clock.set('2026-12-14T15:00Z');
    const week = await tx(c => calculateWeek(c, key, sb.clock));
    const [e] = await rows("SELECT id FROM outbox WHERE event_type='tier.week_closed' AND aggregate_id=$1", [week.id]);
    await tx(c => reprice(c, key, e.id, sb.clock));
    expect((await maker()).body).toMatchObject({ state: 'closed', plan: 'basic', benefitWeek: '2026-12-14', earnedBps: 1500 });
    const next = await sale(5000);
    sb.clock.set('2026-12-21T16:00Z');
    const nextKey = { makerId, localStart: '2026-12-14' };
    const closed = await tx(c => calculateWeek(c, nextKey, sb.clock));
    const [input] = await rows("SELECT id FROM outbox WHERE event_type='tier.week_closed' AND aggregate_id=$1", [closed.id]);
    await tx(c => reprice(c, nextKey, input.id, sb.clock));
    const staff = await trace(next.orderId);
    expect(staff.body.corrections[0]).toMatchObject({ plan: 'basic', qualifyingWeekId: week.id, targetBps: 1500 });
    expect(staff.body.weeks.map((w: any) => w.weekId)).toContain(week.id);
    expect(JSON.stringify(staff.body.weeks)).toContain(f.orderId);
    expect(await rows('SELECT * FROM correction_postings')).toHaveLength(0);
  });

  it('denies unrelated staff, seller and buyer identities before private disclosure', async () => {
    const f = await plan();
    expect((await trace(f.orderId, null)).status).toBe(401);
    expect((await trace(f.orderId, p.support)).status).toBe(403);
    const grant = (id: string, market: string) => db.query(`INSERT INTO role_grants(person_id,role,market_id,granted_by,granted_at)
      VALUES ($1,'FIN',$2,$3,$4)`, [id, market, fin, now()]);
    await grant(p.support, SANDBOX_IDS.markets.london);
    expect((await trace(f.orderId, p.support)).status).toBe(404);
    await grant(p.makerA, pilot);
    await grant(p.buyer1, pilot);
    expect((await trace(f.orderId, p.makerA)).status).toBe(403);
    expect((await trace(f.orderId, p.buyer1)).status).toBe(403);
    expect((await trace(f.orderId, p.makerB)).status).toBe(403);
    expect(await rows("SELECT * FROM audit_events WHERE action='economics.trace_read'")).toHaveLength(0);
  });

  it('opens a scoped discrepancy for missing capture and ambiguous source without manufacturing a price', async () => {
    const f = await prepare(sb, [{ unitPriceMinor: 1000, quantity: 1 }], 0, 0, 0);
    await tx(c => enableSandboxCommission(c, sb.deps, f.orderId));
    await db.query("UPDATE seller_orders SET status='completed',payment_status='succeeded',completed_at=$2 WHERE id=$1",
      [f.orderId, now()]);
    const view = await trace(f.orderId);
    expect(view.status).toBe(200);
    expect(view.body.correctedCommissionMinor).toBeNull();
    expect(view.body.reviews.map((r: any) => r.issue).sort()).toEqual(['ambiguous_source', 'unreconciled_totals']);
    await trace(f.orderId);
    expect(await rows('SELECT * FROM economics_reviews')).toHaveLength(2);
    expect(await rows('SELECT * FROM journals WHERE seller_order_id=$1', [f.orderId])).toHaveLength(0);
  });

  async function mismatch() {
    const f = await plan();
    await tx(c => postJournal(c, { kind: 'unlinked', economicEventKey: randomUUID(), sellerOrderId: f.orderId,
      currency: 'USD', now: now(), postings: [
        { account: ACCOUNTS.makerPayable, ownerId: makerId, amountMinor: 1 },
        { account: ACCOUNTS.commissionRevenue, amountMinor: -1 },
      ] }));
    const staff = await trace(f.orderId);
    expect(staff.status).toBe(200);
    const review = staff.body.reviews.find((r: any) => r.issue === 'unreconciled_totals');
    expect(review).toMatchObject({ version: 1, status: 'open' });
    return review.id as string;
  }

  it('deduplicates concurrent authoritative rechecks and rejects stale, altered or unauthorized retries', async () => {
    const id = await mismatch();
    const originalKey = randomUUID();
    const before = await rows('SELECT id FROM journals');
    const requests = await Promise.all([recheck(id, originalKey), recheck(id)]);
    expect(requests.map(r => r.status)).toEqual([202, 202]);
    expect(requests[0].body).toEqual(requests[1].body);
    expect((await recheck(id, originalKey)).body).toEqual(requests[0].body);
    expect((await recheck(id, originalKey, fin, { reason: 'different' })).status).toBe(409);
    expect((await recheck(id, randomUUID(), fin, { expectedVersion: 9 })).status).toBe(409);
    expect((await recheck(id, randomUUID(), fin, { bps: 0 })).status).toBe(422);
    expect(await rows("SELECT * FROM outbox WHERE event_type='economics.recheck_requested'")).toHaveLength(1);
    expect(await rows("SELECT * FROM jobs WHERE kind LIKE 'economics.%'")).toHaveLength(0);
    expect(await rows("SELECT * FROM economics_reviews ORDER BY version")).toMatchObject([
      { id, status: 'open' }, { version: 2, action: 'recheck_requested', status: 'open' }]);
    expect((await rows('SELECT id FROM journals')).map(r => r.id).sort()).toEqual(before.map(r => r.id).sort());
    await db.query("UPDATE role_grants SET expires_at=$1 WHERE id=$2", [new Date(+now() + 1000), grantId]);
    sb.clock.advance(1000);
    expect((await recheck(id, originalKey)).status).toBe(403);
    expect((await recheck(id)).status).toBe(403);
  });

  it('pins authority across a blocked request and rolls the replay request back on expiry', async () => {
    const id = await mismatch();
    await db.query("UPDATE role_grants SET expires_at=$1 WHERE id=$2", [new Date(+now() + 1000), grantId]);
    const blocker = await db.connect();
    let waiting: ReturnType<typeof recheck> | undefined;
    let blocked = false;
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE outbox IN SHARE MODE');
      waiting = recheck(id);
      for (let i = 0; i < 250 && !blocked; i++) {
        blocked = !!(await blocker.query(`SELECT 1 FROM pg_locks WHERE NOT granted
          AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rowCount;
        if (!blocked) await new Promise(resolve => setTimeout(resolve, 10));
      }
      sb.clock.advance(1000);
    } finally {
      try { await blocker.query('ROLLBACK'); } finally {
        blocker.release();
        await waiting;
      }
    }
    expect(blocked).toBe(true);
    expect((await waiting)?.status).toBe(403);
    expect(await rows("SELECT * FROM outbox WHERE event_type='economics.recheck_requested'")).toHaveLength(0);
    expect(await rows('SELECT * FROM economics_reviews')).toHaveLength(1);
  });

  async function pair() {
    return withTx(db, async tx => {
      const { rows: [acquisition] } = await tx.query(`WITH link AS (
        INSERT INTO maker_links(maker_id,purpose,token_digest,key_version,status,issued_by,issued_at)
        VALUES($1,'storefront',repeat('1',64),1,'active',$2,$3) RETURNING id
      ), claimant AS (
        INSERT INTO referral_contexts(link_id,maker_id,token_digest,session_digest,state,created_at,expires_at,closed_at)
        SELECT id,$1,repeat('2',64),repeat('3',64),'consumed',$3,$3::timestamptz+interval '720 hours',$3 FROM link
        RETURNING id,link_id
      ) INSERT INTO customer_acquisitions(customer_id,maker_id,link_id,context_id,identity_digest,signup_ref,created_at)
        SELECT $4,$1,link_id,id,repeat('4',64),'fixture',$3 FROM claimant RETURNING id`, [makerId, p.makerA, origin, p.buyer2]);
      await tx.query(`INSERT INTO acquisition_events(acquisition_id,version,kind,maker_id,customer_id,at)
        VALUES($1,1,'acquired',$2,$3,$4)`, [acquisition.id, makerId, p.buyer2, origin]);
      await tx.query('INSERT INTO acquisition_accounts VALUES($1,$2,1)', [acquisition.id, p.buyer2]);
      return acquisition.id as string;
    });
  }

  async function referrals(count: number) {
    await pair();
    await setupPayment(sb, p.buyer2);
    const ids: string[] = [];
    for (let i = 0; i < count; ++i) {
      const sale = await checkoutOne(sb, p.buyer2, { makerId, listingVersionId: CATALOG_IDS.versions.maamoul, expectedTotalMinor: 1908 });
      expect(sale.status).toBe(201);
      const id = sale.body.orders[0].sellerOrderId as string;
      await tx(c => enableSandboxCommission(c, sb.deps, id));
      await releaseToMaker(sb);
      expect((await accept(sb, p.makerA, id)).status).toBe(202);
      await drain(sb);
      const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, id);
      expect((await api(sb, p.makerA, 'POST', '/v1/orders/' + id + '/handoffs/code', { code })).status).toBe(200);
      const [e] = await rows("SELECT id FROM outbox WHERE aggregate_id=$1 AND event_type='order.completed'", [id]);
      await tx(c => projectQualification(c, sb.clock, e.id));
      ids.push(id);
      sb.clock.advance(60 * 60_000); // A separate purchase beyond the duplicate basket window.
    }
    return ids;
  }

  async function reversalEvent(otherId: string) {
    sb.clock.advance(1000);
    const after = { schemaVersion: 1, makerId, actorId: p.founderA, finding: 'record_only', evidenceRef: randomUUID(), version: 1 };
    await recordAudit(db, { action: 'qualification.adjudicated', actorId: p.founderA,
      subjectType: 'seller_order', subjectId: otherId, marketId: pilot, after, reason: 'record_only', at: now() });
    const [e] = await rows(`INSERT INTO outbox(event_type,aggregate_type,aggregate_id,aggregate_version,market_id,payload,occurred_at)
      VALUES('qualification.adjudicated','qualification_case',$1,1,$2,$3,$4) RETURNING id`, [otherId, pilot, after, now()]);
    await tx(c => projectQualification(c, sb.clock, e.id));
    const [change] = await rows(`SELECT id FROM outbox WHERE event_type='qualification.changed' AND aggregate_id=$1
      ORDER BY aggregate_version DESC`, [otherId]);
    return change.id as string;
  }


  it('separates frozen versions after a mixed-source correction without exposing the acquiring identity', async () => {
    const [old] = await referrals(1);
    const f = await sale(10000);
    sb.clock.set('2026-12-14T15:00Z');
    const w = await tx(c => calculateWeek(c, key, sb.clock));
    const [event] = await rows("SELECT id FROM outbox WHERE aggregate_id=$1 AND event_type='tier.week_closed'", [w.id]);
    await tx(c => reprice(c, key, event.id, sb.clock));
    const original = await maker();
    expect(original.body).toMatchObject({ version: 1, marketplace: 1, acquired: 1, qualified: 2 });
    expect(original.body.orders.find((o: any) => o.orderId === old)).toMatchObject({ source: 'acquired',
      originalBps: 800, corrections: [], qualified: true });
    expect(JSON.stringify(original.body)).not.toContain(p.buyer2);
    const id = await reversalEvent(old);
    await tx(c => reprice(c, key, id, sb.clock));
    expect((await maker()).body).toMatchObject({ version: 2, marketplace: 1, acquired: 0, qualified: 1 });
    const prior = (await maker('&version=1')).body;
    expect(prior.orders).toEqual(original.body.orders);
    expect(prior.qualified).toBe(2);
    expect(prior.orders.find((o: any) => o.orderId === f.orderId).plannedCommissionMinor).toBe(1200);
    expect((await trace(f.orderId)).body.weeks.map((week: any) => week.version)).toEqual([1, 2]);
  });

  it('keeps the existing tier posting review open through recheck and resolves only on authoritative posting', async () => {
    const f = await plan();
    const [line] = await rows('SELECT recalculation_id FROM correction_lines WHERE id=$1', [f.credit.lineId]);
    const expiring = await command(f.orderId, line.recalculation_id, 0, randomUUID(), new Date(+now() + 1000).toISOString());
    sb.clock.advance(1001);
    expect(await post(expiring)).toMatchObject({ state: 'finance_review' });
    const [review] = (await trace(f.orderId)).body.reviews;
    expect(review).toMatchObject({ issue: 'tier_posting', version: 1, status: 'open' });
    expect((await maker()).body.orders.find((o: any) => o.orderId === f.orderId))
      .toMatchObject({ requiresReview: true, corrections: [{ state: 'finance_review' }] });
    const replay = await recheck(review.id);
    expect(replay.status).toBe(202);
    expect((await recheck(replay.body.reviewId, randomUUID(), fin, { expectedVersion: 2 })).status).toBe(409);
    expect(await rows('SELECT * FROM correction_postings')).toHaveLength(0);
    expect(await post(f.credit)).toMatchObject({ created: true });
    const final = await trace(f.orderId);
    expect(final.body.reviews.map((r: any) => r.status)).toEqual(['open', 'open', 'resolved']);
    expect(final.body.requiresReview).toBe(false);
    expect((await recheck(review.id)).status).toBe(409);
  });

  it('flags an adjustment with no verified correction allocation and provides no override surface', async () => {
    const f = await plan();
    await tx(async c => {
      const key = 'tier-correction:' + f.credit.lineId;
      const j = await postJournal(c, { kind: 'tier_correction', economicEventKey: key, sellerOrderId: f.orderId,
        currency: 'USD', now: now(), postings: [
          { account: ACCOUNTS.makerPayable, ownerId: makerId, amountMinor: -400 },
          { account: ACCOUNTS.commissionRevenue, amountMinor: 400 },
        ] });
      await c.query(`INSERT INTO maker_adjustments(adjustment_key,maker_id,seller_order_id,currency,amount_minor,
        reason,journal_id,created_at) VALUES($1,$2,$3,'USD',400,'tier_correction',$4,$5)`,
      [key, makerId, f.orderId, j.journalId, now()]);
    });
    const response = await trace(f.orderId);
    expect(response.body.reviews.map((r: any) => r.issue)).toContain('disputed_allocation');
    expect(response.body).toMatchObject({ correctedCommissionMinor: null, postedAdjustmentMinor: 0, requiresReview: true });
    expect((await recheck(response.body.reviews[0].id, randomUUID(), fin, { dispatch: true })).status).toBe(422);
  });


  it('shows an active plan at zero progress and honors Premium activated before close with no later settings lookup', async () => {
    const blank = await maker();
    expect(blank.body).toMatchObject({ state: 'provisional', qualified: 0, plan: 'premium', orders: [], unitsToNextTier: 1 });
    await db.query(`INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,
      maker_id,plan,effective_from,effective_to,recorded_at) VALUES('fixture',gen_random_uuid(),'plan',2,$1,'basic',$2,$3,$2)`,
    [makerId, origin, '2026-12-13T14:00Z']);
    await sale(10000);
    sb.clock.set('2026-12-13T14:00Z');
    await db.query(`INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,
      maker_id,plan,effective_from,recorded_at) VALUES('fixture',gen_random_uuid(),'late',1,$1,'premium',$2,$2)`, [makerId, now()]);
    sb.clock.set('2026-12-14T15:00Z');
    await tx(c => calculateWeek(c, key, sb.clock));
    expect((await maker()).body).toMatchObject({ state: 'closed', qualified: 1, plan: 'premium', earnedBps: 1400 });
    expect(await rows('SELECT * FROM tier_recalculations')).toHaveLength(0);
  });

  it('flags a changed producer receipt for investigation and never treats a replacement grant as the original', async () => {
    const f = await plan();
    await post(f.credit);
    await db.query("UPDATE outbox SET payload='{}' WHERE event_type='tier.week_closed'");
    const response = await trace(f.orderId);
    expect(response.body.correctedCommissionMinor).toBe(1200);
    expect(response.body.corrections[0].producerVerified).toBe(false);
    const review = response.body.reviews.find((r: any) => r.issue === 'disputed_allocation');
    expect(review).toBeDefined();
    const k = randomUUID();
    expect((await recheck(review.id, k)).status).toBe(202);
    await db.query("UPDATE role_grants SET revoked_at=$2,revoked_by=$3,revoke_reason='test' WHERE id=$1",[grantId, now(), fin]);
    await db.query("INSERT INTO role_grants(person_id,role,market_id,granted_by,granted_at) VALUES($1,'FIN',$2,$1,$3)",
      [fin, pilot, now()]);
    expect((await recheck(review.id, k)).status).toBe(403);
    expect(await rows("SELECT * FROM outbox WHERE event_type='economics.recheck_requested'")).toHaveLength(1);
    expect(await rows('SELECT * FROM correction_postings')).toHaveLength(1);
  });

  it('flags orphan tier adjustments independently of correction links and freezes the original cursor', async () => {
    const f = await plan();
    const id = [f.orderId, f.other.orderId].sort()[1];
    const [line] = await rows('SELECT id,maker_delta_minor AS amount FROM correction_lines WHERE seller_order_id=$1', [id]);
    const suffix = '&limit=1&cursor=' + (await maker('&limit=1')).body.nextCursor;
    const before = (await maker(suffix)).body;
    expect(before.orders[0].requiresReview).toBe(false);
    await db.query(`INSERT INTO maker_adjustments(adjustment_key,maker_id,seller_order_id,currency,amount_minor,reason,created_at)
      VALUES($1,$2,$3,'USD',$4,'tier_correction',$5)`, ['tier-correction:' + line.id, makerId, id, line.amount, now()]);
    const old = (await api(sb, p.makerA, 'GET', '/v1/maker/statement')).body;
    expect(old.adjustments).toMatchObject([{ amountMinor: line.amount, sellerOrderId: id }]);
    expect((await maker()).body.orders.find((o: any) => o.orderId === id)).toMatchObject({
      requiresReview: true, postedAdjustmentMinor: 0, correctedCommissionMinor: null });
    const st = await trace(id);
    expect(st.body).toMatchObject({ requiresReview: true, postedAdjustmentMinor: 0, correctedCommissionMinor: null });
    expect(st.body.adjustmentEvidence).toMatchObject([{ journalId: null, verified: false }]);
    expect(st.body.reviews.map((r: any) => r.issue)).toContain('disputed_allocation');
    expect((await maker(suffix)).body).toEqual(before);
  });

  it('preserves closed version during projected reversal before next close', async () => {
    const f = await plan();
    await post(f.credit);
    const prior = (await maker('&version=1')).body;
    const e = await reversalEvent(f.other.orderId);
    const pending = (await maker('&version=1')).body;
    const st = await trace(f.other.orderId);
    expect(st.body.weeks[0].members).toHaveLength(2);
    await tx(c => reprice(c, key, e, sb.clock));
    const after = (await maker('&version=1')).body;
    expect(after.orders).toEqual(prior.orders);
    expect(pending.orders).toEqual(prior.orders);
  });

  it('pins an unsettled missing-item remedy through provider settlement and restart', async () => {
    const f = await plan();
    const orderId = [f.orderId, f.other.orderId].sort()[1];
    sb.clock.advance(1000);
    const [line] = await rows('SELECT id FROM item_snapshots WHERE seller_order_id=$1', [orderId]);
    const result = await api(sb, p.makerA, 'POST', '/v1/orders/' + orderId + '/missing-items',
      { lineId: line.id, eventId: randomUUID(), quantity: 1 });
    expect(result.status).toBe(200);
    const first = await maker('&limit=1');
    const suffix = '&limit=1&cursor=' + first.body.nextCursor;
    const before = await maker(suffix);
    expect(before.body.orders[0]).toMatchObject({ orderId, requiresReview: true, correctedCommissionMinor: null });
    sb.clock.advance(1000);
    await drain(sb);
    const [settled] = await rows('SELECT settled_at FROM refund_reservations WHERE seller_order_id=$1', [orderId]);
    expect(settled.settled_at).toBeTruthy();
    const restarted = await createSandbox({ pool: db, clock: sb.clock });
    try {
      const after = await api(restarted, p.makerA, 'GET', '/v1/maker/economics?week=2026-12-07' + suffix);
      expect(after.body).toEqual(before.body);
      const current = await api(restarted, p.makerA, 'GET', '/v1/maker/economics?week=2026-12-07');
      expect(current.body.orders.find((o: any) => o.orderId === orderId).correctedCommissionMinor).toBe(0);
    } finally { await restarted.app.close(); }
  });

  it('orders same-clock Premium, Basic and Premium receipts by evidence revision', async () => {
    const f = await plan();
    await post(f.credit);
    const revise = async (revision: number, plan: string, id: string) => {
      await db.query(`INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,maker_id,plan,effective_from,recorded_at)
        VALUES('fixture',gen_random_uuid(),'plan',$1,$2,$3,$4,$5)`, [revision, makerId, plan, origin, now()]);
      const [event] = await rows("SELECT id FROM outbox WHERE event_type='qualification.changed' AND aggregate_id=$1", [id]);
      return tx(c => reprice(c, key, event.id, sb.clock));
    };
    const revision = await revise(2, 'basic', f.orderId);
    const debit = await command(f.orderId, revision.recalculationId, 400);
    expect(await post(debit)).toMatchObject({ created: true, makerDeltaMinor: -400, plan: 'premium' });
    const second = (await maker()).body;
    expect(second.orders.find((o: any) => o.orderId === f.orderId))
      .toMatchObject({ correctedCommissionMinor: 1600, postedAdjustmentMinor: 0 });
    const suffix = '&limit=1&cursor=' + (await maker('&limit=1')).body.nextCursor;
    const pinned = (await maker(suffix)).body;
    const info = await trace(f.orderId);
    expect(info.body).toMatchObject({ correctedCommissionMinor: 1600, postedAdjustmentMinor: 0 });
    await revise(3, 'premium', f.other.orderId);
    const third = (await maker()).body;
    expect([info.body.weeks[0].plan, second.plan, third.plan]).toEqual(['basic', 'basic', 'premium']);
    expect([second.earnedBps, third.earnedBps]).toEqual([1400, 1200]);
    expect((await trace(f.orderId)).body.weeks[0].plan).toBe('premium');
    expect((await maker(suffix)).body).toEqual(pinned);
  });

  it('holds same-clock conflicting receipts with no provable succession', async () => {
    const f = await plan();
    const [receipt] = await rows(`INSERT INTO tier_recalculations(qualifying_week_id,maker_id,currency,
      trigger_event,input_version,created_at)
      SELECT qualifying_week_id,maker_id,currency,gen_random_uuid()::text,1,created_at FROM tier_recalculations
      RETURNING id,qualifying_week_id,trigger_event`);
    await recordAudit(db, { action: 'tier.recalculated', actorId: null, subjectType: 'tier_recalculation',
      subjectId: receipt.id, marketId: pilot, at: now(), after: { weekId: receipt.qualifying_week_id,
        recalculationId: receipt.id, eventId: receipt.trigger_event, inputVersion: 1, plan: 'basic', entitlementIds: [] } });
    expect((await maker('&limit=1')).status).toBe(409);
    expect((await trace(f.orderId)).status).toBe(409);
    expect(await rows("SELECT * FROM audit_events WHERE action='economics.page'")).toHaveLength(0);
  });
});
