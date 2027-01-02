import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Pool, type Tx } from '../../src/db/pool';
import { subscriptionOfferCommand } from '../../src/modules/markets/subscription-offers';
import { readSubscriptionOfferCatalog } from '../../src/modules/markets/subscription-offers/catalog';
import { FakeClock } from '../../src/platform/clock';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const { founderA: author, founderB: owner, buyer1: otherOwner, buyer2: local, support } = SANDBOX_IDS.people;
const { pilot, london } = SANDBOX_IDS.markets;
const { a, b } = CATALOG_IDS.makers;
const market = { marketId: pilot, makerId: null };
const maker = { ...market, makerId: a };
const defaults = { marketId: null, makerId: null };
const opensAt = '2027-01-01T05:00:00.000Z';
const endsAt = '2027-02-01T05:00:00.000Z';
const window = { currency: 'USD', regularMinor: 2999, opensAt, endsAt, qualifiesFrom: opensAt, qualifiesUntil: endsAt };
const paid = { ...window, kind: 'paid', introMinor: 1999, introMonths: 3 };
const grant = { ...window, kind: 'grant', freeMonths: 1, grantStartsAt: endsAt, grantEndsAt: '2027-03-01T05:00:00.000Z' };

let db: Pool;
let clock: FakeClock;
let close: () => Promise<void>;

beforeEach(async () => {
  const { sb } = await freshWorld();
  close = () => sb.app.close();
  db = sb.deps.pool;
  clock = new FakeClock('2026-12-28T00:00:00.000Z');
  await db.query(`INSERT INTO role_grants(person_id,role,market_id,granted_at)
    VALUES ($1,'ADM',null,$5), ($2,'ADM',$4,$5), ($3,'OWN',null,$5)`, [author, local, otherOwner, pilot, clock.now()]);
});
afterEach(async () => { await close(); });

const read = (person: string = owner, target: object = { role: 'OWN', ...maker }) =>
  withTx(db, tx => readSubscriptionOfferCatalog(tx, person, clock, target));
function command(body: object, person: string = owner) {
  return withTx(db, tx => subscriptionOfferCommand(tx, person, clock, randomUUID(), { ...body, reason: 'Private review' }));
}
async function draft(scope: object = maker, terms: object = paid, offerRef: string = randomUUID(), expectedVersion = 0) {
  const { body } = await command({ ...scope, action: 'draft', terms, offerRef, expectedVersion }, author);
  return { ...scope, terms, offerRef, offerId: body.offerId, version: body.version, authorId: author };
}
const decide = (item: { offerRef: string; version: number }, action: string) =>
  command({ ...maker, offerRef: item.offerRef, expectedVersion: item.version, action });

