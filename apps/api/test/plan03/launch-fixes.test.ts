import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate';
import { createPool, withTx, type Pool } from '../../src/db/pool';
import { listOwnShares, SHARE_ACCESS_AFTER_END_MS } from '../../src/modules/catalog/allergy-sharing';
import { publishListing, reviseListing } from '../../src/modules/catalog/listings';
import { setListingOptions } from '../../src/modules/catalog/options';
import { FakeClock } from '../../src/platform/clock';
import { digest } from '../../src/platform/idempotency';
import { api, createSandbox, placeConfirmedOrder, setupPayment, type ApiResponse, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS, seedWorld } from '../../src/sandbox/seed';
import { createRunDatabase, dropRunDatabase } from '../helpers/run-db';
import { freshWorld } from '../helpers/sandbox';

// P03-FIX-1 · Points reviewers left open on P03-04, P03-05 and P03-15.

const P = SANDBOX_IDS.people;
const MARKET = SANDBOX_IDS.markets.pilot;
const DAY = 86_400_000;
type Row = Record<string, any>;

async function expectStatus(result: Promise<ApiResponse>, status: number): Promise<any> {
  const response = await result;
  expect(response.status, JSON.stringify(response.body)).toBe(status);
  return response.body;
}
async function refused(result: Promise<ApiResponse>, status: number, code: string) {
  const { error } = await expectStatus(result, status);
  expect(error.code, JSON.stringify(error)).toBe(code);
  return error;
}
const caller = (sb: () => Sandbox) => (who: string | null, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown, idempotencyKey?: string) =>
  api(sb(), who, method, `/v1${url}`, body, { idempotencyKey });

// ---------------------------------------------------------------- 1. old inquiry receipts

