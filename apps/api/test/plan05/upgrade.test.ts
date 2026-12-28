import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate';
import { createPool, withTx, type Pool } from '../../src/db/pool';
import { FakeClock } from '../../src/platform/clock';
import { api, createSandbox, drain, placeConfirmedOrder, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS, seedWorld } from '../../src/sandbox/seed';
import { createRunDatabase, dropRunDatabase } from '../helpers/run-db';
import { freshWorld } from '../helpers/sandbox';

const P = SANDBOX_IDS.people;
const MARKET = SANDBOX_IDS.markets.pilot;
const LONDON = SANDBOX_IDS.markets.london;
const migrationsDir = fileURLToPath(new URL('../../src/db/migrations/', import.meta.url));
const PLAN05 = ['031_acquisition_policy.sql', '032_commission_history.sql', '033_reviews_trust.sql'];
const migrationFiles = async () => (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
/** The Plan 05 files among what a run applied, in the order applied, so another plan's files before or after them do not matter. */
const planned = (applied: string[]) => applied.filter((f) => PLAN05.includes(f));
const TABLES = [
  'tier_policies', 'policy_notices', 'maker_links', 'maker_link_events', 'referral_contexts', 'customer_acquisitions',
  'acquisition_events', 'acquisition_accounts', 'entitlement_facts',
  'qualification_events', 'qualification_current', 'acquisition_milestones', 'commission_snapshots', 'commission_snapshot_lines',
  'maker_weeks', 'week_rates', 'week_members', 'tier_benefits', 'benefit_applications', 'tier_recalculations', 'correction_lines',
  'correction_postings', 'economics_reviews',
  'verified_reviews', 'review_versions', 'moderation_events', 'fulfillment_decisions', 'trust_policies', 'trust_snapshots',
];

const AT = '2027-03-01T12:00:00.000Z';
const MONDAY = '2027-03-01T05:00:00.000Z'; // 00:00 in New York
const NEXT_MONDAY = '2027-03-08T05:00:00.000Z';
const at = (hours: number) => new Date(Date.parse(AT) + hours * 3_600_000).toISOString();
const hex = () => (randomUUID() + randomUUID()).replaceAll('-', '').slice(0, 64);

type Row = Record<string, any>;

async function insert(db: Pool, table: string, values: Row): Promise<Row> {
  const keys = Object.keys(values);
  const { rows } = await db.query(
    `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
    keys.map((key) => values[key]),
  );
  return rows[0];
}

/** The database itself must refuse the statement, for the stated reason (constraint name or trigger message). */
async function refused(action: Promise<unknown>, by: string): Promise<void> {
  const error = await action.then(() => null, (e: Error & { constraint?: string }) => e);
  expect(error, `expected the database to refuse with ${by}`).not.toBeNull();
  expect(`${error!.constraint ?? ''} ${error!.message}`).toContain(by);
}

async function expectStatus(response: Promise<{ status: number; body: any }>, status: number) {
  const result = await response;
  expect(result.status, JSON.stringify(result.body)).toBe(status);
  return result.body;
}

/** Everything before Plan 05, applied the way the runner applies it. */
async function migrateBeforePlan05(pool: Pool): Promise<void> {
  await pool.query('CREATE TABLE schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  for (const file of (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql') && f < '031').sort()) {
    const sql = await readFile(path.join(migrationsDir, file), 'utf8');
    await withTx(pool, async (tx) => {
      await tx.query(sql);
      await tx.query('INSERT INTO schema_migrations (id) VALUES ($1)', [file]);
    });
  }
}

async function withOwnedDatabase(run: (pool: Pool) => Promise<void>): Promise<void> {
  const database = await createRunDatabase();
  const pool = createPool(database.url, 25);
  try {
    await run(pool);
  } finally {
    await pool.end();
    await dropRunDatabase(database.dbName, database);
  }
}

/** Table definitions and every row, so neither an added column nor a changed amount goes unnoticed. */
async function snapshot(pool: Pool, tables: string[]) {
  const result: Record<string, unknown> = {};
  for (const table of tables) {
    const columns = await pool.query(
      `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`, [table]);
    const rows = await pool.query<{ row: string }>(`SELECT to_jsonb(t)::text AS row FROM ${table} t ORDER BY 1`);
    result[table] = { columns: columns.rows, rows: rows.rows.map((r) => r.row) };
  }
  return result;
}

const maamoul = { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 };
const ghorayeba = { makerId: C.makers.b, makerPersonId: P.makerB, listingVersionId: C.versions.ghorayeba, expectedTotalMinor: 1590 };

async function complete(sb: Sandbox, orderId: string, buyer: string, maker: string) {
  const { code } = await expectStatus(api(sb, buyer, 'GET', `/v1/orders/${orderId}/handoff-code`), 200);
  await expectStatus(api(sb, maker, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code }), 200);
}

async function appliedPlan05(pool: Pool): Promise<string[]> {
  return (await pool.query(`SELECT id FROM schema_migrations WHERE id = ANY($1) ORDER BY id`, [PLAN05])).rows.map((r) => r.id);
}

describe('P05-01 upgrade', () => {
  it('builds an empty database and applies each new migration once', async () => {
    await withOwnedDatabase(async (pool) => {
      expect((await migrate(pool)).filter((f) => PLAN05.includes(f))).toEqual(PLAN05);
      expect(await migrate(pool)).toEqual([]);
      for (const table of TABLES) {
        expect((await pool.query('SELECT to_regclass($1) AS found', [`public.${table}`])).rows[0].found, table).not.toBeNull();
      }
    });
  }, 120_000);

  it('keeps completed, refunded and settled orders, their amounts and legacy reads unchanged', async () => {
    await withOwnedDatabase(async (pool) => {
      await migrateBeforePlan05(pool);
      await withTx(pool, seedWorld);
      const sb = await createSandbox({ pool, clock: new FakeClock('2026-12-07T15:00:00.000Z') });
      try {
        await setupPayment(sb, P.buyer1);
        await setupPayment(sb, P.buyer2);
        const completed = await placeConfirmedOrder(sb, P.buyer1, maamoul);
        await complete(sb, completed, P.buyer1, P.makerA);
        const refunded = await placeConfirmedOrder(sb, P.buyer2, ghorayeba);
        const seen = await expectStatus(api(sb, P.makerB, 'GET', `/v1/orders/${refunded}`), 200);
        await settleHistory(pool, completed);
        await cancelByMaker(sb, refunded, seen.version);

        const { rows } = await pool.query<{ t: string }>(
          `SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' AND tablename NOT IN ('schema_migrations', 'spatial_ref_sys') ORDER BY 1`);
        const legacy = rows.map((r) => r.t);
        const before = await snapshot(pool, legacy) as Record<string, { rows: string[] }>;
        for (const table of ['seller_orders', 'item_snapshots', 'journals', 'postings', 'payables', 'refund_reservations', 'payout_batches', 'payout_items']) {
          expect(before[table].rows.length, table).toBeGreaterThan(0);
        }
        const read = async () => ({
          order: await expectStatus(api(sb, P.buyer1, 'GET', `/v1/orders/${completed}`), 200),
          refunded: await expectStatus(api(sb, P.buyer2, 'GET', `/v1/orders/${refunded}`), 200),
          maker: await expectStatus(api(sb, P.makerA, 'GET', '/v1/maker/orders'), 200),
          statement: await expectStatus(api(sb, P.makerA, 'GET', '/v1/maker/statement'), 200),
        });
        const readsBefore = await read();

        const applied = await migrate(pool);
        expect(planned(applied)).toEqual(PLAN05); // each exactly once, in order
        expect([...applied].sort()).toEqual((await migrationFiles()).filter((f) => f >= '031')); // everything after 030
        expect(await migrate(pool)).toEqual([]);
        // 034 permits a dated order line without stock. 036 adds retired_at, 037 adds payment and retry fields,
        // and 042 records subscription allocations. Every other definition and value must be exactly as before.
        const stockColumn = (tables: typeof before) =>
          (tables.item_snapshots as unknown as { columns: Row[] }).columns.find((c) => c.column_name === 'stock_item_id')!;
        expect(stockColumn(before).is_nullable).toBe('NO');
        const expected = structuredClone(before);
        stockColumn(expected).is_nullable = 'YES';
        const slots = expected.capacity_slots as unknown as { columns: Row[]; rows: string[] };
        expect(slots.columns.map((c) => c.column_name)).not.toContain('retired_at');
        slots.columns.push({ column_name: 'retired_at', data_type: 'timestamp with time zone', is_nullable: 'YES', column_default: null });
        expect(slots.rows).toEqual([]); // so the new column shows in the definition only
        // An extra payment names its settlement. Every payment made before 037 has none, and keeps everything else it had.
        const attempts = expected.payment_attempts as unknown as { columns: Row[]; rows: string[] };
        expect(attempts.columns.map((c) => c.column_name)).not.toContain('revision_settlement_id');
        attempts.columns.push({ column_name: 'revision_settlement_id', data_type: 'uuid', is_nullable: 'YES', column_default: null });
        const settlements = expected.revision_settlements as unknown as { columns: Row[]; rows: string[] };
        expect(settlements.columns.map((c) => c.column_name)).not.toContain('retry_deadline_at');
        settlements.columns.push({ column_name: 'retry_deadline_at', data_type: 'timestamp with time zone', is_nullable: 'YES', column_default: null });
        expect(settlements.rows).toEqual([]);
        // Keep the full legacy snapshot comparison, using PostgreSQL's JSONB representation and ordering.
        const items = expected.payout_items as unknown as { columns: Row[]; rows: string[] };
        expect(applied).toContain('042_subscription_payout_items.sql');
        expect(items.columns.map((c) => c.column_name)).not.toContain('subscription_allocation_ids');
        items.columns.push({ column_name: 'subscription_allocation_ids', data_type: 'ARRAY', is_nullable: 'YES', column_default: null });
        expect((await pool.query(
          `SELECT udt_schema, udt_name FROM information_schema.columns WHERE table_schema='public'
           AND table_name='payout_items' AND column_name='subscription_allocation_ids'`,
        )).rows).toStrictEqual([{ udt_schema: 'pg_catalog', udt_name: '_uuid' }]);
        items.rows = (await pool.query<{ row: string }>(
          `SELECT (value::jsonb || '{"subscription_allocation_ids":null}'::jsonb)::text AS row
           FROM unnest($1::text[]) AS saved(value) ORDER BY 1`, [before.payout_items.rows],
        )).rows.map((item) => item.row);
        const after = await snapshot(pool, legacy) as typeof before;
        const values = (rows: string[]) => rows.map((row) => JSON.parse(row) as Row);
        expect(values(after.payment_attempts.rows)).toEqual(values(before.payment_attempts.rows).map((row) => ({ ...row, revision_settlement_id: null })));
        expect({ ...after, payment_attempts: { ...after.payment_attempts, rows: [] } }).toEqual({ ...expected, payment_attempts: { ...attempts, rows: [] } });
        expect(await read()).toStrictEqual(readsBefore);
        // History stays unknown: no referral, qualification, benefit or badge is inferred for an old order.
        for (const table of TABLES) {
          expect((await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, table).toBe(0);
        }
        // Existing writers keep working.
        await placeConfirmedOrder(sb, P.buyer1, {
          makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120,
        });
      } finally {
        await sb.app.close();
      }
    });
  }, 180_000);

  it('rolls an interrupted migration back as a whole and resumes after a forward repair', async () => {
    await withOwnedDatabase(async (pool) => {
      await migrateBeforePlan05(pool);
      await pool.query('CREATE TABLE economics_reviews (obstacle int)'); // the last table 032 creates
      await expect(migrate(pool)).rejects.toThrow('Migration 032_commission_history.sql failed');
      expect(await appliedPlan05(pool)).toEqual([PLAN05[0]]);
      for (const table of ['qualification_events', 'maker_weeks', 'correction_postings', 'verified_reviews']) {
        expect((await pool.query('SELECT to_regclass($1) AS found', [`public.${table}`])).rows[0].found, table).toBeNull();
      }
      await pool.query('DROP TABLE economics_reviews');
      const resumed = await migrate(pool);
      expect(planned(resumed)).toEqual(PLAN05.slice(1)); // the two that did not land, each once, in order
      expect([...resumed].sort()).toEqual((await migrationFiles()).filter((f) => f >= '032')); // and everything after them
      expect(await appliedPlan05(pool)).toEqual(PLAN05);
      expect(await migrate(pool)).toEqual([]);
    });
  }, 120_000);
});

