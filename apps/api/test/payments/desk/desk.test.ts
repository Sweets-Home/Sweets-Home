import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FinancePayouts, MakerPayouts } from '@sah/contracts';
import { applyBps } from '@sah/domain';
import { withTx, type Tx } from '../../../src/db/pool';
import { handoffCodeFor } from '../../../src/modules/handoff/code';
import { addStock } from '../../../src/modules/inventory/stock';
import { ACCOUNTS, postJournal } from '../../../src/modules/ledger/journals';
import { FakePayoutProvider } from '../../../src/modules/ledger/execution';
import { recordPayoutDestination, sandboxBatchPayouts } from '../../../src/modules/ledger/execution/bridge';
import { bind, identity, locked, reserve, sent } from '../../../src/modules/ledger/execution/store';
import { lockOrder } from '../../../src/modules/orders/repo';
import { runDueJobs } from '../../../src/platform/jobs';
import { FakePaymentProvider } from '../../../src/modules/payments/fake-provider';
import { queueSettlement } from '../../../src/modules/payments/revision-settlement';
import { moveCredit } from '../../../src/modules/operations/credit';
import { inspectPayout, recordPayoutSignal, schedulePayout } from '../../../src/modules/ledger/payouts';
import {
  accept, api, checkoutOne, createSandbox, drain, getOrderAs, placeConfirmedOrder, releaseToMaker, setupPayment, type Sandbox,
} from '../../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../../src/sandbox/seed';
import { freshWorld } from '../../helpers/sandbox';

const { people: P, markets } = SANDBOX_IDS;
const scope = { makerId: C.makers.a, marketId: markets.pilot, currency: 'USD' };
const desk = `/v1/ops/markets/${markets.pilot}/makers/${C.makers.a}/payouts`;
const own = '/v1/maker/payouts';
const cycle = {
  version: 'basic-v1', plan: 'basic', cadence: 'fortnightly', effectiveAt: '2026-12-08T05:00:00.000Z',
  anchor: '2026-12-16', cutoffDaysBefore: 0, cutoffTime: '00:00', runTime: '09:00', minimumMinor: 1,
};
const fin = P.founderA;
const reviewAt = '2026-12-16T10:00:00.000Z';
const risk = (payableId: string) => ({
  payableId, risk: 'imminent_financial_risk', evidenceRef: randomUUID(), reason: 'Synthetic account discrepancy', reviewAt,
});
const approval = { reason: 'Independent verification completed' };
const grantId = '00000000-0000-4000-8000-000000000202';
let sb: Sandbox;
const tx = <T>(fn: (client: Tx) => Promise<T>) => withTx(sb.deps.pool, fn);
const sql = async (query: string, args: unknown[] = []) => (await sb.deps.pool.query(query, args)).rows;
const read = (actor: string = P.makerA) => api(sb, actor, 'GET', own);
const post = (path: string, body: unknown, actor: string = fin, idempotencyKey?: string) =>
  api(sb, actor, 'POST', desk + path, body, { idempotencyKey });
const allocate = () => tx(client => schedulePayout(client, scope, cycle.anchor, () => sb.clock.now()));
const configure = async () => {
  expect(await post('/cycles', cycle)).toMatchObject({ status: 201, body: { version: cycle.version } });
};
async function earn(personId: string = P.buyer1, availableAt = '2026-12-14T15:00:00Z') {
  await setupPayment(sb, personId);
  const orderId = await placeConfirmedOrder(sb, personId, {
    makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120,
  });
  const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, orderId);
  expect((await api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code })).status).toBe(200);
  const [{ id }] = await sql('SELECT id FROM payables WHERE seller_order_id=$1', [orderId]);
  await tx(client => recordPayoutSignal(client, scope, {
    kind: 'available', payableId: id, reference: randomUUID(), observedAt: new Date(availableAt), amountMinor: 1680,
  }));
  return { payableId: id as string, orderId };
}
beforeEach(async () => { ({ sb } = await freshWorld()); });
afterEach(async () => { await sb?.app.close(); });

