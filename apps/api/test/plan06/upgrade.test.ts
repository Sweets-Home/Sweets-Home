import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate';
import { createPool, withTx, type Pool, type Queryable } from '../../src/db/pool';
import { FakeClock } from '../../src/platform/clock';
import { api, createSandbox, placeConfirmedOrder, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS, seedWorld } from '../../src/sandbox/seed';
import { createRunDatabase, dropRunDatabase, retainRunDatabase } from '../helpers/run-db';
import { freshWorld } from '../helpers/sandbox';

const file = '039_subscription_records.sql';
const dir = fileURLToPath(new URL('../../src/db/migrations/', import.meta.url));
const P = SANDBOX_IDS.people;
const primary = CATALOG_IDS.makers.a;
const other = CATALOG_IDS.makers.b;
const scope = { maker_id: primary, market_id: SANDBOX_IDS.markets.pilot, currency: 'USD' };
const start = '2027-01-01T05:00:00Z';
const end = '2027-02-01T05:00:00Z';
const after = '2027-03-01T05:00:00Z';
const terms = { version: 'pilot-1', monthlyMinor: 2999, introductoryMinor: 1999 };
const outputTables = [
  'subscription_offers', 'subscription_publications', 'subscription_agreements', 'subscription_consents',
  'subscription_invoices', 'subscription_attempts', 'subscription_results', 'subscription_allocations',
  'subscription_periods', 'subscription_closures', 'subscription_events', 'subscription_exceptions',
];

async function owned(run: (db: Pool) => Promise<void>) {
  const owner = await createRunDatabase();
  const db = createPool(owner.url, 10);
  try {
    await run(db);
  } finally {
    await db.end();
    if (process.env.KEEP_TEST_DB === '1') await retainRunDatabase(owner.dbName, owner);
    else await dropRunDatabase(owner.dbName, owner);
  }
}

async function earlier(db: Pool) {
  await db.query('CREATE TABLE schema_migrations(id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  for (const name of (await readdir(dir)).filter(n => n.endsWith('.sql') && n < file).sort()) {
    const sql = await readFile(join(dir, name), 'utf8');
    await withTx(db, async tx => {
      await tx.query(sql);
      await tx.query('INSERT INTO schema_migrations(id) VALUES ($1)', [name]);
    });
  }
}

async function records(db: Pool, tables: string[]) {
  const results: Record<string, string[]> = {};
  for (const table of tables) {
    results[table] = (await db.query<{ row: string }>(
      `SELECT to_jsonb(t)::text AS row FROM ${table} t ORDER BY 1`)).rows.map(r => r.row);
  }
  return results;
}

async function schema(db: Pool) {
  return (await db.query(`
    SELECT table_name, column_name, data_type, is_nullable, column_default, generation_expression
    FROM information_schema.columns WHERE table_schema='public' AND table_name=ANY($1)
    ORDER BY table_name,ordinal_position`, [outputTables])).rows;
}

async function complete(sb: Sandbox, second = false) {
  const maker = second ? P.makerB : P.makerA;
  const buyer = second ? P.buyer2 : P.buyer1;
  await setupPayment(sb, buyer);
  const id = await placeConfirmedOrder(sb, buyer, {
    makerId: second ? other : primary, makerPersonId: maker,
    listingVersionId: second ? CATALOG_IDS.versions.ghorayeba : CATALOG_IDS.versions.brownies,
    expectedTotalMinor: second ? 1590 : 2120,
  });
  const receipt = await api(sb, buyer, 'GET', `/v1/orders/${id}/handoff-code`);
  expect(receipt.status).toBe(200);
  expect((await api(sb, maker, 'POST', `/v1/orders/${id}/handoffs/code`, { code: receipt.body.code })).status).toBe(200);
  const { rows } = await sb.deps.pool.query('SELECT id FROM payables WHERE seller_order_id=$1 AND status=$2', [id, 'earned']);
  return rows[0].id as string;
}

