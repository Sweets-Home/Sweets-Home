import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runDueJobs } from '../../../src/platform/jobs';
import { CATALOG_IDS as C, SANDBOX_IDS as S } from '../../../src/sandbox/seed';
import { freshWorld } from '../../helpers/sandbox';
import {
  FakePayoutProvider, sandboxPayouts, type ExecutionBatch, type PayoutCommand,
} from '../../../src/modules/ledger/execution';

const fin = S.people.founderA;
let sb: Awaited<ReturnType<typeof freshWorld>>['sb'];
let provider: FakePayoutProvider;
let batch: ExecutionBatch;
let other: ExecutionBatch;
let first: PayoutCommand;
let second: PayoutCommand;

function fixture(allocationId: string): ExecutionBatch {
  return {
    allocationId, currency: 'USD', amountMinor: 4160, makerId: C.makers.a, marketId: S.markets.pilot,
    runAt: sb.clock.now(), itemsDigest: 'a'.repeat(64), destination: 'fake_destination_a',
    eligible: true, held: false, destinationVerified: true,
  };
}

const command = (b: ExecutionBatch, replaces: string | null = null): PayoutCommand =>
  ({ allocationId: b.allocationId, attemptId: randomUUID(), replaces });
const key = (input: PayoutCommand) => 'payout.send:' + input.attemptId;
// A new handler for every call. Only Postgres and the fake provider survive.
function service() {
  return sandboxPayouts(sb.deps, async (_tx, id) => [batch, other].find(b => b.allocationId === id), provider);
}
const queue = (input = first) => service().queue(fin, input);
const read = (input = first) => service().read(fin, input.allocationId);
const reconcile = (input = first) => service().reconcile(fin, input.attemptId);
async function tick() {
  sb.clock.advance(300_001);
  return runDueJobs(sb.deps, service().handlers);
}
beforeEach(async () => {
  ({ sb } = await freshWorld());
  provider = new FakePayoutProvider(sb.fake.account);
  batch = fixture(randomUUID());
  other = { ...fixture(randomUUID()), itemsDigest: 'b'.repeat(64) };
  first = command(batch);
  second = command(other);
});
afterEach(async () => { await sb.app.close(); });

it('recovers a lost response by original key after restart, with no second send or inferred settlement', async () => {
  const dispatch = vi.spyOn(provider, 'dispatch');
  const lookup = vi.spyOn(provider, 'lookup');
  provider.loseNextResponse = true;
  await Promise.all([queue(), queue()]);
  expect(await tick()).toBe(1);
  expect((await read()).attempts).toMatchObject([{ status: 'sent', attemptId: first.attemptId }]);
  await expect(queue(command(batch, first.attemptId))).rejects.toThrow();
  await tick(); // no reports yet
  expect(lookup).toHaveBeenLastCalledWith(key(first));
  expect((await read()).settledBy).toBeNull();
  batch.held = true; // blocks new sends, never blocks learning an existing outcome
  provider.report(key(first), { id: 'receipt', kind: 'paid' });
  await tick();
  await reconcile();
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(await read()).toMatchObject({ settledBy: first.attemptId, netOutflowMinor: 4160 });
  expect((await read()).history).toHaveLength(2);
  expect((await sb.deps.pool.query('SELECT status FROM jobs WHERE operation_key=$1', [key(first)])).rows)
    .toEqual([{ status: 'done' }]);
});