describe('inquiry receipts saved before P03-05', () => {
  const FILE = '035_inquiry_receipts.sql';
  const migrationsDir = fileURLToPath(new URL('../../src/db/migrations/', import.meta.url));
  const NOTE = 'zz-synthetic cashew note';
  const RETIRED = 'retired';

  /** The schema as it stood just before the clean-up, applied the way the runner applies it. */
  async function migrateBefore(pool: Pool) {
    await pool.query('CREATE TABLE schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    for (const file of (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql') && f < FILE).sort()) {
      const sql = await readFile(path.join(migrationsDir, file), 'utf8');
      await withTx(pool, async (tx) => {
        await tx.query(sql);
        await tx.query('INSERT INTO schema_migrations (id) VALUES ($1)', [file]);
      });
    }
  }
  async function withOwnedDatabase(run: (pool: Pool) => Promise<void>) {
    const database = await createRunDatabase();
    const pool = createPool(database.url, 10);
    try { await run(pool); } finally {
      await pool.end();
      await dropRunDatabase(database.dbName, database);
    }
  }
  const everyRow = async (pool: Pool) => {
    const { rows: tables } = await pool.query<{ t: string }>(
      `SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' AND tablename NOT IN ('schema_migrations', 'spatial_ref_sys', 'commands') ORDER BY 1`);
    const all: Record<string, string[]> = {};
    for (const { t } of tables) all[t] = (await pool.query<{ r: string }>(`SELECT to_jsonb(x)::text AS r FROM "${t}" x ORDER BY 1`)).rows.map(({ r }) => r);
    return all;
  };
  const receipts = async (pool: Pool) => new Map((await pool.query<Row>('SELECT * FROM commands')).rows.map((row) => [`${row.actor_id}:${row.verb}:${row.idempotency_key}`, row]));

  it('keep only the inquiry id and no usable digest after the upgrade, and nothing else changes', async () => {
    await withOwnedDatabase(async (pool) => {
      await migrateBefore(pool);
      await withTx(pool, seedWorld);
      const sb = await createSandbox({ pool, clock: new FakeClock('2027-01-04T15:00:00.000Z') });
      const call = caller(() => sb);
      try {
        const create = (key: string, body: Row, who: string = P.buyer1) => call(who, 'POST', '/inquiries', body, key);
        /** Rewrites a receipt as the code before P03-05 wrote it: the whole view, and a digest with no key. */
        const makeOld = async (key: string, view: Row, body: Row) => pool.query(
          `UPDATE commands SET response = $2, body_digest = $3 WHERE verb = 'inquiry.create' AND idempotency_key = $1`, [key, JSON.stringify(view), digest({ params: {}, body })]);
        const base = { makerId: C.makers.a, portions: 6, notes: 'Two layers' };
        const [noted, plain, current] = [`old-noted-${randomUUID()}`, `old-plain-${randomUUID()}`, `new-${randomUUID()}`];
        const notedBody = { ...base, allergyNotes: NOTE };
        const notedView = await expectStatus(create(noted, notedBody), 201);
        await makeOld(noted, notedView, notedBody);
        const plainView = await expectStatus(create(plain, base), 201);
        await makeOld(plain, plainView, base);
        const currentView = await expectStatus(create(current, notedBody), 201);
        // Commands of other kinds, one of them shaped like an old receipt, and a damaged receipt that has no id.
        await expectStatus(call(P.buyer1, 'POST', `/inquiries/${notedView.id}/messages`, { clientMessageId: randomUUID(), text: 'Synthetic message' }), 201);
        const put = (verb: string, key: string, response: unknown) => pool.query(
          `INSERT INTO commands (actor_id, verb, idempotency_key, body_digest, status_code, response, created_at) VALUES ($1, $2, $3, $4, 201, $5, $6)`,
          [P.buyer2, verb, key, digest(key), JSON.stringify(response), sb.clock.now()]);
        await put('order.cancel', 'unrelated-1', { id: randomUUID(), notes: 'kept' });
        await put('inquiry.message', 'unrelated-2', { id: randomUUID(), allergyNotes: null });
        await put('inquiry.create', 'damaged-1', { allergyNotes: NOTE });
        const damagedKey = `${P.buyer2}:inquiry.create:damaged-1`;
        // An odd receipt that names its inquiry and also has another id: the inquiry it names is the one to keep.
        const namedInquiry = randomUUID();
        await put('inquiry.create', 'odd-1', { id: randomUUID(), inquiryId: namedInquiry, allergyNotes: NOTE });
        const oddKey = `${P.buyer2}:inquiry.create:odd-1`;

        const before = await receipts(pool);
        const elsewhere = await everyRow(pool);
        // Migrations 039 and 041 add only these empty tables to the row snapshot.
        const expectedNewTables = {
          subscription_offers: [],
          subscription_publications: [],
          subscription_agreements: [],
          subscription_invoices: [],
          subscription_consents: [],
          subscription_attempts: [],
          subscription_results: [],
          subscription_allocations: [],
          subscription_periods: [],
          subscription_closures: [],
          subscription_events: [],
          subscription_exceptions: [],
          payout_subscription_checks: [],
        };
        for (const table of Object.keys(expectedNewTables)) expect(elsewhere).not.toHaveProperty(table);
        const oldDigests = [noted, plain].map((key) => before.get(`${P.buyer1}:inquiry.create:${key}`)!.body_digest as string);
        const applied = await migrate(pool);
        expect(applied).toContain(FILE);
        expect(applied).toContain('039_subscription_records.sql');
        expect(applied).toContain('041_subscription_payouts.sql');
        const after = await receipts(pool);

        const expected = new Map(before);
        for (const [key, view] of [[noted, notedView], [plain, plainView]] as const) {
          const name = `${P.buyer1}:inquiry.create:${key}`;
          expected.set(name, { ...before.get(name), response: { inquiryId: view.id }, body_digest: RETIRED });
        }
        expected.set(damagedKey, { ...before.get(damagedKey), response: { inquiryId: null }, body_digest: RETIRED });
        expected.set(oddKey, { ...before.get(oddKey), response: { inquiryId: namedInquiry }, body_digest: RETIRED });
        expect(after).toEqual(expected);
        expect(await everyRow(pool)).toStrictEqual({ ...elsewhere, ...expectedNewTables });
        const text = JSON.stringify([...after.values()]);
        expect(text).not.toContain(NOTE);
        for (const old of oldDigests) expect(text).not.toContain(old);

        // A retry of an old request is refused: no second inquiry, nothing of the first. So is any other body under its key.
        const inquiries = async () => (await pool.query('SELECT count(*)::int AS n FROM inquiries')).rows[0].n;
        const held = await inquiries();
        for (const [key, body] of [[noted, notedBody], [noted, base], [noted, { ...notedBody, allergyNotes: 'another' }], [plain, base], [plain, notedBody]] as const) {
          const error = await refused(create(key, body), 409, 'idempotency_key_reused');
          expect(JSON.stringify(error)).not.toMatch(/zz-synthetic|Two layers/);
        }
        await refused(create('damaged-1', notedBody, P.buyer2), 409, 'idempotency_key_reused');
        expect(await inquiries()).toBe(held);
        // A receipt in today's form still answers, and the inquiries themselves are still there to read.
        expect(await expectStatus(create(current, notedBody), 201)).toEqual(currentView);
        await refused(create(current, { ...notedBody, allergyNotes: 'another' }), 409, 'idempotency_key_reused');
        expect(await expectStatus(call(P.buyer1, 'GET', `/inquiries/${notedView.id}`), 200)).toEqual(notedView);
        expect(await inquiries()).toBe(held);
        // Another person's key of the same name is their own.
        expect((await expectStatus(create(noted, notedBody, P.buyer2), 201)).id).not.toBe(notedView.id);

        // Running the statement again changes nothing.
        const settled = await receipts(pool);
        await pool.query(await readFile(path.join(migrationsDir, FILE), 'utf8'));
        expect(await receipts(pool)).toEqual(settled);
      } finally { await sb.app.close(); }
    });
  }, 180_000);

  it('are cleaned without a trigger in the way: none protects commands, and none is turned off', async () => {
    await withOwnedDatabase(async (pool) => {
      await migrateBefore(pool);
      const triggers = async () => (await pool.query(`SELECT tgrelid::regclass::text AS t, tgname, tgenabled FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1, 2`)).rows;
      const before = await triggers();
      expect(before.filter((row) => row.t === 'commands')).toEqual([]);
      await pool.query(await readFile(path.join(migrationsDir, FILE), 'utf8')); // 035 alone, on an empty database: later files may add triggers
      expect(await triggers()).toEqual(before);
    });
  }, 120_000);
});

// ---------------------------------------------------------------- 2 and 3. allergy shares