describe('P06-01 upgrade', () => {
  it('applies once to empty and populated databases with matching schema, preserving existing money and entitlements', async () => {
    await owned(async empty => {
      expect(await migrate(empty)).toContain(file);
      expect(await migrate(empty)).toEqual([]);
      const clean = await schema(empty);
      expect(new Set(clean.map(x => x.table_name))).toEqual(new Set(outputTables));
      await owned(async db => {
        await earlier(db);
        await withTx(db, seedWorld);
        const sb = await createSandbox({ pool: db, clock: new FakeClock('2026-12-07T15:00:00Z') });
        try {
          await complete(sb);
          await db.query(`INSERT INTO entitlement_facts
            (source,source_event_id,entitlement_ref,revision,maker_id,plan,effective_from,recorded_at)
            VALUES ('fixture','upgrade','historic',1,$1,'basic',$2,$2)`, [primary, start]);
          const tables = ['seller_orders','item_snapshots','payables','journals','postings','entitlement_facts'];
          const before = await records(db, tables);
          for (const t of tables) expect(before[t].length, t).toBeGreaterThan(0);
          const read = async () => (await api(sb, P.makerA, 'GET', '/v1/maker/statement')).body;
          const statement = await read();
          expect(await migrate(db)).toContain(file);
          expect(await migrate(db)).toEqual([]);
          expect(await records(db, tables)).toEqual(before);
          expect(await schema(db)).toEqual(clean);
          expect(await read()).toEqual(statement);
          for (const rows of Object.values(await records(db, outputTables))) expect(rows).toEqual([]);
        } finally {
          await sb.app.close();
        }
      });
    });
  }, 180_000);

  it('rolls back a failure near the end, preserves the old schema and resumes only unapplied work', async () => {
    await owned(async db => {
      await earlier(db);
      await db.query('CREATE TABLE subscription_exceptions(obstacle int)');
      await expect(migrate(db)).rejects.toThrow('Migration ' + file + ' failed');
      expect((await db.query('SELECT 1 FROM schema_migrations WHERE id=$1', [file])).rows).toEqual([]);
      expect((await schema(db)).map(x => x.column_name)).toEqual(['obstacle']);
      await db.query('ALTER TABLE subscription_exceptions RENAME TO synthetic_obstacle');
      expect((await migrate(db))[0]).toBe(file);
      expect(await migrate(db)).toEqual([]);
    });
  }, 120_000);
});