it('requires current market FIN, rejects impersonation, and configures only explicit validated cycles', async () => {
  expect((await api(sb, null, 'GET', desk)).status).toBe(401);
  expect((await api(sb, P.founderB, 'GET', desk)).status).toBe(403);
  expect((await post('/cycles', cycle, P.support)).status).toBe(403);
  expect((await post('/cycles', { ...cycle, actorId: fin })).status).toBe(422);
  expect((await post('/cycles', { ...cycle, cadence: 'daily' })).status).toBe(422);
  expect((await post('/cycles', { ...cycle, cutoffTime: '12:00' })).status).toBe(422);
  expect((await post('/cycles', { ...cycle, effectiveAt: '2026-12-06T10:00:00.000Z' })).status).toBe(422);
  expect((await api(sb, fin, 'GET', desk.replace(markets.pilot, markets.london))).status).toBe(404);
  await sql("INSERT INTO role_grants(person_id,role,market_id,granted_at) VALUES ($1,'FIN',$2,$3)",
    [P.support, markets.london, sb.clock.now()]);
  expect((await api(sb, P.support, 'GET', desk)).status).toBe(403);
  expect((await post('/cycles', cycle, P.support)).status).toBe(403);
  const key = randomUUID();
  const responses = await Promise.all([post('/cycles', cycle, fin, key), post('/cycles', cycle, fin, key)]);
  expect(responses.map(r => r.status)).toEqual([201, 201]);
  expect(responses.map(r => r.headers['idempotent-replayed']).sort()).toEqual(['false', 'true']);
  expect((await post('/cycles', { ...cycle, minimumMinor: 90 }, fin, key)).status).toBe(409);
  expect((await post('/cycles', { ...cycle, minimumMinor: 90 })).status).toBe(409);
  expect((await post('/cycles', cycle)).status).toBe(409);
  expect((await post('/cycles', { ...cycle, version: 'premium-2', plan: 'premium', cadence: 'weekly',
    effectiveAt: '2026-12-20T14:00:00.000Z', anchor: '2026-12-23' })).status).toBe(201);
  expect((await read()).body).toMatchObject({ cycle: null, nextRun: null, lines: [], batches: [] });
  sb.clock.set('2026-12-10T15:00:00Z');
  expect((await read()).body).toMatchObject({ cycle, nextRun: { runDate: cycle.anchor, runAt: '2026-12-16T14:00:00.000Z' } });
  expect((await read(P.makerB)).body).toMatchObject({ cycle: null, lines: [] });
  sb.clock.set('2026-12-21T15:00:00Z');
  expect((await read()).body).toMatchObject({ cycle: { cadence: 'weekly', plan: 'premium' } });
  expect(await sql('SELECT * FROM payout_batches')).toEqual([]);
  expect(await sql("SELECT * FROM jobs WHERE kind='payout.send'")).toEqual([]);
  expect(await sql("SELECT * FROM audit_events WHERE action='payout.cycle'")).toHaveLength(2);
  await sql("UPDATE role_grants SET revoked_at=$1,revoked_by=$2,revoke_reason='test' WHERE id=$3",
    [sb.clock.now(), P.founderB, grantId]);
  expect((await post('/cycles', cycle, fin, key)).status).toBe(403);
  expect((await api(sb, fin, 'GET', desk)).status).toBe(403);
  await sql("INSERT INTO role_grants(person_id,role,market_id,granted_at) VALUES ($1,'FIN',$2,$3)",
    [fin, markets.pilot, sb.clock.now()]);
  expect((await post('/cycles', cycle, fin, key)).status).toBe(403);
});

it('keeps imminent risk scoped, hides evidence, requires an independent founder, and never expires a hold automatically', async () => {
  await configure();
  await tx(client => addStock(client, { personId: P.makerA, grants: [] }, {
    listingId: C.listings.brownies, quantity: 2, now: sb.clock.now(), reason: 'second synthetic order',
  }));
  const affected = await earn();
  const other = await earn(P.buyer2);
  sb.clock.set('2026-12-16T06:00:00Z');
  const data = risk(affected.payableId);
  expect((await post('/safeguards', { ...data, risk: 'complaints' })).status).toBe(422);
  expect((await post('/safeguards', { ...data, evidenceRef: '' })).status).toBe(422);
  expect((await post('/safeguards', { ...data, reason: '  ' })).status).toBe(422);
  expect((await post('/safeguards', { ...data, reviewAt: sb.clock.now().toISOString() })).status).toBe(422);
  expect((await post('/safeguards', data, P.founderB)).status).toBe(403);
  expect((await api(sb, fin, 'POST', desk.replace(C.makers.a, C.makers.b) + '/safeguards', data)).status).toBe(404);
  const key = randomUUID();
  const hold = await post('/safeguards', data, fin, key);
  expect(hold.status).toBe(201);
  const path = '/safeguards/' + hold.body.holdId;
  expect((await post('/safeguards', data, fin, key)).body).toEqual(hold.body);
  expect((await post('/safeguards', data)).status).toBe(409);
  const maker = await read();
  expect(maker.headers['cache-control']).toBe('no-store');
  expect(maker.body.lines).toContainEqual(expect.objectContaining({ ...affected, state: 'held', reason: 'financial_hold', reviewAt }));
  expect(maker.body.lines).toContainEqual(expect.objectContaining({ ...other, state: 'available', amountMinor: 1680 }));
  expect(maker.body.availableMinor).toBe(1680);
  for (const hidden of [data.evidenceRef, data.reason, fin, hold.body.holdId, grantId]) {
    expect(JSON.stringify(maker.body)).not.toContain(hidden);
  }
  expect((await read(P.makerB)).body.lines).toEqual([]);
  expect((await api(sb, fin, 'GET', desk)).body.safeguards).toMatchObject([{ ...data, holdId: hold.body.holdId }]);
  expect((await api(sb, P.founderB, 'GET', desk + path)).body).toMatchObject(data);
  expect((await api(sb, P.support, 'GET', desk + path)).status).toBe(403);
  expect((await post(path + '/release', approval)).status).toBe(403);
  await sql("INSERT INTO role_grants(person_id,role,granted_at) VALUES ($1,'OWN',$2)", [P.support, sb.clock.now()]);
  expect((await post(path + '/release', approval, P.support)).status).toBe(403);
  sb.clock.set(reviewAt);
  expect(await allocate()).toMatchObject({ netMinor: 1680 });
  expect(await sql('SELECT payable_id FROM payout_items')).toEqual([{ payable_id: other.payableId }]);
  const release = await Promise.all([post(path + '/release', approval, P.founderB), post(path + '/release', approval, P.founderB)]);
  expect(release.map(r => r.status).sort()).toEqual([200, 409]);
  expect((await read()).body.lines).toContainEqual(expect.objectContaining({ ...affected, state: 'available' }));
  expect(await sql("SELECT * FROM payout_signals WHERE kind IN ('hold','release')")).toHaveLength(2);
  expect(await sql("SELECT * FROM audit_events WHERE action IN ('payout.hold','payout.release')")).toHaveLength(2);
  await expect(sql("UPDATE finance_desk_actions SET reason='changed'")).rejects.toThrow();
  await expect(sql('DELETE FROM finance_desk_actions')).rejects.toThrow();
});