async function waitForReader(lock: Tx) {
  // Poll outside the blocking transaction so its cached activity snapshot cannot hide a new connection.
  const { rows: [{ pid }] } = await lock.query('SELECT pg_backend_pid() AS pid');
  await expect.poll(async () => (await db.query(
    'SELECT FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rowCount,
  { timeout: 5000 }).toBe(1);
}

describe('P06-02B staff subscription offer catalog', () => {
  it('requires a trusted person, an explicit authorized role and both scope fields', async () => {
    for (const person of ['invalid', randomUUID()]) {
      await expect(read(person)).rejects.toMatchObject({ httpStatus: 401 });
    }
    for (const target of [
      maker, { role: 'ADM', marketId: pilot }, { role: 'OWN', makerId: null },
      { role: 'OWN', ...maker, actorId: owner }, { role: 'OWN', marketId: null, makerId: a },
      { role: 'OWN', ...maker, marketId: '' }, { role: 'SUP', ...maker },
    ]) await expect(read(owner, target)).rejects.toMatchObject({ httpStatus: 422 });
    await expect(read(support)).rejects.toMatchObject({ httpStatus: 403 });
    await expect(read(owner, { role: 'ADM', ...maker })).rejects.toMatchObject({ httpStatus: 403 });
    await expect(read(local)).rejects.toMatchObject({ httpStatus: 403 });
    for (const marketId of [null, london, randomUUID()]) {
      await expect(read(local, { role: 'ADM', marketId, makerId: null })).rejects.toMatchObject({ httpStatus: 403 });
    }
    for (const scope of [{ marketId: london, makerId: a }, { ...maker, makerId: randomUUID() },
      { marketId: randomUUID(), makerId: null }]) {
      await expect(read(owner, { role: 'OWN', ...scope })).rejects.toMatchObject({ httpStatus: 404 });
    }
    await db.query("UPDATE role_grants SET granted_at=$1 WHERE person_id=$2 AND role='OWN'", [opensAt, owner]);
    await expect(read()).rejects.toMatchObject({ httpStatus: 403 });
  });

  it('isolates default, market and maker catalogs, with exact terms and no writes or audit reasons', async () => {
    const global = await draft(defaults);
    const regional = await draft(market);
    const targeted = await draft(maker, grant);
    const counts = async () => (await db.query(`SELECT (SELECT count(*) FROM audit_events) AS audits,
      (SELECT count(*) FROM commands) AS commands, (SELECT count(*) FROM outbox) AS events,
      (SELECT count(*) FROM subscription_offers) AS offers, (SELECT count(*) FROM subscription_publications) AS publications`)).rows;
    const before = await counts();
    for (const [scope, item] of [[defaults, global], [market, regional], [maker, targeted]] as const) {
      const target = { role: 'ADM', ...scope };
      expect(await read(author, target)).toStrictEqual({
        owner: { actorId: author, ...target }, asOf: clock.now().toISOString(),
        items: [{ ...item, stage: 'draft', approvedBy: null, actions: [] }],
      });
    }
    expect((await read(local, { role: 'ADM', ...maker })).items).toStrictEqual([
      { ...targeted, stage: 'draft', approvedBy: null, actions: [] },
    ]);
    expect((await read(owner, { role: 'OWN', ...maker, makerId: b })).items).toEqual([]);
    expect((await read(owner, { role: 'OWN', marketId: london, makerId: null })).items).toEqual([]);
    expect((await read(author)).items[0].actions).toEqual([]);
    expect(await counts()).toEqual(before);
  });

  it('retains each revision and restricts decisions to the latest eligible version and distinct Owner', async () => {
    const first = await draft(maker, grant);
    expect((await read()).items).toStrictEqual([
      { ...first, stage: 'draft', approvedBy: null, actions: ['approve', 'reject'] },
    ]);
    await decide(first, 'reject');
    const rejected = { ...first, stage: 'rejected', approvedBy: null, actions: [] };
    expect((await read()).items).toStrictEqual([rejected]);
    const second = await draft(maker, paid, first.offerRef, 1);
    await decide(second, 'approve');
    expect((await read()).items[0].actions).toEqual(['publish']);
    expect((await read(otherOwner)).items[0].actions).toEqual([]);
    const third = await draft(maker, grant, first.offerRef, 2);
    const fourth = await draft(maker, paid, first.offerRef, 3);
    await decide(fourth, 'approve');
    await decide(fourth, 'publish');
    await db.query("UPDATE role_grants SET expires_at=$1 WHERE person_id=$2 AND role='ADM'", [opensAt, author]);
    clock.set(endsAt);
    expect((await read(otherOwner)).items).toStrictEqual([
      { ...fourth, stage: 'published', approvedBy: owner, actions: ['retire'] },
      { ...third, stage: 'draft', approvedBy: null, actions: [] },
      { ...second, stage: 'approved', approvedBy: owner, actions: [] }, rejected,
    ]);
    expect((await read(author)).items[0].actions).toEqual([]);
    await command({ ...maker, offerRef: first.offerRef, expectedVersion: 4, action: 'retire' }, otherOwner);
    expect((await read()).items[0]).toStrictEqual({ ...fourth, stage: 'retired', approvedBy: owner, actions: [] });
  });

  it('disables superseded versions, overlapping publications and expired effective windows', async () => {
    const early = '2027-01-10T05:00:00.000Z';
    const first = await draft(maker, { ...paid, qualifiesUntil: early });
    await decide(first, 'approve');
    await decide(first, 'publish');
    const second = await draft();
    await decide(second, 'approve');
    const third = await draft(maker, { ...paid, qualifiesFrom: early });
    await decide(third, 'approve');
    const fourth = await draft(maker, paid, third.offerRef, 1);
    const fifth = await draft(maker, { ...paid, qualifiesUntil: early }, third.offerRef, 2);
    const sixth = await draft(maker, { ...paid, qualifiesFrom: early });
    await decide(sixth, 'approve');
    const actions = async () => Object.fromEntries((await read()).items.map(i => [i.offerId, i.actions]));
    expect(await actions()).toEqual({
      [first.offerId]: ['retire'], [second.offerId]: [], [third.offerId]: [],
      [fourth.offerId]: [], [fifth.offerId]: ['approve', 'reject'], [sixth.offerId]: ['publish'],
    });
    await decide(first, 'retire');
    clock.set(early);
    expect(await actions()).toMatchObject({ [second.offerId]: ['publish'], [fifth.offerId]: [] });
    clock.set(endsAt);
    expect(await actions()).toMatchObject({ [second.offerId]: [], [sixth.offerId]: [] });
  });

  it('observes a rejection committed while waiting on the catalog and denies old transaction snapshots', async () => {
    const item = await draft();
    const lock = await db.connect();
    try {
      await lock.query('BEGIN');
      await subscriptionOfferCommand(lock, owner, clock, randomUUID(), { ...maker,
        action: 'reject', reason: 'Confidential', offerRef: item.offerRef, expectedVersion: 1 });
      const pending = read();
      await waitForReader(lock);
      await lock.query('COMMIT');
      expect((await pending).items).toStrictEqual([{ ...item, stage: 'rejected', approvedBy: null, actions: [] }]);
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
    await expect(withTx(db, async tx => {
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      return readSubscriptionOfferCatalog(tx, owner, clock, { ...maker, role: 'OWN' });
    })).rejects.toMatchObject({ httpStatus: 409 });
  });

  it('denies a reader whose requested authority is revoked during the catalog wait', async () => {
    await draft();
    const lock = await db.connect();
    try {
      await lock.query('BEGIN');
      await lock.query("SELECT pg_advisory_xact_lock(hashtextextended('subscription_offer_catalog', 0))");
      const pending = Promise.allSettled([read(author, { role: 'ADM', ...maker })]);
      await waitForReader(lock);
      await lock.query(`UPDATE role_grants SET revoked_at=$1, revoked_by=$2, revoke_reason='Scope ended'
        WHERE person_id=$3 AND role='ADM'`, [clock.now(), owner, author]);
      await lock.query('COMMIT');
      expect(await pending).toMatchObject([{ status: 'rejected', reason: { httpStatus: 403 } }]);
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
  });

  it('removes publication when the drafter loses authority during a grant wait', async () => {
    const item = await draft();
    await decide(item, 'approve');
    expect((await read()).items[0].actions).toEqual(['publish']);
    const lock = await db.connect();
    try {
      await lock.query('BEGIN');
      await lock.query(`UPDATE role_grants SET revoked_at=$1, revoked_by=$2, revoke_reason='Scope ended'
        WHERE person_id=$3 AND role='ADM'`, [clock.now(), owner, author]);
      const pending = read();
      await waitForReader(lock);
      await lock.query('COMMIT');
      expect((await pending).items).toStrictEqual([
        { ...item, stage: 'approved', approvedBy: owner, actions: [] },
      ]);
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
  });

  it.each([owner, author])('uses one final clock for both grants after waiting on the Owner (%s)', async expiring => {
    await draft();
    await db.query('UPDATE role_grants SET expires_at=$1 WHERE person_id=$2 AND role=$3',
      [opensAt, expiring, expiring === author ? 'ADM' : 'OWN']);
    const lock = await db.connect();
    try {
      await lock.query('BEGIN');
      await lock.query("SELECT FROM role_grants WHERE person_id=$1 AND role='OWN' FOR UPDATE", [owner]);
      const pending = Promise.allSettled([read()]);
      await waitForReader(lock);
      clock.set(opensAt);
      await lock.query('ROLLBACK');
      if (expiring === owner) {
        expect(await pending).toMatchObject([{ status: 'rejected', reason: { httpStatus: 403 } }]);
      } else {
        expect(await pending).toMatchObject([{ status: 'fulfilled', value: { asOf: opensAt, items: [{ actions: [] }] } }]);
      }
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
  });
});
