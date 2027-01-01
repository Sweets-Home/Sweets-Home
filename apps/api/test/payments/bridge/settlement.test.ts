import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { withTx, type Tx } from '../../../src/db/pool';
import { FakePayoutProvider } from '../../../src/modules/ledger/execution';
import { sandboxBatchPayouts, recordPayoutDestination } from '../../../src/modules/ledger/execution/bridge';
import { ACCOUNTS, accountBalance } from '../../../src/modules/ledger/journals';
import { inspectPayout, recordPayoutCycle, recordPayoutSignal, schedulePayout, type PayoutSignal } from '../../../src/modules/ledger/payouts';
import { recordAudit } from '../../../src/platform/audit';
import { applyRecovery, inspectOffset, readRecovery, reserveOffset } from '../../../src/modules/ledger/recovery';
import { runDueJobs } from '../../../src/platform/jobs';
import { accept, api, drain, getOrderAs, type Sandbox } from '../../../src/sandbox/driver';
import { SANDBOX_IDS as S, CATALOG_IDS as C } from '../../../src/sandbox/seed';
import { freshWorld } from '../../helpers/sandbox';
import { prepare } from '../partial-refunds/fixture';
import { sale } from '../recovery/fixture';

const scope = { makerId: C.makers.a, marketId: S.markets.pilot, currency: 'USD' };
const fin = S.people.founderA;
const runDate = '2026-12-16';
const cutoff = '2026-12-16T06:00Z';
const run = '2026-12-16T14:00Z';
let sb: Sandbox;
let fake: FakePayoutProvider;
const service = () => sandboxBatchPayouts(sb.deps, fake);
const tx = <T>(fn: (client: Tx) => Promise<T>) => withTx(sb.deps.pool, fn);
const rows = async (sql: string, args: unknown[] = []) => (await sb.deps.pool.query(sql, args)).rows;
const signal = (e: PayoutSignal) => tx(c => recordPayoutSignal(c, scope, e));
const destination = (name: string, verified = true) => tx(c => recordPayoutDestination(c, scope, {
  provider: 'fake', environment: 'test', account: sb.fake.account, destination: name,
  reference: randomUUID(), observedAt: sb.clock.now(), verified,
}));
const key = (id: string) => 'payout.send:' + id;
const balance = (account: string) => accountBalance(sb.deps.pool, account);
const tick = async () => {
  sb.clock.advance(300001);
  await runDueJobs(sb.deps, service().handlers);
};
const cmd = (allocationId: string, replaces: string | null = null) => ({ allocationId, attemptId: randomUUID(), replaces });
async function fund(orderId: string) {
  const [{ id, amount_minor }] = await rows('SELECT * FROM payables WHERE seller_order_id=$1', [orderId]);
  await signal({ kind: 'available', reference: randomUUID(), observedAt: new Date('2026-12-14T15:00Z'),
    payableId: id, amountMinor: amount_minor });
  return id as string;
}
async function earn(product = 4000, delivery = 800) {
  const f = await prepare(sb, [{ unitPriceMinor: product, quantity: 1 }], 0, 0, delivery);
  await f.complete();
  return { ...f, payableId: await fund(f.orderId) };
}
async function schedule() {
  sb.clock.set(cutoff);
  const batch = await service().schedule(fin, scope, runDate);
  sb.clock.set(run);
  return batch!;
}
beforeEach(async () => {
  ({ sb } = await freshWorld());
  fake = new FakePayoutProvider(sb.fake.account);
  await destination('fake_a');
  await tx(c => recordPayoutCycle(c, scope, { version: 'v1', plan: 'basic', cadence: 'fortnightly',
    effectiveAt: new Date('2026-12-01T05:00Z'), anchor: runDate, cutoffDaysBefore: 0,
    cutoffTime: '00:00', runTime: '09:00', minimumMinor: 1 }));
});
afterEach(async () => { await sb.app.close(); });

