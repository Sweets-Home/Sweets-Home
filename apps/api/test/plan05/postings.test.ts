import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Pool, type Tx } from '../../src/db/pool';
import { FakePayoutProvider } from '../../src/modules/ledger/execution';
import { recordPayoutDestination, sandboxBatchPayouts } from '../../src/modules/ledger/execution/bridge';
import { ACCOUNTS, postJournal } from '../../src/modules/ledger/journals';
import { recordPayoutCycle, recordPayoutSignal, type PayoutSignal } from '../../src/modules/ledger/payouts';
import { handoffCodeFor } from '../../src/modules/handoff/code';
import { applyRecovery } from '../../src/modules/ledger/recovery';
import { sale as recoverySale } from '../payments/recovery/fixture';
import { calculateWeek } from '../../src/modules/ledger/tiers/close';
import { allocate } from '../../src/modules/ledger/tiers/benefits';
import { projectQualification } from '../../src/modules/ledger/tiers/events';
import { apply } from '../../src/modules/ledger/tiers/post';
import { reprice } from '../../src/modules/ledger/tiers/recompute';
import { enableSandboxCommission } from '../../src/modules/payments/commission-snapshot';
import { recordAudit } from '../../src/platform/audit';
import { runDueJobs } from '../../src/platform/jobs';
import { api, drain, placeConfirmedOrder, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';
import { prepare } from '../payments/partial-refunds/fixture';

const { people: p, markets: { pilot } } = SANDBOX_IDS;
const makerId = CATALOG_IDS.makers.a;
const scope = { makerId, marketId: pilot, currency: 'USD' };
const key = { makerId, localStart: '2026-12-07' };
const fin = p.founderA;
const first = '2026-12-16';
const second = '2026-12-23';
const origin = new Date('2026-11-02T05:00:00Z');

describe('P05-11 isolated tier ledger and sealed payout allocations', () => {
  let sb: Sandbox;
  let db: Pool;
  let fake: FakePayoutProvider;
  let grantId: string;
  const tx = <T>(fn: (c: Tx) => Promise<T>) => withTx(db, fn);
  const rows = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows;
  const now = () => sb.clock.now();
  const desk = async () => (await api(sb, p.makerA, 'GET', '/v1/maker/payouts')).body;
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

  async function reverse(otherId: string, originalId: string) {
    const id = await reversalEvent(otherId);
    const result = await tx(c => reprice(c, key, id, sb.clock));
    return command(originalId, result.recalculationId);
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

  it('posts one balanced credit before allocation and an authorized debit against the same sale', async () => {
    const f = await plan();
    await fund(f.payableId, 8800);
    const results = await Promise.all([post(f.credit), post(f.credit)]);
    expect(results.map(r => r.created).sort()).toEqual([false, true]);
    expect(results[0]).toMatchObject({ makerDeltaMinor: 400, plan: 'premium', state: 'awaiting_next_payout' });
    const debit = await reverse(f.other.orderId, f.orderId);
    const [calc] = await rows('SELECT recalculation_id FROM correction_lines WHERE id=$1', [debit.lineId]);
    expect(await post(await command(f.orderId, calc.recalculation_id, 199)))
      .toMatchObject({ state: 'finance_review', makerDeltaMinor: -200, adjustmentId: null });
    expect(await rows("SELECT * FROM economics_reviews WHERE status='open'"))
      .toMatchObject([{ reference: debit.lineId, reason: 'insufficient_offset' }]);
    expect(await rows('SELECT * FROM maker_adjustments WHERE amount_minor < 0')).toHaveLength(0);
    expect(await desk()).toMatchObject({ scheduleReason: 'finance_review', availableMinor: 0 });
    const reversal = await post(debit);
    expect(reversal).toMatchObject({ makerDeltaMinor: -200, created: true });
    expect(await rows('SELECT account,amount_minor FROM postings WHERE journal_id=$1 ORDER BY account', [reversal.journalId]))
      .toEqual([{ account: ACCOUNTS.makerPayable, amount_minor: 200 }, { account: ACCOUNTS.commissionRevenue, amount_minor: -200 }]);
    const preview = await desk();
    expect(preview.availableMinor).toBe(8600);
    expect(preview.adjustments).toHaveLength(2);
    expect(preview.adjustments.every((a: any) => a.includedInPreview && a.reason === 'tier_correction')).toBe(true);
    const b = await schedule();
    expect(b.netMinor).toBe(8600);
    expect((await desk()).adjustments.every((a: any) => !a.includedInPreview && a.batchId === b.batchId)).toBe(true);
    await pay(b.batchId);
    expect(await rows('SELECT * FROM payout_settlement_lines')).toMatchObject([{ payable_id: f.payableId, proceeds_minor: 8600 }]);
    expect(await rows('SELECT * FROM correction_postings')).toHaveLength(2);
    expect(await rows('SELECT * FROM payout_recovery_events')).toHaveLength(1);
    expect(await rows('SELECT * FROM payables WHERE seller_order_id=$1', [f.orderId])).toMatchObject([{ amount_minor: 8400 }]);
  });

  it('requires the original producer, grant, isolated provider and exact authorization even on replay', async () => {
    const { credit } = await plan();
    await expect(post({ ...credit, inputVersion: 999 })).rejects.toThrow();
    await expect(post({ ...credit, actorId: p.support })).rejects.toThrow();
    await expect(post({ ...credit, authorizationId: randomUUID() })).rejects.toThrow();
    await expect(tx(c => apply(c, { ...sb.deps, config: { ...sb.deps.config, RESTORE_FENCE: '1' } }, credit))).rejects.toThrow();
    expect(await rows('SELECT * FROM correction_postings')).toHaveLength(0);
    await post(credit);
    await expect(post({ ...credit, actorId: p.makerA })).rejects.toThrow();
    await db.query(`UPDATE outbox SET payload='{}' WHERE event_type='tier.week_closed'`);
    await expect(post(credit)).rejects.toThrow(/trigger/);
    expect(await rows('SELECT * FROM correction_postings')).toHaveLength(1);
  });

  it('rejects stale applications and an attempt to skip the earlier unposted credit', async () => {
    const f = await plan();
    const debit = await reverse(f.other.orderId, f.orderId);
    await expect(post(f.credit)).rejects.toThrow(/stale/);
    await expect(post(debit)).rejects.toThrow(/prior|previous/);
    expect(await rows('SELECT * FROM correction_postings')).toHaveLength(0);
  });

  it('rolls back a journal even if adjustment insertion fails and the outer caller catches it', async () => {
    const f = await plan();
    await db.query(`INSERT INTO maker_adjustments(adjustment_key,maker_id,seller_order_id,currency,amount_minor,reason,created_at)
      VALUES($1,$2,$3,'USD',1,'invalid',$4)`, ['tier-correction:' + f.credit.lineId, makerId, f.orderId, now()]);
    await tx(async c => {
      await expect(apply(c, sb.deps, f.credit)).rejects.toThrow();
      expect((await c.query("SELECT * FROM journals WHERE kind='tier_correction'")).rowCount).toBe(0);
    });
    expect(await rows('SELECT * FROM correction_postings')).toHaveLength(0);
  });

  it('holds a frozen batch through failure, reissue and verified settlement, then pays only the credit alongside a later sale', async () => {
    const f = await plan();
    await fund(f.payableId, 8400);
    const frozen = await schedule();
    expect(frozen.netMinor).toBe(8400);
    expect((await post(f.credit)).state).toBe('finance_review');
    const a = send(frozen.batchId);
    await service().queue(fin, a);
    await tick();
    expect((await post(f.credit)).state).toBe('finance_review');
    const op = 'payout.send:' + a.attemptId;
    fake.report(op, { id: 'reject', kind: 'failed' });
    fake.report(op, { id: 'return', kind: 'returned', currency: 'USD', amountMinor: 8400, balanceRef: 'ret' });
    fake.report(op, { id: 'review', kind: 'destinationVerified', destination: 'fake_b' });
    await tick();
    expect((await post(f.credit)).state).toBe('finance_review');
    expect(await rows('SELECT * FROM correction_postings')).toHaveLength(0);
    await destination('fake_b');
    const retry = send(frozen.batchId, a.attemptId);
    await service().queue(fin, retry);
    await tick();
    fake.report('payout.send:' + retry.attemptId, { kind: 'paid', id: 'paid' });
    await tick();
    const original = await rows('SELECT * FROM payout_settlement_lines');
    const posted = await post(f.credit);
    expect(posted).toMatchObject({ state: 'awaiting_next_payout', makerDeltaMinor: 400 });
    const pending = await desk();
    expect(pending.adjustments[0]).toMatchObject({ includedInPreview: false, batchId: null });
    const next = await sale(5000, false);
    await fund(next.payableId, 4600);
    const b = await schedule(second);
    expect(b.netMinor).toBe(4600);
    expect(await rows('SELECT * FROM payout_items WHERE batch_id=$1 ORDER BY position', [b.batchId]))
      .toMatchObject([{ payable_id: next.payableId, amount_minor: 4200 },
        { adjustment_id: posted.adjustmentId, amount_minor: 400, payable_id: null }]);
    await pay(b.batchId);
    expect(await rows('SELECT * FROM payout_settlement_lines WHERE batch_id=$1', [frozen.batchId])).toEqual(original);
    expect(await rows('SELECT * FROM payout_settlement_lines WHERE batch_id=$1', [b.batchId]))
      .toMatchObject([{ payable_id: next.payableId, proceeds_minor: 4600 }]);
    expect(await rows('SELECT * FROM payout_items WHERE adjustment_id=$1', [posted.adjustmentId])).toHaveLength(1);
    expect((await desk()).batches[0]).toMatchObject({ state: 'paid', actualBankArrivalAt: null, expectedBankArrivalAt: null });
  });

  it('rechecks two independent old-sale holds before sending a later debit and never reuses the paid payable', async () => {
    const f = await plan();
    await post(f.credit);
    await fund(f.payableId, 8800);
    const prior = await schedule();
    await pay(prior.batchId);
    const debit = await reverse(f.other.orderId, f.orderId);
    const posted = await post(debit);
    expect(posted).toMatchObject({ makerDeltaMinor: -200 });
    const next = await sale(5000, false);
    await fund(next.payableId, 4200);
    sb.clock.set('2026-12-21T16:00Z');
    expect((await desk()).adjustments.find((a: any) => a.adjustmentId === posted.adjustmentId))
      .toMatchObject({ amountMinor: -200, orderId: f.orderId, includedInPreview: true });
    const b = await schedule(second);
    expect(b.netMinor).toBe(4000);
    const a = send(b.batchId);
    await service().queue(fin, a);
    for (const reference of ['review-a', 'review-b']) {
      await signal({ kind: 'hold', payableId: f.payableId, reference, observedAt: now(), reason: 'test' });
    }
    await signal({ kind: 'release', holdRef: 'review-a', reference: 'release-a', observedAt: now(), reason: 'test' });
    await tick();
    expect(fake.lookup('payout.send:' + a.attemptId)).toBeUndefined();
    expect((await desk()).batches[0].state).toBe('held');
    await signal({ kind: 'release', holdRef: 'review-b', reference: 'release-b', observedAt: now(), reason: 'test' });
    await tick();
    expect(fake.lookup('payout.send:' + a.attemptId)?.instruction.amountMinor).toBe(4000);
    fake.report('payout.send:' + a.attemptId, { kind: 'paid', id: 'paid-second' });
    await tick();
    expect(await rows('SELECT * FROM payout_items WHERE payable_id=$1', [f.payableId])).toHaveLength(1);
    expect(await rows("SELECT * FROM payout_recovery_events WHERE event->>'kind' <> 'paid'")).toHaveLength(0);
    expect(await rows('SELECT * FROM payout_settlement_lines ORDER BY proceeds_minor'))
      .toMatchObject([{ proceeds_minor: 4000 }, { proceeds_minor: 8800 }]);
  });

  it('holds an underfunded next payout without offsetting a different maker', async () => {
    const f = await plan();
    await post(f.credit);
    await fund(f.payableId, 8800);
    await pay((await schedule()).batchId);
    await post(await reverse(f.other.orderId, f.orderId));
    const tiny = await sale(100, false);
    const other = { ...scope, makerId: CATALOG_IDS.makers.b };
    await setupPayment(sb, p.buyer2);
    const orderId = await placeConfirmedOrder(sb, p.buyer2, { makerId: other.makerId, makerPersonId: p.makerB,
      listingVersionId: CATALOG_IDS.versions.ghorayeba, expectedTotalMinor: 1590 });
    const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, orderId);
    expect((await api(sb, p.makerB, 'POST', '/v1/orders/' + orderId + '/handoffs/code', { code })).status).toBe(200);
    const [payable] = await rows('SELECT * FROM payables WHERE seller_order_id=$1', [orderId]);
    await tx(async c => {
      await recordPayoutCycle(c, other, { version: 'v1', plan: 'premium', cadence: 'weekly',
        effectiveAt: now(), anchor: second, cutoffDaysBefore: 0, cutoffTime: '00:00', runTime: '09:00', minimumMinor: 1 });
      await recordPayoutSignal(c, other, { kind: 'available', reference: randomUUID(), payableId: payable.id,
        amountMinor: payable.amount_minor, observedAt: now() });
    });
    await fund(tiny.payableId, tiny.amount);
    sb.clock.set('2026-12-23T06:00Z');
    expect(await service().schedule(fin, scope, second)).toBeNull();
    const preview = await desk();
    expect(preview).toMatchObject({ scheduleReason: 'finance_review', availableMinor: 0 });
    expect(preview.adjustments.every((a: any) => !a.includedInPreview)).toBe(true);
    expect(await rows('SELECT * FROM payout_items WHERE payable_id=$1', [tiny.payableId])).toHaveLength(0);
    expect(await service().schedule(fin, other, second)).toMatchObject({ netMinor: payable.amount_minor });
  });

  it('checks the entire 8800 including credit after funding falls back to the original 8400', async () => {
    const f = await plan();
    await post(f.credit);
    await fund(f.payableId, 8800);
    const b = await schedule();
    expect(b.netMinor).toBe(8800);
    await fund(f.payableId, 8400);
    await expect(service().queue(fin, send(b.batchId))).rejects.toThrow(/fund|cover|available/i);
    expect(await rows('SELECT * FROM payout_executions')).toHaveLength(0);
  });

  it('unwinds an old Premium credit when a counted sale now has no eligible Basic carry', async () => {
    const f = await plan();
    await post(f.credit);
    sb.clock.advance(1000);
    await db.query(`INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,
      maker_id,plan,effective_from,recorded_at) VALUES('fixture',gen_random_uuid(),'plan',2,$1,'basic',$2,$3)`,
    [makerId, origin, now()]);
    const [event] = await rows("SELECT id FROM outbox WHERE event_type='qualification.changed' AND aggregate_id=$1", [f.orderId]);
    const revision = await tx(c => reprice(c, key, event.id, sb.clock));
    const debit = await command(f.orderId, revision.recalculationId, 400);
    expect(await post(debit)).toMatchObject({ created: true, makerDeltaMinor: -400, plan: 'premium' });
    const [total] = await rows('SELECT sum(amount_minor) AS total FROM maker_adjustments WHERE seller_order_id=$1', [f.orderId]);
    expect(total.total).toBe(0);
  });

  it('skips a zero correction without a journal, maker adjustment or payout item', async () => {
    const f = await plan(1);
    expect(await post(f.credit)).toMatchObject({ state: 'zero', makerDeltaMinor: 0, created: false });
    expect(await rows("SELECT * FROM journals WHERE kind='tier_correction'")).toHaveLength(0);
    expect(await rows('SELECT * FROM maker_adjustments')).toHaveLength(0);
  });

  it.each(['approval', 'grant'] as const)('checks %s expiry again after queue and before dispatch', async kind => {
    const f = await plan();
    await fund(f.payableId, 8800);
    const expiry = '2026-12-16T14:01:00.000Z';
    const [batch] = await rows('SELECT recalculation_id FROM correction_lines WHERE id=$1', [f.credit.lineId]);
    if (kind === 'grant') await db.query('UPDATE role_grants SET expires_at=$1 WHERE id=$2', [expiry, grantId]);
    const credit = kind === 'grant' ? f.credit : await command(f.orderId, batch.recalculation_id, 0, randomUUID(), expiry);
    await post(credit);
    const a = send((await schedule()).batchId);
    await service().queue(fin, a);
    await tick();
    expect(fake.lookup('payout.send:' + a.attemptId)).toBeUndefined();
    await expect(post(credit)).rejects.toThrow();
    expect(await rows('SELECT * FROM payout_settlements')).toHaveLength(0);
  });

  it('refuses to use one verified recourse permission for a second correction', async () => {
    const f = await plan();
    const [initial] = await rows('SELECT recalculation_id FROM correction_lines WHERE id=$1', [f.credit.lineId]);
    await post(f.credit);
    await post(await command(f.other.orderId, initial.recalculation_id));
    const debit = await reverse(f.other.orderId, f.orderId);
    await post(debit);
    const [a] = await rows('SELECT after FROM audit_events WHERE id=$1', [debit.authorizationId]);
    const [batch] = await rows('SELECT recalculation_id FROM correction_lines WHERE id=$1', [debit.lineId]);
    const duplicate = await command(f.other.orderId, batch.recalculation_id, 200, a.after.recourseRef);
    expect(await post(duplicate)).toMatchObject({ state: 'finance_review', adjustmentId: null });
    expect(await rows('SELECT * FROM economics_reviews WHERE reference=$1', [duplicate.lineId]))
      .toMatchObject([{ status: 'open', reason: 'recourse_conflict' }]);
    expect(await rows('SELECT * FROM maker_adjustments WHERE amount_minor<0')).toHaveLength(1);
  });

  it('holds a full debit when the same recourse authority has already been committed to refund recovery', async () => {
    const f = await plan();
    await post(f.credit);
    const debit = await reverse(f.other.orderId, f.orderId);
    const old = await recoverySale(sb);
    await tx(c => applyRecovery(c, old.scope, { kind: 'paid', id: 'prior', actor: fin, payableId: old.payableId,
      payoutMinor: 4160, amountMinor: 4160, payoutRef: 'old_group', allocationRef: 'prior', paidAt: '2026-12-03T15:00:00Z' }, now));
    await old.settle();
    await tx(c => applyRecovery(c, old.scope, { kind: 'receivable', id: 'debt', actor: fin, refundId: old.refundId }, now));
    const [a] = await rows('SELECT after FROM audit_events WHERE id=$1', [debit.authorizationId]);
    await tx(c => applyRecovery(c, old.scope, { kind: 'authorized', id: 'refund_authority', actor: fin,
      refundId: old.refundId, amountMinor: 840, authorizationRef: a.after.recourseRef.toUpperCase(), method: 'offset' }, now));
    expect(await post(debit)).toMatchObject({ state: 'finance_review', makerDeltaMinor: -200, adjustmentId: null });
    expect(await rows('SELECT * FROM economics_reviews WHERE reference=$1', [debit.lineId]))
      .toMatchObject([{ status: 'open', reason: 'recourse_conflict' }]);
    expect(await rows("SELECT * FROM maker_adjustments WHERE reason='tier_correction' AND amount_minor<0")).toHaveLength(0);
  });

  it('records an expired approval after waiting for the recourse lock, leaving the whole debit unposted', async () => {
    const f = await plan();
    await post(f.credit);
    const debit = await reverse(f.other.orderId, f.orderId);
    const [batch] = await rows('SELECT recalculation_id FROM correction_lines WHERE id=$1', [debit.lineId]);
    const ref = randomUUID();
    const test = await command(f.orderId, batch.recalculation_id, 200, ref, new Date(+now() + 1000).toISOString());
    const holder = await db.connect();
    let pid = 0;
    let blocked = false;
    let waiting: Promise<Awaited<ReturnType<typeof post>> | Error> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['tier-recourse:' + ref]);
      waiting = tx(async c => {
        pid = (await c.query('SELECT pg_backend_pid() AS id')).rows[0].id;
        return apply(c, sb.deps, test);
      }).catch((error: Error) => error);
      for (let i = 0; i < 400 && !blocked; ++i) {
        // pg_locks reflects current waiters even when the backend was opened
        // after the holder's first statistics snapshot.
        blocked = pid > 0 && (await holder.query(`SELECT 1 FROM pg_locks WHERE pid=$1 AND NOT granted
          AND locktype='advisory' AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`, [pid])).rows.length > 0;
        if (!blocked) await new Promise(resolve => setTimeout(resolve, 10));
      }
      if (blocked) sb.clock.advance(1001);
    } finally {
      try {
        await holder.query('ROLLBACK');
      } finally {
        holder.release();
        await waiting;
      }
    }
    expect(blocked).toBe(true);
    expect(await waiting).toMatchObject({ state: 'finance_review', adjustmentId: null });
    expect(await rows('SELECT * FROM economics_reviews WHERE reference=$1', [debit.lineId]))
      .toMatchObject([{ status: 'open', reason: 'approval_expired' }]);
    expect(await rows('SELECT * FROM maker_adjustments WHERE amount_minor<0')).toHaveLength(0);
  });

  it('blocks a forged tier entry despite a balanced journal and matching adjustment', async () => {
    const f = await plan();
    await fund(f.payableId, 8800);
    await tx(async c => {
      const id = 'tier-correction:' + f.credit.lineId;
      const result = await postJournal(c, { economicEventKey: id, kind: 'tier_correction', sellerOrderId: f.orderId,
        currency: 'USD', now: now(), postings: [{ account: ACCOUNTS.commissionRevenue, amountMinor: 400 },
          { account: ACCOUNTS.makerPayable, ownerId: makerId, amountMinor: -400 }] });
      await c.query(`INSERT INTO maker_adjustments(adjustment_key,maker_id,seller_order_id,currency,amount_minor,
        reason,journal_id,created_at) VALUES($1,$2,$3,'USD',400,'tier_correction',$4,$5)`,
      [id, makerId, f.orderId, result.journalId, now()]);
    });
    expect(await schedule()).toBeNull();
    expect(await rows('SELECT * FROM payout_batches')).toHaveLength(0);
  });

  async function fullReturn(id: string) {
    sb.clock.advance(1000);
    const [line] = await rows('SELECT id FROM item_snapshots WHERE seller_order_id=$1', [id]);
    expect((await api(sb, p.makerA, 'POST', '/v1/orders/' + id + '/missing-items',
      { lineId: line.id, eventId: randomUUID(), quantity: 1 })).status).toBe(200);
    await drain(sb);
    const [refund] = await rows(`SELECT e.id FROM outbox e JOIN owed_remedies m ON m.refund_id=e.aggregate_id
      WHERE e.event_type='refund.settled' AND m.seller_order_id=$1`, [id]);
    expect(refund).toBeDefined();
    return refund.id as string;
  }

  it('rejects the first posting when a co-qualifier was fully refunded before projection', async () => {
    const f = await plan();
    await fullReturn(f.other.orderId);
    expect(await rows('SELECT counts FROM qualification_current WHERE seller_order_id=$1', [f.other.orderId]))
      .toEqual([{ counts: true }]);
    await expect(post(f.credit)).rejects.toThrow(/stale/);
    expect(await rows("SELECT id FROM journals WHERE kind='tier_correction'")).toEqual([]);
    expect(await rows('SELECT * FROM correction_postings')).toEqual([]);
  });

  it('holds a stale co-qualifier across every projection stage until the current difference posts', async () => {
    const f = await plan();
    await fund(f.payableId, 8800);
    const original = await post(f.credit);
    const refund = await fullReturn(f.other.orderId);
    const held = async () => {
      const preview = await desk();
      expect(preview).toMatchObject({ availableMinor: 0, scheduleReason: 'finance_review' });
      expect(preview.adjustments.find((a: any) => a.reason === 'tier_correction').includedInPreview).toBe(false);
      expect(await service().schedule(fin, scope, first)).toBeNull();
      expect(await rows('SELECT * FROM payout_items')).toEqual([]);
    };
    sb.clock.set(first + 'T06:00Z');
    await held();
    expect(await post(f.credit)).toMatchObject({ created: false, journalId: original.journalId });
    await tx(c => projectQualification(c, sb.clock, refund));
    expect(await rows('SELECT counts FROM qualification_current WHERE seller_order_id=$1', [f.other.orderId]))
      .toEqual([{ counts: false }]);
    await held();
    expect((await tx(c => calculateWeek(c, key, sb.clock))).count).toBe(1);
    await held();
    await tx(c => allocate(c, key, sb.clock));
    await held();
    const [change] = await rows(`SELECT id FROM outbox WHERE event_type='qualification.changed'
      AND aggregate_id=$1 ORDER BY aggregate_version DESC`, [f.other.orderId]);
    const priced = await tx(c => reprice(c, key, change.id, sb.clock));
    await held();
    const debit = await command(f.orderId, priced.recalculationId);
    expect(await post(debit)).toMatchObject({ created: true, makerDeltaMinor: -200 });
    const fresh = await schedule(second);
    expect(fresh.netMinor).toBe(8600);
    await pay(fresh.batchId);
    expect(await rows('SELECT proceeds_minor FROM payout_settlement_lines')).toEqual([{ proceeds_minor: 8600 }]);
  });

  it('checks prior Basic co-qualifiers even when they are outside the beneficiary week', async () => {
    await db.query(`INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,
      maker_id,plan,effective_from,recorded_at) VALUES('fixture',gen_random_uuid(),'plan',2,$1,'basic',$2,$3)`,
    [makerId, origin, now()]);
    const prior = await sale(5000);
    sb.clock.set('2026-12-15T15:00Z');
    await tx(c => calculateWeek(c, key, sb.clock));
    const earning = await sale(10000);
    const next = { makerId, localStart: '2026-12-14' };
    sb.clock.set('2026-12-21T15:00Z');
    const week = await tx(c => calculateWeek(c, next, sb.clock));
    const [event] = await rows("SELECT id FROM outbox WHERE event_type='tier.week_closed' AND aggregate_id=$1", [week.id]);
    const priced = await tx(c => reprice(c, next, event.id, sb.clock));
    const reward = await command(earning.orderId, priced.recalculationId);
    expect(await post(reward)).toMatchObject({ created: true, plan: 'basic', makerDeltaMinor: 100 });
    await fund(earning.payableId, 8500);
    expect((await desk()).availableMinor).toBe(8500);
    await fullReturn(prior.orderId);
    expect(await desk()).toMatchObject({ availableMinor: 0, scheduleReason: 'finance_review' });
    expect(await schedule(second)).toBeNull();
  });

  it('waits for a co-qualifier lock and sees the decision committed during the wait', async () => {
    const f = await plan();
    const holder = await db.connect();
    let waiting: Promise<unknown> | undefined;
    let blocked = false;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM seller_orders WHERE id=$1 FOR UPDATE', [f.other.orderId]);
      const after = { schemaVersion: 1, makerId, actorId: fin, finding: 'record_only', evidenceRef: randomUUID(), version: 1 };
      await recordAudit(holder, { action: 'qualification.adjudicated', actorId: fin,
        subjectType: 'seller_order', subjectId: f.other.orderId, marketId: pilot, after, reason: 'record_only', at: now() });
      await holder.query(`INSERT INTO outbox(event_type,aggregate_type,aggregate_id,aggregate_version,market_id,payload,occurred_at)
        VALUES('qualification.adjudicated','qualification_case',$1,1,$2,$3,$4)`, [f.other.orderId, pilot, after, now()]);
      let done = false;
      waiting = post(f.credit).catch((error: Error) => error).finally(() => { done = true; });
      for (let i = 0; i < 400 && !done && !blocked; ++i) {
        blocked = !!(await holder.query(`SELECT 1 FROM pg_locks WHERE NOT granted
          AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rowCount;
        if (!blocked) await new Promise(resolve => setTimeout(resolve, 10));
      }
      await holder.query('COMMIT');
    } finally {
      try { await holder.query('ROLLBACK'); } finally {
        holder.release();
        await waiting;
      }
    }
    expect(blocked).toBe(true);
    expect(await waiting).toMatchObject({ message: expect.stringMatching(/stale/) });
    expect(await rows('SELECT * FROM correction_postings')).toEqual([]);
  });

  it('blocks queueing a sealed credit on an unprojected co-qualifier refund', async () => {
    const f = await plan();
    await fund(f.payableId, 8800);
    await post(f.credit);
    const frozen = await schedule();
    await fullReturn(f.other.orderId);
    await expect(service().queue(fin, send(frozen.batchId))).rejects.toThrow(/tier/i);
    expect(await rows("SELECT * FROM jobs WHERE kind='payout.send'")).toEqual([]);
    expect(await rows('SELECT net_minor FROM payout_batches')).toEqual([{ net_minor: 8800 }]);
  });

  it('rechecks a co-qualifier before dispatch and preserves the frozen amount after repricing', async () => {
    const f = await plan();
    await fund(f.payableId, 8800);
    await post(f.credit);
    const frozen = await schedule();
    const queued = send(frozen.batchId);
    await service().queue(fin, queued);
    const event = await reversalEvent(f.other.orderId);
    await tick();
    expect(fake.lookup('payout.send:' + queued.attemptId)).toBeUndefined();
    await tx(c => reprice(c, key, event, sb.clock));
    await tick();
    expect(fake.lookup('payout.send:' + queued.attemptId)?.instruction.amountMinor).toBe(8800);
  });

  it('holds a pending debit before any approval attempt and refuses to seal a stale credit', async () => {
    const f = await plan();
    await fund(f.payableId, 8800);
    await post(f.credit);
    const debit = await reverse(f.other.orderId, f.orderId);
    const [calc] = await rows('SELECT recalculation_id FROM correction_lines WHERE id=$1', [debit.lineId]);
    expect(await rows('SELECT * FROM economics_reviews')).toHaveLength(0);
    const preview = await desk();
    const scheduled = await schedule();
    const insufficient = await command(f.orderId, calc.recalculation_id, 199);
    expect(await post(insufficient)).toMatchObject({ state: 'finance_review' });
    expect(scheduled).toBeNull();
    expect(preview).toMatchObject({ availableMinor: 0, scheduleReason: 'finance_review' });
    expect(preview.adjustments[0].includedInPreview).toBe(false);
    expect(await rows('SELECT * FROM payout_items')).toHaveLength(0);
  });

  it('reads a pending debit committed while scheduling waits on a paid source with no unallocated adjustment', async () => {
    const f = await plan();
    await fund(f.payableId, 8800);
    await post(f.credit);
    await fund(f.other.payableId, 4200);
    await pay((await schedule()).batchId);
    const next = await sale(5000, false);
    await fund(next.payableId, 4200);
    const id = await reversalEvent(f.other.orderId);
    const holder = await db.connect();
    let blocked = false;
    let waiting: Promise<unknown> | undefined;
    try {
      await holder.query('BEGIN');
      await reprice(holder, key, id, sb.clock);
      sb.clock.set(second + 'T06:00Z');
      let done = false;
      waiting = service().schedule(fin, scope, second).catch((error: Error) => error).finally(() => { done = true; });
      for (let i = 0; i < 400 && !done && !blocked; ++i) {
        blocked = !!(await holder.query(`SELECT 1 FROM pg_locks WHERE NOT granted
          AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rowCount;
        if (!blocked) await new Promise(resolve => setTimeout(resolve, 10));
      }
      await holder.query('COMMIT');
    } finally {
      try { await holder.query('ROLLBACK'); } finally {
        holder.release();
        await waiting;
      }
    }
    expect(blocked).toBe(true);
    expect(await waiting).toBeNull();
    expect(await rows('SELECT * FROM payout_items WHERE payable_id=$1', [next.payableId])).toHaveLength(0);
  });

  it('honors a frozen credit batch sealed before the later pending debit', async () => {
    const f = await plan();
    await fund(f.payableId, 8800);
    await post(f.credit);
    const frozen = await schedule();
    const debit = await reverse(f.other.orderId, f.orderId);
    expect(await post(debit)).toMatchObject({ state: 'finance_review' });
    await pay(frozen.batchId);
    expect(await rows('SELECT * FROM payout_settlement_lines')).toMatchObject([{ proceeds_minor: 8800 }]);
    expect(await post(debit)).toMatchObject({ created: true, makerDeltaMinor: -200 });
  });

  it.each(['eligibility', 'dispatch'])('rejects changed producer evidence at %s', async phase => {
    const f = await plan();
    await fund(f.payableId, 8800);
    await post(f.credit);
    const queued = phase === 'dispatch' ? send((await schedule()).batchId) : null;
    if (queued) await service().queue(fin, queued);
    await db.query("UPDATE outbox SET payload='{}' WHERE event_type='tier.week_closed'");
    await expect(post(f.credit)).rejects.toThrow(/trigger/);
    if (!queued) {
      expect(await desk()).toMatchObject({ scheduleReason: 'finance_review', availableMinor: 0 });
      expect(await schedule()).toBeNull();
    } else {
      await tick();
      expect(fake.lookup('payout.send:' + queued.attemptId)).toBeUndefined();
    }
    expect(await rows('SELECT * FROM payout_settlements')).toHaveLength(0);
  });

  it('preserves dispatched settlement after a late hold, changed producer evidence and approval expiry', async () => {
    const f = await plan();
    await fund(f.payableId, 8800);
    const [calc] = await rows('SELECT recalculation_id FROM correction_lines WHERE id=$1', [f.credit.lineId]);
    await post(await command(f.orderId, calc.recalculation_id, 0, randomUUID(), '2026-12-16T14:06:00.000Z'));
    const a = send((await schedule()).batchId);
    await service().queue(fin, a);
    await tick();
    expect(fake.lookup('payout.send:' + a.attemptId)?.instruction.amountMinor).toBe(8800);
    await db.query("UPDATE outbox SET payload='{}' WHERE event_type='tier.week_closed'");
    await signal({ kind: 'hold', payableId: f.payableId, reference: 'late', observedAt: now(), reason: 'test' });
    fake.report('payout.send:' + a.attemptId, { kind: 'paid', id: 'paid' });
    await tick();
    await service().reconcile(fin, a.attemptId);
    expect(await rows('SELECT * FROM payout_settlement_lines')).toMatchObject([{ payable_id: f.payableId, proceeds_minor: 8800 }]);
    expect((await desk()).batches[0].state).toBe('paid');
  });

  it.each([120, 121])('requires one cent per payable after historical differences with a %i-cent second sale', async price => {
    const f = await plan();
    await fund(f.payableId, 8800);
    await post(f.credit);
    await pay((await schedule()).batchId);
    await post(await reverse(f.other.orderId, f.orderId));
    const one = await sale(119, false);
    const two = await sale(price, false);
    expect([one.amount, two.amount]).toEqual([100, price === 120 ? 101 : 102]);
    await fund(one.payableId, one.amount);
    await fund(two.payableId, two.amount);
    sb.clock.set('2026-12-21T16:00Z');
    if (price === 120) {
      expect(await desk()).toMatchObject({ scheduleReason: 'finance_review', availableMinor: 0 });
      expect(await schedule(second)).toBeNull();
    } else {
      expect(await desk()).toMatchObject({ scheduleReason: null, availableMinor: 2 });
      const batch = await schedule(second);
      expect(batch.netMinor).toBe(2);
      await pay(batch.batchId);
      expect(await rows('SELECT proceeds_minor FROM payout_settlement_lines WHERE batch_id=$1', [batch.batchId]))
        .toEqual([{ proceeds_minor: 1 }, { proceeds_minor: 1 }]);
    }
  });
});