type Fields = Record<string, unknown>;
async function insert(db: Queryable, table: string, row: Fields) {
  const cols = Object.keys(row);
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map((_, i) => '$' + (i + 1)).join(',')}) RETURNING id`,
    Object.values(row));
  return rows[0].id;
}

const rejected = async (action: Promise<unknown>, code: string) => {
  await expect(action).rejects.toMatchObject({ code });
};

async function draft(db: Queryable, grant = false, changes: Fields = {}) {
  return insert(db, 'subscription_offers', {
    offer_ref: randomUUID(), version: 1, market_id: scope.market_id, maker_id: primary,
    currency: 'USD', kind: grant ? 'grant' : 'paid', terms, regular_minor: 2999,
    intro_minor: grant ? 0 : 1999, intro_months: grant ? 0 : 3, free_months: grant ? 1 : 0,
    opens_at: start, ends_at: after, author_id: P.founderA, reason: 'synthetic', ...changes,
  });
}

async function agreement(db: Queryable, grant = false) {
  const offer = await draft(db, grant);
  await insert(db, 'subscription_publications', {
    offer_id: offer, approver_id: P.founderB, approved_at: start, reason: 'sandbox approval',
  });
  return insert(db, 'subscription_agreements', {
    ...scope, offer_id: offer, kind: grant ? 'grant' : 'paid', actor_id: P.makerA,
    terms, locale: 'en', anchor_local: '2027-01-01 00:00', timezone: 'America/New_York', accepted_at: start,
  });
}

function invoice(db: Queryable, agreementId: string, overrides: Fields = {}) {
  return insert(db, 'subscription_invoices', {
    ...scope, agreement_id: agreementId, kind: 'renewal', amount_minor: 1999, terms,
    starts_at: end, ends_at: after, due_at: end, ...overrides,
  });
}

function consent(db: Queryable, agreementId: string, changes: Fields = {}) {
  return insert(db, 'subscription_consents', {
    agreement_id: agreementId, maker_id: primary, actor_id: P.makerA,
    version: 1, route: 'website', terms, effective_at: start, ...changes,
  });
}

function attempt(db: Queryable, invoiceId: string, consentId: string, changes: Fields = {}) {
  return insert(db, 'subscription_attempts', {
    invoice_id: invoiceId, consent_id: consentId, number: 1, route: 'website',
    amount_minor: 1999, currency: 'USD', request_ref: randomUUID(), started_at: end, ...changes,
  });
}

async function journal(db: Queryable, invoiceId: string, minor: number, earnings = false, credit = 'revenue:subscription') {
  const id = await insert(db, 'journals', {
    kind: 'subscription_collection', economic_event_key: 'subscription:' + invoiceId,
    currency: 'USD', posting_count: 2, posted_at: end,
  });
  await db.query(`INSERT INTO postings(journal_id,account,owner_id,amount_minor,currency)
    VALUES ($1,$2,$3,$4,'USD'),($1,$5,NULL,-$4,'USD')`,
  [id, earnings ? 'liability:maker_payable' : 'asset:processor_clearing', earnings ? primary : null, minor, credit]);
  return id;
}

function settle(db: Queryable, attemptId: string, journalId: string) {
  return insert(db, 'subscription_results', {
    attempt_id: attemptId, outcome: 'settled', journal_id: journalId, evidence_ref: randomUUID(), decided_at: end,
  });
}

function period(db: Queryable, invoiceId: string, result: string | null) {
  return insert(db, 'subscription_periods', { invoice_id: invoiceId, settlement_id: result });
}

async function scenario(run: (db: Pool, sb: Sandbox) => Promise<void>) {
  const { sb } = await freshWorld();
  try {
    await run(sb.deps.pool, sb);
  } finally {
    await sb.app.close();
  }
}

describe('P06-01 durable subscription constraints', () => {
  it('checks currency before publishing market offers and requires a distinct approver', () => scenario(async db => {
    await rejected(draft(db, false, { currency: 'GBP' }), '23514');
    await rejected(draft(db, true, { currency: 'GBP' }), '23514');
    const offer = await draft(db, false, { maker_id: null, market_id: null, currency: 'GBP' });
    await rejected(insert(db, 'subscription_publications', {
      offer_id: offer, approver_id: P.founderA, approved_at: start, reason: 'self',
    }), '23514');
  }));

  it('refuses unrelated revenue and tax postings even when the journal balances', () => scenario(async db => {
    const a = await agreement(db), id = await invoice(db, a);
    const claim = await attempt(db, id, await consent(db, a));
    for (const credit of ['revenue:commission', 'liability:tax_payable']) {
      await rejected(withTx(db, async tx => settle(tx, claim, await journal(tx, id, 1999, false, credit))), '23514');
    }
    expect((await db.query('SELECT count(*) AS n FROM subscription_results')).rows[0].n).toBe(0);
  }));

  it('requires the exact tax split in the immutable invoice snapshot', () => scenario(async db => {
    const a = await agreement(db), id = await invoice(db, a, { tax_minor: 99 });
    const claim = await attempt(db, id, await consent(db, a));
    const post = (tax: number) => withTx(db, async tx => {
      const j = await insert(tx, 'journals', {
        kind: 'subscription_collection', economic_event_key: 'subscription:' + id,
        currency: 'USD', posting_count: 3, posted_at: end,
      });
      await tx.query(`INSERT INTO postings(journal_id,account,amount_minor,currency)
        VALUES ($1,'asset:processor_clearing',1999,'USD'),($1,'revenue:subscription',$2,'USD'),
               ($1,'liability:tax_payable',$3,'USD')`, [j, tax - 1999, -tax]);
      return settle(tx, claim, j);
    });
    await rejected(post(98), '23514');
    await post(99);
  }));

  it('refuses a duplicate interval across subscriptions and retains the original terms', () => scenario(async db => {
    const a = await agreement(db), b = await agreement(db);
    const id = await invoice(db, a);
    await rejected(invoice(db, b), '23505');
    await rejected(invoice(db, b, { currency: 'GBP', starts_at: start, due_at: start }), '23503');
    await rejected(invoice(db, b, { maker_id: other }), '23503');
    await rejected(consent(db, a, { actor_id: P.founderA }), '23503');
    await rejected(consent(db, a, { version: 2 }), '23503');
    await rejected(db.query('UPDATE subscription_invoices SET amount_minor=1 WHERE id=$1', [id]), 'P0001');
    await rejected(db.query('DELETE FROM subscription_agreements WHERE id=$1', [a]), 'P0001');
  }));

  it('serializes competing collection claims and permits a retry only after a definitive failure', () => scenario(async db => {
    const a = await agreement(db), id = await invoice(db, a);
    const c = await consent(db, a);
    await rejected(attempt(db, id, c, { amount_minor: 1 }), '23503');
    await rejected(attempt(db, id, c, { route: 'earnings' }), '23503');
    await rejected(attempt(db, id, await consent(db, await agreement(db))), '23503');
    const claims = await Promise.allSettled([attempt(db, id, c), attempt(db, id, c)]);
    expect(claims.filter(r => r.status === 'rejected')).toMatchObject([{ reason: { code: '23505' } }]);
    const won = claims.find(r => r.status === 'fulfilled')!;
    if (won.status !== 'fulfilled') throw new Error('missing winning claim');
    const retry = () => attempt(db, id, c, { number: 2 });
    await rejected(retry(), '23503');
    await insert(db, 'subscription_results', {
      attempt_id: won.value, outcome: 'failed', evidence_ref: randomUUID(), decided_at: end,
    });
    const next = await retry();
    await rejected(withTx(db, async tx => settle(tx, next, await journal(tx, id, 1))), '23514');
    const [payment, posted] = await withTx(db, async tx => {
      const j = await journal(tx, id, 1999);
      return [await settle(tx, next, j), j];
    });
    await rejected(settle(db, next, posted), '23505');
    await rejected(attempt(db, id, c, { number: 3 }), '23503');
    await rejected(db.query('UPDATE subscription_results SET outcome=$1 WHERE id=$2', ['failed', payment]), 'P0001');
    await period(db, id, payment);
  }));

  it('keeps grants noncash and forbids overlapping paid access until a reviewed close', () => scenario(async db => {
    const grant = await agreement(db, true);
    const gift = await invoice(db, grant, { kind: 'grant', starts_at: start, ends_at: end, due_at: start, amount_minor: 0 });
    await rejected(attempt(db, gift, await consent(db, grant), { amount_minor: 0, started_at: start }), '23514');
    const given = await period(db, gift, null);
    const paid = await agreement(db);
    const middle = '2027-01-20T05:00:00Z';
    const id = await invoice(db, paid, { kind: 'first', starts_at: middle, due_at: middle });
    const charge = await attempt(db, id, await consent(db, paid));
    await rejected(period(db, id, null), '23514');
    const payment = await withTx(db, async tx => settle(tx, charge, await journal(tx, id, 1999)));
    await rejected(period(db, id, payment), '23P01');
    await rejected(db.query('UPDATE subscription_periods SET closed_at=$1 WHERE id=$2', [middle, given]), 'P0001');
    await insert(db, 'subscription_closures', {
      period_id: given, closed_at: middle, reviewer_id: P.founderB, reason: 'Reviewed early grant end', evidence_ref: randomUUID(),
    });
    await period(db, id, payment);
    expect((await db.query('SELECT ends_at,closed_at FROM subscription_periods WHERE id=$1', [given])).rows)
      .toEqual([{ ends_at: new Date(end), closed_at: new Date(middle) }]);
    expect((await db.query('SELECT count(*) AS n FROM subscription_results')).rows[0].n).toBe(1);
  }));

  it('requires exact matching allocations from the billed maker and currency', () => scenario(async (db, sb) => {
    const payable = await complete(sb), foreign = await complete(sb, true);
    const a = await agreement(db), id = await invoice(db, a, { amount_minor: 999 });
    const c = await consent(db, a, { route: 'earnings' });
    const claim = await attempt(db, id, c, { route: 'earnings', amount_minor: 999 });
    const allocate = (source: string, changes: Fields = {}) => withTx(db, async tx => {
      const result = await settle(tx, claim, await journal(tx, id, 999, true));
      await insert(tx, 'subscription_allocations', {
        settlement_id: result, payable_id: source, ...scope, amount_minor: 999, offset_minor: 0, ...changes,
      });
    });
    await rejected(allocate(foreign), '23514');
    await rejected(allocate(payable, { currency: 'GBP' }), '23503');
    await rejected(allocate(payable, { amount_minor: 998 }), '23514');
    await rejected(allocate(payable, { offset_minor: 1500 }), '23514');
    await allocate(payable);
    expect((await db.query('SELECT sum(amount_minor)::int AS value FROM subscription_allocations')).rows[0].value).toBe(999);
  }));

  it('deduplicates source events and records investigation history without changing the evidence', () => scenario(async db => {
    const id = await invoice(db, await agreement(db));
    const event = {
      invoice_id: id, source: 'fixture', event_ref: randomUUID(), kind: 'unknown', occurred_at: end, payload: { reason: 'timeout' },
    };
    const seen = await insert(db, 'subscription_events', event);
    await rejected(insert(db, 'subscription_events', event), '23505');
    const issue = await insert(db, 'subscription_exceptions', {
      event_id: seen, reason: 'await evidence', state: 'open', actor_id: P.founderB,
    });
    await rejected(db.query('DELETE FROM subscription_events WHERE id=$1', [seen]), 'P0001');
    await rejected(db.query('UPDATE subscription_exceptions SET reason=$1 WHERE id=$2', ['gone', issue]), 'P0001');
  }));
});