describe('allergy shares', () => {
  let sb: Sandbox;
  let db: Pool;
  const call = caller(() => sb);
  const ALLERGEN = 'zz-lupin-marker';
  const PREFERENCES = { allergens: [ALLERGEN], note: 'zz-note-marker' };
  const rows = async (sql: string, ...values: unknown[]) => (await db.query<Row>(sql, values)).rows;
  const ago = (days: number) => new Date(+sb.clock.now() - days * DAY);

  const savePreferences = (who: string, allergens = PREFERENCES) =>
    expectStatus(call(who, 'PUT', '/allergy-preferences', { marketId: MARKET, expectedVersion: 0, consent: true, preferences: allergens }), 200);
  const inquiry = async (customer: string, at: Date, makerId: string = C.makers.a): Promise<string> => (await rows(
    `INSERT INTO inquiries (maker_id, market_id, customer_id, occasion, reply_due_at, actor_id, created_at)
     VALUES ($1, $2, $3, 'birthday', $4, $3, $5) RETURNING id`, makerId, MARKET, customer, new Date(+at + 3_600_000), at))[0].id;
  const share = async (customer: string, target: { inquiry?: string; order?: string }, at: Date, revokedAt: Date | null = null, makerId: string = C.makers.a): Promise<string> => (await rows(
    `INSERT INTO allergy_shares (customer_id, maker_id, market_id, inquiry_id, seller_order_id, preference_version, consented_at, revoked_at, actor_id, created_at)
     VALUES ($1, $2, $3, $4, $5, 1, $6, $7, $1, $6) RETURNING id`, customer, makerId, MARKET, target.inquiry ?? null, target.order ?? null, at, revokedAt))[0].id;
  const thread = async (customer: string, inquiryId: string, at: Date): Promise<string> => (await rows(
    `INSERT INTO order_threads (maker_id, market_id, customer_id, inquiry_id, actor_id, created_at) VALUES ($1, $2, $3, $4, $3, $5) RETURNING id`,
    C.makers.a, MARKET, customer, inquiryId, at))[0].id;
  const list = async (who: string): Promise<Row[]> => (await expectStatus(call(who, 'GET', '/allergy-shares'), 200)).shares;

  beforeAll(async () => {
    ({ sb } = await freshWorld({ clockIso: '2027-01-04T15:00:00.000Z' }));
    db = sb.deps.pool;
  }, 240_000);
  afterAll(async () => { await sb?.app.close(); });

  describe('read by a maker', () => {
    const log = () => rows(`SELECT actor_id, actor_kind, action, subject_type, subject_id, market_id, before, after, reason, at FROM audit_events WHERE action = 'allergy_share.read' ORDER BY at, id`);

    it('are logged each time with who, which share, which version and when, and never with the content', async () => {
      await savePreferences(P.buyer1);
      await setupPayment(sb, P.buyer1);
      const orderId = await placeConfirmedOrder(sb, P.buyer1, { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 });
      const target = await inquiry(P.buyer1, sb.clock.now());
      const onInquiry = (await expectStatus(call(P.buyer1, 'POST', '/allergy-shares', { inquiryId: target, makerId: C.makers.a, preferenceVersion: 1 }), 201)).shareId;
      const onOrder = (await expectStatus(call(P.buyer1, 'POST', '/allergy-shares', { orderId, makerId: C.makers.a, preferenceVersion: 1 }), 201)).shareId;
      expect(await log()).toEqual([]);

      const byInquiry = `/maker/inquiries/${target}/allergy-share`;
      const entry = (shareId: string) => ({ actor_id: P.makerA, actor_kind: 'person', action: 'allergy_share.read', subject_type: 'allergy_share', subject_id: shareId,
        market_id: MARKET, before: null, after: { preferenceVersion: 1 }, reason: null, at: sb.clock.now() });
      const expected: Row[] = [];
      for (const [url, shareId] of [[byInquiry, onInquiry], [`/maker/orders/${orderId}/allergy-share`, onOrder], [byInquiry, onInquiry]] as const) {
        sb.clock.advance(1000);
        const read = await expectStatus(call(P.makerA, 'GET', url), 200);
        expect(read).toEqual({ shareId, preferenceVersion: 1, preferences: PREFERENCES, consentedAt: expect.any(String) });
        expected.push(entry(shareId));
      }
      expect(await log()).toEqual(expected);

      // Whoever is refused read nothing, and a customer looking at their own is not a maker's read.
      sb.clock.advance(1000);
      for (const who of [P.makerB, P.buyer1, P.buyer2, P.support, P.founderA]) await refused(call(who, 'GET', byInquiry), 404, 'allergy_share_not_found');
      await expectStatus(call(null, 'GET', byInquiry), 401);
      await list(P.buyer1);
      await expectStatus(call(P.buyer1, 'GET', '/allergy-preferences'), 200);
      await expectStatus(call(P.buyer1, 'POST', `/allergy-shares/${onInquiry}/revoke`, {}), 200);
      await refused(call(P.makerA, 'GET', byInquiry), 404, 'allergy_share_not_found');
      expect(await log()).toEqual(expected);
      expect(JSON.stringify(await rows('SELECT * FROM audit_events'))).not.toMatch(/zz-lupin|zz-note/);
    });

    it('are refused when the log cannot be written', async () => {
      const target = await inquiry(P.buyer1, sb.clock.now());
      await expectStatus(call(P.buyer1, 'POST', '/allergy-shares', { inquiryId: target, makerId: C.makers.a, preferenceVersion: 1 }), 201);
      const url = `/maker/inquiries/${target}/allergy-share`;
      const logged = (await log()).length;
      await db.query(`CREATE FUNCTION test_log_down() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'log is down'; END $$`);
      await db.query(`CREATE TRIGGER test_log_down BEFORE INSERT ON audit_events FOR EACH ROW WHEN (NEW.action = 'allergy_share.read') EXECUTE FUNCTION test_log_down()`);
      try {
        const response = await call(P.makerA, 'GET', url);
        expect(response.status).toBe(500);
        expect(JSON.stringify(response.body)).not.toMatch(/zz-lupin|zz-note/);
      } finally {
        await db.query('DROP TRIGGER test_log_down ON audit_events');
        await db.query('DROP FUNCTION test_log_down()');
      }
      expect(await log()).toHaveLength(logged);
      await expectStatus(call(P.makerA, 'GET', url), 200);
      expect(await log()).toHaveLength(logged + 1);
    });
  });

  describe('listed for the customer', () => {
    /** The list as P03-05 shipped it: each share reads the whole conversation again. Kept here to compare answers and time. */
    const SHIPPED = `SELECT s.id AS "shareId", s.maker_id AS "makerId", s.inquiry_id AS "inquiryId", s.seller_order_id AS "orderId",
         s.preference_version AS "preferenceVersion", s.consented_at AS "consentedAt", s.revoked_at AS "revokedAt",
         LEAST(s.revoked_at, CASE WHEN alone.ends_at <= COALESCE(agreed.confirmed_at, agreed.created_at) OR agreed.id IS NULL
           THEN alone.ends_at ELSE agreed.terminal_at + $1::bigint * interval '1 millisecond' END) AS "accessEndsAt"
       FROM allergy_shares s LEFT JOIN seller_orders shared ON shared.id = s.seller_order_id
         LEFT JOIN inquiries i ON i.id = COALESCE(s.inquiry_id, (SELECT linked.id FROM inquiries linked WHERE linked.seller_order_id = shared.id),
           (shared.terms->'quote'->>'inquiryId')::uuid)
         LEFT JOIN seller_orders agreed ON agreed.id = i.seller_order_id
         CROSS JOIN LATERAL (SELECT CASE WHEN s.seller_order_id IS NOT NULL THEN shared.terminal_at + $1::bigint * interval '1 millisecond' ELSE (
           SELECT min(a.at) + $1::bigint * interval '1 millisecond' FROM (
             SELECT x.at, lead(x.at) OVER (ORDER BY x.at) AS next FROM (
               SELECT i.created_at AS at WHERE i.id IS NOT NULL
               UNION ALL SELECT tm.created_at FROM order_threads t JOIN thread_messages tm ON tm.thread_id = t.id
                 WHERE t.inquiry_id = i.id AND tm.sender_id = i.customer_id) x) a
           WHERE a.at + $1::bigint * interval '1 millisecond' > s.consented_at
             AND (a.next IS NULL OR a.next >= a.at + $1::bigint * interval '1 millisecond')) END AS ends_at) alone
       WHERE s.customer_id = $2 ORDER BY s.consented_at DESC, s.id`;
    const shipped = async (who: string) => (await db.query<Row>(SHIPPED, [SHARE_ACCESS_AFTER_END_MS, who])).rows;
    const listed = (who: string) => withTx(db, (tx) => listOwnShares(tx, { personId: who, grants: [] }, sb.clock.now()));
    const isLive = (row: Row) => row.accessEndsAt === null || +row.accessEndsAt > +sb.clock.now();

    it('give every share the same end as before, whatever its conversation and order did, with live ones first', async () => {
      const who = P.buyer2;
      await savePreferences(who);
      await setupPayment(sb, who);
      const place = (listingVersionId: string, expectedTotalMinor: number) =>
        placeConfirmedOrder(sb, who, { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId, expectedTotalMinor });
      const [open, closed] = [await place(C.versions.maamoul, 1908), await place(C.versions.brownies, 2120)];
      sb.clock.advance(3 * DAY);
      await db.query(`UPDATE seller_orders SET status = 'completed', completed_at = $2, terminal_at = $2 WHERE id = $1`, [closed, ago(1)]);

      // Conversations with silences of just under, exactly and just over 30 days, and a share before, inside and after each.
      const spells = [[], [10], [30], [31], [29, 30, 5], [31, 40, 2], [5, 30.000001, 29.999999, 60], [1, 1, 1, 45, 1]];
      for (const [index, spell] of spells.entries()) {
        const start = ago(200 - index);
        const target = await inquiry(who, start);
        const threadId = await thread(who, target, start);
        let at = +start;
        const times = [at];
        for (const days of spell) { at += Math.round(days * DAY); times.push(at); }
        for (const [n, time] of times.slice(1).entries()) {
          for (const [sender, offset] of [[who, 0], [P.makerA, 12 * 3_600_000]] as const) {
            await db.query(`INSERT INTO thread_messages (thread_id, market_id, sender_id, client_message_id, body, created_at) VALUES ($1, $2, $3, $4, $5, $6)`,
              [threadId, MARKET, sender, randomUUID(), `Synthetic ${n}`, new Date(time + offset)]);
          }
        }
        for (const [n, time] of times.entries()) {
          const consented = new Date(time + (n % 2 ? 0 : 3 * DAY));
          await share(who, { inquiry: target }, consented, n === times.length - 1 ? null : new Date(Math.min(+consented + [90, 0, 20][n % 3] * DAY, +sb.clock.now())));
        }
        if (index === 1) await db.query('UPDATE inquiries SET seller_order_id = $2 WHERE id = $1', [target, open]);
        if (index === 4) await db.query('UPDATE inquiries SET seller_order_id = $2 WHERE id = $1', [target, closed]);
      }
      await share(who, { inquiry: await inquiry(who, ago(2)) }, ago(1));
      await share(who, { order: open }, ago(2));
      await share(who, { order: closed }, ago(0.5), ago(0.4)); // the newest share, and it has ended

      const before = await shipped(who);
      const now = await listed(who);
      expect(before.length).toBeLessThanOrEqual(100);
      const [live, over] = [before.filter(isLive), before.filter((row) => !isLive(row))];
      expect([live.length > 1, over.length > 10]).toEqual([true, true]);
      expect(now).toEqual([...live, ...over]);
      expect(await list(who)).toEqual(JSON.parse(JSON.stringify(now)));
      expect(await list(P.makerB)).toEqual([]);
      await expectStatus(call(null, 'GET', '/allergy-shares'), 401);
    }, 120_000);

    it('never leave out one a maker can still read, however many have ended or are live', async () => {
      const who = P.support;
      await savePreferences(who);
      // The oldest share: its customer wrote again today, so it is still open. 104 newer ones were never revoked and have run out.
      const kept = await inquiry(who, ago(90));
      const oldest = await share(who, { inquiry: kept }, ago(90));
      const threadId = await thread(who, kept, ago(90));
      for (const days of [70, 50, 25, 0]) {
        await db.query(`INSERT INTO thread_messages (thread_id, market_id, sender_id, client_message_id, body, created_at) VALUES ($1, $2, $3, $4, 'Synthetic', $5)`,
          [threadId, MARKET, who, randomUUID(), ago(days)]);
      }
      for (let n = 0; n < 104; n += 1) await share(who, { inquiry: await inquiry(who, ago(60)) }, ago(60 - n / 10));
      const many = await list(who);
      expect(many).toHaveLength(100);
      expect(many[0].shareId).toBe(oldest);
      expect(many.slice(1).map((row) => row.consentedAt)).toEqual(many.slice(1).map((row) => row.consentedAt).sort().reverse()); // newest first, as before

      const live = [oldest];
      for (let n = 0; n < 104; n += 1) live.push(await share(who, { inquiry: await inquiry(who, ago(1)) }, ago(1 - n / 1000)));
      const all = await list(who);
      expect(all.map((row) => row.shareId).sort()).toEqual([...live].sort());
    }, 120_000);

    it('count one that ends at this very instant as ended, like the maker\'s read does', async () => {
      const who = P.founderA;
      await savePreferences(who);
      const on = async (opened: Date, consented: Date) => {
        const target = await inquiry(who, opened);
        return { target, id: await share(who, { inquiry: target }, consented) };
      };
      const ended = await on(ago(30), ago(1)); // the customer has been silent for exactly 30 days
      const lastMoment = await on(new Date(+ago(30) + 1), ago(2));
      const open = await on(ago(3), ago(3));
      const all = await list(who);
      expect(all.map((row) => row.shareId)).toEqual([lastMoment.id, open.id, ended.id]);
      expect(all[2].accessEndsAt).toBe(sb.clock.now().toISOString());
      await refused(call(P.makerA, 'GET', `/maker/inquiries/${ended.target}/allergy-share`), 404, 'allergy_share_not_found');
      await expectStatus(call(P.makerA, 'GET', `/maker/inquiries/${lastMoment.target}/allergy-share`), 200);
      // A full list has no room for it either.
      for (let n = 0; n < 100; n += 1) await on(ago(3), new Date(+ago(0.5) + n));
      const full = await list(who);
      expect(full).toHaveLength(102);
      expect(full.map((row) => row.shareId)).not.toContain(ended.id);
    }, 60_000);

    const timed = async <T>(run: () => Promise<T>) => { const from = performance.now(); const result = await run(); return { result, ms: Math.round(performance.now() - from) }; };

    it('take time in step with the number of conversations, one share on each', async () => {
      const who = P.makerB;
      await savePreferences(who);
      const start = ago(20);
      const measure = async (total: number, from: number) => {
        await db.query(
          `WITH opened AS (
             INSERT INTO inquiries (maker_id, market_id, customer_id, occasion, reply_due_at, actor_id, created_at)
             SELECT $1, $2, $3, 'birthday', $4::timestamptz + interval '1 hour', $3, $4::timestamptz + n * interval '1 second' FROM generate_series($5::int, $6::int) n
             RETURNING id, created_at
           ) INSERT INTO allergy_shares (customer_id, maker_id, market_id, inquiry_id, preference_version, consented_at, actor_id, created_at)
             SELECT $3, $1, $2, id, 1, created_at, $3, created_at FROM opened`, [C.makers.a, MARKET, who, start, from, total]);
        const best = { before: Infinity, after: Infinity };
        for (let run = 0; run < 3; run += 1) {
          const [before, after] = [await timed(() => shipped(who)), await timed(() => listed(who))];
          expect(after.result).toHaveLength(total);
          expect(after.result).toEqual(before.result); // all live, so the order is the same too
          best.before = Math.min(best.before, before.ms);
          best.after = Math.min(best.after, after.ms);
        }
        console.log(`${total} conversations, one share each: before (without its limit) ${best.before} ms, after ${best.after} ms`);
        return best;
      };
      await measure(300, 1); // with whatever the planner believes about the tables
      const guessed = await measure(3000, 301);
      await db.query('ANALYZE allergy_shares; ANALYZE inquiries');
      const known = await measure(3001, 3001);
      // Reading every conversation again for every share took seconds here.
      for (const { before, after } of [guessed, known]) expect(after).toBeLessThan(before * 4 + 100);
    }, 180_000);

    it('read a long conversation once, not once per share', async () => {
      const who = P.founderB;
      await savePreferences(who);
      const start = ago(200);
      const target = await inquiry(who, start);
      const threadId = await thread(who, target, start);
      await db.query(
        `INSERT INTO thread_messages (thread_id, market_id, sender_id, client_message_id, body, created_at)
         SELECT $1, $2, CASE WHEN n % 2 = 0 THEN $3::uuid ELSE $4::uuid END, gen_random_uuid(), 'Synthetic', $5::timestamptz + n * interval '14 minutes'
         FROM generate_series(1, 20000) n`, [threadId, MARKET, who, P.makerA, start]);
      for (let n = 0; n < 26; n += 1) await share(who, { inquiry: target }, ago(199 - n), n === 25 ? null : ago(198.5 - n));
      await db.query('ANALYZE thread_messages; ANALYZE allergy_shares; ANALYZE inquiries; ANALYZE order_threads');
      const before = await timed(() => shipped(who));
      const after = await timed(() => listed(who));
      console.log(`26 shares, 20,000 messages: before ${before.ms} ms, after ${after.ms} ms`);
      expect(after.result).toHaveLength(26);
      expect(after.result).toEqual([...before.result.filter(isLive), ...before.result.filter((row) => !isLive(row))]);
      expect(after.ms).toBeLessThan(before.ms / 4); // once instead of 26 times
    }, 180_000);
  });
});

