import { randomUUID } from 'node:crypto';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { withTx, type Pool } from '../../src/db/pool';
import { FakeClock } from '../../src/platform/clock';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';
import {
  requireCurrentSubscriptionOffer, resolveSubscriptionOffer, subscriptionOfferCommand,
} from '../../src/modules/markets/subscription-offers';

const { founderA: admin, founderB: owner, makerA, makerB, buyer1, support } = SANDBOX_IDS.people;
const { pilot, london } = SANDBOX_IDS.markets;
const { a, b } = CATALOG_IDS.makers;
const opensAt = '2027-01-01T05:00:00.000Z';
const endsAt = '2027-02-01T05:00:00.000Z';
const qualifiesFrom = opensAt;
const qualifiesUntil = endsAt;
const paid = { kind: 'paid', currency: 'USD', regularMinor: 2999, introMinor: 1999, introMonths: 3,
  opensAt, endsAt, qualifiesFrom, qualifiesUntil };
const grant = { kind: 'grant', currency: 'USD', regularMinor: 2999, freeMonths: 1,
  opensAt, endsAt, qualifiesFrom, qualifiesUntil, grantStartsAt: endsAt, grantEndsAt: '2027-03-01T05:00:00.000Z' };
const scope = (marketId: string | null = pilot, makerId: string | null = null) =>
  ({ offerRef: randomUUID(), marketId, makerId, reason: 'sandbox prices' });
type Scope = ReturnType<typeof scope>;

let db: Pool;
let clock: FakeClock;
let close: () => Promise<void>;

beforeEach(async () => {
  const { sb } = await freshWorld();
  close = () => sb.app.close();
  db = sb.deps.pool;
  clock = new FakeClock('2026-12-28T00:00:00.000Z');
  await db.query("INSERT INTO role_grants(person_id,role,granted_at) VALUES ($1,'ADM',$2)", [admin, clock.now()]);
});
afterEach(async () => { await close(); });

function run(person: string, body: object, key: string = randomUUID()) {
  return withTx(db, tx => subscriptionOfferCommand(tx, person, clock, key, body));
}
const draft = (target: Scope, terms: object = paid, expectedVersion = 0) =>
  run(admin, { ...target, action: 'draft', expectedVersion, terms });
const act = (target: Scope, action: string, expectedVersion = 1) => run(owner, { ...target, action, expectedVersion });
async function approved(target: Scope, terms: object = paid) {
  await draft(target, terms);
  await act(target, 'approve');
}
async function published(target: Scope, terms: object = paid) {
  await approved(target, terms);
  return (await act(target, 'publish')).body;
}
const read = (person: string, at = opensAt) => resolveSubscriptionOffer(db, person, new Date(at));
const accept = (person: string, id: string) => withTx(db, tx => requireCurrentSubscriptionOffer(tx, person, clock, id));
const status = (httpStatus: number) => ({ httpStatus });