it('tracks an uncertain send, failed return and paid replacement without claiming a bank receipt', async () => {
  await configure();
  const sale = await earn();
  expect((await read()).body.lines).toMatchObject([{ ...sale, state: 'pending', reason: 'cycle_required' }]);
  sb.clock.set('2026-12-16T06:00:00Z');
  const batch = (await allocate())!;
  const allocationId = batch.batchId;
  const execution = { ...scope, allocationId, runAt: batch.runAt, amountMinor: 1680, itemsDigest: 'a'.repeat(64),
    provider: 'fake', environment: 'test', account: sb.fake.account } as const;
  const request = (replaces: string | null) => {
    const attemptId = randomUUID();
    return { allocationId, attemptId, replaces, grantId, personId: fin,
      operationKey: 'payout.send:' + attemptId, destination: 'synthetic-private-destination' };
  };
  const first = request(null);
  const next = request(first.attemptId);
  const evidence = { ...identity(execution), actor: 'fake:test:' + sb.fake.account, attemptId: first.attemptId };
  sb.clock.set(batch.runAt.toISOString());
  // Synthetic stored observations only. No worker, queue, dispatch or provider credentials.
  await tx(async client => {
    await bind(client, execution);
    await reserve(client, first, sb.clock.now());
  });
  expect((await read()).body.batches).toMatchObject([{
    batchId: allocationId, netMinor: 1680, state: 'scheduled', providerRef: null, attempts: [],
    items: [{ ...sale, amountMinor: 1680 }], expectedBankArrivalAt: null, actualBankArrivalAt: null,
  }]);
  await tx(async client => (await locked(client, allocationId)).append(sent(first, execution), sb.clock.now()));
  const ref = 'fake_payout:' + first.attemptId;
  const result = await read();
  expect(result.body.lines).toMatchObject([{ ...sale, state: 'sent', providerRef: ref, batchId: allocationId }]);
  expect(JSON.stringify(result.body)).not.toContain(first.destination);
  expect((await post('/safeguards', { ...risk(sale.payableId), reviewAt: '2026-12-17T10:00:00.000Z' })).status).toBe(409);
  await tx(async client => (await locked(client, allocationId)).append({ ...evidence, id: 'a', kind: 'failed' }, sb.clock.now()));
  expect((await read()).body.batches).toMatchObject([{ state: 'failed', nextAction: 'verify_return' }]);
  await tx(async client => {
    const journal = await locked(client, allocationId);
    await journal.append({ ...evidence, id: 'b', kind: 'returned', balanceRef: 'synthetic-balance' }, sb.clock.now());
  });
  expect((await read()).body.batches).toMatchObject([{ state: 'failed', nextAction: 'verify_destination' }]);
  await tx(async client => {
    const journal = await locked(client, allocationId);
    await journal.append({ ...evidence, id: 'c', kind: 'destinationVerified', destination: next.destination }, sb.clock.now());
    await reserve(client, next, sb.clock.now());
    await journal.append(sent(next, execution), sb.clock.now());
    await journal.append({ ...evidence, id: 'd', kind: 'paid', attemptId: next.attemptId }, sb.clock.now());
  });
  const paid = await read();
  expect(paid.body.batches).toMatchObject([{
    netMinor: 1680, state: 'paid', providerRef: 'fake_payout:' + next.attemptId,
    expectedBankArrivalAt: null, actualBankArrivalAt: null,
    attempts: [{ status: 'failed', providerRef: ref, balanceReturned: true },
      { status: 'paid', replaces: first.attemptId }],
  }]);
  expect(paid.body.availableMinor).toBe(0);
  expect(paid.body.lines[0].eligibleAt).toBeTruthy();
  expect(paid.body.lines[0].actualBankArrivalAt).toBeNull();
  expect(JSON.stringify(paid.body)).not.toContain('synthetic-balance');
  expect((await read(P.makerB)).body.batches).toEqual([]);
  expect((await api(sb, fin, 'GET', desk)).body.batches[0].attempts[0].returnRef).toBe('synthetic-balance');
  expect((await post('/safeguards', { ...risk(sale.payableId), reviewAt: '2026-12-17T10:00:00.000Z' })).status).toBe(409);
  expect(await sql("SELECT * FROM payout_signals WHERE kind='hold'")).toEqual([]);
});

