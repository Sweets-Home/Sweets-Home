import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Tx } from '../../../src/db/pool';
import { applyRecovery, readRecovery, reserveOffset, type RecoveryEvent } from '../../../src/modules/ledger/recovery';
import { recordAudit } from '../../../src/platform/audit';
import type { Sandbox } from '../../../src/sandbox/driver';
import { freshWorld } from '../../helpers/sandbox';
import { finance as actor, sale } from './fixture';

describe('P05-11R · tier and refund recovery authorization references', () => {
  let sb: Sandbox;
  let f: Awaited<ReturnType<typeof sale>>;
  const run = <T>(work: (tx: Tx) => Promise<T>) => withTx(sb.deps.pool, work);
  const apply = (event: RecoveryEvent) => run(tx => applyRecovery(tx, f.scope, event));
  const read = () => run(tx => readRecovery(tx, f.scope, actor));
  const terms = 'abcdefff-1111-4111-8111-111111111111';
  const claim = (authorizationRef = terms) => ({
    id: randomUUID(), actor, refundId: f.refundId, authorizationRef, amountMinor: 840,
  });
  const authorize = (method: 'direct' | 'reversal' | 'offset', ref = terms) => ({
    ...claim(ref), kind: 'authorized' as const, method,
  });
  // Simulate the other writer's immutable receipt. The tier order need not be the refund order.
  const posted = (tx: Tx, recourseRef: string | null, action = 'tier.posted', subjectType = 'correction_line') =>
    recordAudit(tx, { actorId: actor, subjectId: randomUUID(), subjectType, action, marketId: f.scope.marketId,
      after: { recourseRef }, at: sb.clock.now() });
  const lock = 'SELECT pg_advisory_xact_lock(hashtextextended($1,0))';
  const lockKey = 'tier-recourse:' + terms;

  beforeEach(async () => {
    ({ sb } = await freshWorld());
    f = await sale(sb);
    await apply({ kind: 'paid', actor, id: 'payment', payableId: f.payableId, amountMinor: 4160, payoutMinor: 4160,
      paidAt: '2026-12-03T15:00:00Z', payoutRef: 'po_1', allocationRef: 'alloc_1' });
    await f.settle();
    await apply({ kind: 'receivable', actor, id: 'debt', refundId: f.refundId });
  });
  afterEach(async () => { await sb?.app.close(); });

  it('rejects a new authorization after a tier debit while unrelated terms remain usable', async () => {
    await run(tx => posted(tx, terms.toUpperCase()));
    await expect(apply(authorize('direct'))).rejects.toThrow(/tier correction/);
    const ref = randomUUID();
    await apply(authorize('direct', ref));
    await apply({ ...claim(ref), kind: 'reserved', method: 'direct' });
    const state = await read();
    expect(state.debts[0]).toMatchObject({ remainingMinor: 840, reservedMinor: 840 });
    expect(state.history.map(h => h.event.kind)).toEqual(['paid', 'receivable', 'authorized', 'reserved']);
  });

  it.each(['direct', 'reversal', 'offset'] as const)('checks posted terms again before a new %s claim', async method => {
    const ref = terms.toUpperCase();
    const approval = authorize(method, ref);
    await apply(approval);
    await run(tx => posted(tx, terms));
    expect(await apply(approval)).toEqual({ created: false, journalId: null });
    await expect(apply({ ...approval, amountMinor: 839 })).rejects.toThrow(/identity conflict/);
    const reserve = method === 'offset'
      ? run(tx => reserveOffset(tx, f.scope, claim(ref), { ...f.scope, batchId: randomUUID(), availableMinor: 2000 }))
      : apply({ ...claim(ref), kind: 'reserved', method });
    await expect(reserve).rejects.toThrow(/tier correction/);
    const state = await read();
    expect(state.history).toHaveLength(3);
    expect(state.debts[0]).toMatchObject({ remainingMinor: 840, reservedMinor: 0, collectedMinor: 0 });
  });

  it('reads the committed tier evidence after waiting for an in-flight posting on another connection', async () => {
    const writer = await sb.deps.pool.connect();
    try {
      await writer.query('BEGIN');
      await writer.query(lock, [lockKey]);
      await posted(writer, terms);
      const pid = (await writer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const result = apply(authorize('reversal', terms.toUpperCase())).catch((error: unknown) => error);
      let blocked = false;
      for (let n = 0; n < 150; ++n) {
        const waiting = await sb.deps.pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
          AND wait_event='advisory' AND $1::int=ANY(pg_blocking_pids(pid))`, [pid]);
        if (waiting.rowCount) { blocked = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      await writer.query('COMMIT');
      expect(await result).toMatchObject({ message: expect.stringMatching(/tier correction/) });
      expect(blocked).toBe(true);
      expect((await read()).history).toHaveLength(2);
    } finally {
      await writer.query('ROLLBACK');
      writer.release();
    }
  });

  it('holds the same canonical reference lock until a recovery authorization is visible to the tier writer', async () => {
    const ref = terms.toUpperCase();
    const available = () => run(async tx => (await tx.query(
      'SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS acquired', [lockKey])).rows[0].acquired);
    await run(async tx => {
      await applyRecovery(tx, f.scope, authorize('offset', ref));
      expect(await available()).toBe(false);
    });
    expect(await available()).toBe(true);
    const { rows } = await sb.deps.pool.query(`SELECT event->>'authorizationRef' AS ref FROM payout_recovery_events
      WHERE lower(event->>'authorizationRef')=$1`, [terms]);
    expect(rows).toEqual([{ ref }]);
  });

  it('ignores unrelated audit records and preserves verified outcomes and exact replays on existing claims', async () => {
    await run(async tx => {
      await posted(tx, terms, 'tier.correction_planned');
      await posted(tx, terms, 'tier.posted', 'maker_week');
      await posted(tx, null);
    });
    await apply(authorize('direct'));
    const reservation = { ...claim(), kind: 'reserved' as const, method: 'direct' as const };
    await apply(reservation);
    await run(tx => posted(tx, terms));
    expect(await apply(reservation)).toEqual({ created: false, journalId: null });
    const outcome = { id: randomUUID(), actor, kind: 'collected' as const, claimId: reservation.id,
      amountMinor: 840, balanceRef: 'verified-collection' };
    const receipt = await apply(outcome);
    expect(receipt.created).toBe(true);
    expect(await apply(outcome)).toEqual({ ...receipt, created: false });
    expect((await read()).debts[0]).toMatchObject({ remainingMinor: 0, reservedMinor: 0, collectedMinor: 840 });
  });
});