async function cancelByMaker(sb: Sandbox, orderId: string, version: number) {
  const response = await api(sb, P.makerB, 'POST', `/v1/orders/${orderId}/maker-cancel`, { expectedVersion: version, reason: 'Synthetic oven failure', disposition: 'waste' });
  expect([200, 202], JSON.stringify(response.body)).toContain(response.status);
  await drain(sb);
}

/** A synthetic paid batch for the completed order, so the upgrade also meets settled allocations. */
async function settleHistory(pool: Pool, orderId: string) {
  await withTx(pool, async (tx) => {
    const db = tx as unknown as Pool;
    const { rows: [p] } = await db.query(
      `SELECT p.*, o.market_id FROM payables p JOIN seller_orders o ON o.id = p.seller_order_id WHERE o.id = $1`, [orderId]);
    const plus = (hours: number) => new Date(new Date(p.eligible_at).getTime() + hours * 3_600_000).toISOString();
    const scope = { maker_id: p.maker_id, market_id: p.market_id, currency: p.currency };
    await insert(db, 'payout_cycles', {
      ...scope, version: 'synthetic-v1', effective_at: plus(-100), timezone: 'America/New_York', plan: 'basic', cadence: 'weekly',
      anchor: '2026-12-11', cutoff_days_before: 1, cutoff_time: '12:00', run_time: '12:00', minimum_minor: 1,
    });
    await insert(db, 'payout_signals', {
      ...scope, reference: 'synthetic-available', observed_at: plus(1), kind: 'available', payable_id: p.id, amount_minor: p.amount_minor,
    });
    const batch = await insert(db, 'payout_batches', {
      ...scope, id: randomUUID(), version: 'synthetic-v1', run_date: '2026-12-18', cutoff_at: plus(2), scheduled_at: plus(3), run_at: plus(3),
      item_count: 1, offset_minor: 0, net_minor: p.amount_minor,
    });
    await insert(db, 'payout_items', { batch_id: batch.id, position: 1, payable_id: p.id, availability_ref: 'synthetic-available', amount_minor: p.amount_minor });
  });
}

