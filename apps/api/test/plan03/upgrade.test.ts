import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { basketDigest } from '@sah/domain';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { migrate } from '../../src/db/migrate';
import { createPool, withTx, type Pool, type Tx } from '../../src/db/pool';
import { api, createSandbox, drain, placeConfirmedOrder, releaseToMaker, setupPayment, checkoutOne, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS, seedWorld, STOCK_IDS } from '../../src/sandbox/seed';
import { FakeClock } from '../../src/platform/clock';
import { createRunDatabase, dropRunDatabase } from '../helpers/run-db';
import { freshWorld } from '../helpers/sandbox';

const P = SANDBOX_IDS.people;
const MARKET = SANDBOX_IDS.markets.pilot;
const migrationsDir = fileURLToPath(new URL('../../src/db/migrations/', import.meta.url));
const PLAN03 = ['027_dated.sql', '028_agreements.sql', '029_fulfillment_proof.sql', '030_communication.sql'];
/** Every migration file, in the order the runner applies them. */
const migrationFiles = async () => (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
/** The Plan 03 files among what a run applied, in the order applied, so another plan's files before or after them do not matter. */
const planned = (applied: string[]) => applied.filter((f) => PLAN03.includes(f));
const TABLES = [
  'maker_calendars', 'listing_options', 'capacity_slots', 'slot_holds', 'order_schedule_terms', 'order_line_options',
  'inquiries', 'quote_versions', 'quote_lines', 'quote_consents', 'order_change_requests', 'order_revisions',
  'revision_votes', 'revision_holds', 'revision_settlements', 'revision_settlement_links', 'order_invoices', 'order_agreements',
  'delivery_zones', 'delivery_terms', 'delivery_departures', 'departure_locations', 'window_proposals', 'window_responses',
  'cancel_decisions', 'cancel_decision_refunds', 'door_permissions', 'handoff_attempts', 'handoff_proofs', 'attempt_events',
  'redelivery_terms', 'redelivery_votes',
  'revision_settlement_compensations', 'order_threads', 'thread_messages', 'thread_support_reads', 'store_copy', 'store_publications', 'allergy_preferences',
  'allergy_shares', 'disclosure_reads',
];

const AT = '2027-01-01T12:00:00.000Z';
const at = (hours: number) => new Date(Date.parse(AT) + hours * 3_600_000).toISOString();
const DIGEST = 'a'.repeat(64);
const OTHER_DIGEST = 'b'.repeat(64);

type Row = Record<string, any>;

async function insert(db: Pool, table: string, values: Row): Promise<Row> {
  const keys = Object.keys(values);
  const { rows } = await db.query(
    `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
    keys.map((key) => values[key]),
  );
  return rows[0];
}

/** The database itself must refuse the statement, and for the stated reason (constraint name or trigger message). */
async function refused(action: Promise<unknown>, by: string): Promise<void> {
  const error = await action.then(() => null, (e: Error & { constraint?: string }) => e);
  expect(error, `expected the database to refuse with ${by}`).not.toBeNull();
  expect(`${error!.constraint ?? ''} ${error!.message}`).toContain(by);
}

/** The schema as it stood at migration 026, applied the way the runner applies it. */
async function migrateTo026(pool: Pool): Promise<string[]> {
  await pool.query('CREATE TABLE schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  const files = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql') && f < '027').sort();
  for (const file of files) {
    const sql = await readFile(path.join(migrationsDir, file), 'utf8');
    await withTx(pool, async (tx) => {
      await tx.query(sql);
      await tx.query('INSERT INTO schema_migrations (id) VALUES ($1)', [file]);
    });
  }
  return files;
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

const address = { line1: '1 Synthetic Street', city: 'Nottingham', region: 'MD', postalCode: '21236' };
const maamoul = { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 };
const ghorayeba = { makerId: C.makers.b, makerPersonId: P.makerB, listingVersionId: C.versions.ghorayeba, expectedTotalMinor: 1590 };

async function expectStatus(response: Promise<{ status: number; body: any }>, status: number) {
  const result = await response;
  expect(result.status, JSON.stringify(result.body)).toBe(status);
  return result.body;
}

async function placeDeliveryOrder(sb: Sandbox): Promise<string> {
  const paymentMethodRef = await setupPayment(sb, P.buyer2);
  const quote = await expectStatus(api(sb, P.buyer2, 'POST', '/v1/checkout/preview', {
    marketId: MARKET,
    sellers: [{ makerId: C.makers.a, fulfillment: { method: 'delivery', address }, lines: [{ listingVersionId: C.versions.maamoul, quantity: 1 }] }],
  }), 200);
  const placed = await expectStatus(api(sb, P.buyer2, 'POST', '/v1/checkouts', {
    marketId: MARKET, clientIntentId: randomUUID(), basketDigest: basketDigest(quote.offers), paymentMethodRef,
    offers: quote.offers.map((o: Row) => ({ offerId: o.offerId, digest: o.digest })),
  }), 201);
  const orderId = placed.orders[0].sellerOrderId as string;
  await releaseToMaker(sb);
  const seen = await expectStatus(api(sb, P.makerA, 'GET', `/v1/orders/${orderId}`), 200);
  await expectStatus(api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/accept`, { expectedVersion: seen.version }), 202);
  await drain(sb);
  await expectStatus(api(sb, P.makerA, 'GET', `/v1/orders/${orderId}`), 200);
  return orderId;
}

/**
 * Leaving and handing over now also write Plan 03 history, so today's code cannot do either on a database at migration 026. These two
 * write what the code of that time wrote.
 */
async function departBeforePlan03(sb: Sandbox, orderId: string) {
  const now = sb.clock.now();
  await withTx(sb.deps.pool, async (tx) => {
    const { rowCount } = await tx.query(`UPDATE seller_orders SET dispatched_at = $2, version = version + 1
      WHERE id = $1 AND method = 'delivery' AND status = 'confirmed' AND dispatched_at IS NULL`, [orderId, now]);
    expect(rowCount).toBe(1);
    await tx.query(`INSERT INTO audit_events (actor_id, actor_kind, action, subject_type, subject_id, market_id, after, at)
      VALUES ($1, 'person', 'delivery.started', 'seller_order', $2, $3, $4, $5)`, [P.makerA, orderId, MARKET, JSON.stringify({ dispatchedAt: now }), now]);
    await tx.query(`INSERT INTO notifications (recipient_id, event_key, channel, kind, payload, created_at)
      VALUES ($1, $2, 'in_app', 'delivery.started', $3, $4)`, [P.buyer2, `delivery.started:${orderId}`, JSON.stringify({ orderId, dispatchedAt: now }), now]);
  });
}

async function handOverBeforePlan03(sb: Sandbox, orderId: string) {
  const now = sb.clock.now();
  await withTx(sb.deps.pool, async (tx) => {
    await tx.query(`INSERT INTO handoffs (seller_order_id, method, actor_id, completed_at) VALUES ($1, 'code', $2, $3)`, [orderId, P.makerA, now]);
    const { rows: [order] } = await tx.query(`UPDATE seller_orders SET status = 'completed', completed_at = $2, terminal_at = $2, version = version + 1
      WHERE id = $1 AND status = 'confirmed' RETURNING version`, [orderId, now]);
    const earned = await tx.query(`UPDATE payables SET status = 'earned', earned_at = $2, eligible_at = $2::timestamptz + interval '48 hours'
      WHERE seller_order_id = $1 AND status = 'pending'`, [orderId, now]);
    expect([order.version > 0, earned.rowCount]).toEqual([true, 1]);
    await tx.query(`INSERT INTO audit_events (actor_id, actor_kind, action, subject_type, subject_id, market_id, after, at)
      VALUES ($1, 'person', 'handoff.completed', 'seller_order', $2, $3, '{"method":"code"}', $4)`, [P.makerA, orderId, MARKET, now]);
    await tx.query(`INSERT INTO notifications (recipient_id, event_key, channel, kind, payload, created_at)
      SELECT person, $2, 'in_app', 'order.completed', $3, $4 FROM unnest($1::uuid[]) AS person`,
    [[P.buyer1, P.makerA], `order.completed:${orderId}`, JSON.stringify({ orderId }), now]);
  });
}

async function columnsOf(pool: Pool, tables: string[]) {
  const columns: Record<string, string[]> = {};
  for (const table of tables) {
    const { rows } = await pool.query<{ c: string }>(
      `SELECT column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY 1`, [table]);
    columns[table] = rows.map((r) => r.c);
  }
  return columns;
}

/** Every row of every table that existed before the upgrade, limited to the columns it had then, in a stable order. */
async function allRows(pool: Pool, columns: Record<string, string[]>) {
  const snapshot: Record<string, string[]> = {};
  for (const [table, names] of Object.entries(columns)) {
    const { rows } = await pool.query<{ row: string }>(
      `SELECT (SELECT jsonb_object_agg(key, value) FROM jsonb_each(to_jsonb(t)) WHERE key = ANY($1::text[]))::text AS row
       FROM ${table} t ORDER BY 1`, [names]);
    snapshot[table] = rows.map((r) => r.row);
  }
  return snapshot;
}

async function legacyReads(sb: Sandbox, orders: { id: string; customer: string; maker: string }[]) {
  const reads: Record<string, unknown> = {};
  const read = async (who: string | null, url: string) => {
    reads[`${who} ${url}`] = await expectStatus(api(sb, who, 'GET', url), 200);
  };
  for (const order of orders) {
    await read(order.customer, `/v1/orders/${order.id}`);
    await read(order.maker, `/v1/orders/${order.id}`);
  }
  for (const who of [P.buyer1, P.buyer2]) await read(who, '/v1/orders');
  for (const who of [P.makerA, P.makerB]) await read(who, '/v1/maker/orders');
  await read(P.makerA, `/v1/listings/${C.listings.maamoul}/stock`);
  await read(P.makerB, `/v1/listings/${C.listings.ghorayeba}/stock`);
  await read(null, `/v1/listings/${C.listings.maamoul}`);
  await read(null, `/v1/makers/${C.makers.a}/fulfillment`);
  return reads;
}

