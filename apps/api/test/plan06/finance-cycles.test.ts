import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx } from '../../src/db/pool';
import { recordPayoutSignal, schedulePayout } from '../../src/modules/ledger/payouts';
import { api, setupPayment, placeConfirmedOrder, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { subscriptionOfferCommand } from '../../src/modules/markets/subscription-offers';
import { subscriptionQuote } from '../../src/modules/markets/subscription-quotes';
import {
  acceptSubscriptionQuote, confirmSubscriptionFunding, enrollSubscription, materializeRenewal,
  previewSubscriptionFunding,
} from '../../src/modules/payments/subscriptions';
import { freshWorld } from '../helpers/sandbox';

let sb: Sandbox;
const jan = '2027-01-01T05:00:00.000Z';
const feb = '2027-02-01T05:00:00.000Z';
const mar = '2027-03-01T05:00:00.000Z';
const deadline = '2027-02-04T05:00:00.000Z';
const { founderA, founderB, makerA, support } = SANDBOX_IDS.people;
const { pilot: marketId } = SANDBOX_IDS.markets;
const { a: makerId, b: otherMaker } = CATALOG_IDS.makers;
const policy = { agreementVersion: 'v1', quote: { taxBps: 0, ttlMs: 300_000, version: 'test' } };
const premium = {
  version: 'weekly-1', plan: 'premium', cadence: 'weekly', effectiveAt: jan, anchor: '2027-01-06',
  cutoffDaysBefore: 1, cutoffTime: '00:00', runTime: '09:00', minimumMinor: 1,
};
const basic = { ...premium, version: 'basic-1', plan: 'basic', cadence: 'fortnightly' };
const desk = (id: string) => `/v1/ops/markets/${marketId}/makers/${id}/payouts`;
const post = (calendar: typeof premium, key: string = randomUUID(), id: string = makerId, actor: string = founderA) =>
  api(sb, actor, 'POST', desk(id) + '/cycles', calendar, { idempotencyKey: key });
const sql = async (query: string, args: unknown[] = []) => (await sb.deps.pool.query(query, args)).rows;

async function enroll(grant = false) {
  const db = sb.deps.pool;
  const scope = { marketId, makerId: grant ? makerId : null, offerRef: randomUUID(), reason: 'synthetic' };
  const until = grant ? feb : '2028-01-01T05:00:00Z';
  const terms = {
    opensAt: jan, endsAt: until, qualifiesFrom: jan, qualifiesUntil: until,
    currency: 'USD', regularMinor: 2999,
    ...(grant ? { kind: 'grant', freeMonths: 1, grantStartsAt: feb, grantEndsAt: mar }
      : { kind: 'paid', introMinor: 1999, introMonths: 3 }),
  };
  for (const action of ['draft', 'approve', 'publish']) {
    await withTx(db, tx => subscriptionOfferCommand(tx, action === 'draft' ? founderA : founderB, sb.clock,
      randomUUID(), { ...scope, action, ...(action === 'draft' ? { terms, expectedVersion: 0 } : { expectedVersion: 1 }) }));
  }
  const quote = await withTx(db, tx => subscriptionQuote(tx, makerA, sb.clock, policy.quote, randomUUID()));
  const receipt = await withTx(db, tx => acceptSubscriptionQuote(tx, makerA, sb.clock, policy, randomUUID(), {
    quote, agreementVersion: policy.agreementVersion, route: grant ? 'grant' : 'website', accepted: true,
  }));
  return enrollSubscription(db, makerA, sb.clock, policy, randomUUID(), { acceptanceId: receipt.id }, {
    mode: 'fake', charge: async r => ({ ...r, outcome: 'settled', evidenceRef: randomUUID(), decidedAt: r.startedAt }),
  });
}

async function noCycle() {
  expect(await sql('SELECT version FROM payout_cycles')).toEqual([]);
  expect(await sql('SELECT id FROM finance_desk_actions')).toEqual([]);
  expect(await sql("SELECT 1 FROM audit_events WHERE action='payout.cycle'")).toEqual([]);
}

describe('P06-12B · Finance calendars use coverage at the effective instant', () => {
  beforeEach(async () => {
    ({ sb } = await freshWorld({ clockIso: jan }));
    await sql("INSERT INTO role_grants(person_id,role,granted_at) VALUES ($1,'ADM',$2)", [founderA, jan]);
  });
  afterEach(async () => { await sb.app.close(); });

  it.each([basic, { ...premium, cadence: 'fortnightly' }])('rejects $plan $cadence while paid', async invalid => {
    await enroll();
    expect((await post(invalid)).status).toBe(409);
    await noCycle();
  });

  it('binds a dated grant to its start and exclusive end, preserving unrelated maker calendars', async () => {
    await enroll(true);
    expect((await post(premium)).status).toBe(409);
    expect((await post({ ...basic, cadence: 'weekly' })).status).toBe(409);
    expect((await post(basic)).status).toBe(201);
    expect((await post(premium, randomUUID(), otherMaker)).status).toBe(201);
    const start = { ...premium, effectiveAt: feb, anchor: '2027-02-03' };
    expect((await post(start)).status).toBe(201);
    expect((await post({ ...start, version: 'weekly-2', effectiveAt: mar, anchor: '2027-03-03' })).status).toBe(409);
    const end = { ...basic, version: 'basic-2', effectiveAt: mar, anchor: '2027-03-03' };
    expect((await post(end)).status).toBe(201);
    sb.clock.set(feb);
    expect((await api(sb, makerA, 'GET', '/v1/maker/payouts')).body).toMatchObject({ cycle: start, nextCycle: end });
    sb.clock.set(mar);
    expect((await api(sb, founderA, 'GET', desk(makerId))).body).toMatchObject({ cycle: end, nextCycle: null });
  });

  async function grace() {
    const { agreementId } = await enroll();
    const db = sb.deps.pool;
    const preview = await withTx(db, tx => previewSubscriptionFunding(tx, makerA, sb.clock, policy,
      { agreementId, action: 'future', route: 'website' }));
    await withTx(db, tx => confirmSubscriptionFunding(tx, makerA, sb.clock, policy, randomUUID(),
      { preview, accepted: true }));
    sb.clock.set(feb);
    const bill = await withTx(db, tx => materializeRenewal(tx, agreementId, new Date(feb), sb.clock, policy));
    expect(bill.status).toBe('issued');
    return agreementId;
  }

  it('keeps grace weekly and permits Basic at the deadline without creating a payment', async () => {
    await grace();
    const anchor = '2027-02-06';
    expect((await post({ ...basic, effectiveAt: feb, anchor })).status).toBe(409);
    expect((await post({ ...premium, effectiveAt: feb, anchor })).status).toBe(201);
    expect((await post({ ...basic, effectiveAt: deadline, anchor })).status).toBe(201);
    expect(await sql("SELECT 1 FROM subscription_attempts t JOIN subscription_invoices i ON i.id=t.invoice_id WHERE i.kind='renewal'")).toEqual([]);
    expect(await sql('SELECT 1 FROM payout_batches')).toEqual([]);
  });

  it.each([0, 1])('rechecks grace after a cancellation wins the payout lock at due plus %i ms', async offset => {
    const agreementId = await grace();
    sb.clock.advance(offset);
    const effectiveAt = sb.clock.now().toISOString();
    const db = sb.deps.pool;
    const preview = await withTx(db, tx => previewSubscriptionFunding(tx, makerA, sb.clock, policy,
      { agreementId, action: 'cancel' }));
    const first = await db.connect();
    try {
      await first.query('BEGIN');
      await confirmSubscriptionFunding(first, makerA, sb.clock, policy, randomUUID(), { preview, accepted: true });
      const { rows: [{ pid }] } = await first.query('SELECT pg_backend_pid() AS pid');
      const pending = post({ ...premium, effectiveAt, anchor: '2027-02-03' });
      await blocked(pid);
      await first.query('COMMIT');
      expect((await pending).status).toBe(409);
      await noCycle();
      expect((await post({ ...basic, effectiveAt, anchor: '2027-02-03' })).status).toBe(201);
    } finally {
      await first.query('ROLLBACK');
      first.release();
    }
  });

  it('does not redate or recompute an existing batch on a signed Basic transition', async () => {
    const buyer = SANDBOX_IDS.people.buyer1;
    const scope = { marketId, makerId, currency: 'USD' };
    sb.clock.set('2026-12-07T15:00:00.000Z');
    await setupPayment(sb, buyer);
    const orderId = await placeConfirmedOrder(sb, buyer, {
      makerId, makerPersonId: makerA, listingVersionId: CATALOG_IDS.versions.brownies, expectedTotalMinor: 2120,
    });
    const { body } = await api(sb, buyer, 'GET', `/v1/orders/${orderId}/handoff-code`);
    expect((await api(sb, makerA, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code: body.code })).status).toBe(200);
    const [{ id }] = await sql('SELECT id FROM payables WHERE seller_order_id=$1', [orderId]);
    sb.clock.set(jan);
    await withTx(sb.deps.pool, tx => recordPayoutSignal(tx, scope, {
      kind: 'available', payableId: id, reference: randomUUID(), observedAt: sb.clock.now(), amountMinor: 1680,
    }));
    await enroll();
    expect((await post(premium)).status).toBe(201);
    const schedule = () => withTx(sb.deps.pool, tx =>
      schedulePayout(tx, scope, premium.anchor, () => sb.clock.now(), undefined, 'acct_fake_platform'));
    sb.clock.set('2027-01-05T06:00:00.000Z');
    const batch = await schedule();
    expect(batch).toMatchObject({ version: premium.version, runDate: premium.anchor, netMinor: 1680 });
    expect((await post({ ...basic, effectiveAt: feb, anchor: '2027-02-03' })).status).toBe(201);
    sb.clock.set(feb);
    expect(await schedule()).toEqual(batch);
    expect(await sql('SELECT 1 FROM payout_batches')).toHaveLength(1);
    expect(await sql("SELECT 1 FROM jobs WHERE kind='payout.send'")).toEqual([]);
  });

  it('records one signed calendar and replays only for the same current signer', async () => {
    await enroll();
    expect((await post(premium, randomUUID(), makerId, support)).status).toBe(403);
    const key = randomUUID();
    const results = await Promise.all([post(premium, key), post(premium, key)]);
    expect(results.map(r => r.status)).toEqual([201, 201]);
    expect(results.map(r => r.headers['idempotent-replayed']).sort()).toEqual(['false', 'true']);
    expect(results[1].body).toEqual(results[0].body);
    expect((await post({ ...premium, minimumMinor: 3 }, key)).status).toBe(409);
    sb.clock.set(feb);
    const replay = await post(premium, key);
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(results[0].body);
    const saved = await sql(`SELECT a.id, a.actor_id, a.grant_id, a.version FROM finance_desk_actions a
      JOIN audit_events e ON e.actor_id=a.actor_id AND e.after->>'grantId'=a.grant_id::text
        AND e.after->>'actionId'=a.id::text AND e.subject_id=a.maker_id AND e.action='payout.cycle'`);
    expect(saved).toMatchObject([{ id: replay.body.actionId, actor_id: founderA, version: premium.version }]);
    await sql('UPDATE role_grants SET expires_at=$1 WHERE id=$2', [feb, saved[0].grant_id]);
    expect((await post(premium, key)).status).toBe(403);
    expect(await sql('SELECT 1 FROM payout_cycles')).toHaveLength(1);
    expect(await sql('SELECT 1 FROM finance_desk_actions')).toHaveLength(1);
    expect(await sql("SELECT 1 FROM audit_events WHERE action='payout.cycle'")).toHaveLength(1);
  });

  it.each(['payout_cycles', 'commands'] as const)('rolls back a cycle backdated during the %s write', async table => {
    await enroll();
    const reply = await stalled(table, () => sb.clock.advance(1));
    expect(reply.status).toBe(table === 'payout_cycles' ? 409 : 422);
    await noCycle();
  });

  it('rechecks Finance authority after waiting for the subscription cycle write', async () => {
    await enroll();
    const expires = '2027-01-01T05:00:01.000Z';
    await sql("UPDATE role_grants SET expires_at=$1 WHERE role='FIN' AND person_id=$2", [expires, founderA]);
    const reply = await stalled('payout_cycles', () => sb.clock.set(expires),
      { ...premium, effectiveAt: '2027-01-02T05:00:00.000Z' });
    expect(reply.status).toBe(403);
    await noCycle();
  });
});

async function stalled(table: 'commands' | 'payout_cycles', advance: () => void, body = premium) {
  const blocker = await sb.deps.pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE ' + table + ' IN SHARE MODE');
    const { rows: [{ pid }] } = await blocker.query('SELECT pg_backend_pid() AS pid');
    const pending = post(body);
    await blocked(pid);
    advance();
    await blocker.query('COMMIT');
    return await pending;
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
}

async function blocked(pid: number) {
  await vi.waitFor(async () => {
    expect(await sql('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).toHaveLength(1);
  }, { timeout: 5000 });
}