it('rolls back on exact grant expiry during the receipt wait and rejects a successor grant', async () => {
  const end = '2026-12-07T16:00:00.000Z';
  await sql('UPDATE role_grants SET expires_at=$1 WHERE id=$2', [end, grantId]);
  await sql("INSERT INTO role_grants(person_id,role,market_id,granted_at) VALUES ($1,'FIN',$2,$3)", [fin, markets.pilot, end]);
  const blocker = await sb.deps.pool.connect();
  let call: ReturnType<typeof post>;
  try {
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE commands IN SHARE MODE');
    const { rows: [{ pid }] } = await blocker.query('SELECT pg_backend_pid() AS pid');
    call = post('/cycles', cycle);
    await vi.waitFor(async () => {
      const blocked = await sql('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid]);
      expect(blocked.length).toBeGreaterThan(0);
    }, { timeout: 7000, interval: 40 });
    sb.clock.set(end);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  expect((await call).status).toBe(403);
  expect(await sql('SELECT * FROM payout_cycles')).toEqual([]);
  expect(await sql('SELECT * FROM finance_desk_actions')).toEqual([]);
  expect(await sql("SELECT * FROM audit_events WHERE action='payout.cycle'")).toEqual([]);
});

it('discloses no financial result when revoked while a statement is blocked', async () => {
  await earn();
  const blocker = await sb.deps.pool.connect();
  let call: ReturnType<typeof api>;
  try {
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE payout_batches IN ACCESS EXCLUSIVE MODE');
    const { rows: [{ pid }] } = await blocker.query('SELECT pg_backend_pid() AS pid');
    call = api(sb, fin, 'GET', desk);
    await vi.waitFor(async () => {
      const blocked = await sql('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid]);
      expect(blocked.length).toBeGreaterThan(0);
    }, { timeout: 7000, interval: 40 });
    await sql("UPDATE role_grants SET revoked_at=$1,revoked_by=$2,revoke_reason='test' WHERE id=$3",
      [sb.clock.now(), P.founderB, grantId]);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  const result = await call;
  expect(result.status).toBe(403);
  expect(result.body).not.toHaveProperty('lines');
});

it('rejects an in-flight hold if a paid journal commits during the order lock wait', async () => {
  await configure();
  const { payableId, orderId } = await earn();
  sb.clock.set('2026-12-16T06:00:00Z');
  let call!: ReturnType<typeof post>;
  await tx(async client => {
    const { rows: [{ pid }] } = await client.query('SELECT pg_backend_pid() AS pid FROM seller_orders WHERE id=$1 FOR UPDATE', [orderId]);
    call = post('/safeguards', risk(payableId));
    await vi.waitFor(async () => {
      const blocked = await sql('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid]);
      expect(blocked.length).toBeGreaterThan(0);
    }, { timeout: 7000, interval: 40 });
    await postJournal(client, {
      economicEventKey: 'payout-paid:' + payableId, kind: 'payout_paid', currency: scope.currency, now: sb.clock.now(),
      sellerOrderId: orderId, providerRef: 'synthetic-import', postings: [
        { account: ACCOUNTS.makerPayable, ownerId: scope.makerId, amountMinor: 1680 },
        { account: ACCOUNTS.processorClearing, amountMinor: -1680 },
      ],
    });
  });
  expect((await call).status).toBe(409);
  expect(await sql("SELECT * FROM payout_signals WHERE kind='hold'")).toEqual([]);
  // The journal blocks a duplicate. Alone it cannot prove the provider outcome.
  expect((await read()).body).toMatchObject({ availableMinor: 0,
    lines: [{ payableId, state: 'held', reason: 'reconciliation', actualBankArrivalAt: null, providerRef: null }] });
});

it('lists the next approved configuration and suppresses estimates superseded by an earlier transition', async () => {
  await configure();
  const premium = { ...cycle, version: 'premium-2', plan: 'premium', cadence: 'weekly',
    effectiveAt: '2026-12-13T14:00:00.000Z', anchor: '2026-12-23' };
  expect((await post('/cycles', premium)).status).toBe(201);
  sb.clock.set('2026-12-10T15:00:00Z');
  expect((await read()).body).toMatchObject({ cycle, nextCycle: premium, nextRun: null, scheduleReason: 'cycle_transition' });
  sb.clock.set(premium.effectiveAt);
  expect((await read()).body).toMatchObject({ cycle: premium, nextCycle: null, nextRun: { runDate: premium.anchor } });
});

it.each([false, true])('skips consecutive reserved dates on both desks (another transition: %s)', async transition => {
  const basic = { ...cycle, anchor: '2026-12-30', cutoffDaysBefore: 13 };
  const premium = { ...cycle, version: 'premium-2', plan: 'premium', cadence: 'weekly',
    effectiveAt: '2026-12-22T05:00:00.000Z', anchor: '2026-12-23' };
  expect((await post('/cycles', basic)).status).toBe(201);
  await tx(client => addStock(client, { personId: P.makerA, grants: [] }, {
    listingId: C.listings.brownies, quantity: 2, now: sb.clock.now(), reason: 'three synthetic sales' }));
  const first = await earn();
  const second = await earn(P.buyer2, '2026-12-18T15:00:00Z');
  sb.clock.advance(31 * 60_000); // Outside the duplicate checkout window.
  const fresh = await earn(P.buyer1, '2026-12-23T05:30:00Z');
  const schedule = (runDate: string) => api(sb, fin, 'POST', '/v1/ops/payout-runs',
    { action: 'schedule', makerId: scope.makerId, runDate });

  // Finance reserves Dec 30 first, then the new weekly calendar opens Dec 23.
  sb.clock.set('2026-12-17T05:00:00Z');
  const later = await schedule(basic.anchor);
  expect(later).toMatchObject({ status: 200, body: { runDate: basic.anchor, netMinor: 1680 } });
  expect((await post('/cycles', premium)).status).toBe(201);
  sb.clock.set(premium.effectiveAt);
  await pages({ nextRun: { runDate: premium.anchor }, availableMinor: 1680 });
  sb.clock.set('2026-12-23T06:00:00Z');
  const earlier = await schedule(premium.anchor);
  expect(earlier).toMatchObject({ status: 200, body: { runDate: premium.anchor, netMinor: 1680 } });
  const reserved = [
    { batchId: later.body.batchId, version: basic.version, runDate: basic.anchor, items: [first] },
    { batchId: earlier.body.batchId, version: premium.version, runDate: premium.anchor, items: [second] },
  ];
  const nextRun = { runDate: '2027-01-06', cutoffAt: '2027-01-06T05:00:00.000Z', runAt: '2027-01-06T14:00:00.000Z' };
  if (transition) {
    const nextCycle = { ...cycle, version: 'basic-3', effectiveAt: nextRun.runAt, anchor: '2027-01-13' };
    expect((await post('/cycles', nextCycle)).status).toBe(201);
    await pages({ cycle: premium, nextCycle, nextRun: null, scheduleReason: 'cycle_transition',
      availableMinor: 0, batches: reserved });
    return;
  }
  await pages({ cycle: premium, nextRun, scheduleReason: null, availableMinor: 1680, batches: reserved,
    lines: expect.arrayContaining([expect.objectContaining({ ...fresh, state: 'available', batchId: null })]) });
  expect((await schedule(basic.anchor)).body).toEqual(later.body);
  expect((await schedule(premium.anchor)).body).toEqual(earlier.body);

  sb.clock.set(nextRun.cutoffAt);
  const final = await schedule(nextRun.runDate);
  expect(final).toMatchObject({ status: 200, body: { ...nextRun, netMinor: 1680, state: 'scheduled' } });
  expect((await schedule(nextRun.runDate)).body).toEqual(final.body);
  await pages({ availableMinor: 0, nextRun: { runDate: '2027-01-13' }, batches: [
    { batchId: final.body.batchId, version: premium.version, runDate: nextRun.runDate, items: [fresh] }, ...reserved,
  ] });
  expect(await sql('SELECT 1 FROM payout_execution_commands')).toEqual([]);
});

it('pauses a sealed, unsent payable and leaves independent holds and private evidence intact on review', async () => {
  await configure();
  const { payableId } = await earn();
  sb.clock.set('2026-12-16T06:00:00Z');
  const batch = await allocate();
  const data = risk(payableId);
  const result = await post('/safeguards', data);
  expect(result.status).toBe(201);
  expect((await read()).body.batches).toMatchObject([{ batchId: batch!.batchId, state: 'held', nextAction: 'review_hold' }]);
  const notices = await sql("SELECT event_key,payload FROM notifications WHERE recipient_id=$1 AND kind='payout.hold'", [P.makerA]);
  expect(notices).toHaveLength(1);
  expect(notices[0].payload).toEqual({ payableId });
  expect(JSON.stringify(notices)).not.toContain(result.body.holdId);
  await tx(client => recordPayoutSignal(client, scope, {
    kind: 'hold', payableId, reason: 'Independent provider review', observedAt: sb.clock.now(), reference: 'independent',
  }));
  const path = '/safeguards/' + result.body.holdId + '/release';
  const key = randomUUID();
  expect((await post(path, approval, P.founderB, key)).status).toBe(200);
  expect((await post(path, approval, P.founderB, key)).headers['idempotent-replayed']).toBe('true');
  expect((await read()).body.batches).toMatchObject([{ state: 'held' }]);
  expect((await post('/safeguards', data)).status).toBe(409);
  expect(await sql("SELECT * FROM payout_signals WHERE hold_ref='independent'")).toEqual([]);
});

it('closes an outstanding safeguard after a maker cancellation without reopening the reversed payable', async () => {
  await setupPayment(sb, P.buyer2);
  const orderId = await placeConfirmedOrder(sb, P.buyer2, {
    makerId: scope.makerId, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120,
  });
  const [{ id: payableId }] = await sql('SELECT id FROM payables WHERE seller_order_id=$1', [orderId]);
  const first = await post('/safeguards', risk(payableId));
  const other = await post('/safeguards', risk(payableId));
  expect([first.status, other.status]).toEqual([201, 201]);
  const { body } = await getOrderAs(sb, P.makerA, orderId);
  expect((await api(sb, P.makerA, 'POST', '/v1/orders/' + orderId + '/maker-cancel', {
    expectedVersion: body.version, reason: 'Synthetic cancellation', disposition: 'waste',
  })).status).toBe(200);
  const path = '/safeguards/' + first.body.holdId + '/release';
  const reversed = { orderId, payableId, state: 'reversed', amountMinor: 0, reason: 'order_reversed', providerRef: null };
  expect((await read()).body.lines).toMatchObject([{ ...reversed, reviewAt }]);
  expect((await post('/safeguards', risk(payableId))).status).toBe(409);
  expect((await post(path, approval, fin)).status).toBe(403);
  expect((await post(path, approval, P.support)).status).toBe(403);
  const key = randomUUID();
  const closed = await post(path, approval, P.founderB, key);
  expect(closed.status).toBe(200);
  expect((await post(path, approval, P.founderB, key)).body).toEqual(closed.body);
  expect((await post(path, approval, P.founderB)).status).toBe(409);
  const finance = await api(sb, fin, 'GET', desk);
  expect(finance.body.safeguards).toEqual(expect.arrayContaining([
    expect.objectContaining({ holdId: first.body.holdId, reviewedBy: P.founderB, releasedAt: sb.clock.now().toISOString() }),
    expect.objectContaining({ holdId: other.body.holdId, reviewedBy: null, releasedAt: null }),
  ]));
  expect(finance.body.lines).toMatchObject([{ ...reversed, reviewAt }]);
  expect(await sql("SELECT actor_id FROM audit_events WHERE action='payout.release' AND subject_id=$1", [payableId]))
    .toEqual([{ actor_id: P.founderB }]);
  expect((await post('/safeguards/' + other.body.holdId + '/release', approval, P.founderB)).status).toBe(200);
  expect((await read()).body).toMatchObject({ availableMinor: 0, lines: [{ ...reversed, reviewAt: null }], batches: [] });
  expect((await post('/safeguards', risk(payableId))).status).toBe(409);
  expect(await sql("SELECT * FROM payout_signals WHERE kind='hold'")).toHaveLength(2);
  expect(await sql("SELECT * FROM payout_signals WHERE kind='release'")).toHaveLength(2);
  expect(await sql("SELECT * FROM journals WHERE kind='payout_paid'")).toEqual([]);
});

it('keeps unresolved and net-zero refunded sales out of both account previews', async () => {
  await configure();
  const sale = await earn();
  const [{ id: lineId }] = await sql('SELECT id FROM item_snapshots WHERE seller_order_id=$1', [sale.orderId]);
  expect((await api(sb, P.makerA, 'POST', '/v1/orders/' + sale.orderId + '/missing-items', { lineId })).status).toBe(200);
  sb.clock.set('2026-12-16T06:00:00Z');
  for (const reason of ['reconciliation', 'no_proceeds']) {
    const expected = await tx(client => inspectPayout(client, scope, cycle.anchor, () => sb.clock.now(), sb.fake.account));
    expect(expected.lines).toMatchObject([{ ...sale, state: 'held', reason }]);
    for (const response of [await read(), await api(sb, fin, 'GET', desk)]) {
      expect(response.body).toMatchObject({ availableMinor: 0, lines: [
        { ...sale, state: 'held', reason, nextAction: 'finance_review' },
      ] });
    }
    if (reason === 'reconciliation') await drain(sb);
  }
});

it('shows Finance review for an unsupported cancellation cost without changing the other earned line', async () => {
  await configure();
  await tx(client => addStock(client, { personId: P.makerA, grants: [] }, {
    listingId: C.listings.brownies, quantity: 2, now: sb.clock.now(), reason: 'second synthetic order',
  }));
  const other = await earn();
  await setupPayment(sb, P.buyer2);
  const orderId = await placeConfirmedOrder(sb, P.buyer2, {
    makerId: scope.makerId, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120,
  });
  const { body } = await getOrderAs(sb, P.makerA, orderId);
  expect((await api(sb, P.makerA, 'POST', '/v1/orders/' + orderId + '/maker-cancel', {
    expectedVersion: body.version, reason: 'Synthetic cancellation', disposition: 'waste',
  })).status).toBe(200);
  sb.clock.set('2026-12-16T06:00:00Z');
  for (const response of [await read(), await api(sb, fin, 'GET', desk)]) {
    expect(response.body).toMatchObject({ availableMinor: 0, scheduleReason: 'finance_review' });
    expect(response.body.adjustments).toMatchObject([{ orderId, amountMinor: -91 }]);
    expect(response.body.lines).toContainEqual(expect.objectContaining({
      ...other, amountMinor: 1680, state: 'available', nextAction: 'finance_review',
    }));
  }
});

it('excludes a mixed tender when the provider account cannot back the full capture', async () => {
  await configure();
  await setupPayment(sb, P.buyer1);
  const source = await placeConfirmedOrder(sb, P.buyer1, { makerId: scope.makerId, makerPersonId: P.makerA,
    listingVersionId: C.versions.maamoul, quantity: 2, expectedTotalMinor: 3816 });
  const complete = async (id: string) => {
    const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, id);
    expect((await api(sb, P.makerA, 'POST', '/v1/orders/' + id + '/handoffs/code', { code })).status).toBe(200);
  };
  await complete(source);
  const proposal = await api(sb, P.support, 'POST', '/v1/ops/approvals/goodwill-credits',
    { orderId: source, amountMinor: 2300, reason: 'Synthetic allowance' });
  expect(proposal.status).toBe(201);
  const { requestId, termsHash } = proposal.body;
  const decision = await api(sb, P.founderB, 'POST', '/v1/ops/approvals/' + requestId + '/decisions',
    { termsHash, decision: 'approve' });
  expect(decision.body.status).toBe('approved');
  await drain(sb);
  const checkout = await checkoutOne(sb, P.buyer1,
    { makerId: scope.makerId, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 });
  expect(checkout.status).toBe(201);
  const orderId = checkout.body.orders[0].sellerOrderId;
  const market = { marketId: scope.marketId, currency: 'USD' as const };
  const reservationId = randomUUID();
  await tx(client => moveCredit(client, sb.deps, P.buyer1, {
    ...market, orderId, kind: 'reserve', amountMinor: 500, id: reservationId, tender: 'mixed',
  }));
  await releaseToMaker(sb);
  expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
  const applied = await tx(client => moveCredit(client, sb.deps, fin, {
    ...market, orderId, kind: 'apply', id: randomUUID(), reservationId,
  }));
  expect(applied.cashDueMinor).toBe(1620);
  await drain(sb);
  await complete(orderId);
  const [{ id: payableId }] = await sql('SELECT id FROM payables WHERE seller_order_id=$1', [orderId]);
  await tx(client => recordPayoutSignal(client, scope, {
    kind: 'available', payableId, reference: randomUUID(), observedAt: new Date('2026-12-14T15:00:00Z'), amountMinor: 1680,
  }));
  sb.clock.set('2026-12-16T06:00:00Z');
  for (const response of [await read(), await api(sb, fin, 'GET', desk)]) {
    expect(response.body.availableMinor).toBe(0);
    expect(response.body.lines).toContainEqual(expect.objectContaining({
      payableId, orderId, state: 'held', reason: 'reconciliation', nextAction: 'finance_review',
    }));
  }
});

it('uses the active provider account for maker and Finance previews of the same sale', async () => {
  await configure();
  const sale = await earn();
  sb.clock.set('2026-12-16T06:00:00Z');
  const other = await createSandbox({
    pool: sb.deps.pool, clock: sb.clock,
    fake: new FakePaymentProvider({ account: 'acct_fake_other', now: () => sb.clock.now() }),
  });
  try {
    for (const [personId, url] of [[P.makerA, own], [fin, desk]]) {
      expect((await api(sb, personId, 'GET', url)).body).toMatchObject({
        availableMinor: 1680, lines: [{ ...sale, state: 'available', nextAction: 'await_run' }],
      });
      expect((await api(other, personId, 'GET', url)).body).toMatchObject({
        availableMinor: 0, lines: [{ ...sale, state: 'held', reason: 'reconciliation', nextAction: 'finance_review' }],
      });
    }
    expect(await sql('SELECT * FROM payout_batches')).toEqual([]);
  } finally {
    await other.app.close();
  }
});

async function handOver(orderId: string) {
  const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, orderId);
  expect((await api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code })).status).toBe(200);
}
/** The bank says that the sale can be paid out, also with a higher price. */
async function fund(orderId: string) {
  const [{ id }] = await sql('SELECT id FROM payables WHERE seller_order_id=$1', [orderId]);
  sb.clock.advance(1000);
  await tx(client => recordPayoutSignal(client, scope, {
    kind: 'available', payableId: id, reference: randomUUID(), observedAt: sb.clock.now(), amountMinor: 1918 }));
}
/** Both sides agree on another price for a paid order and the difference is charged or refunded. The worker makes it the agreement (P03-08). */
async function changePrice(orderId: string, deltaMinor: number) {
  const revisionId = await agreePrice(orderId, deltaMinor);
  await drain(sb);
  expect(await sql('SELECT state FROM order_revisions WHERE id=$1', [revisionId])).toEqual([{ state: 'activated' }]);
}
async function agreePrice(orderId: string, deltaMinor: number) {
  const ask = async (who: string, path: string, body: object) => {
    const response = await api(sb, who, 'POST', `/v1/orders/${orderId}${path}`, body);
    expect(response.status, JSON.stringify(response.body)).toBeLessThan(300);
    return response.body;
  };
  const { changeId } = await ask(P.buyer1, '/changes', { expectedVersion: 1, note: 'Synthetic change' });
  const { revisionId, version } = await ask(P.makerA, '/revisions', { expectedVersion: 1, changeId, deltaMinor });
  for (const who of [P.buyer1, P.makerA]) await ask(who, `/revisions/${revisionId}/votes`, { expectedVersion: version, decision: 'approve' });
  return revisionId as string;
}
/** Written by hand, only for what P03-08 must never write: a change that is in force before its posting. The worker's own activation is
 * lost. `post` writes the posting and the adjustment that docs/delivery/handoffs/P03-FIX-6.md asks for, later. */
async function forgePrice(orderId: string, deltaMinor: number) {
  const revisionId = await agreePrice(orderId, deltaMinor);
  const [{ id: settlementId }] = await sql('SELECT id FROM revision_settlements WHERE revision_id=$1', [revisionId]);
  await tx(client => queueSettlement(client, { id: settlementId, orderId }, 'activate', sb.clock.now(), sb.clock.now()));
  await sql("UPDATE jobs SET status='done' WHERE operation_key=$1", [`revision.settle:${settlementId}:activate`]);
  await drain(sb);
  const [revision] = await sql('SELECT base_agreement, proposed_snapshot FROM order_revisions WHERE id=$1', [revisionId]);
  const [was, is] = [revision.base_agreement.totals, revision.proposed_snapshot.totals];
  await tx(async client => {
    const order = await lockOrder(client, orderId);
    const now = sb.clock.now();
    let first: string | null = null;
    for (const [index, totals] of [was, is].entries()) {
      const { rows: [{ id }] }: { rows: { id: string }[] } = await client.query(
        `INSERT INTO order_invoices(seller_order_id,maker_id,market_id,customer_id,version,revision_id,previous_invoice_id,original_invoice_id,lines,currency,
           net_product_minor,service_fee_minor,delivery_minor,tax_minor,total_minor,old_total_minor,delta_minor,issued_at,created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$7,'[]',$8,$9,$10,$11,$12,$13,$14,$15,$16,$16) RETURNING id`,
        [orderId, order.makerId, order.marketId, order.customerId, index + 1, index ? revisionId : null, first, order.currency, totals.productMinor,
          totals.serviceFeeMinor, totals.deliveryMinor, totals.taxMinor, totals.totalMinor, index ? was.totalMinor : null, index ? deltaMinor : 0, now]);
      first ??= id;
    }
    await client.query(`INSERT INTO order_agreements(seller_order_id,maker_id,market_id,customer_id,active_invoice_version,created_at,updated_at)
      VALUES($1,$2,$3,$4,2,$5,$5)`, [orderId, order.makerId, order.marketId, order.customerId, now]);
    await client.query("UPDATE order_revisions SET state='activated',resolved_at=$2 WHERE id=$1", [revisionId, now]);
  });
  return () => tx(async client => {
    const order = await lockOrder(client, orderId);
    const now = sb.clock.now();
    const commission = applyBps(is.productMinor, order.commissionBps) - applyBps(was.productMinor, order.commissionBps);
    const maker = is.productMinor - was.productMinor - commission;
    const key = 'revision-applied:' + revisionId;
    const { journalId } = await postJournal(client, { economicEventKey: key, kind: 'revision_applied', sellerOrderId: orderId, currency: 'USD', now, postings: [
      { account: ACCOUNTS.revisionUnapplied, amountMinor: deltaMinor },
      { account: ACCOUNTS.makerPayable, ownerId: order.makerId, amountMinor: -maker },
      { account: ACCOUNTS.commissionRevenue, amountMinor: -commission },
      { account: ACCOUNTS.serviceFeeRevenue, amountMinor: was.serviceFeeMinor - is.serviceFeeMinor },
    ] });
    await client.query(`INSERT INTO maker_adjustments(adjustment_key,maker_id,seller_order_id,currency,amount_minor,reason,journal_id,created_at)
      VALUES($1,$2,$3,'USD',$4,'order_change',$5,$6)`, [key, order.makerId, orderId, maker, journalId, now]);
  });
}
/** Both pages, checked the way the web and the phone check them. */
async function pages(expected: object) {
  const maker = await read();
  expect(MakerPayouts.parse(maker.body)).toMatchObject(expected);
  const finance = await api(sb, fin, 'GET', desk);
  expect(FinancePayouts.parse(finance.body)).toMatchObject(expected);
}

it.each([[300, 238], [-300, -238]])('shows a price change of %i cents in the next payout and in the prepared one', async (deltaMinor, amountMinor) => {
  await configure();
  await setupPayment(sb, P.buyer1);
  const orderId = await placeConfirmedOrder(sb, P.buyer1, {
    makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 });
  await changePrice(orderId, deltaMinor);
  const change = { orderId, amountMinor, reason: 'order_change', batchId: null };
  sb.clock.set('2026-12-08T15:00:00Z');
  await pages({ availableMinor: 0, lines: [{ state: 'pending' }], adjustments: [{ ...change, includedInPreview: false }] });
  await handOver(orderId);
  await fund(orderId);
  sb.clock.set('2026-12-16T06:00:00Z');
  await pages({ availableMinor: 1680 + amountMinor, scheduleReason: null, lines: [{ orderId, amountMinor: 1680, state: 'available' }],
    adjustments: [{ ...change, includedInPreview: true }] });
  const batch = await allocate();
  await pages({ availableMinor: 0, adjustments: [{ ...change, batchId: batch!.batchId, includedInPreview: false }],
    batches: [{ netMinor: 1680 + amountMinor, state: 'scheduled' }] });
});

it('shows a price change that joins a later payout than its sale', async () => {
  await configure();
  const bank = new FakePayoutProvider(sb.fake.account);
  await tx(client => recordPayoutDestination(client, scope, { provider: 'fake', environment: 'test', account: sb.fake.account, destination: 'fake_a',
    reference: randomUUID(), observedAt: sb.clock.now(), verified: true }));
  await tx(client => addStock(client, { personId: P.makerA, grants: [] }, {
    listingId: C.listings.brownies, quantity: 2, now: sb.clock.now(), reason: 'second synthetic order' }));
  await setupPayment(sb, P.buyer1);
  const orderId = await placeConfirmedOrder(sb, P.buyer1, {
    makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 });
  const post = await forgePrice(orderId, -300);
  await setupPayment(sb, P.buyer2);
  const later = { orderId: await placeConfirmedOrder(sb, P.buyer2, {
    makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 }) };
  await handOver(orderId);
  await fund(orderId);
  const service = sandboxBatchPayouts(sb.deps, bank);
  const tick = async () => { sb.clock.advance(300_001); await runDueJobs(sb.deps, service.handlers); };
  sb.clock.set('2026-12-16T06:00:00Z');
  const paid = await service.schedule(fin, scope, cycle.anchor);
  sb.clock.set('2026-12-16T14:00:00Z');
  const attemptId = randomUUID();
  await service.queue(fin, { allocationId: paid!.batchId, attemptId, replaces: null });
  await tick();
  bank.report('payout.send:' + attemptId, { kind: 'paid', id: randomUUID() });
  await tick();
  await service.reconcile(fin, attemptId);
  await post();
  const change = { orderId, amountMinor: -238, reason: 'order_change', batchId: null };
  // Paid with the original amount. Nothing else can be paid yet, and Finance does not have to act.
  await pages({ availableMinor: 0, scheduleReason: 'below_minimum', adjustments: [{ ...change, includedInPreview: false }] });
  await handOver(later.orderId);
  await fund(later.orderId);
  sb.clock.set('2026-12-30T06:00:00Z');
  await pages({ availableMinor: 1680 - 238, scheduleReason: null, adjustments: [{ ...change, includedInPreview: true }] });
  const next = await service.schedule(fin, scope, '2026-12-30');
  expect(next).toMatchObject({ netMinor: 1680 - 238 });
  await pages({ availableMinor: 0, adjustments: [{ ...change, batchId: next!.batchId, includedInPreview: false }] });
});