it('settles one provider group into distinct paid allocations and preserves the F2 adjustment and tax exactly once', async () => {
  const f = await prepare(sb);
  await f.complete();
  const result = await api(sb, S.people.makerA, 'POST', '/v1/orders/' + f.orderId + '/missing-items',
    { eventId: randomUUID(), quantity: 1, lineId: f.lineId });
  expect(result.body.amountMinor).toBe(1120);
  await drain(sb);
  const one = await fund(f.orderId);
  const two = await earn(2000, 320);
  const b = await schedule();
  expect(b.netMinor).toBe(5320);
  const command = cmd(b.batchId);
  const queue = () => service().queue(fin, command);
  await Promise.all([queue(), queue()]);
  await tick();
  const clearing = await balance(ACCOUNTS.processorClearing);
  expect(await rows('SELECT * FROM payout_settlements')).toHaveLength(0);
  fake.report(key(command.attemptId), { id: 'paid1', kind: 'paid' });
  const settle = () => service().reconcile(fin, command.attemptId);
  await expect(service().reconcile(S.people.support, command.attemptId)).rejects.toThrow();
  await Promise.all([settle(), settle()]);
  await tick();
  await settle();
  const ref = 'fake_payout:' + command.attemptId;
  expect(await rows('SELECT payout_ref,amount_minor FROM payout_recovery_groups')).toEqual([{ payout_ref: ref, amount_minor: 5320 }]);
  const proof = await rows("SELECT event FROM payout_recovery_events WHERE event->>'kind'='paid'");
  expect(new Set(proof.map(r => r.event.allocationRef)).size).toBe(2);
  expect(await rows("SELECT economic_event_key,provider_ref FROM journals WHERE kind='payout_paid'"))
    .toEqual(expect.arrayContaining([one, two.payableId].map(id => ({ economic_event_key: 'payout-paid:' + id, provider_ref: ref }))));
  expect(await balance(ACCOUNTS.processorClearing)).toBe(clearing - 5320);
  expect(await balance(ACCOUNTS.makerPayable)).toBe(0);
  expect(await balance(ACCOUNTS.taxPayable)).toBe(-180);
  expect(await rows('SELECT * FROM maker_adjustments')).toHaveLength(1);
  expect(await rows('SELECT * FROM payout_settlements')).toHaveLength(1);
  await expect(rows('DELETE FROM payout_settlement_lines')).rejects.toThrow(/append-only/);
});

it('keeps a bridge-paid $41.60 sale linked to its later settled $10.60 remedy and one $8.40 receivable', async () => {
  const f = await prepare(sb, [{ unitPriceMinor: 1000, quantity: 1 }, { unitPriceMinor: 3000, quantity: 1 }]);
  await f.complete();
  await fund(f.orderId);
  const order = cmd((await schedule()).batchId);
  await service().queue(fin, order);
  await tick();
  fake.report(key(order.attemptId), { kind: 'paid', id: 'settlement' });
  await tick();
  expect(await balance(ACCOUNTS.makerPayable)).toBe(0);
  sb.clock.advance(1000);
  const response = await api(sb, S.people.makerA, 'POST', '/v1/orders/' + f.orderId + '/missing-items',
    { lineId: f.lineId });
  expect(response.body.amountMinor).toBe(1060);
  await drain(sb);
  const [capture] = await rows("SELECT * FROM payment_attempts WHERE seller_order_id=$1 AND status='succeeded'", [f.orderId]);
  const original = { ...scope, sellerOrderId: f.orderId, paymentAttemptId: capture.id,
    account: capture.provider_account, chargeRef: capture.provider_object_id };
  const open = () => tx(c => applyRecovery(c, original, { kind: 'receivable',
    id: 'recover', actor: fin, refundId: response.body.refundId }, () => sb.clock.now()));
  await Promise.all([open(), open()]);
  expect(await balance(ACCOUNTS.makerPayable)).toBe(0);
  expect(await balance('asset:maker_receivable')).toBe(840);
  expect(await tx(c => readRecovery(c, original, fin))).toMatchObject({
    paidMinor: 4160, correctedProceedsMinor: 3320, platformReversalMinor: 220,
  });
});

async function debt(clock?: () => Date) {
  const f = await sale(sb);
  const apply = (event: Parameters<typeof applyRecovery>[2]) => tx(c => applyRecovery(c, f.scope, event, clock));
  await apply({ id: 'old', actor: fin, kind: 'paid', payableId: f.payableId, payoutMinor: 4160, amountMinor: 4160,
    payoutRef: 'old_group', allocationRef: 'old_alloc', paidAt: '2026-12-03T15:00:00Z' });
  await f.settle();
  await apply({ id: 'debt', actor: fin, kind: 'receivable', refundId: f.refundId });
  const offset = { id: 'reserve', refundId: f.refundId, authorizationRef: 'terms', amountMinor: 840 };
  await apply({ ...offset, actor: fin, kind: 'authorized', method: 'offset', id: 'auth' });
  return { ...f, apply, offset: { ...offset, scope: f.scope } };
}

// Preview the recovery leg in isolation. The standalone payout reader still
// excludes paid-order debits until it can prove this exact adjustment.
async function offsetCase() {
  const now = () => sb.clock.now();
  const old = await debt(now);
  sb.clock.set(cutoff);
  const [{ id: grantId, market_id: marketId }] = await rows(
    "SELECT id,market_id FROM role_grants WHERE person_id=$1 AND role='FIN' AND revoked_at IS NULL ORDER BY id", [fin]);
  const authority = { personId: fin, grantId: String(grantId), marketId: marketId as string | null, expiresAt: null as number | null };
  const batch = { ...scope, account: sb.fake.account, batchId: randomUUID(), availableMinor: 1512,
    minimumMinor: 672, runAt: Date.parse(run), authority };
  const { scope: recovery, ...fields } = old.offset;
  const claim = { ...fields, actor: fin };
  const read = () => tx(c => inspectOffset(c, recovery, claim, batch, now));
  return { old, read, claim, batch, now };
}