it('requires both out-of-order return and failure, verified destination and every independent hold release', async () => {
  await queue();
  await tick();
  const replacement = command(batch, first.attemptId);
  provider.report(key(first), { id: 'credit', kind: 'returned', amountMinor: 4160, currency: 'USD', balanceRef: 'balance' });
  await reconcile();
  await expect(queue(replacement)).rejects.toThrow();
  provider.report(key(first), { id: 'reject', kind: 'failed' });
  await reconcile();
  await expect(queue(replacement)).rejects.toThrow();
  provider.report(key(first), { id: 'review', kind: 'destinationVerified', destination: 'fake_destination_b' });
  await reconcile();
  await expect(queue(replacement)).rejects.toThrow();
  batch.destination = 'fake_destination_b';
  const change = (kind: 'held' | 'released', holdId: string) =>
    service().hold(fin, batch.allocationId, { kind, holdId, id: kind + holdId });
  await change('held', 'one');
  await change('held', 'one');
  await change('held', 'two');
  await change('released', 'one');
  await expect(queue(replacement)).rejects.toThrow();
  await change('released', 'two');
  const contenders = await Promise.allSettled([queue(replacement), queue(command(batch, first.attemptId))]);
  expect(contenders.filter(c => c.status === 'fulfilled')).toHaveLength(1);
  await tick();
  const retry = (await read()).attempts.at(-1)!;
  expect(retry).toMatchObject({ destination: batch.destination, replaces: first.attemptId });
  provider.report('payout.send:' + retry.attemptId, { id: 'paid', kind: 'paid' });
  await tick();
  expect(await read()).toMatchObject({ settledBy: retry.attemptId, netOutflowMinor: 4160, retryAllowed: false });
  await reconcile(); // delayed exact replay of the original evidence
  await expect(queue(command(batch, retry.attemptId))).rejects.toThrow();
});

it('reserves attempt, return and evidence identities across allocations and keeps unaffected payouts independent', async () => {
  await queue();
  await expect(queue({ ...second, attemptId: first.attemptId })).rejects.toThrow();
  await queue(second);
  await tick();
  provider.report(key(first), { id: 'one', kind: 'returned', amountMinor: 4160, currency: 'USD', balanceRef: 'shared' });
  provider.report(key(second), { id: 'two', kind: 'returned', amountMinor: 4160, currency: 'USD', balanceRef: 'shared' });
  const results = await Promise.allSettled([reconcile(), reconcile(second)]);
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  const winner = results[0].status === 'fulfilled' ? first : second;
  const loser = winner === first ? second : first;
  expect((await read(loser)).attempts[0].returnRef).toBeNull();
  expect((await read(winner)).attempts[0].returnRef).toBe('shared');
  const hold = { id: 'same', kind: 'held' as const, holdId: 'A' };
  await service().hold(fin, batch.allocationId, hold);
  await expect(service().hold(fin, other.allocationId, hold)).rejects.toThrow();
  await expect(service().hold(fin, batch.allocationId, { ...hold, holdId: 'B' })).rejects.toThrow();
  await expect(sb.deps.pool.query('DELETE FROM payout_execution_events')).rejects.toThrow(/append-only/);
});

