import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Tx } from '../../src/db/pool';
import { FakePayoutProvider } from '../../src/modules/ledger/execution';
import { recordPayoutDestination, sandboxBatchPayouts } from '../../src/modules/ledger/execution/bridge';
import { ACCOUNTS } from '../../src/modules/ledger/journals';
import { recordPayoutCycle, recordPayoutSignal, type PayoutSignal } from '../../src/modules/ledger/payouts';
import { calculateWeek } from '../../src/modules/ledger/tiers/close';
import { projectQualification } from '../../src/modules/ledger/tiers/events';
import { apply } from '../../src/modules/ledger/tiers/post';
import { reprice } from '../../src/modules/ledger/tiers/recompute';
import { enableSandboxCommission } from '../../src/modules/payments/commission-snapshot';
import { runDueJobs } from '../../src/platform/jobs';
import { api, drain, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';
import { prepare } from './partial-refunds/fixture';
import type { Work } from './tier-post-worker';

const { people, markets } = SANDBOX_IDS;
const actorId = people.founderA;
const makerId = CATALOG_IDS.makers.a;
const scope = { makerId, marketId: markets.pilot, currency: 'USD' };
const key = { makerId, localStart: '2026-12-07' };
const anchor = '2026-12-16';

describe('P05-20C lost tier posting acknowledgment', () => {
  let sb: Sandbox;
  const tx = <T>(fn: (client: Tx) => Promise<T>) => withTx(sb.deps.pool, fn);
  const rows = async (sql: string, args: unknown[] = []) => (await sb.deps.pool.query(sql, args)).rows;
  const now = () => sb.clock.now();
  const signal = (input: PayoutSignal) => tx(c => recordPayoutSignal(c, scope, input));

  beforeEach(async () => {
    ({ sb } = await freshWorld({ clockIso: '2026-12-08T15:00:00Z' }));
    const origin = new Date('2026-11-02T05:00Z');
    await rows(`INSERT INTO tier_policies(scope_type,scope_id,version,first_threshold,second_threshold,
      effective_at,timezone,immediate_exception,author_id,reason,created_at)
      VALUES('global','global',1,1,2,$1,'America/New_York',false,$2,'restart fixture',$1)`, [origin, actorId]);
    await rows(`INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,
      maker_id,plan,effective_from,recorded_at) VALUES('fixture',gen_random_uuid(),'plan',1,$1,'premium',$2,$2)`,
    [makerId, origin]);
    await tx(c => recordPayoutDestination(c, scope, { provider: 'fake', environment: 'test', account: sb.fake.account,
      destination: 'fake_a', reference: randomUUID(), observedAt: now(), verified: true }));
    await tx(c => recordPayoutCycle(c, scope, { version: 'v1', plan: 'premium', cadence: 'weekly',
      effectiveAt: origin, anchor, cutoffDaysBefore: 0, cutoffTime: '00:00', runTime: '09:00', minimumMinor: 1 }));
  });
  afterEach(async () => { await sb?.app.close(); });

  async function sale(unitPriceMinor: number) {
    const order = await prepare(sb, [{ unitPriceMinor, quantity: 1 }], 0, 0, 0);
    await tx(c => enableSandboxCommission(c, sb.deps, order.orderId));
    await order.complete();
    const [event] = await rows("SELECT id FROM outbox WHERE event_type='order.completed' AND aggregate_id=$1", [order.orderId]);
    await tx(c => projectQualification(c, sb.clock, event.id));
    const [payable] = await rows('SELECT id FROM payables WHERE seller_order_id=$1', [order.orderId]);
    return { ...order, payableId: payable.id as string };
  }

  // Same immutable Finance fixture as P05-11. Only a signed line can post.
  async function authorize(orderId: string, recalculation: string, delta: number, cap = 0): Promise<Work['command']> {
    const [line] = await rows(`SELECT l.id,l.maker_delta_minor,l.replacement_application_id,r.input_version
      FROM correction_lines l JOIN tier_recalculations r ON r.id=l.recalculation_id
      WHERE l.seller_order_id=$1 AND r.id=$2`, [orderId, recalculation]);
    expect(line.maker_delta_minor).toBe(delta);
    const [grant] = await rows("SELECT id FROM role_grants WHERE role='FIN' AND person_id=$1", [actorId]);
    const authorizationId = randomUUID();
    const proof = { ...scope, orderId, inputVersion: line.input_version, grantId: grant.id,
      applicationId: line.replacement_application_id, makerDeltaMinor: delta,
      expiresAt: '2027-01-01T00:00:00.000Z', recourseRef: cap ? randomUUID() : null, offsetLimitMinor: cap };
    await rows(`INSERT INTO audit_events(id,actor_id,actor_kind,action,subject_type,subject_id,market_id,after,at)
      VALUES($1,$2,'person','fixture.tier_authorized','correction_line',$3,$4,$5,$6)`,
    [authorizationId, actorId, line.id, scope.marketId, proof, now()]);
    return { ...scope, actorId, authorizationId, lineId: line.id, inputVersion: line.input_version };
  }

  async function worker(command: Work['command'], stop: boolean) {
    const { APP_ENV, PAYMENT_PROVIDER, RESTORE_FENCE, DATABASE_URL_TEST, TEST_RUN_ID, TEST_OWNER_TOKEN, SystemRoot } = process.env;
    const child = fork(new URL('./tier-post-worker.ts', import.meta.url), [], {
      execArgv: ['--import', 'tsx'], timeout: 25_000, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { APP_ENV, PAYMENT_PROVIDER, RESTORE_FENCE, DATABASE_URL_TEST, TEST_RUN_ID, TEST_OWNER_TOKEN, SystemRoot },
    });
    const messages: unknown[] = [];
    child.on('message', message => messages.push(message));
    const ended = once(child, 'close');
    child.send({ command, at: now().toISOString(), stop } satisfies Work);
    expect(await ended).toEqual([stop ? 73 : 0, null]);
    return messages;
  }

  async function fees() {
    const legs = await rows(`SELECT t.id,t.provider_object_id,t.fee_minor,j.id AS journal,p.id AS posting,p.account,p.amount_minor
      FROM payment_attempts t JOIN journals j ON j.economic_event_key='fee:'||t.id AND j.kind='processing_fee'
      JOIN postings p ON p.journal_id=j.id WHERE t.status='succeeded' ORDER BY t.id,p.account`);
    const expenses = legs.filter(p => p.account === ACCOUNTS.processingExpense);
    expect(expenses).toHaveLength(2);
    for (const leg of expenses) {
      expect((await sb.fake.retrievePayment(leg.provider_object_id)).feeMinor).toBe(leg.fee_minor);
    }
    return legs;
  }
  const postings = () => rows('SELECT correction_line_id,journal_id,adjustment_id FROM correction_postings');
  const settlements = () => rows(`SELECT s.batch_id,s.attempt_id,s.payout_ref,l.payable_id,l.proceeds_minor,l.offset_minor
    FROM payout_settlements s JOIN payout_settlement_lines l USING(batch_id)`);
  const post = (input: Work['command']) => tx(c => apply(c, sb.deps, input));

  async function returnedQualifier(orderId: string, lineId: string) {
    sb.clock.advance(1000);
    expect((await api(sb, people.makerA, 'POST', '/v1/orders/' + orderId + '/missing-items',
      { lineId, eventId: randomUUID(), quantity: 1 })).status).toBe(200);
    await drain(sb);
    const [refund] = await rows(`SELECT e.id FROM outbox e JOIN owed_remedies m ON m.refund_id=e.aggregate_id
      WHERE e.event_type='refund.settled' AND m.seller_order_id=$1`, [orderId]);
    await tx(c => projectQualification(c, sb.clock, refund.id));
    const [change] = await rows(`SELECT id FROM outbox WHERE event_type='qualification.changed'
      AND aggregate_id=$1 AND payload->>'delta'='-1'`, [orderId]);
    return tx(c => reprice(c, key, change.id, sb.clock));
  }

  it('reconciles a committed credit in a fresh process and leaves a later shortfall to Finance', async () => {
    const order = await sale(10000);
    const other = await sale(5000);
    sb.clock.set('2026-12-14T15:00:00Z');
    const week = await tx(c => calculateWeek(c, key, sb.clock));
    const [closed] = await rows("SELECT id FROM outbox WHERE event_type='tier.week_closed' AND aggregate_id=$1", [week.id]);
    const priced = await tx(c => reprice(c, key, closed.id, sb.clock));
    const credit = await authorize(order.orderId, priced.recalculationId, 400);
    const beforeFees = await fees();
    expect(beforeFees).toHaveLength(4);
    expect(beforeFees.every(p => p.fee_minor > 0 && Math.abs(p.amount_minor) === p.fee_minor)).toBe(true);
    const fake = new FakePayoutProvider(sb.fake.account);
    const sends: string[] = [];
    fake.beforeDispatch = async instruction => { sends.push(instruction.operationKey); };
    const payout = sandboxBatchPayouts(sb.deps, fake);
    const tick = async () => {
      sb.clock.advance(300001);
      await runDueJobs(sb.deps, payout.handlers);
    };

    expect(await worker(credit, true)).toEqual([]);
    const posted = await postings();
    expect(posted).toMatchObject([{ correction_line_id: credit.lineId }]);
    const [{ journal_id: journalId, adjustment_id: adjustmentId }] = posted;
    const reply = { created: false, journalId, adjustmentId, makerDeltaMinor: 400, plan: 'premium', state: 'awaiting_next_payout' };
    expect(await worker(credit, false)).toEqual([reply]);
    expect(await postings()).toEqual(posted);
    expect(await rows('SELECT account,owner_id,amount_minor FROM postings WHERE journal_id=$1 ORDER BY account', [journalId]))
      .toEqual([{ account: ACCOUNTS.makerPayable, owner_id: makerId, amount_minor: -400 },
        { account: ACCOUNTS.commissionRevenue, owner_id: null, amount_minor: 400 }]);
    expect(await rows("SELECT * FROM jobs WHERE kind='payout.send'")).toEqual([]);
    expect(await rows('SELECT * FROM payout_execution_commands')).toEqual([]);
    expect(await rows('SELECT * FROM payout_batches')).toEqual([]);
    expect(sends).toEqual([]);

    // Only an explicit Finance command may pay the $84 original plus $4 credit.
    await signal({ kind: 'available', reference: randomUUID(), observedAt: now(), payableId: order.payableId, amountMinor: 8800 });
    sb.clock.set(anchor + 'T06:00Z');
    const batch = await payout.schedule(actorId, scope, anchor);
    expect(batch).toMatchObject({ netMinor: 8800, offsetMinor: 0 });
    const allocationId = batch!.batchId;
    const attemptId = randomUUID();
    const operation = 'payout.send:' + attemptId;
    sb.clock.set(anchor + 'T14:00Z');
    await payout.queue(actorId, { allocationId, attemptId, replaces: null });
    expect(sends).toEqual([]);
    await tick();
    expect(fake.lookup(operation)?.instruction).toMatchObject({ ...scope, amountMinor: 8800 });
    fake.report(operation, { kind: 'paid', id: randomUUID() });
    await tick();
    await payout.reconcile(actorId, attemptId);
    const paid = await settlements();
    expect(paid).toEqual([{ batch_id: allocationId, attempt_id: attemptId, payout_ref: fake.lookup(operation)!.payoutRef,
      payable_id: order.payableId, proceeds_minor: 8800, offset_minor: 0 }]);

    // A post-payment hold must leave the sealed allocation intact. Replaying
    // the original receipt cannot authorize the subsequent clawback.
    await signal({ kind: 'hold', payableId: order.payableId, reference: 'after-paid', observedAt: now(), reason: 'review' });
    expect(await post(credit)).toEqual({ ...reply, state: 'allocated' });
    await payout.reconcile(actorId, attemptId);
    const changed = await returnedQualifier(other.orderId, other.lineId);
    const debit = await authorize(order.orderId, changed.recalculationId, -200);
    for (const otherScope of [{ marketId: markets.london }, { currency: 'GBP' }, { marketId: markets.london, currency: 'GBP' }]) {
      await expect(post({ ...debit, ...otherScope })).rejects.toMatchObject({ code: 'payout_scope_mismatch' });
    }
    const review = { state: 'finance_review', created: false, makerDeltaMinor: -200, adjustmentId: null, journalId: null };
    expect(await post(debit)).toMatchObject(review);
    expect(await rows("SELECT reference,reason FROM economics_reviews WHERE status='open'"))
      .toEqual([{ reference: debit.lineId, reason: 'insufficient_offset' }]);
    // Even complete recourse evidence cannot bypass the new hold.
    expect(await post(await authorize(order.orderId, changed.recalculationId, -200, 200))).toMatchObject(review);
    await tick();
    expect(await postings()).toEqual(posted);
    expect(await rows("SELECT id,economic_event_key FROM journals WHERE kind='tier_correction'"))
      .toEqual([{ id: journalId, economic_event_key: 'tier-correction:' + credit.lineId }]);
    expect(await rows("SELECT id,amount_minor FROM maker_adjustments WHERE reason='tier_correction'"))
      .toEqual([{ id: adjustmentId, amount_minor: 400 }]);
    expect(await rows("SELECT subject_id FROM audit_events WHERE action='tier.posted'")).toEqual([{ subject_id: credit.lineId }]);
    expect(await fees()).toEqual(beforeFees);
    expect(await settlements()).toEqual(paid);
    expect(await rows("SELECT seller_order_id FROM journals WHERE kind='payout_paid'")).toEqual([{ seller_order_id: order.orderId }]);
    expect(await rows("SELECT event->>'kind' AS kind FROM payout_recovery_events")).toEqual([{ kind: 'paid' }]);
    expect(await rows('SELECT market_id,currency,amount_minor FROM payout_executions'))
      .toEqual([{ market_id: scope.marketId, currency: 'USD', amount_minor: 8800 }]);
    expect(await rows('SELECT allocation_id,attempt_id FROM payout_execution_commands'))
      .toEqual([{ allocation_id: allocationId, attempt_id: attemptId }]);
    expect(sends).toEqual([operation]);
  }, 75_000);
});