describe('P03-01 upgrade', () => {
  it('builds an empty database and applies each new migration once', async () => {
    await withOwnedDatabase(async (pool) => {
      const applied = await migrate(pool);
      expect(planned(applied)).toEqual(PLAN03); // each exactly once, in order
      expect([...applied].sort()).toEqual(await migrationFiles()); // and nothing is skipped or repeated
      expect(await migrate(pool)).toEqual([]);
      for (const table of TABLES) {
        const { rows: [found] } = await pool.query('SELECT to_regclass($1) IS NOT NULL AS exists', [`public.${table}`]);
        expect(found.exists, table).toBe(true);
      }
    });
  }, 120_000);

  it('upgrades a populated ready-order database from 026 without changing stock, terms, invoice or reads', async () => {
    await withOwnedDatabase(async (pool) => {
      await migrateTo026(pool);
      await withTx(pool, seedWorld);
      const sb = await createSandbox({ pool, clock: new FakeClock('2026-12-07T15:00:00.000Z') });
      try {
        await expectStatus(api(sb, P.makerA, 'PUT', '/v1/maker/fulfillment', {
          enabled: true, listingIds: [C.listings.maamoul], postalCodes: ['21236'], feeMinor: 450, etaMinutes: 45,
        }), 200);
        await setupPayment(sb, P.buyer1);
        await setupPayment(sb, P.buyer2);

        const completed = await placeConfirmedOrder(sb, P.buyer1, maamoul);
        await handOverBeforePlan03(sb, completed);
        const confirmed = await placeConfirmedOrder(sb, P.buyer2, ghorayeba);
        const delivery = await placeDeliveryOrder(sb);
        await departBeforePlan03(sb, delivery);
        const pendingCheckout = await expectStatus(checkoutOne(sb, P.buyer1, ghorayeba), 201);
        const pending = pendingCheckout.orders[0].sellerOrderId as string;
        await releaseToMaker(sb);

        const orders = [
          { id: completed, customer: P.buyer1, maker: P.makerA },
          { id: confirmed, customer: P.buyer2, maker: P.makerB },
          { id: delivery, customer: P.buyer2, maker: P.makerA },
          { id: pending, customer: P.buyer1, maker: P.makerB },
        ];
        const { rows } = await pool.query<{ t: string }>(
          `SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' AND tablename NOT IN ('schema_migrations', 'spatial_ref_sys') ORDER BY 1`,
        );
        const legacyColumns = await columnsOf(pool, rows.map((r) => r.t));
        const rowsBefore = await allRows(pool, legacyColumns);
        for (const table of ['handoffs', 'stock_movements', 'maker_delivery_settings', 'item_snapshots']) {
          expect(rowsBefore[table].length, table).toBeGreaterThan(0);
        }
        const readsBefore = await legacyReads(sb, orders);

        const applied = await migrate(pool);
        expect(planned(applied)).toEqual(PLAN03); // each exactly once, in order
        expect([...applied].sort()).toEqual((await migrationFiles()).filter((f) => f >= '027')); // everything after 026
        expect(await migrate(pool)).toEqual([]);

        expect(await allRows(pool, legacyColumns)).toEqual(rowsBefore);
        expect((await pool.query('SELECT count(*)::int AS n FROM stock_movements WHERE revision_id IS NOT NULL')).rows[0].n).toBe(0);
        expect(await legacyReads(sb, orders)).toStrictEqual(readsBefore);
        // Historical orders get no invented associations.
        for (const table of TABLES) {
          expect((await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, table).toBe(0);
        }

        // A reader that ignores the new history keeps returning the same projection after history is written.
        const order = (await pool.query('SELECT * FROM seller_orders WHERE id = $1', [completed])).rows[0];
        await withTx(pool, async (tx) => {
          const db = tx as unknown as Pool;
          await insert(db, 'order_invoices', invoiceOne(order));
          await insert(db, 'order_agreements', { ...partyOf(order), active_invoice_version: 1, created_at: AT, updated_at: AT });
        });
        expect(await legacyReads(sb, orders)).toStrictEqual(readsBefore);
        // Legacy writers still work on the upgraded schema.
        await placeConfirmedOrder(sb, P.buyer1, {
          makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120,
        });
        // Orders confirmed before the upgrade can still be handed over. Each gets its missing first attempt then, and the one that
        // left before departures were recorded has none to name.
        for (const [id, maker] of [[confirmed, P.makerB], [delivery, P.makerA]]) {
          const code = await expectStatus(api(sb, P.buyer2, 'GET', `/v1/orders/${id}/handoff-code`), 200);
          expect((await expectStatus(api(sb, maker, 'POST', `/v1/orders/${id}/handoffs/code`, { code: code.code }), 200)).status).toBe('completed');
        }
        expect((await pool.query('SELECT seller_order_id, sequence, departure_id, result FROM handoff_attempts')).rows).toEqual(expect.arrayContaining(
          [confirmed, delivery].map((id) => ({ seller_order_id: id, sequence: 1, departure_id: null, result: 'completed' }))));
      } finally {
        await sb.app.close();
      }
    });
  }, 180_000);

  it('rolls back a failed migration as a whole and accepts a forward repair', async () => {
    await withOwnedDatabase(async (pool) => {
      await migrateTo026(pool);
      // Collides with a table that 029 creates late in the file, after it has already changed other things.
      await pool.query('CREATE TABLE redelivery_votes (obstacle int)');
      await expect(migrate(pool)).rejects.toThrow('Migration 029_fulfillment_proof.sql failed');
      const applied = (await pool.query(`SELECT id FROM schema_migrations WHERE id >= '027' ORDER BY id`)).rows.map((r) => r.id);
      expect(applied).toEqual(['027_dated.sql', '028_agreements.sql']);
      for (const table of ['delivery_zones', 'window_proposals', 'handoff_attempts']) {
        expect((await pool.query('SELECT to_regclass($1) AS found', [`public.${table}`])).rows[0].found, table).toBeNull();
      }
      const methods = async () => (await pool.query(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'handoffs_method_check'`)).rows[0].d;
      expect(await methods()).not.toContain('door_photo');

      await pool.query('DROP TABLE redelivery_votes');
      expect(await migrate(pool)).toEqual((await migrationFiles()).filter((f) => f > '028_agreements.sql'));
      expect(await methods()).toContain('door_photo');
    });
  }, 120_000);
});

// P03-12 (decision 2). The number 044 was reserved before 045 was merged, so a database can have 045 first.
describe('044: when a preorder policy was really recorded', () => {
  const FILE = '044_cancellation.sql';

  it('first limits the wait for its lock to five seconds, as the other migrations do', async () => {
    const statements = (await readFile(path.join(migrationsDir, FILE), 'utf8')).split(/\r?\n/).filter((line) => line.trim() && !line.startsWith('--'));
    expect(statements[0]).toBe("SET LOCAL lock_timeout = '5s';");
  });
  const policy = (version: number, day: string, over: Row = {}): Row => ({ market_id: MARKET, version, effective_at: `2026-01-${day}T00:00:00Z`, manual_response_minutes: 120,
    reply_close_margin_minutes: 10, payment_cutoff: 'latest_preparation_start', max_unpaid_total: 3, max_unpaid_per_maker: 2, author_id: P.founderA, reason: 'SANDBOX FIXTURE',
    created_at: `2026-01-${day}T00:00:00Z`, ...over });
  const schemaOf = async (pool: Pool) => ({
    columns: (await pool.query(`SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 2`)).rows,
    constraints: (await pool.query(`SELECT conrelid::regclass::text AS t, conname, pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2`)).rows,
    triggers: (await pool.query('SELECT pg_get_triggerdef(oid) AS d FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1')).rows,
    functions: (await pool.query(`SELECT p.proname, pg_get_functiondef(p.oid) AS d FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
      WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f' AND l.lanname IN ('sql', 'plpgsql') ORDER BY 1, 2`)).rows,
    indexes: (await pool.query(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1`)).rows,
  });
  /** Every file but this one, the policy of before it, then this one the way the runner applies it.. */
  async function upgraded(pool: Pool, laterFiles: 'before' | 'after') {
    await pool.query('CREATE TABLE schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    for (const file of (await migrationFiles()).filter((f) => f < FILE || (f > FILE && laterFiles === 'before'))) {
      const sql = await readFile(path.join(migrationsDir, file), 'utf8');
      await withTx(pool, async (tx) => { await tx.query(sql); await tx.query('INSERT INTO schema_migrations (id) VALUES ($1)', [file]); });
    }
    await withTx(pool, seedWorld);
    const old = await insert(pool, 'preorder_policies', policy(1, '01'));
    const applied = await migrate(pool);
    expect(applied[0]).toBe(FILE);
    expect(await migrate(pool)).toEqual([]);
    return { old, applied };
  }

  it('is the same whether 045 was there first or not, and invents no time for a policy that existed', async () => {
    const schemas: unknown[] = [];
    for (const laterFiles of ['before', 'after'] as const) {
      await withOwnedDatabase(async (pool) => {
        const { old, applied } = await upgraded(pool, laterFiles);
        expect(applied).toEqual((await migrationFiles()).filter((f) => f === FILE || (f > FILE && laterFiles === 'after')));
        expect((await pool.query('SELECT * FROM preorder_policies')).rows).toEqual([{ ...old, recorded_at: null }]); // unknown stays unknown
        // Entered today and dated in January: accepted as before, and the database says when.
        const [{ now: before }] = (await pool.query('SELECT clock_timestamp() AS now')).rows;
        const late = await insert(pool, 'preorder_policies', policy(2, '02', { recorded_at: '2026-01-02T00:00:00Z' }));
        const none = await insert(pool, 'preorder_policies', policy(3, '03', { recorded_at: null }));
        for (const row of [late, none]) expect(+row.recorded_at).toBeGreaterThanOrEqual(+before);
        await refused(pool.query('UPDATE preorder_policies SET recorded_at = created_at'), 'append-only');
        schemas.push(await schemaOf(pool));
      });
    }
    expect(schemas[0]).toEqual(schemas[1]);
  }, 180_000);
});

function makerPersonOf(order: Row): string {
  return order.maker_id === C.makers.a ? P.makerA : P.makerB;
}

function partyOf(order: Row): Row {
  return { seller_order_id: order.id, maker_id: order.maker_id, market_id: order.market_id, customer_id: order.customer_id };
}

function invoiceOne(order: Row): Row {
  return {
    ...partyOf(order), version: 1, lines: JSON.stringify([{ note: 'synthetic' }]), currency: order.currency,
    net_product_minor: order.net_product_minor, service_fee_minor: order.service_fee_minor,
    delivery_minor: order.delivery_minor, tax_minor: order.tax_minor, total_minor: order.total_minor,
    delta_minor: 0, issued_at: AT, created_at: AT,
  };
}

describe('P03-01 constraints', () => {
  let sb: Sandbox;
  let db: Pool;
  let orderA: Row; // maker A, buyer one, confirmed
  let orderB: Row; // maker B, buyer two, confirmed
  let orderC: Row; // maker A, buyer two, confirmed; used by the money and stock cases
  let soldOption: Row; // a maamoul variant published before anyone bought that version

  beforeAll(async () => {
    ({ sb } = await freshWorld());
    db = sb.deps.pool;
    await setupPayment(sb, P.buyer1);
    await setupPayment(sb, P.buyer2);
    soldOption = await option({ listing_id: C.listings.maamoul, listing_version_id: C.versions.maamoul, option_key: 'large' });
    const load = async (id: string) => (await db.query('SELECT * FROM seller_orders WHERE id = $1', [id])).rows[0];
    orderA = await load(await placeConfirmedOrder(sb, P.buyer1, maamoul));
    orderB = await load(await placeConfirmedOrder(sb, P.buyer2, ghorayeba));
    orderC = await load(await placeConfirmedOrder(sb, P.buyer2, maamoul));
  }, 120_000);

  afterAll(async () => {
    await sb?.app.close();
  });

  const makerA = () => ({ maker_id: C.makers.a, market_id: MARKET });
  const makerB = () => ({ maker_id: C.makers.b, market_id: MARKET });
  const by = (person: string) => ({ actor_id: person, created_at: AT });

  const slot = (over: Row = {}) => insert(db, 'capacity_slots', {
    ...makerA(), resource: `oven-${randomUUID()}`, starts_at: at(0), ends_at: at(2), limit_units: 4,
    created_at: AT, updated_at: AT, ...over,
  });

  /** A writer moves the hold and the slot counter in one transaction. */
  const reserve = (table: 'slot_holds' | 'revision_holds', values: Row): Promise<Row> => withTx(db, async (tx) => {
    const client = tx as unknown as Pool;
    const hold = await insert(client, table, values);
    await client.query('UPDATE capacity_slots SET held = held + $2 WHERE id = $1', [hold.slot_id, hold.units]);
    return hold;
  });

  const option = (over: Row = {}) => insert(db, 'listing_options', {
    listing_id: C.listings.brownies, listing_version_id: C.versions.brownies, ...makerA(), option_key: `size-${randomUUID()}`,
    label: 'Large', price_minor: 2200, currency: 'USD', disclosure_version: 1, work_units: 1, methods: ['pickup'],
    order_types: ['preorder'], ...by(P.makerA), ...over,
  });

  async function inquiry(over: Row = {}) {
    return insert(db, 'inquiries', {
      ...makerA(), customer_id: P.buyer1, occasion: 'birthday', portions: 12, reply_due_at: at(12), ...by(P.buyer1), ...over,
    });
  }

  const quoteValues = (row: Row, over: Row = {}): Row => ({
    inquiry_id: row.id, version: 1, maker_id: row.maker_id, market_id: row.market_id, customer_id: row.customer_id,
    scope: { note: 'synthetic' }, line_count: 1, handoff: 'pickup', currency: 'USD', product_minor: 2000, service_fee_minor: 120,
    delivery_minor: 500, tax_minor: 0, total_minor: 2620, terms_digest: DIGEST, policy_version: 'sandbox-fixture-v1',
    deadline_at: at(20), expires_at: at(24), ...by(P.makerA), ...over,
  });

  const lineValues = (quote: Row, over: Row = {}): Row => ({
    quote_version_id: quote.id, line_no: 1, maker_id: quote.maker_id, market_id: quote.market_id,
    listing_id: C.listings.maamoul, listing_version_id: C.versions.maamoul, quantity: 1, ...by(P.makerA), ...over,
  });

  /** A quote and its single line are published in one transaction. */
  function quote(row: Row, over: Row = {}, line: Row = {}): Promise<Row> {
    return withTx(db, async (tx) => {
      const client = tx as unknown as Pool;
      const created = await insert(client, 'quote_versions', quoteValues(row, over));
      await insert(client, 'quote_lines', lineValues(created, line));
      return created;
    });
  }

  const revision = (order: Row, over: Row = {}) => insert(db, 'order_revisions', {
    ...partyOf(order), version: 2, base_version: 1, base_agreement: { invoice: 1 }, proposed_snapshot: { portions: 12 },
    currency: order.currency, delta_minor: 300, terms_digest: DIGEST, policy_version: 'sandbox-fixture-v1',
    deadline_at: at(2), state: 'proposed', ...by(makerPersonOf(order)), ...over,
  });

  /** The order's first invoice, inserted if an earlier case has not already done so. */
  async function firstInvoice(order: Row): Promise<Row> {
    const { rows: [existing] } = await db.query('SELECT * FROM order_invoices WHERE seller_order_id = $1 AND version = 1', [order.id]);
    return existing ?? insert(db, 'order_invoices', invoiceOne(order));
  }

  const vote = (rev: Row, party: 'customer' | 'maker', actor: string, over: Row = {}) => insert(db, 'revision_votes', {
    revision_id: rev.id, seller_order_id: rev.seller_order_id, market_id: rev.market_id, party, decision: 'approve',
    terms_digest: rev.terms_digest, decided_at: AT, ...by(actor), ...over,
  });

  const settlement = (rev: Row, over: Row = {}) => insert(db, 'revision_settlements', {
    revision_id: rev.id, seller_order_id: rev.seller_order_id, market_id: rev.market_id, currency: rev.currency,
    amount_minor: rev.delta_minor, operation_key: `revision:${rev.id}`, state: 'pending', created_at: AT, updated_at: AT, ...over,
  });

  it('refuses invalid times, overcommitted or negative capacity and duplicate or overlapping buckets', async () => {
    await refused(slot({ ends_at: at(0) }), 'capacity_slots_time_range');
    await refused(slot({ limit_units: -1 }), 'capacity_slots_limit_units_check');
    await refused(slot({ held: -1 }), 'capacity_slots_held_check');
    await refused(slot({ committed: -1 }), 'capacity_slots_committed_check');
    await refused(slot({ held: 3, committed: 2 }), 'capacity_slots_not_overcommitted');
    await refused(slot({ held: 1 }), 'do not match its holds');
    const kept = await slot({ resource: 'oven' });
    await refused(db.query('UPDATE capacity_slots SET held = 5 WHERE id = $1', [kept.id]), 'capacity_slots_not_overcommitted');
    await refused(db.query('UPDATE capacity_slots SET committed = 1 WHERE id = $1', [kept.id]), 'do not match its holds');
    await refused(slot({ resource: 'oven', ends_at: at(3) }), 'capacity_slots_');
    await refused(slot({ resource: 'oven', starts_at: at(1), ends_at: at(3) }), 'capacity_slots_no_overlap');
    await slot({ resource: 'oven', starts_at: at(2), ends_at: at(4) }); // adjacent is allowed
    await slot({ resource: 'oven', ...makerB() }); // another maker's oven is a different resource
    await refused(slot({ maker_id: C.makers.a, market_id: SANDBOX_IDS.markets.london }), 'capacity_slots_maker_scope');
  });

  it('keeps options, holds and order snapshots inside one maker and currency', async () => {
    const own = await option({ option_key: 'large' });
    await refused(option({ option_key: 'large' }), 'listing_options_key');
    await refused(option({ listing_id: C.listings.maamoul, listing_version_id: C.versions.maamoul }), 'already sold');
    await refused(option({ price_minor: -1 }), 'listing_options_price_minor_check');
    await refused(option({ currency: 'GBP' }), 'listing_options_currency');
    await refused(option({ ...makerB() }), 'listing_options_listing_scope');
    await refused(option({ listing_id: C.listings.maamoul }), 'listing_options_version_listing');
    await refused(db.query('UPDATE listing_options SET price_minor = 1 WHERE id = $1', [own.id]), 'append-only');

    const { rows: [held] } = await db.query('SELECT id FROM reservations WHERE seller_order_id = $1', [orderA.id]);
    const slotA = await slot();
    const slotB = await slot(makerB());
    const hold = (over: Row = {}) => reserve('slot_holds', {
      slot_id: slotA.id, seller_order_id: orderA.id, ...makerA(), reservation_id: held.id, units: 1, state: 'held',
      expires_at: at(1), ...by(P.buyer1), ...over,
    });
    await refused(hold({ units: 0 }), 'slot_holds_units_check');
    await refused(hold({ slot_id: slotB.id }), 'slot_holds_slot_scope');
    await refused(hold({ seller_order_id: orderB.id, reservation_id: null }), 'slot_holds_order_scope');
    const { rows: [foreign] } = await db.query('SELECT id FROM reservations WHERE seller_order_id = $1', [orderB.id]);
    await refused(hold({ reservation_id: foreign.id }), 'slot_holds_reservation_scope');
    await refused(insert(db, 'slot_holds', {
      slot_id: slotA.id, seller_order_id: orderA.id, ...makerA(), units: 1, state: 'held', ...by(P.buyer1),
    }), 'do not match its holds');
    const first = await hold();
    await refused(db.query('UPDATE capacity_slots SET limit_units = 0 WHERE id = $1', [slotA.id]), 'capacity_slots_not_overcommitted');
    await refused(hold(), 'slot_holds_');
    await refused(db.query('UPDATE slot_holds SET units = 2 WHERE id = $1', [first.id]), 'immutable');
    await refused(db.query('DELETE FROM slot_holds WHERE id = $1', [first.id]), 'append-only');
    const release = (client: Pool) => client.query(`UPDATE slot_holds SET state = 'released', resolved_at = $2 WHERE id = $1`, [first.id, AT]);
    await refused(release(db), 'do not match its holds');
    await withTx(db, async (tx) => {
      await release(tx as unknown as Pool);
      await tx.query('UPDATE capacity_slots SET held = held - 1 WHERE id = $1', [slotA.id]);
    });
    await hold(); // a released hold does not block a later one, for example after a reschedule back

    const { rows: [line] } = await db.query('SELECT id FROM item_snapshots WHERE seller_order_id = $1', [orderA.id]);
    const pick = (over: Row = {}) => insert(db, 'order_line_options', {
      seller_order_id: orderA.id, line_id: line.id, listing_version_id: C.versions.maamoul, option_id: soldOption.id, ...makerA(),
      option_key: 'large', quantity: 1, unit_price_minor: 2200, currency: 'USD', work_units: 1, snapshot: { label: 'Large' },
      ...by(P.buyer1), ...over,
    });
    await refused(pick({ quantity: 0 }), 'order_line_options_quantity_check');
    await refused(pick({ currency: 'GBP' }), 'order_line_options_');
    await pick();
    await refused(pick(), 'order_line_options_choice');

    await refused(insert(db, 'order_schedule_terms', {
      seller_order_id: orderA.id, ...makerA(), slot_id: slotB.id, policy_version: 'sandbox-fixture-v1',
      receiving_starts_at: at(0), receiving_ends_at: at(1), snapshot: {}, created_at: AT,
    }), 'order_schedule_terms_slot_scope');
    const calendar = () => insert(db, 'maker_calendars', {
      ...makerA(), zone: 'America/New_York', weekly_hours: {}, date_overrides: JSON.stringify([]), lead_minutes: 60,
      updated_at: AT, ...by(P.makerA),
    });
    await calendar();
    await refused(calendar(), 'maker_calendars_one_per_maker');
  });

  it('keeps inquiries and quotes immutable, priced in the market currency and tied to one buyer and maker', async () => {
    const row = await inquiry();
    await refused(inquiry({ portions: 0 }), 'inquiries_portions_check');
    await refused(quote(row, { ...makerB(), actor_id: P.makerB }), 'quote_versions_inquiry_scope');
    await refused(quote(row, { customer_id: P.buyer2 }), 'quote_versions_inquiry_scope');
    await refused(quote(row, { actor_id: P.makerB }), 'publisher is not the maker');
    await refused(quote(row, { currency: 'GBP' }), 'quote_versions_market_currency');
    await refused(quote(row, { total_minor: 2619 }), 'quote_versions_total');
    await refused(quote(row, { expires_at: at(-1) }), 'quote_versions_expiry');
    await refused(quote(row, {}, { listing_id: C.listings.ghorayeba, listing_version_id: C.versions.ghorayeba }), 'quote_lines_listing_scope');
    await refused(quote(row, { line_count: 2 }), 'line count');
    await refused(insert(db, 'quote_versions', quoteValues(row)), 'line count');

    const published = await quote(row);
    await refused(quote(row), 'quote_versions_number');
    await refused(insert(db, 'quote_lines', lineValues(published, { line_no: 2 })), 'line count');
    await refused(db.query('UPDATE quote_versions SET product_minor = 1, total_minor = 621 WHERE id = $1', [published.id]), 'immutable');
    await refused(db.query('DELETE FROM quote_versions WHERE id = $1', [published.id]), 'append-only');
    await refused(db.query('UPDATE quote_versions SET allergy_snapshot = NULL WHERE id = $1', [published.id]), 'erased');
    const erase = 'UPDATE quote_versions SET allergy_snapshot = NULL, erased_at = $2 WHERE id = $1';
    await db.query(erase, [published.id, at(2)]);
    await refused(db.query(`UPDATE quote_versions SET allergy_snapshot = '{}', erased_at = NULL WHERE id = $1`, [published.id]), 'once');
    await refused(db.query('UPDATE inquiries SET current_quote_version = 9 WHERE id = $1', [row.id]), 'inquiries_current_quote');
    await db.query('UPDATE inquiries SET current_quote_version = 1, first_reply_at = $2 WHERE id = $1', [row.id, at(1)]);
    await refused(db.query('UPDATE inquiries SET first_reply_at = $2 WHERE id = $1', [row.id, at(2)]), 'once');
    await refused(db.query('UPDATE inquiries SET maker_id = $2 WHERE id = $1', [row.id, C.makers.b]), 'immutable');
    await refused(db.query('DELETE FROM inquiries WHERE id = $1', [(await inquiry()).id]), 'append-only');

    const consent = (over: Row = {}) => insert(db, 'quote_consents', {
      quote_version_id: published.id, customer_id: P.buyer1, market_id: MARKET, terms_digest: DIGEST, consented_at: AT,
      ...by(P.buyer1), ...over,
    });
    await refused(consent({ terms_digest: OTHER_DIGEST }), 'quote_consents_terms');
    await refused(consent({ customer_id: P.buyer2, actor_id: P.buyer2 }), 'quote_consents_customer');
    const agreed = await consent();
    await refused(consent(), 'quote_consents_one_per_customer');
    const sessions = (await db.query('SELECT id, customer_id FROM checkout_sessions')).rows;
    const mine = sessions.find((s) => s.customer_id === P.buyer1).id;
    const theirs = sessions.find((s) => s.customer_id === P.buyer2).id;
    const consume = (session: string) => db.query('UPDATE quote_consents SET consumed_session_id = $2, consumed_at = $3 WHERE id = $1', [agreed.id, session, AT]);
    await refused(consume(theirs), 'quote_consents_session');
    await consume(mine);
    await refused(db.query('UPDATE quote_consents SET consumed_session_id = NULL, consumed_at = NULL WHERE id = $1', [agreed.id]), 'once');
  });

  it('binds votes and settlement identity to one exact revision', async () => {
    const ask = (actor: string) => insert(db, 'order_change_requests', { ...partyOf(orderA), note: '12 portions', ...by(actor) });
    await refused(ask(P.makerB), 'not a party');
    await ask(P.buyer1);
    await ask(P.makerA);
    await refused(revision(orderA, { actor_id: P.buyer1 }), 'not the maker');
    await refused(revision(orderA, { maker_id: C.makers.b }), 'order_revisions_maker_scope');
    await refused(revision(orderA, { currency: 'GBP' }), 'order_revisions_order_currency');
    await refused(revision(orderA, { version: 1 }), 'order_revisions_');
    const first = await revision(orderA);
    await refused(revision(orderA), 'order_revisions_number');
    await refused(db.query('UPDATE order_revisions SET delta_minor = 0 WHERE id = $1', [first.id]), 'immutable');

    await refused(vote(first, 'customer', P.buyer1, { terms_digest: OTHER_DIGEST }), 'revision_votes_terms');
    await refused(vote(first, 'maker', P.makerB), 'not the maker');
    await refused(vote(first, 'customer', P.buyer2), 'not the customer');
    await vote(first, 'customer', P.buyer1);
    await refused(vote(first, 'customer', P.buyer1, { decision: 'reject' }), 'revision_votes_one_per_party');
    await vote(first, 'maker', P.makerA);

    const hold = (over: Row = {}) => insert(db, 'revision_holds', {
      revision_id: first.id, seller_order_id: orderA.id, ...makerA(), resource: 'stock', stock_item_id: STOCK_IDS.maamoul,
      units: 1, state: 'held', ...by(P.buyer1), ...over,
    });
    await refused(hold({ stock_item_id: STOCK_IDS.ghorayeba }), 'revision_holds_stock_scope');
    await refused(hold({ stock_item_id: null }), 'revision_holds_one_target');
    await hold();
    await refused(hold(), 'revision_holds_resource');
    const extra = await slot();
    const onSlot = { resource: `slot:${extra.id}`, stock_item_id: null, slot_id: extra.id };
    await refused(hold(onSlot), 'do not match its holds');
    await reserve('revision_holds', {
      revision_id: first.id, seller_order_id: orderA.id, ...makerA(), units: 2, state: 'held', ...by(P.buyer1), ...onSlot,
    });

    const second = await revision(orderA, { version: 3 });
    await db.query(`UPDATE order_revisions SET state = 'settling' WHERE id = $1`, [first.id]);
    await refused(db.query(`UPDATE order_revisions SET state = 'settling' WHERE id = $1`, [second.id]), 'order_revisions_one_settling');

    await refused(settlement(first, { amount_minor: 299 }), 'revision_settlements_revision_amount');
    await refused(settlement(first, { currency: 'GBP' }), 'revision_settlements_revision_amount');
    await refused(settlement(first, { state: 'succeeded' }), 'revision_settlements_settled_at');
    const settled = await settlement(first, { provider: 'fake', provider_account: 'acct', environment: 'test', provider_ref: 'pi_synthetic' });
    await refused(settlement(first, { operation_key: 'another' }), 'revision_settlements_one_per_revision');
    await refused(settlement(second, { operation_key: settled.operation_key }), 'revision_settlements_operation_key');
    await refused(settlement(second, { provider: 'fake', provider_account: 'acct', environment: 'test', provider_ref: 'pi_synthetic' }), 'revision_settlements_provider_ref');
    await db.query(`UPDATE revision_settlements SET provider_ref = 'pi_retried' WHERE id = $1`, [settled.id]);

    const { rows: [attempt] } = await db.query('SELECT id FROM payment_attempts WHERE seller_order_id = $1', [orderA.id]);
    const link = (over: Row) => insert(db, 'revision_settlement_links', {
      settlement_id: settled.id, seller_order_id: orderA.id, market_id: MARKET, currency: 'USD', created_at: AT, ...over,
    });
    await refused(link({}), 'revision_settlement_links_one_target');
    await refused(link({ payment_attempt_id: attempt.id }), 'original capture'); // taken before the revision existed

    const { rows: [order] } = await db.query('SELECT payment_operation_id FROM seller_orders WHERE id = $1', [orderA.id]);
    const newAttempt = (no: number, over: Row = {}) => insert(db, 'payment_attempts', {
      seller_order_id: orderA.id, attempt_no: no, operation_key: `topup:${first.id}:${no}`, provider: 'fake', provider_account: 'acct',
      environment: 'test', customer_ref: 'cus_synthetic', payment_method_ref: 'pm_synthetic', amount_minor: 300, currency: 'USD',
      status: 'succeeded', created_at: at(1), updated_at: at(1), ...over,
    });
    // Sharing the order's own payment operation marks the original charge, even within the same instant.
    const original = await newAttempt(2, { operation_id: order.payment_operation_id });
    await refused(link({ payment_attempt_id: original.id }), 'original capture');
    const foreign = await newAttempt(2, { seller_order_id: orderB.id, operation_key: `other:${first.id}` });
    await refused(link({ payment_attempt_id: foreign.id }), 'revision_settlement_links_attempt_scope');
    const topUp = await newAttempt(3, { amount_minor: 150 }); // half, so a second link is refused for reuse, not amount
    await link({ payment_attempt_id: topUp.id });
    await refused(link({ payment_attempt_id: topUp.id }), 'revision_settlement_links_attempt');

    // A reduction is settled by a refund reserved for it, not by an earlier remedy.
    const reduction = await revision(orderA, { version: 4, delta_minor: -100 });
    const lowered = await settlement(reduction);
    const reserved = (key: string, createdAt: string) => insert(db, 'refund_reservations', {
      remedy_key: key, seller_order_id: orderA.id, payment_attempt_id: attempt.id, amount_minor: 100, currency: 'USD',
      reason: 'synthetic reduction', created_at: createdAt,
    });
    const earlier = await reserved(`earlier:${reduction.id}`, at(-10_000));
    const current = await reserved(`revision:${reduction.id}`, at(1));
    const refund = (reservation: Row) => link({ settlement_id: lowered.id, refund_reservation_id: reservation.id });
    await refused(refund(earlier), 'older remedy');
    await refund(current);
  });

  it('keeps invoices immutable, chained and consistent with their revision and order', async () => {
    // orderB is untouched by the revision case above.
    await refused(insert(db, 'order_invoices', { ...invoiceOne(orderB), currency: 'GBP' }), 'order_invoices_order_currency');
    await refused(insert(db, 'order_invoices', { ...invoiceOne(orderB), maker_id: C.makers.a }), 'order_invoices_maker_scope');
    await refused(insert(db, 'order_invoices', { ...invoiceOne(orderB), total_minor: orderB.total_minor + 1 }), 'order_invoices_total');
    const one = await insert(db, 'order_invoices', invoiceOne(orderB));
    await refused(insert(db, 'order_invoices', invoiceOne(orderB)), 'order_invoices_number');
    await refused(db.query('UPDATE order_invoices SET total_minor = total_minor WHERE id = $1', [one.id]), 'append-only');
    await refused(db.query('DELETE FROM order_invoices WHERE id = $1', [one.id]), 'append-only');

    const change = await revision(orderB);
    const next = (over: Row = {}) => ({
      ...invoiceOne(orderB), version: 2, revision_id: change.id, previous_invoice_id: one.id, original_invoice_id: one.id,
      net_product_minor: orderB.net_product_minor + 300, total_minor: orderB.total_minor + 300,
      old_total_minor: orderB.total_minor, delta_minor: 300, ...over,
    });
    await refused(insert(db, 'order_invoices', next()), 'order_invoices_settlement'); // no settlement identity yet
    await settlement(change);
    await refused(insert(db, 'order_invoices', next({ previous_invoice_id: null })), 'order_invoices_chain');
    await refused(insert(db, 'order_invoices', next({ revision_id: null })), 'order_invoices_chain');
    await refused(insert(db, 'order_invoices', next({ version: 3 })), 'order_invoices_previous');
    await refused(insert(db, 'order_invoices', next({ old_total_minor: orderB.total_minor - 1, total_minor: orderB.total_minor + 299, net_product_minor: orderB.net_product_minor + 299 })), 'order_invoices_previous_total');
    await refused(insert(db, 'order_invoices', next({ delta_minor: 200, total_minor: orderB.total_minor + 200, net_product_minor: orderB.net_product_minor + 200 })), 'order_invoices_revision');
    await insert(db, 'order_invoices', next());
    await refused(insert(db, 'order_invoices', next({ version: 3, previous_invoice_id: one.id })), 'order_invoices_');

    await refused(insert(db, 'order_agreements', { ...partyOf(orderB), active_invoice_version: 9, created_at: AT, updated_at: AT }), 'order_agreements_active_invoice');
    await insert(db, 'order_agreements', { ...partyOf(orderB), active_invoice_version: 2, created_at: AT, updated_at: AT });
    await refused(insert(db, 'order_agreements', { ...partyOf(orderB), active_invoice_version: 1, created_at: AT, updated_at: AT }), 'order_agreements_one_per_order');
    await refused(db.query('UPDATE order_agreements SET active_invoice_version = 1 WHERE seller_order_id = $1', [orderB.id]), 'cannot go back');
  });

  it('keeps coverage, windows, departures and cancellation decisions versioned and owned', async () => {
    await db.query(`INSERT INTO maker_delivery_settings (maker_id, enabled, fee_minor, eta_minutes) VALUES ($1, true, 450, 45) ON CONFLICT DO NOTHING`, [C.makers.a]);
    const zone = (over: Row = {}) => insert(db, 'delivery_zones', {
      ...makerA(), revision: 1, dispatch_latitude: 39.4, dispatch_longitude: -76.45, diameter: 10, diameter_unit: 'mi',
      boundary_policy: 'sandbox-fixture-v1', ...by(P.makerA), ...over,
    });
    await refused(zone({ dispatch_latitude: null, dispatch_longitude: null }), 'delivery_zones_circle_needs_point');
    await refused(zone({ diameter: 0 }), 'delivery_zones_diameter_check');
    await refused(zone({ diameter: 'NaN' }), 'delivery_zones_diameter_check');
    await refused(zone({ dispatch_latitude: 91 }), 'delivery_zones_dispatch_latitude_check');
    await refused(zone(makerB()), 'delivery_zones_zip_policy');
    await zone();
    await refused(zone(), 'delivery_zones_');
    await refused(zone({ revision: 2 }), 'delivery_zones_one_current');
    await db.query('UPDATE delivery_zones SET superseded_at = $2 WHERE maker_id = $1', [C.makers.a, AT]);
    await zone({ revision: 2, diameter: null, diameter_unit: null, dispatch_latitude: null, dispatch_longitude: null });
    const erasePoint = (revision: number) => db.query(
      `UPDATE delivery_zones SET dispatch_latitude = NULL, dispatch_longitude = NULL, erased_at = $3 WHERE maker_id = $1 AND revision = $2`,
      [C.makers.a, revision, at(2)]);
    await refused(erasePoint(2), 'delivery_zones_erasure'); // the current zone is still in use
    await refused(db.query('UPDATE delivery_zones SET dispatch_latitude = NULL, dispatch_longitude = NULL WHERE maker_id = $1 AND revision = 1', [C.makers.a]), 'erased');
    await refused(db.query('UPDATE delivery_zones SET diameter = 99 WHERE maker_id = $1 AND revision = 1', [C.makers.a]), 'immutable');
    await erasePoint(1);
    await refused(db.query('UPDATE delivery_zones SET dispatch_latitude = 1, dispatch_longitude = 1 WHERE maker_id = $1 AND revision = 1', [C.makers.a]), 'erased');

    const terms = (over: Row = {}) => insert(db, 'delivery_terms', {
      ...partyOf(orderA), version: 1, zone_revision: 1, address, address_digest: DIGEST, currency: 'USD', fee_minor: 800,
      eta_starts_at: at(4), eta_ends_at: at(5), policy_version: 'sandbox-fixture-v1', ...by(P.buyer1), ...over,
    });
    await refused(terms({ eta_ends_at: at(4) }), 'delivery_terms_eta_range');
    await refused(terms({ fee_minor: -1 }), 'delivery_terms_fee_minor_check');
    await refused(terms({ currency: 'GBP' }), 'delivery_terms_order_currency');
    await refused(terms({ zone_revision: 7 }), 'delivery_terms_zone');
    const kept = await terms();
    await refused(terms(), 'delivery_terms_number');
    await refused(db.query('UPDATE delivery_terms SET fee_minor = 1 WHERE id = $1', [kept.id]), 'immutable');
    await refused(db.query('DELETE FROM delivery_terms WHERE id = $1', [kept.id]), 'append-only');
    await refused(db.query('UPDATE delivery_terms SET address = NULL WHERE id = $1', [kept.id]), 'erased');
    await db.query('UPDATE delivery_terms SET address = NULL, erased_at = $2 WHERE id = $1', [kept.id, at(2)]);

    const departure = (over: Row = {}) => insert(db, 'delivery_departures', {
      seller_order_id: orderA.id, ...makerA(), attempt: 1, departed_at: AT, ...by(P.makerA), ...over,
    });
    await refused(departure({ actor_id: P.makerB }), 'not the maker');
    const left = await departure();
    await refused(departure({ departed_at: at(1) }), 'delivery_departures_attempt');
    // Location evidence is optional and may be recorded as missing.
    const location = (over: Row) => insert(db, 'departure_locations', {
      departure_id: left.id, seller_order_id: orderA.id, market_id: MARKET, captured_at: AT, created_at: AT, ...over,
    });
    await refused(location({ market_id: SANDBOX_IDS.markets.london, missing_reason: 'no_signal' }), 'departure_locations_market');
    await location({ missing_reason: 'no_signal' });
    await refused(location({ captured_at: at(1), latitude: 39.4 }), 'departure_locations_point');
    const point = await location({ captured_at: at(2), latitude: 39.4, longitude: -76.45 });
    await refused(db.query('UPDATE departure_locations SET latitude = 0 WHERE id = $1', [point.id]), 'append-only');
    await db.query('DELETE FROM departure_locations WHERE id = $1', [point.id]); // retention purges stay possible

    const proposal = (over: Row = {}) => insert(db, 'window_proposals', {
      seller_order_id: orderA.id, ...makerA(), sequence: 1, old_starts_at: at(4), old_ends_at: at(5), starts_at: at(7),
      ends_at: at(8), expires_at: at(3), ...by(P.makerA), ...over,
    });
    await refused(proposal({ ends_at: at(7) }), 'window_proposals_time_range');
    await refused(proposal({ maker_id: C.makers.b }), 'window_proposals_maker_scope');
    const window = await proposal();
    await refused(proposal(), 'window_proposals_sequence');
    const respond = (over: Row = {}) => insert(db, 'window_responses', {
      proposal_id: window.id, seller_order_id: orderA.id, market_id: MARKET, customer_id: P.buyer1, decision: 'reject',
      decided_at: AT, ...by(P.buyer1), ...over,
    });
    await refused(respond({ customer_id: P.buyer2, actor_id: P.buyer2 }), 'window_responses_customer_scope');
    await refused(respond({ market_id: SANDBOX_IDS.markets.london }), 'window_responses_market');
    const refusal = await respond();
    await refused(respond({ decision: 'accept' }), 'window_responses_one_per_proposal');

    const invoice = await firstInvoice(orderA);
    await insert(db, 'order_agreements', { ...partyOf(orderA), active_invoice_version: 1, created_at: AT, updated_at: AT });
    const agreement = (assignments: string, values: unknown[]) =>
      db.query(`UPDATE order_agreements SET ${assignments} WHERE seller_order_id = $1`, [orderA.id, ...values]);
    await refused(agreement('current_window_id = $2', [randomUUID()]), 'order_agreements_');
    await refused(agreement('current_window_id = $2', [window.id]), 'order_agreements_accepted_window'); // it was rejected
    const unanswered = await proposal({ sequence: 2 });
    await refused(agreement('current_window_id = $2', [unanswered.id]), 'order_agreements_accepted_window');
    const accepted = await proposal({ sequence: 3 });
    await respond({ proposal_id: accepted.id, decision: 'accept' });
    await agreement(`current_window_id = $2, first_refusal_at = $3, reschedule_rule_version = 'fixture-v1'`, [accepted.id, AT]);
    await refused(agreement('first_refusal_at = $2', [at(1)]), 'once');
    await refused(agreement('first_refusal_at = NULL', []), 'once');
    await refused(agreement(`reschedule_rule_version = 'fixture-v2'`, []), 'once');

    const decision = (over: Row = {}) => insert(db, 'cancel_decisions', {
      ...partyOf(orderA), trigger_event_id: refusal.id, trigger_kind: 'window_refused', invoice_id: invoice.id,
      departure_id: left.id, refusal_response_id: refusal.id, decided_at: AT, policy_version: 'sandbox-fixture-v1',
      currency: 'USD', product_minor: 2000, service_fee_minor: 120, delivery_minor: 800, tax_minor: 0,
      refund_total_minor: 2920, created_at: AT, ...over,
    });
    await refused(decision({ refund_total_minor: 2919 }), 'cancel_decisions_total');
    await refused(decision({ product_minor: -1, refund_total_minor: 919 }), 'cancel_decisions_product_minor_check');
    await refused(decision({ invoice_id: (await firstInvoice(orderB)).id }), 'cancel_decisions_invoice');
    await decision();
    await refused(decision(), 'cancel_decisions_trigger');
  });

  it('keeps permissions, attempts, proof and redelivery consent from crossing attempts or parties', async () => {
    const permit = (over: Row = {}) => insert(db, 'door_permissions', {
      ...partyOf(orderB), destination_version: 1, granted_at: AT, ...by(P.buyer2), ...over,
    });
    await refused(permit({ customer_id: P.buyer1, actor_id: P.buyer1 }), 'door_permissions_customer_scope');
    const first = await permit();
    await refused(permit(), 'door_permissions_one_live');
    await db.query('UPDATE door_permissions SET revoked_at = $2 WHERE id = $1', [first.id, at(1)]);
    await refused(db.query('UPDATE door_permissions SET revoked_at = NULL WHERE id = $1', [first.id]), 'once');
    const permission = await permit();

    const attempt = (over: Row = {}) => insert(db, 'handoff_attempts', {
      seller_order_id: orderB.id, ...makerB(), sequence: 1, created_at: AT, updated_at: AT, ...over,
    });
    const one = await attempt({ door_permission_id: permission.id });
    await refused(attempt({ sequence: 2 }), 'handoff_attempts_one_open');
    await db.query(`UPDATE handoff_attempts SET result = 'failed', resolved_at = $2, site_note = 'side door' WHERE id = $1`, [one.id, AT]);
    const rewrite = (assignment: string, values: unknown[] = []) =>
      db.query(`UPDATE handoff_attempts SET ${assignment} WHERE id = $1`, [one.id, ...values]);
    await refused(rewrite('door_permission_id = NULL'), 'resolved attempt');
    await refused(rewrite('site_verified = false'), 'resolved attempt');
    await refused(rewrite(`reason = 'rewritten'`), 'resolved attempt');
    await refused(rewrite('eligible_at = $2', [at(3)]), 'resolved attempt');
    await refused(rewrite('agreed_starts_at = $2, agreed_ends_at = $3', [at(1), at(2)]), 'resolved attempt');
    await refused(rewrite(`site_note = 'rewritten'`), 'resolved attempt');
    await rewrite(`site_note = NULL, disposition = 'retained', updated_at = $2`, [at(1)]);
    await refused(attempt(), 'handoff_attempts_sequence');
    await refused(attempt({ sequence: 2, door_permission_id: permission.id }), 'handoff_attempts_permission_once');
    await refused(attempt({ sequence: 2, agreed_starts_at: at(1), agreed_ends_at: at(1) }), 'handoff_attempts_window_range');
    const two = await attempt({ sequence: 2 });
    await refused(db.query(`UPDATE handoff_attempts SET result = 'delivered', resolved_at = $2 WHERE id = $1`, [two.id, AT]), 'handoff_attempts_result_check');

    const media = randomUUID();
    const proof = (target: Row, over: Row = {}) => insert(db, 'handoff_proofs', {
      attempt_id: target.id, seller_order_id: target.seller_order_id, ...makerB(), media_id: media, purpose: 'door_photo',
      media_ref: `synthetic/${media}`, ...by(P.makerB), ...over,
    });
    const kept = await proof(one); // no location is required
    await refused(proof(one), 'handoff_proofs_media');
    await refused(proof(two), 'handoff_proofs_media_one_attempt');
    await refused(proof(two, { media_id: randomUUID(), seller_order_id: orderA.id, ...makerA() }), 'handoff_proofs_attempt_scope');
    await refused(db.query(`UPDATE handoff_proofs SET media_ref = 'other' WHERE id = $1`, [kept.id]), 'append-only');

    const event = (over: Row = {}) => insert(db, 'attempt_events', {
      attempt_id: one.id, seller_order_id: orderB.id, market_id: MARKET, kind: 'arrival', evidence_id: kept.id, occurred_at: AT,
      created_at: AT, ...over,
    });
    await refused(event({ market_id: SANDBOX_IDS.markets.london }), 'attempt_events_market');
    await event();
    await refused(event(), 'attempt_events_evidence');

    const offer = (over: Row = {}) => insert(db, 'redelivery_terms', {
      attempt_id: one.id, seller_order_id: orderB.id, ...makerB(), version: 1, currency: 'USD', fee_minor: 500,
      starts_at: at(24), ends_at: at(25), terms_digest: DIGEST, policy_version: 'sandbox-fixture-v1', ...by(P.makerB), ...over,
    });
    await offer();
    await refused(offer(), 'redelivery_terms_number');
    const agree = (over: Row = {}) => insert(db, 'redelivery_votes', {
      attempt_id: one.id, seller_order_id: orderB.id, market_id: MARKET, terms_version: 1, party: 'maker', decision: 'approve',
      decided_at: AT, ...by(P.makerB), ...over,
    });
    await refused(agree({ terms_version: 2 }), 'redelivery_votes_terms');
    await refused(agree({ actor_id: P.makerA }), 'not the maker');
    await refused(agree({ market_id: SANDBOX_IDS.markets.london }), 'redelivery_votes_market');
    await agree();
    await refused(agree({ decision: 'reject' }), 'redelivery_votes_one_per_party');

    const complete = (method: string) => db.query(
      'INSERT INTO handoffs (seller_order_id, method, actor_id, completed_at) VALUES ($1, $2, $3, $4)', [orderB.id, method, P.makerB, AT]);
    await refused(complete('teleport'), 'handoffs_method_check');
    await complete('door_photo');
    await refused(complete('code'), 'handoffs_pkey');
  });

  /** A proposed change on orderC with its settlement identity, and helpers for the money that may serve it. */
  async function change(delta: number) {
    const { rows: [{ next }] } = await db.query('SELECT COALESCE(max(version), 1) + 1 AS next FROM order_revisions WHERE seller_order_id = $1', [orderC.id]);
    const rev = await revision(orderC, { version: next, delta_minor: delta });
    return { rev, settlement: await settlement(rev) };
  }

  const capture = async () => (await db.query('SELECT * FROM payment_attempts WHERE seller_order_id = $1 AND attempt_no = 1', [orderC.id])).rows[0];

  async function charge(over: Row = {}): Promise<Row> {
    const { rows: [{ next }] } = await db.query('SELECT max(attempt_no) + 1 AS next FROM payment_attempts WHERE seller_order_id = $1', [orderC.id]);
    return insert(db, 'payment_attempts', {
      seller_order_id: orderC.id, attempt_no: next, operation_key: randomUUID(), provider: 'fake', provider_account: 'acct',
      environment: 'test', provider_object_id: `pi_${randomUUID()}`, customer_ref: 'cus_synthetic', payment_method_ref: 'pm_synthetic',
      amount_minor: 300, currency: 'USD', status: 'succeeded', created_at: at(1), updated_at: at(1), ...over,
    });
  }

  async function reservation(amount: number, attemptId?: string): Promise<Row> {
    return insert(db, 'refund_reservations', {
      remedy_key: randomUUID(), seller_order_id: orderC.id, payment_attempt_id: attemptId ?? (await capture()).id,
      amount_minor: amount, currency: 'USD', reason: 'synthetic', created_at: at(1),
    });
  }

  const link = (target: Row, over: Row) => insert(db, 'revision_settlement_links', {
    settlement_id: target.id, seller_order_id: orderC.id, market_id: MARKET, currency: 'USD', created_at: at(1), ...over,
  });

  const succeed = (target: Row, over: Row = {}) => {
    const values: Row = { state: 'succeeded', settled_at: at(2), ...over };
    const keys = Object.keys(values);
    return db.query(`UPDATE revision_settlements SET ${keys.map((key, i) => `${key} = $${i + 2}`).join(', ')} WHERE id = $1`,
      [target.id, ...keys.map((key) => values[key])]);
  };

  const providerOf = (attempt: Row) => ({
    provider: attempt.provider, provider_account: attempt.provider_account, environment: attempt.environment,
    provider_ref: attempt.provider_object_id,
  });

  it('lets a settlement succeed only on evidence that belongs to its revision', async () => {
    const original = await capture();
    const { rows: [sale] } = await db.query(`SELECT id FROM journals WHERE seller_order_id = $1 AND kind = 'capture'`, [orderC.id]);
    const up = await change(300);
    await refused(succeed(up.settlement, { journal_id: sale.id }), 'no evidence');
    await refused(succeed(up.settlement, providerOf(original)), 'no evidence');
    const { rows: [{ next }] } = await db.query('SELECT max(version) + 1 AS next FROM order_revisions WHERE seller_order_id = $1', [orderC.id]);
    const other = await revision(orderC, { version: next });
    await refused(settlement(other, { state: 'succeeded', settled_at: at(2), ...providerOf(original) }), 'no evidence');

    const topUp = await charge({ status: 'processing' });
    await link(up.settlement, { payment_attempt_id: topUp.id });
    await refused(succeed(up.settlement), 'no evidence'); // the money has not arrived
    await db.query(`UPDATE payment_attempts SET status = 'succeeded' WHERE id = $1`, [topUp.id]);
    await refused(succeed(up.settlement, providerOf(original)), 'does not belong');
    await refused(succeed(up.settlement, { journal_id: sale.id }), 'does not belong');
    await succeed(up.settlement, providerOf(topUp));
    await refused(db.query(`UPDATE revision_settlements SET provider_ref = 'pi_other' WHERE id = $1`, [up.settlement.id]), 'succeeded settlement');
    await refused(db.query(`UPDATE revision_settlements SET state = 'failed', settled_at = NULL WHERE id = $1`, [up.settlement.id]), 'succeeded settlement');
    await db.query(`UPDATE revision_settlements SET evidence = '{"note":"late"}' WHERE id = $1`, [up.settlement.id]);
    const late = await charge({ amount_minor: 1 });
    await refused(link(up.settlement, { payment_attempt_id: late.id }), 'already succeeded');

    const zero = await change(0);
    await refused(db.query(`UPDATE revision_settlements SET provider = 'fake' WHERE id = $1`, [zero.settlement.id]), 'zero_has_no_provider');
    await succeed(zero.settlement);

    const down = await change(-300);
    const reserved = await reservation(300);
    await link(down.settlement, { refund_reservation_id: reserved.id });
    await refused(succeed(down.settlement), 'no evidence'); // the refund has not settled
    await db.query('UPDATE refund_reservations SET settled_at = $2 WHERE id = $1', [reserved.id, at(2)]);
    await succeed(down.settlement);
  });

  it('keeps linked money within the settlement and each refund with one owner', async () => {
    const up = await change(300);
    const failed = await charge({ status: 'definite_failure' });
    await refused(link(up.settlement, { payment_attempt_id: failed.id }), 'failed attempt');
    const large = await charge({ amount_minor: 99999 });
    await refused(link(up.settlement, { payment_attempt_id: large.id }), 'exceeds');

    const down = await change(-300);
    await link(down.settlement, { refund_reservation_id: (await reservation(200)).id });
    await link(down.settlement, { refund_reservation_id: (await reservation(100)).id }); // card and credit can be two
    await refused(link(down.settlement, { refund_reservation_id: (await reservation(1)).id }), 'exceeds');

    const decision = (trigger = randomUUID()) => insert(db, 'cancel_decisions', {
      ...partyOf(orderC), trigger_event_id: trigger, trigger_kind: 'missing_item', decided_at: AT, policy_version: 'sandbox-fixture-v1',
      currency: 'USD', product_minor: 50, service_fee_minor: 0, delivery_minor: 0, tax_minor: 0, refund_total_minor: 50, created_at: AT,
    });
    const claim = (owner: Row, refund: Row) => insert(db, 'cancel_decision_refunds', {
      decision_id: owner.id, seller_order_id: orderC.id, market_id: MARKET, currency: 'USD', refund_reservation_id: refund.id, created_at: AT,
    });
    const other = await change(-300);
    const cancelled = await reservation(50);
    const first = await decision();
    await claim(first, cancelled);
    await refused(claim(await decision(), cancelled), 'cancel_decision_refunds_reservation');
    await refused(link(other.settlement, { refund_reservation_id: cancelled.id }), 'already claimed');
    const linked = await reservation(50);
    await link(other.settlement, { refund_reservation_id: linked.id });
    await refused(claim(first, linked), 'already claimed');
  });

  it('records compensation for a captured top-up even when the change never took effect', async () => {
    const up = await change(300);
    const topUp = await charge({ status: 'processing' });
    await link(up.settlement, { payment_attempt_id: topUp.id });
    const compensate = async (over: Row = {}) => insert(db, 'revision_settlement_compensations', {
      settlement_id: up.settlement.id, seller_order_id: orderC.id, market_id: MARKET, currency: 'USD',
      payment_attempt_id: topUp.id, created_at: at(2),
      refund_reservation_id: over.refund_reservation_id ?? (await reservation(300, topUp.id)).id, ...over,
    });
    await refused(compensate(), 'captured top-up');
    await db.query(`UPDATE payment_attempts SET status = 'succeeded' WHERE id = $1`, [topUp.id]);
    await db.query(`UPDATE revision_settlements SET state = 'unknown' WHERE id = $1`, [up.settlement.id]);
    const original = await capture();
    await refused(compensate({ payment_attempt_id: original.id, refund_reservation_id: (await reservation(10)).id }),
      'revision_settlement_compensations_topup');
    await refused(compensate({ refund_reservation_id: (await reservation(10)).id }), 'revision_settlement_compensations_refund');
    await refused(compensate({ refund_reservation_id: (await reservation(301, topUp.id)).id }), 'more than the top-up');
    const returned = await reservation(300, topUp.id);
    await compensate({ refund_reservation_id: returned.id });
    await refused(compensate(), 'revision_settlement_compensations_once');
    const other = await change(-300);
    await refused(link(other.settlement, { refund_reservation_id: returned.id }), 'already claimed');
  });

  const compensation = async (target: Row, topUp: Row, refund?: Row) => insert(db, 'revision_settlement_compensations', {
    settlement_id: target.id, seller_order_id: orderC.id, market_id: MARKET, currency: 'USD', payment_attempt_id: topUp.id,
    refund_reservation_id: (refund ?? await reservation(topUp.amount_minor, topUp.id)).id, created_at: at(2),
  });
  const setStatus = (attempt: Row, status: string) =>
    db.query('UPDATE payment_attempts SET status = $2 WHERE id = $1', [attempt.id, status]);

  /** Try one fails, try two replaces it and is captured, then try one turns out captured as well. */
  async function doubleCapture(target: Row) {
    const first = await charge({ status: 'processing' });
    await link(target, { payment_attempt_id: first.id });
    await setStatus(first, 'definite_failure');
    const second = await charge({ status: 'processing' });
    await link(target, { payment_attempt_id: second.id });
    await setStatus(second, 'succeeded');
    return { first, second };
  }

  it('does not count a compensated top-up as settlement evidence', async () => {
    const up = await change(300);
    const topUp = await charge();
    await link(up.settlement, { payment_attempt_id: topUp.id });
    await compensation(up.settlement, topUp);
    await refused(succeed(up.settlement), 'no evidence');
  });

  it('judges a settlement once, so a late duplicate capture cannot block it', async () => {
    const after = await change(300);
    const settled = await doubleCapture(after.settlement);
    await succeed(after.settlement, providerOf(settled.second));
    await setStatus(settled.first, 'succeeded');
    await db.query(`UPDATE revision_settlements SET evidence = '{"note":"late capture"}' WHERE id = $1`, [after.settlement.id]);
    await refused(db.query('UPDATE revision_settlements SET provider_ref = $2 WHERE id = $1',
      [after.settlement.id, settled.first.provider_object_id]), 'succeeded settlement');
    await refused(db.query('UPDATE revision_settlements SET journal_id = $2 WHERE id = $1', [after.settlement.id, randomUUID()]),
      'succeeded settlement');

    const before = await change(300);
    const pair = await doubleCapture(before.settlement);
    await setStatus(pair.first, 'succeeded');
    await refused(succeed(before.settlement, providerOf(pair.second)), 'no evidence'); // twice the amount is captured
    await compensation(before.settlement, pair.first);
    await refused(succeed(before.settlement, providerOf(pair.first)), 'does not belong'); // returned money
    await succeed(before.settlement, providerOf(pair.second));
  });

  it('keeps a refund owned by a missing-item remedy out of settlements and cancellations, and the reverse', async () => {
    const { rows: [line] } = await db.query('SELECT id FROM item_snapshots WHERE seller_order_id = $1', [orderC.id]);
    const owe = async (refund: Row) => {
      const sent = await insert(db, 'refunds', {
        id: randomUUID(), reservation_id: refund.id, attempt_no: 1, operation_key: randomUUID(), provider: 'fake',
        provider_account: 'acct', environment: 'test', status: 'due', created_at: at(1), updated_at: at(1),
      });
      return insert(db, 'owed_remedies', {
        remedy_key: randomUUID(), seller_order_id: orderC.id, line_id: line.id, kind: 'missing_item', amount_minor: refund.amount_minor,
        confirmed_by: P.makerA, reservation_id: refund.id, refund_id: sent.id, created_at: at(1),
      });
    };
    const cancel = async (refund: Row) => {
      const decision = await insert(db, 'cancel_decisions', {
        ...partyOf(orderC), trigger_event_id: randomUUID(), trigger_kind: 'missing_item', decided_at: AT,
        policy_version: 'sandbox-fixture-v1', currency: 'USD', product_minor: refund.amount_minor, service_fee_minor: 0,
        delivery_minor: 0, tax_minor: 0, refund_total_minor: refund.amount_minor, created_at: AT,
      });
      return insert(db, 'cancel_decision_refunds', {
        decision_id: decision.id, seller_order_id: orderC.id, market_id: MARKET, currency: 'USD',
        refund_reservation_id: refund.id, created_at: AT,
      });
    };

    // Claimed first by a settlement or a cancellation: a remedy cannot take it.
    const down = await change(-300);
    const linked = await reservation(100);
    await link(down.settlement, { refund_reservation_id: linked.id });
    await refused(owe(linked), 'already claimed');
    const cancelled = await reservation(100);
    await cancel(cancelled);
    await refused(owe(cancelled), 'already claimed');

    // Owned by a remedy: nothing else can take it.
    const up = await change(300);
    const topUp = await charge();
    await link(up.settlement, { payment_attempt_id: topUp.id });
    const owed = await reservation(100, topUp.id);
    await owe(owed);
    await refused(link(down.settlement, { refund_reservation_id: owed.id }), 'already claimed');
    await refused(cancel(owed), 'already claimed');
    await refused(compensation(up.settlement, topUp, owed), 'already claimed');
  });

  /**
   * Runs `attempt` inside the second connection's open transaction, commits the first only once the second is really waiting
   * on it, and reports how the second ended.
   */
  async function blockedThenCommit(first: Tx, second: Tx, attempt: () => Promise<unknown>): Promise<string> {
    let done = false;
    const outcome = attempt().then(() => second.query('COMMIT')).then(() => 'committed', async (e: Error) => {
      await second.query('ROLLBACK');
      return e.message;
    }).finally(() => { done = true; });
    for (let i = 0; i < 200 && !done; i++) {
      const { rows: [state] } = await db.query('SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1',
        [(second as unknown as { processID: number }).processID]);
      if (state?.wait_event_type === 'Lock') break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await first.query('COMMIT');
    return outcome;
  }

  it('does not let success and a compensation of the same top-up pass each other', async () => {
    const up = await change(300);
    const topUp = await charge();
    await link(up.settlement, { payment_attempt_id: topUp.id });
    const refund = await reservation(300, topUp.id);
    const first = await db.connect();
    const second = await db.connect();
    try {
      await first.query('BEGIN');
      await second.query('BEGIN');
      await first.query(
        `INSERT INTO revision_settlement_compensations (settlement_id, seller_order_id, market_id, currency, payment_attempt_id,
           refund_reservation_id, created_at) VALUES ($1, $2, $3, 'USD', $4, $5, $6)`,
        [up.settlement.id, orderC.id, MARKET, topUp.id, refund.id, at(2)]);
      const outcome = await blockedThenCommit(first, second, () => second.query(
        `UPDATE revision_settlements SET state = 'succeeded', settled_at = $2 WHERE id = $1`, [up.settlement.id, at(2)]));
      expect(outcome).toContain('no evidence');
    } finally {
      first.release();
      second.release();
    }
  });

  it('gives a refund to one owner when a settlement and a cancellation claim it at once', async () => {
    const down = await change(-300);
    const decision = await insert(db, 'cancel_decisions', {
      ...partyOf(orderC), trigger_event_id: randomUUID(), trigger_kind: 'missing_item', decided_at: AT,
      policy_version: 'sandbox-fixture-v1', currency: 'USD', product_minor: 10, service_fee_minor: 0, delivery_minor: 0,
      tax_minor: 0, refund_total_minor: 10, created_at: AT,
    });
    const first = await db.connect();
    const second = await db.connect();
    const settle = (client: typeof first, refund: Row) => client.query(
      `INSERT INTO revision_settlement_links (settlement_id, seller_order_id, market_id, currency, refund_reservation_id, created_at)
       VALUES ($1, $2, $3, 'USD', $4, $5)`, [down.settlement.id, orderC.id, MARKET, refund.id, at(1)]);
    const cancel = (client: typeof first, refund: Row) => client.query(
      `INSERT INTO cancel_decision_refunds (decision_id, seller_order_id, market_id, currency, refund_reservation_id, created_at)
       VALUES ($1, $2, $3, 'USD', $4, $5)`, [decision.id, orderC.id, MARKET, refund.id, AT]);
    try {
      for (const [winner, loser] of [[settle, cancel], [cancel, settle]]) {
        const refund = await reservation(10);
        await first.query('BEGIN');
        await second.query('BEGIN');
        await winner(first, refund);
        const outcome = await blockedThenCommit(first, second, () => loser(second, refund));
        expect(outcome).toContain('already claimed');
      }
    } finally {
      first.release();
      second.release();
    }
  });

  it('records stock movements for a change without touching the sale and disposition rows', async () => {
    const { rows: [sold] } = await db.query(
      `SELECT stock_item_id, quantity FROM stock_movements WHERE seller_order_id = $1 AND kind = 'sale_commit'`, [orderC.id]);
    const first = await change(300);
    const second = await change(300);
    const move = (kind: string, over: Row = {}) => insert(db, 'stock_movements', {
      stock_item_id: sold.stock_item_id, kind, quantity: 1, reason: 'change to the order', seller_order_id: orderC.id,
      revision_id: first.rev.id, at: AT, ...over,
    });
    await refused(move('revision_sale_commit', { revision_id: null }), 'stock_movements_revision_link');
    await refused(move('correction_add'), 'stock_movements_revision_link');
    await refused(move('revision_sale_commit', { seller_order_id: orderA.id }), 'stock_movements_revision_order');
    await refused(move('revision_sale_commit', { stock_item_id: STOCK_IDS.ghorayeba }), 'another maker');
    await move('revision_sale_commit');
    await refused(move('revision_sale_commit'), 'stock_movements_one_revision_sale');
    await move('revision_sale_commit', { revision_id: second.rev.id });
    await move('revision_return_to_stock');
    await refused(move('revision_waste'), 'stock_movements_one_revision_disposition');
    await move('revision_waste', { revision_id: second.rev.id });
    // The units the order still holds are disposed of through the existing row, with its existing conflict target.
    const dispose = () => db.query(
      `INSERT INTO stock_movements (stock_item_id, kind, quantity, reason, seller_order_id, at) VALUES ($1, 'waste', $2, 'failed handoff', $3, $4)
       ON CONFLICT (seller_order_id, stock_item_id) WHERE kind IN ('return_to_stock', 'waste') DO NOTHING`,
      [sold.stock_item_id, sold.quantity, orderC.id, AT]);
    expect((await dispose()).rowCount).toBe(1);
    expect((await dispose()).rowCount).toBe(0);
  });

  it('keeps a slot with live holds where it is', async () => {
    const target = await slot();
    const held = await reserve('slot_holds', {
      slot_id: target.id, seller_order_id: orderC.id, ...makerA(), units: 1, state: 'held', ...by(P.buyer2),
    });
    const change = (assignment: string, values: unknown[] = []) =>
      db.query(`UPDATE capacity_slots SET ${assignment} WHERE id = $1`, [target.id, ...values]);
    await refused(change(`resource = 'elsewhere'`), 'live holds');
    await refused(change('starts_at = $2, ends_at = $3', [at(48), at(50)]), 'live holds');
    await refused(change('ends_at = $2', [at(3)]), 'live holds');
    await refused(change('maker_id = $2', [C.makers.b]), 'live holds');
    await change('limit_units = 1, version = version + 1'); // lowering within what is free still works
    await withTx(db, async (tx) => {
      await tx.query(`UPDATE slot_holds SET state = 'released', resolved_at = $2 WHERE id = $1`, [held.id, AT]);
      await tx.query('UPDATE capacity_slots SET held = held - 1 WHERE id = $1', [target.id]);
    });
    await change('starts_at = $2, ends_at = $3', [at(48), at(50)]);
  });

  it('retires a slot for good, only when nothing but dead quotes refers to it, and lets nothing new refer to it (P03-FIX-2)', async () => {
    const retire = (id: string, when = AT) => db.query('UPDATE capacity_slots SET retired_at = $2, limit_units = 0 WHERE id = $1', [id, when]);
    const dead = await slot();
    const asked = await inquiry();
    await quote(asked, { slot_id: dead.id });
    await withTx(db, async (tx) => {
      await tx.query('UPDATE inquiries SET current_quote_version = 1 WHERE id = $1', [asked.id]);
    });
    await refused(retire(dead.id, at(23)), 'still in use'); // current until 24 hours after AT
    const room = db.query('UPDATE capacity_slots SET retired_at = $2 WHERE id = $1', [dead.id, at(24)]);
    await refused(room, 'capacity_slots_retired_empty');
    await retire(dead.id, at(24));
    for (const assignment of ['retired_at = NULL', 'limit_units = 4', 'version = version + 1']) {
      await refused(db.query(`UPDATE capacity_slots SET ${assignment} WHERE id = $1`, [dead.id]), 'is retired');
    }

    // Everything that can name a slot: refused on a retired one, and each alone keeps a slot from retiring.
    const { rows: [{ version }] } = await db.query('SELECT COALESCE(max(version), 1) + 1 AS version FROM order_revisions WHERE seller_order_id = $1', [orderC.id]);
    const change = await revision(orderC, { version });
    const attempt = await insert(db, 'handoff_attempts', { seller_order_id: orderC.id, ...makerA(), sequence: 90, result: 'failed', resolved_at: AT, created_at: AT, updated_at: AT });
    const names: Record<string, (slotId: string) => Promise<unknown>> = {
      slot_holds: (slot_id) => insert(db, 'slot_holds', { slot_id, seller_order_id: orderC.id, ...makerA(), units: 1, state: 'released', resolved_at: AT, ...by(P.buyer2) }),
      revision_holds: (slot_id) => insert(db, 'revision_holds', {
        slot_id, revision_id: change.id, seller_order_id: orderC.id, ...makerA(), resource: 'retiring', units: 1, state: 'released', resolved_at: AT, ...by(P.buyer2),
      }),
      order_schedule_terms: (slot_id) => insert(db, 'order_schedule_terms', { slot_id, seller_order_id: orderC.id, ...makerA(), policy_version: 'sandbox-fixture-v1', snapshot: {}, created_at: AT }),
      window_proposals: (slot_id) => insert(db, 'window_proposals', {
        slot_id, seller_order_id: orderC.id, ...makerA(), sequence: 90, old_starts_at: at(0), old_ends_at: at(1), starts_at: at(2), ends_at: at(3), expires_at: at(1), ...by(P.makerA),
      }),
      redelivery_terms: (slot_id) => insert(db, 'redelivery_terms', {
        slot_id, attempt_id: attempt.id, seller_order_id: orderC.id, ...makerA(), version: 1, currency: 'USD', fee_minor: 0, starts_at: at(2), ends_at: at(3), terms_digest: DIGEST,
        policy_version: 'sandbox-fixture-v1', ...by(P.makerA),
      }),
      quote_versions: async (slot_id) => {
        const row = await inquiry();
        await quote(row, { slot_id });
        await db.query('UPDATE inquiries SET current_quote_version = 1 WHERE id = $1', [row.id]);
      },
    };
    for (const [table, name] of Object.entries(names)) {
      await refused(name(dead.id), 'is retired');
      const used = await slot();
      await name(used.id);
      await refused(retire(used.id), 'still in use');
      expect((await db.query('SELECT retired_at FROM capacity_slots WHERE id = $1', [used.id])).rows[0].retired_at, table).toBeNull();
    }
  });

  it('makes a plain update that retires a slot wait for a new reference, and then refuses it (P03-FIX-2)', async () => {
    const used = await slot();
    const [holder, retiring] = [await db.connect(), await db.connect()];
    try {
      await holder.query('BEGIN');
      await insert(holder as unknown as Pool, 'slot_holds', {
        slot_id: used.id, seller_order_id: orderC.id, ...makerA(), units: 1, state: 'released', resolved_at: AT, ...by(P.buyer2),
      });
      const { rows: [{ pid }] } = await retiring.query('SELECT pg_backend_pid() AS pid');
      const update = refused(retiring.query('UPDATE capacity_slots SET retired_at = $2, limit_units = 0 WHERE id = $1', [used.id, AT]), 'still in use');
      await Promise.race([update, vi.waitFor(async () => {
        expect((await db.query('SELECT cardinality(pg_blocking_pids($1)) AS n', [pid])).rows[0].n).toBe(1);
      }, { timeout: 8000, interval: 10 })]);
      await holder.query('COMMIT');
      await update;
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      retiring.release();
    }
    expect((await db.query('SELECT retired_at FROM capacity_slots WHERE id = $1', [used.id])).rows[0].retired_at).toBeNull();
  });

  it('keeps slot counters right when two connections race', async () => {
    const first = await db.connect();
    const second = await db.connect();
    const holdOn = (client: typeof first, slotId: string, order: Row) => client.query(
      `INSERT INTO slot_holds (slot_id, seller_order_id, maker_id, market_id, units, state, actor_id, created_at)
       VALUES ($1, $2, $3, $4, 1, 'held', $5, $6) RETURNING id`, [slotId, order.id, C.makers.a, MARKET, order.customer_id, AT]);
    const count = (client: typeof first, slotId: string, delta: number) =>
      client.query('UPDATE capacity_slots SET held = held + $2 WHERE id = $1', [slotId, delta]);
    const race = async (limit: number) => {
      const target = await slot({ limit_units: limit });
      await first.query('BEGIN');
      await second.query('BEGIN');
      await holdOn(first, target.id, orderA);
      await holdOn(second, target.id, orderC);
      await count(first, target.id, 1);
      const waiting = count(second, target.id, 1).then(() => second.query('COMMIT')).then(() => 'committed', async (e) => {
        await second.query('ROLLBACK');
        return e.constraint as string;
      });
      await first.query('COMMIT');
      const outcome = await waiting;
      const { rows: [after] } = await db.query('SELECT held FROM capacity_slots WHERE id = $1', [target.id]);
      return { target, outcome, held: after.held };
    };
    try {
      expect(await race(1)).toMatchObject({ outcome: 'capacity_slots_not_overcommitted', held: 1 });
      const both = await race(2);
      expect(both).toMatchObject({ outcome: 'committed', held: 2 });
      // Releasing one hold twice at once would take two units off the counter.
      const { rows: [one] } = await db.query('SELECT id FROM slot_holds WHERE slot_id = $1 AND seller_order_id = $2', [both.target.id, orderA.id]);
      const release = (client: typeof first) =>
        client.query(`UPDATE slot_holds SET state = 'released', resolved_at = $2 WHERE id = $1`, [one.id, AT]);
      await first.query('BEGIN');
      await second.query('BEGIN');
      await release(first);
      await count(first, both.target.id, -1);
      const again = release(second).then(() => count(second, both.target.id, -1)).then(() => second.query('COMMIT'))
        .then(() => 'committed', async (e) => {
          await second.query('ROLLBACK');
          return e.message as string;
        });
      await first.query('COMMIT');
      expect(await again).toContain('do not match its holds');
      expect((await db.query('SELECT held FROM capacity_slots WHERE id = $1', [both.target.id])).rows[0].held).toBe(1);
    } finally {
      first.release();
      second.release();
    }
  });

  it('keeps one-time links one-time and finished states finished', async () => {
    const mine = await inquiry({ customer_id: orderB.customer_id, actor_id: orderB.customer_id, ...makerB() });
    const another = await inquiry({ customer_id: orderB.customer_id, actor_id: orderB.customer_id, ...makerB() });
    const convert = (row: Row) => db.query('UPDATE inquiries SET seller_order_id = $2 WHERE id = $1', [row.id, orderB.id]);
    await convert(mine);
    await refused(convert(another), 'inquiries_one_per_order');

    const orderThread = () => insert(db, 'order_threads', { ...partyOf(orderC), actor_id: orderC.customer_id, created_at: AT });
    const thread = await orderThread();
    await refused(orderThread(), 'order_threads_order');

    const caseOn = async (order: Row) => {
      const { rows: [line] } = await db.query('SELECT id FROM item_snapshots WHERE seller_order_id = $1', [order.id]);
      return insert(db, 'support_cases', {
        seller_order_id: order.id, issue: 'safety', line_ids: [line.id], policy_version: 'sandbox-fixture-v1', opened_at: AT, support_due_at: at(1),
      });
    };
    const { rows: [grant] } = await db.query(`SELECT id FROM role_grants WHERE person_id = $1 AND role = 'SUP'`, [P.support]);
    const look = async (order: Row) => insert(db, 'thread_support_reads', {
      thread_id: thread.id, market_id: MARKET, grant_id: grant.id, support_case_id: (await caseOn(order)).id, purpose: 'synthetic',
      read_at: AT, ...by(P.support),
    });
    await refused(look(orderB), 'another order');
    await look(orderC);

    const done = await change(100);
    const move = (state: string) => db.query('UPDATE order_revisions SET state = $2 WHERE id = $1', [done.rev.id, state]);
    await move('activated');
    await refused(move('settling'), 'final');
    await refused(move('proposed'), 'final');

    const departure = await insert(db, 'delivery_departures', {
      seller_order_id: orderC.id, ...makerA(), attempt: 1, departed_at: AT, ...by(P.makerA),
    });
    const attempt = (sequence: number) => insert(db, 'handoff_attempts', {
      seller_order_id: orderC.id, ...makerA(), sequence, departure_id: departure.id, result: 'failed', resolved_at: AT,
      created_at: AT, updated_at: AT,
    });
    await attempt(1);
    await refused(attempt(2), 'handoff_attempts_departure_once');
  });

  it('scopes threads, store copy, allergy sharing and disclosure reads to their parties', async () => {
    const row = await inquiry();
    const thread = (over: Row = {}) => insert(db, 'order_threads', {
      ...makerA(), customer_id: P.buyer1, inquiry_id: row.id, ...by(P.buyer1), ...over,
    });
    await refused(thread({ inquiry_id: null }), 'order_threads_has_parent');
    await refused(thread({ ...makerB() }), 'order_threads_inquiry_scope');
    await refused(thread({ inquiry_id: null, seller_order_id: orderB.id }), 'order_threads_');
    const open = await thread();
    await refused(thread(), 'order_threads_inquiry');

    const clientMessageId = randomUUID();
    const send = (over: Row = {}) => insert(db, 'thread_messages', {
      thread_id: open.id, market_id: MARKET, sender_id: P.buyer1, client_message_id: clientMessageId, body: 'Contact hidden',
      masked: true, created_at: AT, ...over,
    });
    await refused(send({ sender_id: P.buyer2 }), 'not a participant');
    const sent = await send();
    await refused(send(), 'thread_messages_client_id');
    await refused(db.query(`UPDATE thread_messages SET body = 'raw' WHERE id = $1`, [sent.id]), 'append-only');

    const { rows: [grant] } = await db.query(`SELECT id FROM role_grants WHERE person_id = $1 AND role = 'SUP'`, [P.support]);
    const look = (actor: string) => insert(db, 'thread_support_reads', {
      thread_id: open.id, market_id: MARKET, grant_id: grant.id, purpose: 'synthetic case review', read_at: AT, ...by(actor),
    });
    await refused(look(P.makerA), 'thread_support_reads_grant');
    const seen = await look(P.support);
    await refused(db.query('DELETE FROM thread_support_reads WHERE id = $1', [seen.id]), 'append-only');

    const copy = (over: Row = {}) => insert(db, 'store_copy', {
      ...makerA(), locale: 'ar', version: 1, content: { story: 'synthetic' }, ...by(P.makerA), ...over,
    });
    const draft = await copy();
    await refused(copy(), 'store_copy_number');
    const publish = () => insert(db, 'store_publications', {
      ...makerA(), locale: 'ar', published_version: 1, updated_at: AT, ...by(P.makerA),
    });
    await refused(publish(), 'not approved');
    const approve = (person: string) => db.query('UPDATE store_copy SET approved_by = $2, approved_at = $3 WHERE id = $1', [draft.id, person, AT]);
    await refused(approve(P.makerB), 'not the maker');
    await approve(P.makerA);
    await refused(db.query(`UPDATE store_copy SET content = '{}' WHERE id = $1`, [draft.id]), 'immutable');
    await publish();
    await refused(publish(), 'store_publications_one_per_locale');

    const preference = (over: Row = {}) => insert(db, 'allergy_preferences', {
      customer_id: P.buyer1, market_id: MARKET, version: 1, preferences: { avoid: ['sesame'] }, consented_at: AT, ...by(P.buyer1), ...over,
    });
    const saved = await preference();
    await refused(preference(), 'allergy_preferences_number');
    const share = (over: Row = {}) => insert(db, 'allergy_shares', {
      ...makerA(), customer_id: P.buyer1, inquiry_id: row.id, preference_version: 1, consented_at: AT, ...by(P.buyer1), ...over,
    });
    await refused(share({ ...makerB() }), 'allergy_shares_inquiry_scope');
    await refused(share({ inquiry_id: null }), 'allergy_shares_one_parent');
    await refused(share({ preference_version: 2 }), 'allergy_shares_preference');
    const shared = await share();
    await refused(share(), 'allergy_shares_one_live_inquiry');
    await db.query('UPDATE allergy_shares SET revoked_at = $2 WHERE id = $1', [shared.id, at(1)]);
    await refused(db.query('UPDATE allergy_shares SET revoked_at = NULL WHERE id = $1', [shared.id]), 'once');
    await refused(db.query(`UPDATE allergy_preferences SET preferences = '{"avoid":[]}' WHERE id = $1`, [saved.id]), 'erasure');
    await db.query('UPDATE allergy_preferences SET preferences = NULL, erased_at = $2 WHERE id = $1', [saved.id, at(2)]);

    const readOnce = (over: Row = {}) => insert(db, 'disclosure_reads', {
      market_id: MARKET, selection_digest: DIGEST, selection: { listingVersionId: C.versions.maamoul }, terms_digest: DIGEST,
      read_at: AT, ...by(P.buyer1), ...over,
    });
    await readOnce();
    await refused(readOnce(), 'disclosure_reads_once');
    await readOnce({ terms_digest: OTHER_DIGEST }); // changed disclosure needs a new acknowledgement
  });
});
