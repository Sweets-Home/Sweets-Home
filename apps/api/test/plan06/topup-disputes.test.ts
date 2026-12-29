import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Tx, withTx } from '../../src/db/pool';
import { FakePayoutProvider, type PayoutCommand } from '../../src/modules/ledger/execution';
import { recordPayoutDestination, sandboxBatchPayouts } from '../../src/modules/ledger/execution/bridge';
import { ACCOUNTS, postJournal } from '../../src/modules/ledger/journals';
import * as ledger from '../../src/modules/ledger/journals';
import { postRefundSettlement } from '../../src/modules/ledger/postings';
import { inspectPayout, recordPayoutCycle, recordPayoutSignal } from '../../src/modules/ledger/payouts';
import { payoutCaptures } from '../../src/modules/ledger/payouts/eligibility';
import { subscriptionResiduals } from '../../src/modules/ledger/payouts/subscription-earnings';
import { eventSchema } from '../../src/modules/ledger/recovery/replay';
import { applyRecovery, readRecovery, reserveOffset, type RecoveryEvent, type RecoveryScope } from '../../src/modules/ledger/recovery';
import { requestRefund } from '../../src/modules/payments/refunds';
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

// Exercise the hold reader independently of the Finance import below.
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

  describe('P06-12X · Finance import on an activated extra charge', () => {
    type Sale = Awaited<ReturnType<typeof sale>>;
    const source = (sale: Sale, attempt = sale.extra[0]): RecoveryScope => ({
      ...scope, sellerOrderId: sale.orderId, account: sb.fake.account, paymentAttemptId: attempt.id, chargeRef: attempt.ref,
    });
    const now = () => sb.clock.now();
    const read = (s: RecoveryScope, actor = founderA as string) => tx(c => readRecovery(c, s, actor, now));
    const apply = (s: RecoveryScope, event: RecoveryEvent) => tx(c => applyRecovery(c, s, event, now));
    function facts() {
      const base = { actor: founderA, disputeRef: randomUUID() };
      const open = { ...base, kind: 'dispute' as const, id: randomUUID(), amountMinor: 300,
        deadline: '2027-02-15T05:00:00Z', reason: 'synthetic', evidenceRef: randomUUID() };
      const movement = (type: 'debit' | 'credit') => ({ ...base, kind: 'balance' as const, type,
        id: randomUUID(), balanceRef: randomUUID(), amountMinor: 300 });
      const decision = (outcome: 'won' | 'lost') => ({ ...base, kind: 'decision' as const, outcome,
        id: randomUUID(), evidenceRef: randomUUID(), replaces: null });
      return { open, debit: movement('debit'), credit: movement('credit'), won: decision('won'), lost: decision('lost') };
    }

    describe('P06-12X · charge and dispute chronology', () => {
      it('requires refund reservation after or at charge resolution even with a later receipt', async () => {
        const changed = await sale(1);
        const charge = source(changed);
        sb.clock.advance(10);
        await tx(async c => {
          const { rows: [{ resolved_at: at }] } = await c.query('SELECT resolved_at FROM payment_attempts WHERE id=$1',
            [charge.paymentAttemptId]);
          const time = (ms: number) => new Date(+at + ms);
          for (const [reserved, paid] of [[-1, -1], [-1, 1], [0, 0], [1, 2]]) {
            await c.query('SAVEPOINT refund');
            const { refundId } = await requestRefund(c, { remedyKey: randomUUID(), sellerOrderId: changed.orderId,
              attemptId: charge.paymentAttemptId, amountMinor: 80, currency: 'USD', reason: 'manual_refund', now: time(reserved) });
            const providerRef = randomUUID();
            const settled = time(paid);
            const { rows: [{ reservation_id: reservation }] } = await c.query(`
              UPDATE refunds SET status='settled',provider_object_id=$2,dispatched_at=$3,settled_at=$3,updated_at=$3
              WHERE id=$1 RETURNING reservation_id`, [refundId, providerRef, settled]);
            await c.query('UPDATE refund_reservations SET settled_at=$2 WHERE id=$1', [reservation, settled]);
            await postRefundSettlement(c, { sellerOrderId: changed.orderId, refundId: reservation,
              amountMinor: 80, currency: 'USD', providerRef, now: settled });
            await c.query('SET CONSTRAINTS ALL IMMEDIATE');
            const { open } = facts();
            if (reserved < 0) {
              await expect.soft(readRecovery(c, charge, founderA, now)).rejects.toThrow('Incomplete refund settlement evidence');
              await expect.soft(applyRecovery(c, charge, open, now)).rejects.toThrow('Incomplete refund settlement evidence');
            } else {
              expect(await applyRecovery(c, charge, open, now)).toMatchObject({ created: true });
              expect(await readRecovery(c, charge, founderA, now)).toMatchObject({ priorNetMinor: 220,
                disputes: [{ overlapMinor: 80, refundProof: [{ refundId, amountMinor: 80 }] }] });
            }
            await c.query('ROLLBACK TO SAVEPOINT refund');
          }
        });
      });

      it('keeps the hold when a win predates the opening, then accepts equal and increasing times', async () => {
        const changed = await sale(1);
        const charge = source(changed);
        const { open, won, debit, credit } = facts();
        sb.clock.advance(2);
        expect(await apply(charge, open)).toMatchObject({ created: true });
        sb.clock.advance(-1);
        await expect.soft(read(charge)).rejects.toThrow('Invalid extra charge dispute chronology');
        await expect.soft(apply(charge, open)).rejects.toThrow('Invalid extra charge dispute chronology');
        await expect.soft(apply(charge, won)).rejects.toThrow('Invalid extra charge dispute chronology');
        const held = async () => (await tx(c => payoutCaptures(c, scope, [changed.orderId], sb.fake.account)))[0].blocked;
        expect.soft(await held()).toBe(true);
        sb.clock.advance(1);
        expect.soft((await read(charge)).history).toHaveLength(1);
        expect(await apply(charge, open)).toMatchObject({ created: false });
        await apply(charge, debit);
        expect.soft(await apply(charge, won)).toMatchObject({ created: true });
        expect(await held()).toBe(true);
        sb.clock.advance(1);
        await apply(charge, credit);
        expect(await held()).toBe(false);
        expect(await read(charge)).toMatchObject({ disputes: [{ outcome: 'won', unreconciledMinor: 0 }] });
      });

      it('checks every stored observation to PostgreSQL precision before reads, replay or append', async () => {
        const changed = await sale(1);
        const charge = source(changed);
        await tx(async c => {
          const { rows: [{ completed_at: at }] } = await c.query('SELECT completed_at FROM seller_orders WHERE id=$1',
            [changed.orderId]);
          const asOf = () => new Date(+at + 1);
          for (const offsets of [[-1, 0], [0, 1001], [2, 1, 3], [0, 1, 1, 1000]]) {
            await c.query('SAVEPOINT history');
            const { open, won } = facts();
            for (const [i, micros] of offsets.entries()) {
              const event = i ? facts().open : open;
              await c.query(`INSERT INTO payout_recovery_events
                (event_id,payment_attempt_id,seller_order_id,currency,actor_id,recorded_at,event,proof)
                SELECT $1,$2,id,currency,$3,completed_at+$4*interval '1 microsecond',$5,'{"refundProof":[]}'
                FROM seller_orders WHERE id=$6`, [event.id, charge.paymentAttemptId, founderA, micros, event, changed.orderId]);
            }
            await c.query('SET CONSTRAINTS ALL IMMEDIATE');
            const readHistory = () => readRecovery(c, charge, founderA, asOf);
            const retry = () => applyRecovery(c, charge, open, asOf);
            const decide = () => applyRecovery(c, charge, won, asOf);
            if (offsets.length === 4) {
              expect((await readHistory()).history).toHaveLength(4);
              expect(await retry()).toMatchObject({ created: false });
              expect(await decide()).toMatchObject({ created: true });
            } else {
              for (const action of [readHistory, retry, decide]) {
                await expect.soft(action()).rejects.toThrow('Invalid extra charge dispute chronology');
              }
            }
            await c.query('ROLLBACK TO SAVEPOINT history');
          }
        });
      });
    });

    it('keeps both attempts independent and requires the recorded win and return of principal', async () => {
      const changed = await sale(2);
      const other = await sale();
      sb.clock.set(feb);
      const first = source(changed);
      const second = source(changed, changed.extra[1]);
      const a = facts(), b = facts();
      await expect(apply(second, { ...b.open, amountMinor: 301 })).rejects.toThrow('Duplicate or oversized dispute');
      expect(await apply(second, b.open)).toEqual({ created: true, journalId: null });
      expect(await earnings()).toMatchObject({ eligibleMinor: 1512 });
      expect(await apply(second, b.open)).toEqual({ created: false, journalId: null });
      await expect(apply(second, { ...b.open, reason: 'other' })).rejects.toThrow('Event identity conflict');
      await expect(apply(first, b.debit)).rejects.toThrow('Unknown dispute');
      const entries = await Promise.all([apply(second, b.debit), apply(second, b.debit)]);
      expect(entries.map(e => e.created).sort()).toEqual([false, true]);
      expect(entries[0].journalId).toBeTruthy();
      expect(entries[1].journalId).toBe(entries[0].journalId);
      await apply(second, b.won);
      expect(await read(second)).toMatchObject({ priorNetMinor: 300, disputes: [{ outcome: 'won', unreconciledMinor: 300 }] });
      expect(await earnings()).toMatchObject({ eligibleMinor: 1512 });
      await apply(second, b.credit);
      expect(await read(second)).toMatchObject({ disputes: [{ outcome: 'won', debitMinor: 300, creditMinor: 300, unreconciledMinor: 0 }] });
      expect(await earnings()).toMatchObject({ eligibleMinor: 3024 });
      await apply(first, a.open);
      await apply(first, a.debit);
      expect((await apply(first, a.lost)).journalId).toBeTruthy();
      expect(await read(first)).toMatchObject({ priorNetMinor: 300, disputes: [{ outcome: 'lost', unreconciledMinor: 0 }] });
      expect(await read(source(changed, changed.original))).toMatchObject({ priorNetMinor: 1908, history: [], disputes: [] });
      expect(await reserve()).toMatchObject({ netMinor: other.amount });
      expect((await sb.deps.pool.query('SELECT payable_id FROM payout_items')).rows).toEqual([{ payable_id: other.payableId }]);
    });

    it('counts only refunds settled on that exact charge, including overlap', async () => {
      const changed = await sale(2);
      const refund = (attemptId: string, amountMinor: number) => tx(c => requestRefund(c, {
        sellerOrderId: changed.orderId, attemptId, amountMinor, remedyKey: randomUUID(),
        currency: 'USD', reason: 'manual_refund', now: now(),
      }));
      const original = await refund(changed.original.id, 35);
      const extra = await refund(changed.extra[0].id, 80);
      await drain(sb);
      const charge = source(changed);
      const { open } = facts();
      await apply(charge, open);
      const proof = { refundId: extra.refundId, amountMinor: 80, settlementJournalId: expect.any(String) };
      expect(await read(charge)).toMatchObject({ priorNetMinor: 220, refunds: [proof],
        disputes: [{ overlapMinor: 80, refundProof: [proof] }] });
      expect(await read(source(changed, changed.extra[1]))).toMatchObject({ priorNetMinor: 300, refunds: [], disputes: [] });
      expect(await read(source(changed, changed.original))).toMatchObject({ priorNetMinor: 1873, disputes: [],
        refunds: [{ refundId: original.refundId, amountMinor: 35 }] });
      await expect(refund(changed.extra[0].id, 1)).rejects.toThrow(/dispute/);
    });

    it('reads a committed import after a renewal waits on the changed order', async () => {
      const agreement = await enroll();
      const changed = await sale(1);
      const first = await sale(), second = await sale();
      sb.clock.set(feb);
      const bill = await tx(c => materializeRenewal(c, agreement, new Date(feb), sb.clock, policy));
      if (bill.status !== 'issued') throw Error(bill.status);
      const db = sb.deps.pool;
      const writer = await db.connect();
      try {
        await writer.query('BEGIN');
        expect(await applyRecovery(writer, source(changed), facts().open, now)).toMatchObject({ created: true });
        const { rows: [{ pid }] } = await writer.query('SELECT pg_backend_pid() AS pid');
        const pending = tx(c => collectRenewalEarnings(c, bill.invoiceId, sb.clock, policy, sb.fake.account));
        await vi.waitFor(async () => {
          expect((await db.query(`SELECT FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))
            AND query ILIKE '%seller_orders%'`, [pid])).rowCount).toBe(1);
        }, { timeout: 5000 });
        await writer.query('COMMIT');
        expect(await pending).toMatchObject({ status: 'settled', eligibleMinor: 3024, remainingMinor: 1025,
          portions: [{ payableId: first.payableId, amountMinor: 1512 }, { payableId: second.payableId, amountMinor: 487 }] });
      } finally { await writer.query('ROLLBACK'); writer.release(); }
      expect(await reserve()).toBeNull();
    });

    it('holds new commands but reconciles a sent batch on the original charge once', async () => {
      const { changed, batch, command } = await freeze();
      const charge = source(changed);
      const a = facts();
      await apply(charge, a.open);
      await expect(finance().queue(founderA, command)).rejects.toThrow('Payout source held or unavailable');
      expect(await reserve()).toEqual(batch);
      await apply(charge, a.won);
      const key = await finance().queue(founderA, command);
      fake.loseNextResponse = true;
      await tick();
      expect(fake.lookup(key)?.instruction.amountMinor).toBe(1750);
      await apply(charge, facts().open);
      fake.report(key, { id: 'settled', kind: 'paid' });
      await finance().reconcile(founderA, command.attemptId);
      await finance().reconcile(founderA, command.attemptId);
      expect(await read(charge)).toMatchObject({ paidMinor: 0, disputes: [{ outcome: 'won' }, { outcome: null }] });
      expect(await read(source(changed, changed.original))).toMatchObject({ paidMinor: 1750, disputes: [],
        history: [{ event: { kind: 'paid', payableId: changed.payableId } }] });
    });

    it('blocks other commands, stale or unauthorized callers and mismatched scope even for replay', async () => {
      const changed = await sale(1);
      const charge = source(changed);
      const { open } = facts();
      await apply(charge, open);
      for (const wrong of [{ makerId: randomUUID() }, { marketId: randomUUID() }, { account: 'other' },
        { currency: 'GBP' }, { chargeRef: changed.original.ref }, { sellerOrderId: (await sale()).orderId }]) {
        await expect(apply({ ...charge, ...wrong }, open)).rejects.toThrow();
        await expect(read({ ...charge, ...wrong })).rejects.toThrow();
      }
      await expect(apply(charge, { ...open, actor: buyer1 })).rejects.toThrow(/missing_grant/);
      await expect(read(charge, buyer1)).rejects.toThrow(/missing_grant/);
      const base = { id: randomUUID(), actor: founderA };
      const denied = 'Extra charges only support dispute recovery';
      await expect(apply(charge, { ...base, kind: 'paid', amountMinor: changed.amount, payoutMinor: changed.amount,
        payableId: changed.payableId, paidAt: now().toISOString(), payoutRef: 'synthetic', allocationRef: 'synthetic' }))
        .rejects.toThrow(denied);
      const debt = { ...base, refundId: randomUUID() };
      await expect(apply(charge, { ...debt, kind: 'receivable' })).rejects.toThrow(denied);
      await expect(tx(c => reserveOffset(c, charge, { ...debt, authorizationRef: 'test', amountMinor: 1 },
        { ...scope, batchId: randomUUID(), availableMinor: 100 }, now))).rejects.toThrow(denied);
      expect((await read(charge)).history).toHaveLength(1);
      await sb.deps.pool.query("UPDATE role_grants SET revoked_at=$1,revoked_by=person_id,revoke_reason='test' WHERE role='FIN'", [now()]);
      await expect(apply(charge, open)).rejects.toThrow(/missing_grant/);
      await expect(read(charge)).rejects.toThrow(/missing_grant/);
    });

    it('requires the actual top-up receipt and original capture on every read and append', async () => {
      const changed = await sale(1);
      const charge = source(changed);
      const { open } = facts();
      await tx(async c => {
        for (const sql of [
          "UPDATE revision_settlements SET evidence='{}' WHERE seller_order_id=$1",
          "UPDATE order_revisions SET resolved_at=resolved_at+interval '1 millisecond' WHERE seller_order_id=$1",
          "UPDATE payment_attempts SET status='unknown' WHERE seller_order_id=$1 AND revision_settlement_id IS NULL",
          "UPDATE payment_attempts SET resolved_at=resolved_at+interval '1 millisecond' WHERE seller_order_id=$1 AND revision_settlement_id IS NOT NULL",
          "UPDATE seller_orders SET commission_bps=1000 WHERE id=$1",
        ]) {
          await c.query('SAVEPOINT change');
          expect((await c.query(sql, [changed.orderId])).rowCount).toBe(1);
          await expect(readRecovery(c, charge, founderA, now)).rejects.toThrow();
          await expect(applyRecovery(c, charge, open, now)).rejects.toThrow();
          await c.query('ROLLBACK TO SAVEPOINT change');
        }
      });
      expect((await read(charge)).history).toEqual([]);
    });

    it.each(['capture', 'revision_topup'])('rejects an otherwise balanced %s with the wrong owner', async kind => {
      const write = ledger.postJournal;
      const spy = vi.spyOn(ledger, 'postJournal').mockImplementation((c, input) => input.kind !== kind ? write(c, input)
        : write(c, { ...input, postings: input.postings.map(p => p.account === ACCOUNTS.processorClearing
          ? { ...p, ownerId: makerId } : p) }));
      let changed;
      try { changed = await sale(1); } finally { spy.mockRestore(); }
      const charge = source(changed);
      await expect(apply(charge, facts().open)).rejects.toThrow();
      await expect(read(charge)).rejects.toThrow();
      expect((await sb.deps.pool.query('SELECT FROM payout_recovery_events')).rowCount).toBe(0);
    });
  });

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