describe('P06-02A reasoned offer rejection', () => {
  it('keeps one scoped audit and receipt, closes the rejected draft and permits a corrected revision', async () => {
    const target = scope(pilot, a);
    const first = (await draft(target, grant)).body;
    const reason = 'Correct the start of this grant';
    const reject = { ...target, action: 'reject', expectedVersion: 1, reason };
    const key = randomUUID();
    const replies = await Promise.all([run(owner, reject, key), run(owner, reject, key)]);
    const receipt = { ...first, action: 'reject' };
    expect(replies.map(x => x.replayed).sort()).toEqual([false, true]);
    for (const reply of replies) expect(reply).toMatchObject({ statusCode: 200, body: receipt });
    await expect(run(owner, { ...reject, reason: 'Changed' }, key)).rejects.toMatchObject({ code: 'idempotency_key_reused' });
    for (const decision of ['reject', 'approve', 'publish', 'retire']) {
      await expect(act(target, decision)).rejects.toMatchObject({ code: 'offer_stage_changed' });
    }
    expect(await read(makerA)).toBeNull();
    expect((await db.query('SELECT FROM subscription_publications')).rowCount).toBe(0);
    const audits = await db.query(
      "SELECT subject_id,actor_id,market_id,reason,before,after FROM audit_events WHERE action='subscription_offer.reject'");
    expect(audits.rows).toEqual([{ subject_id: first.offerId, actor_id: owner, market_id: pilot, reason,
      before: expect.objectContaining({ version: 1, approvedBy: null, published: false }), after: receipt }]);
    const events = await db.query(
      "SELECT aggregate_id,aggregate_version,market_id,payload FROM outbox WHERE event_type='subscription_offer.reject'");
    expect(events.rows).toEqual([{ aggregate_id: target.offerRef, aggregate_version: 1, market_id: pilot, payload: receipt }]);

    const next = (await draft(target, paid, 1)).body;
    await expect(act(target, 'reject', 1)).rejects.toMatchObject({ code: 'offer_version_changed' });
    await act(target, 'approve', 2);
    await expect(act(target, 'reject', 2)).rejects.toMatchObject({ code: 'offer_stage_changed' });
    await act(target, 'publish', 2);
    await expect(act(target, 'reject', 2)).rejects.toMatchObject({ code: 'offer_stage_changed' });
    expect((await read(makerA))?.offerId).toBe(next.offerId);
    expect(await run(owner, reject, key)).toEqual({ statusCode: 200, body: receipt, replayed: true });
    expect((await db.query('SELECT FROM subscription_agreements')).rowCount).toBe(0);
    expect((await db.query('SELECT FROM subscription_invoices')).rowCount).toBe(0);
    await db.query("UPDATE role_grants SET expires_at=$1 WHERE person_id=$2 AND role='OWN'", [opensAt, owner]);
    clock.set(opensAt);
    await expect(run(owner, reject, key)).rejects.toMatchObject(status(403));
  });

  it('requires a reason, exact scope and a distinct platform Owner before deciding a pending draft', async () => {
    const target = scope(pilot, a);
    await draft(target);
    const body = { ...target, action: 'reject', expectedVersion: 1 };
    for (const invalid of [{ reason: '   ' }, { reason: undefined }, { terms: paid }, { expectedVersion: 0 }]) {
      await expect(run(owner, { ...body, ...invalid })).rejects.toMatchObject(status(422));
    }
    await expect(run(admin, body)).rejects.toMatchObject({ code: 'distinct_owner_required' });
    await expect(run(support, body)).rejects.toMatchObject(status(403));
    await expect(run(owner, { ...body, makerId: b })).rejects.toMatchObject(status(404));
    await expect(run(owner, { ...body, marketId: london })).rejects.toMatchObject(status(404));
    await expect(run(owner, { ...body, offerRef: randomUUID() })).rejects.toMatchObject(status(404));
    clock.set(endsAt);
    await expect(run(owner, body)).rejects.toMatchObject({ code: 'offer_expired' });
    expect((await db.query("SELECT FROM audit_events WHERE subject_type='subscription_offer'")).rowCount).toBe(1);
    expect((await db.query("SELECT FROM outbox WHERE aggregate_type='subscription_offer'")).rowCount).toBe(1);
  });

  it.each([['approve', 'reject'], ['reject', 'approve']])(
    'serializes a committed %s against a waiting %s on the same revision', async (first, second) => {
      const target = scope();
      await draft(target);
      const tx = await db.connect();
      try {
        await tx.query('BEGIN');
        await subscriptionOfferCommand(tx, owner, clock, randomUUID(), { ...target, action: first, expectedVersion: 1 });
        const pending = Promise.allSettled([act(target, second)]);
        await expect.poll(async () => (await tx.query(
          'SELECT FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))')).rowCount,
        { timeout: 5000 }).toBe(1);
        await tx.query('COMMIT');
        expect(await pending).toMatchObject([{ status: 'rejected', reason: { code: 'offer_stage_changed' } }]);
      } finally {
        await tx.query('ROLLBACK');
        tx.release();
      }
      const actions = await db.query("SELECT action FROM audit_events WHERE subject_type='subscription_offer'");
      expect(actions.rows.map(r => r.action).sort()).toEqual(['subscription_offer.draft', 'subscription_offer.' + first].sort());
    });

  it('cannot approve a rejected draft through a transaction snapshot predating the decision', async () => {
    const target = scope();
    await draft(target);
    await expect(withTx(db, async tx => {
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await tx.query('SELECT FROM subscription_offers');
      await act(target, 'reject');
      return subscriptionOfferCommand(tx, owner, clock, randomUUID(), { ...target, action: 'approve', expectedVersion: 1 });
    })).rejects.toMatchObject({ code: 'offer_stage_changed' });
    await expect(act(target, 'publish')).rejects.toMatchObject({ code: 'offer_stage_changed' });
  });

  it.each([1, 0])('checks the Administrator at the final Owner lock with %i ms left', async remaining => {
    const target = scope();
    await draft(target);
    await db.query("UPDATE role_grants SET expires_at=$1 WHERE person_id=$2 AND role='ADM'", [opensAt, admin]);
    const key = randomUUID();
    const outbox = await db.connect();
    const grantLock = await db.connect();
    const waitForCommand = async (blocker: typeof outbox) => {
      const { rows: [{ pid }] } = await blocker.query('SELECT pg_backend_pid() AS pid');
      await expect.poll(async () => (await db.query(
        'SELECT FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rowCount,
      { timeout: 5000 }).toBe(1);
    };
    try {
      await outbox.query('BEGIN');
      await outbox.query('LOCK outbox IN ACCESS EXCLUSIVE MODE');
      const pending = Promise.allSettled([run(owner, { ...target, action: 'reject', expectedVersion: 1 }, key)]);
      await waitForCommand(outbox);

      // The first authority check already locked the Owner's original rows.
      // An unrelated new grant delays only the final Owner read.
      const { rows: [extra] } = await db.query(
        "INSERT INTO role_grants(person_id,role,market_id,granted_at) VALUES ($1,'SUP',$2,$3) RETURNING id",
        [owner, london, clock.now()]);
      await grantLock.query('BEGIN');
      await grantLock.query('SELECT FROM role_grants WHERE id=$1 FOR UPDATE', [extra.id]);
      await outbox.query('ROLLBACK');
      await waitForCommand(grantLock);
      clock.set(new Date(Date.parse(opensAt) - remaining).toISOString());
      await grantLock.query('ROLLBACK');

      const result = await pending;
      const expectedCount = remaining ? 1 : 0;
      expect((await db.query("SELECT FROM audit_events WHERE action='subscription_offer.reject'")).rowCount).toBe(expectedCount);
      expect((await db.query("SELECT FROM outbox WHERE event_type='subscription_offer.reject'")).rowCount).toBe(expectedCount);
      expect((await db.query('SELECT FROM commands WHERE idempotency_key=$1', [key])).rowCount).toBe(expectedCount);
      if (remaining) {
        expect(result).toMatchObject([{ status: 'fulfilled', value: { body: { action: 'reject' } } }]);
      } else {
        expect(result).toMatchObject([{ status: 'rejected', reason: { httpStatus: 403, code: 'missing_grant' } }]);
      }
    } finally {
      await grantLock.query('ROLLBACK');
      grantLock.release();
      await outbox.query('ROLLBACK');
      outbox.release();
    }
  });

  it('rolls back the rejection and receipt if the Owner expires during the outbox wait', async () => {
    const target = scope();
    await draft(target);
    await db.query("UPDATE role_grants SET expires_at=$1 WHERE person_id=$2 AND role='OWN'", [opensAt, owner]);
    const key = randomUUID();
    const lock = await db.connect();
    await lock.query('BEGIN');
    await lock.query('LOCK outbox IN ACCESS EXCLUSIVE MODE');
    const pending = Promise.allSettled([run(owner, { ...target, action: 'reject', expectedVersion: 1 }, key)]);
    try {
      await expect.poll(async () => (await db.query(
        "SELECT FROM pg_locks WHERE relation='outbox'::regclass AND NOT granted")).rowCount, { timeout: 5000 }).toBe(1);
      clock.set(opensAt);
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
    expect(await pending).toMatchObject([{ status: 'rejected', reason: status(403) }]);
    expect((await db.query("SELECT FROM audit_events WHERE action='subscription_offer.reject'")).rowCount).toBe(0);
    expect((await db.query("SELECT FROM outbox WHERE event_type='subscription_offer.reject'")).rowCount).toBe(0);
    expect((await db.query('SELECT FROM commands WHERE idempotency_key=$1', [key])).rowCount).toBe(0);
  });
});

describe('P06-02 offer lifecycle', () => {
  it('requires a current scoped Administrator, then approval and publication by a distinct platform Owner', async () => {
    const s = scope();
    const cmd = { ...s, action: 'draft', expectedVersion: 0, terms: paid };
    await expect(run(owner, cmd)).rejects.toMatchObject(status(403));
    await expect(run(support, cmd)).rejects.toMatchObject(status(403));
    await db.query("INSERT INTO role_grants(person_id,role,market_id,granted_at) VALUES ($1,'ADM',$2,$3)",
      [support, pilot, clock.now()]);
    await expect(run(support, { ...cmd, marketId: null })).rejects.toMatchObject(status(403));
    await expect(run(support, { ...cmd, marketId: london })).rejects.toMatchObject(status(403));
    await run(admin, cmd);
    await expect(act(s, 'publish')).rejects.toMatchObject(status(409));
    await expect(run(admin, { ...s, action: 'approve', expectedVersion: 1 })).rejects.toMatchObject(status(403));
    await expect(run(support, { ...s, action: 'approve', expectedVersion: 1 })).rejects.toMatchObject(status(403));
    await act(s, 'approve');
    expect(await read(makerA)).toBeNull();
    await expect(run(admin, { ...s, action: 'publish', expectedVersion: 1 })).rejects.toMatchObject(status(403));
    const receipt = await act(s, 'publish');
    expect(await read(makerA)).toMatchObject({ offerId: receipt.body.offerId, version: 1, terms: paid });
  });

  it('uses inclusive starts and exclusive closes and keeps qualification distinct from enrollment', async () => {
    const offer = await published(scope());
    expect(await read(makerA, '2027-01-01T04:59:59.999Z')).toBeNull();
    expect((await read(makerA))?.offerId).toBe(offer.offerId);
    expect((await read(makerA, '2027-02-01T04:59:59.999Z'))?.offerId).toBe(offer.offerId);
    expect(await read(makerA, endsAt)).toBeNull();
    const from = '2027-01-10T00:00:00Z';
    const until = '2027-01-15T00:00:00Z';
    const special = await published(scope(pilot, a), { ...paid, qualifiesFrom: from, qualifiesUntil: until });
    expect((await read(makerA))?.offerId).toBe(offer.offerId);
    expect((await read(makerA, from))?.offerId).toBe(special.offerId);
    expect((await read(makerA, until))?.offerId).toBe(offer.offerId);
  });

  it('picks one targeted grant ahead of market and default, and isolates makers and currencies', async () => {
    const global = await published(scope(null));
    const market = await published(scope());
    const special = await published(scope(pilot, a), grant);
    expect(await read(makerA)).toMatchObject({ offerId: special.offerId, terms: grant });
    expect((await read(makerB))?.offerId).toBe(market.offerId);
    await expect(read(support)).rejects.toMatchObject(status(404));
    await db.query("INSERT INTO makers(person_id,market_id,public_name,locality,created_at) VALUES ($1,$2,'Synthetic','Test',$3)",
      [buyer1, london, clock.now()]);
    expect(await read(buyer1)).toBeNull();
    await expect(draft(scope(london))).rejects.toMatchObject(status(422));
    await expect(draft(scope(london, a))).rejects.toMatchObject(status(404));
    expect(global.offerId).not.toBe(market.offerId);
    clock.set(opensAt);
    await expect(accept(makerB, special.offerId)).rejects.toMatchObject(status(409));
    await expect(accept(makerA, market.offerId)).rejects.toMatchObject(status(409));
    expect((await accept(makerA, special.offerId)).offerId).toBe(special.offerId);
  });

  it('rejects invalid dates, blank reasons, malformed prices and arbitrary benefits', async () => {
    for (const terms of [
      { ...paid, endsAt: opensAt }, { ...paid, opensAt: '2027-02-29T00:00:00Z' },
      { ...paid, qualifiesFrom: endsAt }, { ...paid, qualifiesUntil: 'nonsense' },
      { ...paid, regularMinor: 2999.5 }, { ...paid, introMonths: 4 }, { ...paid, introMinor: 0 },
      { ...paid, freeMonths: 2 }, { ...paid, role: 'premium' }, { ...grant, freeMonths: 0 },
      { ...grant, grantEndsAt: endsAt }, { ...grant, grantStartsAt: opensAt }, { ...grant, freeMonths: 2 },
    ]) await expect(draft(scope(pilot, a), terms)).rejects.toMatchObject(status(422));
    await expect(draft(scope(), grant)).rejects.toMatchObject(status(422));
    await expect(draft({ ...scope(), reason: '  ' })).rejects.toMatchObject(status(422));
    expect((await db.query('SELECT * FROM subscription_offers')).rows).toHaveLength(0);
  });

  it('keeps the version chain and audit, and requires fresh acceptance after a change', async () => {
    const s = scope();
    const first = await published(s);
    clock.set(opensAt);
    const accepted = await accept(makerA, first.offerId);
    const insert = () => db.query(
      "INSERT INTO subscription_agreements(offer_id,kind,maker_id,market_id,currency,actor_id,locale,terms,anchor_local,timezone,accepted_at) " +
      "VALUES ($1,'paid',$2,$3,'USD',$4,'en',$5,'2027-01-01','America/New_York',$6)",
      [first.offerId, a, pilot, makerA, accepted.terms, clock.now()]);
    await insert();
    await expect(draft(s)).rejects.toMatchObject(status(409));
    await expect(draft({ ...s, makerId: b }, paid, 1)).rejects.toMatchObject(status(404));
    await act(s, 'retire');
    await expect(insert()).rejects.toMatchObject({ code: '23514' });
    expect(await read(makerA)).toBeNull();
    await draft(s, paid, 1);
    await expect(act(s, 'approve', 1)).rejects.toMatchObject(status(409));
    await act(s, 'approve', 2);
    const next = await act(s, 'publish', 2);
    await expect(accept(makerA, first.offerId)).rejects.toMatchObject(status(409));
    expect((await read(makerA))?.offerId).toBe(next.body.offerId);
    expect((await db.query('SELECT offer_id,terms FROM subscription_agreements')).rows)
      .toEqual([{ offer_id: first.offerId, terms: accepted.terms }]);
    const audits = await db.query("SELECT action,reason,before,after FROM audit_events WHERE subject_type='subscription_offer'");
    expect(audits.rowCount).toBe(7);
    expect(audits.rows).toContainEqual(expect.objectContaining({
      reason: s.reason, before: expect.objectContaining({ version: 1 }), after: expect.objectContaining({ version: 2 }),
    }));
    expect((await db.query("SELECT * FROM outbox WHERE aggregate_type='subscription_offer'")).rowCount).toBe(7);
    expect((await db.query('SELECT * FROM subscription_invoices')).rowCount).toBe(0);
  });

  it('serializes competing equal scopes but permits back-to-back windows', async () => {
    const one = scope();
    const two = scope();
    await approved(one);
    await approved(two);
    const races = await Promise.allSettled([act(one, 'publish'), act(two, 'publish')]);
    expect(races.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(races.find(r => r.status === 'rejected')).toMatchObject({ reason: status(409) });
    const until = '2027-03-01T05:00:00Z';
    await published(scope(), { ...paid, opensAt: endsAt, endsAt: until, qualifiesFrom: endsAt, qualifiesUntil: until });
    expect((await db.query('SELECT * FROM subscription_publications')).rowCount).toBe(2);
  });

  it('deduplicates concurrent commands, canonicalizes instants and rejects changes or expired replays', async () => {
    const s = scope();
    const cmd = { ...s, action: 'draft', expectedVersion: 0, terms: paid };
    const key = randomUUID();
    const replies = await Promise.all([run(admin, cmd, key), run(admin, cmd, key)]);
    expect(replies.map(x => x.replayed).sort()).toEqual([false, true]);
    expect(replies[0].body).toEqual(replies[1].body);
    expect((await run(admin, { ...cmd, terms: { ...paid, opensAt: '2027-01-01T00:00:00-05:00' } }, key)).replayed).toBe(true);
    await expect(run(admin, { ...cmd, reason: 'another' }, key)).rejects.toMatchObject(status(409));
    await db.query("UPDATE role_grants SET expires_at=$1 WHERE role='ADM'", [opensAt]);
    clock.set(opensAt);
    await expect(run(admin, cmd, key)).rejects.toMatchObject(status(403));
    await expect(act(s, 'approve')).rejects.toMatchObject(status(403));
    expect((await db.query("SELECT * FROM audit_events WHERE subject_type='subscription_offer'")).rowCount).toBe(1);
  });

  it('rolls back publication when platform authority expires during the outbox write', async () => {
    const s = scope();
    await approved(s);
    await db.query("UPDATE role_grants SET expires_at=$1 WHERE person_id=$2 AND role='OWN'", [opensAt, owner]);
    const lock = await db.connect();
    await lock.query('BEGIN');
    await lock.query('LOCK outbox IN ACCESS EXCLUSIVE MODE');
    // Observe expected rejections before releasing the lock. The waiting connection
    // can receive its error before the unlock finishes on the other connection.
    const request = Promise.allSettled([act(s, 'publish')]);
    try {
      await expect.poll(async () => (await db.query(
        "SELECT 1 FROM pg_locks WHERE relation='outbox'::regclass AND NOT granted")).rowCount, { timeout: 5000 }).toBe(1);
      clock.set(opensAt);
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
    expect(await request).toMatchObject([{ status: 'rejected', reason: status(403) }]);
    expect((await db.query('SELECT * FROM subscription_publications')).rows).toHaveLength(0);
  });

  it('admits another version when the former qualification ends before its enrollment closes', async () => {
    const target = scope();
    const boundary = '2027-01-16T00:00:00Z';
    await published(target, { ...paid, qualifiesUntil: boundary });
    clock.set(boundary);
    await draft(target, { ...paid, qualifiesFrom: boundary }, 1);
    await act(target, 'approve', 2);
    const current = await act(target, 'publish', 2);
    expect((await read(makerA, boundary))?.offerId).toBe(current.body.offerId);
  });

  it('forces a fresh preview if the maker gets a grant instead of the discounted price', async () => {
    const target = scope(pilot, a);
    const paidVersion = await published(target);
    await act(target, 'retire');
    await draft(target, grant, 1);
    await act(target, 'approve', 2);
    await act(target, 'publish', 2);
    clock.set(opensAt);
    await expect(accept(makerA, paidVersion.offerId)).rejects.toMatchObject(status(409));
    expect(await read(makerA)).toMatchObject({ version: 2, terms: { freeMonths: 1, renewal: 'basic_unless_opt_in' } });
  });

  it('rejects a quote that closes during a read lock wait', async () => {
    const first = await published(scope());
    clock.set(opensAt);
    const lock = await db.connect();
    await lock.query('BEGIN');
    await lock.query('LOCK subscription_offers IN ACCESS EXCLUSIVE MODE');
    const attempt = Promise.allSettled([accept(makerA, first.offerId)]);
    try {
      await expect.poll(async () => (await db.query(
        "SELECT 1 FROM pg_locks WHERE relation='subscription_offers'::regclass AND NOT granted")).rowCount,
        { timeout: 5000 }).toBe(1);
      clock.set(endsAt);
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
    expect(await attempt).toMatchObject([{ status: 'rejected', reason: status(409) }]);
  });

  it('serializes agreement insertion against a retirement that commits during the attempt', async () => {
    const target = scope();
    const first = await published(target);
    clock.set(opensAt);
    const tx = await db.connect();
    await tx.query('BEGIN');
    await subscriptionOfferCommand(tx, owner, clock, randomUUID(), { ...target, action: 'retire', expectedVersion: 1 });
    const attempt = Promise.allSettled([db.query(
      "INSERT INTO subscription_agreements(offer_id,kind,maker_id,market_id,currency,actor_id,locale,terms,anchor_local,timezone,accepted_at) " +
      "VALUES ($1,'paid',$2,$3,'USD',$4,'en',$5,'2027-01-01','America/New_York',$6)",
      [first.offerId, a, pilot, makerA, paid, clock.now()])]);
    try {
      await expect.poll(async () => (await db.query(
        "SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())"
      )).rowCount, { timeout: 5000 }).toBe(1);
    } finally {
      await tx.query('COMMIT');
      tx.release();
    }
    expect(await attempt).toMatchObject([{ status: 'rejected', reason: { code: '23514' } }]);
    expect((await db.query('SELECT * FROM subscription_agreements')).rowCount).toBe(0);
  });
});
