import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Tx, withTx } from '../../../src/db/pool';
import { accountBalance, ACCOUNTS } from '../../../src/modules/ledger/journals';
import { applyRecovery, readRecovery, reserveOffset, type RecoveryEvent } from '../../../src/modules/ledger/recovery';
import { requestRefund } from '../../../src/modules/payments/refunds';
import type { Sandbox } from '../../../src/sandbox/driver';
import { SANDBOX_IDS as S } from '../../../src/sandbox/seed';
import { freshWorld } from '../../helpers/sandbox';
import { finance as actor, sale } from './fixture';

describe('F04 • paid sale corrections and disputes', () => {
  let sb: Sandbox;
  let f: Awaited<ReturnType<typeof sale>>;
  const run = <T>(work: (tx: Tx) => Promise<T>) => withTx(sb.deps.pool, work);
  const apply = (e: RecoveryEvent) => run(tx => applyRecovery(tx, f.scope, e));
  const read = () => run(tx => readRecovery(tx, f.scope, actor));
  const balance = (account: string) => accountBalance(sb.deps.pool, account);
  const paid = () => ({ id: 'paid', actor, kind: 'paid' as const, payableId: f.payableId, amountMinor: 4160, payoutMinor: 4160,
    paidAt: '2026-12-03T15:00:00Z', payoutRef: 'po_1', allocationRef: 'alloc_1' });
  const open = () => ({ id: 'open', actor, kind: 'receivable' as const, refundId: f.refundId });
  const start = async () => { await apply(paid()); await f.settle(); await apply(open()); };
  const authorize = (method: 'offset' | 'direct' | 'reversal', amountMinor = 840) =>
    apply({ id: 'allow-' + method, actor, kind: 'authorized', refundId: f.refundId,
      authorizationRef: 'terms-' + method, method, amountMinor });
  const reserve = (method: 'direct' | 'reversal', amountMinor = 840) => ({
    kind: 'reserved' as const, id: 'claim-' + method, actor, refundId: f.refundId,
    authorizationRef: 'terms-' + method, method, amountMinor,
  });
  const settle = (claimId: string, balanceRef: string, amountMinor = 840) => ({
    kind: 'collected' as const, id: 'settle-' + claimId, actor, claimId, amountMinor, balanceRef,
  });
  const dispute = { kind: 'dispute' as const, actor, id: 'case', disputeRef: 'dp_1', amountMinor: 5040,
    deadline: '2026-12-12T00:00:00Z', reason: 'not_received', evidenceRef: 'ev_1' };
  const report = (type: 'debit' | 'credit' | 'fee' | 'fee_credit', amountMinor: number, ref = 'txn-' + type) => ({
    kind: 'balance' as const, actor, id: 'report-' + ref, disputeRef: dispute.disputeRef, type, amountMinor, balanceRef: ref,
  });
  const decision = (outcome: 'won' | 'lost', replaces: string | null = null) => ({
    kind: 'decision' as const, actor, id: 'decision-' + outcome, disputeRef: dispute.disputeRef,
    outcome, replaces, evidenceRef: 'result-' + outcome,
  });
  const manual = (remedyKey: string) => run(tx => requestRefund(tx, {
    remedyKey, sellerOrderId: f.scope.sellerOrderId, attemptId: f.scope.paymentAttemptId,
    amountMinor: 1060, currency: 'USD', reason: 'manual_refund', now: sb.clock.now(),
  }));

  beforeEach(async () => {
    ({ sb } = await freshWorld());
    f = await sale(sb);
  });
  afterEach(async () => { await sb?.app.close(); });

  it('links settled F5 proof, reclassifies the payable once, reserves the offset before sending and closes on receipt', async () => {
    await expect(apply(open())).rejects.toThrow();
    await apply(paid());
    await expect(apply(open())).rejects.toThrow();
    await f.settle();
    await Promise.all([apply(open()), apply(open())]);
    await expect(apply({ ...open(), id: 'other-open' })).rejects.toThrow();
    expect(await balance(ACCOUNTS.commissionRevenue)).toBe(-480);
    expect(await balance(ACCOUNTS.serviceFeeRevenue)).toBe(-180);
    expect(await balance(ACCOUNTS.makerPayable)).toBe(0);
    expect(await balance('asset:maker_receivable')).toBe(840);
    const batch = { ...f.scope, batchId: randomUUID(), availableMinor: 2000 };
    const command = { id: 'offset-1', actor, refundId: f.refundId, authorizationRef: 'terms-offset', amountMinor: 840 };
    const offset = (source = batch) => run(tx => reserveOffset(tx, f.scope, command, source));
    await expect(offset()).rejects.toThrow();
    await authorize('offset');
    await expect(offset({ ...batch, makerId: randomUUID() })).rejects.toThrow();
    await expect(offset({ ...batch, availableMinor: 839 })).rejects.toThrow();
    const claim = await offset();
    expect(await offset()).toEqual(claim);
    expect(batch.availableMinor - claim.amountMinor).toBe(1160);
    expect((await read()).debts[0]).toMatchObject({ reservedMinor: 840, remainingMinor: 840 });
    await authorize('reversal');
    await expect(apply(reserve('reversal'))).rejects.toThrow();
    await apply(settle(claim.reference, 'offset_receipt'));
    await expect(apply(reserve('reversal'))).rejects.toThrow();
    expect(await read()).toMatchObject({ paidMinor: 4160, correctedProceedsMinor: 3320, platformReversalMinor: 220,
      debts: [{ refundId: f.refundId, principalMinor: 840, remainingMinor: 0, collectedMinor: 840, reservedMinor: 0 }] });
    expect(await balance('asset:maker_receivable')).toBe(0);
    await expect(sb.deps.pool.query('DELETE FROM payout_recovery_events')).rejects.toThrow(/append-only/);
  });

  it('keeps distinct holds, binds authorization and requires a conclusive failure before rerouting', async () => {
    await start();
    await authorize('direct', 300);
    await authorize('reversal');
    const hold = (holdId: string) => ({ id: 'hold-' + holdId, actor, kind: 'held' as const, refundId: f.refundId, holdId });
    await apply(hold('a'));
    await apply(hold('b'));
    await apply({ ...hold('a'), kind: 'released', id: 'release-a' });
    await expect(apply(reserve('direct', 300))).rejects.toThrow();
    await apply({ ...hold('b'), kind: 'released', id: 'release-b' });
    await expect(apply(reserve('direct'))).rejects.toThrow();
    await expect(apply({ ...reserve('direct'), authorizationRef: 'terms-reversal' })).rejects.toThrow();
    await apply(reserve('direct', 300));
    await expect(apply(settle('claim-direct', 'partial'))).rejects.toThrow();
    await expect(apply(reserve('reversal'))).rejects.toThrow();
    await apply({ id: 'failure', kind: 'failed', actor, claimId: 'claim-direct', evidenceRef: 'verified-failure' });
    await apply(reserve('reversal'));
    await apply(settle('claim-reversal', 'reversal_receipt'));
    await expect(apply(settle('claim-direct', 'late', 300))).rejects.toThrow();
    expect((await read()).debts[0].collectedMinor).toBe(840);
  });

  it('serializes two competing sessions for the last 840 and rejects conflicting replays', async () => {
    await start();
    await authorize('direct');
    await authorize('reversal');
    const first = await sb.deps.pool.connect();
    try {
      await first.query('BEGIN');
      await applyRecovery(first, f.scope, reserve('direct'));
      const contender = apply(reserve('reversal'));
      const observed = expect(contender).rejects.toThrow(/cap/);
      const pid = (await first.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      let blocked = false;
      for (let n = 0; n < 100 && !blocked; n++) {
        const q = await sb.deps.pool.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]);
        blocked = !!q.rowCount;
      }
      await first.query('COMMIT');
      await observed;
      expect(blocked).toBe(true);
    } finally { await first.query('ROLLBACK'); first.release(); }
    const payment = settle('claim-direct', 'balance-1');
    await Promise.all([apply(payment), apply(payment)]);
    await expect(apply({ ...payment, balanceRef: 'balance-2' })).rejects.toThrow(/conflict/);
    expect(await balance('asset:maker_receivable')).toBe(0);
    expect((await read()).history.filter(({ event }) => event.kind === 'collected')).toHaveLength(1);
  });

  it('retains settled F6 proof, actual debit and fees through loss, corrected win and duplicate provider reports', async () => {
    await start();
    const due = await manual('already_reserved');
    await apply(dispute);
    await expect(manual('duplicate_voluntary')).rejects.toThrow(/dispute/);
    await expect(sb.deps.pool.query('UPDATE refunds SET dispatched_at=now() WHERE id=$1', [due.refundId])).rejects.toThrow(/dispute/);
    const before = await balance(ACCOUNTS.processorClearing);
    await apply(report('debit', 5040));
    await apply(report('debit', 5040));
    await expect(apply({ ...report('debit', 5040), id: 'other' })).rejects.toThrow();
    await apply(report('fee', 150));
    expect(await balance(ACCOUNTS.processorClearing)).toBe(before - 5190);
    expect(await read()).toMatchObject({ priorNetMinor: 3980,
      disputes: [{ deadline: dispute.deadline, reason: dispute.reason, evidenceRef: 'ev_1', overlapMinor: 1060,
        debitMinor: 5040, feeMinor: 150, outcome: null, refundProof: [{ refundId: f.refundId, amountMinor: 1060 }] }] });
    await apply(decision('lost'));
    await expect(manual('still_duplicate')).rejects.toThrow(/dispute/);
    await expect(apply(decision('won'))).rejects.toThrow();
    await apply(decision('won', 'decision-lost'));
    expect((await read()).disputes[0].unreconciledMinor).toBe(5040);
    await expect(manual('not_returned')).rejects.toThrow(/dispute/);
    await apply(report('credit', 5040));
    await apply(report('fee_credit', 150));
    expect(await balance(ACCOUNTS.processorClearing)).toBe(before);
    expect((await read()).disputes[0]).toMatchObject({ outcome: 'won', unreconciledMinor: 0, feeMinor: 0 });
    expect((await read()).debts[0].remainingMinor).toBe(840);
    expect(await balance('expense:dispute_loss')).toBe(0);
    expect(await balance('asset:disputed_funds')).toBe(0);
    expect((await manual('nonoverlapping_after_return')).created).toBe(true);
    expect((await sb.deps.pool.query('SELECT status FROM refunds WHERE id=$1', [f.refundId])).rows[0].status).toBe('settled');
  });

  it('allows two partial collections across methods, without reusing economic evidence', async () => {
    await start();
    await authorize('direct', 300);
    await authorize('reversal', 540);
    await apply(reserve('direct', 300));
    await apply(reserve('reversal', 540));
    await apply(settle('claim-direct', 'receipt_1', 300));
    await expect(apply(settle('claim-reversal', 'receipt_1', 540))).rejects.toThrow();
    expect(await balance('asset:maker_receivable')).toBe(540);
    await apply(settle('claim-reversal', 'receipt_2', 540));
    expect(await balance('asset:maker_receivable')).toBe(0);
    expect((await read()).debts[0]).toMatchObject({ remainingMinor: 0, collectedMinor: 840, reservedMinor: 0 });
  });

  it('keeps the owed settlement independent of an earlier dispute and reconciles late debit and partial credit', async () => {
    await apply(paid());
    await apply(dispute);
    await apply(decision('lost'));
    await f.settle();
    await apply(open());
    await apply(report('debit', 5040));
    expect((await read()).disputes[0]).toMatchObject({ overlapMinor: 1060, unreconciledMinor: 1060 });
    await apply(report('credit', 1060));
    expect((await read()).disputes[0]).toMatchObject({ overlapMinor: 1060, unreconciledMinor: 0 });
    expect(await balance('expense:dispute_loss')).toBe(3980);
    expect(await balance('asset:maker_receivable')).toBe(840);
  });

  it('allows a single grouped bank payout with independent allocations and a hard total cap', async () => {
    await apply({ ...paid(), payoutMinor: 8320 });
    f = await sale(sb);
    const next = { ...paid(), id: 'next', payoutMinor: 8320, allocationRef: 'alloc_2' };
    await expect(apply({ ...next, allocationRef: 'alloc_1' })).rejects.toThrow();
    await expect(apply({ ...next, payoutMinor: 9300 })).rejects.toThrow();
    await apply(next);
    await expect(apply({ ...next, payoutRef: 'po_2', allocationRef: 'alloc_3', id: 'amended' })).rejects.toThrow();
    f = await sale(sb);
    await expect(apply({ ...paid(), id: 'excess', payoutMinor: 8320, allocationRef: 'alloc_3' })).rejects.toThrow();
    expect(await balance(ACCOUNTS.makerPayable)).toBe(-4160 + 840 * 3);
  });

  it('rolls back paid evidence when Finance expires during a payable lock wait', async () => {
    const pool = sb.deps.pool;
    await pool.query("UPDATE role_grants SET expires_at='2026-12-15T09:00:00Z' WHERE role='FIN'");
    const blocker = await pool.connect();
    try {
      await blocker.query('BEGIN');
      const { rows: [{ pid }] } = await blocker.query(
        'SELECT pg_backend_pid() AS pid FROM payables WHERE id=$1 FOR UPDATE', [f.payableId]);
      vi.setSystemTime(new Date('2026-12-15T08:00:00Z'));
      const result = apply(paid());
      let blocked = false;
      for (let n = 0; n < 100 && !blocked; n++) {
        const q = await pool.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]);
        blocked = !!q.rowCount;
      }
      vi.setSystemTime(new Date('2026-12-15T09:00:00Z'));
      await blocker.query('COMMIT');
      await expect(result).rejects.toThrow(/missing_grant/);
      expect(blocked).toBe(true);
      expect((await pool.query("SELECT count(*) AS n FROM journals WHERE kind='payout_paid'")).rows[0].n).toBe(0);
      expect((await pool.query('SELECT count(*) AS n FROM payout_recovery_groups')).rows[0].n).toBe(0);
    } finally {
      vi.useRealTimers();
      await blocker.query('ROLLBACK');
      blocker.release();
    }
  });

  it('rejects wrong scope, stale authority, invalid numbers and payout evidence outside the paid sale', async () => {
    for (const bad of [{ currency: 'GBP' }, { makerId: randomUUID() }, { paymentAttemptId: randomUUID() },
      { chargeRef: 'bad' }, { marketId: S.markets.london }, { account: 'wrong' }]) {
      await expect(run(tx => applyRecovery(tx, { ...f.scope, ...bad }, paid()))).rejects.toThrow();
    }
    await expect(apply({ ...paid(), paidAt: '2026-11-29T00:00:00Z' })).rejects.toThrow();
    await expect(apply({ ...paid(), amountMinor: 4000 })).rejects.toThrow();
    await expect(apply({ ...dispute, amountMinor: 1.5 })).rejects.toThrow();
    await expect(apply({ ...dispute, actor: S.people.support })).rejects.toThrow();
    await apply(paid());
    await sb.deps.pool.query("UPDATE role_grants SET revoked_at=now(), revoked_by=person_id, revoke_reason='test' WHERE role='FIN'");
    await expect(apply(paid())).rejects.toThrow();
    await expect(read()).rejects.toThrow();
  });
});