describe('P05-01 constraints', () => {
  let sb: Sandbox;
  let db: Pool;
  let orderA: Row; // maker A, buyer one, completed
  let orderB: Row; // maker B, buyer two, completed
  let open: Row; // maker A, buyer two, confirmed only

  beforeAll(async () => {
    ({ sb } = await freshWorld());
    db = sb.deps.pool;
    await setupPayment(sb, P.buyer1);
    await setupPayment(sb, P.buyer2);
    const load = async (id: string) => (await db.query('SELECT * FROM seller_orders WHERE id = $1', [id])).rows[0];
    const a = await placeConfirmedOrder(sb, P.buyer1, maamoul);
    await complete(sb, a, P.buyer1, P.makerA);
    const b = await placeConfirmedOrder(sb, P.buyer2, ghorayeba);
    await complete(sb, b, P.buyer2, P.makerB);
    orderA = await load(a);
    orderB = await load(b);
    open = await load(await placeConfirmedOrder(sb, P.buyer2, maamoul));
  }, 120_000);

  afterAll(async () => { await sb?.app.close(); });

  const tx = <T>(run: (client: Pool) => Promise<T>) => withTx(db, (client) => run(client as unknown as Pool));
  const orderScope = (o: Row) => ({ seller_order_id: o.id, maker_id: o.maker_id, market_id: o.market_id, currency: o.currency });

  const policy = (over: Row = {}) => insert(db, 'tier_policies', {
    scope_type: 'region', scope_id: `US-${randomUUID()}`, version: 1, first_threshold: 3, second_threshold: 5, effective_at: MONDAY,
    timezone: 'America/New_York', author_id: P.founderA, reason: 'synthetic pilot', created_at: AT, ...over,
  });
  const link = (over: Row = {}) => insert(db, 'maker_links', {
    maker_id: C.makers.a, purpose: 'storefront', token_digest: hex(), key_version: 1, status: 'active', issued_by: P.makerA, issued_at: AT, ...over,
  });
  const context = (l: Row, over: Row = {}) => insert(db, 'referral_contexts', {
    link_id: l.id, maker_id: l.maker_id, token_digest: hex(), session_digest: hex(), state: 'open', created_at: AT, expires_at: at(720), ...over,
  });
  const consume = (client: Pool, id: string, state = 'consumed') => client.query('UPDATE referral_contexts SET state = $2, closed_at = $3 WHERE id = $1', [id, state, AT]);
  async function acquisition(customer: string, over: Row = {}, contextState = 'consumed') {
    const l = await link();
    const c = await context(l);
    return tx(async (client) => {
      const row = await insert(client, 'customer_acquisitions', {
        customer_id: customer, maker_id: l.maker_id, link_id: l.id, context_id: c.id, identity_digest: hex(), signup_ref: 'synthetic', created_at: AT, ...over,
      });
      if (contextState !== 'open') await consume(client, c.id, contextState);
      await insert(client, 'acquisition_events', { acquisition_id: row.id, version: 1, kind: 'acquired', maker_id: row.maker_id, customer_id: customer, at: AT });
      await insert(client, 'acquisition_accounts', { acquisition_id: row.id, customer_id: customer, added_version: 1 });
      return row;
    });
  }
  const qualification = (o: Row, over: Row = {}) => insert(db, 'qualification_events', {
    ...orderScope(o), producer: 'handoff', producer_event_id: randomUUID(), source_revision: 1, payload_digest: hex(), counts: true,
    retained_product_minor: o.net_product_minor, reason: 'completed', completed_at: AT, occurred_at: AT, recorded_at: AT, ...over,
  });
  const weekValues = (over: Row = {}): Row => ({
    maker_id: C.makers.a, market_id: MARKET, currency: 'USD', local_start: '2027-03-01', version: 1, timezone: 'America/New_York',
    starts_at: '2027-03-01T05:00:00Z', ends_at: '2027-03-08T05:00:00Z', marketplace_count: 1, acquired_count: 0,
    qualifying_count: 1, state: 'closed', watermark_at: at(168), calculated_at: at(168), ...over,
  });
  async function week(over: Row = {}, members: [Row, Row][] = [], rates: Row[] = [{}], source = 'marketplace') {
    const p = await policy();
    const completed_at = over.local_start === '2027-03-08' ? at(170) : AT;
    const proof = members.length ? members : [[orderA, await qualification(orderA, { completed_at })] as [Row, Row]];
    return tx(async (client) => {
      const w = await insert(client, 'maker_weeks', weekValues(over));
      for (const rate of rates) {
        for (const plan of ['basic', 'premium']) {
          await insert(client, 'week_rates', { week_id: w.id, maker_id: w.maker_id, currency: w.currency, policy_id: p.id, plan, bps: 1600, ...rate });
        }
      }
      for (const [o, q] of proof) {
        await insert(client, 'week_members', { week_id: w.id, seller_order_id: o.id, maker_id: o.maker_id, currency: o.currency, qualification_event_id: q.id, source });
      }
      return { ...w, policy_id: p.id } as Row;
    });
  }
  async function commission(o: Row, over: Row = {}, lineOver: Row = {}) {
    const { rows: lines } = await db.query('SELECT * FROM item_snapshots WHERE seller_order_id = $1', [o.id]);
    return tx(async (client) => {
      const s = await insert(client, 'commission_snapshots', {
        ...orderScope(o), customer_id: o.customer_id, source: 'marketplace', rate_schedule_version: 'p05-d4-v1', applied_bps: o.commission_bps,
        basis_minor: o.net_product_minor, commission_minor: o.commission_minor, delivery_minor: o.delivery_minor, maker_payable_minor: o.maker_payable_minor,
        estimate_bps: 1600, estimate_commission_minor: o.commission_minor, decided_at: AT, recorded_at: AT, ...over,
      });
      for (const line of lines) {
        await insert(client, 'commission_snapshot_lines', {
          snapshot_id: s.id, line_id: line.id, basis_minor: line.net_minor, commission_minor: line.commission_minor, ...lineOver,
        });
      }
      return s;
    });
  }

  it('keeps threshold policies increasing, versioned without gaps and immutable', async () => {
    const p = await policy();
    const same = { scope_id: p.scope_id };
    await refused(policy({ first_threshold: 0 }), 'tier_policies_thresholds');
    await refused(policy({ first_threshold: 5, second_threshold: 5 }), 'tier_policies_thresholds');
    await refused(policy({ scope_type: 'global', scope_id: 'US' }), 'tier_policies_scope');
    await refused(policy({ ...same, effective_at: NEXT_MONDAY }), 'tier_policies_version');
    await refused(policy({ ...same, version: 2 }), 'tier_policies_effective');
    await refused(policy({ ...same, version: 3, effective_at: NEXT_MONDAY }), 'tier_policies_chain');
    await refused(policy({ ...same, version: 2, effective_at: at(2) }), 'tier_policies_monday');
    await policy({ ...same, version: 2, effective_at: at(2), immediate_exception: true, first_threshold: 4, second_threshold: 7 });
    await refused(db.query('UPDATE tier_policies SET second_threshold = 9 WHERE id = $1', [p.id]), 'append-only');
    const notice = () => insert(db, 'policy_notices', { policy_id: p.id, maker_id: C.makers.a, channel: 'in_app', created_at: AT });
    await notice();
    await refused(notice(), 'policy_notices_once');
  });

  it('binds one durable acquisition to one verified link, context and identity', async () => {
    const l = await link();
    await refused(link({ token_digest: l.token_digest }), 'maker_links_token');
    await refused(link({ status: 'revoked' }), 'maker_links_revocation');
    await refused(db.query('UPDATE maker_links SET maker_id = $2 WHERE id = $1', [l.id, C.makers.b]), 'immutable');
    await refused(context(l, { maker_id: C.makers.b }), 'referral_contexts_link');
    await refused(context(l, { expires_at: at(721) }), 'referral_contexts_window');
    const c = await context(l);
    await refused(context(l, { session_digest: c.session_digest }), 'referral_contexts_first_wins');
    await db.query(`UPDATE referral_contexts SET state = 'expired', closed_at = $2 WHERE id = $1`, [c.id, at(720)]);
    await refused(db.query(`UPDATE referral_contexts SET state = 'open', closed_at = NULL WHERE id = $1`, [c.id]), 'closed');
    await context(l, { session_digest: c.session_digest, created_at: at(721), expires_at: at(1441) });

    const first = await acquisition(P.buyer1);
    await refused(acquisition(P.buyer1), 'customer_acquisitions_customer');
    await refused(acquisition(P.support, { identity_digest: first.identity_digest }), 'customer_acquisitions_identity');
    await refused(acquisition(P.support, { maker_id: C.makers.b }), 'customer_acquisitions_');
    await refused(acquisition(P.support, { context_id: first.context_id, link_id: first.link_id }), 'customer_acquisitions_context');
    await refused(insert(db, 'customer_acquisitions', { // no opening event
      customer_id: P.support, maker_id: l.maker_id, link_id: l.id, context_id: (await context(l)).id, identity_digest: hex(), signup_ref: 'synthetic', created_at: AT,
    }), 'opening event');
    await refused(db.query('UPDATE customer_acquisitions SET maker_id = $2 WHERE id = $1', [first.id, C.makers.b]), 'append-only');
    const correction = (over: Row = {}) => insert(db, 'acquisition_events', {
      acquisition_id: first.id, version: 2, kind: 'corrected', maker_id: C.makers.b, customer_id: P.buyer1, actor_id: P.founderA, reason: 'synthetic evidence', evidence_ref: 'case-1', at: at(1), ...over,
    });
    await refused(correction({ version: 3 }), 'acquisition_events_chain');
    await refused(correction({ actor_id: null }), 'acquisition_events_authority');
    await correction();
    expect((await db.query('SELECT maker_id FROM customer_acquisitions WHERE id = $1', [first.id])).rows[0].maker_id).toBe(C.makers.a);
  });

  it('accepts signup only through a live link and an unexpired, consumed context', async () => {
    const revoked = await link({ status: 'revoked', revoked_at: AT });
    await refused(context(revoked), 'not active');
    await refused(acquisition(P.support, {}, 'discarded'), 'verified referral');
    await refused(acquisition(P.support, {}, 'open'), 'verified referral');
    await refused(acquisition(P.support, { created_at: at(721) }), 'verified referral');
  });

  it('merges accounts onto one current pair and keeps the original', async () => {
    const pair = await acquisition(P.founderB);
    const merge = (acquisitionId: string, over: Row = {}) => insert(db, 'acquisition_events', {
      acquisition_id: acquisitionId, version: 2, kind: 'merged', maker_id: C.makers.a, customer_id: P.support, actor_id: P.founderA,
      reason: 'same verified person', evidence_ref: 'case-2', at: at(1), ...over,
    });
    await refused(merge(pair.id), 'acquisition_events_account'); // the new holder is not on record as an account of this pair
    await tx(async (client) => { // the surviving account had no pair of its own
      await insert(client, 'acquisition_events', { acquisition_id: pair.id, version: 2, kind: 'merged', maker_id: C.makers.a, customer_id: P.support, actor_id: P.founderA, reason: 'same verified person', evidence_ref: 'case-2', at: at(1) });
      await insert(client, 'acquisition_accounts', { acquisition_id: pair.id, customer_id: P.support, added_version: 2 });
    });
    const later = await acquisition(P.makerB);
    await refused(tx(async (client) => {
      await insert(client, 'acquisition_events', { acquisition_id: later.id, version: 2, kind: 'merged', maker_id: C.makers.a, customer_id: P.support, actor_id: P.founderA, reason: 'same verified person', evidence_ref: 'case-2', at: at(1) });
      await insert(client, 'acquisition_accounts', { acquisition_id: later.id, customer_id: P.support, added_version: 2 });
    }), 'already has a current maker');
    await merge(later.id, { kind: 'voided', maker_id: null, customer_id: P.makerB });
    expect((await db.query('SELECT customer_id FROM customer_acquisitions WHERE id = $1', [pair.id])).rows[0].customer_id).toBe(P.founderB);
  });

  it('refuses invalid plan intervals and duplicate upstream facts', async () => {
    const fact = (over: Row = {}) => insert(db, 'entitlement_facts', {
      source: 'synthetic', source_event_id: randomUUID(), entitlement_ref: randomUUID(), revision: 1, maker_id: C.makers.a, plan: 'premium', effective_from: AT, recorded_at: AT, ...over,
    });
    const one = await fact();
    await refused(fact({ effective_to: AT }), 'entitlement_facts_interval');
    await refused(fact({ source_event_id: one.source_event_id }), 'entitlement_facts_source');
    await refused(fact({ entitlement_ref: one.entitlement_ref, revision: 3 }), 'entitlement_facts_chain');
    await refused(fact({ plan: 'gold' }), 'entitlement_facts_plan_check');
    await fact({ entitlement_ref: one.entitlement_ref, revision: 2, effective_to: at(5) });
  });

  it('records one confirmed split that agrees with its order and its lines', async () => {
    await refused(commission(orderB, { applied_bps: 10001 }), 'commission_snapshots_applied_bps_check');
    await refused(commission(orderB, { applied_bps: -1 }), 'commission_snapshots_applied_bps_check');
    await refused(commission(orderB, { basis_minor: -1 }), 'commission_snapshots_');
    await refused(commission(orderB, { market_id: LONDON }), 'does not match its order');
    await refused(commission(orderB, { maker_id: C.makers.a }), 'does not match its order');
    await refused(commission(orderB, { source: 'acquired' }), 'commission_snapshots_source');
    await refused(commission(orderB, { maker_payable_minor: orderB.maker_payable_minor + 1 }), 'commission_snapshots_split');
    await refused(commission(orderB, { commission_minor: orderB.commission_minor - 1, maker_payable_minor: orderB.maker_payable_minor + 1 }), 'does not agree');
    await refused(commission(orderB, {}, { commission_minor: 0 }), 'does not agree');
    const s = await commission(orderB);
    await refused(commission(orderB), 'commission_snapshots_order');
    await refused(db.query('UPDATE commission_snapshots SET applied_bps = 1200 WHERE id = $1', [s.id]), 'append-only');
    const { rows: [foreign] } = await db.query('SELECT id FROM item_snapshots WHERE seller_order_id = $1', [orderA.id]);
    await refused(insert(db, 'commission_snapshot_lines', { snapshot_id: s.id, line_id: foreign.id, basis_minor: 0, commission_minor: 0 }), 'another order');
  });

  it('records the acquired rate for an order in progress while its account is merged', async () => {
    const merged = async (own: boolean) => {
      // Either the buyer's own pair moves to the surviving account, or the survivor's earlier pair takes in the buyer.
      const pair = own ? (await db.query('SELECT * FROM customer_acquisitions WHERE customer_id = $1', [P.buyer2])).rows[0] ?? await acquisition(P.buyer2) : await acquisition(P.founderA);
      await tx(async (client) => {
        await insert(client, 'acquisition_events', { acquisition_id: pair.id, version: 2, kind: 'merged', maker_id: C.makers.a, customer_id: own ? P.makerA : P.founderA, actor_id: P.founderB, reason: 'same verified person', evidence_ref: 'case-3', at: at(1) });
        await insert(client, 'acquisition_accounts', { acquisition_id: pair.id, customer_id: own ? P.makerA : P.buyer2, added_version: 2 });
      });
      return { source: 'acquired', acquisition_id: pair.id, acquisition_version: 2, decided_at: at(2) };
    };
    const undo = new Error('roll back so both shapes can use one order');
    const accepts = async (over: Row) => {
      await refused(commission(open, { ...over, acquisition_version: 1 }), 'superseded');
      await expect(withTx(db, async (client) => {
        const { rows: lines } = await client.query('SELECT * FROM item_snapshots WHERE seller_order_id = $1', [open.id]);
        const s = await insert(client as unknown as Pool, 'commission_snapshots', { ...orderScope(open), customer_id: open.customer_id, rate_schedule_version: 'p05-d4-v1', applied_bps: open.commission_bps,
          basis_minor: open.net_product_minor, commission_minor: open.commission_minor, delivery_minor: open.delivery_minor, maker_payable_minor: open.maker_payable_minor, estimate_bps: 1600, estimate_commission_minor: open.commission_minor, recorded_at: at(2), ...over });
        for (const l of lines) await insert(client as unknown as Pool, 'commission_snapshot_lines', { snapshot_id: s.id, line_id: l.id, basis_minor: l.net_minor, commission_minor: l.commission_minor });
        await client.query('SET CONSTRAINTS ALL IMMEDIATE');
        throw undo;
      })).rejects.toBe(undo);
    };
    await accepts(await merged(true));
    await accepts(await merged(false));
    const stranger = await acquisition(P.founderB).catch(async () => (await db.query('SELECT * FROM customer_acquisitions WHERE customer_id = $1', [P.founderB])).rows[0]);
    const { rows: [latest] } = await db.query('SELECT max(version) AS v FROM acquisition_events WHERE acquisition_id = $1', [stranger.id]);
    await refused(commission(open, { source: 'acquired', acquisition_id: stranger.id, acquisition_version: latest.v, decided_at: at(3) }), 'commission_snapshots_account');
  });

  it('counts a seller order once, from one producer event', async () => {
    const q = await qualification(orderA);
    await refused(qualification(orderA, { producer_event_id: q.producer_event_id }), 'qualification_events_source');
    await refused(qualification(orderA, { completed_at: null }), 'qualification_events_countable');
    await refused(qualification(orderA, { retained_product_minor: 0 }), 'qualification_events_countable');
    await refused(qualification(orderA, { retained_product_minor: -1 }), 'qualification_events_');
    await refused(qualification(orderA, { market_id: LONDON }), 'does not match its order');
    const current = (over: Row = {}) => insert(db, 'qualification_current', { seller_order_id: orderA.id, event_id: q.id, counts: true, updated_at: AT, ...over });
    await refused(current({ counts: false }), 'qualification_current_event');
    await refused(current({ seller_order_id: orderB.id }), 'qualification_current_event');
    await current();
    await refused(current(), 'qualification_current_pkey');
  });

  it('starts the anniversary from the acquired customer’s own order', async () => {
    const own = (await db.query('SELECT * FROM customer_acquisitions WHERE customer_id = $1', [P.buyer1])).rows[0] ?? await acquisition(P.buyer1);
    const milestone = async (o: Row, over: Row = {}) => insert(db, 'acquisition_milestones', {
      acquisition_id: own.id, version: 1, acquisition_version: 1, seller_order_id: o.id, maker_id: o.maker_id, market_id: o.market_id, customer_id: o.customer_id,
      qualification_event_id: (await qualification(o)).id, anchor_at: AT, timezone: 'America/New_York', anniversary_at: '2028-03-01T12:00:00Z', state: 'effective', recorded_at: AT, ...over,
    });
    await refused(milestone(orderB), 'acquisition_milestones_');
    await refused(milestone(orderA, { anniversary_at: AT }), 'acquisition_milestones_year');
    await refused(milestone(orderA, { anniversary_at: '2077-03-01T12:00:00Z' }), 'acquisition_milestones_year');
    await refused(milestone(orderA, { anchor_at: '2028-02-29T12:00:00Z', anniversary_at: '2029-03-01T12:00:00Z' }), 'acquisition_milestones_year');
    await refused(milestone(orderA, { version: 2 }), 'acquisition_milestones_chain');
    await refused(milestone(orderA, { anchor_at: '2027-02-01T12:00:00Z', anniversary_at: '2028-02-01T12:00:00Z' }), 'acquisition_milestones_event');
    await milestone(orderA);
    await refused(milestone(orderA), 'acquisition_milestones_version');
  });

  it('closes a week with a proven count and rejects bad bounds, rates and markets', async () => {
    await refused(week({ local_start: '2027-03-02', starts_at: '2027-03-02T05:00:00Z', ends_at: '2027-03-09T05:00:00Z', watermark_at: at(400) }, [[orderA, await qualification(orderA, { completed_at: at(48) })]]), 'maker_weeks_monday');
    await refused(week({ ends_at: '2027-03-01T05:00:00Z' }), 'maker_weeks_bounds');
    await refused(week({ watermark_at: at(1) }), 'maker_weeks_finished'); // cannot close before it ends
    await refused(week({ market_id: LONDON }), 'currency');
    await refused(week({}, [], [{ bps: 10001 }]), 'week_rates_bps_check');
    await refused(week({}, [], []), 'no rates');
    await refused(week({ local_start: '2026-05-04' }), 'maker_weeks_bounds');
    await refused(week({ timezone: 'Mars/Phobos' }), 'time zone');
    await refused(week({ local_start: '2027-03-15', starts_at: '2027-03-15T05:00:00Z', ends_at: '2027-03-22T04:00:00Z', watermark_at: at(900) }), 'maker_weeks_bounds'); // an hour late after the clocks change
    await refused(week({}, [[orderA, await qualification(orderA, { completed_at: NEXT_MONDAY })]]), 'outside its week'); // the boundary belongs to the next week
    await refused(week({ qualifying_count: 2 }), 'maker_weeks_counts');
    await refused(week({ marketplace_count: 2, qualifying_count: 2 }), 'membership');
    await refused(week({}, [[orderB, await qualification(orderB)]]), 'week_members_week');
    const excluded = await qualification(orderA, { counts: false, retained_product_minor: 0, reason: 'full_refund' });
    await refused(week({}, [[orderA, excluded]]), 'week_members_event');
    await refused(week({ version: 2 }), 'maker_weeks_chain');
    const w = await week();
    await refused(week(), 'maker_weeks_version');
    await commission(orderA);
    await refused(week({ version: 2, marketplace_count: 0, acquired_count: 1 }, [], [{}], 'acquired'), 'commission source');
    await week({ version: 2 });
    await refused(db.query('UPDATE maker_weeks SET marketplace_count = 2 WHERE id = $1', [w.id]), 'append-only');
  });

  it('never gives a tier benefit to an acquired sale or posts a correction that does not add up', async () => {
    const s = (await db.query('SELECT * FROM commission_snapshots WHERE seller_order_id = $1', [orderA.id])).rows[0] ?? await commission(orderA);
    const w = await week({ local_start: '2027-03-08', starts_at: '2027-03-08T05:00:00Z', ends_at: '2027-03-15T04:00:00Z', watermark_at: at(336) });
    // An immediate exception mid-week: orders under the old and new terms keep their own rates for the same count.
    const midweek = await policy({ effective_at: at(220), immediate_exception: true, first_threshold: 4, second_threshold: 7 });
    for (const [plan, bps] of [['basic', 1500], ['premium', 1400]]) {
      await insert(db, 'week_rates', { week_id: w.id, maker_id: w.maker_id, currency: 'USD', policy_id: midweek.id, plan, bps });
    }
    const grant = (over: Row = {}) => insert(db, 'tier_benefits', {
      qualifying_week_id: w.id, maker_id: w.maker_id, currency: 'USD', policy_id: w.policy_id, plan: 'basic', bps: 1600,
      starts_at: '2027-03-15T04:00:00Z', ends_at: '2027-03-22T04:00:00Z', created_at: at(400), ...over,
    });
    await refused(grant({ bps: 1500 }), 'tier_benefits_rate');
    await grant();
    const benefit = await grant({ policy_id: midweek.id, bps: 1500 });
    await refused(grant({ policy_id: midweek.id, bps: 1500 }), 'tier_benefits_once');
    const apply = (over: Row = {}) => insert(db, 'benefit_applications', {
      seller_order_id: orderA.id, version: 1, snapshot_id: s.id, source: 'marketplace', maker_id: orderA.maker_id, currency: 'USD', benefit_id: benefit.id,
      retained_basis_minor: 1800, original_bps: 1600, applied_bps: 1500, candidates: '[]', created_at: at(200), ...over,
    });
    await refused(apply({ source: 'acquired' }), 'benefit_applications_');
    await refused(apply({ applied_bps: 1700 }), 'benefit_applications_rate');
    await refused(apply({ applied_bps: 100 }), 'benefit_applications_benefit');
    await refused(apply({ original_bps: 9000 }), 'benefit_applications_snapshot');
    await refused(apply({ retained_basis_minor: -1 }), 'benefit_applications_retained_basis_minor_check');
    await refused(apply({ seller_order_id: orderB.id, maker_id: orderB.maker_id }), 'benefit_applications_');
    const applied = await apply();
    await refused(apply(), 'benefit_applications_version');

    const recalc = (over: Row = {}) => insert(db, 'tier_recalculations', {
      qualifying_week_id: w.id, maker_id: w.maker_id, currency: 'USD', trigger_event: 'week_closed', input_version: 1, created_at: at(200), ...over,
    });
    const r = await recalc();
    await refused(recalc(), 'tier_recalculations_once');
    const line = (over: Row = {}) => insert(db, 'correction_lines', {
      recalculation_id: r.id, seller_order_id: orderA.id, maker_id: orderA.maker_id, currency: 'USD', replacement_application_id: applied.id,
      retained_basis_minor: 1800, previous_bps: 1600, target_bps: 1500, recognized_commission_minor: 288, prior_adjustment_minor: 0,
      target_commission_minor: 270, commission_delta_minor: -18, maker_delta_minor: 18, reason: 'earned benefit', created_at: at(200), ...over,
    });
    await refused(line({ commission_delta_minor: -17, maker_delta_minor: 17 }), 'correction_lines_difference');
    await refused(line({ maker_delta_minor: -18 }), 'correction_lines_opposite');
    await refused(line({ target_commission_minor: 0, commission_delta_minor: -288, maker_delta_minor: 288 }), 'correction_lines_rate');
    await refused(line({ target_bps: 1400, target_commission_minor: 252, commission_delta_minor: -36, maker_delta_minor: 36 }), 'correction_lines_replacement');
    await refused(line({ seller_order_id: orderB.id }), 'does not match its order');
    const l = await line();
    await refused(line(), 'earlier corrections');
    const settled = { prior_adjustment_minor: -18, commission_delta_minor: 0, maker_delta_minor: 0 };
    await refused(line(settled), 'correction_lines_once');
    const other = await recalc({ trigger_event: 'late_replay' });
    await refused(line({ ...settled, recalculation_id: other.id }), 'correction_lines_application_once');
    const again = await apply({ version: 2 });
    const stale = { recalculation_id: other.id, replacement_application_id: again.id, original_application_id: applied.id, previous_bps: 1500 };
    await refused(line(stale), 'earlier corrections'); // a newer application cannot credit the same sale again
    await line({ ...stale, ...settled });

    const post = (makerCredit: number, adjustmentMinor: number) => tx(async (client) => {
      const key = `synthetic:${randomUUID()}`;
      const j = await insert(client, 'journals', { economic_event_key: key, kind: 'tier_adjustment', seller_order_id: orderA.id, currency: 'USD', posting_count: 2, posted_at: at(200) });
      await insert(client, 'postings', { journal_id: j.id, account: 'liability:maker_payable', owner_id: orderA.maker_id, amount_minor: -makerCredit, currency: 'USD' });
      await insert(client, 'postings', { journal_id: j.id, account: 'revenue:commission', amount_minor: makerCredit, currency: 'USD' });
      const a = await insert(client, 'maker_adjustments', { adjustment_key: key, maker_id: orderA.maker_id, seller_order_id: orderA.id, currency: 'USD', amount_minor: adjustmentMinor, reason: 'tier', journal_id: j.id, created_at: at(200) });
      return insert(client, 'correction_postings', { correction_line_id: l.id, adjustment_id: a.id, journal_id: j.id, posted_at: at(200) });
    });
    await refused(post(17, 17), 'does not equal');
    await refused(post(17, 18), 'does not equal');
    await refused(post(-18, 18), 'does not equal');
    await post(18, 18);
    await refused(post(18, 18), 'correction_postings_pkey');
  });

  it('accepts one review per completed order, from its purchaser, with whole stars', async () => {
    const review = (o: Row, over: Row = {}, version: Row | null = {}) => tx(async (client) => {
      const values = { stars: 4, taste: 'Good', packaging: null, experience: null, state: 'published', ...over };
      const { customer_id = o.customer_id, ...content } = values as Row;
      const r = await insert(client, 'verified_reviews', { seller_order_id: o.id, maker_id: o.maker_id, market_id: o.market_id, customer_id, version: 1, submitted_at: at(1), updated_at: at(1), ...content });
      if (version) await insert(client, 'review_versions', { review_id: r.id, version: 1, ...content, actor_id: customer_id, at: at(1), ...version });
      return r;
    });
    for (const stars of [0, 6]) await refused(review(orderA, { stars }), 'verified_reviews_stars_check');
    await refused(review(orderA, { stars: 4.5 }), 'invalid input syntax');
    await refused(review(orderA, { customer_id: P.buyer2 }), 'does not match its order');
    await refused(review(open), 'completed order');
    await refused(review(orderA, {}, null), 'recorded version');
    await refused(review(orderA, {}, { stars: 5 }), 'recorded version');
    const r = await review(orderA);
    await refused(review(orderA), 'verified_reviews_order');
    await refused(db.query('UPDATE verified_reviews SET stars = 1 WHERE id = $1', [r.id]), 'recorded version');
    const moderate = (over: Row = {}) => insert(db, 'moderation_events', { review_id: r.id, action: 'hide', reason_code: 'privacy', prior_version: 1, version: 2, actor_id: P.support, at: at(2), ...over });
    await refused(moderate({ reason_code: null }), 'moderation_events_reason');
    await refused(moderate(), 'moderation_events_version');

    const revise = (version: number, state: string, over: Row = {}, event: Row | null = null) => tx(async (client) => {
      const next = { stars: 4, taste: 'Good', packaging: null, experience: null, state, ...over };
      await insert(client, 'review_versions', { review_id: r.id, version, actor_id: event ? P.support : P.buyer1, at: at(2), ...next });
      await client.query('UPDATE verified_reviews SET version = $2, stars = $3, taste = $4, state = $5, updated_at = $6 WHERE id = $1', [r.id, version, next.stars, next.taste, state, at(2)]);
      if (event) await insert(client, 'moderation_events', { review_id: r.id, reason_code: 'privacy', prior_version: version - 1, version, actor_id: P.support, at: at(2), ...event });
    });
    await refused(revise(2, 'removed'), 'moderation'); // no reason on record
    await refused(revise(2, 'published', { stars: 1 }, { action: 'hide' }), 'moderation');
    await refused(revise(2, 'hidden', { stars: 1 }, { action: 'hide' }), 'moderation'); // moderation never edits the rating
    await refused(revise(2, 'published', { actor_id: P.support }), 'moderation');
    await revise(2, 'published', { stars: 5 }); // the purchaser's own edit
    await revise(3, 'hidden', { stars: 5 }, { action: 'hide' });
    await revise(4, 'published', { stars: 5 }, { action: 'reinstate' });
  });

  it('keeps one scored outcome per order and its original measurement date on appeal', async () => {
    const decision = (over: Row = {}) => insert(db, 'fulfillment_decisions', {
      ...orderScope(orderA), version: 1, producer: 'case', producer_event_id: randomUUID(), evidence_refs: ['case-1'], clock_basis: 'handoff', responsibility: 'maker',
      outcome: 'one_missing_item', eligible: true, point_units: 7500, rule_version: 'p05-d5-v1', measured_at: AT, decided_at: AT, recorded_at: AT, ...over,
    });
    await refused(decision({ point_units: 9000 }), 'fulfillment_decisions_point_units_check');
    await refused(decision({ point_units: null }), 'fulfillment_decisions_scored');
    await refused(decision({ responsibility: 'unresolved' }), 'fulfillment_decisions_attributed');
    await decision();
    await refused(decision(), 'fulfillment_decisions_version');
    await refused(decision({ version: 2, measured_at: at(500) }), 'fulfillment_decisions_chain');
    await decision({ version: 2, outcome: 'complete', responsibility: 'none', point_units: 10000 });
  });

  it('publishes a badge only with a consistent sample and no restriction', async () => {
    const p = await insert(db, 'trust_policies', {
      version: 1, min_orders: 20, min_reviews: 10, min_success_bps: 9500, min_rating_tenths: 48, window_days: 90, valid_from: at(-1), author_id: P.founderA, reason: 'D5 pilot', created_at: AT,
    });
    const badge = (over: Row = {}) => insert(db, 'trust_snapshots', {
      maker_id: C.makers.a, market_id: MARKET, policy_id: p.id, input_version: 1, window_starts_at: at(-2160), as_of: AT, eligible_orders: 20, point_units: 190000,
      verified_reviews: 10, star_sum: 48, restricted: false, recommended: true, reasons: [], computed_at: AT, ...over,
    });
    await refused(badge({ point_units: 200001 }), 'trust_snapshots_points');
    await refused(badge({ star_sum: 51 }), 'trust_snapshots_stars');
    await refused(badge({ restricted: true, restriction_ref: 'governance:1' }), 'trust_snapshots_badge');
    await refused(badge({ restricted: true, recommended: false, reasons: ['restricted'] }), 'trust_snapshots_restriction');
    await refused(badge({ window_starts_at: at(-87_600) }), 'policy');
    await refused(badge({ as_of: at(-2), window_starts_at: at(-2162) }), 'policy');
    await refused(badge({ star_sum: 47 }), 'policy');
    await refused(badge({ point_units: 189999 }), 'policy');
    await refused(badge({ eligible_orders: 19 }), 'policy');
    await refused(badge({ verified_reviews: 0, star_sum: 0, recommended: false }), 'trust_snapshots_badge');
    await badge();
    await refused(badge(), 'trust_snapshots_once');
    await badge({ input_version: 2, eligible_orders: 0, point_units: 0, verified_reviews: 0, star_sum: 0, recommended: false, reasons: ['insufficient_history'] });
  });
});
