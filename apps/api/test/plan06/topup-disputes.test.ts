import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Tx, withTx } from '../../src/db/pool';
import { FakePayoutProvider, type PayoutCommand } from '../../src/modules/ledger/execution';
import { recordPayoutDestination, sandboxBatchPayouts } from '../../src/modules/ledger/execution/bridge';
import { ACCOUNTS, postJournal } from '../../src/modules/ledger/journals';
import { inspectPayout, recordPayoutCycle, recordPayoutSignal } from '../../src/modules/ledger/payouts';
import { payoutCaptures } from '../../src/modules/ledger/payouts/eligibility';
import { subscriptionResiduals } from '../../src/modules/ledger/payouts/subscription-earnings';
import { eventSchema } from '../../src/modules/ledger/recovery/replay';
import { subscriptionOfferCommand } from '../../src/modules/markets/subscription-offers';
import { subscriptionQuote } from '../../src/modules/markets/subscription-quotes';
import {
  acceptSubscriptionQuote, collectRenewalEarnings, confirmSubscriptionFunding, enrollSubscription,
  materializeRenewal, previewSubscriptionFunding,
} from '../../src/modules/payments/subscriptions';
import { runDueJobs } from '../../src/platform/jobs';
import { api, drain, placeConfirmedOrder, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const { makerA, buyer1, founderA, founderB } = SANDBOX_IDS.people;
const marketId = SANDBOX_IDS.markets.pilot;
const makerId = C.makers.a;
const scope = { makerId, marketId, currency: 'USD' };
const jan = '2027-01-01T05:00:00Z';
const feb = '2027-02-01T05:00:00Z';
const runDate = '2027-02-01';
const policy = { agreementVersion: 'v1', quote: { taxBps: 0, ttlMs: 300_000, version: 'test' } };
let sb: Sandbox;
let fake: FakePayoutProvider;
const tx = <T>(fn: (c: Tx) => Promise<T>) => withTx(sb.deps.pool, fn);
const earnings = () => tx(c => subscriptionResiduals(c, scope, sb.clock, sb.fake.account));
const finance = () => sandboxBatchPayouts(sb.deps, fake);
const reserve = () => finance().schedule(founderA, scope, runDate);
const tick = async () => {
  sb.clock.advance(300_001);
  await runDueJobs(sb.deps, finance().handlers);
};

async function enroll() {
  const { clock } = sb;
  await sb.deps.pool.query("INSERT INTO role_grants(person_id,role,granted_at) VALUES ($1,'ADM',$2)", [founderA, jan]);
  const offer = { marketId, makerId: null, offerRef: randomUUID(), reason: 'synthetic' };
  const until = '2028-01-01T05:00:00Z';
  const terms = { opensAt: jan, endsAt: until, qualifiesFrom: jan, qualifiesUntil: until,
    currency: 'USD', regularMinor: 2999, kind: 'paid', introMinor: 1999, introMonths: 3 };
  for (const action of ['draft', 'approve', 'publish']) {
    await tx(c => subscriptionOfferCommand(c, action === 'draft' ? founderA : founderB, clock,
      randomUUID(), { ...offer, action, ...(action === 'draft' ? { terms, expectedVersion: 0 } : { expectedVersion: 1 }) }));
  }
  const quote = await tx(c => subscriptionQuote(c, makerA, clock, policy.quote, randomUUID()));
  const receipt = await tx(c => acceptSubscriptionQuote(c, makerA, clock, policy, randomUUID(), {
    quote, agreementVersion: policy.agreementVersion, route: 'website', accepted: true,
  }));
  const { agreementId } = await enrollSubscription(sb.deps.pool, makerA, clock, policy, randomUUID(), { acceptanceId: receipt.id }, {
    mode: 'fake', charge: async r => ({ ...r, outcome: 'settled', evidenceRef: randomUUID(), decidedAt: r.startedAt }),
  });
  const preview = await tx(c => previewSubscriptionFunding(c, makerA, clock, policy,
    { agreementId, action: 'future', route: 'earnings' }));
  await tx(c => confirmSubscriptionFunding(c, makerA, clock, policy, randomUUID(), { preview, accepted: true }));
  return agreementId;
}

async function sale(increases = 0) {
  sb.clock.advance(3_600_000);
  const orderId = await placeConfirmedOrder(sb, buyer1, {
    makerId, makerPersonId: makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908,
  });
  const base = '/v1/orders/' + orderId;
  for (let expectedVersion = 1; expectedVersion <= increases; expectedVersion++) {
    sb.clock.advance(1);
    const { body: { changeId } } = await api(sb, buyer1, 'POST', base + '/changes', { expectedVersion, note: 'Synthetic' });
    const { body: { revisionId, version } } = await api(sb, makerA, 'POST', base + '/revisions',
      { expectedVersion, changeId, deltaMinor: 300 });
    for (const actor of [buyer1, makerA]) {
      expect((await api(sb, actor, 'POST', base + '/revisions/' + revisionId + '/votes',
        { expectedVersion: version, decision: 'approve' })).status).toBe(200);
    }
    await drain(sb);
    expect((await sb.deps.pool.query('SELECT state FROM order_revisions WHERE id=$1', [revisionId])).rows)
      .toEqual([{ state: 'activated' }]);
  }
  const { body: { code } } = await api(sb, buyer1, 'GET', base + '/handoff-code');
  expect((await api(sb, makerA, 'POST', base + '/handoffs/code', { code })).status).toBe(200);
  const { rows: [sale] } = await sb.deps.pool.query<{ id: string; amount: number }>(`
    SELECT p.id, p.amount_minor+coalesce(sum(a.amount_minor),0) AS amount
    FROM payables p LEFT JOIN maker_adjustments a ON a.seller_order_id=p.seller_order_id
    WHERE p.seller_order_id=$1 AND p.status='earned' GROUP BY p.id`, [orderId]);
  const { rows: attempts } = await sb.deps.pool.query<{ id: string; ref: string; amount: number; kind: string }>(`
    SELECT a.id, a.provider_object_id AS ref, a.amount_minor AS amount, j.kind
    FROM payment_attempts a JOIN journals j ON j.economic_event_key='capture:'||a.id AND j.provider_ref=a.provider_object_id
    WHERE a.seller_order_id=$1 AND a.status='succeeded' AND a.provider_account=$2 ORDER BY a.attempt_no`, [orderId, sb.fake.account]);
  expect(attempts).toMatchObject([{ amount: 1908, kind: 'capture' },
    ...Array.from({ length: increases }, () => ({ amount: 300, kind: 'revision_topup' }))]);
  await tx(c => recordPayoutSignal(c, scope, { kind: 'available', payableId: sale.id, reference: randomUUID(),
    observedAt: sb.clock.now(), amountMinor: sale.amount }));
  return { orderId, payableId: sale.id, amount: sale.amount, original: attempts[0], extra: attempts.slice(1) };
}

// Recovery currently imports only the original capture. Insert synthetic facts
// on the real extra attempt without changing that API or the order's postings.
function dispute(attemptId: string) {
  const disputeRef = randomUUID();
  return async (fact: 'dispute' | 'debit' | 'credit' | 'won' | 'lost', client?: Tx) => {
    const write = async (c: Tx) => {
      const { rows: [{ seller_order_id: orderId }] } = await c.query(
        'SELECT seller_order_id FROM payment_attempts WHERE id=$1 FOR UPDATE', [attemptId]);
      const now = sb.clock.now();
      const id = randomUUID();
      const base = { id, disputeRef, actor: founderA };
      const evidenceRef = randomUUID();
      const event = eventSchema.parse(fact === 'dispute'
        ? { ...base, kind: fact, amountMinor: 300, deadline: '2027-02-15T05:00:00Z', reason: 'test', evidenceRef }
        : fact === 'debit' || fact === 'credit'
          ? { ...base, kind: 'balance', type: fact, amountMinor: 300, balanceRef: evidenceRef }
          : { ...base, kind: 'decision', outcome: fact, evidenceRef, replaces: null });
      let journalId = null;
      if (event.kind === 'balance') {
        const amountMinor = fact === 'debit' ? 300 : -300;
        ({ journalId } = await postJournal(c, { sellerOrderId: orderId, currency: 'USD', now, providerRef: event.balanceRef,
          kind: 'dispute_' + fact, economicEventKey: 'dispute-balance:' + event.balanceRef, postings: [
            { account: 'asset:disputed_funds', amountMinor }, { account: ACCOUNTS.processorClearing, amountMinor: -amountMinor },
          ] }));
      }
      await c.query(`INSERT INTO payout_recovery_events(event_id,payment_attempt_id,seller_order_id,currency,actor_id,
        recorded_at,event,proof,journal_id) VALUES ($1,$2,$3,'USD',$4,$5,$6,'{}',$7)`,
      [id, attemptId, orderId, founderA, now, event, journalId]);
    };
    return client ? write(client) : tx(write);
  };
}

async function freeze() {
  const changed = await sale(1);
  sb.clock.set(feb);
  const batch = await reserve();
  expect(batch).toMatchObject({ netMinor: 1750 });
  sb.clock.set('2027-02-01T14:00:00Z');
  const command: PayoutCommand = { allocationId: batch!.batchId, attemptId: randomUUID(), replaces: null };
  return { changed, batch, command };
}

describe('P06-12V · disputes on extra payments', () => {
  beforeEach(async () => {
    ({ sb } = await freshWorld({ clockIso: jan }));
    await setupPayment(sb, buyer1);
    fake = new FakePayoutProvider(sb.fake.account);
    await tx(c => recordPayoutDestination(c, scope, { provider: 'fake', environment: 'test', account: sb.fake.account,
      destination: 'fake_a', reference: randomUUID(), observedAt: sb.clock.now(), verified: true }));
    await tx(c => recordPayoutCycle(c, scope, { version: 'weekly1', plan: 'premium', cadence: 'weekly', anchor: runDate,
      effectiveAt: new Date(jan), cutoffDaysBefore: 1, cutoffTime: '00:00', runTime: '09:00', minimumMinor: 1 }));
  });
  afterEach(async () => { await sb.app.close(); });

  it('honors a dispute committed while renewal waits and reserves only the other whole sale', async () => {
    const agreementId = await enroll();
    const changed = await sale(1);
    const first = await sale();
    const second = await sale();
    const whole = await sale();
    sb.clock.set(feb);
    const bill = await tx(c => materializeRenewal(c, agreementId, new Date(feb), sb.clock, policy));
    if (bill.status !== 'issued') throw Error(bill.status);
    const collect = () => tx(c => collectRenewalEarnings(c, bill.invoiceId, sb.clock, policy, sb.fake.account));
    expect(await earnings()).toMatchObject({ eligibleMinor: 6048 });
    const db = sb.deps.pool;
    const writer = await db.connect();
    try {
      await writer.query('BEGIN');
      await dispute(changed.extra[0].id)('dispute', writer);
      const { rows: [{ pid }] } = await writer.query('SELECT pg_backend_pid() AS pid');
      const pending = collect();
      await vi.waitFor(async () => {
        expect((await db.query(`SELECT FROM pg_stat_activity
          WHERE $1=ANY(pg_blocking_pids(pid)) AND query ILIKE '%payment_attempts%'`, [pid])).rowCount).toBe(1);
      }, { timeout: 5000 });
      await writer.query('COMMIT');
      const receipt = await pending;
      expect(receipt).toMatchObject({ status: 'settled', eligibleMinor: 4536, remainingMinor: 2537,
        portions: [{ payableId: first.payableId, amountMinor: 1512 }, { payableId: second.payableId, amountMinor: 487 }] });
      expect(await collect()).toEqual(receipt);
    } finally { await writer.query('ROLLBACK'); writer.release(); }
    const batch = await reserve();
    expect(batch).toMatchObject({ netMinor: 1512 });
    expect(await reserve()).toEqual(batch);
    expect((await db.query('SELECT payable_id,adjustment_id FROM payout_items')).rows)
      .toEqual([{ payable_id: whole.payableId, adjustment_id: null }]);
    expect(await earnings()).toMatchObject({ eligibleMinor: 1025, portions: [{ payableId: second.payableId }] });
  });

  it('checks every extra charge and requires both a win and return of the principal', async () => {
    const changed = await sale(2);
    const other = await sale();
    sb.clock.set(feb);
    const first = dispute(changed.extra[0].id);
    const second = dispute(changed.extra[1].id);
    const check = async (blocked: boolean) => {
      const read = (account: string) => tx(c => payoutCaptures(c, scope, [changed.orderId], account));
      expect(await read(sb.fake.account)).toEqual([{ orderId: changed.orderId, paymentAttemptId: changed.original.id,
        chargeRef: changed.original.ref, blocked }]);
      expect(await read('other_fake_account')).toEqual([]);
      for (const account of [sb.fake.account, null]) {
        const view = await tx(c => inspectPayout(c, scope, runDate, () => sb.clock.now(), account));
        expect(view).toMatchObject({ requiresReview: false, availableMinor: other.amount + (blocked ? 0 : changed.amount) });
        expect(view.lines.find(l => l.orderId === changed.orderId)?.state).toBe(blocked ? 'held' : 'available');
        expect(view.adjustments).toHaveLength(blocked ? 0 : 2);
      }
      expect(await earnings()).toMatchObject({ eligibleMinor: blocked ? 1512 : 3024 });
    };
    await check(false);
    await second('dispute');
    await check(true);
    await second('debit');
    await second('won');
    await check(true);
    await second('credit');
    await check(false);
    await first('dispute');
    await first('lost');
    await check(true);
    expect(await reserve()).toMatchObject({ netMinor: other.amount });
  });

  it('retains the exact frozen batch but blocks a new command during a dispute', async () => {
    const { changed, batch, command } = await freeze();
    const record = dispute(changed.extra[0].id);
    await record('dispute');
    expect(await reserve()).toEqual(batch);
    await expect(finance().queue(founderA, command)).rejects.toThrow('Payout source held or unavailable');
    expect((await sb.deps.pool.query('SELECT 1 FROM payout_execution_commands')).rows).toEqual([]);
    await record('won');
    const key = await finance().queue(founderA, command);
    await tick();
    expect(fake.lookup(key)?.instruction).toMatchObject({ ...command, amountMinor: 1750 });
  });

  it.each([false, true])('stops a queued send if the extra charge becomes disputed, retry=%s', async retry => {
    const { changed, command } = await freeze();
    let send = command;
    if (retry) {
      const key = await finance().queue(founderA, command);
      await tick();
      expect(fake.lookup(key)?.instruction.amountMinor).toBe(1750);
      fake.report(key, { id: 'failed', kind: 'failed' });
      fake.report(key, { id: 'returned', kind: 'returned', currency: 'USD', amountMinor: 1750, balanceRef: 'returned_a' });
      fake.report(key, { id: 'verified', kind: 'destinationVerified', destination: 'fake_a' });
      await finance().reconcile(founderA, command.attemptId);
      send = { ...command, replaces: command.attemptId, attemptId: randomUUID() };
    }
    const key = await finance().queue(founderA, send);
    const record = dispute(changed.extra[0].id);
    fake.beforeDispatch = vi.fn(() => record('dispute'));
    await tick();
    expect(fake.beforeDispatch).toHaveBeenCalledOnce();
    expect(fake.lookup(key)).toBeUndefined();
    expect((await sb.deps.pool.query('SELECT 1 FROM payout_execution_events WHERE attempt_id=$1', [send.attemptId])).rows)
      .toEqual([]);
    expect((await sb.deps.pool.query('SELECT net_minor FROM payout_batches')).rows).toEqual([{ net_minor: 1750 }]);
  });

  it('reconciles an already sent payout once using the original capture despite a later dispute', async () => {
    const { changed, command } = await freeze();
    const key = await finance().queue(founderA, command);
    fake.loseNextResponse = true;
    await tick();
    const sent = fake.lookup(key)!;
    expect(sent.instruction.amountMinor).toBe(1750);
    await dispute(changed.extra[0].id)('dispute');
    fake.report(key, { id: 'settled', kind: 'paid' });
    await finance().reconcile(founderA, command.attemptId);
    await finance().reconcile(founderA, command.attemptId);
    const db = sb.deps.pool;
    expect((await db.query('SELECT attempt_id,payout_ref FROM payout_settlements')).rows)
      .toEqual([{ attempt_id: command.attemptId, payout_ref: sent.payoutRef }]);
    expect((await db.query("SELECT payment_attempt_id FROM payout_recovery_events WHERE event->>'kind'='paid'")).rows)
      .toEqual([{ payment_attempt_id: changed.original.id }]);
    expect((await db.query("SELECT 1 FROM payout_execution_events WHERE event->>'kind'='sent'")).rows).toHaveLength(1);
  });

  describe('P06-12Y · current recovery evidence', () => {
    // Synthetic append-only observations on real sandbox charges. The clock
    // can be earlier than the latest provider observation at read time.
    const preview = () => tx(c => inspectPayout(c, scope, runDate, () => sb.clock.now(), sb.fake.account));
    async function futureWin(attemptId: string) {
      const record = dispute(attemptId);
      await record('dispute');
      sb.clock.advance(1);
      await record('won');
      sb.clock.advance(-1);
    }

    it.each(['original', 'first extra', 'second extra'])('holds the %s until the win is due', async which => {
      const changed = await sale(2);
      sb.clock.set(feb);
      const charge = which === 'original' ? changed.original : changed.extra[which === 'first extra' ? 0 : 1];
      await futureWin(charge.id);
      expect(await preview()).toMatchObject({ availableMinor: 0, adjustments: [],
        lines: [{ orderId: changed.orderId, state: 'held' }] });
      expect(await earnings()).toMatchObject({ eligibleMinor: 0, portions: [] });
      expect(await reserve()).toBeNull();
      sb.clock.advance(1);
      expect(await preview()).toMatchObject({ availableMinor: changed.amount, requiresReview: false });
      expect(await earnings()).toMatchObject({ eligibleMinor: 1512 });
      expect(await reserve()).toMatchObject({ netMinor: changed.amount });
    });

    it.each(['original', 'extra'])('collects renewal earnings only after a due win on the %s', async which => {
      const agreement = await enroll();
      const changed = await sale(1);
      const other = await sale();
      sb.clock.set(feb);
      const bill = await tx(c => materializeRenewal(c, agreement, new Date(feb), sb.clock, policy));
      if (bill.status !== 'issued') throw Error(bill.status);
      const collect = () => tx(c => collectRenewalEarnings(c, bill.invoiceId, sb.clock, policy, sb.fake.account));
      await futureWin((which === 'original' ? changed.original : changed.extra[0]).id);
      expect(await collect()).toMatchObject({ status: 'short', eligibleMinor: other.amount, shortfallMinor: 487 });
      expect((await sb.deps.pool.query('SELECT 1 FROM subscription_allocations')).rows).toEqual([]);
      sb.clock.advance(1);
      const receipt = await collect();
      expect(receipt).toMatchObject({ status: 'settled', eligibleMinor: 3024, remainingMinor: 1025 });
      expect(await collect()).toEqual(receipt);
    });

    it.each(['original', 'extra'])('holds an inverted %s decision and keeps the other sale available', async which => {
      const changed = await sale(1);
      const other = await sale();
      sb.clock.set(feb);
      const record = dispute((which === 'original' ? changed.original : changed.extra[0]).id);
      sb.clock.advance(1);
      await record('dispute');
      sb.clock.advance(-1);
      await record('won');
      sb.clock.advance(2);
      expect(await earnings()).toMatchObject({ eligibleMinor: other.amount, portions: [{ payableId: other.payableId }] });
      expect(await reserve()).toMatchObject({ netMinor: other.amount });
      expect((await sb.deps.pool.query('SELECT payable_id FROM payout_items')).rows)
        .toEqual([{ payable_id: other.payableId }]);
    });

    it('rechecks the time of a return committed during a reservation wait', async () => {
      const changed = await sale(1);
      sb.clock.set(feb);
      const record = dispute(changed.extra[0].id);
      await record('dispute');
      await record('debit');
      await record('won');
      const db = sb.deps.pool;
      const writer = await db.connect();
      try {
        await writer.query('BEGIN');
        sb.clock.advance(1);
        await record('credit', writer);
        sb.clock.advance(-1);
        const { rows: [{ pid }] } = await writer.query('SELECT pg_backend_pid() AS pid');
        const pending = reserve();
        // The balance journal holds a reference to the sale. Scheduling
        // waits on seller_orders before it can lock the payment attempts.
        await vi.waitFor(async () => {
          expect((await db.query(`SELECT FROM pg_stat_activity
            WHERE $1=ANY(pg_blocking_pids(pid)) AND query ILIKE '%seller_orders%'`, [pid])).rowCount).toBe(1);
        }, { timeout: 5000 });
        await writer.query('COMMIT');
        expect(await pending).toBeNull();
        sb.clock.advance(1);
        expect(await reserve()).toMatchObject({ netMinor: changed.amount });
      } finally { await writer.query('ROLLBACK'); writer.release(); }
    });

    it.each(['original', 'extra'])('blocks queue until the %s win is due without resizing a batch', async which => {
      const { changed, batch, command } = await freeze();
      await futureWin((which === 'original' ? changed.original : changed.extra[0]).id);
      expect(await reserve()).toEqual(batch);
      await expect(finance().queue(founderA, command)).rejects.toThrow('Payout source held or unavailable');
      expect((await sb.deps.pool.query('SELECT 1 FROM payout_execution_commands')).rows).toEqual([]);
      sb.clock.advance(1);
      const key = await finance().queue(founderA, command);
      expect(fake.lookup(key)).toBeUndefined();
      expect(await reserve()).toEqual(batch);
    });

    it('checks again before the fake send when an extra win is still in the future', async () => {
      const { changed, command } = await freeze();
      const key = await finance().queue(founderA, command);
      fake.beforeDispatch = vi.fn(() => futureWin(changed.extra[0].id));
      await tick();
      expect(fake.beforeDispatch).toHaveBeenCalledOnce();
      expect(fake.lookup(key)).toBeUndefined();
      expect((await sb.deps.pool.query('SELECT 1 FROM payout_execution_events')).rows).toEqual([]);
    });

    it('still reconciles an already sent batch once during a future-dated win', async () => {
      const { changed, command } = await freeze();
      const key = await finance().queue(founderA, command);
      fake.loseNextResponse = true;
      await tick();
      const sent = fake.lookup(key)!;
      await futureWin(changed.extra[0].id);
      fake.report(key, { id: 'settled', kind: 'paid' });
      await finance().reconcile(founderA, command.attemptId);
      await finance().reconcile(founderA, command.attemptId);
      expect((await sb.deps.pool.query('SELECT attempt_id,payout_ref FROM payout_settlements')).rows)
        .toEqual([{ attempt_id: command.attemptId, payout_ref: sent.payoutRef }]);
    });
  });
});