// ---------------------------------------------------------------- 4 and 5. quotes and names

describe('quotes and allergen names', () => {
  let sb: Sandbox;
  let db: Pool;
  let slotId: string;
  const call = caller(() => sb);
  const rows = async (sql: string, ...values: unknown[]) => (await db.query<Row>(sql, values)).rows;
  const listingBody = (over: Row = {}) => ({
    title: 'Synthetic cake', description: 'Synthetic description', priceMinor: 2000, portion: '1 cake', ingredients: ['flour'], allergensDeclared: ['wheat'], crossContact: [],
    allergenInfoComplete: true, storage: 'Keep cool', ...over,
  });
  const variant = (over: Row = {}) => ({
    optionKey: 'cake', label: 'Cake (synthetic)', priceMinor: 2000, ingredients: ['flour'], allergensDeclared: ['egg'], crossContact: ['sesame'],
    allergenInfoComplete: true, enabled: true, methods: ['pickup'], orderTypes: ['preorder', 'custom'], workUnits: 1, ...over,
  });
  /** A published dated listing of maker A: its id and the version a quote names. */
  async function publishCake(fields: Row = {}, option: Row = {}) {
    const { listingId } = await expectStatus(call(P.makerA, 'POST', '/listings', listingBody(fields)), 201);
    await expectStatus(call(P.makerA, 'PUT', `/listings/${listingId}/options`, { expectedVersion: 1, options: [variant(option)] }), 200);
    await expectStatus(call(P.makerA, 'POST', `/listings/${listingId}/publish`, {}), 200);
    return { listingId: listingId as string, versionId: (await rows('SELECT id FROM listing_versions WHERE listing_id = $1 AND version = 1', listingId))[0].id as string };
  }
  const newInquiry = async (over: Row = {}) => (await expectStatus(call(P.buyer1, 'POST', '/inquiries', { makerId: C.makers.a, portions: 12, ...over }), 201)).id as string;
  const quoteBody = (expectedVersion: number, versions: string[], over: Row = {}) => ({
    expectedVersion, slotId, handoff: 'pickup', priceMinor: 100 * versions.length, description: 'Synthetic cake',
    lines: versions.map((listingVersionId) => ({ listingVersionId, optionKey: 'cake', quantity: 1, unitPriceMinor: 100 })), ...over,
  });
  const publish = (inquiryId: string, body: Row) => call(P.makerA, 'POST', `/inquiries/${inquiryId}/quotes`, body);
  const list = (inquiryId: string, who: string | null = P.buyer1) => call(who, 'GET', `/inquiries/${inquiryId}/quotes`);
  const one = (inquiryId: string, quoteId: string, who: string | null = P.buyer1) => call(who, 'GET', `/inquiries/${inquiryId}/quotes/${quoteId}`);

  beforeAll(async () => {
    ({ sb } = await freshWorld({ clockIso: '2027-01-04T15:00:00.000Z' }));
    db = sb.deps.pool;
    const day = [{ start: '09:00', end: '18:00', limitUnits: 100 }];
    await expectStatus(call(P.makerA, 'PUT', '/maker/calendar', { zone: 'America/New_York', expectedVersion: 0, leadMinutes: 120, cutoffRule: {},
      weeklyHours: Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri'].map((name) => [name, day])) }), 200);
    await db.query(
      `INSERT INTO preorder_policies (market_id, version, effective_at, manual_response_minutes, reply_close_margin_minutes, payment_cutoff,
         max_unpaid_total, max_unpaid_per_maker, author_id, reason, created_at)
       VALUES ($1, 1, $2, 120, 10, 'latest_preparation_start', 3, 1, $3, 'SANDBOX FIXTURE', $2)`, [MARKET, sb.clock.now(), P.founderA]);
    const { listingId } = await publishCake();
    slotId = (await expectStatus(call(P.buyer1, 'GET', `/listings/${listingId}/slots?date=2027-01-20`), 200)).slots[0].id;
  }, 240_000);
  afterAll(async () => { await sb?.app.close(); });

  describe('the quote list', () => {
    it('has the lines of the current version only, and each older version in full at its own address', async () => {
      const [a, b] = [await publishCake(), await publishCake({ title: 'Second synthetic cake' })];
      const inquiryId = await newInquiry({ allergyNotes: 'zz-synthetic note' });
      const seen: Record<string, Row[]> = { [P.buyer1]: [], [P.makerA]: [] };
      const sent: Row[] = [];
      for (const [index, body] of [quoteBody(0, [a.versionId]), quoteBody(1, [b.versionId]), quoteBody(2, [b.versionId], { description: 'Other words' })].entries()) {
        sent.push(await expectStatus(publish(inquiryId, body), 201));
        for (const who of [P.buyer1, P.makerA]) {
          const { quotes, currentVersion } = await expectStatus(list(inquiryId, who), 200);
          expect([currentVersion, quotes.length]).toEqual([index + 1, index + 1]);
          expect(quotes[0].lines).toHaveLength(1);
          seen[who].push(quotes[0]);
        }
      }
      for (const who of [P.buyer1, P.makerA]) {
        const { quotes } = await expectStatus(list(inquiryId, who), 200);
        const [first, second, third] = seen[who];
        // Everything but the lines is as it was. Null, not an empty list, so nobody reads it as "no allergens".
        expect(quotes).toEqual([third, { ...second, state: 'replaced', lines: null }, { ...first, state: 'replaced', lines: null }]);
        // A line that moved is still named as a change, although only the newer lines are in the list.
        expect(quotes.map((quote: Row) => quote.changes)).toEqual([['description'], ['lines'], []]);
        for (const [index, full] of [first, second, third].entries()) {
          const got = await one(inquiryId, sent[index].quoteId, who);
          expect(got.status, JSON.stringify(got.body)).toBe(200);
          expect(got.headers['cache-control']).toBe('no-store');
          expect(got.body).toEqual({ currentVersion: 3, quote: { ...full, state: index === 2 ? 'current' : 'replaced' }, serverNow: sb.clock.now().toISOString() });
        }
      }

      for (const who of [P.buyer2, P.makerB, P.support]) await refused(one(inquiryId, sent[0].quoteId, who), 404, 'inquiry_not_found');
      await refused(one(inquiryId, sent[0].quoteId, null), 401, 'unauthenticated');
      await refused(one(inquiryId, randomUUID()), 404, 'quote_not_found');
      await refused(one(await newInquiry(), sent[0].quoteId), 404, 'quote_not_found'); // another inquiry of the same two people
      await refused(one(randomUUID(), sent[0].quoteId), 404, 'inquiry_not_found');
      await expectStatus(one(inquiryId, 'not-an-id'), 422);

      sb.clock.advance(25 * 3_600_000); // the current version has expired and is still the current one
      const { quotes: [expired] } = await expectStatus(list(inquiryId), 200);
      expect(expired).toMatchObject({ version: 3, state: 'expired', lines: seen[P.buyer1][2].lines });
    });

    it('stays small at its largest: 20 versions of 20 lines', async () => {
      const names = (prefix: string, count: number, length: number) => Array.from({ length: count }, (_, n) => `${prefix}${n}`.padEnd(length, 'x'));
      const versions: string[] = [];
      for (let n = 0; n < 20; n += 1) {
        versions.push((await publishCake({ allergensDeclared: names('la', 20, 40), crossContact: names('lc', 20, 40) },
          { ingredients: names('oi', 60, 80), allergensDeclared: names('oa', 20, 40), crossContact: names('oc', 20, 40) })).versionId);
      }
      const inquiryId = await newInquiry();
      const added = { addedAllergens: names('aa', 40, 80), addedCrossContact: names('ac', 40, 80) };
      const largest = (version: number) => {
        const body = quoteBody(version, versions, { description: 'd'.repeat(2000) });
        return { ...body, lines: body.lines.map((line) => ({ ...line, ...added })) };
      };
      for (let version = 0; version < 20; version += 1) await expectStatus(publish(inquiryId, largest(version)), 201);
      const from = performance.now();
      const answer = await expectStatus(list(inquiryId), 200);
      const ms = Math.round(performance.now() - from);
      const size = JSON.stringify(answer).length;
      const lines = JSON.stringify(answer.quotes[0].lines).length;
      const whole = size + 19 * (lines - 'null'.length); // what the list was when every version had its lines
      console.log(`20 versions of 20 lines: before ${whole} bytes, after ${size} bytes, answered in ${ms} ms`);
      expect(answer.quotes.map((quote: Row) => quote.lines?.length ?? null)).toEqual([20, ...Array(19).fill(null)]);
      expect(whole).toBeGreaterThan(5_000_000);
      expect(size).toBeLessThan(lines + 19 * 4_000);
      const oldest = await expectStatus(one(inquiryId, answer.quotes[19].quoteId), 200);
      expect(oldest.quote.lines).toEqual(answer.quotes[0].lines);
    }, 240_000);
  });

  describe('allergen names', () => {
    // One name in several spellings, each pair looking the same on a screen.
    const LOOKALIKES = ['pine nut', 'pine\u00a0nut', 'Pine\u2003\u202fnut', 'pine  nut', 'caf\u00e9', 'cafe\u0301', 'CAFE\u0301'];
    const INVISIBLE = ['\u200d', '\u200b\u2060', '\u3164', '\u2800', '\u034f\ufe0f', '\u200f \u200c'];
    const disclosure = async (listingId: string) => (await expectStatus(call(null, 'GET', `/listings/${listingId}/disclosure?option=cake`), 200)).disclosure;

    it('merge in a disclosure when they look the same, also when they were stored before this rule', async () => {
      const { listingId } = await publishCake();
      // Straight through the service, as they would have been stored: the route now cleans them.
      await withTx(db, async (tx) => {
        const actor = { personId: P.makerA, grants: [] };
        const now = sb.clock.now();
        const lists = { allergensDeclared: LOOKALIKES, crossContact: ['pine\u00a0nut', 'walnut'] };
        const { version } = await reviseListing(tx, actor, listingId, lists, now);
        await setListingOptions(tx, actor, listingId, version, [variant({
          allergensDeclared: ['cafe\u0301', 'PINE\u2009NUT', 'فول\u00a0سوداني', 'kiwi'], crossContact: ['pine nut', 'Walnut'],
        }) as Parameters<typeof setListingOptions>[4][number]], now);
        await publishListing(tx, actor, listingId, now);
      });
      const { contains, crossContact } = await disclosure(listingId);
      expect(contains).toMatchObject({ state: 'declared', allergens: ['caf\u00e9', 'kiwi', 'pine nut', 'فول سوداني'] });
      expect(crossContact).toMatchObject({ state: 'declared', allergens: ['pine nut', 'walnut'] });

      // The quote merges the stored names the same way, whatever the maker adds.
      const [{ id }] = await rows('SELECT v.id FROM listing_versions v JOIN listings l ON l.id = v.listing_id AND l.published_version = v.version WHERE l.id = $1', listingId);
      const inquiryId = await newInquiry();
      const body = quoteBody(0, [id]);
      await expectStatus(publish(inquiryId, { ...body, lines: [{ ...body.lines[0], addedAllergens: ['Kiwi', 'pine\u2003nut', 'lupin'] }] }), 201);
      const { quotes: [{ lines: [line] }] } = await expectStatus(list(inquiryId), 200);
      expect(line.allergensDeclared).toEqual(['caf\u00e9', 'kiwi', 'lupin', 'pine nut', 'فول سوداني']);
      expect(line.crossContact).toEqual(['pine nut', 'walnut']);
    });

    it('are stored in one spelling, and none is dropped or shortened', async () => {
      const long = `${'e\u0301'.repeat(20)}`;
      const names = ['pine\u00a0nut', 'cafe\u0301', long, 'Milk', 'فول سوداني'];
      const stored = ['pine nut', 'caf\u00e9', '\u00e9'.repeat(20), 'Milk', 'فول سوداني'];
      const { listingId, versionId } = await publishCake({ allergensDeclared: names, crossContact: names }, { allergensDeclared: names, crossContact: names });
      for (const table of ['listing_versions WHERE id', 'listing_options WHERE listing_version_id']) {
        expect(await rows(`SELECT allergens_declared AS a, cross_contact AS c FROM ${table} = $1`, versionId)).toEqual([{ a: stored, c: stored }]);
      }
      expect((await disclosure(listingId)).contains.allergens).toEqual([...stored].sort());
      await expectStatus(call(P.buyer1, 'PUT', '/allergy-preferences', { marketId: MARKET, expectedVersion: 0, consent: true,
        preferences: { allergens: [...names, 'pine nut', 'caf\u00e9'] } }), 200);
      expect((await expectStatus(call(P.buyer1, 'GET', '/allergy-preferences'), 200)).preferences.allergens).toEqual(stored);
    });

    it('are measured in the spelling that is stored, so what was stored can always be sent back', async () => {
      const [grows, shrinks] = ['\ufb2c', 'e\u0301']; // one letter that is stored as three, and one typed as two and stored as one
      const kept = [grows.repeat(13), shrinks.repeat(40), `a${' '.repeat(60)}b`];
      const stored = [grows.normalize('NFC').repeat(13), '\u00e9'.repeat(40), 'a b'];
      expect(stored.map((name) => name.length)).toEqual([39, 40, 3]);
      const who = P.founderA;
      const save = (expectedVersion: number, allergens: string[]) =>
        call(who, 'PUT', '/allergy-preferences', { marketId: MARKET, expectedVersion, consent: true, preferences: { allergens } });
      await expectStatus(save(0, kept), 200);
      const saved = (await expectStatus(call(who, 'GET', '/allergy-preferences'), 200)).preferences.allergens;
      expect(saved).toEqual(stored);
      await expectStatus(save(1, saved), 200);
      expect((await expectStatus(call(who, 'GET', '/allergy-preferences'), 200)).preferences.allergens).toEqual(stored);

      const { listingId, versionId } = await publishCake({ allergensDeclared: kept, crossContact: kept }, { allergensDeclared: kept, crossContact: kept });
      for (const table of ['listing_versions WHERE id', 'listing_options WHERE listing_version_id']) {
        expect(await rows(`SELECT allergens_declared AS a, cross_contact AS c FROM ${table} = $1`, versionId)).toEqual([{ a: stored, c: stored }]);
      }
      const { version } = await expectStatus(call(P.makerA, 'PUT', `/listings/${listingId}`, { allergensDeclared: stored, crossContact: stored }), 200);
      await expectStatus(call(P.makerA, 'PUT', `/listings/${listingId}/options`, { expectedVersion: version, options: [variant({ allergensDeclared: stored, crossContact: stored })] }), 200);

      // Too long once stored: refused as a whole, never cut.
      for (const name of [grows.repeat(14), grows.repeat(40), shrinks.repeat(41), 'x'.repeat(41)]) {
        await refused(save(2, [name]), 422, 'invalid_allergy_preferences');
        await refused(call(P.makerA, 'POST', '/listings', listingBody({ allergensDeclared: [name] })), 422, 'invalid_request');
        await refused(call(P.makerA, 'POST', '/listings', listingBody({ crossContact: [name] })), 422, 'invalid_request');
        await refused(call(P.makerA, 'PUT', `/listings/${listingId}/options`, { expectedVersion: version, options: [variant({ allergensDeclared: [name] })] }), 422, 'invalid_request');
      }
    });

    it('are refused when nothing in them can be seen, wherever they are typed', async () => {
      const { listingId } = await publishCake();
      const inquiryId = await newInquiry();
      const [{ id: versionId }] = await rows('SELECT id FROM listing_versions WHERE listing_id = $1', listingId);
      const revised = await expectStatus(call(P.makerA, 'PUT', `/listings/${listingId}`, { portion: '2 cakes' }), 200);
      for (const name of [...INVISIBLE, 'nut\u0000']) {
        for (const field of ['allergensDeclared', 'crossContact']) {
          await refused(call(P.makerA, 'POST', '/listings', listingBody({ [field]: ['milk', name] })), 422, 'invalid_request');
          await refused(call(P.makerA, 'PUT', `/listings/${listingId}`, { [field]: [name] }), 422, 'invalid_request');
          await refused(call(P.makerA, 'PUT', `/listings/${listingId}/options`, { expectedVersion: revised.version, options: [variant({ [field]: [name] })] }), 422, 'invalid_request');
        }
        await refused(call(P.buyer2, 'PUT', '/allergy-preferences', { marketId: MARKET, expectedVersion: 0, consent: true, preferences: { allergens: [name] } }), 422, 'invalid_allergy_preferences');
        const body = quoteBody(0, [versionId]);
        await refused(publish(inquiryId, { ...body, lines: [{ ...body.lines[0], addedAllergens: [name] }] }), 422, 'invalid_request');
        if (name !== 'nut\u0000') await refused(publish(inquiryId, { ...body, description: name }), 422, 'invalid_text');
      }
      expect(await rows('SELECT id FROM allergy_preferences WHERE customer_id = $1', P.buyer2)).toEqual([]);
    });
  });
});