async function waitForOffsetLock(c: Tx) {
  const { rows: [{ pid }] } = await c.query('SELECT pg_backend_pid() AS pid');
  await vi.waitFor(async () => expect(await rows(
    'SELECT FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).toHaveLength(1), { timeout: 5000 });
}

it('P06-12AL · verifies exact Finance and receivable proof at the minimum without claiming funds', async () => {
  const { old, read, claim, batch } = await offsetCase();
  const before = await rows('SELECT event_id,journal_id FROM payout_recovery_events ORDER BY sequence');
  const saved = await read();
  const [{ id }] = await rows('SELECT id FROM maker_adjustments WHERE seller_order_id=$1', [old.scope.sellerOrderId]);
  expect(saved).toMatchObject({ scope: old.scope, event: { ...claim, kind: 'offset', batchId: batch.batchId,
    availableMinor: 1512 }, authorizationId: 'auth', adjustmentId: id, netMinor: 672, minimumMinor: 672,
    authority: batch.authority, correction: { principalMinor: 840, refundId: old.refundId } });
  expect(await read()).toEqual(saved);
  expect([saved, saved.scope, saved.event, saved.authority, saved.correction].every(Object.isFrozen)).toBe(true);
  batch.minimumMinor++;
  await expect(read()).rejects.toThrow(/minimum/);
  expect(await rows('SELECT event_id,journal_id FROM payout_recovery_events ORDER BY sequence')).toEqual(before);
  expect(await balance('asset:maker_receivable')).toBe(840);
  expect(await rows("SELECT FROM payout_batches UNION ALL SELECT FROM journals WHERE kind='recovery_offset'")).toEqual([]);
});

it('P06-12AL · rejects mismatched actor, grant, scope, account, stale reads and invalid offset commands', async () => {
  const { old, claim, batch, now } = await offsetCase();
  const read = (b: Parameters<typeof inspectOffset>[3] = batch, cmd: Parameters<typeof inspectOffset>[2] = claim) =>
    tx(c => inspectOffset(c, old.scope, cmd, b, now));
  for (const fields of [{ makerId: randomUUID() }, { marketId: randomUUID() }, { currency: 'EUR' },
    { account: 'other' }, { authority: { ...batch.authority, grantId: randomUUID() } },
    { authority: { ...batch.authority, personId: S.people.support } }, { minimumMinor: 0 }, { runAt: NaN }]) {
    await expect(read({ ...batch, ...fields })).rejects.toThrow();
  }
  for (const fields of [{ actor: S.people.support }, { authorizationRef: 'other' }, { amountMinor: 0 },
    { amountMinor: 841 }, { refundId: randomUUID() }, { id: 'old' }]) {
    await expect(read({ ...batch, minimumMinor: 1 }, { ...claim, ...fields })).rejects.toThrow();
  }
  await expect(tx(async c => {
    await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    return inspectOffset(c, old.scope, claim, batch, now);
  })).rejects.toThrow(/isolation/);
  const partial = await read(batch, { ...claim, amountMinor: 800 });
  expect(partial).toMatchObject({ netMinor: 712, correction: { principalMinor: 840 } });
  expect(await read()).toMatchObject({ netMinor: 672 });
});

it('P06-12AL · prevents reuse of consumed authority or capacity and never accepts an existing claim as a quote', async () => {
  const { old, read, claim, batch, now } = await offsetCase();
  const saved = await read();
  await tx(c => reserveOffset(c, old.scope, claim, { ...scope, batchId: batch.batchId, availableMinor: 1512 }, now));
  await expect(read()).rejects.toThrow();
  const other = { ...claim, id: 'next' };
  const next = { ...batch, batchId: randomUUID() };
  await expect(tx(c => inspectOffset(c, old.scope, other, next, now))).rejects.toThrow(/authorization/);
  const terms = { ...other, authorizationRef: 'more' };
  await tx(c => applyRecovery(c, old.scope, { ...terms, id: 'new_auth', kind: 'authorized', method: 'offset' }, now));
  await expect(tx(c => inspectOffset(c, old.scope, terms, next, now))).rejects.toThrow(/debt cap/);
  expect(saved.event.id).toBe('reserve');
  expect(await rows("SELECT FROM payout_recovery_events WHERE event->>'kind'='offset'")).toHaveLength(1);
});

it('P06-12AL · holds the sale through the read and observes a competing recovery hold in either lock order', async () => {
  const { old, read, claim, batch, now } = await offsetCase();
  const hold = { kind: 'held' as const, actor: fin, id: 'pause', holdId: 'review', refundId: old.refundId };
  const c = await sb.deps.pool.connect();
  try {
    await c.query('BEGIN');
    const saved = await inspectOffset(c, old.scope, claim, batch, now);
    const pending = tx(w => applyRecovery(w, old.scope, hold, now));
    await waitForOffsetLock(c);
    await c.query('COMMIT');
    await pending;
    await expect(read()).rejects.toThrow(/held/);
    await c.query('BEGIN');
    await applyRecovery(c, old.scope, { ...hold, kind: 'released', id: 'release' }, now);
    const fresh = read();
    await waitForOffsetLock(c);
    await c.query('COMMIT');
    expect(await fresh).toEqual({ ...saved, through: 'release' });
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
});

it('P06-12AL · checks posted tier terms after the competing writer commits', async () => {
  const { read } = await offsetCase();
  const c = await sb.deps.pool.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended('tier-recourse:terms',0))");
    await recordAudit(c, { actorId: fin, subjectId: randomUUID(), subjectType: 'correction_line',
      action: 'tier.posted', marketId: scope.marketId, after: { recourseRef: 'TERMS' }, at: sb.clock.now() });
    const pending = read().catch((e: unknown) => e);
    await waitForOffsetLock(c);
    await c.query('COMMIT');
    expect(await pending).toMatchObject({ message: expect.stringMatching(/tier correction/) });
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
});

it.each(['snapshot', 'deadline', 'grant'])('P06-12AL · checks %s across the final tier wait', async mode => {
  const { read, claim, batch, old } = await offsetCase();
  const initial = await read();
  if (mode === 'grant') {
    batch.authority.expiresAt = +sb.clock.now() + 1;
    await rows('UPDATE role_grants SET expires_at=$2 WHERE id=$1',
      [batch.authority.grantId, new Date(batch.authority.expiresAt)]);
    await rows("INSERT INTO role_grants (person_id,role,market_id,granted_at) VALUES ($1,'FIN',$2,$3)",
      [fin, scope.marketId, sb.clock.now()]);
  }
  if (mode === 'deadline') sb.clock.set(run);
  const c = await sb.deps.pool.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended('tier-recourse:terms',0))");
    const pending = read().catch((e: unknown) => e);
    await waitForOffsetLock(c);
    old.scope.account = 'changed';
    claim.id = 'changed';
    batch.authority.grantId = randomUUID();
    batch.runAt += 100;
    sb.clock.advance(1);
    await c.query('COMMIT');
    if (mode === 'snapshot') expect(await pending).toEqual(initial);
    else expect(await pending).toMatchObject({
      message: mode === 'deadline' ? 'Invalid offset timeline' : 'Offset authority changed',
    });
    expect(await rows("SELECT FROM payout_recovery_events WHERE event->>'kind'='offset'")).toEqual([]);
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
});

it('F5 locks one authorized offset against $20, pays $11.60 and clears the original debt only on verified payment', async () => {
  const old = await debt();
  await earn(2000, 320);
  sb.clock.set(cutoff);
  const reserve = () => service().schedule(fin, scope, runDate, old.offset);
  await expect(service().schedule(fin, scope, runDate, { ...old.offset, authorizationRef: 'wrong' })).rejects.toThrow();
  const [a, b] = await Promise.all([reserve(), reserve()]);
  expect(a).toEqual(b);
  expect(a).toMatchObject({ netMinor: 1160, offsetMinor: 840, offsetRef: 'reserve' });
  await expect(service().schedule(fin, scope, runDate, { ...old.offset, amountMinor: 839 })).rejects.toThrow();
  await expect(old.apply({ kind: 'collected', id: 'pre_queue', actor: fin, claimId: old.offset.id,
    balanceRef: 'no_receipt', amountMinor: 840 })).rejects.toThrow(/verified payout settlement/);
  sb.clock.set(run);
  const order = cmd(a!.batchId);
  await service().queue(fin, order);
  await old.apply({ kind: 'held', id: 'pause', actor: fin, refundId: old.refundId, holdId: 'debt-hold' });
  await tick();
  expect(fake.lookup(key(order.attemptId))).toBeUndefined();
  await old.apply({ kind: 'released', id: 'resume', actor: fin, refundId: old.refundId, holdId: 'debt-hold' });
  await tick();
  expect(fake.lookup(key(order.attemptId))?.instruction.amountMinor).toBe(1160);
  expect(await balance('asset:maker_receivable')).toBe(840);
  const clearing = await balance(ACCOUNTS.processorClearing);
  await expect(old.apply({ kind: 'collected', id: 'early', actor: fin, claimId: old.offset.id,
    balanceRef: 'unverified', amountMinor: 840 })).rejects.toThrow();
  fake.report(key(order.attemptId), { kind: 'paid', id: 'provider_paid' });
  await tick();
  await service().reconcile(fin, order.attemptId);
  expect(await balance(ACCOUNTS.processorClearing)).toBe(clearing - 1160);
  expect(await balance('asset:maker_receivable')).toBe(0);
  expect(await balance('liability:payout_offset')).toBe(0);
  expect(await balance(ACCOUNTS.makerPayable)).toBe(0);
  const recovery = await tx(c => readRecovery(c, old.scope, fin));
  expect(recovery.correctedProceedsMinor).toBe(3320);
  expect(recovery.debts[0]).toMatchObject({ remainingMinor: 0, collectedMinor: 840, reservedMinor: 0 });
  await expect(old.apply({ refundId: old.refundId, amountMinor: 840, actor: fin, id: 'again', kind: 'authorized', method: 'reversal',
    authorizationRef: 'second' })).rejects.toThrow();
  expect(await rows("SELECT * FROM journals WHERE kind='recovery_offset'")).toHaveLength(1);
});

it('F7 verifies replacement destination, keeps the failed send and records only the replacement payment', async () => {
  await earn();
  const b = await schedule();
  const first = cmd(b.batchId);
  await service().queue(fin, first);
  fake.loseNextResponse = true;
  await tick();
  const next = cmd(b.batchId, first.attemptId);
  await expect(service().queue(fin, next)).rejects.toThrow();
  fake.report(key(first.attemptId), { id: 'reject', kind: 'failed' });
  fake.report(key(first.attemptId), { id: 'return', kind: 'returned', currency: 'USD', amountMinor: 4160, balanceRef: 'ret' });
  fake.report(key(first.attemptId), { id: 'review', kind: 'destinationVerified', destination: 'fake_b' });
  await tick();
  await expect(service().queue(fin, next)).rejects.toThrow();
  await destination('fake_b');
  await service().queue(fin, next);
  await tick();
  expect(await rows("SELECT * FROM journals WHERE kind='payout_paid'")).toHaveLength(0);
  fake.report(key(next.attemptId), { id: 'paid', kind: 'paid' });
  await tick();
  expect((await service().read(fin, b.batchId)).settledBy).toBe(next.attemptId);
  expect(await rows("SELECT provider_ref FROM journals WHERE kind='payout_paid'"))
    .toEqual([{ provider_ref: 'fake_payout:' + next.attemptId }]);
});

it('rechecks scoped holds after a real scheduler lock wait and before the fake send', async () => {
  const f = await earn();
  const b = await schedule();
  const first = cmd(b.batchId);
  const holder = await sb.deps.pool.connect();
  try {
    await holder.query('BEGIN');
    await recordPayoutSignal(holder, scope, { kind: 'hold', payableId: f.payableId, reference: 'one',
      reason: 'review', observedAt: sb.clock.now() });
    const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() pid');
    const pending = service().queue(fin, first).then(() => 'queued', () => 'held');
    await vi.waitFor(async () => expect((await rows(
      'SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).length).toBeGreaterThan(0));
    await holder.query('COMMIT');
    expect(await pending).toBe('held');
  } finally { await holder.query('ROLLBACK'); holder.release(); }
  await signal({ kind: 'release', reference: 'r1', holdRef: 'one', reason: 'released', observedAt: sb.clock.now() });
  await service().queue(fin, first);
  fake.beforeDispatch = async () => signal({ kind: 'hold', reference: 'all', payableId: null,
    reason: 'destination', observedAt: sb.clock.now() });
  await tick();
  expect(fake.lookup(key(first.attemptId))).toBeUndefined();
  fake.beforeDispatch = undefined;
  await signal({ kind: 'release', reference: 'r2', holdRef: 'all', reason: 'verified', observedAt: sb.clock.now() });
  await tick();
  expect(fake.lookup(key(first.attemptId))).toBeDefined();
});

it('fails closed on a lost provider balance even after a later positive signal and on unverified destination', async () => {
  const f = await earn();
  const b = await schedule();
  const first = cmd(b.batchId);
  await destination('fake_a', false);
  await expect(service().queue(fin, first)).rejects.toThrow();
  sb.clock.advance(1);
  await destination('fake_a');
  await service().queue(fin, first);
  await signal({ kind: 'unavailable', reference: 'lost', payableId: f.payableId, amountMinor: 0, observedAt: sb.clock.now() });
  sb.clock.advance(1);
  await signal({ kind: 'available', reference: 'back', payableId: f.payableId, amountMinor: 4160, observedAt: sb.clock.now() });
  await tick();
  expect(fake.lookup(key(first.attemptId))).toBeUndefined();
});

it('rolls back all settlement rows and the paid marker if a canonical journal conflicts', async () => {
  const f = await earn();
  const order = cmd((await schedule()).batchId);
  await service().queue(fin, order);
  await tick();
  fake.report(key(order.attemptId), { kind: 'paid', id: 'provider_paid' });
  await rows(`INSERT INTO journals(economic_event_key,kind,seller_order_id,currency,posting_count,posted_at)
    VALUES ($1,'conflicting_import',$2,'USD',0,$3)`, ['payout-paid:' + f.payableId, f.orderId, sb.clock.now()]);
  await expect(service().reconcile(fin, order.attemptId)).rejects.toThrow();
  expect((await service().read(fin, order.allocationId)).settledBy).toBeNull();
  expect(await rows('SELECT * FROM payout_settlements')).toHaveLength(0);
  expect(await rows('SELECT * FROM payout_recovery_groups')).toHaveLength(0);
  expect(await rows('SELECT * FROM payout_settlement_lines')).toHaveLength(0);
  expect(await rows("SELECT * FROM journals WHERE kind='payout_paid'")).toHaveLength(0);
});

it('does not suppress actual payment evidence when the destination is held after dispatch', async () => {
  await earn();
  const order = cmd((await schedule()).batchId);
  await service().queue(fin, order);
  await tick();
  await destination('fake_a', false);
  await signal({ kind: 'hold', reference: 'late', payableId: null, observedAt: sb.clock.now(), reason: 'review' });
  fake.report(key(order.attemptId), { id: 'paid_held', kind: 'paid' });
  await tick();
  expect((await service().read(fin, order.allocationId)).settledBy).toBe(order.attemptId);
  expect(await balance(ACCOUNTS.makerPayable)).toBe(0);
});

it('blocks an adjusted sale that no longer matches the sealed schedule before dispatch', async () => {
  const f = await earn();
  const order = cmd((await schedule()).batchId);
  await service().queue(fin, order);
  const response = await api(sb, S.people.makerA, 'POST', '/v1/orders/' + f.orderId + '/missing-items',
    { lineId: f.lineId });
  expect(response.status).toBe(200);
  await tick();
  expect(fake.lookup(key(order.attemptId))).toBeUndefined();
  expect(await rows('SELECT * FROM payout_settlements')).toHaveLength(0);
});

it('rejects a scheduled offset that never reserved any recovery capacity', async () => {
  await earn();
  sb.clock.set(cutoff);
  const b = await tx(c => schedulePayout(c, scope, runDate, () => sb.clock.now(),
    async () => ({ reference: 'orphan', amountMinor: 100 })));
  sb.clock.set(run);
  await expect(service().queue(fin, cmd(b!.batchId))).rejects.toThrow();
});

it('QA records a proved payment with an authorized alternate Finance actor after offset scheduler expires', async () => {
  const old = await debt();
  await earn(2000, 320);
  sb.clock.set(cutoff);
  const actor = S.people.buyer2;
  await rows("INSERT INTO role_grants (person_id,role,market_id,granted_at,expires_at) VALUES ($1,'FIN',$2,$3,$4)",
    [actor, scope.marketId, sb.clock.now(), new Date('2026-12-16T14:06Z')]);
  const b = await service().schedule(actor, scope, runDate, old.offset);
  sb.clock.set(run);
  const order = cmd(b!.batchId);
  await service().queue(fin, order);
  await tick();
  expect(fake.lookup(key(order.attemptId))?.instruction.amountMinor).toBe(1160);
  sb.clock.advance(120000);
  fake.report(key(order.attemptId), { kind: 'paid', id: 'paid' });
  await tick();
  expect(await rows("SELECT status FROM jobs WHERE kind='payout.send'")).toEqual([{ status: 'done' }]);
  expect(await rows('SELECT 1 FROM payout_settlements')).toHaveLength(1);
  await service().reconcile(fin, order.attemptId);
  expect(await balance('asset:maker_receivable')).toBe(0);
  expect(await rows('SELECT 1 FROM payout_settlements')).toHaveLength(1);
  expect(await rows("SELECT 1 FROM journals WHERE kind='recovery_offset'")).toHaveLength(1);
  expect(await rows("SELECT 1 FROM journals WHERE kind='payout_paid' AND provider_ref=$1",
    ['fake_payout:' + order.attemptId])).toHaveLength(1);
});

it('QA verifies that a disputed sale does not prevent another eligible sale from reaching dispatch', async () => {
  const first = await earn();
  await earn(2000, 320);
  const [capture] = await rows("SELECT * FROM payment_attempts WHERE seller_order_id=$1 AND status='succeeded'", [first.orderId]);
  const original = { ...scope, sellerOrderId: first.orderId, paymentAttemptId: capture.id,
    account: capture.provider_account, chargeRef: capture.provider_object_id };
  await tx(c => applyRecovery(c, original, { actor: fin, id: 'issue', kind: 'dispute', amountMinor: 1000,
      deadline: '2026-12-31T13:00:00Z', reason: 'review', disputeRef: 'hold_pay1', evidenceRef: 'receipt' }, () => sb.clock.now()));
  const b = await schedule();
  expect(b.netMinor).toBe(2000);
  expect(await rows('SELECT 1 FROM payout_items')).toHaveLength(1);
  expect(await rows('SELECT 1 FROM payout_items WHERE payable_id=$1', [first.payableId])).toHaveLength(0);
  const preview = await tx(c => inspectPayout(c, scope, runDate, () => sb.clock.now()));
  expect(preview.lines).toContainEqual(expect.objectContaining({ payableId: first.payableId, state: 'held' }));
  const order = cmd(b.batchId);
  await service().queue(fin, order);
  await tick();
  expect(fake.lookup(key(order.attemptId))?.instruction.amountMinor).toBe(2000);
  fake.report(key(order.attemptId), { kind: 'paid', id: 'undisputed' });
  await tick();
  expect(await balance(ACCOUNTS.makerPayable)).toBe(-4160);
});

it('still requires the offset scheduler to be authorized through dispatch', async () => {
  const old = await debt();
  await earn(2000, 320);
  sb.clock.set(cutoff);
  const actor = S.people.buyer2;
  await rows("INSERT INTO role_grants (person_id,role,market_id,granted_at,expires_at) VALUES ($1,'FIN',$2,$3,$4)",
    [actor, scope.marketId, sb.clock.now(), new Date('2026-12-16T14:04Z')]);
  const batch = await service().schedule(actor, scope, runDate, old.offset);
  sb.clock.set(run);
  const order = cmd(batch!.batchId);
  await service().queue(fin, order);
  await tick();
  expect(fake.lookup(key(order.attemptId))).toBeUndefined();
  expect(await balance('asset:maker_receivable')).toBe(840);
});

it('allows a new authorized manual reconciler after the original worker grant expires', async () => {
  const old = await debt();
  await earn(2000, 320);
  sb.clock.set(cutoff);
  const actor = S.people.buyer2;
  await rows("INSERT INTO role_grants (person_id,role,market_id,granted_at,expires_at) VALUES ($1,'FIN',$2,$3,$4)",
    [actor, scope.marketId, sb.clock.now(), new Date('2026-12-16T14:06Z')]);
  const batch = await service().schedule(actor, scope, runDate, old.offset);
  sb.clock.set(run);
  const order = cmd(batch!.batchId);
  await service().queue(actor, order);
  await tick();
  expect(fake.lookup(key(order.attemptId))?.instruction.amountMinor).toBe(1160);
  sb.clock.advance(120000);
  fake.report(key(order.attemptId), { kind: 'paid', id: 'manual' });
  await tick();
  await expect(service().reconcile(actor, order.attemptId)).rejects.toThrow();
  expect(await rows('SELECT 1 FROM payout_settlements')).toHaveLength(0);
  expect(await balance('asset:maker_receivable')).toBe(840);
  await service().reconcile(fin, order.attemptId);
  expect(await rows('SELECT 1 FROM payout_settlements')).toHaveLength(1);
  expect(await balance('asset:maker_receivable')).toBe(0);
});

it('QA net-zero missing item leaves the $20 unrelated payment sendable', async () => {
  const a = await earn(1000, 0);
  const reply = await api(sb, S.people.makerA, 'POST', '/v1/orders/' + a.orderId + '/missing-items', { lineId: a.lineId });
  expect(reply.status).toBe(200);
  await drain(sb);
  const other = await earn(2000, 320);
  const b = await schedule();
  expect(await rows('SELECT payable_id, amount_minor FROM payout_items'))
    .toEqual([{ payable_id: other.payableId, amount_minor: 2000 }]);
  expect(b.netMinor).toBe(2000);
  const order = cmd(b.batchId);
  await service().queue(fin, order);
  await tick();
  expect(fake.lookup(key(order.attemptId))?.instruction.amountMinor).toBe(2000);
  fake.report(key(order.attemptId), { kind: 'paid', id: 'unrelated' });
  await tick();
  expect(await rows("SELECT seller_order_id FROM journals WHERE kind='payout_paid'"))
    .toEqual([{ seller_order_id: other.orderId }]);
  expect(await rows('SELECT amount_minor FROM maker_adjustments WHERE seller_order_id=$1', [a.orderId]))
    .toEqual([{ amount_minor: -840 }]);
  expect(await balance(ACCOUNTS.makerPayable)).toBe(0);
});

async function makerCancellation() {
  const a = await prepare(sb, [{ unitPriceMinor: 2000, quantity: 1 }], 0, 0, 0);
  const maker = S.people.makerA;
  expect((await accept(sb, maker, a.orderId)).status).toBe(202);
  await drain(sb);
  const { body } = await getOrderAs(sb, maker, a.orderId);
  const reply = await api(sb, maker, 'POST', '/v1/orders/' + a.orderId + '/maker-cancel',
    { expectedVersion: body.version, reason: 'test cancellation', disposition: 'waste' });
  expect(reply.status).toBe(200);
  await drain(sb);
  return a.orderId;
}

it('QA unsupported cost cannot consume the unrelated sale in a permanently unqueueable batch', async () => {
  const cancelled = await makerCancellation();
  await earn(2000, 320);
  const b = await schedule();
  expect(b).toBeNull();
  expect(await rows('SELECT * FROM payout_items')).toHaveLength(0);
  expect(await rows('SELECT * FROM payout_batches')).toHaveLength(0);
  const preview = await tx(c => inspectPayout(c, scope, runDate, () => sb.clock.now(), sb.fake.account));
  expect(preview).toMatchObject({
    requiresReview: true,
    reviewAdjustments: [{ orderId: cancelled, amountMinor: -91, journalKind: 'maker_processor_cost' }],
  });
  expect(await balance(ACCOUNTS.makerPayable)).toBe(-1909);
  const standalone = await tx(c => inspectPayout(c, scope, runDate, () => sb.clock.now()));
  expect(standalone).toMatchObject({ availableMinor: 1909, requiresReview: false });
});

it('leaves recovery capacity unreserved while Finance reviews a cancellation cost', async () => {
  const old = await debt();
  await makerCancellation();
  await earn(2000, 320);
  sb.clock.set(cutoff);
  expect(await service().schedule(fin, scope, runDate, old.offset)).toBeNull();
  expect(await rows('SELECT 1 FROM payout_batch_bindings')).toHaveLength(0);
  expect(await tx(c => readRecovery(c, old.scope, fin))).toMatchObject({
    pendingClaims: [], debts: [{ remainingMinor: 840, reservedMinor: 0 }],
  });
});

async function holdPayoutInsert(table: 'payout_execution_events' | 'jobs', work: () => Promise<unknown>) {
  const holder = await sb.deps.pool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query(`LOCK TABLE ${table} IN SHARE MODE`);
    const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() pid');
    const pending = work().then(() => null, error => error);
    await vi.waitFor(async () => expect(await rows(
      'SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND query ILIKE $2',
      [pid, '%INSERT INTO ' + table + '%'])).toHaveLength(1), { timeout: 5000 });
    sb.clock.advance(1000);
    await holder.query('COMMIT');
    return await pending;
  } finally {
    await holder.query('ROLLBACK');
    holder.release();
  }
}

async function temporaryFinance(actor: string, deadline: string) {
  await rows("INSERT INTO role_grants (person_id,role,market_id,granted_at,expires_at) VALUES ($1,'FIN',$2,$3,$4)",
    [actor, scope.marketId, sb.clock.now(), new Date(deadline)]);
}

it.each(['scheduler', 'command'] as const)(
  'QA retains offset scheduler authority until the send decision commits after a real wait (%s expires first)', async first => {
    const old = await debt();
    await earn(2000, 320);
    sb.clock.set(cutoff);
    const scheduler = S.people.buyer2;
    const actor = first === 'scheduler' ? fin : S.people.founderB;
    await temporaryFinance(scheduler, first === 'scheduler' ? '2026-12-16T14:05:01Z' : '2026-12-16T14:10Z');
    if (first === 'command') await temporaryFinance(actor, '2026-12-16T14:05:01Z');
    const b = await service().schedule(scheduler, scope, runDate, old.offset);
    sb.clock.set(run);
    const order = cmd(b!.batchId);
    await service().queue(actor, order);
    expect(await holdPayoutInsert('payout_execution_events', tick)).toBeNull();
    expect(fake.lookup(key(order.attemptId))).toBeUndefined();
    expect(await rows("SELECT 1 FROM payout_execution_events WHERE event->>'kind'='sent'")).toHaveLength(0);
    expect(await rows('SELECT last_error FROM jobs WHERE operation_key=$1', [key(order.attemptId)]))
      .toEqual([{ last_error: 'Payout authority expired' }]);
    expect(await balance('asset:maker_receivable')).toBe(840);
  });

it('rolls back an enqueued job if the offset scheduler grant expires during the insert', async () => {
  const old = await debt();
  await earn(2000, 320);
  sb.clock.set(cutoff);
  const scheduler = S.people.buyer2;
  await temporaryFinance(scheduler, '2026-12-16T14:00:01Z');
  const batch = await service().schedule(scheduler, scope, runDate, old.offset);
  sb.clock.set(run);
  const order = cmd(batch!.batchId);
  const failure = await holdPayoutInsert('jobs', () => service().queue(fin, order));
  expect(failure).toMatchObject({ message: 'Payout authority expired' });
  expect(await rows('SELECT 1 FROM payout_execution_commands')).toHaveLength(0);
  expect(await rows('SELECT 1 FROM jobs WHERE operation_key=$1', [key(order.attemptId)])).toHaveLength(0);
  expect(fake.lookup(key(order.attemptId))).toBeUndefined();
});