it('serializes competing evidence behind a real row lock and rejects changes to settled history', async () => {
  await queue();
  await tick();
  provider.report(key(first), { id: 'result', kind: 'paid' });
  const holder = await sb.deps.pool.connect();
  try {
    await holder.query('BEGIN');
    const { rows: [{ pid }] } = await holder.query(
      'SELECT pg_backend_pid() pid FROM payout_executions WHERE allocation_id=$1 FOR UPDATE', [batch.allocationId]);
    const pending = Promise.all([reconcile(), reconcile()]);
    await vi.waitFor(async () => expect((await sb.deps.pool.query(
      'SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rowCount).toBeGreaterThan(0));
    await holder.query('COMMIT');
    await pending;
  } finally {
    await holder.query('ROLLBACK');
    holder.release();
  }
  provider.report(key(first), { id: 'changed', kind: 'failed' });
  await expect(reconcile()).rejects.toThrow();
  expect((await read()).history).toHaveLength(2);
  expect((await read()).settledBy).toBe(first.attemptId);
});

it('rechecks live source and independent holds at final preflight without stalling unrelated allocations', async () => {
  await queue();
  await queue(second);
  provider.beforeDispatch = async instruction => {
    if (instruction.attemptId === first.attemptId) {
      await service().hold(fin, batch.allocationId, { kind: 'held', id: 'freeze', holdId: 'ops' });
    }
  };
  await tick();
  expect((await read()).attempts).toHaveLength(0);
  expect((await read(second)).attempts).toHaveLength(1);
  provider.beforeDispatch = undefined;
  await service().hold(fin, batch.allocationId, { kind: 'released', id: 'thaw', holdId: 'ops' });
  for (const patch of [{ held: true }, { eligible: false }, { destinationVerified: false },
    { destination: 'changed' }, { itemsDigest: 'c'.repeat(64) }, { amountMinor: 4500 }]) {
    const prior = batch;
    batch = { ...batch, ...patch };
    await tick();
    expect((await read()).attempts).toHaveLength(0);
    batch = prior;
  }
});

it('fences stale leases, restore, wrong account and revoked FIN authority, including on replay', async () => {
  await expect(service().queue(S.people.support, first)).rejects.toThrow();
  await queue();
  sb.deps.config.RESTORE_FENCE = '1';
  expect(await tick()).toBe(0);
  sb.deps.config.RESTORE_FENCE = '0';
  provider.beforeDispatch = async () => sb.clock.advance(61_000);
  await tick();
  expect((await read()).attempts).toHaveLength(0);
  provider.beforeDispatch = undefined;
  provider = new FakePayoutProvider('wrong');
  await expect(queue()).rejects.toThrow();
  provider = new FakePayoutProvider(sb.fake.account);
  await sb.deps.pool.query("UPDATE role_grants SET revoked_at=$1, revoked_by=$3, revoke_reason='fixture' WHERE person_id=$2 AND role='FIN'",
    [sb.clock.now(), fin, S.people.founderB]);
  await expect(queue()).rejects.toThrow();
  await expect(service().read(fin, batch.allocationId)).rejects.toThrow();
  await tick();
  expect((await sb.deps.pool.query('SELECT * FROM payout_execution_events')).rowCount).toBe(0);
});

it('rolls back when the exact release grant expires while inserting the event', async () => {
  const reviewer = S.people.founderB;
  const at = sb.clock.now();
  await sb.deps.pool.query(
    `INSERT INTO role_grants (person_id,role,market_id,granted_at,expires_at)
     VALUES ($1,'FIN',$2,$3,$4)`, [reviewer, batch.marketId, at, new Date(+at + 1000)]);
  await queue();
  await service().hold(fin, batch.allocationId, { id: 'freeze', kind: 'held', holdId: 'risk' });
  const holder = await sb.deps.pool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('LOCK TABLE payout_execution_events IN SHARE MODE');
    const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() pid');
    const release = service().hold(reviewer, batch.allocationId,
      { id: 'thaw', kind: 'released', holdId: 'risk' }).then(() => 'committed', () => 'rejected');
    await vi.waitFor(async () => expect((await sb.deps.pool.query(
      'SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rowCount).toBeGreaterThan(0));
    sb.clock.advance(1000);
    // A different valid grant must not replace the original authority after the wait.
    await sb.deps.pool.query(
      "INSERT INTO role_grants (person_id,role,market_id,granted_at) VALUES ($1,'FIN',$2,$3)",
      [reviewer, batch.marketId, sb.clock.now()]);
    await holder.query('COMMIT');
    const result = await release;
    await tick();
    expect(result).toBe('rejected');
    expect((await read()).activeHolds).toEqual(['risk']);
    expect((await read()).history).toHaveLength(1);
    expect(provider.lookup(key(first))).toBeUndefined();
    await service().hold(reviewer, batch.allocationId, { id: 'thaw', kind: 'released', holdId: 'risk' });
    await tick();
    expect((await read()).activeHolds).toEqual([]);
    expect(provider.lookup(key(first))).toBeDefined();
  } finally {
    await holder.query('ROLLBACK');
    holder.release();
  }
});

// The replacement becomes active exactly as the first grant expires. A fresh
// request may use it, but an in-flight request must retain its original grant.
async function expiringReviewer() {
  const person = S.people.founderB;
  const at = sb.clock.now();
  await sb.deps.pool.query(
    `INSERT INTO role_grants (person_id,role,market_id,granted_at,expires_at)
     VALUES ($1,'FIN',$2,$3,$4), ($1,'FIN',$2,$4,NULL)`,
    [person, batch.marketId, at, new Date(+at + 1000)]);
  return person;
}

async function expireDuringInsert(table: 'jobs' | 'payout_execution_events', write: () => Promise<unknown>) {
  const holder = await sb.deps.pool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query(`LOCK TABLE ${table} IN SHARE MODE`);
    const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() pid');
    const pending = write().then(() => 'committed', () => 'rejected');
    await vi.waitFor(async () => expect((await sb.deps.pool.query(
      'SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rowCount).toBeGreaterThan(0));
    sb.clock.advance(1000);
    await holder.query('COMMIT');
    expect(await pending).toBe('rejected');
  } finally {
    await holder.query('ROLLBACK');
    holder.release();
  }
}

it('rolls back manual reconciliation after the acting grant expires during a paid event insert', async () => {
  await queue();
  await tick();
  provider.report(key(first), { id: 'receipt', kind: 'paid' });
  const person = await expiringReviewer();
  const manual = () => service().reconcile(person, first.attemptId);
  await expireDuringInsert('payout_execution_events', manual);
  expect((await read()).settledBy).toBeNull();
  expect((await read()).history).toHaveLength(1);
  expect(await manual()).toMatchObject({ status: 'paid' });
  expect((await read()).settledBy).toBe(first.attemptId);
  await tick();
  expect((await read()).history).toHaveLength(2);
});

it('pins manual reconciliation to its first grant across lookup and preserves leased processing', async () => {
  await queue();
  await tick();
  provider.report(key(first), { id: 'receipt', kind: 'paid' });
  const person = await expiringReviewer();
  const lookup = provider.lookup.bind(provider);
  vi.spyOn(provider, 'lookup').mockImplementationOnce(operationKey => {
    sb.clock.advance(1000);
    return lookup(operationKey);
  });
  await expect(service().reconcile(person, first.attemptId)).rejects.toThrow();
  expect((await read()).settledBy).toBeNull();
  await tick();
  expect((await read()).settledBy).toBe(first.attemptId);
  expect((await read()).attempts).toHaveLength(1);
});

it('rolls back the command and job when the queue grant expires during enqueue', async () => {
  const person = await expiringReviewer();
  const submit = () => service().queue(person, first);
  await expireDuringInsert('jobs', submit);
  expect((await sb.deps.pool.query('SELECT 1 FROM payout_execution_commands')).rowCount).toBe(0);
  expect((await sb.deps.pool.query('SELECT 1 FROM jobs WHERE operation_key=$1', [key(first)])).rowCount).toBe(0);
  expect(await submit()).toBe(key(first));
  await tick();
  expect((await read()).attempts).toHaveLength(1);
});

async function queuedReplacement() {
  await queue();
  await tick();
  provider.report(key(first), { id: 'return', kind: 'returned', amountMinor: 4160, currency: 'USD', balanceRef: 'bal' });
  provider.report(key(first), { id: 'failed', kind: 'failed' });
  provider.report(key(first), { id: 'review', kind: 'destinationVerified', destination: batch.destination });
  await tick(); // finish the original worker with failure, exact return and destination review
  expect((await read()).retryAllowed).toBe(true);
  const replacement = command(batch, first.attemptId);
  await queue(replacement);
  return replacement;
}

it.each(['conflict', 'missing', 'partial', 'preflight'] as const)(
  'checks replacement evidence again at dispatch and isolates a %s receipt', async mode => {
    const replacement = await queuedReplacement();
    const original = provider.lookup(key(first))!;
    if (mode === 'conflict') {
      provider.report(key(first), { id: 'late', kind: 'paid' });
      await expect(reconcile()).rejects.toThrow();
    } else if (mode === 'missing') {
      provider = new FakePayoutProvider(sb.fake.account);
    } else if (mode === 'partial') {
      const lookup = provider.lookup.bind(provider);
      vi.spyOn(provider, 'lookup').mockImplementation(k => k === key(first)
        ? { ...original, reports: original.reports.slice(0, 2) } : lookup(k));
    } else {
      provider.beforeDispatch = async input => {
        if (input.attemptId === replacement.attemptId) provider.report(key(first), { id: 'late', kind: 'paid' });
      };
    }
    await queue(second);
    await tick();
    expect(provider.lookup(key(replacement))).toBeUndefined();
    expect((await read()).attempts).toHaveLength(1);
    expect((await read(second)).attempts).toHaveLength(1);
    expect(provider.lookup(key(second))).toBeDefined();
  },
);

it('detects changed replacement evidence even while the send marker waits for a database lock', async () => {
  const replacement = await queuedReplacement();
  const holder = await sb.deps.pool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('LOCK TABLE payout_execution_events IN SHARE MODE');
    const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() pid');
    const worker = tick();
    await vi.waitFor(async () => expect((await sb.deps.pool.query(
      'SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rowCount).toBeGreaterThan(0));
    provider.report(key(first), { id: 'late', kind: 'paid' });
    await holder.query('COMMIT');
    await worker;
    expect((await read()).attempts).toHaveLength(1);
    expect(provider.lookup(key(replacement))).toBeUndefined();
  } finally {
    await holder.query('ROLLBACK');
    holder.release();
  }
});

it('allows exact duplicate replacement evidence and preserves a single replacement receipt', async () => {
  const replacement = await queuedReplacement();
  provider.report(key(first), { id: 'failed', kind: 'failed' });
  await tick();
  await tick();
  expect(provider.lookup(key(replacement))).toBeDefined();
  expect((await read()).attempts).toHaveLength(2);
});

it('never credits a partial balance return against a full allocation', async () => {
  await queue();
  await tick();
  provider.report(key(first), { id: 'wrong', kind: 'returned', balanceRef: 'ref', amountMinor: 4159, currency: 'USD' });
  await expect(reconcile()).rejects.toThrow();
  expect((await read()).attempts[0].returnRef).toBeNull();
});

it('keeps an unknown provider outcome pending across a fresh fake, without re-creating the payout', async () => {
  await queue();
  provider.loseNextResponse = true;
  await tick();
  provider = new FakePayoutProvider(sb.fake.account);
  const dispatch = vi.spyOn(provider, 'dispatch');
  const lookup = vi.spyOn(provider, 'lookup');
  await tick();
  expect(dispatch).not.toHaveBeenCalled();
  expect(lookup).toHaveBeenCalledWith(key(first));
  await expect(queue(command(batch, first.attemptId))).rejects.toThrow();
  expect((await read()).attempts).toMatchObject([{ status: 'sent', returnRef: null }]);
});

it('rejects mismatched provider evidence and command tampering before accepting new outcomes', async () => {
  await queue();
  await tick();
  provider.report(key(first), { id: 'result', kind: 'paid' });
  const snapshot = provider.lookup(key(first))!;
  const lookup = vi.spyOn(provider, 'lookup');
  for (const patch of [{ amountMinor: 5000 }, { destination: 'other' }, { attemptId: randomUUID() },
    { account: 'other' }, { allocationId: other.allocationId }, { operationKey: key(second) }]) {
    lookup.mockReturnValueOnce({ ...snapshot, instruction: { ...snapshot.instruction, ...patch } });
    await expect(reconcile()).rejects.toThrow();
  }
  expect((await read()).settledBy).toBeNull();
  await reconcile();
  expect((await read()).settledBy).toBe(first.attemptId);
  await expect(queue({ ...first, replaces: randomUUID() })).rejects.toThrow();
});
