import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx, type Tx } from '../../src/db/pool';
import { FakePayoutProvider } from '../../src/modules/ledger/execution';
import { applyRecovery } from '../../src/modules/ledger/recovery';
import { sale } from '../payments/recovery/fixture';
import { recordPayoutDestination, sandboxBatchPayouts, type ScheduledOffset } from '../../src/modules/ledger/execution/bridge';
import {
  inspectPayout, inspectSubscriptionPayout, recordPayoutCycle, recordPayoutSignal, schedulePayout,
} from '../../src/modules/ledger/payouts';
import { reconcileRetained } from '../../src/modules/ledger/payouts/retained-proceeds';
import { lockPayoutScope, type PayoutScope } from '../../src/modules/ledger/payouts/inputs';
import { inspectStandaloneRetained, previewStandaloneRetained, recheckStandaloneRetained } from '../../src/modules/ledger/payouts/eligibility';
import { subscriptionPayoutResiduals } from '../../src/modules/ledger/payouts/subscription-earnings';
import { collectRenewalEarnings, materializeRenewal } from '../../src/modules/payments/subscriptions';
import { FakeSubscriptionGateway } from '../../src/modules/payments/fake-provider';
import { api, drain, placeConfirmedOrder, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';
import { policy } from './benefits/world';
import { enroll, releaseEarnings } from './workers/world';

const { buyer1, makerA, founderA } = SANDBOX_IDS.people;
const scope = { makerId: CATALOG_IDS.makers.a, marketId: SANDBOX_IDS.markets.pilot, currency: 'USD' };
const desk = `/v1/ops/markets/${scope.marketId}/makers/${scope.makerId}/payouts`;
const start = '2027-01-01T05:00:00Z';
const cutoff = '2027-01-31T05:00:00Z';
const run = '2027-02-01';
const cycle = {
  version: 'basic', plan: 'basic', cadence: 'fortnightly', anchor: run, effectiveAt: new Date(start),
  cutoffDaysBefore: 1, cutoffTime: '00:00', runTime: '09:00', minimumMinor: 1,
} as const;
const base = 1512; // Maker proceeds on a synthetic 1800-cent box.

describe('P06-12AG · signed cancellation positions without an earned sale', () => {
  let sb: Sandbox;
  const clock = () => sb.clock.now();
  const tx = <T>(work: (c: Tx) => Promise<T>) => withTx(sb.deps.pool, work);
  const inspect = (date = run, account: string | null = sb.fake.account) =>
    tx(c => inspectStandaloneRetained(c, scope, date, clock, account));
  const signal = (payableId: string, amountMinor: number) => tx(c => recordPayoutSignal(c, scope, {
    kind: 'available', reference: randomUUID(), observedAt: clock(), payableId, amountMinor,
  }));
  const hold = async (payableId: string | null) => {
    const reference = randomUUID();
    await tx(c => recordPayoutSignal(c, scope, { reference, kind: 'hold', payableId, observedAt: clock(), reason: 'review' }));
    return () => tx(c => recordPayoutSignal(c, scope, {
      holdRef: reference, reference: randomUUID(), kind: 'release', observedAt: clock(), reason: 'resolved',
    }));
  };

  beforeEach(async () => {
    ({ sb } = await freshWorld({ clockIso: start }));
    await setupPayment(sb, buyer1);
    await tx(c => recordPayoutCycle(c, scope, cycle));
  });
  afterEach(async () => { await sb?.app.close(); });

  // Use the real capture, both revision votes, sandbox settlement and reversal.
  // Only a maker cancellation leaves the separate mandatory processor cost.
  async function order(options: {
    delta?: -300 | 300; fee?: number; earn?: boolean; cancelAt?: string; safeguard?: boolean; missedPickup?: boolean;
  } = {}) {
    sb.clock.advance(3_600_000); // Separate repeated baskets beyond the duplicate checkout window.
    Object.assign(sb.fake, { feeBps: 0, feeFixedMinor: options.fee ?? 0 });
    const orderId = await placeConfirmedOrder(sb, buyer1, {
      makerId: scope.makerId, makerPersonId: makerA, listingVersionId: CATALOG_IDS.versions.maamoul, expectedTotalMinor: 1908,
    });
    const path = '/v1/orders/' + orderId;
    async function post(actor: string, route: string, body: object) {
      const result = await api(sb, actor, 'POST', path + route, body);
      expect(result.status, route).toBeLessThan(300);
      return result.body;
    }
    const { rows: [{ id: payableId }] } = await sb.deps.pool.query<{ id: string }>(
      'SELECT id FROM payables WHERE seller_order_id=$1', [orderId]);
    if (options.delta) {
      const { changeId } = await post(buyer1, '/changes', { expectedVersion: 1, note: 'Synthetic change' });
      const { revisionId, version } = await post(makerA, '/revisions', { expectedVersion: 1, changeId, deltaMinor: options.delta });
      for (const actor of [buyer1, makerA]) {
        await post(actor, '/revisions/' + revisionId + '/votes', { expectedVersion: version, decision: 'approve' });
      }
      await drain(sb);
    }
    await signal(payableId, options.delta === 300 ? base + 238 : base);
    sb.clock.advance(1);
    if (options.cancelAt) sb.clock.set(options.cancelAt);
    let holdId: string | undefined;
    if (options.safeguard) {
      const risk = await api(sb, founderA, 'POST', desk + '/safeguards', {
        payableId, risk: 'imminent_financial_risk', evidenceRef: randomUUID(),
        reason: 'Synthetic account discrepancy', reviewAt: '2027-02-01T14:00:00.000Z',
      });
      expect(risk.status).toBe(201);
      holdId = risk.body.holdId;
    }
    const expectedVersion = (await api(sb, buyer1, 'GET', path)).body.version;
    if (options.missedPickup) {
      const events = '/attempts/current/events';
      const { eligibleAt } = await post(makerA, events, { kind: 'ready' });
      sb.clock.advance(60_000);
      await post(makerA, events, { kind: 'contact' });
      sb.clock.set(eligibleAt);
      await drain(sb);
      const review = await api(sb, SANDBOX_IDS.people.support, 'POST', '/v1/ops/orders/' + orderId + '/attempts/current/review', {
        result: 'no_show', fault: 'customer', note: 'Synthetic no-show', reports: { customer: 0, maker: 0 },
        site: { basis: 'customer_confirmed', confirmed: { channel: 'phone', at: clock().toISOString() } },
      });
      expect(review.status).toBeLessThan(300);
      await drain(sb);
      sb.clock.advance(3 * 86_400_000);
    } else if (options.earn) {
      const { code } = (await api(sb, buyer1, 'GET', path + '/handoff-code')).body;
      await post(makerA, '/handoffs/code', { code });
    } else if (options.fee) {
      await post(makerA, '/maker-cancel', { expectedVersion, reason: 'Oven failure', disposition: 'waste' });
    } else await post(buyer1, '/cancel', { expectedVersion });
    await drain(sb);
    return { orderId, payableId, holdId };
  }

  async function waitForReaderOrWriter(c: Tx) {
    const { rows: [{ pid }] } = await c.query('SELECT pg_backend_pid() AS pid');
    await vi.waitFor(async () => expect((await sb.deps.pool.query(
      'SELECT FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rows).toHaveLength(1),
    { timeout: 5000 });
  }

  describe('P06-12AK · Finance consultation before a standalone reservation', () => {
    const bridge = (account = sb.fake.account) => sandboxBatchPayouts(sb.deps, new FakePayoutProvider(account));
    const preview = (actor: string = founderA) => tx(c => bridge().previewRetained(c, actor, scope, run));
    type Review = NonNullable<Awaited<ReturnType<typeof preview>>>;
    const recheck = (saved: Review) => tx(c => bridge().recheckRetained(c, founderA, scope, run, saved));
    const destination = (c: Tx, verified = true, account = sb.fake.account, observedAt = clock()) =>
      recordPayoutDestination(c, scope, { provider: 'fake', environment: 'test', account, destination: 'fake_destination',
        reference: randomUUID(), verified, observedAt });
    const anotherGrant = async (person: string, market: string) => (await sb.deps.pool.query(
      `INSERT INTO role_grants(person_id,role,market_id,granted_at) VALUES ($1,'FIN',$2,$3) RETURNING id`,
      [person, market, start])).rows[0].id as string;

    describe('P06-12AM · recovery offsets on retained proceeds', () => {
      async function debt(suffix = '') {
        const old = await sale(sb);
        const apply = (event: Parameters<typeof applyRecovery>[2]) =>
          tx(c => applyRecovery(c, old.scope, event, clock));
        await apply({ id: 'old' + suffix, actor: founderA, kind: 'paid', payableId: old.payableId, payoutMinor: 4160,
          amountMinor: 4160, payoutRef: 'old_group' + suffix, allocationRef: 'old_alloc' + suffix, paidAt: '2026-12-03T15:00:00Z' });
        await old.settle();
        await apply({ id: 'debt' + suffix, actor: founderA, kind: 'receivable', refundId: old.refundId });
        const claim = { id: 'reserve' + suffix, authorizationRef: 'terms' + suffix, refundId: old.refundId, amountMinor: 840 };
        await apply({ ...claim, id: 'auth' + suffix, actor: founderA, kind: 'authorized', method: 'offset' });
        return { offset: { ...claim, scope: old.scope }, apply, old };
      }

      async function setupOffset() {
        const prior = await debt();
        await order();
        sb.clock.set(cutoff);
        await tx(c => destination(c));
        return prior;
      }

      const read = (offset: ScheduledOffset) => tx(c => bridge().previewRetained(c, founderA, scope, run, offset));
      const again = (saved: Review, offset: ScheduledOffset) =>
        tx(c => bridge().recheckRetained(c, founderA, scope, run, saved, offset));

      it('quotes the verified deduction exactly once without writing an offset or a batch', async () => {
        const { offset } = await setupOffset();
        expect(await preview()).toBeNull();
        const saved = await read(offset);
        expect(saved).toMatchObject({ offset, netMinor: 672, source: { proposal: { amountMinor: base } } });
        expect(await again(saved!, offset)).toEqual(saved);
        expect(await recheck(saved!)).toBeNull();
        expect(await again({ ...saved!, netMinor: 673 }, offset)).toBeNull();
        expect(await again(saved!, { ...offset, id: 'different' })).toBeNull();
        expect((await sb.deps.pool.query(`SELECT FROM payout_recovery_events WHERE event->>'kind'='offset'
          UNION ALL SELECT FROM payout_batches UNION ALL SELECT FROM payout_items
          UNION ALL SELECT FROM payout_execution_commands UNION ALL SELECT FROM payout_settlements`)).rows).toEqual([]);
      });

      it('cannot use a partial claim, different account, different sale, wrong terms or mismatched refund', async () => {
        const { offset } = await setupOffset();
        expect(await read({ ...offset, amountMinor: 839 })).toBeNull();
        expect(await read({ ...offset, scope: { ...offset.scope, account: 'acct_other' } })).toBeNull();
        expect(await read({ ...offset, scope: { ...offset.scope, sellerOrderId: randomUUID() } })).toBeNull();
        await expect(read({ ...offset, authorizationRef: 'different' })).rejects.toThrow(/authorization/);
        await expect(read({ ...offset, refundId: randomUUID() })).rejects.toThrow(/authorization/);
        expect((await read(offset))?.netMinor).toBe(672);
      });

      it('accounts for every paid debit even when each has a valid independent authorization', async () => {
        const { offset } = await debt();
        const other = await debt('_2');
        await order();
        sb.clock.set(cutoff);
        await tx(c => destination(c));
        expect(await read(offset)).toBeNull();
        expect(await read(other.offset)).toBeNull();
      });

      it('preserves the payout minimum, holds on the paid sale and calendar changes', async () => {
        const { offset, old } = await setupOffset();
        const release = await hold(old.payableId);
        expect(await read(offset)).toBeNull();
        await release();
        const minimum = (minimumMinor: number) => tx(c => recordPayoutCycle(c, scope, {
          ...cycle, effectiveAt: new Date(+clock() - (674 - minimumMinor)), minimumMinor, version: 'v' + minimumMinor,
        }));
        await minimum(672);
        const saved = (await read(offset))!;
        expect(saved.netMinor).toBe(672);
        await minimum(673);
        expect(await again(saved, offset)).toBeNull();
        expect(await read(offset)).toBeNull();
      });

      it('serializes both hold orders and refuses a stale recovery history at the same net', async () => {
        const { offset, old, apply } = await setupOffset();
        const pause = { kind: 'held' as const, actor: founderA, id: 'pause', holdId: 'review', refundId: old.refundId };
        const c = await sb.deps.pool.connect();
        try {
          await c.query('BEGIN');
          const saved = (await bridge().previewRetained(c, founderA, scope, run, offset))!;
          expect(saved.netMinor).toBe(672);
          const pending = apply(pause);
          await waitForReaderOrWriter(c);
          await c.query('COMMIT');
          await pending;
          await expect(again(saved, offset)).rejects.toThrow(/held/);
          await c.query('BEGIN');
          await applyRecovery(c, old.scope, { ...pause, kind: 'released', id: 'release' }, clock);
          const fresh = again(saved, offset);
          await waitForReaderOrWriter(c);
          await c.query('COMMIT');
          expect(await fresh).toBeNull();
          expect((await read(offset))?.netMinor).toBe(672);
        } finally {
          await c.query('ROLLBACK');
          c.release();
        }
      });

      it('copies offset inputs before waiting on the maker and keeps the saved review immutable', async () => {
        const { offset } = await setupOffset();
        const original = structuredClone(offset);
        const c = await sb.deps.pool.connect();
        try {
          await c.query('BEGIN');
          await lockPayoutScope(c, scope);
          const pending = read(offset);
          await waitForReaderOrWriter(c);
          offset.scope.account = 'changed';
          offset.amountMinor = 839;
          await c.query('COMMIT');
          const saved = (await pending)!;
          expect(saved.offset).toEqual(original);
          expect(Object.isFrozen(saved.offset) && Object.isFrozen(saved.offset?.scope)).toBe(true);
          expect(await again(saved, original)).toEqual(saved);
        } finally {
          await c.query('ROLLBACK');
          c.release();
        }
      });

      it('binds the recovery request and prior amount before a source wait', async () => {
        const { offset } = await setupOffset();
        const saved = (await read(offset))!;
        const { scope: sale, ...fields } = offset;
        const request = { authority: saved.authority, scope: sale, batchId: randomUUID(),
          command: { ...fields, actor: founderA } };
        const c = await sb.deps.pool.connect();
        try {
          await c.query('BEGIN');
          await lockPayoutScope(c, scope);
          const pending = tx(w => previewStandaloneRetained(w, scope, run, clock, sb.fake.account, request));
          await waitForReaderOrWriter(c);
          request.command.amountMinor = 839;
          await c.query('COMMIT');
          expect((await pending)?.proposal.recovery?.netMinor).toBe(672);

          await c.query('BEGIN');
          await lockPayoutScope(c, scope);
          const changed = { ...saved, netMinor: 672 };
          const checked = again(changed, offset);
          await waitForReaderOrWriter(c);
          changed.netMinor = 673;
          await c.query('COMMIT');
          expect(await checked).toEqual(saved);
        } finally {
          await c.query('ROLLBACK');
          c.release();
        }
      });

      it('refuses an expired run after waiting on the recovery terms lock', async () => {
        const { offset } = await setupOffset();
        const saved = (await read(offset))!;
        const c = await sb.deps.pool.connect();
        try {
          await c.query('BEGIN');
          await c.query("SELECT pg_advisory_xact_lock(hashtextextended('tier-recourse:terms',0))");
          const pending = again(saved, offset).catch((error: unknown) => error);
          await waitForReaderOrWriter(c);
          sb.clock.set('2027-02-01T14:00:00.001Z');
          await c.query('COMMIT');
          expect(await pending).toEqual(new Error('Invalid offset timeline'));
        } finally {
          await c.query('ROLLBACK');
          c.release();
        }
      });
    });

    it('P06-12AL · an unallocated paid debit still blocks the ordinary standalone reader', async () => {
      const old = await sale(sb);
      const apply = (event: Parameters<typeof applyRecovery>[2]) =>
        tx(c => applyRecovery(c, old.scope, event, clock));
      await apply({ id: 'old', actor: founderA, kind: 'paid', payableId: old.payableId, payoutMinor: 4160,
        amountMinor: 4160, payoutRef: 'old_group', allocationRef: 'old_alloc', paidAt: '2026-12-03T15:00:00Z' });
      await old.settle();
      await apply({ id: 'debt', actor: founderA, kind: 'receivable', refundId: old.refundId });
      await apply({ actor: founderA, kind: 'authorized', method: 'offset', id: 'auth',
        authorizationRef: 'terms', refundId: old.refundId, amountMinor: 840 });
      await order();
      sb.clock.set(cutoff);
      await tx(c => destination(c));
      expect(base - 840).toBeGreaterThanOrEqual(cycle.minimumMinor);
      expect(await preview()).toBeNull();
      expect((await sb.deps.pool.query("SELECT FROM payout_recovery_events WHERE event->>'kind'='offset'")).rows)
        .toEqual([]);
    });

    it('requires the latest verified destination in this account and reads without creating a claim', async () => {
      await order();
      sb.clock.set(cutoff);
      expect(await preview()).toBeNull();
      await tx(c => destination(c));
      const saved = (await preview())!;
      expect(saved).toMatchObject({ authority: { personId: founderA, expiresAt: null },
        source: { proposal: { ...scope, amountMinor: base, runDate: run, account: sb.fake.account } } });
      expect(Object.isFrozen(saved) && Object.isFrozen(saved.authority)).toBe(true);
      expect(JSON.stringify(saved)).not.toContain('fake_destination');
      expect(await recheck(saved)).toEqual(saved);
      expect(await recheck({ ...saved, destinationRef: randomUUID() })).toBeNull();
      for (const [verified, account] of [[false, sb.fake.account], [true, 'acct_other']] as const) {
        sb.clock.advance(1);
        await tx(c => destination(c, verified, account));
        expect(await preview()).toBeNull();
        expect(await recheck(saved)).toBeNull();
      }
      await tx(c => destination(c, true, sb.fake.account, new Date(+clock() + 1)));
      expect(await preview()).toBeNull();
      sb.clock.advance(1);
      expect(await preview()).toBeTruthy();
      expect(await recheck(saved)).toBeNull();
      expect((await sb.deps.pool.query(`SELECT FROM payout_batches UNION ALL SELECT FROM payout_items
        UNION ALL SELECT FROM payout_executions UNION ALL SELECT FROM payout_execution_commands
        UNION ALL SELECT FROM payout_settlements`)).rows).toEqual([]);
    });

    it('requires the same scoped Finance grant and expiry, even when another grant now covers the maker', async () => {
      await order();
      sb.clock.set(cutoff);
      await tx(c => destination(c));
      const other = SANDBOX_IDS.people.founderB;
      await anotherGrant(other, SANDBOX_IDS.markets.london);
      await expect(preview(other)).rejects.toThrow('no_eligible_approval_slot');
      await expect(tx(c => bridge('acct_other').previewRetained(c, founderA, scope, run)))
        .rejects.toThrow('Payout scheduling fenced');
      const saved = (await preview())!;
      await anotherGrant(other, scope.marketId);
      expect(await preview(other)).toBeTruthy();
      expect(await tx(c => bridge().recheckRetained(c, other, scope, run, saved))).toBeNull();
      const { grantId } = saved.authority;
      await sb.deps.pool.query('UPDATE role_grants SET expires_at=$2 WHERE id=$1', [grantId, new Date(+clock() + 100)]);
      expect(await recheck(saved)).toBeNull();
      const bounded = (await preview())!;
      expect(bounded.authority.expiresAt).toBe(+clock() + 100);
      await anotherGrant(founderA, scope.marketId);
      await sb.deps.pool.query(`UPDATE role_grants SET revoked_at=$2, revoked_by=$3, revoke_reason='synthetic'
        WHERE id=$1`, [grantId, clock(), other]);
      await expect(recheck(bounded)).rejects.toThrow('no_eligible_approval_slot');
      expect((await preview())!.authority.grantId).not.toBe(grantId);
    });

    it('preserves exact source, cycle, scope and hold checks through the Finance bridge', async () => {
      const { payableId } = await order();
      sb.clock.set(cutoff);
      await tx(c => destination(c));
      const saved = (await preview())!;
      const { source } = saved;
      expect(await recheck({ ...saved, source: { ...source, proposal: { ...source.proposal, amountMinor: base + 1 } } }))
        .toBeNull();
      expect(await tx(c => bridge().recheckRetained(c, founderA, { ...scope, makerId: randomUUID() }, run, saved)))
        .toBeNull();
      expect(await tx(c => bridge().recheckRetained(c, founderA, scope, '2027-02-15', saved))).toBeNull();
      const release = await hold(payableId);
      expect(await recheck(saved)).toBeNull();
      await release();
      expect(await recheck(saved)).toEqual(saved);
      await tx(c => recordPayoutCycle(c, scope, { ...cycle, version: 'revised', effectiveAt: clock() }));
      expect(await recheck(saved)).toBeNull();
      expect((await preview())!.source.proposal.cycle.version).toBe('revised');
    });

    it('serializes identical destination re-verifications in both lock orders', async () => {
      await order();
      sb.clock.set(cutoff);
      await tx(c => destination(c));
      const saved = (await preview())!;
      const c = await sb.deps.pool.connect();
      try {
        sb.clock.advance(1);
        await c.query('BEGIN');
        await destination(c);
        const pending = recheck(saved);
        await waitForReaderOrWriter(c);
        await c.query('COMMIT');
        expect(await pending).toBeNull();
        const fresh = (await preview())!;
        expect(fresh.destinationRef).not.toBe(saved.destinationRef);
        expect(fresh.source.proposal).toEqual(saved.source.proposal);

        await c.query('BEGIN');
        expect(await bridge().recheckRetained(c, founderA, scope, run, fresh)).toEqual(fresh);
        sb.clock.advance(1);
        const writing = tx(w => destination(w));
        await waitForReaderOrWriter(c);
        await c.query('COMMIT');
        await writing;
        expect(await recheck(fresh)).toBeNull();
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    });

    it('does not substitute another Finance grant when the selected grant expires during a source wait', async () => {
      const { orderId } = await order();
      sb.clock.set(cutoff);
      await tx(c => destination(c));
      await sb.deps.pool.query("UPDATE role_grants SET expires_at=$2 WHERE person_id=$1 AND role='FIN'",
        [founderA, new Date(+clock() + 1)]);
      const saved = (await preview())!;
      await anotherGrant(founderA, scope.marketId);
      const c = await sb.deps.pool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SELECT FROM seller_orders WHERE id=$1 FOR UPDATE', [orderId]);
        const pending = expect(recheck(saved)).rejects.toThrow('Payout authority expired');
        await waitForReaderOrWriter(c);
        sb.clock.advance(1);
        await c.query('COMMIT');
        await pending;
        expect((await preview())!.authority.grantId).not.toBe(saved.authority.grantId);
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    });

    it('checks the run deadline again after the last Finance lock wait', async () => {
      const { orderId } = await order();
      sb.clock.set('2027-02-01T14:00:00Z');
      await tx(c => destination(c));
      const saved = (await preview())!;
      const c = await sb.deps.pool.connect();
      const grantLock = await sb.deps.pool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SELECT FROM seller_orders WHERE id=$1 FOR UPDATE', [orderId]);
        const pending = recheck(saved);
        await waitForReaderOrWriter(c);
        // A new secondary grant was absent at the first authority check.
        const extra = await anotherGrant(founderA, SANDBOX_IDS.markets.london);
        await grantLock.query('BEGIN');
        await grantLock.query('SELECT FROM role_grants WHERE id=$1 FOR UPDATE', [extra]);
        await c.query('COMMIT');
        await waitForReaderOrWriter(grantLock);
        sb.clock.advance(1);
        await grantLock.query('COMMIT');
        expect(await pending).toBeNull();
      } finally {
        await c.query('ROLLBACK');
        await grantLock.query('ROLLBACK');
        c.release();
        grantLock.release();
      }
    });
  });

  describe('P06-12AJ · recheck standalone proceeds before a future reservation', () => {
    const preview = () => tx(c => previewStandaloneRetained(c, scope, run, clock, sb.fake.account));
    type Snapshot = NonNullable<Awaited<ReturnType<typeof preview>>>;
    const recheck = (expected: Snapshot) =>
      tx(c => recheckStandaloneRetained(c, scope, run, clock, sb.fake.account, expected));

    it('matches the exact ordered adjustments, account, scope, amount and run without making a claim', async () => {
      await order({ delta: -300 });
      await order({ fee: 85 });
      sb.clock.set(cutoff);
      const saved = (await preview())!;
      const { proposal } = saved;
      expect(proposal).toMatchObject({ ...scope, account: sb.fake.account, runDate: run, cycle: { version: 'basic' },
        cutoffAt: Date.parse(cutoff), runAt: Date.parse('2027-02-01T14:00:00Z'), amountMinor: 1189 });
      expect(proposal.positions).toHaveLength(3);
      expect(await inspect()).toEqual({ amountMinor: proposal.amountMinor, positions: proposal.positions });
      sb.clock.advance(1);
      const fresh = (await recheck(saved))!;
      expect(fresh.proposal).toEqual(proposal);
      expect(fresh.observedAt).toBeGreaterThan(saved.observedAt);
      expect(await recheck(saved)).toEqual(fresh);
      for (const change of [
        { makerId: randomUUID() }, { marketId: randomUUID() }, { currency: 'EUR' }, { account: 'acct_other' },
        { runDate: '2027-02-15' }, { amountMinor: 1190 }, { runAt: proposal.runAt + 1 },
        { cutoffAt: proposal.cutoffAt - 1 }, { positions: [...proposal.positions].reverse() },
      ]) expect(await recheck({ ...saved, proposal: { ...proposal, ...change } })).toBeNull();
      expect(await tx(c => recheckStandaloneRetained(c, scope, run, clock, 'acct_other', saved))).toBeNull();
      sb.clock.set('2027-02-01T14:00:00Z');
      expect((await recheck(saved))?.proposal).toEqual(proposal);
      sb.clock.advance(1);
      expect(await recheck(saved)).toBeNull();
      expect((await sb.deps.pool.query(`SELECT FROM payout_batches UNION ALL SELECT FROM payout_items
        UNION ALL SELECT FROM payout_execution_commands UNION ALL SELECT FROM payout_settlements`)).rows).toEqual([]);
    });

    it('binds the original maker and calendar before consulting another scope', async () => {
      await order();
      sb.clock.set(cutoff);
      const original: PayoutScope = { ...scope };
      const saved = (await tx(c => previewStandaloneRetained(c, original, run, clock, sb.fake.account)))!;
      original.makerId = randomUUID();
      expect(saved.proposal.makerId).toBe(scope.makerId);
      for (const part of [saved, saved.proposal, saved.proposal.cycle, saved.proposal.positions,
        ...saved.proposal.positions]) expect(Object.isFrozen(part)).toBe(true);
      for (const other of [original, { ...scope, marketId: randomUUID() }, { ...scope, currency: 'EUR' }]) {
        expect(await tx(c => recheckStandaloneRetained(c, other, run, clock, sb.fake.account, saved))).toBeNull();
      }
      expect(await tx(c => recheckStandaloneRetained(c, scope, '2027-02-02', clock, sb.fake.account, saved))).toBeNull();
      expect(await tx(c => recheckStandaloneRetained(c, scope, run, clock, null, saved))).toBeNull();
      expect(await recheck(saved)).toEqual(saved);
    });

    it('rejects an equal replacement credit when a hold commits first on the maker lock', async () => {
      const first = await order();
      const second = await order();
      const reference = randomUUID();
      await tx(c => recordPayoutSignal(c, scope, { kind: 'hold', reference, payableId: second.payableId,
        observedAt: clock(), reason: 'review' }));
      sb.clock.set(cutoff);
      const saved = (await preview())!;
      expect(saved.proposal).toMatchObject({ amountMinor: base, positions: [{ orderId: first.orderId }] });
      const c = await sb.deps.pool.connect();
      try {
        await c.query('BEGIN');
        await recordPayoutSignal(c, scope, { kind: 'hold', reference: randomUUID(), payableId: first.payableId,
          observedAt: clock(), reason: 'review' });
        await recordPayoutSignal(c, scope, { kind: 'release', holdRef: reference, reference: randomUUID(),
          observedAt: clock(), reason: 'resolved' });
        const pending = recheck(saved);
        await waitForReaderOrWriter(c);
        await c.query('COMMIT');
        const observed = await pending;
        const current = (await preview())!;
        expect(current.proposal).toMatchObject({ amountMinor: base, positions: [{ orderId: second.orderId }] });
        expect(observed).toBeNull();
        expect(await recheck(current)).toEqual(current);
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    });

    it('keeps the lock through the reader transaction then sees a later mandatory cost hold', async () => {
      await order();
      const { payableId } = await order({ fee: 85 });
      sb.clock.set(cutoff);
      const saved = (await preview())!;
      expect(saved.proposal.amountMinor).toBe(base - 85);
      const c = await sb.deps.pool.connect();
      try {
        await c.query('BEGIN');
        expect(await recheckStandaloneRetained(c, scope, run, clock, sb.fake.account, saved)).toEqual(saved);
        const pending = hold(payableId);
        await waitForReaderOrWriter(c);
        await c.query('COMMIT');
        const release = await pending;
        expect(await recheck(saved)).toBeNull();
        await release();
        expect(await recheck(saved)).toEqual(saved);
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    });

    it('rejects a changed version even if the window and amount did not change', async () => {
      await order();
      sb.clock.set(cutoff);
      const saved = (await preview())!;
      await tx(c => recordPayoutCycle(c, scope, { ...cycle, version: 'successor', effectiveAt: new Date(cutoff) }));
      expect(await recheck(saved)).toBeNull();
      const replacement = (await preview())!;
      expect(replacement.proposal).toMatchObject({ cycle: { version: 'successor' }, amountMinor: base,
        runAt: saved.proposal.runAt, cutoffAt: saved.proposal.cutoffAt, positions: saved.proposal.positions });
      expect(await recheck(replacement)).toEqual(replacement);
    });

    it('checks observation time and the run deadline after a wait', async () => {
      await order();
      sb.clock.set(cutoff);
      sb.clock.advance(1);
      const saved = (await preview())!;
      sb.clock.set(cutoff);
      expect(await recheck(saved)).toBeNull();
      sb.clock.set('2027-02-01T14:00:00Z');
      const c = await sb.deps.pool.connect();
      try {
        await c.query('BEGIN');
        await lockPayoutScope(c, scope);
        const pending = recheck(saved);
        await waitForReaderOrWriter(c);
        sb.clock.advance(1);
        await c.query('COMMIT');
        expect(await pending).toBeNull();
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    });
  });

  it('P06-12AI · reconciles a discounted order and an increased order with two separate fees before offsets', async () => {
    const first = await order({ delta: -300 });
    const second = await order({ delta: 300 });
    await order({ fee: 1600 });
    await order({ fee: 200 });
    sb.clock.set(cutoff);
    const before = await inspect();
    expect(before?.amountMinor).toBe(1224);
    const { rows } = await sb.deps.pool.query(`SELECT id AS "adjustmentId",seller_order_id AS "orderId",
        reason,amount_minor AS "amountMinor" FROM maker_adjustments ORDER BY id`);
    expect(rows).toHaveLength(6);
    expect(before?.positions).toEqual(rows);
    const result = reconcileRetained(before!.positions, new Set(rows.map(r => r.adjustmentId)));
    expect(result?.amountMinor).toBe(1224);
    const credits = rows.filter(r => r.reason === 'customer_late_cancel_retained');
    expect(credits.map(c => c.orderId).sort()).toEqual([first.orderId, second.orderId].sort());
    expect(result?.lines.map(l => l.creditId)).toEqual(credits.map(c => c.adjustmentId));
    expect(result?.lines.map(l => l.proceedsMinor)).toEqual([1, 1223]);
    for (const line of result!.lines) {
      expect(line.saleMinor).toBe(line.orderId === first.orderId ? 1274 : 1750);
      expect(line.changeIds).toEqual([rows.find(r => r.orderId === line.orderId && r.reason === 'order_change').adjustmentId]);
      expect(line.proceedsMinor + line.costShares.reduce((sum, s) => sum + s.amountMinor, 0)).toBe(line.saleMinor);
    }
    for (const fee of rows.filter(r => r.reason === 'unrecovered_processor_cost')) {
      const shares = result!.lines.flatMap(l => l.costShares).filter(s => s.adjustmentId === fee.adjustmentId);
      expect(shares.every(s => s.orderId === fee.orderId)).toBe(true);
      expect(shares.reduce((sum, s) => sum + s.amountMinor, 0)).toBe(-fee.amountMinor);
    }
    expect(await inspect()).toEqual(before);
    expect((await sb.deps.pool.query(`SELECT FROM payout_batches UNION ALL SELECT FROM payout_items
      UNION ALL SELECT FROM payout_execution_commands UNION ALL SELECT FROM payout_settlements`)).rows).toEqual([]);
  });

  it('counts the signed discount and cost once on replay without changing either existing preview or scheduling', async () => {
    const credit = await order({ delta: -300 });
    const fee = await order({ fee: 85 });
    sb.clock.set(cutoff);
    const { rows: positions } = await sb.deps.pool.query(`
      SELECT id AS "adjustmentId",seller_order_id AS "orderId",reason,amount_minor AS "amountMinor"
      FROM maker_adjustments ORDER BY id`);
    expect(positions).toHaveLength(3);
    expect(positions).toEqual(expect.arrayContaining([
      expect.objectContaining({ orderId: credit.orderId, reason: 'customer_late_cancel_retained', amountMinor: base }),
      expect.objectContaining({ orderId: credit.orderId, reason: 'order_change', amountMinor: -238 }),
      expect.objectContaining({ orderId: fee.orderId, reason: 'unrecovered_processor_cost', amountMinor: -85 }),
    ]));
    const result = await inspect();
    expect(result).toEqual({ amountMinor: 1189, positions });
    expect(await inspect()).toEqual(result);
    for (const preview of [inspectPayout, inspectSubscriptionPayout]) {
      expect(await tx(c => preview(c, scope, run, clock, sb.fake.account))).toMatchObject({
        available: [], availableMinor: -85, adjustments: [{ orderId: fee.orderId, amountMinor: -85 }],
      });
    }
    expect(await tx(c => schedulePayout(c, scope, run, clock, undefined, sb.fake.account))).toBeNull();
    expect(await tx(c => schedulePayout(c, scope, run, clock, undefined, sb.fake.account,
      () => { throw new Error('unexpected reservation'); }, 'withResiduals'))).toBeNull();
    for (const [actor, path] of [[makerA, '/v1/maker/payouts'], [founderA, desk]]) {
      const page = await api(sb, actor, 'GET', path);
      expect(page.status).toBe(200);
      expect(page.body).toMatchObject({ availableMinor: 0, batches: [], lines: [
        { state: 'reversed', amountMinor: 0 }, { state: 'reversed', amountMinor: 0 },
      ] });
      expect(page.body.adjustments.some((a: object) => 'standalone' in a)).toBe(false);
    }
    expect((await sb.deps.pool.query(`SELECT FROM payout_batches UNION ALL SELECT FROM payout_items
      UNION ALL SELECT FROM payout_execution_commands UNION ALL SELECT FROM payout_settlements`)).rows).toEqual([]);
  });

  it('requires the exact account, payout scope and enabled maker, and sustained coverage for an increase', async () => {
    const { payableId } = await order({ delta: 300 });
    sb.clock.set(cutoff);
    for (const account of [null, ' ', 'acct_other']) expect(await inspect(run, account)).toBeNull();
    for (const wrong of [{ makerId: randomUUID() }, { currency: 'EUR' }, { marketId: randomUUID() }]) {
      await expect(tx(c => inspectStandaloneRetained(c, { ...scope, ...wrong }, run, clock, sb.fake.account)))
        .rejects.toThrow('payout_scope_mismatch');
    }
    await sb.deps.pool.query("UPDATE makers SET provider_status='pending' WHERE id=$1", [scope.makerId]);
    expect(await inspect()).toBeNull();
    await sb.deps.pool.query("UPDATE makers SET provider_status='enabled' WHERE id=$1", [scope.makerId]);
    await sb.deps.pool.query("UPDATE markets SET state='paused' WHERE id=$1", [scope.marketId]);
    expect(await inspect()).toBeNull();
    await sb.deps.pool.query("UPDATE markets SET state='active' WHERE id=$1", [scope.marketId]);
    expect(await inspect()).toMatchObject({ amountMinor: 1750 });
    await signal(payableId, 1749);
    sb.clock.advance(1);
    await signal(payableId, 1750);
    expect(await inspect()).toBeNull();
  });

  it('defers a held group together, blocks a held mandatory cost and checks scope holds', async () => {
    const first = await order({ delta: -300 });
    const second = await order();
    const fee = await order({ fee: 85 });
    const releaseCredit = await hold(first.payableId);
    const releaseCost = await hold(fee.payableId);
    sb.clock.set(cutoff);
    expect(await inspect()).toBeNull();
    await releaseCost();
    const waiting = await inspect();
    expect(waiting?.amountMinor).toBe(1427);
    expect(waiting?.positions.map(a => a.orderId).sort()).toEqual([second.orderId, fee.orderId].sort());
    const releaseScope = await hold(null);
    await releaseCredit();
    expect(await inspect()).toBeNull();
    await releaseScope();
    expect(await inspect()).toMatchObject({ amountMinor: 2701 });
  });

  it.each([1512, 1600])('leaves the credit and %i-cent cost unclaimed until the next window covers both', async fee => {
    await order();
    await order({ fee });
    sb.clock.set(cutoff);
    expect(await inspect()).toBeNull();
    expect((await sb.deps.pool.query('SELECT FROM payout_items')).rows).toEqual([]);
    await order();
    sb.clock.set('2027-02-14T05:00:00Z');
    const later = await inspect('2027-02-15');
    expect(later?.amountMinor).toBe(2 * base - fee);
    expect(later?.positions).toHaveLength(3);
  });

  it.each([1, 2])('requires a cent per retained order for a %i-cent balance', async cents => {
    await order();
    await order();
    await order({ fee: base });
    await order({ fee: base - cents });
    sb.clock.set(cutoff);
    if (cents === 1) expect(await inspect()).toBeNull();
    else expect(await inspect()).toMatchObject({ amountMinor: 2 });
  });

  it('checks the minimum, exclusive cutoff, run time and cycle transition', async () => {
    await order();
    expect(await inspect()).toBeNull();
    await order({ cancelAt: cutoff });
    expect(await inspect()).toMatchObject({ amountMinor: base });
    await tx(c => recordPayoutCycle(c, scope, { ...cycle, version: 'raised',
      effectiveAt: new Date('2027-01-02T05:00:00Z'), minimumMinor: base + 1 }));
    expect(await inspect()).toBeNull();
    sb.clock.set('2027-02-14T05:00:00Z');
    expect(await inspect('2027-02-15')).toMatchObject({ amountMinor: 2 * base });
    expect(await inspect()).toBeNull();
    await tx(c => recordPayoutCycle(c, scope, { ...cycle, version: 'later',
      effectiveAt: new Date('2027-02-15T14:00:00Z'), anchor: '2027-03-01' }));
    expect(await inspect('2027-02-15')).toBeNull();
  });

  it('leaves an earned companion to the normal path and cannot reuse its date after release', async () => {
    const earned = await order({ earn: true });
    await order({ fee: 85 });
    const { payableId } = await order();
    sb.clock.set(cutoff);
    expect(await inspect()).toBeNull();
    expect(await tx(c => inspectPayout(c, scope, run, clock, sb.fake.account))).toMatchObject({ availableMinor: 2 * base - 85 });
    const release = await hold(payableId);
    expect(await tx(c => schedulePayout(c, scope, run, clock, undefined, sb.fake.account))).toMatchObject({ netMinor: base - 85 });
    await release();
    expect(await inspect()).toBeNull();
    sb.clock.set('2027-02-14T05:00:00Z');
    // The fee in the earlier batch is no longer due.
    expect(await inspect('2027-02-15')).toMatchObject({ amountMinor: base, positions: [{ amountMinor: base }] });
    // A debit on a previously claimed sale must not disappear behind the new credit.
    await sb.deps.pool.query(`INSERT INTO maker_adjustments
      (adjustment_key,maker_id,seller_order_id,currency,amount_minor,reason,created_at)
      VALUES ('synthetic-cost',$1,$2,'USD',-1,'processor_cost_correction',$3)`, [scope.makerId, earned.orderId, clock()]);
    expect(await inspect('2027-02-15')).toBeNull();
  });

  it('rejects an unverified change instead of treating the original credit as the full amount', async () => {
    const { orderId } = await order({ delta: -300 });
    sb.clock.set(cutoff);
    expect(await inspect()).toMatchObject({ amountMinor: 1274 });
    await sb.deps.pool.query("UPDATE revision_settlements SET evidence='{}' WHERE seller_order_id=$1", [orderId]);
    expect(await inspect()).toBeNull();
  });

  async function enrollForRenewal(route: 'earnings' | 'website') {
    await sb.deps.pool.query("INSERT INTO role_grants(person_id,role,granted_at) VALUES ($1,'ADM',$2)", [founderA, start]);
    const agreement = await enroll(sb, new FakeSubscriptionGateway(sb.clock));
    await agreement.choose(route);
    return agreement.agreementId;
  }

  it.each(['earnings', 'website'] as const)('checks %s priority on the same Basic calendar before invoice issuance', async route => {
    await enrollForRenewal(route);
    await order();
    sb.clock.set('2027-02-01T05:00:00Z');
    // Month one ended. No invoice has opened a new Premium grace interval yet.
    if (route === 'earnings') expect(await inspect()).toBeNull();
    else expect(await inspect()).toMatchObject({ amountMinor: base });
    expect((await sb.deps.pool.query("SELECT FROM subscription_invoices WHERE kind='renewal'")).rows).toEqual([]);
  });

  it('reads a committed hold after waiting on the same maker lock', async () => {
    const { payableId } = await order();
    sb.clock.set(cutoff);
    const blocker = await sb.deps.pool.connect();
    try {
      await blocker.query('BEGIN');
      await recordPayoutSignal(blocker, scope, {
        kind: 'hold', reference: randomUUID(), reason: 'review', payableId, observedAt: clock(),
      });
      const { rows: [{ pid }] } = await blocker.query('SELECT pg_backend_pid() AS pid');
      const pending = inspect();
      await vi.waitFor(async () => expect((await sb.deps.pool.query(
        'SELECT FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rows).toHaveLength(1));
      await blocker.query('COMMIT');
      expect(await pending).toBeNull();
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
  });

  it('cannot substitute a retained order for a partial sale or a missing residual proof', async () => {
    const agreementId = await enrollForRenewal('earnings');
    await releaseEarnings(sb);
    sb.clock.set('2027-02-01T05:00:00Z');
    const invoice = await tx(c => materializeRenewal(c, agreementId, clock(), sb.clock, policy));
    if (invoice.status !== 'issued') throw new Error(invoice.status);
    expect(await tx(c => collectRenewalEarnings(c, invoice.invoiceId, sb.clock, policy, sb.fake.account)))
      .toMatchObject({ status: 'settled', remainingMinor: 6401 });
    await tx(c => recordPayoutCycle(c, scope, {
      ...cycle, plan: 'premium', cadence: 'weekly', version: 'premium', anchor: '2027-02-08', effectiveAt: clock(),
    }));
    await order();
    sb.clock.set('2027-02-07T05:00:00Z');
    const proof = () => tx(c => subscriptionPayoutResiduals(c, scope, sb.clock, sb.fake.account, clock()));
    const residual = await proof();
    expect(residual?.eligibleMinor).toBe(6401);
    expect(await inspect('2027-02-08')).toBeNull();
    await hold(residual!.items[0].payableId);
    await order({ delta: -300 });
    sb.clock.set('2027-02-14T05:00:00Z');
    expect(await proof()).toBeNull();
    expect(await inspect('2027-02-15')).toBeNull();
  });

  it('requires a timely independent Finance release even if a standalone signal cleared the desk hold', async () => {
    await order();
    const { holdId } = await order({ fee: 85, safeguard: true });
    sb.clock.set(cutoff);
    expect(await inspect()).toBeNull();
    await tx(async c => {
      await c.query('SAVEPOINT signal_only');
      await recordPayoutSignal(c, scope, {
        kind: 'release', holdRef: 'desk:' + holdId, reason: 'synthetic', reference: randomUUID(), observedAt: clock(),
      });
      expect(await inspectStandaloneRetained(c, scope, run, clock, sb.fake.account)).toBeNull();
      await c.query('ROLLBACK TO SAVEPOINT signal_only');
    });
    sb.clock.advance(1);
    expect((await api(sb, SANDBOX_IDS.people.founderB, 'POST', desk + '/safeguards/' + holdId + '/release',
      { reason: 'Independent verification completed' })).status).toBe(200);
    expect(await tx(c => inspectStandaloneRetained(c, scope, run, () => new Date(cutoff), sb.fake.account))).toBeNull();
    expect(await inspect()).toMatchObject({ amountMinor: base - 85 });
  });

  it('rejects an unsigned additional credit on the same cancellation', async () => {
    const { orderId } = await order();
    sb.clock.set(cutoff);
    expect(await inspect()).toMatchObject({ amountMinor: base });
    await sb.deps.pool.query(`INSERT INTO maker_adjustments
      (adjustment_key,maker_id,seller_order_id,currency,amount_minor,reason,created_at)
      VALUES ('synthetic-unsigned',$1,$2,'USD',1,'customer_late_cancel_retained',$3)`, [scope.makerId, orderId, clock()]);
    expect(await inspect()).toBeNull();
  });

  it('uses the P03-14 reviewed no-show evidence after the pickup hold expires', async () => {
    const { orderId } = await order({ delta: 300, missedPickup: true });
    sb.clock.set(cutoff);
    expect(await inspect()).toMatchObject({ amountMinor: 1750, positions: [{ orderId }, { orderId }] });
    // A resolved attempt preserves the site check. The follow-up disposition
    // can still change, so require the expiry fact again on the next read.
    await expect(sb.deps.pool.query('UPDATE handoff_attempts SET site_verified=NULL WHERE seller_order_id=$1', [orderId]))
      .rejects.toThrow('a resolved attempt keeps its facts');
    await sb.deps.pool.query('UPDATE handoff_attempts SET disposition=NULL WHERE seller_order_id=$1', [orderId]);
    expect(await inspect()).toBeNull();
  });
});

describe('P06-12AI · retained proceeds before offsets', () => {
  const credit = (amountMinor: number) => ({
    adjustmentId: randomUUID(), orderId: randomUUID(), reason: 'customer_late_cancel_retained', amountMinor,
  });
  const cost = (amountMinor: number) => ({ ...credit(-amountMinor), reason: 'unrecovered_processor_cost' });
  const price = (orderId: string, amountMinor: number) => ({
    adjustmentId: randomUUID(), orderId, reason: 'order_change', amountMinor,
  });
  const signed = (positions: { adjustmentId: string }[]) => new Set(positions.map(p => p.adjustmentId));

  it('follows credit order even when a price change appears first and a fee spans two credits', () => {
    const a = credit(110), b = credit(50);
    const less = price(a.orderId, -20), more = price(b.orderId, 10), final = price(a.orderId, 1);
    const fee = cost(95), second = cost(4);
    const positions = [more, a, fee, less, b, second, final];
    const snapshot = structuredClone(positions);
    const result = reconcileRetained(positions, signed(positions));
    expect(result).toEqual({
      amountMinor: 52, lines: [
        { orderId: a.orderId, creditId: a.adjustmentId, changeIds: [less.adjustmentId, final.adjustmentId],
          saleMinor: 91, proceedsMinor: 1, costShares: [
            { orderId: fee.orderId, adjustmentId: fee.adjustmentId, amountMinor: 90 },
          ] },
        { orderId: b.orderId, creditId: b.adjustmentId, changeIds: [more.adjustmentId],
          saleMinor: 60, proceedsMinor: 51, costShares: [
            { orderId: fee.orderId, adjustmentId: fee.adjustmentId, amountMinor: 5 },
            { orderId: second.orderId, adjustmentId: second.adjustmentId, amountMinor: 4 },
          ] },
      ],
    });
    expect(reconcileRetained(positions, signed(positions))).toEqual(result);
    expect(positions).toEqual(snapshot);
  });

  it('requires each signed position exactly once and binds each change to its own positive credit', () => {
    const a = credit(5), b = credit(100), fee = cost(1);
    const valid = [a, b, fee];
    expect(reconcileRetained(valid, signed([a, b]))).toBeNull();
    expect(reconcileRetained(valid, signed([a, b, cost(1)]))).toBeNull();
    for (const malformed of [null, [null], [{ ...a, reason: undefined }], [{ ...a, payableId: randomUUID() }]]) {
      expect(reconcileRetained(malformed, signed([a]))).toBeNull();
    }
    expect(reconcileRetained([a, b], signed(valid))).toBeNull();
    expect(reconcileRetained([a, b, b], signed(valid))).toBeNull();
    for (const items of [
      [], [fee], [a, { ...credit(30), orderId: a.orderId }], [a, fee, { ...cost(3), orderId: fee.orderId }],
      [a, { ...fee, orderId: a.orderId }], [a, price(b.orderId, 1)], [a, fee, price(fee.orderId, 1)],
      [a, price(a.orderId, -5), b], [a, price(a.orderId, -6), b], [a, b, cost(104)],
      [a, { ...fee, reason: 'processor_cost_correction' }], [a, { ...fee, reason: 'order_change_reversed' }],
      [a, cost(-5)], [a, credit(-1)], [a, price(a.orderId, 0)], [a, credit(0)], [a, cost(0)],
      [a, { ...fee, orderId: null }], [a, { ...fee, adjustmentId: '' }], [a, { ...fee, orderId: ' ' }],
      [a, credit(1.5)], [a, cost(0.5)], [a, credit(NaN)], [a, credit(Infinity)], [a, credit(2 ** 53)],
      [a, credit(Number.MAX_SAFE_INTEGER)], [a, price(a.orderId, Number.MAX_SAFE_INTEGER), cost(6)],
    ]) expect(reconcileRetained(items, signed(items))).toBeNull();
  });

  it('keeps one cent per credit and never loses a cent to a large intermediate total', () => {
    const a = credit(Number.MAX_SAFE_INTEGER), b = credit(2), fee = cost(Number.MAX_SAFE_INTEGER);
    const positions = [a, b, fee];
    const result = reconcileRetained(positions, signed(positions));
    expect(result?.amountMinor).toBe(2);
    expect(result?.lines.map(line => line.proceedsMinor)).toEqual([1, 1]);
    expect(result?.lines.map(line => line.costShares[0].amountMinor)).toEqual([Number.MAX_SAFE_INTEGER - 1, 1]);
    expect(reconcileRetained([a], signed([a]))).toMatchObject({
      amountMinor: Number.MAX_SAFE_INTEGER, lines: [{ proceedsMinor: Number.MAX_SAFE_INTEGER, costShares: [] }],
    });
  });
});
