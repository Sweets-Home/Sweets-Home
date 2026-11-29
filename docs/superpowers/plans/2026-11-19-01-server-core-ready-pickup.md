# Plan 01 — Server Core: Ready-Stock Pickup Slice

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the API, worker and database for one ready-stock pickup order, end to end in Stripe test mode. The order covers protected inventory, the five-minute buffer, maker acceptance, verified payment, retry and late-capture recovery, pickup code, a balanced ledger and maker payable, maker-cancel refund, reconciliation, operations controls and a restore drill.

**Architecture:** One TypeScript codebase in `apps/api` with two entrypoints: a Fastify HTTP API and a background worker. Both run against one PostgreSQL 16 database. Business rules live in modules (`identity`, `markets`, `catalog`, `inventory`, `orders`, `payments`, `ledger`, `handoff`, `reconciliation`, `operations`). Pure money arithmetic lives in `packages/domain`. Each state change is a single database transaction that takes row locks in a fixed order (order → payment attempt → reservations → stock items in ascending id). Provider calls run between transactions and use a stable operation key. Durable jobs (`jobs` table, `FOR UPDATE SKIP LOCKED` leases) carry timers and provider work.

**Tech Stack:** Node.js 24 LTS, TypeScript 5 (strict), npm workspaces, Fastify 5, node-postgres (`pg`), zod 3, jose (sandbox tokens), stripe-node (test mode only), Vitest, Docker (`postgis/postgis:16-3.4`), GitHub Actions.

**Spec:** `Online-Cook-Portal-Implementation-Specification-2.pdf` (pages cited as `p.N`). Planning baseline: `README.md`; ticket definitions: `first-30-days.md` (T01–T16); fixtures: `requirements-and-backlog.md` (F1–F10); contracts: `architecture-and-data.md` §4–§6. Roadmap: `docs/superpowers/plans/2026-11-19-00-roadmap.md`.

## Global Constraints

- Money is integer minor units. One currency per seller order. Never use floats for money (p.15, p.24).
- Customer service fee = **6%** (600 bps) of discounted product value. Marketplace commission in this slice = **16%** (1600 bps) on discounted product value. Commission and service fee exclude delivery and tax (p.15–16).
- Checkout total = net products + service fee + delivery + tax. Maker payable = net products − commission + delivery. Platform gross = service fee + commission (p.15).
- Rounding: round half up once per charge component. Shared totals are allocated by largest remainder, with ties broken by ascending immutable line ID (`architecture-and-data.md` §6).
- Submission holds stock and hides the request from the maker for **5 minutes**. Customer cancellation is free until confirmation (p.9).
- Manual ready-order response target = **30 minutes** from release (p.9).
- Maker acceptance triggers **full** payment. Confirmation requires verified payment success **and** a committed reservation (p.9).
- A verified definite failure starts a **separate 5-minute** retry window that keeps the hold. Retry count = **1** in sandbox (p.10, proposed).
- An unknown payment result blocks any new charge until reconciled. A success that arrives after capacity was released, or after the retry window ended, is refunded in full (p.10, DL-20).
- When the bank asks the customer to verify (`requires_action`), the order waits in `action_required` for the customer to finish on the same charge, inside a 5-minute window (DL-07).
- A customer cancel after acceptance but before any charge is sent closes the order at once (DL-21).
- Deadline rule: an action is eligible iff `now < deadline`, evaluated on the server while holding the row lock (p.10).
- No provider network call inside a database transaction (`architecture-and-data.md` §4).
- The server derives actor, role, price and status. It never accepts them from the client (p.24).
- Every write needs an `Idempotency-Key` header (8–200 chars). Same key + same body replays; same key + different body → `409 idempotency_key_reused`.
- Journals and postings are append-only. Corrections are new journals (p.15, p.24).
- Roles: `OWN, ADM, OPS, SUP, LEAD, COMP, FIN`. Roles held by one person count as one person (p.23).
- Synthetic people, addresses and money only. Stripe secret keys must start with `sk_test_` (p.1, README).
- Store instants as `timestamptz`. The pilot market timezone is `America/New_York` (p.24).
- Every proposed value used here is recorded in `docs/decision-log.md` with status `Proposed` until a founder approves it.

## File Structure

```
package.json                      npm workspaces root, shared scripts
tsconfig.base.json                strict TS settings shared by all packages
docker-compose.yml                PostgreSQL 16 + PostGIS 3.4 for dev and tests (each test run creates its own database)
.env.example / .gitignore
.github/workflows/ci.yml
docs/decision-log.md              proposed settings used as fixtures
docs/runbooks/sandbox.md          running API, worker, seed, Stripe CLI (Task 18)

packages/domain/src/
  money.ts          minor-unit guards, half-up division, basis points
  allocation.ts     largest-remainder allocation with ID tie-break
  pricing.ts        priceSellerOrder(): line + order totals
  deadlines.ts      isOpen(now, deadline), addMs()
  roles.ts          STAFF_ROLES, StaffRole
  authority.ts      manual refund and goodwill approval slots (Tasks 15, 15b)
  index.ts

apps/api/src/
  config.ts                     env parsing, live-key refusal
  policy.ts                     ORDER_POLICY, PAYMENT_POLICY, HANDOFF_POLICY constants
  server.ts                     buildServer(deps)
  routes.ts                     list of route modules
  main-api.ts / main-worker.ts  process entrypoints
  db/pool.ts, migrate.ts, migrate-cli.ts, migrations/*.sql
  platform/                     clock, errors, deps, idempotency, operations, audit, outbox, notifications, jobs, payment-factory
  http/                         auth (sandbox tokens), errors, command helpers, health
  jobs/registry.ts              job kind → handler map
  modules/identity/             actor loading, grants, routes
  modules/markets/              market config, pause/resume, routes
  modules/catalog/              makers, guidance, listings, readiness, routes
  modules/inventory/            stock, reservations, discovery, routes
  modules/orders/               checkout, order repo/view, lifecycle jobs, maker actions, routes
  modules/payments/             provider port, fake + Stripe adapters, attempts, refunds, events, routes
  modules/ledger/               journals, capture/reversal postings, payables, statement, routes
  modules/handoff/              pickup code, confirmations, review fallback, routes
  modules/reconciliation/       provider vs internal comparison, exceptions, routes
  modules/operations/           timeline, review inbox, approvals, owed refunds and goodwill (remedies), job requeue, queue health, routes
  ops/control-totals.ts         restore-drill comparison totals
  sandbox/seed.ts, driver.ts, seed-cli.ts, offset-clock.ts, scenarios.ts

apps/api/test/
  helpers/db.ts, setup.ts, sandbox.ts
  one test file per task area (named in each task)
```

Migrations (one per task that adds tables):
`001_extensions`, `002_platform`, `003_identity_markets`, `004_catalog`, `005_inventory`, `006_orders`, `007_ledger`, `008_payments`, `009_handoff`, `010_reconciliation`, `011_approvals`, `012_remedies`.

---

### Task 1: Workspace, database and CI foundation (T01)

> **R4 kickoff criteria (Codex, 29 November 2026).** Owner: Platform; reviewer: QA. **First action: keep automatic database sweeping off.** Nothing calls `sweepStaleRunDatabases` automatically: not `globalSetup`, not CI, and the `test:db:sweep` script only lists unless run with `--apply`. An automatic sweep may be switched on only after every proof below passes on PostgreSQL 16 and the human engineering owner signs off. Each proof is a test written first and run on PostgreSQL 16.
>
> | Proof | Expected |
> |---|---|
> | Runner A pauses after `CREATE DATABASE` and before stamping its marker (`RUN_DB_PAUSE_AFTER_CREATE=<file>`). Runner B runs `test:db:sweep --apply`, then its own setup, tests and teardown. A resumes | A's database and fixtures survive. B's sweep reports A as "marker missing or unreadable" and drops nothing |
> | A run database whose marker cannot be read (marker table dropped, or the role's access revoked) | Sweep, reset and teardown all leave it untouched |
> | A browser run started with an `E2E_RUN_ID` already used by another live run | `CREATE DATABASE` fails, or the ownership check refuses **before any migration or reset**. The other run's data is intact and the new run's teardown drops nothing |
> | An older run that is still active: expired by age, with a session connected | Sweep skips it ("active session"); the plain `DROP` would also fail rather than kill the session |
> | A retained run (`KEEP_TEST_DB=1`) | Never dropped |
> | Two consecutive resets of an owned run; a reset or drop attempted with another run's ID or token | Owned resets succeed and keep the marker; foreign attempts are refused (foundation tests) |


**Files:**
- Create: `package.json`, `tsconfig.base.json`, `.gitignore`, `.env.example`, `docker-compose.yml`
- Create: `apps/api/package.json`, `apps/api/tsconfig.json`, `apps/api/vitest.config.ts`
- Create: `apps/api/src/config.ts`, `apps/api/src/db/pool.ts`, `apps/api/src/db/migrate.ts`, `apps/api/src/db/migrate-cli.ts`, `apps/api/src/db/migrations/001_extensions.sql`, `apps/api/src/server.ts`, `apps/api/src/main-api.ts`
- Create: `apps/api/src/ops/truncate.ts` (the one ownership-checked reset), `apps/api/test/helpers/run-db.ts`, `global-db.ts`, `db.ts`, `setup.ts`, `apps/api/scripts/test-overlap.mjs`, `apps/api/scripts/sweep-test-dbs.ts`
- Create: `.github/workflows/ci.yml`, `docs/decision-log.md`
- Test: `apps/api/test/foundation.test.ts`, `apps/api/test/isolation-probe.test.ts`

**Interfaces:**
- Produces: `loadConfig(env?): Config` and `Config` (`APP_ENV`, `DATABASE_URL`, `DEV_TOKEN_SECRET`, `HANDOFF_CODE_SECRET`, `PAYMENT_PROVIDER`, `STRIPE_SECRET_KEY?`, `STRIPE_WEBHOOK_SECRET?`, `BUILD_ID`, `CORS_ORIGINS`). `createPool(url, max?)`, `withTx(pool, fn)`, and the types `Pool`, `Tx`, `Queryable`. `migrate(pool): Promise<string[]>`. Test helpers `testPool()`, `resetDb(pool)`, `closeTestPool()`, and `createRunDatabase(runId?, ownerToken?)`, `dropRunDatabase(name, owner)`, `retainRunDatabase(name, owner)`, `sweepStaleRunDatabases({ apply? })` (run-db.ts; every drop needs the owner token, R4); `resetOwnedDatabase(db, owner)`, `assertRunIdentity(db, owner)`, `ownRun()`, `RUN_DB_PATTERN` (src/ops/truncate.ts, R3).
- R2 rulings owned here. **Test database isolation:** every `vitest run` gets its own database `sah_test_<run id>`, created and migrated by `globalSetup` and dropped at the end, also when startup fails. R3: one reset, `resetOwnedDatabase(db, runId)` in `src/ops/truncate.ts`, is used by unit tests, the scenario runner and the browser tests; it proves ownership before every truncation and keeps the identity marker. R4: each run database carries a secret owner token, and nothing resets, drops or retains it without that token. There is no automatic sweep: `test:db:sweep` only lists stale databases, and `--apply` drops one only on positive proof (readable marker, expired, not retained, no session connected). Two runs at the same time cannot erase each other's fixtures; `npm run test:overlap -w @sah/api` proves it in CI. **Single server owner for shared server settings:** the browser-origin list (`CORS_ORIGINS`, registered here) and the server clock in every order and checkout-list response (`serverNow`, Plan 01 Task 8) belong to this plan. Plan 02 only consumes them and must not edit `config.ts`, `server.ts` or `view.ts`.

- [ ] **Step 1: Check prerequisites**

Run: `node -v` → Expected: `v24.x`. Run: `docker --version` → Expected: a version string. If Docker is missing, install Docker Desktop for Windows, start it, and re-run. Run: `git --version`.

Then, from `D:\Sweets@Home`:

```bash
git init
```

- [ ] **Step 2: Create the workspace root files**

`package.json`:
```json
{
  "name": "sweets-at-home",
  "private": true,
  "workspaces": ["apps/*", "packages/*"],
  "engines": { "node": ">=24 <25" },
  "scripts": {
    "db:up": "docker compose up -d db",
    "db:down": "docker compose down",
    "db:migrate": "npm run migrate -w @sah/api",
    "typecheck": "npm run typecheck --workspaces --if-present",
    "test": "npm run test --workspaces --if-present"
  }
}
```

`tsconfig.base.json`:
```json
{
  "compilerOptions": {
    "target": "ES2023",
    "lib": ["ES2023"],
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "strict": true,
    "noUncheckedIndexedAccess": false,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "resolveJsonModule": true,
    "isolatedModules": true,
    "noEmit": true,
    "types": ["node"]
  }
}
```

`.gitignore`:
```
node_modules/
.env
dist/
coverage/
.expo/
.next/
evidence/runs/
*.dump
```

`.env.example`:
```
APP_ENV=sandbox
DATABASE_URL=postgres://sah:sah_local_only@localhost:5432/sah_dev
# Tests never use a fixed database: each run creates sah_test_<run id> through this maintenance connection and drops it afterwards.
DATABASE_URL_TEST_ADMIN=postgres://sah:sah_local_only@localhost:5432/postgres
CORS_ORIGINS=http://localhost:3200,http://localhost:8081
DEV_TOKEN_SECRET=change-me-local-only-at-least-32-characters
HANDOFF_CODE_SECRET=change-me-local-handoff-secret
PAYMENT_PROVIDER=fake
STRIPE_SECRET_KEY=
STRIPE_WEBHOOK_SECRET=
BUILD_ID=local
```

`docker-compose.yml`:
```yaml
services:
  db:
    image: postgis/postgis:16-3.4
    environment:
      POSTGRES_USER: sah
      POSTGRES_PASSWORD: sah_local_only
      POSTGRES_DB: sah_dev
    ports:
      - "5432:5432"
    volumes:
      - sah_pg:/var/lib/postgresql/data
volumes:
  sah_pg:
```

- [ ] **Step 3: Create the API package and install dependencies**

`apps/api/package.json`:
```json
{
  "name": "@sah/api",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "tsx watch --env-file=../../.env src/main-api.ts",
    "worker": "tsx --env-file=../../.env src/main-worker.ts",
    "migrate": "tsx --env-file=../../.env src/db/migrate-cli.ts",
    "test": "vitest run",
    "test:overlap": "node scripts/test-overlap.mjs",
    "test:db:sweep": "tsx scripts/sweep-test-dbs.ts",
    "typecheck": "tsc -p tsconfig.json"
  }
}
```

`apps/api/tsconfig.json`:
```json
{
  "extends": "../../tsconfig.base.json",
  "include": ["src", "test", "scripts", "vitest.config.ts"]
}
```

Run:
```bash
npm install -w @sah/api fastify @fastify/cors pg zod jose stripe
npm install -D -w @sah/api vitest tsx typescript @types/pg @types/node
```
Expected: `node_modules` created at the root and `apps/api/package.json` gains `dependencies` and `devDependencies`.

`apps/api/vitest.config.ts`:
```ts
import { defineConfig } from 'vitest/config';

// R2 (T01): no shared test database. `globalSetup` creates a fresh database for this run, migrates it and drops it at the end,
// so two runs at the same time (two agents, two worktrees, CI and a laptop) never touch each other's fixtures.
export default defineConfig({
  test: {
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    globalSetup: ['test/helpers/global-db.ts'],
    setupFiles: ['test/helpers/setup.ts'],
    env: {
      APP_ENV: 'test',
      DEV_TOKEN_SECRET: 'test-dev-token-secret-0123456789abcdef',
      HANDOFF_CODE_SECRET: 'test-handoff-secret-0123',
      PAYMENT_PROVIDER: 'fake',
      BUILD_ID: 'local',
    },
  },
});
```

`apps/api/test/helpers/run-db.ts`:
```ts
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { RUN_DB_PATTERN } from '../../src/ops/truncate';

/** Every run database is named `sah_test_<12 hex>`; the rule and the reset live in src/ops/truncate.ts (R3). */
export { RUN_DB_PATTERN };

/** A maintenance connection used only to create and drop run databases. */
export function adminUrl(): string {
  return process.env.DATABASE_URL_TEST_ADMIN ?? 'postgres://sah:sah_local_only@localhost:5432/postgres';
}

export function urlFor(dbName: string): string {
  const u = new URL(adminUrl());
  u.pathname = `/${dbName}`;
  return u.toString();
}

/** `ownerToken` is a secret known only to the process that created the database; nothing else can reset or drop it (R4). */
export interface RunDatabase { runId: string; dbName: string; url: string; ownerToken: string }
export interface RunOwner { runId: string; ownerToken: string }

/**
 * Creates an empty database for one test run and stamps it with the run's identity and owner token. Between CREATE and the
 * stamp the database has no marker; every cleanup treats a missing or unreadable marker as "not mine, do not touch" (R4).
 */
export async function createRunDatabase(runId: string = randomBytes(6).toString('hex'), ownerToken: string = randomBytes(16).toString('hex')): Promise<RunDatabase> {
  const dbName = `sah_test_${runId}`;
  if (!RUN_DB_PATTERN.test(dbName)) throw new Error(`invalid test run id: ${runId}`);
  const admin = new pg.Client({ connectionString: adminUrl() });
  await admin.connect();
  try { await admin.query(`CREATE DATABASE "${dbName}"`); } finally { await admin.end(); } // fails if the name is taken: a colliding run ID never adopts another run's database
  if (process.env.RUN_DB_PAUSE_AFTER_CREATE) await waitForFile(process.env.RUN_DB_PAUSE_AFTER_CREATE); // test hook for the T01 race proof
  const c = new pg.Client({ connectionString: urlFor(dbName) });
  await c.connect();
  try {
    await c.query(`CREATE TABLE test_run_identity (run_id text PRIMARY KEY, owner_token text NOT NULL, retained boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now())`);
    await c.query(`INSERT INTO test_run_identity (run_id, owner_token) VALUES ($1, $2)`, [runId, ownerToken]);
  } finally { await c.end(); }
  return { runId, dbName, url: urlFor(dbName), ownerToken };
}

async function waitForFile(file: string): Promise<void> {
  const { existsSync } = await import('node:fs');
  for (let i = 0; i < 1200; i += 1) { if (existsSync(file)) return; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error(`timed out waiting for ${file}`);
}

/** Reads a run database's marker, or null when it is missing or unreadable (still being created, or not a run database). */
async function readMarker(dbName: string): Promise<{ runId: string; ownerToken: string; retained: boolean; createdAt: Date } | null> {
  const c = new pg.Client({ connectionString: urlFor(dbName) });
  try {
    await c.connect();
    const { rows } = await c.query(`SELECT run_id AS "runId", owner_token AS "ownerToken", retained, created_at AS "createdAt" FROM test_run_identity`);
    return rows.length === 1 ? rows[0] : null;
  } catch { return null; } finally { await c.end().catch(() => undefined); }
}

/**
 * Drops a run database only if its marker proves it belongs to `owner` and it is not retained. Uses a plain DROP (no
 * FORCE): if anything is still connected, the drop fails and the database stays (R4).
 */
export async function dropRunDatabase(dbName: string, owner: RunOwner): Promise<'dropped' | 'kept'> {
  if (!RUN_DB_PATTERN.test(dbName)) throw new Error(`refusing to drop ${dbName}: not a test run database`);
  const marker = await readMarker(dbName);
  if (!marker || marker.runId !== owner.runId || marker.ownerToken !== owner.ownerToken) throw new Error(`refusing to drop ${dbName}: not owned by run ${owner.runId}`);
  if (marker.retained) return 'kept';
  const admin = new pg.Client({ connectionString: adminUrl() });
  await admin.connect();
  try { await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`); } finally { await admin.end(); }
  return 'dropped';
}

/** KEEP_TEST_DB=1: marks this run's database as retained, so no cleanup removes it. */
export async function retainRunDatabase(dbName: string, owner: RunOwner): Promise<void> {
  const marker = await readMarker(dbName);
  if (!marker || marker.ownerToken !== owner.ownerToken) throw new Error(`refusing to retain ${dbName}: not owned by run ${owner.runId}`);
  const c = new pg.Client({ connectionString: urlFor(dbName) });
  await c.connect();
  try { await c.query(`UPDATE test_run_identity SET retained = true`); } finally { await c.end(); }
}

/**
 * Lists, and with `apply` drops, run databases left by killed runs. R4: never called automatically. A database qualifies
 * only when ALL of these are positively true: its marker is readable and has exactly one row; it is older than `hours`;
 * it is not retained; and no other session is connected to it. A missing or unreadable marker means "do not touch". The
 * drop is a plain DROP, so a session that connects in between makes it fail safely.
 */
export async function sweepStaleRunDatabases(opts: { hours?: number; apply?: boolean } = {}): Promise<{ eligible: string[]; skipped: { name: string; why: string }[] }> {
  const hours = opts.hours ?? 24;
  const admin = new pg.Client({ connectionString: adminUrl() });
  await admin.connect();
  const eligible: string[] = []; const skipped: { name: string; why: string }[] = [];
  try {
    const { rows } = await admin.query<{ datname: string }>(`SELECT datname FROM pg_database WHERE datname LIKE 'sah\\_test\\_%'`);
    for (const { datname } of rows) {
      if (!RUN_DB_PATTERN.test(datname)) { skipped.push({ name: datname, why: 'not a run database name' }); continue; }
      const marker = await readMarker(datname);
      if (!marker) { skipped.push({ name: datname, why: 'marker missing or unreadable' }); continue; }
      if (marker.retained) { skipped.push({ name: datname, why: 'retained' }); continue; }
      if (Date.now() - new Date(marker.createdAt).getTime() < hours * 3600_000) { skipped.push({ name: datname, why: 'younger than the expiry' }); continue; }
      const active = (await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1`, [datname])).rows[0].n;
      if (active > 0) { skipped.push({ name: datname, why: `${active} active session(s)` }); continue; }
      eligible.push(datname);
      if (opts.apply) await admin.query(`DROP DATABASE IF EXISTS "${datname}"`).catch((e) => skipped.push({ name: datname, why: `drop refused: ${(e as Error).message}` }));
    }
  } finally { await admin.end(); }
  return { eligible, skipped };
}
```

`apps/api/src/ops/truncate.ts` (R3: the only code that empties a database; Task 18 uses it for scenarios and browser tests):
```ts
import type { Queryable } from '../db/pool';

/** Every test-run database is named `sah_test_<12 hex>` and stamped with its run ID in `test_run_identity` (T01). */
export const RUN_DB_PATTERN = /^sah_test_[0-9a-f]{12}$/;
/** Never emptied: migrations, PostGIS reference data, and the run's identity marker (so the next reset still proves ownership). */
const KEEP = ['schema_migrations', 'spatial_ref_sys', 'test_run_identity'];

/** The run that owns a database: its ID and the secret token stamped when it was created (R4). */
export interface RunOwner { runId: string; ownerToken: string }

/**
 * Proves the connection points at this run's own database: the name pattern, the run ID and the owner token must all
 * match. Throws for a shared, developer, restore, colliding or other run's database, and for a missing marker.
 */
export async function assertRunIdentity(db: Queryable, owner: RunOwner): Promise<void> {
  const name = (await db.query<{ db: string }>(`SELECT current_database() AS db`)).rows[0].db;
  const marker = RUN_DB_PATTERN.test(name)
    ? (await db.query<{ runId: string; ownerToken: string }>(`SELECT run_id AS "runId", owner_token AS "ownerToken" FROM test_run_identity`).catch(() => ({ rows: [] as { runId: string; ownerToken: string }[] }))).rows
    : [];
  const ok = marker.length === 1 && marker[0].runId === owner.runId && marker[0].ownerToken === owner.ownerToken;
  if (!ok) throw new Error(`refusing to reset ${name}: it is not this test run's database (expected run ${owner.runId}, found ${marker[0]?.runId ?? 'none'})`);
}

/**
 * The one reset for unit tests, the founder scenario runner and the browser tests (R3). It empties a database only after
 * proving it belongs to `owner`, and keeps the identity marker.
 */
export async function resetOwnedDatabase(db: Queryable, owner: RunOwner): Promise<void> {
  await assertRunIdentity(db, owner);
  const { rows } = await db.query<{ t: string }>(`SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' AND NOT (tablename = ANY($1::text[]))`, [KEEP]);
  if (rows.length) await db.query(`TRUNCATE ${rows.map((r) => `"${r.t}"`).join(', ')} RESTART IDENTITY CASCADE`);
}

/** The run this process owns: set by vitest's globalSetup (TEST_RUN_ID, TEST_OWNER_TOKEN) or Playwright's config (E2E_RUN_ID, E2E_OWNER_TOKEN). */
export function ownRun(): RunOwner {
  const runId = process.env.TEST_RUN_ID ?? process.env.E2E_RUN_ID;
  const ownerToken = process.env.TEST_OWNER_TOKEN ?? process.env.E2E_OWNER_TOKEN;
  if (!runId || !ownerToken) throw new Error('no run owner: start through vitest, the scenario runner or Playwright so a run database exists');
  return { runId, ownerToken };
}
```

`apps/api/test/helpers/global-db.ts`:
```ts
import type { TestProject } from 'vitest/node';
import { createPool } from '../../src/db/pool';
import { migrate } from '../../src/db/migrate';
import { createRunDatabase, dropRunDatabase, retainRunDatabase } from './run-db';

declare module 'vitest' {
  export interface ProvidedContext { testDb: { runId: string; url: string; ownerToken: string } }
}

/** Runs once per `vitest run`, before any test file: one fresh, migrated database for this run only. */
export default async function setup(project: TestProject) {
  // R4: no automatic sweep here. Stale databases are listed by `npm run test:db:sweep` and dropped only with `--apply`.
  const run = await createRunDatabase();
  const pool = createPool(run.url, 2);
  try { await migrate(pool); } catch (error) {
    await pool.end();
    await dropRunDatabase(run.dbName, run); // a failed startup leaves nothing behind, and only this run's database is touched
    throw error;
  }
  await pool.end();
  project.provide('testDb', { runId: run.runId, url: run.url, ownerToken: run.ownerToken });
  return async () => {
    if (process.env.KEEP_TEST_DB === '1') { await retainRunDatabase(run.dbName, run); console.log(`kept ${run.dbName} for inspection`); return; }
    const outcome = await dropRunDatabase(run.dbName, run).catch((e) => `kept: ${(e as Error).message}`);
    if (outcome !== 'dropped') console.warn(`${run.dbName} ${outcome}`); // e.g. a session still connected: nothing is forced
  };
}
```

`apps/api/test/helpers/db.ts`:
```ts
import { createPool, type Pool } from '../../src/db/pool';
import { migrate } from '../../src/db/migrate';
import { assertRunIdentity, ownRun, resetOwnedDatabase } from '../../src/ops/truncate';

let pool: Pool | undefined;


export async function testPool(): Promise<Pool> {
  if (!pool) {
    const url = process.env.DATABASE_URL_TEST;
    if (!url) throw new Error('DATABASE_URL_TEST is not set');
    pool = createPool(url, 25);
    await assertRunIdentity(pool, ownRun());
    await migrate(pool);
  }
  return pool;
}

/** Empties this run's tables through the one shared reset, which checks the database identity first, every time (R3). */
export async function resetDb(p: Pool): Promise<void> {
  await resetOwnedDatabase(p, ownRun());
}

export async function closeTestPool(): Promise<void> {
  await pool?.end();
  pool = undefined;
}
```

`apps/api/test/helpers/setup.ts`:
```ts
import { afterAll, inject } from 'vitest';
import { closeTestPool } from './db';

// Every test file in this run talks to the run's own database, never to a shared one.
const testDb = inject('testDb');
process.env.DATABASE_URL = testDb.url;
process.env.DATABASE_URL_TEST = testDb.url;
process.env.TEST_RUN_ID = testDb.runId;
process.env.TEST_OWNER_TOKEN = testDb.ownerToken;

afterAll(async () => {
  await closeTestPool();
});
```

`apps/api/test/foundation.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { buildServer } from '../src/server';
import { loadConfig } from '../src/config';
import { createPool } from '../src/db/pool';
import { migrate } from '../src/db/migrate';
import { resetDb, testPool } from './helpers/db';
import { createRunDatabase, dropRunDatabase } from './helpers/run-db';

describe('foundation', () => {
  it('reports build and environment on /health', async () => {
    const app = await buildServer({ config: loadConfig() });
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', build: 'local', environment: 'test' });
  });

  it('applies migrations once and is idempotent', async () => {
    const pool = await testPool();
    expect(await migrate(pool)).toEqual([]);
    const { rows } = await pool.query(`SELECT extname FROM pg_extension WHERE extname = 'postgis'`);
    expect(rows).toHaveLength(1);
  });

  it('refuses live Stripe keys', () => {
    expect(() => loadConfig({ ...process.env, STRIPE_SECRET_KEY: 'sk_live_abc' })).toThrow(/test-mode/);
  });

  it('runs against this run\'s own database, never a shared one (T01, R2)', async () => {
    const pool = await testPool();
    const { rows } = await pool.query(`SELECT current_database() AS db`);
    expect(rows[0].db).toBe(`sah_test_${process.env.TEST_RUN_ID}`);
  });

  it('resets its own run database twice in a row and keeps the identity marker (T01, R3)', async () => {
    const pool = await testPool();
    await pool.query(`CREATE TABLE IF NOT EXISTS reset_probe (v text)`);
    await pool.query(`INSERT INTO reset_probe VALUES ('x')`);
    await resetDb(pool);
    await resetDb(pool); // the second reset still proves ownership: the marker survived the first
    expect((await pool.query(`SELECT count(*)::int AS n FROM reset_probe`)).rows[0].n).toBe(0);
    expect((await pool.query(`SELECT run_id FROM test_run_identity`)).rows).toEqual([{ run_id: process.env.TEST_RUN_ID }]);
  });

  it('refuses to reset a database that belongs to another run, and leaves its fixtures intact (T01, R2)', async () => {
    const other = await createRunDatabase();
    const foreign = createPool(other.url, 2);
    try {
      await foreign.query(`CREATE TABLE fixture_probe (v text)`);
      await foreign.query(`INSERT INTO fixture_probe VALUES ('other run')`);
      await expect(resetDb(foreign)).rejects.toThrow(/not this test run's database/);
      expect((await foreign.query(`SELECT v FROM fixture_probe`)).rows).toEqual([{ v: 'other run' }]);
    } finally {
      await foreign.end();
      await dropRunDatabase(other.dbName, other);
    }
  });
});
```

`apps/api/test/isolation-probe.test.ts`:
```ts
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resetDb, testPool } from './helpers/db';

// R3: the overlap is proven by signals, not sleeps. Run A commits its fixture and says so; run B waits for that, resets
// its own database and says so; only then does A check its fixture. Without OVERLAP_ROLE the probe runs on its own.
const dir = process.env.OVERLAP_DIR ?? '';
const role = process.env.OVERLAP_ROLE;
const signal = (name: string) => writeFileSync(path.join(dir, name), String(process.env.TEST_RUN_ID));
async function waitFor(name: string) {
  for (let i = 0; i < 600; i += 1) { if (existsSync(path.join(dir, name))) return; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error(`timed out waiting for ${name}`);
}

describe('test database isolation (T01, R2, R3)', () => {
  it('keeps this run\'s fixture while another run resets its own database', async () => {
    const pool = await testPool();
    if (role === 'B') await waitFor('a-committed');
    await resetDb(pool);
    await pool.query(`CREATE TABLE IF NOT EXISTS isolation_probe (run_id text NOT NULL)`);
    await pool.query(`INSERT INTO isolation_probe (run_id) VALUES ($1)`, [process.env.TEST_RUN_ID]); // autocommit: committed here
    if (role === 'A') { signal('a-committed'); await waitFor('b-reset'); }
    if (role === 'B') signal('b-reset');
    const { rows } = await pool.query(`SELECT run_id FROM isolation_probe`);
    expect(rows).toEqual([{ run_id: process.env.TEST_RUN_ID }]);
  });
});
```

`apps/api/scripts/test-overlap.mjs`:
```js
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// R3 (T01): two vitest runs at once, ordered by signals. Run A commits its fixture, run B then resets its own database,
// and only then does A check its fixture. With one database per run both pass. With a shared database, A fails.
const dir = mkdtempSync(path.join(tmpdir(), 'sah-overlap-'));
const run = (role) => new Promise((resolve) => {
  const child = spawn('npx', ['vitest', 'run', 'test/isolation-probe.test.ts'], {
    env: { ...process.env, OVERLAP_DIR: dir, OVERLAP_ROLE: role }, stdio: 'inherit', shell: process.platform === 'win32',
  });
  child.on('exit', (code) => resolve({ role, code }));
});
const results = await Promise.all([run('A'), run('B')]);
rmSync(dir, { recursive: true, force: true });
const failed = results.filter((r) => r.code !== 0);
if (failed.length) { console.error('overlapping test runs interfered:', failed); process.exit(1); }
console.log('two overlapping runs kept their own fixtures');
```

`apps/api/scripts/sweep-test-dbs.ts`:
```ts
import { sweepStaleRunDatabases } from '../test/helpers/run-db';

// R4: lists run databases left by killed runs. Drops them only with --apply, and only after positive proof of ownership
// marker, age, not retained and no active session. Never run automatically until the T01 PostgreSQL proofs pass.
console.log(await sweepStaleRunDatabases({ apply: process.argv.includes('--apply') }));
```

- [ ] **Step 5: Run the test to verify it fails**

Run: `npm run db:up`, then `npm test -w @sah/api`
Expected: FAIL. The imports `../src/server`, `../src/config` and `../src/db/migrate` cannot be resolved.

- [ ] **Step 6: Implement config, pool, migrator and server**

`apps/api/src/config.ts`:
```ts
import { z } from 'zod';

const Env = z.object({
  APP_ENV: z.enum(['sandbox', 'test']),
  DATABASE_URL: z.string().min(1),
  DEV_TOKEN_SECRET: z.string().min(32),
  HANDOFF_CODE_SECRET: z.string().min(16),
  PAYMENT_PROVIDER: z.enum(['fake', 'stripe']),
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  BUILD_ID: z.string().default('local'),
  // R2: browser origins are owned by this server plan; clients never edit this file.
  CORS_ORIGINS: z.string().default('http://localhost:3200,http://localhost:8081'),
});

export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ''));
  const config = Env.parse(cleaned);
  if (config.STRIPE_SECRET_KEY && !config.STRIPE_SECRET_KEY.startsWith('sk_test_')) {
    throw new Error('Only Stripe test-mode keys are permitted in this build (sk_test_...)');
  }
  if (config.PAYMENT_PROVIDER === 'stripe' && (!config.STRIPE_SECRET_KEY || !config.STRIPE_WEBHOOK_SECRET)) {
    throw new Error('PAYMENT_PROVIDER=stripe requires STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET');
  }
  return config;
}
```

`apps/api/src/db/pool.ts`:
```ts
import pg from 'pg';

// int8 (count(*), bigint sums) -> number. All amounts stay far below 2^53.
pg.types.setTypeParser(20, (value) => Number(value));

export type Pool = pg.Pool;
export type Tx = pg.PoolClient;
export interface Queryable {
  query<R extends pg.QueryResultRow = any>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>>;
}

export function createPool(connectionString: string, max = 10): Pool {
  return new pg.Pool({ connectionString, max });
}

export async function withTx<T>(pool: Pool, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
```

`apps/api/src/db/migrate.ts`:
```ts
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from './pool';

const migrationsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');

export async function migrate(pool: Pool): Promise<string[]> {
  await pool.query(
    `CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`,
  );
  const files = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
  const applied: string[] = [];
  for (const file of files) {
    const done = await pool.query('SELECT 1 FROM schema_migrations WHERE id = $1', [file]);
    if (done.rowCount) continue;
    const sql = await readFile(path.join(migrationsDir, file), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (id) VALUES ($1)', [file]);
      await client.query('COMMIT');
      applied.push(file);
    } catch (error) {
      await client.query('ROLLBACK');
      throw new Error(`Migration ${file} failed: ${(error as Error).message}`);
    } finally {
      client.release();
    }
  }
  return applied;
}
```

`apps/api/src/db/migrate-cli.ts`:
```ts
import { loadConfig } from '../config';
import { createPool } from './pool';
import { migrate } from './migrate';

const config = loadConfig();
const pool = createPool(config.DATABASE_URL, 2);
const applied = await migrate(pool);
console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date');
await pool.end();
```

`apps/api/src/db/migrations/001_extensions.sql`:
```sql
CREATE EXTENSION IF NOT EXISTS postgis;
```

`apps/api/src/server.ts` (temporary shape; Task 5 replaces it):
```ts
import cors from '@fastify/cors';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Config } from './config';

export async function registerCors(app: FastifyInstance, config: Config): Promise<void> {
  await app.register(cors, {
    origin: config.CORS_ORIGINS.split(',').map((o) => o.trim()),
    allowedHeaders: ['authorization', 'content-type', 'idempotency-key'],
    exposedHeaders: ['idempotent-replayed', 'location'],
  });
}

export async function buildServer(deps: { config: Config }): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await registerCors(app, deps.config);
  app.get('/health', async () => ({ status: 'ok', build: deps.config.BUILD_ID, environment: deps.config.APP_ENV }));
  return app;
}
```

`apps/api/src/main-api.ts` (temporary; Task 5 replaces it):
```ts
import { loadConfig } from './config';
import { buildServer } from './server';

const config = loadConfig();
const app = await buildServer({ config });
await app.listen({ port: Number(process.env.PORT ?? 3000), host: '0.0.0.0' });
```

- [ ] **Step 7: Run the tests to verify they pass**

Run: `npm test -w @sah/api`
Expected: PASS, 7 tests (foundation 6, isolation probe 1). The run creates `sah_test_<run id>` and drops it at the end; `KEEP_TEST_DB=1` keeps it for inspection.

Run: `npm run test:overlap -w @sah/api`
Expected: both runs pass and the script prints `two overlapping runs kept their own fixtures`. To see the guard work, point both runs at one fixed database: run A fails, because run B's reset emptied the table after A's fixture was committed.

Run: `npm run typecheck`
Expected: no errors.

- [ ] **Step 8: Add CI and the decision log**

`.github/workflows/ci.yml`:
```yaml
name: ci
on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    services:
      db:
        image: postgis/postgis:16-3.4
        env:
          POSTGRES_USER: sah
          POSTGRES_PASSWORD: sah_local_only
          POSTGRES_DB: sah_ci
        ports: ["5432:5432"]
        options: >-
          --health-cmd "pg_isready -U sah"
          --health-interval 5s --health-timeout 5s --health-retries 20
    env:
      DATABASE_URL_TEST_ADMIN: postgres://sah:sah_local_only@localhost:5432/postgres
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
          cache: npm
      - run: npm ci
      - run: npm run typecheck
      - run: npm test
      - run: npm run test:overlap -w @sah/api
```

`docs/decision-log.md`:
```markdown
# Decision log — settings used in sandbox

Every value here is used by code or tests. Status `Agreed` means the spec fixes it. `Proposed` values are test fixtures only and need a named founder decision before any live activation (spec p.26). Update the row and add the date when a decision is made. Never delete a row.

| ID | Setting | Sandbox value | Spec | Status | Owner | Decided |
|---|---|---|---|---|---|---|
| DL-01 | Submission buffer before maker sees request | 5 min | p.9 | Agreed | Product | — |
| DL-02 | Manual ready-order response window | 30 min from release | p.9 | Agreed | Product | — |
| DL-03 | Payment retry window | 5 min from verified definite failure | p.10 | Agreed | Product | — |
| DL-04 | Payment retries allowed | 1 | p.10 | Proposed | Product + FIN | |
| DL-05 | Hold while first payment result is unknown | Held until reconciled; reconcile job 20 attempts then payment-review inbox | p.10 | Open | Product + FIN | |
| DL-06 | Deadline boundary | eligible iff `now < deadline`, under row lock | p.10 | Proposed | Engineering | |
| DL-07 | Off-session `requires_action` (bank asks the customer to verify) | own state `action_required`: the hold continues inside a 5-minute window; the customer completes verification in the app on the same charge, with no new charge; a failed verification becomes a definite failure (and opens the normal retry, where a different card can be chosen) | p.10 | Proposed | Engineering + FIN | |
| DL-08 | Service fee / marketplace commission | 6% / 16% (tiers and referral rates arrive in Plan 05) | p.15–16 | Agreed | FIN | — |
| DL-09 | Rounding and allocation | half-up per component; largest remainder, tie by ascending line ID | p.15 | Proposed | FIN | |
| DL-10 | Payable eligibility after verified handoff | 48 h | p.20 | Proposed | FIN | |
| DL-11 | Pickup code | 6 digits, HMAC-derived; 5 wrong attempts lock 15 min | p.13 | Proposed | Engineering + OPS | |
| DL-12 | Maker-cancel unrecovered processor cost | original processing fee on the charge, confirmed by reconciliation | p.14 | Validate before live | FIN | |
| DL-13 | Manual refund approval slots | proposer may fill one slot; a higher role may fill a lower slot; all approvers distinct people; worker executes | p.21, p.23 | Proposed | Both founders | |
| DL-14 | Sandbox manual refund funding | platform-funded until Plan 04 adds maker-debit objection window | p.21–22 | Proposed | FIN | |
| DL-15 | Customer cancellation after confirmation | disabled (409) in this slice; Plan 03 implements the p.14 matrix | p.14 | Proposed staging | Product | |
| DL-16 | Seed staff grants | bootstrapped without grantor; sandbox only | p.23 | Sandbox only | Engineering | |
| DL-17 | Explained reconciliation exception on re-run | stays explained; `last_seen_run_id` updated | p.20 | Proposed | FIN | |
| DL-18 | Charge structure | one platform charge per seller order; later transfer (Plan 04) | p.26 | Validate before live | FIN + Engineering | |
| DL-19 | Provider API response as evidence | authenticated server-to-server create/retrieve response counts as a direct provider status check | p.10 | Proposed | Engineering + FIN | |
| DL-20 | Success after the retry window | the window is decided when the payment result is applied, not by the expiry job: a success that lands at or after the deadline releases the hold and is refunded in full | p.10 | Proposed | Product + FIN | |
| DL-21 | Customer cancels after acceptance, before the charge is sent | closes the order and releases the hold at once; if a charge was already sent, it becomes "cancellation requested" and finishes from the verified result | p.9, p.14 | Proposed | Product | |
| DL-22 | Refund that fails at the provider | the customer stays owed in the ledger; a FIN user re-sends after the failure is verified, under a new key; total refunds can never exceed the captured amount | p.14, p.20 | Proposed | FIN | |
| DL-23 | Card fee reported after a maker cancellation | recorded against the same payment when it appears and charged to the maker at that moment | p.14 | Proposed | FIN | |
| DL-24 | Aggregate approval amount | until support cases exist (Plan 04), all related remedies on the order (owed refunds, manual refunds, goodwill credit) are totalled to choose the approval tier | p.21 | Proposed | Both founders | |
| DL-26 | Bank verification during a retry | never extends the original retry deadline; if it arrives after the deadline, the order closes and any later success is refunded. Only a first payment (no retry window yet) gets its own 5 minutes | p.10 | Proposed | Product + FIN | |
| DL-27 | Failed refund still owed | keeps its amount reserved against the order until re-sent, so no other remedy can use it | p.14, p.21 | Proposed | FIN | |
| DL-28 | Processor-fee corrections on a maker-canceled order | passed to the maker in both directions (charged more if the fee rose, refunded if it fell) | p.14 | Proposed | FIN | |
| DL-29 | Owed refund for a missing item (thin slice of Plan 04) | when the maker confirms a whole line missing, that line plus its service-fee share is refunded at once with no discretionary approval, and commission is removed for that line | p.14, p.21 | Proposed | Product + FIN | |
| DL-30 | Goodwill credit (thin slice of Plan 04) | platform-funded store credit; SUP ≤ $15, LEAD ≤ $75, LEAD + distinct FIN above, judged on the order total of related remedies; redemption arrives in Plan 04 | p.21 | Proposed | Both founders | |
| DL-31 | Same basket sent from another device | every checkout is a stored buyer intent the signed-in buyer can list from any device (`GET /v1/checkout-intents`). Before sending a new basket the app asks the server for an identical basket from the last 30 minutes in one lookup (`GET /v1/checkout-intents/recent`). If that lookup fails the app says so and offers Try again or Send anyway (only for a purchase with nothing pending). It warns; it never blocks a deliberate new order | p.8, A01 | Proposed | Product | |
| DL-32 | Payment provider for the day-30 demo | Stripe **test mode** is required (not optional); the fake provider stays for automated tests. A founder creates the test account; live keys are refused | p.10, p.26 | Proposed | Both founders | |
| DL-33 | How long a previewed price can be accepted | 15 minutes; after that, or if the maker changed the listing, the buyer gets a fresh offer to accept | p.8, A07 | Proposed | Product | |
| DL-34 | Admitting a multi-maker basket | Codex ruling, adopted: the intent is stored first as `processing` with one child per maker (stable key), then each maker is admitted in its own transaction; a crash leaves a resumable `processing` checkout the buyer can see on any device, and the `checkout.admit` job finishes it | p.8, A01 | Proposed | Engineering | |
| DL-35 | Reconciliation business day | the market's local calendar day as a half-open UTC interval (23 or 25 hours across DST), with provider reports re-imported 2 hours either side and matched by provider transaction ID | p.15, p.20, A12 | Proposed | FIN | |
| DL-36 | Explained reconciliation differences | keyed by movement, kind, expected and observed amounts: the exact replay stays explained, a changed amount opens a new exception and the earlier explanation is kept | p.15, A12 | Proposed | FIN | |
| DL-37 | Reconciliation scope | a run covers one market and its currency; only a platform-wide FIN imports provider reports from the shared account; a movement with no order stays in a restricted queue until ownership is established | p.20, p.23, A12 | Proposed | FIN | |
| DL-38 | Consent to a basket | one deliberate tap after the server's final terms for each maker are shown; any change of price, allergens, pickup or item details needs fresh consent for that maker, even at the same total | p.8, A07 | Proposed | Product | |
| DL-39 | Changed approval tier | the tier is re-checked against the order's current total when a decision is made; if it changed, the new terms are stored and earlier approvals no longer count | p.21, A06 | Proposed | Both founders | |
| DL-40 | Checkout reply time and background admission | R3/R4: the 2 s target runs from the durable registration commit to the response; after it the stored processing receipt (with any rejection already known at registration) is sent without another database connection. At most 4 admissions run at once per process. Recovery retries with backoff (30 s, doubling, at most 5 min) for 30 min; then each maker still pending becomes `needs_attention` on its own, owned by OPS, with no hold and no charge for that maker, while the checkout's other makers keep their outcomes. OPS "Admit now" re-runs the normal checks: an expired (15 min) or changed offer becomes a fresh offer for the buyer. A lock wait over 10 s is left to recovery. Each maker's 5-minute buffer starts at its own stock hold; the 30-minute maker reply window starts at release | p.8, p.9, A01 | Proposed | Engineering + OPS | |
| DL-41 | One purchase per basket, across tabs and devices | R3/R4: tabs of one browser share the cart through IndexedDB and derive one purchase ID from buyer, market, cart, cart version and generation. Across devices the server claims the purchase: one active claim per buyer, market and basket digest (active while a maker is pending, or for 30 minutes). A second submission of the same basket with the same card and terms gets the first purchase's outcome; a different card, allergen, pickup or price needs fresh consent. A new generation starts only when the buyer chooses "Send a new request", or "Send again" after a checkout where every maker was rejected. Two devices accepting the same revised offer make one successor | p.8, A01 | Proposed | Product + Engineering | |
| DL-42 | How Finance finds late Stripe records before live use | sandbox: re-run the local day (accepted by Codex, R2); before live: a named Finance routine that lists provider records with no match, including ones that never opened an exception | p.20, A12 | Open | FIN | |
| DL-43 | Consent to the terms on screen | R3: a confirmation is valid only for the cart version, card and server offers it was shown with. Review shows each maker's items, server totals, allergens and possible cross-contact, pickup place and the card; one Place request tap then sends exactly those. Any edit or card change asks again | p.8, A07 | Proposed | Product | |

DL-25 is reserved for Plan 02 Task 4 (client framework versions).
```

- [ ] **Step 9: Commit**

```bash
git add -A
git commit -m "chore: workspace, postgres, migrator, health endpoint and CI"
```

---

### Task 2: Money, allocation, pricing and role primitives (T12 basis)

**Files:**
- Create: `packages/domain/package.json`, `packages/domain/tsconfig.json`
- Create: `packages/domain/src/money.ts`, `allocation.ts`, `pricing.ts`, `deadlines.ts`, `roles.ts`, `fingerprint.ts`, `calendar.ts`, `index.ts`
- Modify: `apps/api/package.json` (add `@sah/domain` dependency)
- Test: `packages/domain/test/money.test.ts`, `packages/domain/test/pricing.test.ts`, `packages/domain/test/fingerprint.test.ts`, `packages/domain/test/calendar.test.ts`

**Interfaces:**
- Produces: `assertMinor(n, label?)`, `divRoundHalfUp(numerator, denominator): number`, `applyBps(base, bps): number`. `allocateLargestRemainder(total, shares: {id: string; weight: number}[]): Map<string, number>`. `priceSellerOrder(input: PricingInput): PricedOrder`. `isOpen(now: Date, deadline: Date): boolean`, `addMs(date, ms): Date`. `STAFF_ROLES`, `type StaffRole`. `localDayRange(localDate, timeZone) → { from; to; hours }` (half-open UTC interval of one market-local day, 23 or 25 hours across DST) and `localTimeWithOffset(instant, timeZone) → '2026-11-01T01:30-04:00'` (A12).
- `PricingInput = { lines: {lineId: string; unitPriceMinor: number; quantity: number}[]; orderDiscountMinor: number; serviceFeeBps: number; commissionBps: number; deliveryMinor: number; taxMinor: number }`
- `PricedOrder = { lines: PricedLine[]; grossProductMinor; discountMinor; netProductMinor; serviceFeeMinor; commissionMinor; deliveryMinor; taxMinor; totalMinor; makerPayableMinor; platformGrossMinor }` with `PricedLine = { lineId; grossMinor; discountMinor; netMinor; serviceFeeMinor; commissionMinor }`.

- [ ] **Step 1: Create the package**

`packages/domain/package.json`:
```json
{
  "name": "@sah/domain",
  "private": true,
  "type": "module",
  "main": "./src/index.ts",
  "types": "./src/index.ts",
  "exports": { ".": "./src/index.ts" },
  "scripts": { "test": "vitest run", "typecheck": "tsc -p tsconfig.json" }
}
```

`packages/domain/tsconfig.json`:
```json
{ "extends": "../../tsconfig.base.json", "include": ["src", "test"] }
```

Run:
```bash
npm install -D -w @sah/domain vitest typescript @types/node
npm pkg set dependencies.@sah/domain="*" -w @sah/api
npm install
```

- [ ] **Step 2: Write the failing tests**

`packages/domain/test/money.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { allocateLargestRemainder, applyBps, divRoundHalfUp, isOpen } from '../src';

describe('divRoundHalfUp / applyBps', () => {
  it('rounds half up', () => {
    expect(divRoundHalfUp(5, 2)).toBe(3);
    expect(divRoundHalfUp(4, 2)).toBe(2);
    expect(divRoundHalfUp(14, 10)).toBe(1);
    expect(divRoundHalfUp(15, 10)).toBe(2);
  });
  it('applies basis points to minor units', () => {
    expect(applyBps(2000, 600)).toBe(120);
    expect(applyBps(3667, 600)).toBe(220); // 220.02
    expect(applyBps(3667, 1600)).toBe(587); // 586.72
  });
  it('rejects non-integer money', () => {
    expect(() => applyBps(10.5, 600)).toThrow(RangeError);
  });
});

describe('allocateLargestRemainder', () => {
  it('splits $0.05 across three equal lines as 2/2/1 (ascending ID wins ties)', () => {
    const r = allocateLargestRemainder(5, [{ id: 'C', weight: 1 }, { id: 'A', weight: 1 }, { id: 'B', weight: 1 }]);
    expect(Object.fromEntries(r)).toEqual({ A: 2, B: 2, C: 1 });
  });
  it('works for zero-exponent (JPY 5) and three-exponent (KWD 0.005) currencies', () => {
    expect([...allocateLargestRemainder(5, [{ id: 'a', weight: 1 }, { id: 'b', weight: 1 }, { id: 'c', weight: 1 }]).values()]).toEqual([2, 2, 1]);
  });
  it('allocates F10 coupon $3.33 over $25 and $15 lines as $2.08 / $1.25', () => {
    const r = allocateLargestRemainder(333, [{ id: 'line-1', weight: 2500 }, { id: 'line-2', weight: 1500 }]);
    expect(Object.fromEntries(r)).toEqual({ 'line-1': 208, 'line-2': 125 });
  });
  it('returns zeros when there is nothing to allocate', () => {
    expect(Object.fromEntries(allocateLargestRemainder(0, [{ id: 'a', weight: 0 }]))).toEqual({ a: 0 });
  });
});

describe('isOpen', () => {
  it('uses now < deadline', () => {
    const deadline = new Date('2026-12-07T15:05:00.000Z');
    expect(isOpen(new Date('2026-12-07T15:04:59.999Z'), deadline)).toBe(true);
    expect(isOpen(deadline, deadline)).toBe(false);
  });
});
```

`packages/domain/test/pricing.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { priceSellerOrder } from '../src';

const base = { orderDiscountMinor: 0, serviceFeeBps: 600, commissionBps: 1600, deliveryMinor: 0, taxMinor: 0 };

describe('priceSellerOrder', () => {
  it('T12: $20 pickup at 16% → customer $21.20, maker $16.80, platform $4.40', () => {
    const p = priceSellerOrder({ ...base, lines: [{ lineId: 'line-1', unitPriceMinor: 2000, quantity: 1 }] });
    expect(p).toMatchObject({ netProductMinor: 2000, serviceFeeMinor: 120, commissionMinor: 320, totalMinor: 2120, makerPayableMinor: 1680, platformGrossMinor: 440 });
  });

  it('p.15 / F1: $40 products + $8 delivery → $50.40 / $41.60 / $8.80', () => {
    const p = priceSellerOrder({ ...base, deliveryMinor: 800, lines: [{ lineId: 'line-1', unitPriceMinor: 2000, quantity: 2 }] });
    expect(p).toMatchObject({ totalMinor: 5040, makerPayableMinor: 4160, platformGrossMinor: 880 });
  });

  it('p.15: referral 8% and 10% variants', () => {
    const at8 = priceSellerOrder({ ...base, commissionBps: 800, deliveryMinor: 800, lines: [{ lineId: 'l', unitPriceMinor: 4000, quantity: 1 }] });
    const at10 = priceSellerOrder({ ...base, commissionBps: 1000, deliveryMinor: 800, lines: [{ lineId: 'l', unitPriceMinor: 4000, quantity: 1 }] });
    expect([at8.makerPayableMinor, at8.platformGrossMinor]).toEqual([4480, 560]);
    expect([at10.makerPayableMinor, at10.platformGrossMinor]).toEqual([4400, 640]);
  });

  it('F10: $3.33 coupon over $25 + $15 → buyer $38.87 = maker $30.80 + platform $8.07', () => {
    const p = priceSellerOrder({ ...base, orderDiscountMinor: 333, lines: [
      { lineId: 'line-1', unitPriceMinor: 2500, quantity: 1 },
      { lineId: 'line-2', unitPriceMinor: 1500, quantity: 1 },
    ] });
    expect(p.lines.map((l) => [l.discountMinor, l.netMinor])).toEqual([[208, 2292], [125, 1375]]);
    expect(p).toMatchObject({ netProductMinor: 3667, serviceFeeMinor: 220, commissionMinor: 587, totalMinor: 3887, makerPayableMinor: 3080, platformGrossMinor: 807 });
    expect(p.lines.reduce((s, l) => s + l.serviceFeeMinor, 0)).toBe(220);
    expect(p.lines.reduce((s, l) => s + l.commissionMinor, 0)).toBe(587);
  });

  it('rejects a discount larger than the products and empty or fractional input', () => {
    expect(() => priceSellerOrder({ ...base, orderDiscountMinor: 2001, lines: [{ lineId: 'l', unitPriceMinor: 2000, quantity: 1 }] })).toThrow(RangeError);
    expect(() => priceSellerOrder({ ...base, lines: [] })).toThrow(RangeError);
    expect(() => priceSellerOrder({ ...base, lines: [{ lineId: 'l', unitPriceMinor: 2000, quantity: 1.5 }] })).toThrow(RangeError);
  });
});
```

- [ ] **Step 3: Run tests to verify they fail**

Run: `npm test -w @sah/domain`
Expected: FAIL. `../src` has no exports.

- [ ] **Step 4: Implement the domain primitives**

`packages/domain/src/money.ts`:
```ts
export type Minor = number;

export function assertMinor(n: number, label = 'amount'): void {
  if (!Number.isSafeInteger(n)) throw new RangeError(`${label} must be a safe integer of minor units, got ${n}`);
}

/** round(numerator / denominator), half up. numerator >= 0, denominator > 0. */
export function divRoundHalfUp(numerator: number, denominator: number): number {
  assertMinor(numerator, 'numerator');
  assertMinor(denominator, 'denominator');
  if (numerator < 0 || denominator <= 0) throw new RangeError('divRoundHalfUp expects numerator >= 0 and denominator > 0');
  return Math.floor((2 * numerator + denominator) / (2 * denominator));
}

export function applyBps(base: Minor, bps: number): Minor {
  assertMinor(base, 'base');
  assertMinor(bps, 'bps');
  return divRoundHalfUp(base * bps, 10_000);
}
```

`packages/domain/src/allocation.ts`:
```ts
import { assertMinor, type Minor } from './money';

export interface Share { id: string; weight: number }

/** Floor each proportional share, then hand out leftover units by largest remainder, ties by ascending id. */
export function allocateLargestRemainder(total: Minor, shares: Share[]): Map<string, Minor> {
  assertMinor(total, 'total');
  if (total < 0) throw new RangeError('total must be >= 0');
  shares.forEach((s) => assertMinor(s.weight, `weight of ${s.id}`));
  if (total === 0) return new Map(shares.map((s) => [s.id, 0]));
  const weightSum = shares.reduce((sum, s) => sum + s.weight, 0);
  if (shares.length === 0 || weightSum <= 0) throw new RangeError('cannot allocate a positive total without positive weights');
  const rows = shares.map((s) => {
    const exact = total * s.weight;
    return { id: s.id, units: Math.floor(exact / weightSum), remainder: exact % weightSum };
  });
  let left = total - rows.reduce((sum, r) => sum + r.units, 0);
  const order = [...rows].sort((a, b) => b.remainder - a.remainder || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const row of order) {
    if (left === 0) break;
    row.units += 1;
    left -= 1;
  }
  return new Map(rows.map((r) => [r.id, r.units]));
}
```

`packages/domain/src/pricing.ts`:
```ts
import { allocateLargestRemainder } from './allocation';
import { applyBps, assertMinor, type Minor } from './money';

export interface PriceLineInput { lineId: string; unitPriceMinor: Minor; quantity: number }
export interface PricingInput {
  lines: PriceLineInput[];
  orderDiscountMinor: Minor;
  serviceFeeBps: number;
  commissionBps: number;
  deliveryMinor: Minor;
  taxMinor: Minor;
}
export interface PricedLine { lineId: string; grossMinor: Minor; discountMinor: Minor; netMinor: Minor; serviceFeeMinor: Minor; commissionMinor: Minor }
export interface PricedOrder {
  lines: PricedLine[];
  grossProductMinor: Minor;
  discountMinor: Minor;
  netProductMinor: Minor;
  serviceFeeMinor: Minor;
  commissionMinor: Minor;
  deliveryMinor: Minor;
  taxMinor: Minor;
  totalMinor: Minor;
  makerPayableMinor: Minor;
  platformGrossMinor: Minor;
}

export function priceSellerOrder(input: PricingInput): PricedOrder {
  if (input.lines.length === 0) throw new RangeError('a seller order needs at least one line');
  for (const l of input.lines) {
    assertMinor(l.unitPriceMinor, `unit price of ${l.lineId}`);
    if (!Number.isInteger(l.quantity) || l.quantity < 1) throw new RangeError(`quantity of ${l.lineId} must be a positive integer`);
  }
  [input.orderDiscountMinor, input.deliveryMinor, input.taxMinor].forEach((v) => { assertMinor(v); if (v < 0) throw new RangeError('amounts must be >= 0'); });

  const gross = input.lines.map((l) => ({ lineId: l.lineId, grossMinor: l.unitPriceMinor * l.quantity }));
  const grossProductMinor = gross.reduce((s, l) => s + l.grossMinor, 0);
  if (input.orderDiscountMinor > grossProductMinor) throw new RangeError('discount exceeds product value');

  const discounts = allocateLargestRemainder(input.orderDiscountMinor, gross.map((l) => ({ id: l.lineId, weight: l.grossMinor })));
  const nets = gross.map((l) => ({ ...l, discountMinor: discounts.get(l.lineId)!, netMinor: l.grossMinor - discounts.get(l.lineId)! }));
  const netProductMinor = nets.reduce((s, l) => s + l.netMinor, 0);

  const serviceFeeMinor = applyBps(netProductMinor, input.serviceFeeBps);
  const commissionMinor = applyBps(netProductMinor, input.commissionBps);
  const byNet = nets.map((l) => ({ id: l.lineId, weight: l.netMinor }));
  const fees = allocateLargestRemainder(serviceFeeMinor, byNet);
  const commissions = allocateLargestRemainder(commissionMinor, byNet);

  return {
    lines: nets.map((l) => ({ ...l, serviceFeeMinor: fees.get(l.lineId)!, commissionMinor: commissions.get(l.lineId)! })),
    grossProductMinor,
    discountMinor: input.orderDiscountMinor,
    netProductMinor,
    serviceFeeMinor,
    commissionMinor,
    deliveryMinor: input.deliveryMinor,
    taxMinor: input.taxMinor,
    totalMinor: netProductMinor + serviceFeeMinor + input.deliveryMinor + input.taxMinor,
    makerPayableMinor: netProductMinor - commissionMinor + input.deliveryMinor,
    platformGrossMinor: serviceFeeMinor + commissionMinor,
  };
}
```

`packages/domain/src/deadlines.ts`:
```ts
/** The single boundary rule (p.10): an action is eligible while now < deadline. */
export function isOpen(now: Date, deadline: Date): boolean {
  return now.getTime() < deadline.getTime();
}

export function addMs(date: Date, ms: number): Date {
  return new Date(date.getTime() + ms);
}
```

`packages/domain/src/roles.ts`:
```ts
export const STAFF_ROLES = ['OWN', 'ADM', 'OPS', 'SUP', 'LEAD', 'COMP', 'FIN'] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];
```

`packages/domain/src/index.ts`:
```ts
export * from './money';
export * from './allocation';
export * from './pricing';
export * from './deadlines';
export * from './roles';
export * from './fingerprint';
export * from './calendar';
```

`packages/domain/src/fingerprint.ts`:
```ts
export interface FingerprintSeller { makerId: string; lines: { listingVersionId: string; quantity: number }[] }

/** Same basket gives the same text in any order. Server and apps use it to spot a request already sent from another device (DL-31). */
export function basketFingerprint(sellers: FingerprintSeller[]): string {
  return sellers.flatMap((s) => s.lines.map((l) => `${s.makerId}:${l.listingVersionId}:${l.quantity}`)).sort().join('|');
}
```

`packages/domain/test/fingerprint.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { basketFingerprint } from '../src';

describe('basketFingerprint', () => {
  it('ignores order and changes when a quantity changes', () => {
    const a = [{ makerId: 'A', lines: [{ listingVersionId: 'v1', quantity: 1 }] }, { makerId: 'B', lines: [{ listingVersionId: 'v3', quantity: 2 }] }];
    const b = [{ makerId: 'B', lines: [{ listingVersionId: 'v3', quantity: 2 }] }, { makerId: 'A', lines: [{ listingVersionId: 'v1', quantity: 1 }] }];
    expect(basketFingerprint(a)).toBe(basketFingerprint(b));
    expect(basketFingerprint(a)).not.toBe(basketFingerprint([{ makerId: 'A', lines: [{ listingVersionId: 'v1', quantity: 2 }] }]));
  });
});
```

`packages/domain/src/calendar.ts`:
```ts
/** Offset of `timeZone` from UTC at `instant`, in ms (negative west of Greenwich). Uses the runtime's IANA database. */
function zoneOffsetMs(instant: Date, timeZone: string): number {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(instant).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/** UTC instant of local midnight at the start of `localDate` (YYYY-MM-DD). Two passes settle days that change offset. */
function localMidnight(localDate: string, timeZone: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(localDate)) throw new RangeError(`invalid local date ${localDate}`);
  const [y, m, d] = localDate.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d);
  let t = guess - zoneOffsetMs(new Date(guess), timeZone);
  t = guess - zoneOffsetMs(new Date(t), timeZone);
  return new Date(t);
}

/** A12: one market-local business day as a half-open UTC interval [from, to). Never assume 24 hours or the device's zone. */
export function localDayRange(localDate: string, timeZone: string): { from: Date; to: Date; hours: number } {
  const [y, m, d] = localDate.split('-').map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  const from = localMidnight(localDate, timeZone);
  const to = localMidnight(next, timeZone);
  return { from, to, hours: (to.getTime() - from.getTime()) / 3600_000 };
}

/** Local wall time with its UTC offset, so the repeated hour on a fall-back day stays distinguishable. */
export function localTimeWithOffset(instant: Date, timeZone: string): string {
  const offset = zoneOffsetMs(instant, timeZone);
  const local = new Date(Math.floor(instant.getTime() / 1000) * 1000 + offset).toISOString().slice(0, 16);
  const sign = offset < 0 ? '-' : '+';
  const abs = Math.abs(offset) / 60_000;
  return `${local}${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}
```

`packages/domain/test/calendar.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { localDayRange, localTimeWithOffset } from '../src';

const NY = 'America/New_York';

describe('market-local business days (A12)', () => {
  it('turns a New York day into its half-open UTC interval', () => {
    expect(localDayRange('2026-12-07', NY)).toEqual({ from: new Date('2026-12-07T05:00:00Z'), to: new Date('2026-12-08T05:00:00Z'), hours: 24 });
  });

  it('has 23 hours on the spring-forward day and 25 on the fall-back day', () => {
    expect(localDayRange('2026-03-08', NY)).toEqual({ from: new Date('2026-03-08T05:00:00Z'), to: new Date('2026-03-09T04:00:00Z'), hours: 23 });
    expect(localDayRange('2026-11-01', NY)).toEqual({ from: new Date('2026-11-01T04:00:00Z'), to: new Date('2026-11-02T05:00:00Z'), hours: 25 });
  });

  it('keeps the two 01:30 instants of the fall-back day apart', () => {
    expect(localTimeWithOffset(new Date('2026-11-01T05:30:00Z'), NY)).toBe('2026-11-01T01:30-04:00');
    expect(localTimeWithOffset(new Date('2026-11-01T06:30:00Z'), NY)).toBe('2026-11-01T01:30-05:00');
  });
});
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `npm test -w @sah/domain`
Expected: PASS (money 8, pricing 5, fingerprint 1, calendar 3).

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat(domain): minor-unit money, largest-remainder allocation and seller-order pricing"
```

---

### Task 3: Payment provider port and deterministic fake (T08 prerequisite, T15)

**Files:**
- Create: `apps/api/src/modules/payments/provider.ts`
- Create: `apps/api/src/modules/payments/fake-provider.ts`
- Test: `apps/api/test/payments/fake-provider.test.ts`

**Interfaces:**
- Produces (provider.ts): `ChargeStatus`, `ChargeRequest`, `ChargeSnapshot`, `RefundRequest`, `RefundSnapshot`, `ProviderEvent`, `ProviderTransaction`, `PaymentSetup`, `PaymentProvider`, `ProviderUnavailableError`, `InvalidSignatureError` (exact shapes below).
- Produces (fake-provider.ts): `class FakePaymentProvider implements PaymentProvider` with test controls `scriptCharges(...outcomes)`, `scriptRefunds(...outcomes)`, `settleCharge(objectId, status)`, `settleRefund(objectId, status)`, `overrideNet(objectId, deltaMinor)`, `deferFees` + `revealFee(objectId)`, `chargeCount()`, `signEvent(type, objectId, eventId?)`, `calls`. A `requires_action` charge carries a `clientSecret`.

- [ ] **Step 1: Write the failing test**

`apps/api/test/payments/fake-provider.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { FakePaymentProvider } from '../../src/modules/payments/fake-provider';
import { InvalidSignatureError, ProviderUnavailableError } from '../../src/modules/payments/provider';

const req = (operationKey: string, paymentMethodRef = 'pm_fake_visa') => ({
  operationKey, amountMinor: 2120, currency: 'USD', customerRef: 'cus_fake_1', paymentMethodRef, metadata: {},
});

describe('FakePaymentProvider', () => {
  it('returns the same charge for the same operation key', async () => {
    const fake = new FakePaymentProvider();
    const a = await fake.createCharge(req('pay:o1:1'));
    const b = await fake.createCharge(req('pay:o1:1'));
    expect(a.objectId).toBe(b.objectId);
    expect(a).toMatchObject({ status: 'succeeded', feeMinor: 91, operationKey: 'pay:o1:1', environment: 'test' });
    expect(fake.chargeCount()).toBe(1);
  });

  it('declines pm_fake_declined', async () => {
    const fake = new FakePaymentProvider();
    expect(await fake.createCharge(req('pay:o2:1', 'pm_fake_declined'))).toMatchObject({ status: 'failed', failureCode: 'card_declined', feeMinor: null });
  });

  it('simulates a lost response: the charge exists and a same-key resend returns it', async () => {
    const fake = new FakePaymentProvider();
    fake.scriptCharges('lost_response');
    await expect(fake.createCharge(req('pay:o3:1'))).rejects.toBeInstanceOf(ProviderUnavailableError);
    expect(fake.chargeCount()).toBe(1);
    expect((await fake.createCharge(req('pay:o3:1'))).status).toBe('succeeded');
    expect(fake.chargeCount()).toBe(1);
  });

  it('simulates a transport error before the provider saw the request', async () => {
    const fake = new FakePaymentProvider();
    fake.scriptCharges('transport_error');
    await expect(fake.createCharge(req('pay:o4:1'))).rejects.toBeInstanceOf(ProviderUnavailableError);
    expect(fake.chargeCount()).toBe(0);
  });

  it('refunds idempotently by remedy key and refuses over-refund', async () => {
    const fake = new FakePaymentProvider();
    const charge = await fake.createCharge(req('pay:o5:1'));
    const r1 = await fake.createRefund({ remedyKey: 'r:1', chargeObjectId: charge.objectId, amountMinor: 2120 });
    const r2 = await fake.createRefund({ remedyKey: 'r:1', chargeObjectId: charge.objectId, amountMinor: 2120 });
    expect(r1.objectId).toBe(r2.objectId);
    await expect(fake.createRefund({ remedyKey: 'r:2', chargeObjectId: charge.objectId, amountMinor: 1 })).rejects.toThrow(/exceeds/);
  });

  it('signs and verifies events; rejects tampering', async () => {
    const fake = new FakePaymentProvider();
    const { rawBody, headers } = fake.signEvent('charge.updated', 'pi_fake_9', 'evt_1');
    expect(fake.verifyEvent(Buffer.from(rawBody), headers)).toEqual({ eventId: 'evt_1', type: 'charge.updated', objectId: 'pi_fake_9', account: 'acct_fake_platform', environment: 'test' });
    expect(() => fake.verifyEvent(Buffer.from(rawBody.replace('pi_fake_9', 'pi_fake_8')), headers)).toThrow(InvalidSignatureError);
  });

  it('gives a client secret only while bank verification is pending, and can report fees late', async () => {
    const fake = new FakePaymentProvider();
    fake.scriptCharges('requires_action');
    const pending = await fake.createCharge(req('pay:o7:1'));
    expect(pending).toMatchObject({ status: 'requires_action', clientSecret: `${pending.objectId}_secret_sandbox`, failureCode: 'authentication_required' });
    fake.settleCharge(pending.objectId, 'succeeded');
    expect((await fake.retrieveCharge(pending.objectId)).clientSecret).toBeNull();

    fake.deferFees = true;
    const late = await fake.createCharge(req('pay:o8:1'));
    expect(late).toMatchObject({ status: 'succeeded', feeMinor: null });
    fake.revealFee(late.objectId);
    expect((await fake.retrieveCharge(late.objectId)).feeMinor).toBe(91);
  });

  it('lists balance transactions with an injected net difference', async () => {
    const now = new Date('2026-12-07T15:00:00.000Z');
    const fake = new FakePaymentProvider({ now: () => now });
    const charge = await fake.createCharge(req('pay:o6:1'));
    fake.overrideNet(charge.objectId, -1);
    const txns = await fake.listTransactions({ from: new Date('2026-12-07T00:00:00Z'), to: new Date('2026-12-08T00:00:00Z') });
    expect(txns).toEqual([{ objectId: charge.objectId, kind: 'charge', amountMinor: 2120, feeMinor: 91, netMinor: 2028, currency: 'USD', createdAt: now }]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/payments/fake-provider.test.ts` (from `apps/api`)
Expected: FAIL, modules not found.

- [ ] **Step 3: Implement the port**

`apps/api/src/modules/payments/provider.ts`:
```ts
export type ChargeStatus = 'succeeded' | 'failed' | 'processing' | 'requires_action';

export interface ChargeRequest {
  operationKey: string;
  amountMinor: number;
  currency: string;
  customerRef: string;
  paymentMethodRef: string;
  metadata: Record<string, string>;
}

export interface ChargeSnapshot {
  objectId: string;
  status: ChargeStatus;
  amountMinor: number;
  currency: string;
  failureCode: string | null;
  feeMinor: number | null;
  account: string;
  environment: 'test' | 'live';
  operationKey: string | null;
  /** Only while status is 'requires_action': lets the customer's app finish bank verification on this same charge. Never logged. */
  clientSecret: string | null;
}

export interface RefundRequest { remedyKey: string; chargeObjectId: string; amountMinor: number }

export interface RefundSnapshot {
  objectId: string;
  status: 'succeeded' | 'pending' | 'failed';
  amountMinor: number;
  currency: string;
  chargeObjectId: string;
  remedyKey: string | null;
}

/** Normalized event. Adapters map provider-specific types onto these three. */
export interface ProviderEvent {
  eventId: string;
  type: 'charge.updated' | 'refund.updated' | 'other';
  objectId: string;
  account: string;
  environment: 'test' | 'live';
}

export interface ProviderTransaction {
  /** The provider's own balance-transaction ID. Reconciliation stores and dedupes by it (A12). */
  transactionId: string;
  objectId: string;
  kind: 'charge' | 'refund';
  amountMinor: number;
  feeMinor: number;
  netMinor: number;
  currency: string;
  createdAt: Date;
}

export interface PaymentSetup { customerRef: string; setupId: string; clientSecret: string }

export interface PaymentProvider {
  readonly name: 'fake' | 'stripe';
  readonly account: string;
  readonly environment: 'test';
  createPaymentSetup(customerRef: string | null, email: string): Promise<PaymentSetup>;
  /** Adapters must verify that setupId belongs to customerRef. */
  completePaymentSetup(setupId: string, customerRef: string): Promise<{ paymentMethodRef: string }>;
  /** Must be idempotent on operationKey: resending the same key returns the same charge. */
  createCharge(req: ChargeRequest): Promise<ChargeSnapshot>;
  retrieveCharge(objectId: string): Promise<ChargeSnapshot>;
  /** Must be idempotent on remedyKey. */
  createRefund(req: RefundRequest): Promise<RefundSnapshot>;
  retrieveRefund(objectId: string): Promise<RefundSnapshot>;
  verifyEvent(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): ProviderEvent;
  listTransactions(range: { from: Date; to: Date }): Promise<ProviderTransaction[]>;
}

/** Transport failure: the outcome at the provider is unknown. */
export class ProviderUnavailableError extends Error {}
export class InvalidSignatureError extends Error {}
```

- [ ] **Step 4: Implement the fake**

`apps/api/src/modules/payments/fake-provider.ts`:
```ts
import { createHmac, timingSafeEqual } from 'node:crypto';
import { divRoundHalfUp } from '@sah/domain';
import {
  InvalidSignatureError, ProviderUnavailableError,
  type ChargeRequest, type ChargeSnapshot, type PaymentProvider, type PaymentSetup,
  type ProviderEvent, type ProviderTransaction, type RefundRequest, type RefundSnapshot,
} from './provider';

export type ChargeScript = 'succeed' | 'fail' | 'requires_action' | 'processing' | 'transport_error' | 'lost_response';
export type RefundScript = 'succeed' | 'pending' | 'fail';

type StoredCharge = ChargeSnapshot & { createdAt: Date };
type StoredRefund = RefundSnapshot & { createdAt: Date };

export class FakePaymentProvider implements PaymentProvider {
  readonly name = 'fake' as const;
  readonly account = 'acct_fake_platform';
  readonly environment = 'test' as const;
  readonly calls = { createCharge: [] as ChargeRequest[], createRefund: [] as RefundRequest[] };
  feeBps = 290;
  feeFixedMinor = 30;
  /** When true, successful charges report feeMinor = null until revealFee() (Stripe can report the fee later). */
  deferFees = false;

  private seq = 0;
  private readonly hiddenFees = new Set<string>();
  private readonly charges = new Map<string, StoredCharge>();
  private readonly chargeByKey = new Map<string, string>();
  private readonly refunds = new Map<string, StoredRefund>();
  private readonly refundByKey = new Map<string, string>();
  private readonly chargeScript: ChargeScript[] = [];
  private readonly refundScript: RefundScript[] = [];
  private readonly netOverrides = new Map<string, number>();
  private readonly reportedAt = new Map<string, Date>();
  private readonly availableAt = new Map<string, Date>();
  private readonly currencyOverrides = new Map<string, string>();

  constructor(private readonly opts: { webhookSecret?: string; now?: () => Date } = {}) {}

  scriptCharges(...outcomes: ChargeScript[]): void { this.chargeScript.push(...outcomes); }
  scriptRefunds(...outcomes: RefundScript[]): void { this.refundScript.push(...outcomes); }
  overrideNet(objectId: string, deltaMinor: number): void { this.netOverrides.set(objectId, deltaMinor); }
  /** Sets the time the provider's report gives this charge or refund, which can differ from when we applied it (A12). */
  setReportedAt(objectId: string, at: Date): void { this.reportedAt.set(objectId, at); }
  /** The provider's report lists this movement only from `at` on (a late report, A12). */
  setAvailableAt(objectId: string, at: Date): void { this.availableAt.set(objectId, at); }
  /** The provider reports this movement in another currency (A12). */
  overrideCurrency(objectId: string, currency: string): void { this.currencyOverrides.set(objectId, currency); }
  chargeCount(): number { return this.charges.size; }

  async createPaymentSetup(customerRef: string | null): Promise<PaymentSetup> {
    const id = ++this.seq;
    return { customerRef: customerRef ?? `cus_fake_${id}`, setupId: `seti_fake_${id}`, clientSecret: `seti_fake_${id}_secret_sandbox` };
  }

  async completePaymentSetup(): Promise<{ paymentMethodRef: string }> {
    return { paymentMethodRef: 'pm_fake_visa' };
  }

  async createCharge(req: ChargeRequest): Promise<ChargeSnapshot> {
    this.calls.createCharge.push(req);
    const existing = this.chargeByKey.get(req.operationKey);
    if (existing) return this.chargeSnapshot(existing);
    const outcome = this.chargeScript.shift() ?? (req.paymentMethodRef === 'pm_fake_declined' ? 'fail' : 'succeed');
    if (outcome === 'transport_error') throw new ProviderUnavailableError('fake: connection failed before the provider saw the request');
    const objectId = `pi_fake_${++this.seq}`;
    const status = outcome === 'fail' ? 'failed' : outcome === 'requires_action' ? 'requires_action' : outcome === 'processing' ? 'processing' : 'succeeded';
    this.charges.set(objectId, {
      objectId,
      status,
      amountMinor: req.amountMinor,
      currency: req.currency,
      failureCode: status === 'failed' ? 'card_declined' : status === 'requires_action' ? 'authentication_required' : null,
      feeMinor: status === 'succeeded' ? this.fee(req.amountMinor) : null,
      account: this.account,
      environment: 'test',
      operationKey: req.operationKey,
      clientSecret: status === 'requires_action' ? `${objectId}_secret_sandbox` : null,
      createdAt: this.now(),
    });
    if (this.deferFees) this.hiddenFees.add(objectId);
    this.chargeByKey.set(req.operationKey, objectId);
    if (outcome === 'lost_response') throw new ProviderUnavailableError('fake: response lost after the provider created the charge');
    return this.chargeSnapshot(objectId);
  }

  /** Simulates an asynchronous provider outcome for a 'processing' charge. */
  settleCharge(objectId: string, status: 'succeeded' | 'failed'): void {
    const c = this.mustCharge(objectId);
    c.status = status;
    c.feeMinor = status === 'succeeded' ? this.fee(c.amountMinor) : null;
    c.failureCode = status === 'failed' ? 'card_declined' : null;
    c.clientSecret = null;
  }

  /** Ends a deferFees delay for one charge. */
  revealFee(objectId: string): void {
    this.hiddenFees.delete(objectId);
  }

  /** Simulates the bank asking the customer to verify a charge that was still processing. */
  requireAction(objectId: string): void {
    const c = this.mustCharge(objectId);
    c.status = 'requires_action';
    c.failureCode = 'authentication_required';
    c.clientSecret = `${objectId}_secret_sandbox`;
  }

  async retrieveCharge(objectId: string): Promise<ChargeSnapshot> {
    return this.chargeSnapshot(objectId);
  }

  async createRefund(req: RefundRequest): Promise<RefundSnapshot> {
    this.calls.createRefund.push(req);
    const existing = this.refundByKey.get(req.remedyKey);
    if (existing) return this.refundSnapshot(existing);
    const charge = this.mustCharge(req.chargeObjectId);
    if (charge.status !== 'succeeded') throw new Error(`fake: cannot refund ${req.chargeObjectId} in status ${charge.status}`);
    const already = [...this.refunds.values()]
      .filter((r) => r.chargeObjectId === req.chargeObjectId && r.status !== 'failed')
      .reduce((s, r) => s + r.amountMinor, 0);
    if (already + req.amountMinor > charge.amountMinor) throw new Error('fake: refund exceeds captured amount');
    const outcome = this.refundScript.shift() ?? 'succeed';
    const objectId = `re_fake_${++this.seq}`;
    this.refunds.set(objectId, {
      objectId,
      status: outcome === 'succeed' ? 'succeeded' : outcome === 'pending' ? 'pending' : 'failed',
      amountMinor: req.amountMinor,
      currency: charge.currency,
      chargeObjectId: req.chargeObjectId,
      remedyKey: req.remedyKey,
      createdAt: this.now(),
    });
    this.refundByKey.set(req.remedyKey, objectId);
    return this.refundSnapshot(objectId);
  }

  settleRefund(objectId: string, status: 'succeeded' | 'failed'): void {
    const r = this.refunds.get(objectId);
    if (!r) throw new Error(`fake: unknown refund ${objectId}`);
    r.status = status;
  }

  async retrieveRefund(objectId: string): Promise<RefundSnapshot> {
    return this.refundSnapshot(objectId);
  }

  signEvent(type: ProviderEvent['type'], objectId: string, eventId = `evt_fake_${++this.seq}`): { rawBody: string; headers: Record<string, string> } {
    const rawBody = JSON.stringify({ id: eventId, type, objectId, account: this.account, livemode: false });
    return { rawBody, headers: { 'content-type': 'application/json', 'x-fake-signature': this.sign(rawBody) } };
  }

  verifyEvent(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): ProviderEvent {
    const given = headers['x-fake-signature'];
    if (typeof given !== 'string') throw new InvalidSignatureError('missing signature');
    const expected = Buffer.from(this.sign(rawBody.toString('utf8')), 'hex');
    const actual = Buffer.from(given, 'hex');
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new InvalidSignatureError('signature mismatch');
    const body = JSON.parse(rawBody.toString('utf8')) as { id: string; type: ProviderEvent['type']; objectId: string; account: string; livemode: boolean };
    return { eventId: body.id, type: body.type, objectId: body.objectId, account: body.account, environment: body.livemode ? 'live' : 'test' };
  }

  async listTransactions(range: { from: Date; to: Date }): Promise<ProviderTransaction[]> {
    const inRange = (d: Date) => d >= range.from && d < range.to;
    const at = (objectId: string, fallback: Date) => this.reportedAt.get(objectId) ?? fallback;
    const hidden = (objectId: string) => { const a = this.availableAt.get(objectId); return a !== undefined && this.now() < a; };
    const out: ProviderTransaction[] = [];
    for (const c of this.charges.values()) {
      if (c.status !== 'succeeded' || !inRange(at(c.objectId, c.createdAt)) || hidden(c.objectId)) continue;
      const fee = c.feeMinor ?? 0;
      out.push({ transactionId: `txn_fake_${c.objectId}`, objectId: c.objectId, kind: 'charge', amountMinor: c.amountMinor, feeMinor: fee, netMinor: c.amountMinor - fee + (this.netOverrides.get(c.objectId) ?? 0), currency: this.currencyOverrides.get(c.objectId) ?? c.currency, createdAt: at(c.objectId, c.createdAt) });
    }
    for (const r of this.refunds.values()) {
      if (r.status !== 'succeeded' || !inRange(at(r.objectId, r.createdAt)) || hidden(r.objectId)) continue;
      out.push({ transactionId: `txn_fake_${r.objectId}`, objectId: r.objectId, kind: 'refund', amountMinor: -r.amountMinor, feeMinor: 0, netMinor: -r.amountMinor, currency: r.currency, createdAt: at(r.objectId, r.createdAt) });
    }
    return out;
  }

  private now(): Date { return this.opts.now ? this.opts.now() : new Date(); }
  private sign(body: string): string { return createHmac('sha256', this.opts.webhookSecret ?? 'whsec_fake_local').update(body).digest('hex'); }
  private fee(amountMinor: number): number { return divRoundHalfUp(amountMinor * this.feeBps, 10_000) + this.feeFixedMinor; }
  private mustCharge(objectId: string): StoredCharge {
    const c = this.charges.get(objectId);
    if (!c) throw new Error(`fake: unknown charge ${objectId}`);
    return c;
  }
  private chargeSnapshot(objectId: string): ChargeSnapshot {
    const { createdAt: _createdAt, ...snapshot } = this.mustCharge(objectId);
    return { ...snapshot, feeMinor: this.hiddenFees.has(objectId) ? null : snapshot.feeMinor };
  }
  private refundSnapshot(objectId: string): RefundSnapshot {
    const r = this.refunds.get(objectId);
    if (!r) throw new Error(`fake: unknown refund ${objectId}`);
    const { createdAt: _createdAt, ...snapshot } = r;
    return { ...snapshot };
  }
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npx vitest run test/payments/fake-provider.test.ts`
Expected: PASS, 8 tests.

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat(payments): provider port and deterministic fake provider"
```

---

### Task 4: Platform kernel — transactions, idempotent commands, audit, outbox, jobs, notifications (T01, T15)

> **R2 tickets (Codex engineering review, 26 November 2026).** Each ticket is built test-first: write the acceptance test, watch it fail, then make the change. The owner builds, the reviewer reviews, and for anything that moves money the named human engineering owner signs off before merge. QA records the acceptance case only on the integrated build. Status: ticketed, not yet built or run.
>
> | Ticket | Case | Finding | Owner / reviewer | Acceptance test (write first) | Required change |
> |---|---|---|---|---|---|
> | R2-04a | A11 | A queued job renews its lease on entry, but a handler can still run past its lease after it starts. | Platform / Finance | `jobs.test.ts`: "refuses the business effect of a handler that lost its lease while it ran". Pause a handler after it starts, expire its lease, let a second worker reclaim and finish the job, then resume the first. Expect one business effect; the first worker's `completeJob` returns false and its effect is refused. | Pass `{ assertLease }` to every handler. A handler calls it immediately before any external effect or irreversible write; it re-checks `lease_token` under `FOR UPDATE` and throws `LeaseLost`. External effects stay keyed by the operation, so a refused effect can never be repeated twice. |
>
> **R3 clarification (R2-04a).** The lease check and the local business write are one atomic step: the handler's write runs in the transaction that re-checks `lease_token` under `FOR UPDATE`, so a lost lease rolls the write back. External operations keep stable keys derived from the operation, never from the worker or its attempt.

**Files:**
- Create: `apps/api/src/db/migrations/002_platform.sql`
- Create: `apps/api/src/platform/clock.ts`, `errors.ts`, `deps.ts`, `idempotency.ts`, `operations.ts`, `audit.ts`, `outbox.ts`, `notifications.ts`, `jobs.ts`
- Create: `apps/api/src/jobs/registry.ts`
- Test: `apps/api/test/platform/kernel.test.ts`

**Interfaces:**
- Consumes: `Pool`, `Tx`, `Queryable`, `withTx` (Task 1); `Config` (Task 1); `PaymentProvider`, `FakePaymentProvider` (Task 3).
- Produces:
  - `interface Clock { now(): Date }`, `systemClock`, `class FakeClock { constructor(iso?); now(); set(iso); advance(ms) }`
  - `class DomainError(code, httpStatus, details?)` and `err.{unauthenticated, forbidden, notFound, conflict, gone, invalid, tooMany, unavailable}`
  - `interface Deps { pool: Pool; clock: Clock; config: Config; payments: PaymentProvider }`
  - `interface CommandResult { statusCode: number; body: unknown }`; `runIdempotent(tx, {actorId, verb, key, body, now}, handler) → CommandResult & {replayed}`
  - `createOperation(db, {kind, subjectId, visibleTo, now}) → string`; `settleOperation(db, {operationId, status, result, now})`; `getOperationFor(db, operationId, personId)`
  - `recordAudit(db, AuditEntry)`; `appendOutbox(db, OutboxEvent)`; `notify(db, NotificationInput) → boolean`; `listNotifications(db, recipientId)`
  - `enqueueJob(db, {kind, operationKey, payload, dueAt, now, maxAttempts?}) → boolean`, `claimJobs(pool, {now, limit?, leaseMs?, excludeKinds?}) → Job[]` (each claim gets a new `leaseToken`), `completeJob(db, job, now) → boolean`, `failJob(db, job, {now, error}) → boolean`, `renewLease(db, job, {now, leaseMs}) → boolean` (all three return false once another worker holds the claim, A11), `runDueJobs(deps, handlers, {limit?, fenced?}) → number`, `drainJobs(deps, handlers, {maxRounds?, fenced?}) → number`, `class RetryLater(reason, delayMs?)`, `EXTERNAL_EFFECT_JOB_KINDS`, `type JobHandler = (job: Job, deps: Deps) => Promise<void>`
  - `jobHandlers: Record<string, JobHandler>` (empty now; later tasks add entries)

- [ ] **Step 1: Write the migration**

`apps/api/src/db/migrations/002_platform.sql`:
```sql
CREATE FUNCTION forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'append-only table %', TG_TABLE_NAME;
END $$;

CREATE TABLE persons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  display_name text NOT NULL,
  email text NOT NULL UNIQUE,
  preferred_language text NOT NULL DEFAULT 'en' CHECK (preferred_language IN ('en', 'ar')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL,
  subject_id uuid,
  visible_to uuid[] NOT NULL DEFAULT '{}',
  status text NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed')),
  result jsonb,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE TABLE commands (
  actor_id uuid NOT NULL REFERENCES persons(id),
  verb text NOT NULL,
  idempotency_key text NOT NULL,
  body_digest text NOT NULL,
  status_code int NOT NULL,
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (actor_id, verb, idempotency_key)
);

CREATE TABLE audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid REFERENCES persons(id),
  actor_kind text NOT NULL CHECK (actor_kind IN ('person', 'service')),
  action text NOT NULL,
  subject_type text NOT NULL,
  subject_id uuid NOT NULL,
  market_id uuid,
  before jsonb,
  after jsonb,
  reason text,
  at timestamptz NOT NULL
);
CREATE INDEX audit_events_subject ON audit_events (subject_type, subject_id, at);
CREATE TRIGGER audit_events_append_only BEFORE UPDATE OR DELETE ON audit_events FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type text NOT NULL,
  aggregate_type text NOT NULL,
  aggregate_id uuid NOT NULL,
  aggregate_version int NOT NULL,
  market_id uuid,
  payload jsonb NOT NULL,
  occurred_at timestamptz NOT NULL,
  published_at timestamptz
);
CREATE INDEX outbox_aggregate ON outbox (aggregate_type, aggregate_id, occurred_at);

CREATE TABLE jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL,
  operation_key text NOT NULL UNIQUE,
  payload jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('ready', 'leased', 'done', 'dead')),
  due_at timestamptz NOT NULL,
  lease_expires_at timestamptz,
  lease_token uuid, -- A11: changes on every claim; only the current holder may finish, fail or renew the job
  attempts int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL DEFAULT 8,
  last_error text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX jobs_claimable ON jobs (due_at) WHERE status IN ('ready', 'leased');

CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recipient_id uuid NOT NULL REFERENCES persons(id),
  event_key text NOT NULL,
  channel text NOT NULL CHECK (channel IN ('in_app', 'email', 'push')),
  kind text NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL,
  attempted_at timestamptz,
  delivered_at timestamptz,
  UNIQUE (recipient_id, event_key, channel)
);
```

- [ ] **Step 2: Write the failing kernel test**

`apps/api/test/platform/kernel.test.ts`:
```ts
import { beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Pool } from '../../src/db/pool';
import { loadConfig } from '../../src/config';
import { FakeClock } from '../../src/platform/clock';
import type { Deps } from '../../src/platform/deps';
import { runIdempotent } from '../../src/platform/idempotency';
import { claimJobs, completeJob, enqueueJob, failJob, renewLease, runDueJobs, type JobHandler } from '../../src/platform/jobs';
import { notify } from '../../src/platform/notifications';
import { recordAudit } from '../../src/platform/audit';
import { FakePaymentProvider } from '../../src/modules/payments/fake-provider';
import { resetDb, testPool } from '../helpers/db';

let pool: Pool;
let clock: FakeClock;
let deps: Deps;
let personId: string;

beforeEach(async () => {
  pool = await testPool();
  await resetDb(pool);
  clock = new FakeClock('2026-12-07T15:00:00.000Z');
  deps = { pool, clock, config: loadConfig(), payments: new FakePaymentProvider() };
  personId = (await pool.query(`INSERT INTO persons (display_name, email) VALUES ('Kernel Test', 'kernel@example.test') RETURNING id`)).rows[0].id;
});

describe('idempotent commands', () => {
  it('replays the first result and rejects a changed body', async () => {
    let calls = 0;
    const run = (body: unknown) => withTx(pool, (tx) =>
      runIdempotent(tx, { actorId: personId, verb: 'test.verb', key: 'key-12345', body, now: clock.now() }, async () => {
        calls += 1;
        return { statusCode: 201, body: { n: calls } };
      }));
    expect(await run({ a: 1, b: 2 })).toEqual({ statusCode: 201, body: { n: 1 }, replayed: false });
    expect(await run({ b: 2, a: 1 })).toEqual({ statusCode: 201, body: { n: 1 }, replayed: true });
    await expect(run({ a: 2 })).rejects.toMatchObject({ code: 'idempotency_key_reused', httpStatus: 409 });
    expect(calls).toBe(1);
  });
});

describe('jobs', () => {
  it('dedupes by operation key and waits for the due time', async () => {
    const dueAt = new Date('2026-12-07T15:05:00.000Z');
    expect(await enqueueJob(pool, { kind: 'test.echo', operationKey: 'echo:1', payload: { v: 1 }, dueAt, now: clock.now() })).toBe(true);
    expect(await enqueueJob(pool, { kind: 'test.echo', operationKey: 'echo:1', payload: { v: 2 }, dueAt, now: clock.now() })).toBe(false);
    const seen: unknown[] = [];
    const handlers: Record<string, JobHandler> = { 'test.echo': async (job) => { seen.push(job.payload); } };
    clock.set('2026-12-07T15:04:59.999Z');
    expect(await runDueJobs(deps, handlers)).toBe(0);
    clock.set('2026-12-07T15:05:00.000Z');
    expect(await runDueJobs(deps, handlers)).toBe(1);
    expect(await runDueJobs(deps, handlers)).toBe(0);
    expect(seen).toEqual([{ v: 1 }]);
  });

  it('reclaims a job whose lease expired after a worker crash', async () => {
    await enqueueJob(pool, { kind: 'test.echo', operationKey: 'echo:2', payload: {}, dueAt: clock.now(), now: clock.now() });
    const [job] = await claimJobs(pool, { now: clock.now(), leaseMs: 60_000 });
    expect(await claimJobs(pool, { now: clock.now() })).toHaveLength(0);
    clock.advance(60_000);
    const reclaimed = await claimJobs(pool, { now: clock.now() });
    expect(reclaimed.map((j) => j.id)).toEqual([job.id]);
    expect(reclaimed[0].attempts).toBe(2);
  });

  it('skips a job whose lease ran out while an earlier job in the same batch was running (A11)', async () => {
    const seen: string[] = [];
    const handlers: Record<string, JobHandler> = {
      'test.slow': async () => { seen.push('slow'); clock.advance(61_000); },
      'test.echo': async () => { seen.push('echo'); },
    };
    await enqueueJob(pool, { kind: 'test.slow', operationKey: 'slow:1', payload: {}, dueAt: clock.now(), now: clock.now() });
    await enqueueJob(pool, { kind: 'test.echo', operationKey: 'echo:after-slow', payload: {}, dueAt: new Date(clock.now().getTime() + 1), now: clock.now() });
    clock.advance(1);
    await runDueJobs(deps, handlers);
    expect(seen).toEqual(['slow']); // echo's lease expired before its turn, so this worker left it alone
    await runDueJobs(deps, handlers);
    expect(seen).toEqual(['slow', 'echo']); // reclaimed and run once
  });

  it('never lets a worker whose lease expired finish, fail or renew a job another worker reclaimed (A11)', async () => {
    await enqueueJob(pool, { kind: 'test.echo', operationKey: 'echo:lease', payload: {}, dueAt: clock.now(), now: clock.now() });
    const [l1] = await claimJobs(pool, { now: clock.now(), leaseMs: 60_000 });
    clock.advance(60_000);
    const [l2] = await claimJobs(pool, { now: clock.now(), leaseMs: 60_000 });
    expect(l2.id).toBe(l1.id);
    expect(l2.leaseToken).not.toBe(l1.leaseToken);
    expect(await completeJob(pool, l1, clock.now())).toBe(false);
    expect(await failJob(pool, l1, { now: clock.now(), error: new Error('stale') })).toBe(false);
    expect(await renewLease(pool, l1, { now: clock.now(), leaseMs: 60_000 })).toBe(false);
    expect((await pool.query(`SELECT status, last_error FROM jobs WHERE id = $1`, [l1.id])).rows[0]).toEqual({ status: 'leased', last_error: null });
    expect(await renewLease(pool, l2, { now: clock.now(), leaseMs: 60_000 })).toBe(true);
    expect(await completeJob(pool, l2, clock.now())).toBe(true);
    expect((await pool.query(`SELECT status FROM jobs WHERE id = $1`, [l1.id])).rows[0].status).toBe('done');
  });

  it('moves a job to dead after its attempt budget', async () => {
    await enqueueJob(pool, { kind: 'test.fail', operationKey: 'fail:1', payload: {}, dueAt: clock.now(), now: clock.now(), maxAttempts: 2 });
    const handlers: Record<string, JobHandler> = { 'test.fail': async () => { throw new Error('boom'); } };
    await runDueJobs(deps, handlers);
    clock.advance(10 * 60_000);
    await runDueJobs(deps, handlers);
    const { rows } = await pool.query(`SELECT status, attempts, last_error FROM jobs WHERE operation_key = 'fail:1'`);
    expect(rows[0]).toMatchObject({ status: 'dead', attempts: 2, last_error: 'boom' });
  });

  it('does not claim external-effect kinds when fenced', async () => {
    await enqueueJob(pool, { kind: 'payment.start', operationKey: 'pay:x', payload: {}, dueAt: clock.now(), now: clock.now() });
    expect(await runDueJobs(deps, {}, { fenced: true })).toBe(0);
  });
});

describe('notifications and audit', () => {
  it('records one notification per recipient, event and channel', async () => {
    const n = { recipientId: personId, eventKey: 'order.released:o1', kind: 'order.released', payload: {}, now: clock.now() };
    expect(await notify(pool, n)).toBe(true);
    expect(await notify(pool, n)).toBe(false);
  });

  it('keeps audit events append-only', async () => {
    await recordAudit(pool, { actorId: personId, action: 'test.action', subjectType: 'person', subjectId: personId, at: clock.now() });
    await expect(pool.query(`UPDATE audit_events SET reason = 'edited'`)).rejects.toThrow(/append-only/);
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npx vitest run test/platform/kernel.test.ts`
Expected: FAIL, platform modules not found.

- [ ] **Step 4: Implement the kernel**

`apps/api/src/platform/clock.ts`:
```ts
export interface Clock { now(): Date }

export const systemClock: Clock = { now: () => new Date() };

export class FakeClock implements Clock {
  private t: number;
  constructor(iso = '2026-12-07T15:00:00.000Z') { this.t = Date.parse(iso); }
  now(): Date { return new Date(this.t); }
  set(iso: string): void { this.t = Date.parse(iso); }
  advance(ms: number): void { this.t += ms; }
}
```

`apps/api/src/platform/errors.ts`:
```ts
export class DomainError extends Error {
  constructor(readonly code: string, readonly httpStatus: number, readonly details: Record<string, unknown> = {}) {
    super(code);
  }
}

export const err = {
  unauthenticated: () => new DomainError('unauthenticated', 401),
  forbidden: (code = 'forbidden', details?: Record<string, unknown>) => new DomainError(code, 403, details),
  notFound: (code = 'not_found') => new DomainError(code, 404),
  conflict: (code: string, details?: Record<string, unknown>) => new DomainError(code, 409, details),
  gone: (code: string, details?: Record<string, unknown>) => new DomainError(code, 410, details),
  invalid: (code: string, details?: Record<string, unknown>) => new DomainError(code, 422, details),
  tooMany: (code: string, details?: Record<string, unknown>) => new DomainError(code, 429, details),
  unavailable: (code: string, details?: Record<string, unknown>) => new DomainError(code, 503, details),
};
```

`apps/api/src/platform/deps.ts`:
```ts
import type { Config } from '../config';
import type { Pool } from '../db/pool';
import type { PaymentProvider } from '../modules/payments/provider';
import type { Clock } from './clock';

export interface Deps {
  pool: Pool;
  clock: Clock;
  config: Config;
  payments: PaymentProvider;
}
```

`apps/api/src/platform/idempotency.ts`:
```ts
import { createHash } from 'node:crypto';
import type { Tx } from '../db/pool';
import { err } from './errors';

export interface CommandResult { statusCode: number; body: unknown }

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).filter((k) => obj[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

export function digest(body: unknown): string {
  return createHash('sha256').update(stableStringify(body)).digest('hex');
}

/**
 * Runs handler once per (actor, verb, key). A DomainError thrown by the handler rolls the
 * transaction back and records nothing, so the client may retry the same key.
 */
export async function runIdempotent(
  tx: Tx,
  cmd: { actorId: string; verb: string; key: string; body: unknown; now: Date },
  handler: () => Promise<CommandResult>,
): Promise<CommandResult & { replayed: boolean }> {
  const bodyDigest = digest(cmd.body);
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${cmd.actorId}:${cmd.verb}:${cmd.key}`]);
  const prior = await tx.query<{ body_digest: string; status_code: number; response: unknown }>(
    'SELECT body_digest, status_code, response FROM commands WHERE actor_id = $1 AND verb = $2 AND idempotency_key = $3',
    [cmd.actorId, cmd.verb, cmd.key],
  );
  if (prior.rowCount) {
    if (prior.rows[0].body_digest !== bodyDigest) throw err.conflict('idempotency_key_reused');
    return { statusCode: prior.rows[0].status_code, body: prior.rows[0].response, replayed: true };
  }
  const result = await handler();
  await tx.query(
    `INSERT INTO commands (actor_id, verb, idempotency_key, body_digest, status_code, response, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [cmd.actorId, cmd.verb, cmd.key, bodyDigest, result.statusCode, JSON.stringify(result.body ?? null), cmd.now],
  );
  return { ...result, replayed: false };
}
```

`apps/api/src/platform/operations.ts`:
```ts
import type { Queryable } from '../db/pool';
import { err } from './errors';

export interface OperationView { id: string; kind: string; status: 'pending' | 'succeeded' | 'failed'; result: unknown; updatedAt: Date }

export async function createOperation(db: Queryable, input: { kind: string; subjectId: string; visibleTo: string[]; now: Date }): Promise<string> {
  const r = await db.query<{ id: string }>(
    `INSERT INTO operations (kind, subject_id, visible_to, status, created_at, updated_at) VALUES ($1, $2, $3, 'pending', $4, $4) RETURNING id`,
    [input.kind, input.subjectId, input.visibleTo, input.now],
  );
  return r.rows[0].id;
}

export async function settleOperation(db: Queryable, input: { operationId: string; status: 'succeeded' | 'failed'; result: unknown; now: Date }): Promise<void> {
  await db.query(`UPDATE operations SET status = $2, result = $3, updated_at = $4 WHERE id = $1 AND status = 'pending'`,
    [input.operationId, input.status, JSON.stringify(input.result), input.now]);
}

export async function getOperationFor(db: Queryable, operationId: string, personId: string): Promise<OperationView> {
  const r = await db.query<OperationView>(
    `SELECT id, kind, status, result, updated_at AS "updatedAt" FROM operations WHERE id = $1 AND $2 = ANY(visible_to)`,
    [operationId, personId],
  );
  if (!r.rowCount) throw err.notFound('operation_not_found');
  return r.rows[0];
}
```

`apps/api/src/platform/audit.ts`:
```ts
import type { Queryable } from '../db/pool';

export interface AuditEntry {
  actorId: string | null;
  action: string;
  subjectType: string;
  subjectId: string;
  marketId?: string | null;
  before?: unknown;
  after?: unknown;
  reason?: string | null;
  at: Date;
}

export async function recordAudit(db: Queryable, e: AuditEntry): Promise<void> {
  await db.query(
    `INSERT INTO audit_events (actor_id, actor_kind, action, subject_type, subject_id, market_id, before, after, reason, at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [e.actorId, e.actorId ? 'person' : 'service', e.action, e.subjectType, e.subjectId, e.marketId ?? null,
      e.before === undefined ? null : JSON.stringify(e.before), e.after === undefined ? null : JSON.stringify(e.after), e.reason ?? null, e.at],
  );
}
```

`apps/api/src/platform/outbox.ts`:
```ts
import type { Queryable } from '../db/pool';

export interface OutboxEvent {
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  aggregateVersion: number;
  marketId: string | null;
  payload: Record<string, unknown>;
  occurredAt: Date;
}

export async function appendOutbox(db: Queryable, e: OutboxEvent): Promise<void> {
  await db.query(
    `INSERT INTO outbox (event_type, aggregate_type, aggregate_id, aggregate_version, market_id, payload, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [e.eventType, e.aggregateType, e.aggregateId, e.aggregateVersion, e.marketId, JSON.stringify(e.payload), e.occurredAt],
  );
}
```

`apps/api/src/platform/notifications.ts`:
```ts
import type { Queryable } from '../db/pool';

export interface NotificationInput {
  recipientId: string;
  eventKey: string;
  kind: string;
  /** Never put codes, exact addresses or allergy notes here: payloads may reach lock screens. */
  payload: Record<string, unknown>;
  now: Date;
  channel?: 'in_app' | 'email' | 'push';
}

export async function notify(db: Queryable, n: NotificationInput): Promise<boolean> {
  const r = await db.query(
    `INSERT INTO notifications (recipient_id, event_key, channel, kind, payload, created_at)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (recipient_id, event_key, channel) DO NOTHING`,
    [n.recipientId, n.eventKey, n.channel ?? 'in_app', n.kind, JSON.stringify(n.payload), n.now],
  );
  return r.rowCount === 1;
}

export async function listNotifications(db: Queryable, recipientId: string, limit = 50) {
  const r = await db.query(
    `SELECT id, kind, event_key AS "eventKey", payload, created_at AS "createdAt"
     FROM notifications WHERE recipient_id = $1 AND channel = 'in_app' ORDER BY created_at DESC LIMIT $2`,
    [recipientId, limit],
  );
  return r.rows;
}
```

`apps/api/src/platform/jobs.ts`:
```ts
import type { Pool, Queryable } from '../db/pool';
import type { Deps } from './deps';

export interface Job {
  id: string;
  kind: string;
  operationKey: string;
  payload: Record<string, unknown>;
  attempts: number;
  maxAttempts: number;
  dueAt: Date;
  /** Set by claimJobs. Finishing, failing or renewing requires the current token, so a worker that lost its lease cannot overwrite a newer claim (A11). */
  leaseToken?: string;
}

export type JobHandler = (job: Job, deps: Deps) => Promise<void>;

/** Throw from a handler to retry later without treating it as a crash. */
export class RetryLater extends Error {
  constructor(reason: string, readonly delayMs?: number) { super(reason); }
}

/** Jobs that call providers, including webhook processing, which re-reads payment state from the provider. A fenced worker (restore drill) never claims them. */
export const EXTERNAL_EFFECT_JOB_KINDS = ['payment.start', 'payment.reconcile', 'refund.send', 'provider_event.process'] as const;

const JOB_COLUMNS = `id, kind, operation_key AS "operationKey", payload, attempts, max_attempts AS "maxAttempts", due_at AS "dueAt", lease_token AS "leaseToken"`;

export async function enqueueJob(db: Queryable, input: {
  kind: string; operationKey: string; payload: Record<string, unknown>; dueAt: Date; now: Date; maxAttempts?: number;
}): Promise<boolean> {
  const r = await db.query(
    `INSERT INTO jobs (kind, operation_key, payload, status, due_at, max_attempts, created_at, updated_at)
     VALUES ($1, $2, $3, 'ready', $4, $5, $6, $6) ON CONFLICT (operation_key) DO NOTHING`,
    [input.kind, input.operationKey, JSON.stringify(input.payload), input.dueAt, input.maxAttempts ?? 8, input.now],
  );
  return r.rowCount === 1;
}

export async function claimJobs(pool: Pool, input: { now: Date; limit?: number; leaseMs?: number; excludeKinds?: readonly string[] }): Promise<Job[]> {
  const leaseUntil = new Date(input.now.getTime() + (input.leaseMs ?? 60_000));
  const r = await pool.query<Job>(
    `UPDATE jobs SET status = 'leased', lease_expires_at = $2, lease_token = gen_random_uuid(), attempts = attempts + 1, updated_at = $1
     WHERE id IN (
       SELECT id FROM jobs
       WHERE ((status = 'ready' AND due_at <= $1) OR (status = 'leased' AND lease_expires_at <= $1))
         AND NOT (kind = ANY($4::text[]))
       ORDER BY due_at, id
       LIMIT $3
       FOR UPDATE SKIP LOCKED)
     RETURNING ${JOB_COLUMNS}`,
    [input.now, leaseUntil, input.limit ?? 10, [...(input.excludeKinds ?? [])]],
  );
  return r.rows.sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime());
}

/** Only the current claim holder may finish the job. Zero rows means another worker reclaimed it: report, never overwrite (A11). */
export async function completeJob(db: Queryable, job: Pick<Job, 'id' | 'leaseToken'>, now: Date): Promise<boolean> {
  const r = await db.query(
    `UPDATE jobs SET status = 'done', lease_expires_at = NULL, lease_token = NULL, updated_at = $3 WHERE id = $1 AND status = 'leased' AND lease_token = $2`,
    [job.id, job.leaseToken ?? null, now]);
  return r.rowCount === 1;
}

export async function failJob(db: Queryable, job: Job, input: { now: Date; error: unknown; random?: () => number }): Promise<boolean> {
  const message = input.error instanceof Error ? input.error.message : String(input.error);
  if (job.attempts >= job.maxAttempts) {
    const r = await db.query(
      `UPDATE jobs SET status = 'dead', lease_expires_at = NULL, lease_token = NULL, last_error = $3, updated_at = $4 WHERE id = $1 AND status = 'leased' AND lease_token = $2`,
      [job.id, job.leaseToken ?? null, message, input.now]);
    return r.rowCount === 1;
  }
  const backoff = Math.min(2 ** job.attempts * 1000, 300_000) * (1 + 0.2 * (input.random ?? Math.random)());
  const delay = input.error instanceof RetryLater && input.error.delayMs !== undefined ? input.error.delayMs : backoff;
  const r = await db.query(
    `UPDATE jobs SET status = 'ready', lease_expires_at = NULL, lease_token = NULL, due_at = $3, last_error = $4, updated_at = $5 WHERE id = $1 AND status = 'leased' AND lease_token = $2`,
    [job.id, job.leaseToken ?? null, new Date(input.now.getTime() + delay), message, input.now],
  );
  return r.rowCount === 1;
}

/** Long-running handlers extend their own lease; a worker that already lost it gets false and must stop. */
export async function renewLease(db: Queryable, job: Pick<Job, 'id' | 'leaseToken'>, input: { now: Date; leaseMs: number }): Promise<boolean> {
  const r = await db.query(
    `UPDATE jobs SET lease_expires_at = $3, updated_at = $4 WHERE id = $1 AND status = 'leased' AND lease_token = $2 AND lease_expires_at > $4`,
    [job.id, job.leaseToken ?? null, new Date(input.now.getTime() + input.leaseMs), input.now]);
  return r.rowCount === 1;
}

export async function runDueJobs(deps: Deps, handlers: Record<string, JobHandler>, opts: { limit?: number; fenced?: boolean } = {}): Promise<number> {
  const jobs = await claimJobs(deps.pool, {
    now: deps.clock.now(),
    limit: opts.limit ?? 20,
    excludeKinds: opts.fenced ? EXTERNAL_EFFECT_JOB_KINDS : [],
  });
  for (const job of jobs) {
    // A11: a batch can outlive a lease. Confirm this worker still owns the job before doing anything with it.
    if (!(await renewLease(deps.pool, job, { now: deps.clock.now(), leaseMs: 60_000 }))) continue;
    try {
      const handler = handlers[job.kind];
      if (!handler) throw new Error(`no handler registered for job kind ${job.kind}`);
      await handler(job, deps);
      // false: the lease expired and another worker owns this job now. Its outcome stays with that worker (A11).
      await completeJob(deps.pool, job, deps.clock.now());
    } catch (error) {
      await failJob(deps.pool, job, { now: deps.clock.now(), error });
    }
  }
  return jobs.length;
}

export async function drainJobs(deps: Deps, handlers: Record<string, JobHandler>, opts: { maxRounds?: number; fenced?: boolean } = {}): Promise<number> {
  let total = 0;
  for (let round = 0; round < (opts.maxRounds ?? 25); round += 1) {
    const processed = await runDueJobs(deps, handlers, { fenced: opts.fenced });
    total += processed;
    if (processed === 0) break;
  }
  return total;
}
```

`apps/api/src/jobs/registry.ts`:
```ts
import type { JobHandler } from '../platform/jobs';

/** Job kind -> handler. Each module task adds its entries here. */
export const jobHandlers: Record<string, JobHandler> = {
};
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npx vitest run test/platform/kernel.test.ts`
Expected: PASS, 10 tests.

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat(platform): idempotent commands, operations, audit, outbox, durable jobs and notifications"
```

---

### Task 5: Identity, sandbox auth, HTTP command layer and market pause (T02)

**Files:**
- Create: `apps/api/src/db/migrations/003_identity_markets.sql`
- Create: `apps/api/src/modules/identity/actor.ts`, `grants.ts`, `routes.ts`
- Create: `apps/api/src/modules/markets/markets.ts`, `routes.ts`
- Create: `apps/api/src/http/auth.ts`, `errors.ts`, `command.ts`, `health.ts`
- Create: `apps/api/src/routes.ts`, `apps/api/src/platform/payment-factory.ts`, `apps/api/src/main-worker.ts`
- Create: `apps/api/src/sandbox/seed.ts`, `apps/api/src/sandbox/driver.ts`
- Create: `apps/api/test/helpers/sandbox.ts`
- Modify (replace whole file): `apps/api/src/server.ts`, `apps/api/src/main-api.ts`
- Modify: `apps/api/test/foundation.test.ts` (health test uses the sandbox)
- Test: `apps/api/test/identity.test.ts`

**Interfaces:**
- Consumes: kernel (Task 4), `StaffRole` (Task 2), `FakePaymentProvider` (Task 3).
- Produces:
  - `interface Actor { personId: string; grants: Grant[] }`, `Grant { id; role: StaffRole; marketId: string | null; expiresAt: Date | null }`, `loadActor(db, personId, now)`, `hasRole(actor, role, marketId)`, `requireAnyRole(actor, roles, marketId): StaffRole`
  - `grantRole(tx, grantor, {personId, role, marketId, expiresAt, now}) → grantId`, `revokeGrant(tx, revoker, {grantId, reason, now})`
  - `interface Market { id; code; name; country; region; currency; currencyExponent; timezone; distanceUnit; languages; state; browsingEnabled; checkoutEnabled; postalCodes; version }`, `getMarket(db, id)`, `assertCheckoutOpen(market)`, `setMarketCheckout(tx, actor, {marketId, open, reason, now})`
  - `interface TxContext { tx: Tx; actor: Actor; deps: Deps; now: Date }`, `command(deps, verb, schema, handler)` and `executeCommand(deps, req, verb, schema, handler) → CommandResult & {replayed}` (the same idempotent transaction without writing the reply), `query(deps, handler)`, `publicQuery(deps, handler)`, `ok/created/accepted(body)`, `requirePerson(req)`
  - `issueDevToken(secret, personId, now)`, `verifyDevToken(secret, token, now)`, `registerAuth(app, deps)`, `registerErrorHandler(app)`
  - `type RouteModule = (app, deps) => Promise<void> | void`, `routeModules`
  - `buildServer(deps: Deps)`
  - Sandbox: `SANDBOX_IDS` (fixed UUIDs), `seedPeopleAndMarkets(db)`, `createSandbox({pool, clock?, fake?})`, `tokenFor(sb, personId)`, `api(sb, personId, method, url, body?, opts?)`, `drain(sb, opts?)`
  - Test helper: `freshSandbox()` → `{ sb, ids }`

- [ ] **Step 1: Write the migration**

`apps/api/src/db/migrations/003_identity_markets.sql`:
```sql
CREATE TABLE markets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  country char(2) NOT NULL,
  region text NOT NULL,
  currency char(3) NOT NULL,
  currency_exponent smallint NOT NULL,
  timezone text NOT NULL,
  distance_unit text NOT NULL CHECK (distance_unit IN ('mi', 'km')),
  languages text[] NOT NULL,
  state text NOT NULL CHECK (state IN ('interest', 'preparing', 'active', 'paused')),
  browsing_enabled boolean NOT NULL DEFAULT true,
  checkout_enabled boolean NOT NULL DEFAULT false,
  postal_codes text[] NOT NULL DEFAULT '{}',
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE role_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  person_id uuid NOT NULL REFERENCES persons(id),
  role text NOT NULL CHECK (role IN ('OWN', 'ADM', 'OPS', 'SUP', 'LEAD', 'COMP', 'FIN')),
  market_id uuid REFERENCES markets(id),
  granted_by uuid REFERENCES persons(id),
  granted_at timestamptz NOT NULL,
  expires_at timestamptz,
  revoked_at timestamptz,
  revoked_by uuid REFERENCES persons(id),
  revoke_reason text
);
CREATE INDEX role_grants_person ON role_grants (person_id) WHERE revoked_at IS NULL;
```

- [ ] **Step 2: Write the failing identity test and sandbox helpers**

`apps/api/test/helpers/sandbox.ts`:
```ts
import { createSandbox, type Sandbox } from '../../src/sandbox/driver';
import { SANDBOX_IDS, seedPeopleAndMarkets } from '../../src/sandbox/seed';
import { FakeClock } from '../../src/platform/clock';
import { resetDb, testPool } from './db';

export async function freshSandbox(opts: { clockIso?: string } = {}): Promise<{ sb: Sandbox; ids: typeof SANDBOX_IDS }> {
  const pool = await testPool();
  await resetDb(pool);
  const sb = await createSandbox({ pool, clock: new FakeClock(opts.clockIso ?? '2026-12-07T15:00:00.000Z') });
  await seedPeopleAndMarkets(pool);
  return { sb, ids: SANDBOX_IDS };
}
```

`apps/api/test/identity.test.ts`:
```ts
import { beforeEach, describe, expect, it } from 'vitest';
import { api, tokenFor, type Sandbox } from '../src/sandbox/driver';
import { SANDBOX_IDS } from '../src/sandbox/seed';
import { freshSandbox } from './helpers/sandbox';

let sb: Sandbox;
let ids: typeof SANDBOX_IDS;
beforeEach(async () => { ({ sb, ids } = await freshSandbox()); });

describe('identity and scope', () => {
  it('rejects an invalid bearer token with 401', async () => {
    const res = await sb.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: 'Bearer not-a-token' } });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('unauthenticated');
  });

  it('keeps the same individual when a role is added', async () => {
    const before = await api(sb, ids.people.support, 'GET', '/v1/me');
    expect(before.body.grants.map((g: { role: string }) => g.role)).toEqual(['SUP']);
    const grant = await api(sb, ids.people.founderA, 'POST', '/v1/ops/grants', { personId: ids.people.support, role: 'LEAD', marketId: ids.markets.pilot, expiresAt: null });
    expect(grant.status).toBe(201);
    const after = await api(sb, ids.people.support, 'GET', '/v1/me');
    expect(after.body.personId).toBe(before.body.personId);
    expect(after.body.grants.map((g: { role: string }) => g.role).sort()).toEqual(['LEAD', 'SUP']);
  });

  it('rejects a self-grant', async () => {
    const res = await api(sb, ids.people.founderA, 'POST', '/v1/ops/grants', { personId: ids.people.founderA, role: 'COMP', marketId: null, expiresAt: null });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('self_grant_forbidden');
  });

  it('stops honouring a grant after it expires or is revoked', async () => {
    const grant = await api(sb, ids.people.founderA, 'POST', '/v1/ops/grants', {
      personId: ids.people.support, role: 'OPS', marketId: ids.markets.pilot, expiresAt: '2026-12-07T16:00:00.000Z',
    });
    expect((await api(sb, ids.people.support, 'POST', `/v1/ops/markets/${ids.markets.pilot}/pause`, { reason: 'drill' })).status).toBe(200);
    expect((await api(sb, ids.people.support, 'POST', `/v1/ops/markets/${ids.markets.pilot}/resume`, { reason: 'drill' })).status).toBe(200);
    sb.clock.advance(2 * 3600_000);
    expect((await api(sb, ids.people.support, 'POST', `/v1/ops/markets/${ids.markets.pilot}/pause`, { reason: 'drill' })).status).toBe(403);
    const revoke = await api(sb, ids.people.founderA, 'POST', `/v1/ops/grants/${grant.body.grantId}/revoke`, { reason: 'test' });
    expect(revoke.status).toBe(200);
  });
});

describe('market pause', () => {
  it('pauses only inside the granted market and records an audit entry', async () => {
    expect((await api(sb, ids.people.support, 'POST', `/v1/ops/markets/${ids.markets.pilot}/pause`, { reason: 'x' })).status).toBe(403);
    const paused = await api(sb, ids.people.founderB, 'POST', `/v1/ops/markets/${ids.markets.pilot}/pause`, { reason: 'coverage ended' });
    expect(paused.status).toBe(200);
    expect(paused.body).toMatchObject({ state: 'paused', checkoutEnabled: false });
    const market = await api(sb, null, 'GET', `/v1/markets/${ids.markets.pilot}`);
    expect(market.body).toMatchObject({ state: 'paused', checkoutEnabled: false, browsingEnabled: true });
    const audit = await sb.deps.pool.query(`SELECT action, reason, actor_id FROM audit_events WHERE subject_id = $1`, [ids.markets.pilot]);
    expect(audit.rows).toEqual([{ action: 'market.paused', reason: 'coverage ended', actor_id: ids.people.founderB }]);
  });

  it('requires an idempotency key and replays a repeated pause', async () => {
    const noKey = await sb.app.inject({ method: 'POST', url: `/v1/ops/markets/${ids.markets.pilot}/pause`, payload: { reason: 'x' },
      headers: { authorization: `Bearer ${await tokenFor(sb, ids.people.founderB)}` } });
    expect(noKey.statusCode).toBe(422);
    const first = await api(sb, ids.people.founderB, 'POST', `/v1/ops/markets/${ids.markets.pilot}/pause`, { reason: 'x' }, { idempotencyKey: 'pause-key-1' });
    const again = await api(sb, ids.people.founderB, 'POST', `/v1/ops/markets/${ids.markets.pilot}/pause`, { reason: 'x' }, { idempotencyKey: 'pause-key-1' });
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body).toEqual(first.body);
  });
});
```

Modify `apps/api/test/foundation.test.ts`. Replace the first test with:
```ts
  it('reports build and environment on /health', async () => {
    const { sb } = await freshSandbox();
    const res = await sb.app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', build: 'local', environment: 'test' });
  });
```
Then replace the imports at the top with:
```ts
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import { migrate } from '../src/db/migrate';
import { testPool } from './helpers/db';
import { freshSandbox } from './helpers/sandbox';
```

- [ ] **Step 3: Run tests to verify they fail**

Run: `npm test -w @sah/api`
Expected: FAIL, `../../src/sandbox/driver` and `../../src/sandbox/seed` not found.

- [ ] **Step 4: Implement identity and markets**

`apps/api/src/modules/identity/actor.ts`:
```ts
import type { StaffRole } from '@sah/domain';
import type { Queryable } from '../../db/pool';
import { err } from '../../platform/errors';

export interface Grant { id: string; role: StaffRole; marketId: string | null; expiresAt: Date | null }
export interface Actor { personId: string; grants: Grant[] }

export async function loadActor(db: Queryable, personId: string, now: Date): Promise<Actor> {
  const person = await db.query('SELECT 1 FROM persons WHERE id = $1', [personId]);
  if (!person.rowCount) throw err.unauthenticated();
  const { rows } = await db.query<Grant>(
    `SELECT id, role, market_id AS "marketId", expires_at AS "expiresAt" FROM role_grants
     WHERE person_id = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR $2 < expires_at)
     ORDER BY role`,
    [personId, now],
  );
  return { personId, grants: rows };
}

/** A platform grant (marketId null) covers every market. A market grant covers only that market. */
export function hasRole(actor: Actor, role: StaffRole, marketId: string | null): boolean {
  return actor.grants.some((g) => g.role === role && (g.marketId === null || g.marketId === marketId));
}

export function requireAnyRole(actor: Actor, roles: StaffRole[], marketId: string | null): StaffRole {
  const role = roles.find((r) => hasRole(actor, r, marketId));
  if (!role) throw err.forbidden('missing_grant', { required: roles });
  return role;
}
```

`apps/api/src/modules/identity/grants.ts`:
```ts
import type { StaffRole } from '@sah/domain';
import type { Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { requireAnyRole, type Actor } from './actor';

export async function grantRole(tx: Tx, grantor: Actor, input: {
  personId: string; role: StaffRole; marketId: string | null; expiresAt: Date | null; now: Date;
}): Promise<string> {
  requireAnyRole(grantor, ['ADM', 'OWN'], input.marketId);
  if (input.personId === grantor.personId) throw err.forbidden('self_grant_forbidden');
  const r = await tx.query<{ id: string }>(
    `INSERT INTO role_grants (person_id, role, market_id, granted_by, granted_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [input.personId, input.role, input.marketId, grantor.personId, input.now, input.expiresAt],
  );
  await recordAudit(tx, {
    actorId: grantor.personId, action: 'grant.created', subjectType: 'person', subjectId: input.personId, marketId: input.marketId,
    after: { grantId: r.rows[0].id, role: input.role, marketId: input.marketId, expiresAt: input.expiresAt }, at: input.now,
  });
  return r.rows[0].id;
}

export async function revokeGrant(tx: Tx, revoker: Actor, input: { grantId: string; reason: string; now: Date }): Promise<void> {
  const g = await tx.query<{ personId: string; marketId: string | null; role: string; revokedAt: Date | null }>(
    `SELECT person_id AS "personId", market_id AS "marketId", role, revoked_at AS "revokedAt" FROM role_grants WHERE id = $1 FOR UPDATE`,
    [input.grantId],
  );
  if (!g.rowCount) throw err.notFound('grant_not_found');
  requireAnyRole(revoker, ['ADM', 'OWN'], g.rows[0].marketId);
  if (g.rows[0].revokedAt) return;
  await tx.query(`UPDATE role_grants SET revoked_at = $2, revoked_by = $3, revoke_reason = $4 WHERE id = $1`, [input.grantId, input.now, revoker.personId, input.reason]);
  await recordAudit(tx, {
    actorId: revoker.personId, action: 'grant.revoked', subjectType: 'person', subjectId: g.rows[0].personId, marketId: g.rows[0].marketId,
    before: { grantId: input.grantId, role: g.rows[0].role }, reason: input.reason, at: input.now,
  });
}
```

`apps/api/src/modules/markets/markets.ts`:
```ts
import type { Queryable, Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { appendOutbox } from '../../platform/outbox';
import { requireAnyRole, type Actor } from '../identity/actor';

export interface Market {
  id: string; code: string; name: string; country: string; region: string; currency: string; currencyExponent: number;
  timezone: string; distanceUnit: 'mi' | 'km'; languages: string[]; state: 'interest' | 'preparing' | 'active' | 'paused';
  browsingEnabled: boolean; checkoutEnabled: boolean; postalCodes: string[]; version: number;
}

const COLUMNS = `id, code, name, country, region, currency, currency_exponent AS "currencyExponent", timezone,
  distance_unit AS "distanceUnit", languages, state, browsing_enabled AS "browsingEnabled",
  checkout_enabled AS "checkoutEnabled", postal_codes AS "postalCodes", version`;

export async function getMarket(db: Queryable, id: string, opts: { lock?: boolean } = {}): Promise<Market> {
  const r = await db.query<Market>(`SELECT ${COLUMNS} FROM markets WHERE id = $1 ${opts.lock ? 'FOR UPDATE' : ''}`, [id]);
  if (!r.rowCount) throw err.notFound('market_not_found');
  return r.rows[0];
}

export function assertCheckoutOpen(market: Market): void {
  if (market.state !== 'active' || !market.checkoutEnabled) throw err.conflict('market_paused', { marketId: market.id });
}

/** Pause stops NEW checkouts only. Existing orders, recovery, support and reconciliation continue (p.3, arch §1). */
export async function setMarketCheckout(tx: Tx, actor: Actor, input: { marketId: string; open: boolean; reason: string; now: Date }): Promise<Market> {
  requireAnyRole(actor, ['OWN', 'OPS'], input.marketId);
  const before = await getMarket(tx, input.marketId, { lock: true });
  if (input.open && before.state !== 'paused' && before.state !== 'active') throw err.conflict('market_not_activated', { state: before.state });
  if (!input.open && before.state !== 'active' && before.state !== 'paused') throw err.conflict('market_not_activated', { state: before.state });
  const nextState = input.open ? 'active' : 'paused';
  if (before.state === nextState && before.checkoutEnabled === input.open) return before;
  await tx.query(`UPDATE markets SET state = $2, checkout_enabled = $3, version = version + 1 WHERE id = $1`, [input.marketId, nextState, input.open]);
  const after = await getMarket(tx, input.marketId);
  await recordAudit(tx, {
    actorId: actor.personId, action: input.open ? 'market.resumed' : 'market.paused', subjectType: 'market', subjectId: input.marketId,
    marketId: input.marketId, before: { state: before.state, checkoutEnabled: before.checkoutEnabled }, after: { state: after.state, checkoutEnabled: after.checkoutEnabled },
    reason: input.reason, at: input.now,
  });
  await appendOutbox(tx, {
    eventType: 'market.checkout_changed', aggregateType: 'market', aggregateId: input.marketId, aggregateVersion: after.version,
    marketId: input.marketId, payload: { checkoutEnabled: after.checkoutEnabled, state: after.state }, occurredAt: input.now,
  });
  return after;
}
```

- [ ] **Step 5: Implement the HTTP layer**

`apps/api/src/http/auth.ts`:
```ts
import type { FastifyInstance } from 'fastify';
import { SignJWT, jwtVerify } from 'jose';
import { err } from '../platform/errors';
import type { Deps } from '../platform/deps';

declare module 'fastify' {
  interface FastifyRequest { personId: string | null }
}

// Sandbox-only bearer tokens. Plan 07 replaces issuance with the production identity provider; the header contract stays.
const AUDIENCE = 'sah-sandbox';
const keyFor = (secret: string) => new TextEncoder().encode(secret);

export async function issueDevToken(secret: string, personId: string, now: Date): Promise<string> {
  const iat = Math.floor(now.getTime() / 1000);
  return new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(personId).setAudience(AUDIENCE)
    .setIssuedAt(iat).setExpirationTime(iat + 8 * 3600).sign(keyFor(secret));
}

export async function verifyDevToken(secret: string, token: string, now: Date): Promise<string> {
  const { payload } = await jwtVerify(token, keyFor(secret), { audience: AUDIENCE, currentDate: now });
  if (!payload.sub) throw new Error('token has no subject');
  return payload.sub;
}

export function registerAuth(app: FastifyInstance, deps: Deps): void {
  app.decorateRequest('personId', null);
  app.addHook('onRequest', async (req) => {
    req.personId = null;
    const header = req.headers.authorization;
    if (!header) return;
    if (!header.startsWith('Bearer ')) throw err.unauthenticated();
    try {
      req.personId = await verifyDevToken(deps.config.DEV_TOKEN_SECRET, header.slice(7), deps.clock.now());
    } catch {
      throw err.unauthenticated();
    }
  });
}
```

`apps/api/src/http/errors.ts`:
```ts
import type { FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { DomainError } from '../platform/errors';

export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof DomainError) {
      return reply.code(error.httpStatus).send({ error: { code: error.code, messageKey: `errors.${error.code}`, ...error.details } });
    }
    if (error instanceof ZodError) {
      return reply.code(422).send({ error: { code: 'invalid_request', messageKey: 'errors.invalid_request', issues: error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) } });
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ error: { code: 'bad_request', messageKey: 'errors.bad_request' } });
    }
    request.log.error(error);
    return reply.code(500).send({ error: { code: 'internal_error', messageKey: 'errors.internal_error' } });
  });
}
```

`apps/api/src/http/command.ts`:
```ts
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { withTx, type Tx } from '../db/pool';
import type { Deps } from '../platform/deps';
import { err } from '../platform/errors';
import { runIdempotent, type CommandResult } from '../platform/idempotency';
import { loadActor, type Actor } from '../modules/identity/actor';

export interface TxContext { tx: Tx; actor: Actor; deps: Deps; now: Date }
export interface PublicContext { tx: Tx; deps: Deps; now: Date; personId: string | null }
type Params = Record<string, string>;
type Query = Record<string, string | undefined>;

export const ok = (body: unknown): CommandResult => ({ statusCode: 200, body });
export const created = (body: unknown): CommandResult => ({ statusCode: 201, body });
export const accepted = (body: unknown): CommandResult => ({ statusCode: 202, body });

export function requirePerson(req: FastifyRequest): string {
  if (!req.personId) throw err.unauthenticated();
  return req.personId;
}

/** Authenticated, idempotent write in one transaction. */
export function command<S extends z.ZodTypeAny>(
  deps: Deps, verb: string, schema: S,
  handler: (ctx: TxContext, input: { params: Params; body: z.infer<S> }) => Promise<CommandResult>,
) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const result = await executeCommand(deps, req, verb, schema, handler);
    return reply.code(result.statusCode).header('idempotent-replayed', String(result.replayed)).send(result.body);
  };
}

/** The idempotent transaction on its own, for routes that do more work after it commits (checkout admission, Task 8). */
export async function executeCommand<S extends z.ZodTypeAny>(
  deps: Deps, req: FastifyRequest, verb: string, schema: S,
  handler: (ctx: TxContext, input: { params: Params; body: z.infer<S> }) => Promise<CommandResult>,
): Promise<CommandResult & { replayed: boolean }> {
  const personId = requirePerson(req);
  const key = req.headers['idempotency-key'];
  if (typeof key !== 'string' || key.length < 8 || key.length > 200) throw err.invalid('idempotency_key_required');
  const body = schema.parse(req.body ?? {}) as z.infer<S>;
  const params = req.params as Params;
  const now = deps.clock.now();
  return withTx(deps.pool, async (tx) => {
    const actor = await loadActor(tx, personId, now);
    return runIdempotent(tx, { actorId: personId, verb, key, body: { params, body }, now }, () => handler({ tx, actor, deps, now }, { params, body }));
  });
}

/** Authenticated read. */
export function query(deps: Deps, handler: (ctx: TxContext, input: { params: Params; query: Query }) => Promise<unknown>) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const personId = requirePerson(req);
    const now = deps.clock.now();
    const body = await withTx(deps.pool, async (tx) => handler({ tx, actor: await loadActor(tx, personId, now), deps, now }, { params: req.params as Params, query: req.query as Query }));
    return reply.send(body);
  };
}

/** Anonymous-allowed read (guest discovery). Never return private data from these handlers. */
export function publicQuery(deps: Deps, handler: (ctx: PublicContext, input: { params: Params; query: Query }) => Promise<unknown>) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const now = deps.clock.now();
    const body = await withTx(deps.pool, (tx) => handler({ tx, deps, now, personId: req.personId }, { params: req.params as Params, query: req.query as Query }));
    return reply.send(body);
  };
}
```

`apps/api/src/http/health.ts`:
```ts
import type { RouteModule } from '../routes';

export const healthRoutes: RouteModule = (app, deps) => {
  app.get('/health', async () => ({ status: 'ok', build: deps.config.BUILD_ID, environment: deps.config.APP_ENV }));
};
```

`apps/api/src/modules/identity/routes.ts`:
```ts
import { STAFF_ROLES } from '@sah/domain';
import { z } from 'zod';
import { command, created, ok, query } from '../../http/command';
import { issueDevToken } from '../../http/auth';
import { listNotifications } from '../../platform/notifications';
import type { RouteModule } from '../../routes';
import { grantRole, revokeGrant } from './grants';

export const identityRoutes: RouteModule = (app, deps) => {
  // Sandbox persona sign-in. APP_ENV can only be 'sandbox' or 'test' in this build (config.ts).
  app.post('/v1/dev/sessions', async (req) => {
    const { personId } = z.object({ personId: z.string().uuid() }).parse(req.body);
    return { personId, token: await issueDevToken(deps.config.DEV_TOKEN_SECRET, personId, deps.clock.now()) };
  });
  app.get('/v1/dev/personas', async () => {
    const r = await deps.pool.query(`SELECT id, display_name AS "displayName", preferred_language AS "preferredLanguage" FROM persons ORDER BY display_name`);
    return { personas: r.rows };
  });

  app.get('/v1/me', query(deps, async ({ tx, actor }) => {
    const p = await tx.query(`SELECT display_name AS "displayName", preferred_language AS "preferredLanguage" FROM persons WHERE id = $1`, [actor.personId]);
    return { personId: actor.personId, ...p.rows[0], grants: actor.grants.map((g) => ({ role: g.role, marketId: g.marketId, expiresAt: g.expiresAt })) };
  }));

  app.get('/v1/me/notifications', query(deps, async ({ tx, actor }) => ({ notifications: await listNotifications(tx, actor.personId) })));

  app.post('/v1/ops/grants', command(deps, 'grant.create', z.object({
    personId: z.string().uuid(), role: z.enum(STAFF_ROLES), marketId: z.string().uuid().nullable(), expiresAt: z.string().datetime().nullable(),
  }), async ({ tx, actor, now }, { body }) => {
    const grantId = await grantRole(tx, actor, { ...body, expiresAt: body.expiresAt ? new Date(body.expiresAt) : null, now });
    return created({ grantId });
  }));

  app.post('/v1/ops/grants/:grantId/revoke', command(deps, 'grant.revoke', z.object({ reason: z.string().min(1) }), async ({ tx, actor, now }, { params, body }) => {
    await revokeGrant(tx, actor, { grantId: params.grantId, reason: body.reason, now });
    return ok({ grantId: params.grantId, revoked: true });
  }));
};
```

`apps/api/src/modules/markets/routes.ts`:
```ts
import { z } from 'zod';
import { command, ok, publicQuery } from '../../http/command';
import type { RouteModule } from '../../routes';
import { getMarket, setMarketCheckout } from './markets';

const Reason = z.object({ reason: z.string().min(1).max(500) });

export const marketRoutes: RouteModule = (app, deps) => {
  app.get('/v1/markets/:marketId', publicQuery(deps, async ({ tx }, { params }) => getMarket(tx, params.marketId)));

  app.post('/v1/ops/markets/:marketId/pause', command(deps, 'market.pause', Reason, async ({ tx, actor, now }, { params, body }) =>
    ok(await setMarketCheckout(tx, actor, { marketId: params.marketId, open: false, reason: body.reason, now }))));

  app.post('/v1/ops/markets/:marketId/resume', command(deps, 'market.resume', Reason, async ({ tx, actor, now }, { params, body }) =>
    ok(await setMarketCheckout(tx, actor, { marketId: params.marketId, open: true, reason: body.reason, now }))));
};
```

`apps/api/src/routes.ts`:
```ts
import type { FastifyInstance } from 'fastify';
import type { Deps } from './platform/deps';
import { healthRoutes } from './http/health';
import { identityRoutes } from './modules/identity/routes';
import { marketRoutes } from './modules/markets/routes';

export type RouteModule = (app: FastifyInstance, deps: Deps) => Promise<void> | void;

/** Each module task appends its route module here. */
export const routeModules: RouteModule[] = [
  healthRoutes,
  identityRoutes,
  marketRoutes,
];
```

Replace `apps/api/src/server.ts`:
```ts
import cors from '@fastify/cors';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerAuth } from './http/auth';
import { registerErrorHandler } from './http/errors';
import type { Deps } from './platform/deps';
import { routeModules } from './routes';

export async function buildServer(deps: Deps): Promise<FastifyInstance> {
  const app = Fastify({ logger: deps.config.APP_ENV === 'sandbox' ? { level: 'info' } : false });
  await app.register(cors, { // owned by Task 1 (R2); kept when the server is rebuilt here
    origin: deps.config.CORS_ORIGINS.split(',').map((o) => o.trim()),
    allowedHeaders: ['authorization', 'content-type', 'idempotency-key'],
    exposedHeaders: ['idempotent-replayed', 'location'],
  });
  registerErrorHandler(app);
  registerAuth(app, deps);
  for (const register of routeModules) await register(app, deps);
  return app;
}
```

`apps/api/src/platform/payment-factory.ts`:
```ts
import type { Config } from '../config';
import { FakePaymentProvider } from '../modules/payments/fake-provider';
import type { PaymentProvider } from '../modules/payments/provider';
import type { Clock } from './clock';

export async function createPaymentProvider(config: Config, clock: Clock): Promise<PaymentProvider> {
  if (config.PAYMENT_PROVIDER === 'fake') return new FakePaymentProvider({ now: () => clock.now() });
  throw new Error('PAYMENT_PROVIDER=stripe is enabled by Task 16 of this plan');
}
```

Replace `apps/api/src/main-api.ts`:
```ts
import { loadConfig } from './config';
import { createPool } from './db/pool';
import { systemClock } from './platform/clock';
import { createPaymentProvider } from './platform/payment-factory';
import { buildServer } from './server';

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
const deps = { pool, clock: systemClock, config, payments: await createPaymentProvider(config, systemClock) };
const app = await buildServer(deps);
await app.listen({ port: Number(process.env.PORT ?? 3000), host: '0.0.0.0' });
```

`apps/api/src/main-worker.ts`:
```ts
import { setTimeout as sleep } from 'node:timers/promises';
import { loadConfig } from './config';
import { createPool } from './db/pool';
import { jobHandlers } from './jobs/registry';
import { systemClock } from './platform/clock';
import { runDueJobs } from './platform/jobs';
import { createPaymentProvider } from './platform/payment-factory';

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
const deps = { pool, clock: systemClock, config, payments: await createPaymentProvider(config, systemClock) };
const fenced = process.env.WORKER_FENCED === 'true';
let stopping = false;
process.on('SIGINT', () => { stopping = true; });
process.on('SIGTERM', () => { stopping = true; });
console.log(`worker started${fenced ? ' (fenced: no provider calls)' : ''}`);
while (!stopping) {
  const processed = await runDueJobs(deps, jobHandlers, { fenced });
  if (processed === 0) await sleep(1000);
}
await pool.end();
```

- [ ] **Step 6: Implement the sandbox seed and driver**

`apps/api/src/sandbox/seed.ts`:
```ts
import type { Queryable } from '../db/pool';

/** Fixed IDs so evidence, docs and the client persona picker are stable. All people are synthetic. */
export const SANDBOX_IDS = {
  people: {
    founderA: '00000000-0000-4000-8000-000000000001',
    founderB: '00000000-0000-4000-8000-000000000002',
    support: '00000000-0000-4000-8000-000000000003',
    makerA: '00000000-0000-4000-8000-000000000011',
    makerB: '00000000-0000-4000-8000-000000000012',
    buyer1: '00000000-0000-4000-8000-000000000021',
    buyer2: '00000000-0000-4000-8000-000000000022',
  },
  markets: {
    pilot: '00000000-0000-4000-8000-000000000101',
    london: '00000000-0000-4000-8000-000000000102',
  },
} as const;

const P = SANDBOX_IDS.people;
const M = SANDBOX_IDS.markets;

export async function seedPeopleAndMarkets(db: Queryable): Promise<void> {
  const people: [string, string, string, 'en' | 'ar'][] = [
    [P.founderA, 'Founder A (sandbox)', 'founder.a@example.test', 'en'],
    [P.founderB, 'Founder B (sandbox)', 'founder.b@example.test', 'en'],
    [P.support, 'Support Agent (sandbox)', 'support@example.test', 'en'],
    [P.makerA, 'Maker A (sandbox)', 'maker.a@example.test', 'en'],
    [P.makerB, 'Maker B (sandbox)', 'maker.b@example.test', 'ar'],
    [P.buyer1, 'Buyer One (sandbox)', 'buyer.one@example.test', 'en'],
    [P.buyer2, 'Buyer Two (sandbox)', 'buyer.two@example.test', 'ar'],
  ];
  for (const [id, name, email, lang] of people) {
    await db.query(`INSERT INTO persons (id, display_name, email, preferred_language) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING`, [id, name, email, lang]);
  }
  await db.query(
    `INSERT INTO markets (id, code, name, country, region, currency, currency_exponent, timezone, distance_unit, languages, state, browsing_enabled, checkout_enabled, postal_codes)
     VALUES ($1, 'US-MD-PILOT', 'Maryland pilot (sandbox)', 'US', 'MD', 'USD', 2, 'America/New_York', 'mi', '{en,ar}', 'active', true, true, '{21236,21128}'),
            ($2, 'GB-LDN-SANDBOX', 'London (sandbox, preparing)', 'GB', 'ENG', 'GBP', 2, 'Europe/London', 'km', '{en,ar}', 'preparing', true, false, '{}')
     ON CONFLICT (id) DO NOTHING`,
    [M.pilot, M.london],
  );
  // Bootstrap grants have no grantor (decision DL-16, sandbox only).
  const grants: [string, string, string, string | null][] = [
    ['00000000-0000-4000-8000-000000000201', P.founderA, 'OWN', null],
    ['00000000-0000-4000-8000-000000000202', P.founderA, 'FIN', null],
    ['00000000-0000-4000-8000-000000000203', P.founderA, 'OPS', M.pilot],
    ['00000000-0000-4000-8000-000000000204', P.founderB, 'OWN', null],
    ['00000000-0000-4000-8000-000000000205', P.founderB, 'LEAD', null],
    ['00000000-0000-4000-8000-000000000206', P.founderB, 'COMP', null],
    ['00000000-0000-4000-8000-000000000207', P.founderB, 'OPS', M.pilot],
    ['00000000-0000-4000-8000-000000000208', P.support, 'SUP', M.pilot],
  ];
  for (const [id, personId, role, marketId] of grants) {
    await db.query(`INSERT INTO role_grants (id, person_id, role, market_id, granted_at) VALUES ($1, $2, $3, $4, now()) ON CONFLICT (id) DO NOTHING`, [id, personId, role, marketId]);
  }
}
```

`apps/api/src/sandbox/driver.ts`:
```ts
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { loadConfig, type Config } from '../config';
import type { Pool } from '../db/pool';
import { issueDevToken } from '../http/auth';
import { jobHandlers } from '../jobs/registry';
import { FakePaymentProvider } from '../modules/payments/fake-provider';
import { FakeClock } from '../platform/clock';
import type { Deps } from '../platform/deps';
import { drainJobs } from '../platform/jobs';
import { buildServer } from '../server';

export interface Sandbox { app: FastifyInstance; deps: Deps; clock: FakeClock; fake: FakePaymentProvider }
export interface ApiResponse<T = any> { status: number; body: T; headers: Record<string, unknown> }

export async function createSandbox(opts: { pool: Pool; config?: Config; clock?: FakeClock; fake?: FakePaymentProvider }): Promise<Sandbox> {
  const clock = opts.clock ?? new FakeClock();
  const fake = opts.fake ?? new FakePaymentProvider({ now: () => clock.now() });
  const deps: Deps = { pool: opts.pool, clock, config: opts.config ?? loadConfig(), payments: fake };
  return { app: await buildServer(deps), deps, clock, fake };
}

export function tokenFor(sb: Sandbox, personId: string): Promise<string> {
  return issueDevToken(sb.deps.config.DEV_TOKEN_SECRET, personId, sb.clock.now());
}

export async function api<T = any>(
  sb: Sandbox, personId: string | null, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown, opts: { idempotencyKey?: string } = {},
): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = {};
  if (personId) headers.authorization = `Bearer ${await tokenFor(sb, personId)}`;
  if (method !== 'GET') headers['idempotency-key'] = opts.idempotencyKey ?? randomUUID();
  const res = await sb.app.inject({ method, url, payload: body as Record<string, unknown> | undefined, headers });
  return { status: res.statusCode, body: res.body ? res.json() : undefined, headers: res.headers };
}

/** Run every due job until none are left at the current fake time. */
export function drain(sb: Sandbox, opts: { fenced?: boolean } = {}): Promise<number> {
  return drainJobs(sb.deps, jobHandlers, opts);
}
```

- [ ] **Step 7: Run tests to verify they pass**

Run: `npm test -w @sah/api`
Expected: PASS. `foundation`, `fake-provider`, `kernel` and `identity` all green.

- [ ] **Step 8: Commit**

```bash
git add -A
git commit -m "feat(identity): sandbox auth, scoped grants, command layer and market pause"
```

---

### Task 6: Maker onboarding, guidance acknowledgment and versioned listings (T03)

**Files:**
- Create: `apps/api/src/db/migrations/004_catalog.sql`
- Create: `apps/api/src/modules/catalog/makers.ts`, `guidance.ts`, `readiness.ts`, `listings.ts`, `routes.ts`
- Modify: `apps/api/src/routes.ts` (append `catalogRoutes`)
- Modify: `apps/api/src/sandbox/seed.ts` (append `CATALOG_IDS`, `seedGuidance`, `seedCatalog`)
- Test: `apps/api/test/catalog.test.ts`

**Interfaces:**
- Consumes: `TxContext`, `command`, `query` (Task 5), `getMarket` (Task 5), `recordAudit`, `appendOutbox` (Task 4).
- Produces:
  - `MakerRow { id; personId; marketId; publicName; locality; kitchenType; status: 'draft'|'active'|'restricted'; providerStatus: 'not_started'|'pending'|'enabled'; version }`
  - `getMaker(db, makerId)`, `getMakerByPerson(db, personId) → MakerRow | null`, `requireOwnMaker(db, actor) → MakerRow`, `createMakerDraft`, `updateMakerDraft`, `setProviderStatus`, `activateMaker`
  - `getGuidancePack(db, marketId) → { guides: GuideEntry[]; agreement: { id; version; body } }`, `isGuidanceCurrent(db, maker)`, `acknowledgeGuidance(tx, actor, {guideEntryIds, agreementVersionId, now})`
  - `getMakerReadiness(db, makerId) → { status; ready; guidanceAcknowledged; blockers: { code; step }[] }`
  - `listingMissingFields(fields) → string[]`, `createListing`, `reviseListing`, `publishListing`, `listMakerListings`
  - Seed: `CATALOG_IDS` (`makers.a/b`, `listings.brownies/maamoul/ghorayeba`, `versions.brownies/maamoul/ghorayeba`, guide and agreement IDs), `seedGuidance(db)`, `seedCatalog(db)`

- [ ] **Step 1: Write the migration**

`apps/api/src/db/migrations/004_catalog.sql`:
```sql
CREATE TABLE guide_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  market_id uuid NOT NULL REFERENCES markets(id),
  jurisdiction text NOT NULL,
  authority text NOT NULL,
  title text NOT NULL,
  url text NOT NULL,
  effective_date date,
  version text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  retired_at timestamptz
);

CREATE TABLE agreement_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  market_id uuid NOT NULL REFERENCES markets(id),
  version text NOT NULL,
  body text NOT NULL,
  published_at timestamptz NOT NULL,
  UNIQUE (market_id, version)
);

CREATE TABLE makers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  person_id uuid NOT NULL UNIQUE REFERENCES persons(id),
  market_id uuid NOT NULL REFERENCES markets(id),
  public_name text NOT NULL,
  locality text NOT NULL,
  kitchen_type text,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'restricted')),
  provider_status text NOT NULL DEFAULT 'not_started' CHECK (provider_status IN ('not_started', 'pending', 'enabled')),
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL,
  activated_at timestamptz
);

-- Restricted: exact kitchen address and pickup instructions. Never joined into public queries.
CREATE TABLE maker_private_details (
  maker_id uuid PRIMARY KEY REFERENCES makers(id),
  kitchen_address jsonb,
  pickup_instructions text,
  updated_at timestamptz NOT NULL
);

CREATE TABLE guidance_acknowledgments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  maker_id uuid NOT NULL REFERENCES makers(id),
  market_id uuid NOT NULL REFERENCES markets(id),
  guide_entry_ids uuid[] NOT NULL,
  guide_versions jsonb NOT NULL,
  agreement_version_id uuid NOT NULL REFERENCES agreement_versions(id),
  terms_shown text NOT NULL,
  location_context jsonb NOT NULL,
  actor_id uuid NOT NULL REFERENCES persons(id),
  acknowledged_at timestamptz NOT NULL
);
CREATE TRIGGER guidance_ack_append_only BEFORE UPDATE OR DELETE ON guidance_acknowledgments FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE listings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  maker_id uuid NOT NULL REFERENCES makers(id),
  market_id uuid NOT NULL REFERENCES markets(id),
  status text NOT NULL CHECK (status IN ('draft', 'incomplete', 'active', 'paused', 'archived', 'restricted')),
  current_version int NOT NULL,
  published_version int,
  created_at timestamptz NOT NULL
);

CREATE TABLE listing_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id uuid NOT NULL REFERENCES listings(id),
  version int NOT NULL,
  title text,
  description text,
  price_minor int CHECK (price_minor >= 0),
  currency char(3) NOT NULL,
  portion text,
  ingredients text[] NOT NULL DEFAULT '{}',
  allergens_declared text[] NOT NULL DEFAULT '{}',
  cross_contact text[] NOT NULL DEFAULT '{}',
  allergen_info_complete boolean NOT NULL DEFAULT false,
  storage text,
  methods text[] NOT NULL DEFAULT '{pickup}',
  order_types text[] NOT NULL DEFAULT '{ready}',
  created_by uuid NOT NULL REFERENCES persons(id),
  created_at timestamptz NOT NULL,
  UNIQUE (listing_id, version)
);
CREATE TRIGGER listing_versions_append_only BEFORE UPDATE OR DELETE ON listing_versions FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
```

- [ ] **Step 2: Write the failing test**

`apps/api/test/catalog.test.ts`:
```ts
import { beforeEach, describe, expect, it } from 'vitest';
import { api, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS, seedGuidance } from '../src/sandbox/seed';
import { freshSandbox } from './helpers/sandbox';

let sb: Sandbox;
const P = SANDBOX_IDS.people;
const pilot = SANDBOX_IDS.markets.pilot;

beforeEach(async () => {
  ({ sb } = await freshSandbox());
  await seedGuidance(sb.deps.pool);
});

async function startDraft(personId = P.makerA) {
  return api(sb, personId, 'POST', '/v1/makers', { marketId: pilot, publicName: 'Maker A Sweets', locality: 'Perry Hall, MD', kitchenType: 'home' });
}
async function acknowledgeCurrent(personId = P.makerA) {
  const g = await api(sb, personId, 'GET', '/v1/makers/me/guidance');
  return api(sb, personId, 'POST', '/v1/makers/me/acknowledgments', {
    guideEntryIds: g.body.guides.map((x: { id: string }) => x.id), agreementVersionId: g.body.agreement.id, accepted: true,
  });
}
const codes = (r: { body: { readiness: { blockers: { code: string }[] } } }) => r.body.readiness.blockers.map((b) => b.code);

describe('maker onboarding', () => {
  it('saves a resumable draft and lists each actionable blocker', async () => {
    expect((await startDraft()).status).toBe(201);
    expect(codes(await api(sb, P.makerA, 'GET', '/v1/makers/me'))).toEqual(['guidance_not_acknowledged', 'payment_onboarding_incomplete', 'pickup_details_missing']);
    await api(sb, P.makerA, 'PUT', '/v1/makers/me', { pickupInstructions: 'Side door, ring twice', kitchenAddress: { line1: '1 Test Way', city: 'Perry Hall', region: 'MD', postalCode: '21128' } });
    expect(codes(await api(sb, P.makerA, 'GET', '/v1/makers/me'))).toEqual(['guidance_not_acknowledged', 'payment_onboarding_incomplete']);
  });

  it('records exactly what was acknowledged and asks again after a material change', async () => {
    await startDraft();
    const stale = await api(sb, P.makerA, 'POST', '/v1/makers/me/acknowledgments', { guideEntryIds: [CATALOG_IDS.guides.mdCottage], agreementVersionId: CATALOG_IDS.agreements.pilot, accepted: true });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('guidance_changed');
    expect((await acknowledgeCurrent()).status).toBe(201);
    const row = (await sb.deps.pool.query(`SELECT guide_versions, terms_shown, actor_id, location_context FROM guidance_acknowledgments`)).rows[0];
    expect(row.actor_id).toBe(P.makerA);
    expect(row.guide_versions.map((g: { url: string }) => g.url)).toContain('https://health.maryland.gov/phpa/OEHFP/OFPCHS/Pages/CottageFoods.aspx');
    expect(row.terms_shown).toMatch(/SANDBOX/);
    expect(row.location_context).toMatchObject({ marketId: pilot, locality: 'Perry Hall, MD' });
    expect((await api(sb, P.makerA, 'GET', '/v1/makers/me')).body.readiness.guidanceAcknowledged).toBe(true);

    await sb.deps.pool.query(`INSERT INTO guide_entries (market_id, jurisdiction, authority, title, url, version) VALUES ($1, 'US-MD-Baltimore County', 'County health department', 'County notice', 'https://example.test/county', 'C-1')`, [pilot]);
    expect((await api(sb, P.makerA, 'GET', '/v1/makers/me')).body.readiness.guidanceAcknowledged).toBe(false);
    expect((await acknowledgeCurrent()).status).toBe(201);
    await api(sb, P.makerA, 'PUT', '/v1/makers/me', { locality: 'Nottingham, MD' });
    expect((await api(sb, P.makerA, 'GET', '/v1/makers/me')).body.readiness.guidanceAcknowledged).toBe(false);
  });

  it('activates only when every check passes', async () => {
    await startDraft();
    const early = await api(sb, P.makerA, 'POST', '/v1/makers/me/activate');
    expect(early.status).toBe(409);
    expect(early.body.error.blockers.length).toBe(3);
    await acknowledgeCurrent();
    await api(sb, P.makerA, 'POST', '/v1/dev/makers/me/provider-status', { status: 'enabled' });
    await api(sb, P.makerA, 'PUT', '/v1/makers/me', { pickupInstructions: 'Front porch', kitchenAddress: { line1: '1 Test Way', city: 'Perry Hall', region: 'MD', postalCode: '21128' } });
    const done = await api(sb, P.makerA, 'POST', '/v1/makers/me/activate');
    expect(done.status).toBe(200);
    expect(done.body.status).toBe('active');
  });
});

describe('listings', () => {
  async function activeMaker() {
    await startDraft();
    await acknowledgeCurrent();
    await api(sb, P.makerA, 'POST', '/v1/dev/makers/me/provider-status', { status: 'enabled' });
    await api(sb, P.makerA, 'PUT', '/v1/makers/me', { pickupInstructions: 'Front porch', kitchenAddress: { line1: '1 Test Way', city: 'Perry Hall', region: 'MD', postalCode: '21128' } });
    await api(sb, P.makerA, 'POST', '/v1/makers/me/activate');
  }

  it('publishes only complete versions and keeps later edits as new versions', async () => {
    await activeMaker();
    const draft = await api(sb, P.makerA, 'POST', '/v1/listings', { title: 'Brownie tray', description: 'Twelve fudge brownies', priceMinor: 2000, portion: '12 pieces', ingredients: ['flour', 'cocoa', 'butter', 'eggs', 'sugar'], storage: 'Room temperature, 3 days' });
    expect(draft.body).toMatchObject({ version: 1, status: 'incomplete', missing: ['allergenInfoComplete'] });
    const blocked = await api(sb, P.makerA, 'POST', `/v1/listings/${draft.body.listingId}/publish`);
    expect(blocked.status).toBe(422);
    expect(blocked.body.error.missing).toEqual(['allergenInfoComplete']);
    await api(sb, P.makerA, 'PUT', `/v1/listings/${draft.body.listingId}`, { allergensDeclared: ['wheat', 'milk', 'egg'], allergenInfoComplete: true });
    const published = await api(sb, P.makerA, 'POST', `/v1/listings/${draft.body.listingId}/publish`);
    expect(published.body).toMatchObject({ status: 'active', publishedVersion: 2 });
    await api(sb, P.makerA, 'PUT', `/v1/listings/${draft.body.listingId}`, { priceMinor: 2200 });
    const mine = await api(sb, P.makerA, 'GET', '/v1/makers/me/listings');
    expect(mine.body.listings[0]).toMatchObject({ currentVersion: 3, publishedVersion: 2, status: 'active' });
  });

  it('does not let another maker edit the listing', async () => {
    await activeMaker();
    const draft = await api(sb, P.makerA, 'POST', '/v1/listings', { title: 'Brownie tray' });
    await api(sb, P.makerB, 'POST', '/v1/makers', { marketId: pilot, publicName: 'Maker B', locality: 'Kingsville, MD' });
    expect((await api(sb, P.makerB, 'PUT', `/v1/listings/${draft.body.listingId}`, { priceMinor: 1 })).status).toBe(404);
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npx vitest run test/catalog.test.ts`
Expected: FAIL. `CATALOG_IDS` and `seedGuidance` are not exported, and the routes don't exist.

- [ ] **Step 4: Implement makers, guidance and readiness**

`apps/api/src/modules/catalog/makers.ts`:
```ts
import type { Queryable, Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import type { Actor } from '../identity/actor';
import { getMarket } from '../markets/markets';

export interface MakerRow {
  id: string; personId: string; marketId: string; publicName: string; locality: string; kitchenType: string | null;
  status: 'draft' | 'active' | 'restricted'; providerStatus: 'not_started' | 'pending' | 'enabled'; version: number;
}

const COLUMNS = `id, person_id AS "personId", market_id AS "marketId", public_name AS "publicName", locality,
  kitchen_type AS "kitchenType", status, provider_status AS "providerStatus", version`;

export async function getMaker(db: Queryable, makerId: string): Promise<MakerRow> {
  const r = await db.query<MakerRow>(`SELECT ${COLUMNS} FROM makers WHERE id = $1`, [makerId]);
  if (!r.rowCount) throw err.notFound('maker_not_found');
  return r.rows[0];
}

export async function getMakerByPerson(db: Queryable, personId: string): Promise<MakerRow | null> {
  const r = await db.query<MakerRow>(`SELECT ${COLUMNS} FROM makers WHERE person_id = $1`, [personId]);
  return r.rows[0] ?? null;
}

export async function requireOwnMaker(db: Queryable, actor: Actor): Promise<MakerRow> {
  const maker = await getMakerByPerson(db, actor.personId);
  if (!maker) throw err.notFound('maker_not_found');
  return maker;
}

export async function createMakerDraft(tx: Tx, actor: Actor, input: { marketId: string; publicName: string; locality: string; kitchenType: string | null; now: Date }): Promise<string> {
  await getMarket(tx, input.marketId);
  if (await getMakerByPerson(tx, actor.personId)) throw err.conflict('maker_exists');
  const r = await tx.query<{ id: string }>(
    `INSERT INTO makers (person_id, market_id, public_name, locality, kitchen_type, created_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [actor.personId, input.marketId, input.publicName, input.locality, input.kitchenType, input.now],
  );
  await recordAudit(tx, { actorId: actor.personId, action: 'maker.draft_created', subjectType: 'maker', subjectId: r.rows[0].id, marketId: input.marketId, at: input.now });
  return r.rows[0].id;
}

export interface MakerDraftPatch {
  publicName?: string; locality?: string; kitchenType?: string;
  pickupInstructions?: string; kitchenAddress?: { line1: string; city: string; region: string; postalCode: string };
}

export async function updateMakerDraft(tx: Tx, actor: Actor, patch: MakerDraftPatch, now: Date): Promise<void> {
  const maker = await requireOwnMaker(tx, actor);
  await tx.query(
    `UPDATE makers SET public_name = COALESCE($2, public_name), locality = COALESCE($3, locality), kitchen_type = COALESCE($4, kitchen_type), version = version + 1 WHERE id = $1`,
    [maker.id, patch.publicName ?? null, patch.locality ?? null, patch.kitchenType ?? null],
  );
  if (patch.pickupInstructions !== undefined || patch.kitchenAddress !== undefined) {
    await tx.query(
      `INSERT INTO maker_private_details (maker_id, kitchen_address, pickup_instructions, updated_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (maker_id) DO UPDATE SET kitchen_address = COALESCE(EXCLUDED.kitchen_address, maker_private_details.kitchen_address),
         pickup_instructions = COALESCE(EXCLUDED.pickup_instructions, maker_private_details.pickup_instructions), updated_at = EXCLUDED.updated_at`,
      [maker.id, patch.kitchenAddress ? JSON.stringify(patch.kitchenAddress) : null, patch.pickupInstructions ?? null, now],
    );
  }
  // Audit field names only: private values never enter the audit log.
  await recordAudit(tx, { actorId: actor.personId, action: 'maker.draft_updated', subjectType: 'maker', subjectId: maker.id, marketId: maker.marketId, after: { fields: Object.keys(patch) }, at: now });
}

/** Sandbox stand-in for provider onboarding status (Plan 04 replaces it with real connected-account onboarding). */
export async function setProviderStatus(tx: Tx, actor: Actor, input: { status: MakerRow['providerStatus']; now: Date }): Promise<void> {
  const maker = await requireOwnMaker(tx, actor);
  await tx.query(`UPDATE makers SET provider_status = $2, version = version + 1 WHERE id = $1`, [maker.id, input.status]);
  await recordAudit(tx, { actorId: actor.personId, action: 'maker.provider_status_set', subjectType: 'maker', subjectId: maker.id, after: { status: input.status }, at: input.now });
}
```

`apps/api/src/modules/catalog/guidance.ts`:
```ts
import type { Queryable, Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import type { Actor } from '../identity/actor';
import { requireOwnMaker, type MakerRow } from './makers';

export interface GuideEntry { id: string; jurisdiction: string; authority: string; title: string; url: string; effectiveDate: string | null; version: string }
export interface GuidancePack { guides: GuideEntry[]; agreement: { id: string; version: string; body: string } }

export async function getGuidancePack(db: Queryable, marketId: string): Promise<GuidancePack> {
  const guides = await db.query<GuideEntry>(
    `SELECT id, jurisdiction, authority, title, url, to_char(effective_date, 'YYYY-MM-DD') AS "effectiveDate", version
     FROM guide_entries WHERE market_id = $1 AND retired_at IS NULL ORDER BY jurisdiction, authority, id`,
    [marketId],
  );
  const agreement = await db.query<{ id: string; version: string; body: string }>(
    `SELECT id, version, body FROM agreement_versions WHERE market_id = $1 ORDER BY published_at DESC LIMIT 1`,
    [marketId],
  );
  if (!agreement.rowCount) throw err.conflict('guidance_not_published', { marketId });
  return { guides: guides.rows, agreement: agreement.rows[0] };
}

async function latestAcknowledgment(db: Queryable, makerId: string) {
  const r = await db.query<{ guideEntryIds: string[]; agreementVersionId: string; locationContext: { locality: string }; acknowledgedAt: Date }>(
    `SELECT guide_entry_ids AS "guideEntryIds", agreement_version_id AS "agreementVersionId", location_context AS "locationContext", acknowledged_at AS "acknowledgedAt"
     FROM guidance_acknowledgments WHERE maker_id = $1 ORDER BY acknowledged_at DESC, id DESC LIMIT 1`,
    [makerId],
  );
  return r.rows[0] ?? null;
}

/** Current = covers every live guide, the latest agreement, and the maker's current locality (p.3 refresh rule). */
export async function isGuidanceCurrent(db: Queryable, maker: MakerRow): Promise<boolean> {
  const ack = await latestAcknowledgment(db, maker.id);
  if (!ack) return false;
  const pack = await getGuidancePack(db, maker.marketId).catch(() => null);
  if (!pack) return false;
  return ack.agreementVersionId === pack.agreement.id
    && pack.guides.every((g) => ack.guideEntryIds.includes(g.id))
    && ack.locationContext.locality === maker.locality;
}

export async function acknowledgeGuidance(tx: Tx, actor: Actor, input: { guideEntryIds: string[]; agreementVersionId: string; now: Date }): Promise<string> {
  const maker = await requireOwnMaker(tx, actor);
  const pack = await getGuidancePack(tx, maker.marketId);
  const shown = pack.guides.map((g) => g.id).sort();
  const sent = [...input.guideEntryIds].sort();
  if (input.agreementVersionId !== pack.agreement.id || JSON.stringify(sent) !== JSON.stringify(shown)) {
    throw err.conflict('guidance_changed', { guides: pack.guides, agreement: { id: pack.agreement.id, version: pack.agreement.version } });
  }
  const r = await tx.query<{ id: string }>(
    `INSERT INTO guidance_acknowledgments (maker_id, market_id, guide_entry_ids, guide_versions, agreement_version_id, terms_shown, location_context, actor_id, acknowledged_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [maker.id, maker.marketId, shown, JSON.stringify(pack.guides), pack.agreement.id, pack.agreement.body,
      JSON.stringify({ marketId: maker.marketId, locality: maker.locality, kitchenType: maker.kitchenType }), actor.personId, input.now],
  );
  await recordAudit(tx, { actorId: actor.personId, action: 'guidance.acknowledged', subjectType: 'maker', subjectId: maker.id, marketId: maker.marketId, after: { acknowledgmentId: r.rows[0].id, agreementVersion: pack.agreement.version }, at: input.now });
  return r.rows[0].id;
}
```

`apps/api/src/modules/catalog/readiness.ts`:
```ts
import type { Queryable, Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import type { Actor } from '../identity/actor';
import { getMarket } from '../markets/markets';
import { isGuidanceCurrent } from './guidance';
import { getMaker, requireOwnMaker } from './makers';

export interface Blocker { code: string; step: 'profile' | 'guidance' | 'payments' | 'pickup_details' }
export interface Readiness { status: string; ready: boolean; guidanceAcknowledged: boolean; blockers: Blocker[] }

export async function getMakerReadiness(db: Queryable, makerId: string): Promise<Readiness> {
  const maker = await getMaker(db, makerId);
  const market = await getMarket(db, maker.marketId);
  const blockers: Blocker[] = [];
  if (market.state !== 'active' && market.state !== 'preparing' && market.state !== 'paused') blockers.push({ code: 'market_not_open_for_makers', step: 'profile' });
  if (!maker.publicName.trim() || !maker.locality.trim()) blockers.push({ code: 'profile_incomplete', step: 'profile' });
  const guidanceAcknowledged = await isGuidanceCurrent(db, maker);
  if (!guidanceAcknowledged) blockers.push({ code: 'guidance_not_acknowledged', step: 'guidance' });
  if (maker.providerStatus !== 'enabled') blockers.push({ code: 'payment_onboarding_incomplete', step: 'payments' });
  const priv = await db.query(`SELECT pickup_instructions, kitchen_address FROM maker_private_details WHERE maker_id = $1`, [makerId]);
  if (!priv.rows[0]?.pickup_instructions || !priv.rows[0]?.kitchen_address) blockers.push({ code: 'pickup_details_missing', step: 'pickup_details' });
  return { status: maker.status, ready: blockers.length === 0, guidanceAcknowledged, blockers };
}

export async function activateMaker(tx: Tx, actor: Actor, now: Date): Promise<Readiness> {
  const maker = await requireOwnMaker(tx, actor);
  const readiness = await getMakerReadiness(tx, maker.id);
  if (!readiness.ready) throw err.conflict('maker_not_ready', { blockers: readiness.blockers });
  if (maker.status === 'restricted') throw err.conflict('maker_restricted');
  await tx.query(`UPDATE makers SET status = 'active', activated_at = COALESCE(activated_at, $2), version = version + 1 WHERE id = $1`, [maker.id, now]);
  await recordAudit(tx, { actorId: actor.personId, action: 'maker.activated', subjectType: 'maker', subjectId: maker.id, marketId: maker.marketId, at: now });
  return getMakerReadiness(tx, maker.id);
}
```

- [ ] **Step 5: Implement listings**

`apps/api/src/modules/catalog/listings.ts`:
```ts
import type { Queryable, Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { appendOutbox } from '../../platform/outbox';
import type { Actor } from '../identity/actor';
import { getMarket } from '../markets/markets';
import { requireOwnMaker } from './makers';

export interface ListingFields {
  title?: string | null; description?: string | null; priceMinor?: number | null; portion?: string | null;
  ingredients?: string[]; allergensDeclared?: string[]; crossContact?: string[]; allergenInfoComplete?: boolean; storage?: string | null;
}

/** Required before publishing (p.5). A missing allergen declaration never means "allergen-free" (security doc, maker view). */
export function listingMissingFields(f: ListingFields): string[] {
  const missing: string[] = [];
  if (!f.title?.trim()) missing.push('title');
  if (!f.description?.trim()) missing.push('description');
  if (!f.priceMinor || f.priceMinor <= 0) missing.push('priceMinor');
  if (!f.portion?.trim()) missing.push('portion');
  if (!f.ingredients?.length) missing.push('ingredients');
  if (!f.allergenInfoComplete) missing.push('allergenInfoComplete');
  if (!f.storage?.trim()) missing.push('storage');
  return missing;
}

const VERSION_COLUMNS = `id, version, title, description, price_minor AS "priceMinor", currency, portion, ingredients,
  allergens_declared AS "allergensDeclared", cross_contact AS "crossContact", allergen_info_complete AS "allergenInfoComplete", storage`;

async function insertVersion(tx: Tx, listingId: string, version: number, currency: string, f: ListingFields, actorId: string, now: Date): Promise<string> {
  const r = await tx.query<{ id: string }>(
    `INSERT INTO listing_versions (listing_id, version, title, description, price_minor, currency, portion, ingredients, allergens_declared, cross_contact, allergen_info_complete, storage, created_by, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
    [listingId, version, f.title ?? null, f.description ?? null, f.priceMinor ?? null, currency, f.portion ?? null,
      f.ingredients ?? [], f.allergensDeclared ?? [], f.crossContact ?? [], f.allergenInfoComplete ?? false, f.storage ?? null, actorId, now],
  );
  return r.rows[0].id;
}

export async function createListing(tx: Tx, actor: Actor, fields: ListingFields, now: Date) {
  const maker = await requireOwnMaker(tx, actor);
  const market = await getMarket(tx, maker.marketId);
  const missing = listingMissingFields(fields);
  const status = missing.length ? 'incomplete' : 'draft';
  const listing = await tx.query<{ id: string }>(
    `INSERT INTO listings (maker_id, market_id, status, current_version, created_at) VALUES ($1, $2, $3, 1, $4) RETURNING id`,
    [maker.id, maker.marketId, status, now],
  );
  const versionId = await insertVersion(tx, listing.rows[0].id, 1, market.currency, fields, actor.personId, now);
  await recordAudit(tx, { actorId: actor.personId, action: 'listing.created', subjectType: 'listing', subjectId: listing.rows[0].id, marketId: maker.marketId, after: { version: 1 }, at: now });
  return { listingId: listing.rows[0].id, versionId, version: 1, status, missing };
}

async function lockOwnListing(tx: Tx, makerId: string, listingId: string) {
  const r = await tx.query<{ id: string; status: string; currentVersion: number; publishedVersion: number | null; marketId: string }>(
    `SELECT id, status, current_version AS "currentVersion", published_version AS "publishedVersion", market_id AS "marketId" FROM listings WHERE id = $1 AND maker_id = $2 FOR UPDATE`,
    [listingId, makerId],
  );
  if (!r.rowCount) throw err.notFound('listing_not_found');
  return r.rows[0];
}

async function getVersion(db: Queryable, listingId: string, version: number) {
  const r = await db.query<ListingFields & { id: string; version: number; currency: string }>(`SELECT ${VERSION_COLUMNS} FROM listing_versions WHERE listing_id = $1 AND version = $2`, [listingId, version]);
  return r.rows[0];
}

export async function reviseListing(tx: Tx, actor: Actor, listingId: string, patch: ListingFields, now: Date) {
  const maker = await requireOwnMaker(tx, actor);
  const listing = await lockOwnListing(tx, maker.id, listingId);
  const prev = await getVersion(tx, listingId, listing.currentVersion);
  const merged: ListingFields = { ...prev, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
  const version = listing.currentVersion + 1;
  const versionId = await insertVersion(tx, listingId, version, prev.currency, merged, actor.personId, now);
  const missing = listingMissingFields(merged);
  const status = listing.status === 'active' ? 'active' : missing.length ? 'incomplete' : 'draft';
  await tx.query(`UPDATE listings SET current_version = $2, status = $3 WHERE id = $1`, [listingId, version, status]);
  await recordAudit(tx, { actorId: actor.personId, action: 'listing.revised', subjectType: 'listing', subjectId: listingId, marketId: listing.marketId, after: { version, changed: Object.keys(patch) }, at: now });
  return { listingId, versionId, version, status, missing };
}

export async function publishListing(tx: Tx, actor: Actor, listingId: string, now: Date) {
  const maker = await requireOwnMaker(tx, actor);
  if (maker.status !== 'active') throw err.conflict('maker_not_active');
  const listing = await lockOwnListing(tx, maker.id, listingId);
  const current = await getVersion(tx, listingId, listing.currentVersion);
  const missing = listingMissingFields(current);
  if (missing.length) throw err.invalid('listing_incomplete', { missing });
  await tx.query(`UPDATE listings SET status = 'active', published_version = current_version WHERE id = $1`, [listingId]);
  await recordAudit(tx, { actorId: actor.personId, action: 'listing.published', subjectType: 'listing', subjectId: listingId, marketId: listing.marketId, after: { version: listing.currentVersion }, at: now });
  await appendOutbox(tx, { eventType: 'listing.published', aggregateType: 'listing', aggregateId: listingId, aggregateVersion: listing.currentVersion, marketId: listing.marketId, payload: { versionId: current.id }, occurredAt: now });
  return { listingId, status: 'active', publishedVersion: listing.currentVersion, versionId: current.id };
}

export async function listMakerListings(db: Queryable, makerId: string) {
  const r = await db.query(
    `SELECT l.id AS "listingId", l.status, l.current_version AS "currentVersion", l.published_version AS "publishedVersion", v.title, v.price_minor AS "priceMinor"
     FROM listings l JOIN listing_versions v ON v.listing_id = l.id AND v.version = l.current_version
     WHERE l.maker_id = $1 ORDER BY l.created_at DESC`,
    [makerId],
  );
  return r.rows;
}
```

- [ ] **Step 6: Implement catalog routes and register them**

`apps/api/src/modules/catalog/routes.ts`:
```ts
import { z } from 'zod';
import { command, created, ok, query } from '../../http/command';
import type { RouteModule } from '../../routes';
import { acknowledgeGuidance, getGuidancePack, isGuidanceCurrent } from './guidance';
import { createListing, listMakerListings, publishListing, reviseListing } from './listings';
import { createMakerDraft, requireOwnMaker, setProviderStatus, updateMakerDraft } from './makers';
import { activateMaker, getMakerReadiness } from './readiness';

const ListingBody = z.object({
  title: z.string().max(120).optional(), description: z.string().max(2000).optional(),
  priceMinor: z.number().int().positive().max(1_000_000).optional(), portion: z.string().max(120).optional(),
  ingredients: z.array(z.string().min(1).max(80)).max(60).optional(), allergensDeclared: z.array(z.string().min(1).max(40)).max(20).optional(),
  crossContact: z.array(z.string().min(1).max(40)).max(20).optional(), allergenInfoComplete: z.boolean().optional(), storage: z.string().max(300).optional(),
});

export const catalogRoutes: RouteModule = (app, deps) => {
  app.post('/v1/makers', command(deps, 'maker.create', z.object({
    marketId: z.string().uuid(), publicName: z.string().min(1).max(80), locality: z.string().min(1).max(80), kitchenType: z.string().max(40).optional(),
  }), async ({ tx, actor, now }, { body }) => created({ makerId: await createMakerDraft(tx, actor, { ...body, kitchenType: body.kitchenType ?? null, now }) })));

  app.get('/v1/makers/me', query(deps, async ({ tx, actor }) => {
    const maker = await requireOwnMaker(tx, actor);
    return { ...maker, readiness: await getMakerReadiness(tx, maker.id) };
  }));

  app.put('/v1/makers/me', command(deps, 'maker.update', z.object({
    publicName: z.string().min(1).max(80).optional(), locality: z.string().min(1).max(80).optional(), kitchenType: z.string().max(40).optional(),
    pickupInstructions: z.string().min(1).max(500).optional(),
    kitchenAddress: z.object({ line1: z.string().min(1), city: z.string().min(1), region: z.string().min(2), postalCode: z.string().min(3) }).optional(),
  }), async ({ tx, actor, now }, { body }) => {
    await updateMakerDraft(tx, actor, body, now);
    const maker = await requireOwnMaker(tx, actor);
    return ok({ makerId: maker.id, readiness: await getMakerReadiness(tx, maker.id) });
  }));

  app.get('/v1/makers/me/guidance', query(deps, async ({ tx, actor }) => {
    const maker = await requireOwnMaker(tx, actor);
    return { ...(await getGuidancePack(tx, maker.marketId)), current: await isGuidanceCurrent(tx, maker) };
  }));

  app.post('/v1/makers/me/acknowledgments', command(deps, 'guidance.acknowledge', z.object({
    guideEntryIds: z.array(z.string().uuid()).min(1), agreementVersionId: z.string().uuid(), accepted: z.literal(true),
  }), async ({ tx, actor, now }, { body }) => created({ acknowledgmentId: await acknowledgeGuidance(tx, actor, { ...body, now }) })));

  app.post('/v1/dev/makers/me/provider-status', command(deps, 'maker.dev_provider_status', z.object({ status: z.enum(['not_started', 'pending', 'enabled']) }),
    async ({ tx, actor, now }, { body }) => { await setProviderStatus(tx, actor, { status: body.status, now }); return ok({ providerStatus: body.status }); }));

  app.post('/v1/makers/me/activate', command(deps, 'maker.activate', z.object({}), async ({ tx, actor, now }) => ok(await activateMaker(tx, actor, now))));

  app.get('/v1/makers/me/listings', query(deps, async ({ tx, actor }) => ({ listings: await listMakerListings(tx, (await requireOwnMaker(tx, actor)).id) })));

  app.post('/v1/listings', command(deps, 'listing.create', ListingBody, async ({ tx, actor, now }, { body }) => created(await createListing(tx, actor, body, now))));

  app.put('/v1/listings/:listingId', command(deps, 'listing.revise', ListingBody, async ({ tx, actor, now }, { params, body }) =>
    ok(await reviseListing(tx, actor, params.listingId, body, now))));

  app.post('/v1/listings/:listingId/publish', command(deps, 'listing.publish', z.object({}), async ({ tx, actor, now }, { params }) =>
    ok(await publishListing(tx, actor, params.listingId, now))));
};
```

Modify `apps/api/src/routes.ts`. Add the import and the list entry:
```ts
import { catalogRoutes } from './modules/catalog/routes';
```
```ts
export const routeModules: RouteModule[] = [
  healthRoutes,
  identityRoutes,
  marketRoutes,
  catalogRoutes,
];
```

- [ ] **Step 7: Append the catalog seed**

Append to `apps/api/src/sandbox/seed.ts`:
```ts
export const CATALOG_IDS = {
  guides: { mdCottage: '00000000-0000-4000-8000-000000000301', mdComar: '00000000-0000-4000-8000-000000000302', londonFsa: '00000000-0000-4000-8000-000000000311' },
  agreements: { pilot: '00000000-0000-4000-8000-000000000401', london: '00000000-0000-4000-8000-000000000402' },
  makers: { a: '00000000-0000-4000-8000-000000000501', b: '00000000-0000-4000-8000-000000000502' },
  listings: { brownies: '00000000-0000-4000-8000-000000000601', maamoul: '00000000-0000-4000-8000-000000000602', ghorayeba: '00000000-0000-4000-8000-000000000603' },
  versions: { brownies: '00000000-0000-4000-8000-000000000701', maamoul: '00000000-0000-4000-8000-000000000702', ghorayeba: '00000000-0000-4000-8000-000000000703' },
} as const;

/** Marker string used by privacy tests: it must never appear in public responses. */
export const PRIVATE_PICKUP_MARKER = 'SANDBOX-PRIVATE-PICKUP';

export async function seedGuidance(db: Queryable): Promise<void> {
  const G = CATALOG_IDS.guides;
  const A = CATALOG_IDS.agreements;
  await db.query(
    `INSERT INTO guide_entries (id, market_id, jurisdiction, authority, title, url, effective_date, version) VALUES
      ($1, $4, 'US-MD', 'Maryland Department of Health, Office of Food Protection', 'Cottage food businesses', 'https://health.maryland.gov/phpa/OEHFP/OFPCHS/Pages/CottageFoods.aspx', '2026-09-17', 'MDH-2026-09-17'),
      ($2, $4, 'US-MD', 'Code of Maryland Regulations', 'COMAR 10.15.03.27 cottage food', 'https://regs.maryland.gov/us/md/exec/comar/10.15.03/index.full.html', NULL, 'COMAR-checked-2026-11-18'),
      ($3, $5, 'GB-ENG', 'Food Standards Agency', 'Register a food business', 'https://register.food.gov.uk/new?lang=en', NULL, 'FSA-checked-2026-11-18')
     ON CONFLICT (id) DO NOTHING`,
    [G.mdCottage, G.mdComar, G.londonFsa, SANDBOX_IDS.markets.pilot, SANDBOX_IDS.markets.london],
  );
  await db.query(
    `INSERT INTO agreement_versions (id, market_id, version, body, published_at) VALUES
      ($1, $3, 'sandbox-maker-terms-v0', 'SANDBOX ONLY. Not reviewed terms. I confirm I received the official guidance shown and will verify and follow the rules that apply to my kitchen and products.', '2026-11-18T00:00:00Z'),
      ($2, $4, 'sandbox-maker-terms-uk-v0', 'SANDBOX ONLY. Not reviewed terms (UK).', '2026-11-18T00:00:00Z')
     ON CONFLICT (id) DO NOTHING`,
    [A.pilot, A.london, SANDBOX_IDS.markets.pilot, SANDBOX_IDS.markets.london],
  );
}

/** Two active makers with acknowledged guidance and three published listings (p.5 pilot shortlist). */
export async function seedCatalog(db: Queryable): Promise<void> {
  await seedGuidance(db);
  const C = CATALOG_IDS;
  const pilot = SANDBOX_IDS.markets.pilot;
  const makers: [string, string, string, string][] = [
    [C.makers.a, SANDBOX_IDS.people.makerA, 'Maker A Sweets (sandbox)', 'Perry Hall, MD'],
    [C.makers.b, SANDBOX_IDS.people.makerB, 'Maker B Bakery (sandbox)', 'Kingsville, MD'],
  ];
  for (const [id, personId, name, locality] of makers) {
    await db.query(
      `INSERT INTO makers (id, person_id, market_id, public_name, locality, kitchen_type, status, provider_status, created_at, activated_at)
       VALUES ($1, $2, $3, $4, $5, 'home', 'active', 'enabled', now(), now()) ON CONFLICT (id) DO NOTHING`,
      [id, personId, pilot, name, locality],
    );
    await db.query(
      `INSERT INTO maker_private_details (maker_id, kitchen_address, pickup_instructions, updated_at) VALUES ($1, $2, $3, now()) ON CONFLICT (maker_id) DO NOTHING`,
      [id, JSON.stringify({ line1: '1 Synthetic Way', city: locality, region: 'MD', postalCode: '21128' }), `${PRIVATE_PICKUP_MARKER}: side door, ring twice`],
    );
    const ack = await db.query(`SELECT 1 FROM guidance_acknowledgments WHERE maker_id = $1`, [id]);
    if (!ack.rowCount) {
      await db.query(
        `INSERT INTO guidance_acknowledgments (maker_id, market_id, guide_entry_ids, guide_versions, agreement_version_id, terms_shown, location_context, actor_id, acknowledged_at)
         SELECT $1, $2, array_agg(g.id ORDER BY g.id), jsonb_agg(to_jsonb(g) ORDER BY g.id), $3, a.body, $4, $5, now()
         FROM guide_entries g CROSS JOIN agreement_versions a WHERE g.market_id = $2 AND g.retired_at IS NULL AND a.id = $3 GROUP BY a.body`,
        [id, pilot, C.agreements.pilot, JSON.stringify({ marketId: pilot, locality, kitchenType: 'home' }), personId],
      );
    }
  }
  const listings: [string, string, string, string, number, string, string[], string[]][] = [
    [C.listings.brownies, C.versions.brownies, C.makers.a, 'Brownie tray', 2000, '12 pieces', ['flour', 'cocoa', 'butter', 'eggs', 'sugar'], ['wheat', 'milk', 'egg']],
    [C.listings.maamoul, C.versions.maamoul, C.makers.a, 'Date maamoul box', 1800, '10 pieces', ['semolina', 'dates', 'butter', 'orange blossom water'], ['wheat', 'milk']],
    [C.listings.ghorayeba, C.versions.ghorayeba, C.makers.b, 'Ghorayeba box', 1500, '15 pieces', ['flour', 'ghee', 'sugar', 'pistachio'], ['wheat', 'milk', 'tree nuts']],
  ];
  for (const [listingId, versionId, makerId, title, price, portion, ingredients, allergens] of listings) {
    const personId = makerId === C.makers.a ? SANDBOX_IDS.people.makerA : SANDBOX_IDS.people.makerB;
    await db.query(`INSERT INTO listings (id, maker_id, market_id, status, current_version, published_version, created_at) VALUES ($1, $2, $3, 'active', 1, 1, now()) ON CONFLICT (id) DO NOTHING`, [listingId, makerId, pilot]);
    await db.query(
      `INSERT INTO listing_versions (id, listing_id, version, title, description, price_minor, currency, portion, ingredients, allergens_declared, cross_contact, allergen_info_complete, storage, created_by, created_at)
       VALUES ($1, $2, 1, $3, $4, $5, 'USD', $6, $7, $8, '{sesame}', true, 'Room temperature, 3 days', $9, now()) ON CONFLICT (id) DO NOTHING`,
      [versionId, listingId, title, `${title} (synthetic sandbox listing)`, price, portion, ingredients, allergens, personId],
    );
  }
}
```

- [ ] **Step 8: Run tests to verify they pass**

Run: `npx vitest run test/catalog.test.ts`
Expected: PASS, 5 tests. Then run `npm test -w @sah/api`. Expected: all green.

- [ ] **Step 9: Commit**

```bash
git add -A
git commit -m "feat(catalog): maker drafts, guidance acknowledgment, readiness and versioned listings"
```

---

### Task 7: Ready-stock inventory, reservations and discovery (T05, T04 server)

**Files:**
- Create: `apps/api/src/db/migrations/005_inventory.sql`
- Create: `apps/api/src/modules/inventory/stock.ts`, `discovery.ts`, `routes.ts`
- Modify: `apps/api/src/routes.ts` (append `inventoryRoutes`)
- Modify: `apps/api/src/sandbox/seed.ts` (append `STOCK_IDS`, `seedStock`, `seedWorld`)
- Modify: `apps/api/test/helpers/sandbox.ts` (append `freshWorld`)
- Test: `apps/api/test/inventory.test.ts`, `apps/api/test/discovery.test.ts`

**Interfaces:**
- Consumes: `requireOwnMaker` (Task 6), `getMarket` (Task 5).
- Produces:
  - `addStock(tx, actor, {listingId, quantity, reason, now}) → Availability`
  - `reserveStock(tx, {sellerOrderId, items: {stockItemId; quantity}[], now})`. Throws `409 insufficient_stock {stockItemId, available}`.
  - `commitReservations(tx, {sellerOrderId, now}) → 'committed' | 'already_committed' | 'not_held'`
  - `releaseReservations(tx, {sellerOrderId, reason, now}) → number` (units released)
  - `recordDisposition(tx, {sellerOrderId, disposition: 'return_to_stock' | 'waste', actorId, reason, now}) → number`
  - `getAvailability(db, listingId) → { stockItemId; onHand; held; available }`
  - `discover(db, {marketId, q?}) → { market; listings: PublicListing[] }`, `getPublicListing(db, listingId)`
  - Seed: `STOCK_IDS` (`brownies`, `maamoul`, `ghorayeba`), `seedStock(db)` (1 / 5 / 3 units), `seedWorld(db)`. Test helper `freshWorld()`.

- [ ] **Step 1: Write the migration**

`apps/api/src/db/migrations/005_inventory.sql`:
```sql
CREATE TABLE stock_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id uuid NOT NULL UNIQUE REFERENCES listings(id),
  maker_id uuid NOT NULL REFERENCES makers(id),
  on_hand int NOT NULL DEFAULT 0 CHECK (on_hand >= 0),
  held int NOT NULL DEFAULT 0 CHECK (held >= 0),
  updated_at timestamptz NOT NULL,
  CHECK (held <= on_hand)
);

CREATE TABLE stock_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  stock_item_id uuid NOT NULL REFERENCES stock_items(id),
  kind text NOT NULL CHECK (kind IN ('batch_add', 'correction_add', 'correction_remove', 'sale_commit', 'return_to_stock', 'waste')),
  quantity int NOT NULL CHECK (quantity > 0),
  reason text NOT NULL,
  seller_order_id uuid,
  actor_id uuid REFERENCES persons(id),
  at timestamptz NOT NULL
);
CREATE INDEX stock_movements_item ON stock_movements (stock_item_id, at);
CREATE UNIQUE INDEX stock_movements_one_disposition ON stock_movements (seller_order_id, stock_item_id) WHERE kind IN ('return_to_stock', 'waste');
CREATE TRIGGER stock_movements_append_only BEFORE UPDATE OR DELETE ON stock_movements FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- seller_order_id has no FK: inventory owns reservations and is written before the order module's tables in some tests.
CREATE TABLE reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  stock_item_id uuid NOT NULL REFERENCES stock_items(id),
  seller_order_id uuid NOT NULL,
  quantity int NOT NULL CHECK (quantity > 0),
  status text NOT NULL CHECK (status IN ('held', 'committed', 'released')),
  created_at timestamptz NOT NULL,
  resolved_at timestamptz,
  release_reason text,
  UNIQUE (seller_order_id, stock_item_id)
);
CREATE INDEX reservations_held ON reservations (stock_item_id) WHERE status = 'held';
```

- [ ] **Step 2: Write the failing tests**

Append to `apps/api/test/helpers/sandbox.ts`:
```ts
import { seedWorld } from '../../src/sandbox/seed';

/** People, markets, two active makers, three listings and stock (brownies 1, maamoul 5, ghorayeba 3). */
export async function freshWorld(opts: { clockIso?: string } = {}) {
  const ctx = await freshSandbox(opts);
  await seedWorld(ctx.sb.deps.pool);
  return ctx;
}
```

`apps/api/test/inventory.test.ts`:
```ts
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { withTx } from '../src/db/pool';
import { commitReservations, getAvailability, recordDisposition, releaseReservations, reserveStock } from '../src/modules/inventory/stock';
import { api, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS, STOCK_IDS } from '../src/sandbox/seed';
import { freshWorld } from './helpers/sandbox';

let sb: Sandbox;
beforeEach(async () => { ({ sb } = await freshWorld()); });
const now = () => sb.clock.now();
const reserveOne = (sellerOrderId: string) => withTx(sb.deps.pool, (tx) => reserveStock(tx, { sellerOrderId, items: [{ stockItemId: STOCK_IDS.brownies, quantity: 1 }], now: now() }));

describe('reservations', () => {
  it('gives the last unit to exactly one of 50 concurrent buyers', async () => {
    const results = await Promise.allSettled(Array.from({ length: 50 }, () => reserveOne(randomUUID())));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejected).toHaveLength(49);
    expect(rejected.every((r) => r.reason.code === 'insufficient_stock')).toBe(true);
    expect(await getAvailability(sb.deps.pool, CATALOG_IDS.listings.brownies)).toMatchObject({ onHand: 1, held: 1, available: 0 });
  });

  it('releases a hold exactly once', async () => {
    const orderId = randomUUID();
    await reserveOne(orderId);
    expect(await withTx(sb.deps.pool, (tx) => releaseReservations(tx, { sellerOrderId: orderId, reason: 'test', now: now() }))).toBe(1);
    expect(await withTx(sb.deps.pool, (tx) => releaseReservations(tx, { sellerOrderId: orderId, reason: 'test', now: now() }))).toBe(0);
    expect(await getAvailability(sb.deps.pool, CATALOG_IDS.listings.brownies)).toMatchObject({ onHand: 1, held: 0, available: 1 });
  });

  it('commits once, decrements on-hand, and cannot commit after release', async () => {
    const a = randomUUID();
    await reserveOne(a);
    expect(await withTx(sb.deps.pool, (tx) => commitReservations(tx, { sellerOrderId: a, now: now() }))).toBe('committed');
    expect(await withTx(sb.deps.pool, (tx) => commitReservations(tx, { sellerOrderId: a, now: now() }))).toBe('already_committed');
    expect(await getAvailability(sb.deps.pool, CATALOG_IDS.listings.brownies)).toMatchObject({ onHand: 0, held: 0, available: 0 });
    const moves = await sb.deps.pool.query(`SELECT kind, quantity FROM stock_movements WHERE seller_order_id = $1`, [a]);
    expect(moves.rows).toEqual([{ kind: 'sale_commit', quantity: 1 }]);

    const b = randomUUID();
    await withTx(sb.deps.pool, (tx) => reserveStock(tx, { sellerOrderId: b, items: [{ stockItemId: STOCK_IDS.maamoul, quantity: 2 }], now: now() }));
    await withTx(sb.deps.pool, (tx) => releaseReservations(tx, { sellerOrderId: b, reason: 'test', now: now() }));
    expect(await withTx(sb.deps.pool, (tx) => commitReservations(tx, { sellerOrderId: b, now: now() }))).toBe('not_held');
  });

  it('records one explicit disposition for committed stock', async () => {
    const a = randomUUID();
    await reserveOne(a);
    await withTx(sb.deps.pool, (tx) => commitReservations(tx, { sellerOrderId: a, now: now() }));
    expect(await withTx(sb.deps.pool, (tx) => recordDisposition(tx, { sellerOrderId: a, disposition: 'return_to_stock', actorId: SANDBOX_IDS.people.makerA, reason: 'unopened', now: now() }))).toBe(1);
    expect(await withTx(sb.deps.pool, (tx) => recordDisposition(tx, { sellerOrderId: a, disposition: 'waste', actorId: SANDBOX_IDS.people.makerA, reason: 'second try', now: now() }))).toBe(0);
    expect(await getAvailability(sb.deps.pool, CATALOG_IDS.listings.brownies)).toMatchObject({ onHand: 1, available: 1 });
  });

  it('lets only the owning maker add stock', async () => {
    const added = await api(sb, SANDBOX_IDS.people.makerA, 'POST', `/v1/listings/${CATALOG_IDS.listings.brownies}/stock`, { quantity: 2, reason: 'morning batch' });
    expect(added.body).toMatchObject({ onHand: 3, available: 3 });
    expect((await api(sb, SANDBOX_IDS.people.makerB, 'POST', `/v1/listings/${CATALOG_IDS.listings.brownies}/stock`, { quantity: 2, reason: 'x' })).status).toBe(404);
  });
});
```

`apps/api/test/discovery.test.ts`:
```ts
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { withTx } from '../src/db/pool';
import { reserveStock } from '../src/modules/inventory/stock';
import { api, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS, PRIVATE_PICKUP_MARKER, SANDBOX_IDS, STOCK_IDS } from '../src/sandbox/seed';
import { freshWorld } from './helpers/sandbox';

let sb: Sandbox;
beforeEach(async () => { ({ sb } = await freshWorld()); });
const pilot = SANDBOX_IDS.markets.pilot;

describe('guest discovery', () => {
  it('lists orderable listings first with public data only', async () => {
    await withTx(sb.deps.pool, (tx) => reserveStock(tx, { sellerOrderId: randomUUID(), items: [{ stockItemId: STOCK_IDS.brownies, quantity: 1 }], now: sb.clock.now() }));
    const res = await api(sb, null, 'GET', `/v1/discovery?marketId=${pilot}`);
    expect(res.status).toBe(200);
    expect(res.body.market).toMatchObject({ id: pilot, checkoutEnabled: true, currency: 'USD', timezone: 'America/New_York' });
    expect(res.body.listings.map((l: { title: string; available: number }) => [l.title, l.available])).toEqual([
      ['Date maamoul box', 5], ['Ghorayeba box', 3], ['Brownie tray', 0],
    ]);
    expect(res.body.listings[0]).toMatchObject({ maker: { publicName: 'Maker A Sweets (sandbox)', locality: 'Perry Hall, MD' }, allergensDeclared: ['wheat', 'milk'], crossContact: ['sesame'], methods: ['pickup'] });
    expect(JSON.stringify(res.body)).not.toContain(PRIVATE_PICKUP_MARKER);
    expect(JSON.stringify(res.body)).not.toContain('1 Synthetic Way');
  });

  it('keeps browsing on while checkout is paused, and shows nothing in an unlaunched market', async () => {
    await api(sb, SANDBOX_IDS.people.founderB, 'POST', `/v1/ops/markets/${pilot}/pause`, { reason: 'drill' });
    const paused = await api(sb, null, 'GET', `/v1/discovery?marketId=${pilot}`);
    expect(paused.body.market.checkoutEnabled).toBe(false);
    expect(paused.body.listings).toHaveLength(3);
    const london = await api(sb, null, 'GET', `/v1/discovery?marketId=${SANDBOX_IDS.markets.london}`);
    expect(london.body.listings).toEqual([]);
  });

  it('filters by text and returns the published version detail', async () => {
    const res = await api(sb, null, 'GET', `/v1/discovery?marketId=${pilot}&q=maamoul`);
    expect(res.body.listings.map((l: { listingId: string }) => l.listingId)).toEqual([CATALOG_IDS.listings.maamoul]);
    const detail = await api(sb, null, 'GET', `/v1/listings/${CATALOG_IDS.listings.maamoul}`);
    expect(detail.body).toMatchObject({ versionId: CATALOG_IDS.versions.maamoul, priceMinor: 1800, available: 5, ingredients: ['semolina', 'dates', 'butter', 'orange blossom water'] });
  });
});
```

- [ ] **Step 3: Run tests to verify they fail**

Run: `npx vitest run test/inventory.test.ts test/discovery.test.ts`
Expected: FAIL, `STOCK_IDS`, `seedWorld` and `modules/inventory/stock` are missing.

- [ ] **Step 4: Implement stock and reservations**

`apps/api/src/modules/inventory/stock.ts`:
```ts
import type { Queryable, Tx } from '../../db/pool';
import { err } from '../../platform/errors';
import type { Actor } from '../identity/actor';
import { requireOwnMaker } from '../catalog/makers';

export interface Availability { stockItemId: string; onHand: number; held: number; available: number }

export async function getAvailability(db: Queryable, listingId: string): Promise<Availability> {
  const r = await db.query<Availability>(
    `SELECT id AS "stockItemId", on_hand AS "onHand", held, on_hand - held AS available FROM stock_items WHERE listing_id = $1`,
    [listingId],
  );
  return r.rows[0] ?? { stockItemId: '', onHand: 0, held: 0, available: 0 };
}

export async function addStock(tx: Tx, actor: Actor, input: { listingId: string; quantity: number; reason: string; now: Date }): Promise<Availability> {
  const maker = await requireOwnMaker(tx, actor);
  const listing = await tx.query(`SELECT 1 FROM listings WHERE id = $1 AND maker_id = $2`, [input.listingId, maker.id]);
  if (!listing.rowCount) throw err.notFound('listing_not_found');
  await tx.query(
    `INSERT INTO stock_items (listing_id, maker_id, on_hand, held, updated_at) VALUES ($1, $2, 0, 0, $3) ON CONFLICT (listing_id) DO NOTHING`,
    [input.listingId, maker.id, input.now],
  );
  const item = await tx.query<{ id: string }>(`SELECT id FROM stock_items WHERE listing_id = $1 FOR UPDATE`, [input.listingId]);
  await tx.query(`UPDATE stock_items SET on_hand = on_hand + $2, updated_at = $3 WHERE id = $1`, [item.rows[0].id, input.quantity, input.now]);
  await tx.query(
    `INSERT INTO stock_movements (stock_item_id, kind, quantity, reason, actor_id, at) VALUES ($1, 'batch_add', $2, $3, $4, $5)`,
    [item.rows[0].id, input.quantity, input.reason, actor.personId, input.now],
  );
  return getAvailability(tx, input.listingId);
}

/** Locks stock rows in ascending id order so competing multi-item orders cannot deadlock. */
export async function reserveStock(tx: Tx, input: { sellerOrderId: string; items: { stockItemId: string; quantity: number }[]; now: Date }): Promise<void> {
  const items = [...input.items].sort((a, b) => a.stockItemId.localeCompare(b.stockItemId));
  for (const item of items) {
    const r = await tx.query<{ onHand: number; held: number }>(`SELECT on_hand AS "onHand", held FROM stock_items WHERE id = $1 FOR UPDATE`, [item.stockItemId]);
    if (!r.rowCount) throw err.conflict('insufficient_stock', { stockItemId: item.stockItemId, available: 0 });
    const available = r.rows[0].onHand - r.rows[0].held;
    if (available < item.quantity) throw err.conflict('insufficient_stock', { stockItemId: item.stockItemId, available });
    await tx.query(`UPDATE stock_items SET held = held + $2, updated_at = $3 WHERE id = $1`, [item.stockItemId, item.quantity, input.now]);
    await tx.query(
      `INSERT INTO reservations (stock_item_id, seller_order_id, quantity, status, created_at) VALUES ($1, $2, $3, 'held', $4)`,
      [item.stockItemId, input.sellerOrderId, item.quantity, input.now],
    );
  }
}

async function lockReservations(tx: Tx, sellerOrderId: string) {
  const r = await tx.query<{ id: string; stockItemId: string; quantity: number; status: 'held' | 'committed' | 'released' }>(
    `SELECT id, stock_item_id AS "stockItemId", quantity, status FROM reservations WHERE seller_order_id = $1 ORDER BY stock_item_id FOR UPDATE`,
    [sellerOrderId],
  );
  return r.rows;
}

export async function commitReservations(tx: Tx, input: { sellerOrderId: string; now: Date }): Promise<'committed' | 'already_committed' | 'not_held'> {
  const rows = await lockReservations(tx, input.sellerOrderId);
  if (rows.length === 0 || rows.some((r) => r.status === 'released')) return 'not_held';
  if (rows.every((r) => r.status === 'committed')) return 'already_committed';
  for (const r of rows.filter((x) => x.status === 'held')) {
    await tx.query(`SELECT 1 FROM stock_items WHERE id = $1 FOR UPDATE`, [r.stockItemId]);
    await tx.query(`UPDATE stock_items SET on_hand = on_hand - $2, held = held - $2, updated_at = $3 WHERE id = $1`, [r.stockItemId, r.quantity, input.now]);
    await tx.query(`UPDATE reservations SET status = 'committed', resolved_at = $2 WHERE id = $1`, [r.id, input.now]);
    await tx.query(
      `INSERT INTO stock_movements (stock_item_id, kind, quantity, reason, seller_order_id, at) VALUES ($1, 'sale_commit', $2, 'verified payment', $3, $4)`,
      [r.stockItemId, r.quantity, input.sellerOrderId, input.now],
    );
  }
  return 'committed';
}

export async function releaseReservations(tx: Tx, input: { sellerOrderId: string; reason: string; now: Date }): Promise<number> {
  const rows = await lockReservations(tx, input.sellerOrderId);
  let released = 0;
  for (const r of rows.filter((x) => x.status === 'held')) {
    await tx.query(`SELECT 1 FROM stock_items WHERE id = $1 FOR UPDATE`, [r.stockItemId]);
    await tx.query(`UPDATE stock_items SET held = held - $2, updated_at = $3 WHERE id = $1`, [r.stockItemId, r.quantity, input.now]);
    await tx.query(`UPDATE reservations SET status = 'released', resolved_at = $2, release_reason = $3 WHERE id = $1`, [r.id, input.now, input.reason]);
    released += r.quantity;
  }
  return released;
}

/** Committed stock never returns to sale automatically (p.6). The maker chooses return or waste once. */
export async function recordDisposition(tx: Tx, input: { sellerOrderId: string; disposition: 'return_to_stock' | 'waste'; actorId: string; reason: string; now: Date }): Promise<number> {
  const rows = (await lockReservations(tx, input.sellerOrderId)).filter((r) => r.status === 'committed');
  let recorded = 0;
  for (const r of rows) {
    const ins = await tx.query(
      `INSERT INTO stock_movements (stock_item_id, kind, quantity, reason, seller_order_id, actor_id, at) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (seller_order_id, stock_item_id) WHERE kind IN ('return_to_stock', 'waste') DO NOTHING`,
      [r.stockItemId, input.disposition, r.quantity, input.reason, input.sellerOrderId, input.actorId, input.now],
    );
    if (!ins.rowCount) continue;
    if (input.disposition === 'return_to_stock') {
      await tx.query(`UPDATE stock_items SET on_hand = on_hand + $2, updated_at = $3 WHERE id = $1`, [r.stockItemId, r.quantity, input.now]);
    }
    recorded += 1;
  }
  return recorded;
}
```

- [ ] **Step 5: Implement discovery and routes**

`apps/api/src/modules/inventory/discovery.ts`:
```ts
import type { Queryable } from '../../db/pool';
import { err } from '../../platform/errors';
import { getMarket } from '../markets/markets';

export interface PublicListing {
  listingId: string; versionId: string; title: string; description: string; priceMinor: number; currency: string; portion: string;
  ingredients: string[]; allergensDeclared: string[]; crossContact: string[]; storage: string; methods: string[]; orderTypes: string[];
  available: number; maker: { id: string; publicName: string; locality: string };
}

// Public projection: an explicit allowlist. Never select from maker_private_details here (security S02/S09).
const PUBLIC_SELECT = `
  SELECT l.id AS "listingId", v.id AS "versionId", v.title, v.description, v.price_minor AS "priceMinor", v.currency, v.portion,
         v.ingredients, v.allergens_declared AS "allergensDeclared", v.cross_contact AS "crossContact", v.storage, v.methods,
         v.order_types AS "orderTypes", COALESCE(s.on_hand - s.held, 0)::int AS available,
         json_build_object('id', m.id, 'publicName', m.public_name, 'locality', m.locality) AS maker
  FROM listings l
  JOIN listing_versions v ON v.listing_id = l.id AND v.version = l.published_version
  JOIN makers m ON m.id = l.maker_id
  JOIN markets mk ON mk.id = l.market_id
  LEFT JOIN stock_items s ON s.listing_id = l.id
  WHERE l.status = 'active' AND m.status = 'active' AND mk.browsing_enabled AND mk.state IN ('active', 'paused')`;

export async function discover(db: Queryable, input: { marketId: string; q?: string }) {
  const market = await getMarket(db, input.marketId);
  const q = input.q?.trim() ? `%${input.q.trim()}%` : null;
  const r = await db.query<PublicListing>(
    `${PUBLIC_SELECT} AND l.market_id = $1 AND ($2::text IS NULL OR v.title ILIKE $2 OR v.description ILIKE $2)
     ORDER BY (COALESCE(s.on_hand - s.held, 0) > 0) DESC, v.title, l.id LIMIT 100`,
    [input.marketId, q],
  );
  return {
    market: { id: market.id, code: market.code, name: market.name, currency: market.currency, currencyExponent: market.currencyExponent, timezone: market.timezone, languages: market.languages, checkoutEnabled: market.state === 'active' && market.checkoutEnabled },
    listings: r.rows,
  };
}

export async function getPublicListing(db: Queryable, listingId: string): Promise<PublicListing> {
  const r = await db.query<PublicListing>(`${PUBLIC_SELECT} AND l.id = $1`, [listingId]);
  if (!r.rowCount) throw err.notFound('listing_not_found');
  return r.rows[0];
}
```

`apps/api/src/modules/inventory/routes.ts`:
```ts
import { z } from 'zod';
import { command, ok, publicQuery, query } from '../../http/command';
import { err } from '../../platform/errors';
import type { RouteModule } from '../../routes';
import { requireOwnMaker } from '../catalog/makers';
import { discover, getPublicListing } from './discovery';
import { addStock, getAvailability } from './stock';

export const inventoryRoutes: RouteModule = (app, deps) => {
  app.get('/v1/discovery', publicQuery(deps, async ({ tx }, { query: q }) => {
    const marketId = z.string().uuid().parse(q.marketId);
    return discover(tx, { marketId, q: q.q });
  }));

  app.get('/v1/listings/:listingId', publicQuery(deps, async ({ tx }, { params }) => getPublicListing(tx, params.listingId)));

  app.post('/v1/listings/:listingId/stock', command(deps, 'stock.add', z.object({ quantity: z.number().int().min(1).max(500), reason: z.string().min(1).max(200) }),
    async ({ tx, actor, now }, { params, body }) => ok(await addStock(tx, actor, { listingId: params.listingId, ...body, now }))));

  app.get('/v1/listings/:listingId/stock', query(deps, async ({ tx, actor }, { params }) => {
    const maker = await requireOwnMaker(tx, actor);
    const own = await tx.query(`SELECT 1 FROM listings WHERE id = $1 AND maker_id = $2`, [params.listingId, maker.id]);
    if (!own.rowCount) throw err.notFound('listing_not_found');
    const availability = await getAvailability(tx, params.listingId);
    const movements = await tx.query(`SELECT kind, quantity, reason, seller_order_id AS "sellerOrderId", at FROM stock_movements WHERE stock_item_id = $1 ORDER BY at, id`, [availability.stockItemId || null]);
    return { ...availability, movements: movements.rows };
  }));
};
```

Modify `apps/api/src/routes.ts`. Add `import { inventoryRoutes } from './modules/inventory/routes';` and append `inventoryRoutes,` after `catalogRoutes,`.

- [ ] **Step 6: Append the stock seed**

Append to `apps/api/src/sandbox/seed.ts`:
```ts
export const STOCK_IDS = {
  brownies: '00000000-0000-4000-8000-000000000801',
  maamoul: '00000000-0000-4000-8000-000000000802',
  ghorayeba: '00000000-0000-4000-8000-000000000803',
} as const;

/** One brownie tray (the "last tray" demo), five maamoul boxes, three ghorayeba boxes. */
export async function seedStock(db: Queryable): Promise<void> {
  const rows: [string, string, string, number][] = [
    [STOCK_IDS.brownies, CATALOG_IDS.listings.brownies, CATALOG_IDS.makers.a, 1],
    [STOCK_IDS.maamoul, CATALOG_IDS.listings.maamoul, CATALOG_IDS.makers.a, 5],
    [STOCK_IDS.ghorayeba, CATALOG_IDS.listings.ghorayeba, CATALOG_IDS.makers.b, 3],
  ];
  for (const [id, listingId, makerId, qty] of rows) {
    const ins = await db.query(`INSERT INTO stock_items (id, listing_id, maker_id, on_hand, held, updated_at) VALUES ($1, $2, $3, $4, 0, now()) ON CONFLICT (id) DO NOTHING`, [id, listingId, makerId, qty]);
    if (ins.rowCount) await db.query(`INSERT INTO stock_movements (stock_item_id, kind, quantity, reason, at) VALUES ($1, 'batch_add', $2, 'sandbox seed', now())`, [id, qty]);
  }
}

export async function seedWorld(db: Queryable): Promise<void> {
  await seedPeopleAndMarkets(db);
  await seedCatalog(db);
  await seedStock(db);
}
```

- [ ] **Step 7: Run tests to verify they pass**

Run: `npx vitest run test/inventory.test.ts test/discovery.test.ts`
Expected: PASS, 8 tests. Run the full suite: `npm test -w @sah/api` → all green.

- [ ] **Step 8: Commit**

```bash
git add -A
git commit -m "feat(inventory): atomic reservations, commit/release, dispositions and public discovery"
```

---

### Task 8: Checkout preview, durable buyer intents, five-minute buffer and free cancellation (T06; A01, A07, A09)

> **R2 revision (Codex engineering review, 26 November 2026).** Owners: Orders (server), with Mobile and Web for the matching Plan 02 contract. Changed here: one admission decision after every lock, in a fixed lock order, with the buffer starting at that maker's hold; a bounded POST that answers 202 with a lookup reference; a repeated offer ID refused with `duplicate_offer`; changes that carry their values (allergen added, old and new price, old and new pickup) through the preview, a mixed 201 and the all-rejected 409; an expiry that keeps its change reasons; `paymentMethodRef` in the view so a revised offer stays on the same card; and an indexed server lookup for the 30-minute duplicate warning. Acceptance tests: the 10 new tests marked R2 below. None has been run: there is no code yet.

> **R3 amendments to this ticket (Codex engineering review, 29 November 2026). Binding: where they differ from the code below, the amendment wins.** Orders, Mobile and Web agree these together before implementation starts; the matching client amendments are at the top of Plan 02 Task 1. Each is closed only by its tests on the integrated build.
>
> | ID | Owner / reviewer | Required change (server) | Acceptance tests (write first) |
> |---|---|---|---|
> | R3-A1 | Orders / Web, Mobile | **Equivalent previews versus material changes.** `checkout_sessions` stores the sorted list of accepted offer digests (`terms_digests text[]`) and the card. A second body under a known intent is compared on material terms, not offer IDs: same cart digest, same card and the same set of offer digests is an equivalent preview and replays the original result (200, `equivalent: true`). A different card, different contents or different terms returns 409 `intent_body_changed` with `differs: ('payment_method' \| 'contents' \| 'terms')[]` and the original `clientIntentId`. Offer digests are already stable across quotes (listing-ID line IDs), so equivalent previews compare equal | "replays the original result when a second tab submits an equivalent preview of the same cart"; "refuses the same purchase with another card, and says the card differs"; "refuses the same purchase with changed contents, and says the contents differ" |
> | R3-A3 | Orders / Mobile, Web | **Revisions are linked.** `SubmitBody` gains optional `revises: { clientIntentId, makerId, offerDigest }`; the server checks that the parent belongs to this buyer, that the maker was rejected there, and stores the link. The view shows `revises` and, on the parent, `revisedBy[]`. A rejected revision is an ordinary view with its own `rejected` entry, `changes` and fresh `offer` | "links a revision to its parent and maker, and refuses a revision of a maker that was not rejected"; "returns a rejected revision with its own changes and a fresh offer when the maker changed the price again" |
> | R3-A4 | Orders, API / Platform, OPS | **A processing receipt that needs no further connection, bounded admission, and a durable end state.** (1) The registration transaction builds and stores a *processing receipt* (the view with every maker pending and `lookup`), returned as its command result. (2) The 2 s target runs from the durable registration commit to the response. If admission has not finished by then, the route sends the stored receipt without acquiring another connection. The full view is read only when admission finished in time, through `pool.connect()` with the remaining budget; if no connection is free in time, the receipt is sent. (3) Admission runs under a process-wide semaphore, `ORDER_POLICY.admissionConcurrency = 4`, always below the pool size, so admissions can never take every connection. (4) `checkout.admit` retries with backoff (30 s, doubling, at most 5 min) until `ORDER_POLICY.admitGiveUpMs = 30 min`. Then each pending child becomes `needs_attention`, the view's `status` is `needs_attention`, nothing is held or charged, the buyer sees "We couldn't finish placing this request. Nothing was charged; our team is checking.", and the payment-review inbox shows it to OPS (owner) with "Admit now" and "Reject with reason". Either action admits or rejects each maker once (DL-40) | "answers 202 with the receipt within 2.5 s while every admission connection is busy"; "never lets admissions use more than four connections at once"; "moves a checkout whose admission keeps timing out to needs_attention, visible to the buyer and in the OPS inbox"; "admits each maker exactly once after Admit now, even when the backstop job also runs" |
> | R3-A5 | Orders / shared client | **A fixed-length basket digest.** `basketDigest(sellers)` in `@sah/domain` replaces `basketFingerprint` for lookup: canonical lines (sorted by maker, listing version; quantities of one version summed), canonical JSON, SHA-256, 64 hex characters. Client and server call the same function (it uses `@noble/hashes`, which runs on both). Column `basket_digest char(64)`; index `(customer_id, basket_digest, created_at DESC)`; the endpoint takes `digest` and requires exactly 64 hex characters. The digest only finds similar baskets; it is never a purchase identity | "finds a 200-line basket by its 64-character digest"; "gives reordered equivalent lines the same digest"; "returns both of two intentional identical purchases as matches, with different purchase IDs" |
> | R4-A6 | Orders / Mobile, Web, QA | **One purchase across a phone and a browser: a server-side claim.** Tabs of one browser share one purchase ID through IndexedDB (R3-A1, approved). A phone and a browser cannot: each makes its own ID, and both duplicate lookups can come back empty before either submission commits. So the server claims the purchase itself. New table `purchase_claims (customer_id, market_id, basket_digest char(64), generation int, session_id, created_at)` with `UNIQUE (customer_id, market_id, basket_digest, generation)`, and a head row per `(customer_id, market_id, basket_digest)` locked `FOR UPDATE` inside `registerCheckout`, so two devices serialize. A claim is **active** while any of its makers is pending, or for 30 minutes after creation (DL-31). (1) No active claim: a new claim at the next generation; the intent is registered as usual. (2) An active claim exists and the new body has the same card and the same offer terms digests (lines in any order): no new intent; the reply is the claimed purchase's view with `claimedBy: <clientIntentId>` (201/202/409 as for a replay). (3) An active claim exists but the card, an allergen, the pickup or a price differs: 409 `purchase_in_progress` with `differs` and the claimed purchase's view; nothing is created (fresh consent is needed). (4) A deliberate repeat sends `repeatOf: <clientIntentId>` ("Send a new request"): a new claim at the next generation, even inside the window. Revisions: `UNIQUE (revises_session_id, revises_maker_id)`, so two devices accepting the same revised offer create one successor; the second gets that successor's view under rule (2) or (3). The basket digest stays the similarity key for the recent lookup | QA, from independent stores (a phone build and a browser, or two clients without shared storage): "two devices submit the same basket at the same moment: one order per maker, and one eventual charge per accepted order"; "the second device is shown the first device's purchase (claimedBy)"; "Send a new request then makes a second purchase"; "reordered lines are the same purchase"; "a different card, a new allergen or a moved pickup on the second device needs fresh consent (409 purchase_in_progress) and creates nothing"; "two devices accepting the same revised offer create one successor for that rejected maker" |
> | R4-A7 | Orders / OPS, Mobile, Web, QA | **Recovery tells the buyer exactly which maker needs help.** `needs_attention` (R3-A4) is per maker, not per checkout: the view lists each portion with its own status and amount. A maker already admitted keeps its order, which may already be accepted and charged; an unadmitted maker's portion has no hold and no charge. Each order portion in the view carries `chargedMinor` from its payment attempts. OPS "Admit now" runs the normal admission (stock, expiry, consent): if the 15-minute offer expired or the terms changed, that maker is rejected with a fresh offer for the buyer to accept, never admitted on old terms. The processing receipt (R3-A4) includes every rejection already known at registration (unknown offer, digest mismatch, duplicate maker); only genuinely pending makers are shown as pending. The 2 s target starts at the durable registration commit | "an OPS Admit now racing the worker gives one outcome for the stuck maker, and the other maker's accepted, charged order stays intact"; "Admit now after the offer expired rejects with a fresh offer instead of admitting"; "the receipt shows a rejection known at registration as rejected, not pending"; "the buyer sees each maker's outcome and charge after closing and reopening the app" |
> | R3-T | Orders / QA | **Lock tests observe the real blocker.** `untilBlockedBy(holder)` waits for an admission blocked by that holder's backend (`pg_blocking_pids`), and the buffer test waits for maker A's committed order before advancing the clock. Already applied in the tests below | The four lock tests below |

**Files:**
- Create: `apps/api/src/db/migrations/006_orders.sql`
- Create: `apps/api/src/policy.ts`
- Create: `apps/api/src/modules/orders/repo.ts`, `view.ts`, `checkout.ts`, `lifecycle.ts`, `routes.ts`
- Create: `apps/api/src/modules/payments/routes.ts`
- Modify: `apps/api/src/routes.ts` (append `paymentRoutes`, `orderRoutes`)
- Modify: `apps/api/src/jobs/registry.ts` (add `order.release_buffer`, `checkout.admit`)
- Modify: `apps/api/src/sandbox/driver.ts` (append flow helpers)
- Test: `apps/api/test/checkout.test.ts`

**Interfaces:**
- Consumes: `reserveStock`, `releaseReservations` (Task 7), `priceSellerOrder`, `isOpen`, `addMs` (Task 2), `getMarket`, `assertCheckoutOpen` (Task 5), `enqueueJob`, `notify`, `appendOutbox`, `recordAudit`, `RetryLater` (Task 4).
- Produces:
  - `ORDER_POLICY`, `PAYMENT_POLICY`, `HANDOFF_POLICY`, `PAYABLE_POLICY` (policy.ts)
  - `type OrderStatus = 'held'|'maker_pending'|'accepted'|'confirmed'|'completed'|'canceled'|'declined'|'expired'`, `type PaymentStatus = 'none'|'processing'|'succeeded'|'definite_failure'|'unknown'|'action_required'`
  - Customer next actions: `cancel`, `retry_payment`, `complete_payment_action`, `show_handoff_code`, `confirm_handoff`. Maker: `accept`, `decline`, `enter_handoff_code`, `confirm_handoff`, `maker_cancel`.
  - `OrderRow` (camelCase fields listed in repo.ts), `getOrder(db, id)`, `lockOrder(tx, id)`, `updateOrder(tx, id, fields)`, `getOrderItems(db, id)`, `makerPersonId(db, makerId)`, `resolveViewer(db, order, actor) → 'customer' | 'maker'` (404 otherwise; the maker gets 404 while `held`)
  - `orderView(db, order, viewer, now)`, `nextActions(order, viewer, now)`
  - `previewCheckout(ctx, {marketId, sellers})` → `{ offers: Offer[]; unavailable: {makerId; code; ...}[]; totals: {currency; totalMinor}[] }` via `POST /v1/checkout/preview`. An `Offer` is `{ offerId, digest, expiresAt, changes: TermChange[], makerId, currency, pickup, lines[{listingId, listingVersionId, title, quantity, unitPriceMinor, netMinor, serviceFeeMinor, allergensDeclared, crossContact, available}], netProductMinor, serviceFeeMinor, deliveryMinor, taxMinor, totalMinor }`. No stock is held and no timer starts. A listing asked for at an older version is priced at its current version, and `changes` says what actually differs. Pricing uses the listing ID as the line ID, so repeated quotes give the same digest.
  - `TermChange` (R2) carries values, never just a category: `{kind:'price', listingId, title, beforeMinor, afterMinor}`, `{kind:'allergens', listingId, title, added, removed, crossContactAdded, crossContactRemoved}`, `{kind:'pickup', before, after}`, `{kind:'item_details', listingId, title, beforeTitle, beforeVersionId, afterVersionId}` (only when nothing material changed). The same shape appears in the preview, in a mixed 201, and in the all-rejected 409.
  - `POST /v1/checkouts {marketId, clientIntentId, paymentMethodRef?, offers[{offerId, digest}]}` in two steps (A01, DL-34). A repeated `offerId` is refused with 422 `duplicate_offer` before anything is stored (R2). `registerCheckout(ctx, body)` stores the intent as `processing` with one child per maker (stable key `{clientIntentId}:{offerId}`) in one short transaction, so the checkout is findable from any device from then on. `admitCheckout(deps, sessionId)` then admits every maker at the same time, each in its own transaction (`admitChild`), retrying a transient conflict up to 3 times, and marks the intent `complete`. R2 admission boundary: `admitChild` takes its locks in one fixed order (child, offer, stock rows, listings, maker, market), then reads the clock **once**, and only then checks eligibility, the current version, the digest and the expiry and reserves stock. That instant also starts this maker's five-minute buffer. R2 bounded reply: the POST waits at most `ORDER_POLICY.inlineAdmissionMs` (2 s) via `admitWithin`; anything slower finishes in the background and the buyer gets 202 with `lookup` and a `Location` header. The job `checkout.admit` (due 30 s later, retried every 30 s while a maker is pending) finishes any maker left pending by a crash or a lock timeout. The response is the `IntentView`: 201 when at least one maker is admitted and none is pending, 202 while makers are pending, 409 `checkout_rejected` (with the whole view) when every maker was rejected. `IntentView = { clientIntentId, sessionId, marketId, createdAt, basketFingerprint, paymentMethodRef, status: 'processing' | 'complete', orders: {sellerOrderId; makerId; status: 'held'; currentStatus; totalMinor; bufferEndsAt}[], rejected: {makerId; code; previousTotalMinor?; changes?: TermChange[]; offer?; ...}[], pendingMakers }`. Each maker's admission outcome is immutable; `currentStatus` shows the order now; `status` is derived from the children. A changed or expired offer is rejected with a fresh `offer` and its `changes`, even when the total is the same, and an expiry keeps the change reasons (A07). `paymentMethodRef` lets the client accept a revised offer on the same card (R2). `settleAdmissions()` awaits background admissions (shutdown, tests).
  - `listIntents(db, customerId, {cursor?, limit?})` via `GET /v1/checkout-intents` → `{ intents: IntentView[]; nextCursor; serverNow }`, and `getIntent` via `GET /v1/checkout-intents/:clientIntentId` (404 for anyone else, and for an intent that never committed).
  - `recentIntents(db, customerId, fingerprint, now)` via `GET /v1/checkout-intents/recent?fingerprint=` → `{ matches: IntentView[]; since; serverNow }` (R2, DL-31): one indexed lookup over the whole 30-minute window by server time, no page limit, and only checkouts that placed or may still place an order.
  - `orderView` includes `serverNow` (R2: the server clock is owned here, not added by the client plan).
  - `cancelByCustomer(ctx, {orderId, expectedVersion}) → OrderRow`
  - Job `order.release_buffer` (`handleReleaseBuffer`)
  - Driver: `setupPayment(sb, personId)`, `preview(sb, personId, {sellers})`, `checkout(sb, personId, body)` (preview, check `expectedTotalMinor`, accept every offer, submit as one intent), `checkoutOne(sb, personId, {...})`, `getOrderAs(sb, personId, orderId)`

- [ ] **Step 1: Write the migration and policy**

`apps/api/src/db/migrations/006_orders.sql`:
```sql
CREATE TABLE payment_customers (
  person_id uuid PRIMARY KEY REFERENCES persons(id),
  provider text NOT NULL,
  customer_ref text NOT NULL,
  default_payment_method_ref text,
  created_at timestamptz NOT NULL
);

-- A01: one row per buyer intent. The client saves client_intent_id with its request before sending it.
CREATE TABLE checkout_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES persons(id),
  market_id uuid NOT NULL REFERENCES markets(id),
  client_intent_id uuid NOT NULL,
  body_digest text NOT NULL,
  payment_method_ref text NOT NULL,
  basket_fingerprint text NOT NULL,
  status text NOT NULL CHECK (status IN ('processing', 'complete')),
  created_at timestamptz NOT NULL,
  UNIQUE (customer_id, client_intent_id)
);
CREATE INDEX checkout_sessions_by_customer ON checkout_sessions (customer_id, created_at DESC, id DESC);
-- R2, DL-31: the duplicate warning is one indexed lookup over the whole window, never a client-side page scan.
CREATE INDEX checkout_sessions_recent_basket ON checkout_sessions (customer_id, basket_fingerprint, created_at DESC);

-- A07: the exact server-priced terms shown to the buyer for one maker. Admission binds the digest; an offer is used once.
CREATE TABLE checkout_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES persons(id),
  market_id uuid NOT NULL REFERENCES markets(id),
  maker_id uuid NOT NULL REFERENCES makers(id),
  terms jsonb NOT NULL,
  digest text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_session_id uuid REFERENCES checkout_sessions(id),
  created_at timestamptz NOT NULL
);

CREATE TABLE seller_orders (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES checkout_sessions(id),
  market_id uuid NOT NULL REFERENCES markets(id),
  maker_id uuid NOT NULL REFERENCES makers(id),
  customer_id uuid NOT NULL REFERENCES persons(id),
  order_type text NOT NULL DEFAULT 'ready' CHECK (order_type IN ('ready')),
  method text NOT NULL DEFAULT 'pickup' CHECK (method IN ('pickup')),
  status text NOT NULL CHECK (status IN ('held', 'maker_pending', 'accepted', 'confirmed', 'completed', 'canceled', 'declined', 'expired')),
  payment_status text NOT NULL DEFAULT 'none' CHECK (payment_status IN ('none', 'processing', 'succeeded', 'definite_failure', 'unknown', 'action_required')),
  cancel_requested_at timestamptz,
  cancel_reason text,
  currency char(3) NOT NULL,
  net_product_minor int NOT NULL,
  service_fee_minor int NOT NULL,
  delivery_minor int NOT NULL DEFAULT 0,
  tax_minor int NOT NULL DEFAULT 0,
  total_minor int NOT NULL,
  service_fee_bps int NOT NULL,
  commission_bps int NOT NULL,
  commission_minor int NOT NULL,
  maker_payable_minor int NOT NULL,
  pricing_policy_version text NOT NULL,
  terms jsonb NOT NULL,
  buffer_ends_at timestamptz NOT NULL,
  response_deadline_at timestamptz,
  retry_deadline_at timestamptz,
  payment_operation_id uuid REFERENCES operations(id),
  accepted_at timestamptz,
  confirmed_at timestamptz,
  completed_at timestamptz,
  terminal_at timestamptz,
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL,
  CHECK (total_minor = net_product_minor + service_fee_minor + delivery_minor + tax_minor),
  CHECK (maker_payable_minor = net_product_minor - commission_minor + delivery_minor)
);
CREATE INDEX seller_orders_customer ON seller_orders (customer_id, created_at DESC);
CREATE INDEX seller_orders_maker_queue ON seller_orders (maker_id, status, response_deadline_at);

CREATE TABLE item_snapshots (
  id uuid PRIMARY KEY,
  seller_order_id uuid NOT NULL REFERENCES seller_orders(id),
  listing_id uuid NOT NULL REFERENCES listings(id),
  listing_version_id uuid NOT NULL REFERENCES listing_versions(id),
  stock_item_id uuid NOT NULL REFERENCES stock_items(id),
  title text NOT NULL,
  quantity int NOT NULL CHECK (quantity > 0),
  unit_price_minor int NOT NULL,
  gross_minor int NOT NULL,
  discount_minor int NOT NULL,
  net_minor int NOT NULL,
  service_fee_minor int NOT NULL,
  commission_minor int NOT NULL,
  ingredients text[] NOT NULL,
  allergens_declared text[] NOT NULL,
  cross_contact text[] NOT NULL
);
CREATE TRIGGER item_snapshots_append_only BEFORE UPDATE OR DELETE ON item_snapshots FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- A01, DL-34: one row per maker of an intent. Admitted or rejected once; the outcome never changes afterwards.
CREATE TABLE checkout_children (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES checkout_sessions(id),
  child_key text NOT NULL UNIQUE,
  maker_id uuid REFERENCES makers(id),
  offer_id uuid REFERENCES checkout_offers(id),
  status text NOT NULL CHECK (status IN ('pending', 'admitted', 'rejected')),
  outcome jsonb,
  seller_order_id uuid UNIQUE REFERENCES seller_orders(id),
  created_at timestamptz NOT NULL,
  decided_at timestamptz
);
CREATE INDEX checkout_children_pending ON checkout_children (session_id) WHERE status = 'pending';
```

`apps/api/src/policy.ts`:
```ts
// Values cite docs/decision-log.md. Change a value only together with its decision-log row.
export const ORDER_POLICY = {
  bufferMs: 5 * 60_000, // DL-01
  readyManualResponseMs: 30 * 60_000, // DL-02
  serviceFeeBps: 600, // DL-08
  marketplaceCommissionBps: 1600, // DL-08
  pricingPolicyVersion: 'sandbox-2026-11-pricing-v1',
  maxQuantityPerLine: 20,
  offerValidityMs: 15 * 60_000, // DL-33: a previewed offer can be accepted for 15 minutes
  inlineAdmissionMs: 2_000, // DL-40: the checkout POST waits at most this long, then answers 202 and finishes in the background
  admitBackstopMs: 30_000, // DL-40: the checkout.admit job runs this long after registration, and again while a maker is pending
  admitLockTimeoutMs: 10_000, // DL-40: an admission that waits longer for a lock is left pending for the backstop
  duplicateWindowMs: 30 * 60_000, // DL-31: an identical basket within this window triggers the warning
} as const;

export const PAYMENT_POLICY = {
  retryWindowMs: 5 * 60_000, // DL-03
  maxRetries: 1, // DL-04
  reconcileMaxAttempts: 20, // DL-05
  reconcileFirstDelayMs: 30_000,
} as const;

export const HANDOFF_POLICY = { codeMaxFailures: 5, codeLockMs: 15 * 60_000 } as const; // DL-11
export const PAYABLE_POLICY = { eligibilityMs: 48 * 3600_000 } as const; // DL-10
```

- [ ] **Step 2: Write the failing test**

Append to `apps/api/src/sandbox/driver.ts`:
```ts
import { SANDBOX_IDS } from './seed';

export async function setupPayment(sb: Sandbox, personId: string): Promise<string> {
  const setup = await api(sb, personId, 'POST', '/v1/payment-methods/setup');
  const done = await api(sb, personId, 'POST', '/v1/payment-methods/complete', { setupId: setup.body.setupId });
  return done.body.paymentMethodRef;
}

export interface SellerInput { makerId: string; expectedTotalMinor: number; lines: { listingVersionId: string; quantity: number }[] }

/** Side-effect-free quote: one offer per maker (A07). */
export function preview(sb: Sandbox, personId: string, body: { marketId?: string; sellers: { makerId: string; lines: { listingVersionId: string; quantity: number }[] }[] }) {
  return api(sb, personId, 'POST', '/v1/checkout/preview', { marketId: body.marketId ?? SANDBOX_IDS.markets.pilot, sellers: body.sellers });
}

/**
 * Test shortcut for the client flow: preview, check each maker's total against what the test expects, accept every offer
 * and submit them as one intent. Returns the preview's response when the preview itself fails (for example a paused market).
 */
export async function checkout(sb: Sandbox, personId: string, body: { marketId?: string; paymentMethodRef?: string; clientIntentId?: string; sellers: SellerInput[] }, opts: { idempotencyKey?: string } = {}) {
  const marketId = body.marketId ?? SANDBOX_IDS.markets.pilot;
  const quote = await preview(sb, personId, { marketId, sellers: body.sellers.map(({ makerId, lines }) => ({ makerId, lines })) });
  if (quote.status !== 200) return quote;
  if (quote.body.unavailable.length) throw new Error(`preview refused a maker: ${JSON.stringify(quote.body.unavailable)}`);
  for (const s of body.sellers) {
    const offer = quote.body.offers.find((o: { makerId: string }) => o.makerId === s.makerId);
    if (offer.totalMinor !== s.expectedTotalMinor) throw new Error(`preview priced maker ${s.makerId} at ${offer.totalMinor}, the test expected ${s.expectedTotalMinor}`);
  }
  return api(sb, personId, 'POST', '/v1/checkouts', {
    marketId, clientIntentId: body.clientIntentId ?? randomUUID(), paymentMethodRef: body.paymentMethodRef,
    offers: quote.body.offers.map((o: { offerId: string; digest: string }) => ({ offerId: o.offerId, digest: o.digest })),
  }, opts);
}

export function checkoutOne(sb: Sandbox, personId: string, o: { makerId: string; listingVersionId: string; expectedTotalMinor: number; quantity?: number; paymentMethodRef?: string }) {
  return checkout(sb, personId, {
    paymentMethodRef: o.paymentMethodRef,
    sellers: [{ makerId: o.makerId, expectedTotalMinor: o.expectedTotalMinor, lines: [{ listingVersionId: o.listingVersionId, quantity: o.quantity ?? 1 }] }],
  });
}

export function getOrderAs(sb: Sandbox, personId: string, orderId: string) {
  return api(sb, personId, 'GET', `/v1/orders/${orderId}`);
}
```

`apps/api/test/checkout.test.ts`:
```ts
import { basketFingerprint } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getAvailability } from '../src/modules/inventory/stock';
import { jobHandlers } from '../src/jobs/registry';
import { withTx } from '../src/db/pool';
import { loadActor } from '../src/modules/identity/actor';
import { admitChild, registerCheckout, settleAdmissions } from '../src/modules/orders/checkout';
import { api, checkout, checkoutOne, drain, getOrderAs, preview, setupPayment, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../src/sandbox/seed';
import { freshWorld } from './helpers/sandbox';

let sb: Sandbox;
const P = SANDBOX_IDS.people;
const C = CATALOG_IDS;
const START = '2026-12-07T15:00:00.000Z';
const brownies = { makerId: C.makers.a, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };
const trayA = { makerId: C.makers.a, lines: [{ listingVersionId: C.versions.brownies, quantity: 1 }] };
const boxB = (quantity = 1) => ({ makerId: C.makers.b, lines: [{ listingVersionId: C.versions.ghorayeba, quantity }] });

beforeEach(async () => {
  ({ sb } = await freshWorld({ clockIso: START }));
  await setupPayment(sb, P.buyer1);
  await setupPayment(sb, P.buyer2);
});
afterEach(async () => { await settleAdmissions(); }); // nothing from one test keeps running into the next

const makerNotifications = async () => (await sb.deps.pool.query(`SELECT kind FROM notifications WHERE recipient_id = $1 ORDER BY created_at`, [P.makerA])).rows.map((r) => r.kind);
const count = async (sql: string) => (await sb.deps.pool.query(sql)).rows[0].n as number;
const addTray = () => api(sb, P.makerA, 'POST', `/v1/listings/${C.listings.brownies}/stock`, { quantity: 1, reason: 'second tray' });
/** Submits accepted offers as one buyer intent. The key is the transport key; the intent is the purchase. */
const submit = (person: string, offers: { offerId: string; digest: string }[], clientIntentId: string = randomUUID(), idempotencyKey?: string, paymentMethodRef?: string) =>
  api(sb, person, 'POST', '/v1/checkouts', { marketId: SANDBOX_IDS.markets.pilot, clientIntentId, paymentMethodRef, offers: offers.map((o) => ({ offerId: o.offerId, digest: o.digest })) }, { idempotencyKey });
const publishAllergens = async (allergensDeclared: string[]) => {
  await api(sb, P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}`, { allergensDeclared });
  await api(sb, P.makerA, 'POST', `/v1/listings/${C.listings.brownies}/publish`);
};
const peanutAdded = { kind: 'allergens', listingId: C.listings.brownies, title: 'Brownie tray', added: ['peanut'], removed: [], crossContactAdded: [], crossContactRemoved: [] };

/** Another transaction holds a listing's stock row, as a concurrent last-unit admission would. Returns its backend PID. */
async function holdStock(listingId: string) {
  const blocker = await sb.deps.pool.connect();
  await blocker.query('BEGIN');
  await blocker.query(`SELECT id FROM stock_items WHERE listing_id = $1 FOR UPDATE`, [listingId]);
  const pid = (await blocker.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`)).rows[0].pid;
  return { pid, release: async () => { await blocker.query('ROLLBACK'); blocker.release(); } };
}
/**
 * R3: resolves once an admission statement is blocked by that specific holder (pg_blocking_pids), not just once any lock
 * wait exists anywhere in the database.
 */
async function untilBlockedBy(holder: { pid: number }) {
  for (let i = 0; i < 250; i += 1) {
    const { rows } = await sb.deps.pool.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND query ILIKE '%stock_items%'`, [holder.pid]);
    if (rows[0].n > 0) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`no admission became blocked by backend ${holder.pid}`);
}
/** R3: waits until a maker's order is committed and visible to another connection. */
async function untilOrderCommitted(makerId: string) {
  for (let i = 0; i < 250; i += 1) {
    if ((await sb.deps.pool.query(`SELECT count(*)::int AS n FROM seller_orders WHERE maker_id = $1`, [makerId])).rows[0].n > 0) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`maker ${makerId} has no committed order`);
}

describe('checkout preview and submission', () => {
  it('prices each maker on the server without holding stock or starting the five-minute clock (A07)', async () => {
    const quote = await preview(sb, P.buyer1, { sellers: [trayA, boxB()] });
    expect(quote.status).toBe(200);
    expect(quote.body.offers.map((o: { makerId: string; netProductMinor: number; serviceFeeMinor: number; totalMinor: number }) => [o.makerId, o.netProductMinor, o.serviceFeeMinor, o.totalMinor]))
      .toEqual([[C.makers.a, 2000, 120, 2120], [C.makers.b, 1500, 90, 1590]]);
    expect(quote.body.totals).toEqual([{ currency: 'USD', totalMinor: 3710 }]);
    expect(quote.body.offers[0].lines[0]).toMatchObject({ title: 'Brownie tray', quantity: 1, available: 1 });
    const again = await preview(sb, P.buyer1, { sellers: [trayA, boxB()] });
    expect(again.body.offers.map((o: { digest: string }) => o.digest)).toEqual(quote.body.offers.map((o: { digest: string }) => o.digest)); // stable terms, stable digest
    const twoBoxes = await preview(sb, P.buyer1, { sellers: [trayA, boxB(2)] });
    expect(twoBoxes.body.offers[1].totalMinor).toBe(3180);
    expect(twoBoxes.body.totals).toEqual([{ currency: 'USD', totalMinor: 5300 }]);
    expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ held: 0, available: 1 });
    expect(await count(`SELECT count(*)::int AS n FROM jobs WHERE kind = 'order.release_buffer'`)).toBe(0);
  });

  it('admits an accepted offer: server-priced snapshot, one hold, buffer deadline', async () => {
    const res = await checkoutOne(sb, P.buyer1, brownies);
    expect(res.status).toBe(201);
    expect(res.body.rejected).toEqual([]);
    const [o] = res.body.orders;
    expect(o).toMatchObject({ makerId: C.makers.a, status: 'held', currentStatus: 'held', totalMinor: 2120, bufferEndsAt: '2026-12-07T15:05:00.000Z' });
    const row = (await sb.deps.pool.query(`SELECT net_product_minor, service_fee_minor, commission_minor, maker_payable_minor, total_minor FROM seller_orders WHERE id = $1`, [o.sellerOrderId])).rows[0];
    expect(row).toEqual({ net_product_minor: 2000, service_fee_minor: 120, commission_minor: 320, maker_payable_minor: 1680, total_minor: 2120 });
    const view = await getOrderAs(sb, P.buyer1, o.sellerOrderId);
    expect(view.body.items[0]).toMatchObject({ title: 'Brownie tray', quantity: 1, allergensDeclared: ['wheat', 'milk', 'egg'], crossContact: ['sesame'] });
    expect(view.body.nextActions).toEqual(['cancel']);
    expect(view.body.serverNow).toBe(START); // the server clock travels with every order view (single owner: this plan)
    expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ onHand: 1, held: 1, available: 0 });
  });

  it('asks again when a maker changes the price after the preview, says by how much, and keeps the other maker (A07)', async () => {
    const quote = await preview(sb, P.buyer1, { sellers: [trayA, boxB()] });
    await api(sb, P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}`, { priceMinor: 2200 });
    await api(sb, P.makerA, 'POST', `/v1/listings/${C.listings.brownies}/publish`);
    const res = await submit(P.buyer1, quote.body.offers);
    expect(res.status).toBe(201);
    expect(res.body.orders.map((o: { makerId: string }) => o.makerId)).toEqual([C.makers.b]);
    expect(res.body.rejected).toEqual([expect.objectContaining({
      makerId: C.makers.a, code: 'offer_changed', previousTotalMinor: 2120, offer: expect.objectContaining({ totalMinor: 2332 }),
      changes: [{ kind: 'price', listingId: C.listings.brownies, title: 'Brownie tray', beforeMinor: 2000, afterMinor: 2200 }],
    })]);
    expect((await getAvailability(sb.deps.pool, C.listings.brownies)).available).toBe(1);
    // The buyer accepts the new price explicitly, as a new request. Maker B's order is untouched.
    const again = await submit(P.buyer1, [res.body.rejected[0].offer]);
    expect(again.body.orders).toEqual([expect.objectContaining({ makerId: C.makers.a, totalMinor: 2332 })]);
    expect(await count(`SELECT count(*)::int AS n FROM seller_orders WHERE maker_id = '${C.makers.b}'`)).toBe(1);
  });

  it('prices a basket line saved at an older version at the current one and reports the actual change (A07, R2)', async () => {
    await api(sb, P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}`, { description: 'Now with walnuts', allergensDeclared: ['wheat', 'milk', 'egg', 'peanut'] });
    const published = await api(sb, P.makerA, 'POST', `/v1/listings/${C.listings.brownies}/publish`);
    const quote = await preview(sb, P.buyer1, { sellers: [trayA, boxB()] });
    expect(quote.body.unavailable).toEqual([]);
    // Not just "item_details": the buyer is told which allergen was added before accepting.
    expect(quote.body.offers[0]).toMatchObject({ makerId: C.makers.a, changes: [peanutAdded], lines: [expect.objectContaining({ listingVersionId: published.body.versionId })] });
    expect(quote.body.offers[1].changes).toEqual([]);
    await api(sb, P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}`, { description: 'Walnuts, toasted' }); // no material change
    const v3 = await api(sb, P.makerA, 'POST', `/v1/listings/${C.listings.brownies}/publish`);
    const stale = await preview(sb, P.buyer1, { sellers: [{ makerId: C.makers.a, lines: [{ listingVersionId: published.body.versionId, quantity: 1 }] }] });
    expect(stale.body.offers[0].changes).toEqual([{ kind: 'item_details', listingId: C.listings.brownies, title: 'Brownie tray', beforeTitle: 'Brownie tray', beforeVersionId: published.body.versionId, afterVersionId: v3.body.versionId }]);
  });

  it('asks again when only an allergen changes after the preview, though the total is the same (A07)', async () => {
    const quote = await preview(sb, P.buyer1, { sellers: [trayA, boxB()] });
    await publishAllergens(['wheat', 'milk', 'egg', 'peanut']);
    const res = await submit(P.buyer1, quote.body.offers);
    expect(res.status).toBe(201);
    expect(res.body.orders.map((o: { makerId: string }) => o.makerId)).toEqual([C.makers.b]); // the unaffected maker keeps its order
    expect(res.body.rejected).toEqual([expect.objectContaining({ makerId: C.makers.a, code: 'offer_changed', previousTotalMinor: 2120, changes: [peanutAdded],
      offer: expect.objectContaining({ totalMinor: 2120, changes: [peanutAdded] }) })]);
  });

  it('asks again when the pickup locality changes, with the old and new place (A07, R2)', async () => {
    const quote = await preview(sb, P.buyer1, { sellers: [trayA] });
    await api(sb, P.makerA, 'PUT', '/v1/makers/me', { locality: 'Nottingham, MD' });
    const res = await submit(P.buyer1, quote.body.offers);
    expect(res.status).toBe(409);
    expect(res.body.error.rejected[0].changes).toEqual([{ kind: 'pickup', before: { method: 'pickup', locality: 'Perry Hall, MD' }, after: { method: 'pickup', locality: 'Nottingham, MD' } }]);
  });

  it('keeps a half-admitted checkout visible as processing on another device and finishes it once (A01, DL-34)', async () => {
    const quote = await preview(sb, P.buyer1, { sellers: [trayA, boxB()] });
    const intent = randomUUID();
    const body = { marketId: SANDBOX_IDS.markets.pilot, clientIntentId: intent, offers: quote.body.offers.map((o: { offerId: string; digest: string }) => ({ offerId: o.offerId, digest: o.digest })) };
    // The process stops after registering the intent and admitting only the first maker.
    await withTx(sb.deps.pool, async (tx) => registerCheckout({ tx, actor: await loadActor(tx, P.buyer1, sb.clock.now()), deps: sb.deps, now: sb.clock.now() }, body));
    const first = (await sb.deps.pool.query(`SELECT id FROM checkout_children ORDER BY maker_id LIMIT 1`)).rows[0];
    await withTx(sb.deps.pool, (tx) => admitChild(tx, sb.deps, first.id));
    // A second device, with nothing saved locally, finds the purchase in progress.
    const seen = (await api(sb, P.buyer1, 'GET', '/v1/checkout-intents')).body.intents[0];
    expect(seen).toMatchObject({ clientIntentId: intent, status: 'processing', orders: [expect.objectContaining({ makerId: C.makers.a })], pendingMakers: [C.makers.b] });
    sb.clock.advance(30_000);
    await drain(sb); // the checkout.admit backstop finishes maker B
    const done = (await api(sb, P.buyer1, 'GET', `/v1/checkout-intents/${intent}`)).body;
    expect(done).toMatchObject({ status: 'complete', pendingMakers: [] });
    expect(done.orders.map((o: { makerId: string }) => o.makerId)).toEqual([C.makers.a, C.makers.b]);
    const resent = await submit(P.buyer1, quote.body.offers, intent);
    expect(resent.body.orders).toEqual(done.orders); // the original admissions, not new ones
    expect(await count(`SELECT count(*)::int AS n FROM seller_orders`)).toBe(2);
  });

  it('answers a busy maker with a bounded 202 and a lookup, then finishes each maker once (A01, R2)', async () => {
    const quote = await preview(sb, P.buyer1, { sellers: [trayA, boxB()] });
    const intent = randomUUID();
    const busy = await holdStock(C.listings.ghorayeba); // maker B's last-unit row is held by another admission
    const started = Date.now();
    const res = await submit(P.buyer1, quote.body.offers, intent, 'key-busy-0001');
    expect(Date.now() - started).toBeLessThan(5_000); // bounded: the buyer is not left on a spinner
    expect(res.status).toBe(202);
    expect(res.headers.location).toBe(`/v1/checkout-intents/${intent}`);
    expect(res.body).toMatchObject({ status: 'processing', lookup: `/v1/checkout-intents/${intent}`, orders: [expect.objectContaining({ makerId: C.makers.a })], pendingMakers: [C.makers.b] });
    // A second device sees the same parent while maker B is still waiting.
    expect((await api(sb, P.buyer1, 'GET', '/v1/checkout-intents')).body.intents).toEqual([expect.objectContaining({ clientIntentId: intent, status: 'processing' })]);
    await busy.release();
    await settleAdmissions(); // the background admission finishes maker B
    sb.clock.advance(30_000);
    await drain(sb); // the backstop finds nothing left to do
    const done = (await api(sb, P.buyer1, 'GET', `/v1/checkout-intents/${intent}`)).body;
    expect(done).toMatchObject({ status: 'complete', pendingMakers: [] });
    expect(await count(`SELECT count(*)::int AS n FROM seller_orders`)).toBe(2); // each maker exactly once
    // Replay: the original admission next to the order's status now.
    const a = done.orders.find((o: { makerId: string }) => o.makerId === C.makers.a);
    await api(sb, P.buyer1, 'POST', `/v1/orders/${a.sellerOrderId}/cancel`, { expectedVersion: 1 });
    const replay = await submit(P.buyer1, quote.body.offers, intent, 'key-busy-0001');
    expect(replay.body.orders.find((o: { makerId: string }) => o.makerId === C.makers.a)).toMatchObject({ status: 'held', currentStatus: 'canceled' });
  });

  it('decides after the stock lock: an offer that expires while waiting creates nothing, and keeps its change reasons (A07, R2)', async () => {
    const quote = await preview(sb, P.buyer1, { sellers: [trayA] });
    sb.clock.advance(14 * 60_000); // one minute of the offer left
    const busy = await holdStock(C.listings.brownies);
    const sending = submit(P.buyer1, quote.body.offers);
    await untilBlockedBy(busy);
    sb.clock.advance(2 * 60_000); // the offer expires while the admission waits for the stock row
    await publishAllergens(['wheat', 'milk', 'egg', 'peanut']); // and a new allergen is published at the same time
    await busy.release();
    const res = await sending;
    expect(res.status).toBe(409);
    expect(res.body.error.rejected).toEqual([expect.objectContaining({ code: 'offer_expired', changes: [peanutAdded], offer: expect.objectContaining({ changes: [peanutAdded] }) })]);
    expect(await count(`SELECT count(*)::int AS n FROM seller_orders`)).toBe(0);
    expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ held: 0, available: 1 });
  });

  it('decides after the stock lock: an allergen published while waiting rejects only that maker (A07, R2)', async () => {
    const quote = await preview(sb, P.buyer1, { sellers: [trayA, boxB()] });
    const busy = await holdStock(C.listings.brownies);
    const sending = submit(P.buyer1, quote.body.offers);
    await untilBlockedBy(busy);
    await publishAllergens(['wheat', 'milk', 'egg', 'peanut']);
    await busy.release();
    const res = await sending;
    expect(res.status).toBe(201);
    expect(res.body.orders.map((o: { makerId: string }) => o.makerId)).toEqual([C.makers.b]); // the second maker is unaffected
    expect(res.body.rejected).toEqual([expect.objectContaining({ makerId: C.makers.a, code: 'offer_changed', changes: [peanutAdded] })]);
    expect(await count(`SELECT count(*)::int AS n FROM seller_orders WHERE maker_id = '${C.makers.a}'`)).toBe(0);
    expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ held: 0 });
  });

  it('decides after the stock lock: a market paused while waiting admits nothing (A07, R2)', async () => {
    const quote = await preview(sb, P.buyer1, { sellers: [trayA] });
    const busy = await holdStock(C.listings.brownies);
    const sending = submit(P.buyer1, quote.body.offers);
    await untilBlockedBy(busy);
    await api(sb, P.founderB, 'POST', `/v1/ops/markets/${SANDBOX_IDS.markets.pilot}/pause`, { reason: 'coverage' });
    await busy.release();
    const res = await sending;
    expect(res.status).toBe(409);
    expect(res.body.error.rejected).toEqual([expect.objectContaining({ code: 'market_paused' })]);
    expect(await count(`SELECT count(*)::int AS n FROM seller_orders`)).toBe(0);
  });

  it('starts each maker\'s five-minute buffer when that maker\'s stock hold is made (R2)', async () => {
    const quote = await preview(sb, P.buyer1, { sellers: [trayA, boxB()] });
    const busy = await holdStock(C.listings.ghorayeba);
    const sending = submit(P.buyer1, quote.body.offers);
    await untilBlockedBy(busy);
    await untilOrderCommitted(C.makers.a); // R3: maker A's hold is committed before the clock moves
    sb.clock.advance(40_000); // maker B's hold is made 40 seconds after maker A's
    await busy.release();
    await sending;
    await settleAdmissions();
    const rows = (await sb.deps.pool.query(`SELECT maker_id, buffer_ends_at FROM seller_orders ORDER BY buffer_ends_at`)).rows;
    expect(rows.map((r) => [r.maker_id, r.buffer_ends_at.toISOString()])).toEqual([
      [C.makers.a, '2026-12-07T15:05:00.000Z'], [C.makers.b, '2026-12-07T15:05:40.000Z'],
    ]);
  });

  it('refuses a repeated offer ID before storing anything, with a documented code (R2)', async () => {
    const quote = await preview(sb, P.buyer1, { sellers: [trayA] });
    const [o] = quote.body.offers;
    const res = await submit(P.buyer1, [o, o]);
    expect(res).toMatchObject({ status: 422, body: { error: { code: 'duplicate_offer', offerId: o.offerId } } });
    expect(await count(`SELECT count(*)::int AS n FROM checkout_sessions`)).toBe(0);
  });

  it('returns a structured 409 with every maker\'s reason and new terms when every maker is rejected (R2)', async () => {
    const quote = await preview(sb, P.buyer1, { sellers: [trayA, boxB()] });
    await publishAllergens(['wheat', 'milk', 'egg', 'peanut']);
    await api(sb, P.makerB, 'PUT', `/v1/listings/${C.listings.ghorayeba}`, { priceMinor: 1600 });
    await api(sb, P.makerB, 'POST', `/v1/listings/${C.listings.ghorayeba}/publish`);
    const res = await submit(P.buyer1, quote.body.offers);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'checkout_rejected', status: 'complete', orders: [], pendingMakers: [] });
    expect(res.body.error.rejected).toEqual(expect.arrayContaining([
      expect.objectContaining({ makerId: C.makers.a, code: 'offer_changed', changes: [peanutAdded], offer: expect.objectContaining({ totalMinor: 2120 }) }),
      expect.objectContaining({ makerId: C.makers.b, code: 'offer_changed', changes: [expect.objectContaining({ kind: 'price', beforeMinor: 1500, afterMinor: 1600 })], offer: expect.objectContaining({ totalMinor: 1696 }) }),
    ]));
    expect(res.body.error.rejected).toHaveLength(2);
  });

  it('keeps the original card when the buyer accepts a revised offer, and leaves the other maker alone (R2)', async () => {
    const quote = await preview(sb, P.buyer1, { sellers: [trayA, boxB()] });
    await publishAllergens(['wheat', 'milk', 'egg', 'peanut']);
    const first = await submit(P.buyer1, quote.body.offers, randomUUID(), undefined, 'pm_fake_visa');
    expect(first.body.paymentMethodRef).toBe('pm_fake_visa');
    // The buyer later saves another card as the default. Accepting the revised offer must not switch cards silently.
    await sb.deps.pool.query(`UPDATE payment_customers SET default_payment_method_ref = 'pm_fake_other' WHERE person_id = $1`, [P.buyer1]);
    const revised = await submit(P.buyer1, [first.body.rejected[0].offer], randomUUID(), undefined, first.body.paymentMethodRef);
    expect(revised.status).toBe(201);
    expect(revised.body.paymentMethodRef).toBe('pm_fake_visa');
    expect((await sb.deps.pool.query(`SELECT payment_method_ref FROM checkout_sessions ORDER BY created_at`)).rows.map((r) => r.payment_method_ref)).toEqual(['pm_fake_visa', 'pm_fake_visa']);
    expect(await count(`SELECT count(*)::int AS n FROM seller_orders WHERE maker_id = '${C.makers.b}'`)).toBe(1);
  });

  it('refuses new checkouts while the market is paused', async () => {
    await api(sb, P.founderB, 'POST', `/v1/ops/markets/${SANDBOX_IDS.markets.pilot}/pause`, { reason: 'coverage' });
    const res = await checkoutOne(sb, P.buyer1, brownies);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('market_paused');
    expect(await count(`SELECT count(*)::int AS n FROM checkout_sessions`)).toBe(0);
  });

  it('sells the last tray once and records the other buyer\'s definite rejection', async () => {
    expect((await checkoutOne(sb, P.buyer1, brownies)).status).toBe(201);
    const second = await checkoutOne(sb, P.buyer2, brownies);
    expect(second.status).toBe(409);
    expect(second.body.error.rejected[0]).toMatchObject({ code: 'insufficient_stock', available: 0 });
    const mine = (await api(sb, P.buyer2, 'GET', '/v1/checkout-intents')).body.intents;
    expect(mine).toEqual([expect.objectContaining({ clientIntentId: second.body.error.clientIntentId, orders: [], rejected: [expect.objectContaining({ code: 'insufficient_stock' })] })]);
  });

  it('requires a payment method', async () => {
    const res = await checkoutOne(sb, P.founderA, brownies);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('payment_method_required');
  });

  it('replaces an offer older than 15 minutes with a fresh one to accept (DL-33)', async () => {
    const quote = await preview(sb, P.buyer1, { sellers: [trayA] });
    sb.clock.advance(15 * 60_000);
    const res = await submit(P.buyer1, quote.body.offers);
    expect(res.status).toBe(409);
    expect(res.body.error.rejected).toEqual([expect.objectContaining({ code: 'offer_expired', changes: [], offer: expect.objectContaining({ totalMinor: 2120 }) })]);
    expect((await submit(P.buyer1, [res.body.error.rejected[0].offer])).status).toBe(201);
  });

  it('returns the original result when the same intent is sent again, even under a new key and with spare stock (A01)', async () => {
    await addTray(); // 2 in stock, so a second order would be possible and visible
    const quote = await preview(sb, P.buyer1, { sellers: [trayA] });
    const intent = randomUUID();
    const first = await submit(P.buyer1, quote.body.offers, intent, 'key-first-0001');
    const replay = await submit(P.buyer1, quote.body.offers, intent, 'key-first-0001'); // the reply was lost
    const resumed = await submit(P.buyer1, quote.body.offers, intent, 'key-after-signin-0001'); // resent after a 401 and a new sign-in, or from the web
    expect(replay.body).toEqual(first.body);
    expect(resumed.status).toBe(201);
    expect(resumed.body.orders).toEqual(first.body.orders);
    expect(await count(`SELECT count(*)::int AS n FROM seller_orders`)).toBe(1);
    expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ onHand: 2, held: 1, available: 1 });
  });

  it('refuses a different basket under the same intent, and a different body under the same key (A01)', async () => {
    const quote = await preview(sb, P.buyer1, { sellers: [trayA, boxB()] });
    const intent = randomUUID();
    expect((await submit(P.buyer1, [quote.body.offers[0]], intent, 'key-change-0001')).status).toBe(201);
    const changed = await submit(P.buyer1, quote.body.offers, intent, 'key-change-0002');
    expect(changed).toMatchObject({ status: 409, body: { error: { code: 'intent_body_changed', clientIntentId: intent } } });
    const reusedKey = await submit(P.buyer1, quote.body.offers, randomUUID(), 'key-change-0001');
    expect(reusedKey).toMatchObject({ status: 409, body: { error: { code: 'idempotency_key_reused' } } });
  });

  it('admits one checkout when two tabs send the same purchase with their own previews (A01, R2)', async () => {
    await addTray(); // stock for two, so a second order would be possible
    const tabA = await preview(sb, P.buyer1, { sellers: [trayA] });
    const tabB = await preview(sb, P.buyer1, { sellers: [trayA] }); // independent preview, different offer ID
    const intent = randomUUID(); // both tabs derive the same purchase ID from the shared draft (Plan 02 Task 1)
    const [a, b] = await Promise.all([submit(P.buyer1, tabA.body.offers, intent, 'key-tab-a-0001'), submit(P.buyer1, tabB.body.offers, intent, 'key-tab-b-0001')]);
    const winner = a.status === 201 ? a : b;
    const loser = winner === a ? b : a;
    expect(loser.body.error).toMatchObject({ code: 'intent_body_changed', clientIntentId: intent }); // the client then looks the purchase up
    expect((await api(sb, P.buyer1, 'GET', `/v1/checkout-intents/${intent}`)).body.orders).toEqual(winner.body.orders);
    expect(await count(`SELECT count(*)::int AS n FROM checkout_sessions`)).toBe(1);
    expect(await count(`SELECT count(*)::int AS n FROM seller_orders`)).toBe(1);
  });

  it('lets the signed-in buyer find every checkout from any device, and nobody else (A01)', async () => {
    const res = await checkoutOne(sb, P.buyer1, brownies);
    const list = await api(sb, P.buyer1, 'GET', '/v1/checkout-intents');
    expect(list.body.intents).toEqual([expect.objectContaining({
      clientIntentId: res.body.clientIntentId, sessionId: res.body.sessionId, status: 'complete',
      basketFingerprint: basketFingerprint([trayA]), orders: [expect.objectContaining({ makerId: C.makers.a, totalMinor: 2120 })],
    })]);
    expect((await api(sb, P.buyer1, 'GET', `/v1/checkout-intents/${res.body.clientIntentId}`)).body.orders).toHaveLength(1);
    expect((await api(sb, P.buyer2, 'GET', '/v1/checkout-intents')).body.intents).toEqual([]);
    expect((await api(sb, P.buyer2, 'GET', `/v1/checkout-intents/${res.body.clientIntentId}`)).status).toBe(404);
    // An intent that never reached the server is absent: the client may resend it with the original body and key.
    expect((await api(sb, P.buyer1, 'GET', `/v1/checkout-intents/${randomUUID()}`)).status).toBe(404);
  });

  it('pages the checkout list with a cursor', async () => {
    for (let i = 0; i < 3; i += 1) {
      await checkout(sb, P.buyer1, { sellers: [{ makerId: C.makers.b, expectedTotalMinor: 1590, lines: [{ listingVersionId: C.versions.ghorayeba, quantity: 1 }] }] });
      sb.clock.advance(1000);
    }
    const first = (await api(sb, P.buyer1, 'GET', '/v1/checkout-intents?limit=2')).body;
    expect(first.intents).toHaveLength(2);
    const second = (await api(sb, P.buyer1, 'GET', `/v1/checkout-intents?limit=2&cursor=${encodeURIComponent(first.nextCursor)}`)).body;
    expect(second.intents).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
  });

  it('finds a recent identical basket in one server lookup, even behind more than five pages of checkouts (DL-31, R2)', async () => {
    const res = await checkoutOne(sb, P.buyer1, brownies);
    // 120 later checkouts with other baskets: far more than five pages of 20.
    await sb.deps.pool.query(
      `INSERT INTO checkout_sessions (customer_id, market_id, client_intent_id, body_digest, payment_method_ref, basket_fingerprint, status, created_at)
       SELECT $1, $2, gen_random_uuid(), 'filler', 'pm_fake_visa', 'other:' || g, 'complete', $3::timestamptz + (g || ' seconds')::interval FROM generate_series(1, 120) g`,
      [P.buyer1, SANDBOX_IDS.markets.pilot, START]);
    sb.clock.advance(29 * 60_000);
    const fp = encodeURIComponent(basketFingerprint([trayA]));
    const hit = (await api(sb, P.buyer1, 'GET', `/v1/checkout-intents/recent?fingerprint=${fp}`)).body;
    expect(hit.matches.map((m: { clientIntentId: string }) => m.clientIntentId)).toEqual([res.body.clientIntentId]);
    expect(hit.serverNow).toBe('2026-12-07T15:29:00.000Z');
    expect((await api(sb, P.buyer2, 'GET', `/v1/checkout-intents/recent?fingerprint=${fp}`)).body.matches).toEqual([]); // never another buyer's
    sb.clock.advance(60_000); // past 30 minutes
    expect((await api(sb, P.buyer1, 'GET', `/v1/checkout-intents/recent?fingerprint=${fp}`)).body.matches).toEqual([]);
    // A checkout where every maker was rejected placed nothing, so it is not reported as a duplicate.
    const lost = await checkoutOne(sb, P.buyer2, brownies);
    expect(lost.status).toBe(409);
    expect((await api(sb, P.buyer2, 'GET', `/v1/checkout-intents/recent?fingerprint=${fp}`)).body.matches).toEqual([]);
  });
});

describe('five-minute buffer', () => {
  it('hides the request from the maker until 5:00 and then releases it with a 30-minute response window', async () => {
    const id = (await checkoutOne(sb, P.buyer1, brownies)).body.orders[0].sellerOrderId;
    sb.clock.set('2026-12-07T15:04:59.999Z');
    expect(await drain(sb)).toBe(0);
    expect(await makerNotifications()).toEqual([]);
    expect((await getOrderAs(sb, P.makerA, id)).status).toBe(404);
    sb.clock.set('2026-12-07T15:05:00.000Z');
    await drain(sb);
    const maker = await getOrderAs(sb, P.makerA, id);
    expect(maker.status).toBe(200);
    expect(maker.body).toMatchObject({ status: 'maker_pending', deadlines: { responseDeadlineAt: '2026-12-07T15:35:00.000Z' }, nextActions: ['accept', 'decline'] });
    expect(await makerNotifications()).toEqual(['order.request_released']);
  });

  it('cancels free during the buffer and after release, releasing the hold once', async () => {
    const first = (await checkoutOne(sb, P.buyer1, brownies)).body.orders[0];
    sb.clock.set('2026-12-07T15:04:59.000Z');
    const canceled = await api(sb, P.buyer1, 'POST', `/v1/orders/${first.sellerOrderId}/cancel`, { expectedVersion: 1 });
    expect(canceled.body).toMatchObject({ status: 'canceled', paymentStatus: 'none', cancelReason: 'customer_free_cancel' });
    expect((await getAvailability(sb.deps.pool, C.listings.brownies)).available).toBe(1);
    await drain(sb);
    expect(await makerNotifications()).toEqual([]);

    const second = (await checkoutOne(sb, P.buyer2, brownies)).body.orders[0];
    sb.clock.advance(5 * 60_000);
    await drain(sb);
    sb.clock.advance(1000);
    const view = await getOrderAs(sb, P.buyer2, second.sellerOrderId);
    const late = await api(sb, P.buyer2, 'POST', `/v1/orders/${second.sellerOrderId}/cancel`, { expectedVersion: view.body.version });
    expect(late.body.status).toBe('canceled');
    expect(await makerNotifications()).toEqual(['order.request_released', 'order.canceled_by_customer']);
  });

  it('rejects a cancel with a stale version', async () => {
    const id = (await checkoutOne(sb, P.buyer1, brownies)).body.orders[0].sellerOrderId;
    sb.clock.advance(5 * 60_000);
    await drain(sb);
    const res = await api(sb, P.buyer1, 'POST', `/v1/orders/${id}/cancel`, { expectedVersion: 1 });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'stale_version', version: 2 });
  });

  it('resolves a cancel/release race to one consistent outcome, and a replay changes nothing', async () => {
    const id = (await checkoutOne(sb, P.buyer1, brownies)).body.orders[0].sellerOrderId;
    sb.clock.set('2026-12-07T15:05:00.000Z');
    await Promise.all([api(sb, P.buyer1, 'POST', `/v1/orders/${id}/cancel`, { expectedVersion: 1 }), drain(sb)]);
    let order = (await getOrderAs(sb, P.buyer1, id)).body;
    if (order.status !== 'canceled') {
      expect(order.status).toBe('maker_pending');
      order = (await api(sb, P.buyer1, 'POST', `/v1/orders/${id}/cancel`, { expectedVersion: order.version })).body;
    }
    expect(order.status).toBe('canceled');
    await jobHandlers['order.release_buffer']({ id: 'replay', kind: 'order.release_buffer', operationKey: 'replay', payload: { orderId: id }, attempts: 1, maxAttempts: 1, dueAt: sb.clock.now() }, sb.deps);
    expect((await getOrderAs(sb, P.buyer1, id)).body.status).toBe('canceled');
    expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ onHand: 1, held: 0, available: 1 });
  });

  it('never shows the order to another customer or another maker', async () => {
    const id = (await checkoutOne(sb, P.buyer1, brownies)).body.orders[0].sellerOrderId;
    sb.clock.advance(5 * 60_000);
    await drain(sb);
    expect((await getOrderAs(sb, P.buyer2, id)).status).toBe(404);
    expect((await getOrderAs(sb, P.makerB, id)).status).toBe(404);
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npx vitest run test/checkout.test.ts`
Expected: FAIL. `/v1/payment-methods/setup` and `/v1/checkout/preview` return 404 and the order modules are missing.

Note on the lock tests (R2): `holdStock` keeps a stock row locked in a second connection, as a concurrent last-unit admission would. The test then changes the world while the admission waits (the clock passes the offer's expiry, a maker publishes an allergen, staff pause the market) and releases the lock. The admission must decide on what is true after the wait.

- [ ] **Step 4: Implement the order repository and view**

`apps/api/src/modules/orders/repo.ts`:
```ts
import type { Queryable, Tx } from '../../db/pool';
import { err } from '../../platform/errors';
import type { Actor } from '../identity/actor';

export type OrderStatus = 'held' | 'maker_pending' | 'accepted' | 'confirmed' | 'completed' | 'canceled' | 'declined' | 'expired';
export type PaymentStatus = 'none' | 'processing' | 'succeeded' | 'definite_failure' | 'unknown' | 'action_required';
export const TERMINAL_STATUSES: OrderStatus[] = ['completed', 'canceled', 'declined', 'expired'];

export interface OrderRow {
  id: string; sessionId: string; marketId: string; makerId: string; customerId: string;
  status: OrderStatus; paymentStatus: PaymentStatus; cancelRequestedAt: Date | null; cancelReason: string | null;
  currency: string; netProductMinor: number; serviceFeeMinor: number; deliveryMinor: number; taxMinor: number; totalMinor: number;
  commissionBps: number; commissionMinor: number; makerPayableMinor: number;
  bufferEndsAt: Date; responseDeadlineAt: Date | null; retryDeadlineAt: Date | null; paymentOperationId: string | null;
  acceptedAt: Date | null; confirmedAt: Date | null; completedAt: Date | null; version: number; createdAt: Date;
}

const COLUMNS = `id, session_id AS "sessionId", market_id AS "marketId", maker_id AS "makerId", customer_id AS "customerId",
  status, payment_status AS "paymentStatus", cancel_requested_at AS "cancelRequestedAt", cancel_reason AS "cancelReason",
  currency, net_product_minor AS "netProductMinor", service_fee_minor AS "serviceFeeMinor", delivery_minor AS "deliveryMinor",
  tax_minor AS "taxMinor", total_minor AS "totalMinor", commission_bps AS "commissionBps", commission_minor AS "commissionMinor",
  maker_payable_minor AS "makerPayableMinor", buffer_ends_at AS "bufferEndsAt", response_deadline_at AS "responseDeadlineAt",
  retry_deadline_at AS "retryDeadlineAt", payment_operation_id AS "paymentOperationId", accepted_at AS "acceptedAt",
  confirmed_at AS "confirmedAt", completed_at AS "completedAt", version, created_at AS "createdAt"`;

export async function getOrder(db: Queryable, id: string): Promise<OrderRow> {
  const r = await db.query<OrderRow>(`SELECT ${COLUMNS} FROM seller_orders WHERE id = $1`, [id]);
  if (!r.rowCount) throw err.notFound('order_not_found');
  return r.rows[0];
}

/** Always lock the order row first (lock order: order → payment attempt → reservations → stock). */
export async function lockOrder(tx: Tx, id: string): Promise<OrderRow> {
  const r = await tx.query<OrderRow>(`SELECT ${COLUMNS} FROM seller_orders WHERE id = $1 FOR UPDATE`, [id]);
  if (!r.rowCount) throw err.notFound('order_not_found');
  return r.rows[0];
}

const UPDATABLE = new Set(['status', 'payment_status', 'cancel_requested_at', 'cancel_reason', 'response_deadline_at', 'retry_deadline_at',
  'payment_operation_id', 'accepted_at', 'confirmed_at', 'completed_at', 'terminal_at']);

export async function updateOrder(tx: Tx, id: string, fields: Record<string, unknown>): Promise<OrderRow> {
  const keys = Object.keys(fields);
  for (const k of keys) if (!UPDATABLE.has(k)) throw new Error(`seller_orders.${k} is not updatable`);
  const sets = keys.map((k, i) => `${k} = $${i + 2}`);
  await tx.query(`UPDATE seller_orders SET ${sets.join(', ')}, version = version + 1 WHERE id = $1`, [id, ...keys.map((k) => fields[k])]);
  return getOrder(tx, id);
}

export async function getOrderItems(db: Queryable, orderId: string) {
  const r = await db.query(
    `SELECT id AS "lineId", listing_id AS "listingId", listing_version_id AS "listingVersionId", stock_item_id AS "stockItemId", title, quantity,
            unit_price_minor AS "unitPriceMinor", net_minor AS "netMinor", ingredients, allergens_declared AS "allergensDeclared", cross_contact AS "crossContact"
     FROM item_snapshots WHERE seller_order_id = $1 ORDER BY id`,
    [orderId],
  );
  return r.rows;
}

export async function makerPersonId(db: Queryable, makerId: string): Promise<string> {
  return (await db.query<{ person_id: string }>(`SELECT person_id FROM makers WHERE id = $1`, [makerId])).rows[0].person_id;
}

/** Scoped access: customer of the order, or its maker once the buffer has released it. Everyone else gets 404. */
export async function resolveViewer(db: Queryable, order: OrderRow, actor: Actor): Promise<'customer' | 'maker'> {
  if (order.customerId === actor.personId) return 'customer';
  if (order.status !== 'held' && (await makerPersonId(db, order.makerId)) === actor.personId) return 'maker';
  throw err.notFound('order_not_found');
}
```

`apps/api/src/modules/orders/view.ts`:
```ts
import { isOpen } from '@sah/domain';
import type { Queryable } from '../../db/pool';
import { getOrderItems, type OrderRow } from './repo';

export type Viewer = 'customer' | 'maker';

/** Who acts next (README experience benchmark). Pure function of server state. */
export function nextActions(order: OrderRow, viewer: Viewer, now: Date): string[] {
  const actions: string[] = [];
  if (viewer === 'customer') {
    if (order.status === 'held' || order.status === 'maker_pending') actions.push('cancel');
    if (order.status === 'accepted' && !order.cancelRequestedAt) actions.push('cancel');
    const windowOpen = order.retryDeadlineAt !== null && isOpen(now, order.retryDeadlineAt);
    if (order.status === 'accepted' && order.paymentStatus === 'definite_failure' && windowOpen) actions.push('retry_payment');
    if (order.status === 'accepted' && order.paymentStatus === 'action_required' && windowOpen && !order.cancelRequestedAt) actions.push('complete_payment_action');
    if (order.status === 'confirmed') actions.push('show_handoff_code', 'confirm_handoff');
  } else {
    if (order.status === 'maker_pending') actions.push('accept', 'decline');
    if (order.status === 'confirmed') actions.push('enter_handoff_code', 'confirm_handoff', 'maker_cancel');
  }
  return actions;
}

export async function orderView(db: Queryable, order: OrderRow, viewer: Viewer, now: Date) {
  const items = await getOrderItems(db, order.id);
  const maker = (await db.query(`SELECT public_name AS "publicName", locality FROM makers WHERE id = $1`, [order.makerId])).rows[0];
  const showPickup = viewer === 'customer' && (order.status === 'confirmed' || order.status === 'completed');
  const pickup = showPickup
    ? (await db.query(`SELECT pickup_instructions AS "instructions" FROM maker_private_details WHERE maker_id = $1`, [order.makerId])).rows[0] ?? null
    : null;
  return {
    id: order.id,
    sessionId: order.sessionId,
    status: order.status,
    paymentStatus: order.paymentStatus,
    cancellationRequested: order.cancelRequestedAt !== null,
    cancelReason: order.cancelReason,
    maker: { id: order.makerId, ...maker },
    method: 'pickup',
    currency: order.currency,
    items: items.map(({ stockItemId: _s, ...rest }) => rest),
    totals: {
      netProductMinor: order.netProductMinor, serviceFeeMinor: order.serviceFeeMinor, deliveryMinor: order.deliveryMinor,
      taxMinor: order.taxMinor, totalMinor: order.totalMinor,
      ...(viewer === 'maker' ? { commissionMinor: order.commissionMinor, makerPayableMinor: order.makerPayableMinor } : {}),
    },
    deadlines: { bufferEndsAt: order.bufferEndsAt, responseDeadlineAt: order.responseDeadlineAt, retryDeadlineAt: order.retryDeadlineAt },
    payment: null,
    pickup,
    version: order.version,
    createdAt: order.createdAt,
    confirmedAt: order.confirmedAt,
    completedAt: order.completedAt,
    nextActions: nextActions(order, viewer, now),
    serverNow: now, // R2: the server clock, owned by this plan; clients count down from it, never from their own clock
  };
}
```

- [ ] **Step 5: Implement checkout, the buffer job and customer cancellation**

`apps/api/src/modules/orders/checkout.ts`:
```ts
import { addMs, basketFingerprint, isOpen, priceSellerOrder } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { withTx, type Queryable, type Tx } from '../../db/pool';
import type { TxContext } from '../../http/command';
import { ORDER_POLICY } from '../../policy';
import { recordAudit } from '../../platform/audit';
import type { Deps } from '../../platform/deps';
import { DomainError, err } from '../../platform/errors';
import { digest, type CommandResult } from '../../platform/idempotency';
import { enqueueJob, RetryLater, type JobHandler } from '../../platform/jobs';
import { notify } from '../../platform/notifications';
import { appendOutbox } from '../../platform/outbox';
import { getAvailability, reserveStock } from '../inventory/stock';
import { assertCheckoutOpen, getMarket, type Market } from '../markets/markets';

const Line = z.object({
  listingVersionId: z.string().uuid(),
  quantity: z.number().int().min(1).max(ORDER_POLICY.maxQuantityPerLine),
});

/** A07: pricing a basket holds no stock and starts no five-minute clock. */
export const PreviewBody = z.object({
  marketId: z.string().uuid(),
  sellers: z.array(z.object({ makerId: z.string().uuid(), lines: z.array(Line).min(1).max(20) })).min(1).max(10),
});
export type PreviewInput = z.infer<typeof PreviewBody>;

/**
 * A01: the client derives `clientIntentId` from its purchase draft and saves it with this exact body and its key before
 * sending. R2: a repeated offer ID is refused here, before anything is stored, with the documented code `duplicate_offer`.
 */
export const SubmitBody = z.object({
  marketId: z.string().uuid(),
  clientIntentId: z.string().uuid(),
  paymentMethodRef: z.string().min(3).max(255).optional(),
  offers: z.array(z.object({ offerId: z.string().uuid(), digest: z.string().min(16).max(128) })).min(1).max(10),
});
export type SubmitInput = z.infer<typeof SubmitBody>;
export function assertDistinctOffers(input: SubmitInput): void {
  const seen = new Set<string>();
  for (const o of input.offers) {
    if (seen.has(o.offerId)) throw err.invalid('duplicate_offer', { offerId: o.offerId });
    seen.add(o.offerId);
  }
}

interface VersionRow {
  versionId: string; listingId: string; version: number; title: string; priceMinor: number; currency: string; methods: string[]; orderTypes: string[];
  ingredients: string[]; allergensDeclared: string[]; crossContact: string[]; listingStatus: string; publishedVersion: number | null; makerId: string; stockItemId: string | null;
}

const VERSION_SELECT = `SELECT v.id AS "versionId", v.listing_id AS "listingId", v.version, v.title, v.price_minor AS "priceMinor", v.currency, v.methods,
            v.order_types AS "orderTypes", v.ingredients, v.allergens_declared AS "allergensDeclared", v.cross_contact AS "crossContact",
            l.status AS "listingStatus", l.published_version AS "publishedVersion", l.maker_id AS "makerId", s.id AS "stockItemId"
     FROM listing_versions v JOIN listings l ON l.id = v.listing_id LEFT JOIN stock_items s ON s.listing_id = l.id`;

async function loadVersion(tx: Tx, versionId: string): Promise<VersionRow | undefined> {
  return (await tx.query<VersionRow>(`${VERSION_SELECT} WHERE v.id = $1`, [versionId])).rows[0];
}
async function loadPublished(tx: Tx, listingId: string): Promise<VersionRow | undefined> {
  return (await tx.query<VersionRow>(`${VERSION_SELECT} WHERE l.id = $1 AND v.version = l.published_version`, [listingId])).rows[0];
}

type PricedOrder = ReturnType<typeof priceSellerOrder>;
/** The pricing line ID is the listing ID: stable across quotes, so a tied rounding cent always lands on the same line (A07). */
interface PricedLine { lineId: string; v: VersionRow; quantity: number }

/** The exact terms a buyer accepts for one maker: prices, quantities, disclosures and pickup. Deterministic, so the digest changes only when a term does. */
export interface OfferTerms {
  marketId: string; makerId: string; currency: string; pricingPolicyVersion: string;
  pickup: { method: 'pickup'; locality: string };
  lines: {
    listingId: string; listingVersionId: string; title: string; quantity: number; unitPriceMinor: number; netMinor: number; serviceFeeMinor: number;
    allergensDeclared: string[]; crossContact: string[];
  }[];
  netProductMinor: number; serviceFeeMinor: number; deliveryMinor: number; taxMinor: number; totalMinor: number;
}

/**
 * R2: a change carries its actual values, so both clients can say exactly what changed ("Brownie tray now lists peanut")
 * before the buyer accepts, in the preview, in a mixed 201 and in the all-rejected 409.
 */
export type TermChange =
  | { kind: 'price'; listingId: string; title: string; beforeMinor: number; afterMinor: number }
  | { kind: 'allergens'; listingId: string; title: string; added: string[]; removed: string[]; crossContactAdded: string[]; crossContactRemoved: string[] }
  | { kind: 'pickup'; before: OfferTerms['pickup']; after: OfferTerms['pickup'] }
  | { kind: 'item_details'; listingId: string; title: string; beforeTitle: string; beforeVersionId: string; afterVersionId: string };

type ComparableLine = Pick<OfferTerms['lines'][number], 'listingId' | 'listingVersionId' | 'title' | 'unitPriceMinor' | 'allergensDeclared' | 'crossContact'>;
const diff = (a: string[], b: string[]) => ({ added: b.filter((x) => !a.includes(x)).sort(), removed: a.filter((x) => !b.includes(x)).sort() });

export function lineChanges(before: ComparableLine, after: ComparableLine): TermChange[] {
  const out: TermChange[] = [];
  const at = { listingId: after.listingId, title: after.title };
  if (before.unitPriceMinor !== after.unitPriceMinor) out.push({ kind: 'price', ...at, beforeMinor: before.unitPriceMinor, afterMinor: after.unitPriceMinor });
  const al = diff(before.allergensDeclared, after.allergensDeclared);
  const cc = diff(before.crossContact, after.crossContact);
  if (al.added.length || al.removed.length || cc.added.length || cc.removed.length) {
    out.push({ kind: 'allergens', ...at, added: al.added, removed: al.removed, crossContactAdded: cc.added, crossContactRemoved: cc.removed });
  }
  if (out.length === 0 && before.listingVersionId !== after.listingVersionId) {
    out.push({ kind: 'item_details', ...at, beforeTitle: before.title, beforeVersionId: before.listingVersionId, afterVersionId: after.listingVersionId });
  }
  return out;
}

/** Every material difference between two offers for the same maker, with values (A07, DL-38). */
export function termChanges(before: OfferTerms, after: OfferTerms): TermChange[] {
  const out: TermChange[] = [];
  for (const a of after.lines) {
    const b = before.lines.find((l) => l.listingId === a.listingId);
    if (b) out.push(...lineChanges(b, a));
  }
  if (JSON.stringify(before.pickup) !== JSON.stringify(after.pickup)) out.push({ kind: 'pickup', before: before.pickup, after: after.pickup });
  return out;
}

const asComparable = (v: VersionRow): ComparableLine => ({
  listingId: v.listingId, listingVersionId: v.versionId, title: v.title, unitPriceMinor: v.priceMinor, allergensDeclared: v.allergensDeclared, crossContact: v.crossContact,
});

/**
 * Prices one maker's lines. With `followCurrent`, a line asked for at an older version is priced at the listing's
 * current published version and the change is reported with its values, so the buyer sees and accepts it (A07).
 * Throws a DomainError when the maker cannot sell these items now. Stock is checked at admission only.
 */
async function priceMaker(tx: Tx, market: Market, seller: { makerId: string; lines: z.infer<typeof Line>[] }, opts: { followCurrent?: boolean } = {}) {
  const maker = (await tx.query(`SELECT status, market_id AS "marketId", locality FROM makers WHERE id = $1`, [seller.makerId])).rows[0];
  if (!maker || maker.status !== 'active' || maker.marketId !== market.id) throw err.conflict('maker_unavailable');
  const lines: PricedLine[] = [];
  const changes: TermChange[] = [];
  for (const line of seller.lines) {
    let v = await loadVersion(tx, line.listingVersionId);
    if (!v || v.makerId !== seller.makerId) throw err.invalid('listing_not_found', { listingVersionId: line.listingVersionId });
    if (v.listingStatus !== 'active') throw err.conflict('listing_unavailable', { listingId: v.listingId });
    if (v.version !== v.publishedVersion) {
      const current = await loadPublished(tx, v.listingId);
      if (!opts.followCurrent || !current) throw err.conflict('listing_version_changed', { listingId: v.listingId, currentVersionId: current?.versionId ?? null });
      changes.push(...lineChanges(asComparable(v), asComparable(current)));
      v = current;
    }
    if (v.currency !== market.currency) throw err.conflict('currency_mismatch');
    if (!v.methods.includes('pickup') || !v.orderTypes.includes('ready')) throw err.conflict('method_unavailable', { listingId: v.listingId });
    if (!v.stockItemId) throw err.conflict('insufficient_stock', { stockItemId: null, available: 0 });
    if (lines.some((l) => l.v.listingId === v!.listingId)) throw err.invalid('duplicate_line', { listingId: v.listingId });
    lines.push({ lineId: v.listingId, v, quantity: line.quantity });
  }
  const priced = priceSellerOrder({
    lines: lines.map((l) => ({ lineId: l.lineId, unitPriceMinor: l.v.priceMinor, quantity: l.quantity })),
    orderDiscountMinor: 0, serviceFeeBps: ORDER_POLICY.serviceFeeBps, commissionBps: ORDER_POLICY.marketplaceCommissionBps, deliveryMinor: 0, taxMinor: 0,
  });
  return { lines, priced, locality: maker.locality as string, changes };
}

function offerTerms(market: Market, makerId: string, locality: string, lines: PricedLine[], priced: PricedOrder): OfferTerms {
  return {
    marketId: market.id, makerId, currency: market.currency, pricingPolicyVersion: ORDER_POLICY.pricingPolicyVersion,
    pickup: { method: 'pickup', locality },
    lines: priced.lines.map((pl) => {
      const l = lines.find((x) => x.lineId === pl.lineId)!;
      return {
        listingId: l.v.listingId, listingVersionId: l.v.versionId, title: l.v.title, quantity: l.quantity, unitPriceMinor: l.v.priceMinor,
        netMinor: pl.netMinor, serviceFeeMinor: pl.serviceFeeMinor, allergensDeclared: l.v.allergensDeclared, crossContact: l.v.crossContact,
      };
    }),
    netProductMinor: priced.netProductMinor, serviceFeeMinor: priced.serviceFeeMinor, deliveryMinor: 0, taxMinor: 0, totalMinor: priced.totalMinor,
  };
}

/** Stores the offer so admission can bind the exact terms the buyer saw (DL-33: valid for 15 minutes). */
async function createOffer(tx: Tx, input: { customerId: string; terms: OfferTerms; now: Date; changes?: TermChange[] }) {
  const offerDigest = digest(input.terms);
  const expiresAt = addMs(input.now, ORDER_POLICY.offerValidityMs);
  const r = await tx.query<{ id: string }>(
    `INSERT INTO checkout_offers (customer_id, market_id, maker_id, terms, digest, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [input.customerId, input.terms.marketId, input.terms.makerId, JSON.stringify(input.terms), offerDigest, expiresAt, input.now],
  );
  const lines = [];
  for (const l of input.terms.lines) lines.push({ ...l, available: (await getAvailability(tx, l.listingId)).available });
  const { marketId: _m, pricingPolicyVersion: _p, ...shown } = input.terms;
  return { offerId: r.rows[0].id, digest: offerDigest, expiresAt, changes: input.changes ?? [], ...shown, lines };
}

/** A07: one offer per maker with its own total. A listing that moved to a new version is priced as it is now, with what changed. */
export async function previewCheckout({ tx, actor, now }: TxContext, input: PreviewInput) {
  const market = await getMarket(tx, input.marketId);
  assertCheckoutOpen(market);
  const offers = [];
  const unavailable: Record<string, unknown>[] = [];
  for (const seller of input.sellers) {
    try {
      const { lines, priced, locality, changes } = await priceMaker(tx, market, seller, { followCurrent: true });
      offers.push(await createOffer(tx, { customerId: actor.personId, terms: offerTerms(market, seller.makerId, locality, lines, priced), now, changes }));
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      unavailable.push({ makerId: seller.makerId, code: error.code, ...error.details });
    }
  }
  // One currency per market in this slice. The basket total is shown per currency and is never charged as one amount.
  const totals = offers.length ? [{ currency: market.currency, totalMinor: offers.reduce((s, o) => s + o.totalMinor, 0) }] : [];
  return { marketId: market.id, offers, unavailable, totals };
}

interface OfferRow { id: string; customerId: string; marketId: string; makerId: string; terms: OfferTerms; digest: string; expiresAt: Date; consumedSessionId: string | null }
const OFFER_SELECT = `SELECT id, customer_id AS "customerId", market_id AS "marketId", maker_id AS "makerId", terms, digest, expires_at AS "expiresAt", consumed_session_id AS "consumedSessionId" FROM checkout_offers`;

/** Re-prices the offer's listings at their current published versions. Called only after the admission locks are held. */
async function repriceOffer(tx: Tx, market: Market, row: OfferRow) {
  const lines = [];
  for (const l of row.terms.lines) {
    const cur = await loadPublished(tx, l.listingId);
    if (!cur) throw err.conflict('listing_unavailable', { listingId: l.listingId });
    lines.push({ listingVersionId: cur.versionId, quantity: l.quantity });
  }
  const { lines: priced, priced: order, locality } = await priceMaker(tx, market, { makerId: row.makerId, lines });
  return { lines: priced, priced: order, terms: offerTerms(market, row.makerId, locality, priced, order) };
}

/**
 * Writes one seller order. Called only from `admitChild`, after every admission lock is held and the clock has been
 * read once. `now` is that single decision instant: this maker's five-minute buffer starts when its stock hold is made,
 * not when the buyer pressed Submit (R2, A09).
 */
async function createSellerOrder(tx: Tx, input: {
  sessionId: string; market: Market; customerId: string; makerId: string; offer: { id: string; digest: string }; lines: PricedLine[]; priced: PricedOrder; now: Date;
}) {
  const { market, priced, lines, now } = input;
  const orderId = randomUUID();
  const bufferEndsAt = addMs(now, ORDER_POLICY.bufferMs);
  const terms = {
    bufferMs: ORDER_POLICY.bufferMs, freeCancellation: 'until_confirmation', manualResponseMs: ORDER_POLICY.readyManualResponseMs,
    paymentTiming: 'full_payment_after_maker_acceptance', pricingPolicyVersion: ORDER_POLICY.pricingPolicyVersion,
    acceptedOfferId: input.offer.id, acceptedOfferDigest: input.offer.digest,
  };
  await tx.query(
    `INSERT INTO seller_orders (id, session_id, market_id, maker_id, customer_id, status, currency, net_product_minor, service_fee_minor, delivery_minor, tax_minor,
       total_minor, service_fee_bps, commission_bps, commission_minor, maker_payable_minor, pricing_policy_version, terms, buffer_ends_at, created_at)
     VALUES ($1, $2, $3, $4, $5, 'held', $6, $7, $8, 0, 0, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
    [orderId, input.sessionId, market.id, input.makerId, input.customerId, market.currency, priced.netProductMinor, priced.serviceFeeMinor,
      priced.totalMinor, ORDER_POLICY.serviceFeeBps, ORDER_POLICY.marketplaceCommissionBps, priced.commissionMinor, priced.makerPayableMinor,
      ORDER_POLICY.pricingPolicyVersion, JSON.stringify(terms), bufferEndsAt, now],
  );
  await reserveStock(tx, { sellerOrderId: orderId, items: lines.map((l) => ({ stockItemId: l.v.stockItemId!, quantity: l.quantity })), now });
  for (const pl of priced.lines) {
    const l = lines.find((x) => x.lineId === pl.lineId)!;
    await tx.query(
      `INSERT INTO item_snapshots (id, seller_order_id, listing_id, listing_version_id, stock_item_id, title, quantity, unit_price_minor, gross_minor, discount_minor, net_minor,
         service_fee_minor, commission_minor, ingredients, allergens_declared, cross_contact)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
      [randomUUID(), orderId, l.v.listingId, l.v.versionId, l.v.stockItemId, l.v.title, l.quantity, l.v.priceMinor, pl.grossMinor, pl.discountMinor, pl.netMinor,
        pl.serviceFeeMinor, pl.commissionMinor, l.v.ingredients, l.v.allergensDeclared, l.v.crossContact],
    );
  }
  await enqueueJob(tx, { kind: 'order.release_buffer', operationKey: `order.release_buffer:${orderId}`, payload: { orderId }, dueAt: bufferEndsAt, now });
  await appendOutbox(tx, { eventType: 'order.submitted', aggregateType: 'seller_order', aggregateId: orderId, aggregateVersion: 1, marketId: market.id, payload: { totalMinor: priced.totalMinor }, occurredAt: now });
  await recordAudit(tx, { actorId: input.customerId, action: 'order.submitted', subjectType: 'seller_order', subjectId: orderId, marketId: market.id, after: { totalMinor: priced.totalMinor, offerId: input.offer.id }, at: now });
  await notify(tx, { recipientId: input.customerId, eventKey: `order.submitted:${orderId}`, kind: 'order.submitted', payload: { orderId, bufferEndsAt: bufferEndsAt.toISOString() }, now });
  return { orderId, bufferEndsAt, totalMinor: priced.totalMinor };
}

interface SessionRow { id: string; clientIntentId: string; marketId: string; bodyDigest: string; basketFingerprint: string; paymentMethodRef: string; createdAt: Date }
const SESSION_COLUMNS = `id, client_intent_id AS "clientIntentId", market_id AS "marketId", body_digest AS "bodyDigest", basket_fingerprint AS "basketFingerprint",
  payment_method_ref AS "paymentMethodRef", created_at AS "createdAt"`;

async function findIntent(db: Queryable, customerId: string, clientIntentId: string): Promise<SessionRow | undefined> {
  return (await db.query<SessionRow>(`SELECT ${SESSION_COLUMNS} FROM checkout_sessions WHERE customer_id = $1 AND client_intent_id = $2`, [customerId, clientIntentId])).rows[0];
}

/**
 * The same view for the first reply, a replay, a lookup and another device (A01). Each maker's admission outcome is
 * immutable; the order's current state is shown beside it as `currentStatus`, never instead of it. `status` is derived
 * from the children, so it can never say `complete` while a maker is still pending. `paymentMethodRef` lets a client
 * keep the same card when the buyer accepts a revised offer (R2).
 */
export async function intentView(db: Queryable, s: SessionRow) {
  const children = (await db.query<{ makerId: string | null; status: 'pending' | 'admitted' | 'rejected'; outcome: Record<string, unknown> | null; sellerOrderId: string | null; currentStatus: string | null }>(
    `SELECT c.maker_id AS "makerId", c.status, c.outcome, c.seller_order_id AS "sellerOrderId", o.status AS "currentStatus"
     FROM checkout_children c LEFT JOIN seller_orders o ON o.id = c.seller_order_id WHERE c.session_id = $1 ORDER BY c.maker_id NULLS LAST, c.id`, [s.id])).rows;
  const pendingMakers = children.filter((c) => c.status === 'pending').map((c) => c.makerId);
  return {
    clientIntentId: s.clientIntentId, sessionId: s.id, marketId: s.marketId, createdAt: s.createdAt, basketFingerprint: s.basketFingerprint,
    paymentMethodRef: s.paymentMethodRef, status: pendingMakers.length ? ('processing' as const) : ('complete' as const),
    orders: children.filter((c) => c.status === 'admitted').map((c) => ({ ...(c.outcome as object), sellerOrderId: c.sellerOrderId, makerId: c.makerId, status: 'held' as const, currentStatus: c.currentStatus })),
    rejected: children.filter((c) => c.status === 'rejected').map((c) => ({ makerId: c.makerId, ...(c.outcome as object) })),
    pendingMakers,
  };
}
export type IntentView = Awaited<ReturnType<typeof intentView>>;

export async function intentViewById(db: Queryable, sessionId: string) {
  return intentView(db, (await db.query<SessionRow>(`SELECT ${SESSION_COLUMNS} FROM checkout_sessions WHERE id = $1`, [sessionId])).rows[0]);
}

/**
 * Step 1 of a checkout (A01, DL-34). One short transaction stores the buyer's intent as `processing` with one child per
 * maker, each with a stable key. From this commit on, the buyer can find the checkout from any device, even if the
 * process stops before any maker is admitted. Same intent + same body replays; a different body is refused.
 */
export async function registerCheckout({ tx, actor, now }: TxContext, input: SubmitInput): Promise<CommandResult> {
  assertDistinctOffers(input); // R2: before any insert, so a repeated offer can never roll back a parent
  const market = await getMarket(tx, input.marketId);
  const bodyDigest = digest({ marketId: input.marketId, paymentMethodRef: input.paymentMethodRef ?? null, offers: input.offers });
  const known = await findIntent(tx, actor.personId, input.clientIntentId);
  if (known) {
    if (known.bodyDigest !== bodyDigest) throw err.conflict('intent_body_changed', { clientIntentId: known.clientIntentId });
    return { statusCode: 200, body: { clientIntentId: known.clientIntentId, sessionId: known.id } }; // recovery works even during a market pause
  }
  assertCheckoutOpen(market);
  const customer = await tx.query<{ defaultRef: string | null }>(`SELECT default_payment_method_ref AS "defaultRef" FROM payment_customers WHERE person_id = $1`, [actor.personId]);
  const paymentMethodRef = input.paymentMethodRef ?? customer.rows[0]?.defaultRef ?? null;
  if (!customer.rowCount || !paymentMethodRef) throw err.invalid('payment_method_required');

  // Only this buyer's offers in this market are read, so a foreign offer ID reveals nothing and never enters the fingerprint.
  const rows = new Map((await tx.query<OfferRow>(`${OFFER_SELECT} WHERE id = ANY($1::uuid[]) AND customer_id = $2 AND market_id = $3`,
    [input.offers.map((o) => o.offerId), actor.personId, market.id])).rows.map((r) => [r.id, r]));
  const fingerprint = basketFingerprint([...rows.values()].map((r) => ({ makerId: r.makerId, lines: r.terms.lines.map((l) => ({ listingVersionId: l.listingVersionId, quantity: l.quantity })) })));

  // A concurrent request for the same intent waits here for the first one, then replays it.
  const ins = await tx.query<{ id: string }>(
    `INSERT INTO checkout_sessions (customer_id, market_id, client_intent_id, body_digest, payment_method_ref, basket_fingerprint, status, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'processing', $7) ON CONFLICT (customer_id, client_intent_id) DO NOTHING RETURNING id`,
    [actor.personId, market.id, input.clientIntentId, bodyDigest, paymentMethodRef, fingerprint, now],
  );
  if (!ins.rowCount) {
    const winner = (await findIntent(tx, actor.personId, input.clientIntentId))!;
    if (winner.bodyDigest !== bodyDigest) throw err.conflict('intent_body_changed', { clientIntentId: winner.clientIntentId });
    return { statusCode: 200, body: { clientIntentId: winner.clientIntentId, sessionId: winner.id } };
  }
  const sessionId = ins.rows[0].id;
  const seen = new Set<string>();
  for (const ref of input.offers) {
    const row = rows.get(ref.offerId);
    let rejection: Record<string, unknown> | null = null;
    if (!row) rejection = { code: 'offer_not_found', offerId: ref.offerId };
    else if (row.digest !== ref.digest) rejection = { code: 'offer_digest_mismatch', offerId: ref.offerId };
    else if (seen.has(row.makerId)) rejection = { code: 'duplicate_maker', offerId: ref.offerId };
    if (row) seen.add(row.makerId);
    await tx.query(
      `INSERT INTO checkout_children (session_id, child_key, maker_id, offer_id, status, outcome, created_at, decided_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [sessionId, `${input.clientIntentId}:${ref.offerId}`, row?.makerId ?? null, row ? row.id : null,
        rejection ? 'rejected' : 'pending', rejection ? JSON.stringify(rejection) : null, now, rejection ? now : null],
    );
  }
  // Backstop: if this process stops before admitting every maker, the worker finishes the same children later.
  await enqueueJob(tx, { kind: 'checkout.admit', operationKey: `checkout.admit:${sessionId}`, payload: { sessionId }, dueAt: addMs(now, ORDER_POLICY.admitBackstopMs), now });
  return { statusCode: 202, body: { clientIntentId: input.clientIntentId, sessionId } };
}

async function rejectChild(tx: Tx, childId: string, outcome: Record<string, unknown>, now: Date) {
  await tx.query(`UPDATE checkout_children SET status = 'rejected', outcome = $2, decided_at = $3 WHERE id = $1`, [childId, JSON.stringify(outcome), now]);
}

/**
 * Step 2, one maker per transaction. R2: one admission decision, made only after every lock it depends on is held, in a
 * fixed order that every caller follows:
 *   1. the child, then its offer (FOR UPDATE): one admission per child, one use per offer;
 *   2. the stock rows of the offer's listings, in ID order (FOR UPDATE). This is where a last-unit race waits;
 *   3. the listings, in ID order, then the maker (FOR SHARE): a publish or a pickup change waits for this decision, or
 *      this decision sees it;
 *   4. the market (FOR SHARE): a pause waits for this decision, or this decision sees it;
 *   5. the clock, read once.
 * Only then are eligibility, the current version, the digest and the expiry checked, and stock reserved. Anything that
 * happened while this transaction waited (an offer expiring, a new allergen, a market pause) is therefore seen. The same
 * instant starts this maker's five-minute buffer. A savepoint keeps a failed admission from leaving partial writes.
 * Running it again is a no-op.
 */
export async function admitChild(tx: Tx, deps: Pick<Deps, 'clock'>, childId: string): Promise<void> {
  await tx.query(`SET LOCAL lock_timeout = '${ORDER_POLICY.admitLockTimeoutMs}ms'`); // a stuck lock leaves the child pending for the backstop
  const child = (await tx.query<{ id: string; sessionId: string; offerId: string; status: string }>(
    `SELECT id, session_id AS "sessionId", offer_id AS "offerId", status FROM checkout_children WHERE id = $1 FOR UPDATE`, [childId])).rows[0];
  if (!child || child.status !== 'pending') return;
  const session = (await tx.query<{ customerId: string; marketId: string }>(`SELECT customer_id AS "customerId", market_id AS "marketId" FROM checkout_sessions WHERE id = $1`, [child.sessionId])).rows[0];
  const row = (await tx.query<OfferRow>(`${OFFER_SELECT} WHERE id = $1 FOR UPDATE`, [child.offerId])).rows[0];
  const listingIds = [...new Set(row.terms.lines.map((l) => l.listingId))].sort();
  await tx.query(`SELECT id FROM stock_items WHERE listing_id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [listingIds]);
  await tx.query(`SELECT id FROM listings WHERE id = ANY($1::uuid[]) ORDER BY id FOR SHARE`, [listingIds]);
  await tx.query(`SELECT id FROM makers WHERE id = $1 FOR SHARE`, [row.makerId]);
  await tx.query(`SELECT id FROM markets WHERE id = $1 FOR SHARE`, [session.marketId]);
  const now = deps.clock.now(); // the single decision instant, after every lock
  const market = await getMarket(tx, session.marketId);
  if (!market.checkoutEnabled || market.state !== 'active') return rejectChild(tx, child.id, { code: 'market_paused' }, now);
  if (row.consumedSessionId && row.consumedSessionId !== child.sessionId) return rejectChild(tx, child.id, { code: 'offer_used', offerId: row.id }, now);
  let current;
  try { current = await repriceOffer(tx, market, row); } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    return rejectChild(tx, child.id, { code: error.code, ...error.details }, now);
  }
  const expired = !isOpen(now, row.expiresAt);
  const changes = termChanges(row.terms, current.terms);
  if (expired || digest(current.terms) !== row.digest) {
    // A07: changed terms are never admitted silently, even at the same total. An expired offer keeps its change reasons (R2).
    const offer = await createOffer(tx, { customerId: session.customerId, terms: current.terms, now, changes });
    return rejectChild(tx, child.id, { code: expired ? 'offer_expired' : 'offer_changed', previousTotalMinor: row.terms.totalMinor, changes, offer }, now);
  }
  await tx.query('SAVEPOINT admit');
  try {
    const made = await createSellerOrder(tx, {
      sessionId: child.sessionId, market, customerId: session.customerId, makerId: row.makerId, offer: { id: row.id, digest: row.digest },
      lines: current.lines, priced: current.priced, now,
    });
    await tx.query(`UPDATE checkout_offers SET consumed_session_id = $2 WHERE id = $1`, [row.id, child.sessionId]);
    await tx.query(`UPDATE checkout_children SET status = 'admitted', seller_order_id = $2, outcome = $3, decided_at = $4 WHERE id = $1`,
      [child.id, made.orderId, JSON.stringify({ totalMinor: made.totalMinor, bufferEndsAt: made.bufferEndsAt.toISOString() }), now]);
    await tx.query('RELEASE SAVEPOINT admit');
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    await tx.query('ROLLBACK TO SAVEPOINT admit');
    await rejectChild(tx, child.id, { code: error.code, ...error.details }, now);
  }
}

const RETRY_NOW = new Set(['40001', '40P01']); // serialization failure, deadlock: retry at once under the same child
const LEAVE_PENDING = new Set(['55P03']); // lock_timeout: leave the child pending; the backstop job tries again

/** Admits one maker, retrying a transient database conflict a few times. Returns false when the child is left pending. */
async function admitOne(deps: Pick<Deps, 'pool' | 'clock'>, childId: string): Promise<boolean> {
  for (let attempt = 1; ; attempt += 1) {
    try { await withTx(deps.pool, (tx) => admitChild(tx, deps, childId)); return true; } catch (error) {
      const code = (error as { code?: string }).code ?? '';
      if (LEAVE_PENDING.has(code)) return false;
      if (attempt >= 3 || !RETRY_NOW.has(code)) throw error;
    }
  }
}

/**
 * Admits every pending maker of a checkout, each in its own transaction and all at the same time, so one busy maker never
 * delays another. Marks the intent complete once no maker is pending. Returns how many makers are still pending.
 */
export async function admitCheckout(deps: Pick<Deps, 'pool' | 'clock'>, sessionId: string): Promise<number> {
  const pending = (await deps.pool.query<{ id: string }>(`SELECT id FROM checkout_children WHERE session_id = $1 AND status = 'pending' ORDER BY maker_id, id`, [sessionId])).rows;
  const outcomes = await Promise.allSettled(pending.map(({ id }) => admitOne(deps, id)));
  await deps.pool.query(
    `UPDATE checkout_sessions SET status = 'complete' WHERE id = $1 AND status = 'processing'
       AND NOT EXISTS (SELECT 1 FROM checkout_children WHERE session_id = $1 AND status = 'pending')`, [sessionId]);
  const failed = outcomes.find((o): o is PromiseRejectedResult => o.status === 'rejected');
  if (failed) throw failed.reason;
  return (await deps.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM checkout_children WHERE session_id = $1 AND status = 'pending'`, [sessionId])).rows[0].n;
}

/** Admissions still running after their HTTP reply was sent. Awaited on shutdown and by tests. */
const inFlight = new Set<Promise<unknown>>();
export async function settleAdmissions(): Promise<void> {
  while (inFlight.size) await Promise.allSettled([...inFlight]);
}

/**
 * R2: the POST waits for admission at most `ms`. Whatever is not finished by then keeps running in the background and
 * the buyer gets 202 with a lookup reference; the `checkout.admit` job is the backstop if this process stops. An error
 * after the intent committed never reaches the buyer as a failure: the intent exists and the response says `processing`.
 */
export async function admitWithin(deps: Pick<Deps, 'pool' | 'clock'>, sessionId: string, ms: number): Promise<void> {
  const run = admitCheckout(deps, sessionId).then(() => undefined, (error) => { console.error('checkout admission left for the backstop job', { sessionId, error }); });
  inFlight.add(run);
  void run.finally(() => inFlight.delete(run));
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([run, new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]);
  clearTimeout(timer);
}

export const handleCheckoutAdmit: JobHandler = async (job, deps) => {
  const left = await admitCheckout(deps, (job.payload as { sessionId: string }).sessionId);
  if (left > 0) throw new RetryLater(`${left} maker(s) still pending`, ORDER_POLICY.admitBackstopMs);
};

/** A01: the signed-in buyer's checkouts, newest first, including processing, mixed and wholly rejected ones. Cursor = "<createdAt ISO>|<sessionId>". */
export async function listIntents(db: Queryable, customerId: string, input: { cursor?: string; limit?: number }) {
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);
  const [at, id] = input.cursor ? input.cursor.split('|') : [null, null];
  const rows = (await db.query<SessionRow>(
    `SELECT ${SESSION_COLUMNS} FROM checkout_sessions
     WHERE customer_id = $1 AND ($2::timestamptz IS NULL OR (created_at, id) < ($2::timestamptz, $3::uuid))
     ORDER BY created_at DESC, id DESC LIMIT $4`, [customerId, at, id, limit + 1])).rows;
  const page = rows.slice(0, limit);
  const intents = [];
  for (const s of page) intents.push(await intentView(db, s));
  const last = page[page.length - 1];
  return { intents, nextCursor: rows.length > limit && last ? `${last.createdAt.toISOString()}|${last.id}` : null };
}

/**
 * DL-31, R2: the duplicate check is one indexed server lookup over the whole window, by server time, with no page limit.
 * Only checkouts that placed or may still place an order count: a checkout where every maker was rejected is not a purchase.
 */
export async function recentIntents(db: Queryable, customerId: string, fingerprint: string, now: Date) {
  const since = addMs(now, -ORDER_POLICY.duplicateWindowMs);
  const rows = (await db.query<SessionRow>(
    `SELECT ${SESSION_COLUMNS} FROM checkout_sessions s
     WHERE s.customer_id = $1 AND s.basket_fingerprint = $2 AND s.created_at > $3
       AND EXISTS (SELECT 1 FROM checkout_children c WHERE c.session_id = s.id AND c.status IN ('pending', 'admitted'))
     ORDER BY s.created_at DESC, s.id DESC LIMIT 5`, [customerId, fingerprint, since])).rows;
  const matches = [];
  for (const s of rows) matches.push(await intentView(db, s));
  return { matches, since, serverNow: now };
}

export async function getIntent(db: Queryable, customerId: string, clientIntentId: string) {
  const s = await findIntent(db, customerId, clientIntentId);
  if (!s) throw err.notFound('intent_not_found'); // the request never committed: resend the same body with the same key
  return intentView(db, s);
}
```

`apps/api/src/modules/orders/lifecycle.ts`:
```ts
import { addMs, isOpen } from '@sah/domain';
import { withTx } from '../../db/pool';
import type { TxContext } from '../../http/command';
import { ORDER_POLICY } from '../../policy';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { enqueueJob, RetryLater, type JobHandler } from '../../platform/jobs';
import { notify } from '../../platform/notifications';
import { appendOutbox } from '../../platform/outbox';
import { releaseReservations } from '../inventory/stock';
import { lockOrder, makerPersonId, updateOrder, type OrderRow } from './repo';

/** At the end of the buffer, route the request to the maker's manual queue (p.9 step 3). */
export const handleReleaseBuffer: JobHandler = async (job, deps) => {
  const { orderId } = job.payload as { orderId: string };
  await withTx(deps.pool, async (tx) => {
    const order = await lockOrder(tx, orderId);
    const now = deps.clock.now(); // A03: read the clock after the lock, never before waiting for it
    if (order.status !== 'held') return;
    if (isOpen(now, order.bufferEndsAt)) throw new RetryLater('buffer still open', order.bufferEndsAt.getTime() - now.getTime());
    const deadline = addMs(now, ORDER_POLICY.readyManualResponseMs);
    const updated = await updateOrder(tx, orderId, { status: 'maker_pending', response_deadline_at: deadline });
    await notify(tx, { recipientId: await makerPersonId(tx, order.makerId), eventKey: `order.request_released:${orderId}`, kind: 'order.request_released', payload: { orderId, responseDeadlineAt: deadline.toISOString() }, now });
    await enqueueJob(tx, { kind: 'order.response_expiry', operationKey: `order.response_expiry:${orderId}`, payload: { orderId }, dueAt: deadline, now });
    await appendOutbox(tx, { eventType: 'order.released_to_maker', aggregateType: 'seller_order', aggregateId: orderId, aggregateVersion: updated.version, marketId: order.marketId, payload: { responseDeadlineAt: deadline.toISOString() }, occurredAt: now });
  });
};

export async function releaseAndClose(ctx: Pick<TxContext, 'tx' | 'now'>, order: OrderRow, input: { status: 'canceled' | 'declined' | 'expired'; reason: string; actorId: string | null }): Promise<OrderRow> {
  await releaseReservations(ctx.tx, { sellerOrderId: order.id, reason: input.reason, now: ctx.now });
  const updated = await updateOrder(ctx.tx, order.id, { status: input.status, cancel_reason: input.reason, terminal_at: ctx.now });
  await appendOutbox(ctx.tx, { eventType: `order.${input.status}`, aggregateType: 'seller_order', aggregateId: order.id, aggregateVersion: updated.version, marketId: order.marketId, payload: { reason: input.reason }, occurredAt: ctx.now });
  await recordAudit(ctx.tx, { actorId: input.actorId, action: `order.${input.status}`, subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId, reason: input.reason, at: ctx.now });
  return updated;
}

/** Free until confirmation (p.9, p.14). A cancel during an in-flight payment becomes "cancellation requested" (p.10). */
export async function cancelByCustomer(ctx: TxContext, input: { orderId: string; expectedVersion: number }): Promise<OrderRow> {
  const { tx, actor, now } = ctx;
  const order = await lockOrder(tx, input.orderId);
  if (order.customerId !== actor.personId) throw err.notFound('order_not_found');
  if (order.status === 'canceled') return order;
  if (order.version !== input.expectedVersion) throw err.conflict('stale_version', { version: order.version });
  if (order.status === 'held' || order.status === 'maker_pending' || (order.status === 'accepted' && order.paymentStatus === 'definite_failure')) {
    const updated = await releaseAndClose(ctx, order, { status: 'canceled', reason: 'customer_free_cancel', actorId: actor.personId });
    if (order.status !== 'held') {
      await notify(tx, { recipientId: await makerPersonId(tx, order.makerId), eventKey: `order.canceled_by_customer:${order.id}`, kind: 'order.canceled_by_customer', payload: { orderId: order.id }, now });
    }
    return updated;
  }
  if (order.status === 'accepted') {
    if (order.cancelRequestedAt) return order;
    const updated = await updateOrder(tx, order.id, { cancel_requested_at: now });
    await recordAudit(tx, { actorId: actor.personId, action: 'order.cancel_requested', subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId, at: now });
    return updated;
  }
  if (order.status === 'confirmed' || order.status === 'completed') throw err.conflict('post_confirmation_cancel_not_enabled'); // DL-15, Plan 03
  throw err.conflict('order_closed', { status: order.status });
}
```

- [ ] **Step 6: Implement routes, payment setup and registration**

`apps/api/src/modules/orders/routes.ts`:
```ts
import { z } from 'zod';
import { command, executeCommand, ok, query } from '../../http/command';
import type { RouteModule } from '../../routes';
import { withTx } from '../../db/pool';
import { ORDER_POLICY } from '../../policy';
import { admitWithin, getIntent, intentViewById, listIntents, PreviewBody, previewCheckout, recentIntents, registerCheckout, settleAdmissions, SubmitBody } from './checkout';
import { cancelByCustomer } from './lifecycle';
import { getOrder, resolveViewer } from './repo';
import { orderView } from './view';

const Version = z.object({ expectedVersion: z.number().int().positive() });

export const orderRoutes: RouteModule = (app, deps) => {
  app.post('/v1/checkout/preview', command(deps, 'checkout.preview', PreviewBody, async (ctx, { body }) => ok(await previewCheckout(ctx, body))));
  app.addHook('onClose', async () => { await settleAdmissions(); }); // finish background admissions before shutdown
  // A01, DL-34: register the intent (idempotent, one transaction), then admit each maker in its own transaction.
  // R2: the buyer waits at most ORDER_POLICY.inlineAdmissionMs. A slower maker finishes in the background and the reply
  // is 202 with a lookup reference. A replay or a resend under a new key resumes any maker still pending.
  app.post('/v1/checkouts', async (req, reply) => {
    const registered = await executeCommand(deps, req, 'checkout.submit', SubmitBody, (ctx, { body }) => registerCheckout(ctx, body));
    const { sessionId, clientIntentId } = registered.body as { sessionId: string; clientIntentId: string };
    await admitWithin(deps, sessionId, ORDER_POLICY.inlineAdmissionMs); // never throws: the intent is committed
    const view = await withTx(deps.pool, (tx) => intentViewById(tx, sessionId));
    const lookup = `/v1/checkout-intents/${clientIntentId}`;
    const status = view.status === 'processing' ? 202 : view.orders.length ? 201 : 409;
    const body = status === 409 ? { error: { code: 'checkout_rejected', messageKey: 'errors.checkout_rejected', ...view, lookup } } : { ...view, lookup };
    return reply.code(status).header('idempotent-replayed', String(registered.replayed)).header('location', lookup).send(body);
  });

  app.get('/v1/checkout-intents', query(deps, async ({ tx, actor, now }, { query: q }) => {
    const page = z.object({ cursor: z.string().max(80).optional(), limit: z.coerce.number().int().min(1).max(50).optional() }).parse(q);
    // serverNow lets a client judge "the last 30 minutes" by the server clock, not its own (DL-31).
    return { ...(await listIntents(tx, actor.personId, page)), serverNow: now };
  }));
  // Registered before the :clientIntentId route; Fastify matches the static segment first.
  app.get('/v1/checkout-intents/recent', query(deps, async ({ tx, actor, now }, { query: q }) => {
    const { fingerprint } = z.object({ fingerprint: z.string().min(1).max(4000) }).parse(q);
    return recentIntents(tx, actor.personId, fingerprint, now);
  }));
  app.get('/v1/checkout-intents/:clientIntentId', query(deps, async ({ tx, actor }, { params }) =>
    getIntent(tx, actor.personId, z.string().uuid().parse(params.clientIntentId))));

  app.get('/v1/orders', query(deps, async ({ tx, actor, now }) => {
    const ids = await tx.query<{ id: string }>(`SELECT id FROM seller_orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 50`, [actor.personId]);
    const orders = [];
    for (const { id } of ids.rows) orders.push(await orderView(tx, await getOrder(tx, id), 'customer', now));
    return { orders };
  }));

  app.get('/v1/orders/:orderId', query(deps, async ({ tx, actor, now }, { params }) => {
    const order = await getOrder(tx, params.orderId);
    return orderView(tx, order, await resolveViewer(tx, order, actor), now);
  }));

  app.post('/v1/orders/:orderId/cancel', command(deps, 'order.cancel', Version, async (ctx, { params, body }) => {
    const order = await cancelByCustomer(ctx, { orderId: params.orderId, expectedVersion: body.expectedVersion });
    return ok(await orderView(ctx.tx, order, 'customer', ctx.now));
  }));
};
```

`apps/api/src/modules/payments/routes.ts`:
```ts
import { z } from 'zod';
import { requirePerson } from '../../http/command';
import { err } from '../../platform/errors';
import type { RouteModule } from '../../routes';

export const paymentRoutes: RouteModule = async (app, deps) => {
  // Provider calls happen outside any transaction. A repeated setup reuses the stored provider customer.
  app.post('/v1/payment-methods/setup', async (req) => {
    const personId = requirePerson(req);
    const person = (await deps.pool.query<{ email: string }>(`SELECT email FROM persons WHERE id = $1`, [personId])).rows[0];
    if (!person) throw err.unauthenticated();
    const existing = (await deps.pool.query<{ customerRef: string }>(`SELECT customer_ref AS "customerRef" FROM payment_customers WHERE person_id = $1`, [personId])).rows[0];
    const setup = await deps.payments.createPaymentSetup(existing?.customerRef ?? null, person.email);
    await deps.pool.query(
      `INSERT INTO payment_customers (person_id, provider, customer_ref, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (person_id) DO NOTHING`,
      [personId, deps.payments.name, setup.customerRef, deps.clock.now()],
    );
    return { provider: deps.payments.name, ...setup };
  });

  app.post('/v1/payment-methods/complete', async (req) => {
    const personId = requirePerson(req);
    const { setupId } = z.object({ setupId: z.string().min(3) }).parse(req.body);
    const customer = (await deps.pool.query<{ customerRef: string }>(`SELECT customer_ref AS "customerRef" FROM payment_customers WHERE person_id = $1`, [personId])).rows[0];
    if (!customer) throw err.conflict('payment_setup_not_started');
    const { paymentMethodRef } = await deps.payments.completePaymentSetup(setupId, customer.customerRef);
    await deps.pool.query(`UPDATE payment_customers SET default_payment_method_ref = $2 WHERE person_id = $1`, [personId, paymentMethodRef]);
    return { paymentMethodRef };
  });
};
```

Modify `apps/api/src/routes.ts`. Add the imports:
```ts
import { paymentRoutes } from './modules/payments/routes';
import { orderRoutes } from './modules/orders/routes';
```
and append `paymentRoutes,` and `orderRoutes,` to `routeModules` after `inventoryRoutes,`.

Modify `apps/api/src/jobs/registry.ts`:
```ts
import type { JobHandler } from '../platform/jobs';
import { handleCheckoutAdmit } from '../modules/orders/checkout';
import { handleReleaseBuffer } from '../modules/orders/lifecycle';

/** Job kind -> handler. Each module task adds its entries here. */
export const jobHandlers: Record<string, JobHandler> = {
  'order.release_buffer': handleReleaseBuffer,
  'checkout.admit': handleCheckoutAdmit,
};
```

- [ ] **Step 7: Run tests to verify they pass**

Run: `npx vitest run test/checkout.test.ts`
Expected: PASS, 30 tests. Then `npm test -w @sah/api` → all green.

- [ ] **Step 8: Commit**

```bash
git add -A
git commit -m "feat(orders): checkout preview with per-maker offers, durable buyer intents, five-minute buffer and free cancellation"
```

---

### Task 9: Maker queue, accept, decline and response expiry (T07 server)

**Files:**
- Create: `apps/api/src/modules/orders/maker-actions.ts`
- Modify: `apps/api/src/modules/orders/routes.ts` (add maker queue, accept, decline, operations routes)
- Modify: `apps/api/src/jobs/registry.ts` (add `order.response_expiry`)
- Modify: `apps/api/src/sandbox/driver.ts` (append `releaseToMaker`, `accept`)
- Test: `apps/api/test/maker-queue.test.ts`

**Interfaces:**
- Consumes: `lockOrder`, `updateOrder`, `releaseAndClose`, `orderView` (Task 8), `requireOwnMaker` (Task 6), `createOperation`, `getOperationFor` (Task 4).
- Produces:
  - `acceptOrder(ctx, {orderId, expectedVersion}) → { order: OrderRow; operationId: string }`. Enqueues job `payment.start` with operation key `payment.start:{orderId}:1` and payload `{ orderId, attemptNo: 1, operationId, predecessorId: null }`. Task 11 implements its handler.
  - `declineOrder(ctx, {orderId, expectedVersion, reason}) → OrderRow`
  - `listMakerQueue(db, makerId, now)` → maker views (never `held`)
  - Job `order.response_expiry` (`handleResponseExpiry`)
  - Routes: `GET /v1/maker/orders`, `POST /v1/orders/:id/accept` (202 `{ operationId, operationUrl, order }`), `POST /v1/orders/:id/decline`, `GET /v1/operations/:id`
  - Driver: `releaseToMaker(sb)` (advance 5 min + drain), `accept(sb, makerPersonId, orderId)`

- [ ] **Step 1: Write the failing test**

Append to `apps/api/src/sandbox/driver.ts`:
```ts
export async function releaseToMaker(sb: Sandbox): Promise<void> {
  sb.clock.advance(5 * 60_000);
  await drain(sb);
}

export async function accept(sb: Sandbox, makerPersonId: string, orderId: string) {
  const view = await getOrderAs(sb, makerPersonId, orderId);
  return api(sb, makerPersonId, 'POST', `/v1/orders/${orderId}/accept`, { expectedVersion: view.body.version });
}
```

`apps/api/test/maker-queue.test.ts`:
```ts
import { beforeEach, describe, expect, it } from 'vitest';
import { getAvailability } from '../src/modules/inventory/stock';
import { jobHandlers } from '../src/jobs/registry';
import { accept, api, checkout, checkoutOne, drain, getOrderAs, releaseToMaker, setupPayment, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../src/sandbox/seed';
import { freshWorld } from './helpers/sandbox';

let sb: Sandbox;
const P = SANDBOX_IDS.people;
const C = CATALOG_IDS;
const brownies = { makerId: C.makers.a, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };

beforeEach(async () => {
  ({ sb } = await freshWorld({ clockIso: '2026-12-07T15:00:00.000Z' }));
  await setupPayment(sb, P.buyer1);
});

describe('maker queue', () => {
  it('is empty during the buffer and shows the request after release', async () => {
    await checkoutOne(sb, P.buyer1, brownies);
    sb.clock.set('2026-12-07T15:04:59.000Z');
    await drain(sb);
    expect((await api(sb, P.makerA, 'GET', '/v1/maker/orders')).body.orders).toEqual([]);
    sb.clock.set('2026-12-07T15:05:00.000Z');
    await drain(sb);
    const queue = (await api(sb, P.makerA, 'GET', '/v1/maker/orders')).body.orders;
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ status: 'maker_pending', nextActions: ['accept', 'decline'], totals: { makerPayableMinor: 1680 } });
  });

  it('accepts once, starts full payment as an operation, and rejects stale or foreign accepts', async () => {
    const id = (await checkoutOne(sb, P.buyer1, brownies)).body.orders[0].sellerOrderId;
    await releaseToMaker(sb);
    expect((await api(sb, P.makerB, 'POST', `/v1/orders/${id}/accept`, { expectedVersion: 2 })).status).toBe(404);
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${id}/accept`, { expectedVersion: 1 })).status).toBe(409);
    const res = await accept(sb, P.makerA, id);
    expect(res.status).toBe(202);
    expect(res.body.order).toMatchObject({ status: 'accepted', paymentStatus: 'processing' });
    expect(res.body.operationUrl).toBe(`/v1/operations/${res.body.operationId}`);
    const job = await sb.deps.pool.query(`SELECT kind, payload FROM jobs WHERE operation_key = $1`, [`payment.start:${id}:1`]);
    expect(job.rows[0]).toMatchObject({ kind: 'payment.start', payload: { orderId: id, attemptNo: 1, operationId: res.body.operationId } });
    expect((await api(sb, P.buyer1, 'GET', res.body.operationUrl)).body.status).toBe('pending');
    expect((await api(sb, P.buyer2, 'GET', res.body.operationUrl)).status).toBe(404);
  });

  it('enforces now < response deadline', async () => {
    const id = (await checkoutOne(sb, P.buyer1, brownies)).body.orders[0].sellerOrderId;
    await releaseToMaker(sb);
    sb.clock.set('2026-12-07T15:35:00.000Z');
    const late = await accept(sb, P.makerA, id);
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('response_window_closed');
    sb.clock.set('2026-12-07T15:34:59.999Z');
    expect((await accept(sb, P.makerA, id)).status).toBe(202);
  });

  it('releases the hold on decline and on response expiry', async () => {
    const a = (await checkoutOne(sb, P.buyer1, brownies)).body.orders[0].sellerOrderId;
    await releaseToMaker(sb);
    const v = (await getOrderAs(sb, P.makerA, a)).body.version;
    const declined = await api(sb, P.makerA, 'POST', `/v1/orders/${a}/decline`, { expectedVersion: v, reason: 'oven broke' });
    expect(declined.body.status).toBe('declined');
    expect((await getAvailability(sb.deps.pool, C.listings.brownies)).available).toBe(1);

    const b = (await checkoutOne(sb, P.buyer1, brownies)).body.orders[0].sellerOrderId;
    await releaseToMaker(sb);
    sb.clock.advance(30 * 60_000);
    await drain(sb);
    expect((await getOrderAs(sb, P.buyer1, b)).body.status).toBe('expired');
    expect((await getAvailability(sb.deps.pool, C.listings.brownies)).available).toBe(1);
    const kinds = (await sb.deps.pool.query(`SELECT kind FROM notifications WHERE recipient_id = $1 ORDER BY created_at`, [P.buyer1])).rows.map((r) => r.kind);
    expect(kinds).toContain('order.declined');
    expect(kinds).toContain('order.expired');
  });

  it('keeps each seller outcome separate in a two-maker basket', async () => {
    const res = await checkout(sb, P.buyer1, { sellers: [
      { makerId: C.makers.a, expectedTotalMinor: 1908, lines: [{ listingVersionId: C.versions.maamoul, quantity: 1 }] },
      { makerId: C.makers.b, expectedTotalMinor: 1590, lines: [{ listingVersionId: C.versions.ghorayeba, quantity: 1 }] },
    ] });
    const [a, b] = res.body.orders.map((o: { sellerOrderId: string }) => o.sellerOrderId);
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, a)).status).toBe(202);
    const vb = (await getOrderAs(sb, P.makerB, b)).body.version;
    await api(sb, P.makerB, 'POST', `/v1/orders/${b}/decline`, { expectedVersion: vb, reason: 'sold out offline' });
    expect((await getOrderAs(sb, P.buyer1, a)).body).toMatchObject({ status: 'accepted', totals: { totalMinor: 1908 } });
    expect((await getOrderAs(sb, P.buyer1, b)).body.status).toBe('declined');
    expect((await getAvailability(sb.deps.pool, C.listings.ghorayeba)).available).toBe(3);
    expect((await getAvailability(sb.deps.pool, C.listings.maamoul)).available).toBe(4);
  });

  it('sends one maker alert even if the release job replays', async () => {
    const id = (await checkoutOne(sb, P.buyer1, brownies)).body.orders[0].sellerOrderId;
    await releaseToMaker(sb);
    await jobHandlers['order.release_buffer']({ id: 'r', kind: 'order.release_buffer', operationKey: 'r', payload: { orderId: id }, attempts: 1, maxAttempts: 1, dueAt: sb.clock.now() }, sb.deps);
    const n = await sb.deps.pool.query(`SELECT count(*) AS n FROM notifications WHERE recipient_id = $1 AND kind = 'order.request_released'`, [P.makerA]);
    expect(n.rows[0].n).toBe(1);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/maker-queue.test.ts`
Expected: FAIL, `/v1/maker/orders` returns 404 and `order.response_expiry` has no handler.

- [ ] **Step 3: Implement maker actions**

`apps/api/src/modules/orders/maker-actions.ts`:
```ts
import { isOpen } from '@sah/domain';
import { withTx, type Queryable } from '../../db/pool';
import type { TxContext } from '../../http/command';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { enqueueJob, RetryLater, type JobHandler } from '../../platform/jobs';
import { notify } from '../../platform/notifications';
import { createOperation } from '../../platform/operations';
import { appendOutbox } from '../../platform/outbox';
import { requireOwnMaker } from '../catalog/makers';
import { releaseAndClose } from './lifecycle';
import { getOrder, lockOrder, updateOrder, type OrderRow } from './repo';
import { orderView } from './view';

async function lockMakerOrder(ctx: TxContext, orderId: string, expectedVersion: number): Promise<{ order: OrderRow; makerPerson: string }> {
  const maker = await requireOwnMaker(ctx.tx, ctx.actor);
  const order = await lockOrder(ctx.tx, orderId);
  if (order.makerId !== maker.id || order.status === 'held') throw err.notFound('order_not_found');
  if (order.version !== expectedVersion) throw err.conflict('stale_version', { version: order.version });
  if (order.status !== 'maker_pending') throw err.conflict('not_pending', { status: order.status });
  return { order, makerPerson: maker.personId };
}

/** Acceptance triggers one full payment (p.9 step 4). The charge itself runs in the payment.start job, outside this transaction. */
export async function acceptOrder(ctx: TxContext, input: { orderId: string; expectedVersion: number }): Promise<{ order: OrderRow; operationId: string }> {
  const { tx } = ctx;
  const { order, makerPerson } = await lockMakerOrder(ctx, input.orderId, input.expectedVersion);
  const now = ctx.deps.clock.now(); // A03/A09: the reply deadline is judged by the time read after the lock
  if (!order.responseDeadlineAt || !isOpen(now, order.responseDeadlineAt)) throw err.conflict('response_window_closed');
  const operationId = await createOperation(tx, { kind: 'order.payment', subjectId: order.id, visibleTo: [order.customerId, makerPerson], now });
  const updated = await updateOrder(tx, order.id, { status: 'accepted', payment_status: 'processing', accepted_at: now, payment_operation_id: operationId });
  await enqueueJob(tx, { kind: 'payment.start', operationKey: `payment.start:${order.id}:1`, payload: { orderId: order.id, attemptNo: 1, operationId, predecessorId: null }, dueAt: now, now });
  await notify(tx, { recipientId: order.customerId, eventKey: `order.accepted:${order.id}`, kind: 'order.accepted', payload: { orderId: order.id }, now });
  await appendOutbox(tx, { eventType: 'order.accepted', aggregateType: 'seller_order', aggregateId: order.id, aggregateVersion: updated.version, marketId: order.marketId, payload: { operationId }, occurredAt: now });
  await recordAudit(tx, { actorId: ctx.actor.personId, action: 'order.accepted', subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId, at: now });
  return { order: updated, operationId };
}

export async function declineOrder(ctx: TxContext, input: { orderId: string; expectedVersion: number; reason: string }): Promise<OrderRow> {
  const { order } = await lockMakerOrder(ctx, input.orderId, input.expectedVersion);
  const updated = await releaseAndClose(ctx, order, { status: 'declined', reason: input.reason, actorId: ctx.actor.personId });
  await notify(ctx.tx, { recipientId: order.customerId, eventKey: `order.declined:${order.id}`, kind: 'order.declined', payload: { orderId: order.id }, now: ctx.now });
  return updated;
}

export const handleResponseExpiry: JobHandler = async (job, deps) => {
  const { orderId } = job.payload as { orderId: string };
  await withTx(deps.pool, async (tx) => {
    const order = await lockOrder(tx, orderId);
    const now = deps.clock.now(); // A03: after the lock
    if (order.status !== 'maker_pending' || !order.responseDeadlineAt) return;
    if (isOpen(now, order.responseDeadlineAt)) throw new RetryLater('response window still open', order.responseDeadlineAt.getTime() - now.getTime());
    await releaseAndClose({ tx, now }, order, { status: 'expired', reason: 'maker_response_expired', actorId: null });
    await notify(tx, { recipientId: order.customerId, eventKey: `order.expired:${order.id}`, kind: 'order.expired', payload: { orderId: order.id }, now });
  });
};

export async function listMakerQueue(db: Queryable, makerId: string, now: Date) {
  const ids = await db.query<{ id: string }>(
    `SELECT id FROM seller_orders WHERE maker_id = $1 AND status <> 'held'
     ORDER BY CASE status WHEN 'maker_pending' THEN 0 WHEN 'confirmed' THEN 1 WHEN 'accepted' THEN 2 ELSE 3 END, response_deadline_at NULLS LAST, created_at DESC LIMIT 100`,
    [makerId],
  );
  const orders = [];
  for (const { id } of ids.rows) orders.push(await orderView(db, await getOrder(db, id), 'maker', now));
  return orders;
}
```

- [ ] **Step 4: Add the routes and job registration**

Modify `apps/api/src/modules/orders/routes.ts`. Add these imports:
```ts
import { accepted } from '../../http/command';
import { getOperationFor } from '../../platform/operations';
import { requireOwnMaker } from '../catalog/makers';
import { acceptOrder, declineOrder, listMakerQueue } from './maker-actions';
```
and append inside `orderRoutes` (before the closing `};`):
```ts
  app.get('/v1/maker/orders', query(deps, async ({ tx, actor, now }) => {
    const maker = await requireOwnMaker(tx, actor);
    return { orders: await listMakerQueue(tx, maker.id, now) };
  }));

  app.post('/v1/orders/:orderId/accept', command(deps, 'order.accept', Version, async (ctx, { params, body }) => {
    const { order, operationId } = await acceptOrder(ctx, { orderId: params.orderId, expectedVersion: body.expectedVersion });
    return accepted({ operationId, operationUrl: `/v1/operations/${operationId}`, order: await orderView(ctx.tx, order, 'maker', ctx.now) });
  }));

  app.post('/v1/orders/:orderId/decline', command(deps, 'order.decline', Version.extend({ reason: z.string().min(1).max(300) }), async (ctx, { params, body }) => {
    const order = await declineOrder(ctx, { orderId: params.orderId, expectedVersion: body.expectedVersion, reason: body.reason });
    return ok(await orderView(ctx.tx, order, 'maker', ctx.now));
  }));

  app.get('/v1/operations/:operationId', query(deps, async ({ tx, actor }, { params }) => getOperationFor(tx, params.operationId, actor.personId)));
```

Modify `apps/api/src/jobs/registry.ts`. Add `import { handleResponseExpiry } from '../modules/orders/maker-actions';` and the entry `'order.response_expiry': handleResponseExpiry,`.

- [ ] **Step 5: Run test to verify it passes**

Run: `npx vitest run test/maker-queue.test.ts`
Expected: PASS, 6 tests. Then `npm test -w @sah/api` → all green.

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat(orders): maker queue, acceptance with payment operation, decline and response expiry"
```

---

### Task 10: Append-only ledger, maker payables and statement (T12)

**Files:**
- Create: `apps/api/src/db/migrations/007_ledger.sql`
- Create: `apps/api/src/modules/ledger/journals.ts`, `postings.ts`, `payables.ts`, `statement.ts`, `routes.ts`
- Modify: `apps/api/src/routes.ts` (append `ledgerRoutes`)
- Test: `apps/api/test/ledger.test.ts`

**Interfaces:**
- Consumes: `OrderRow`, `getOrder` (Task 8).
- Produces:
  - `ACCOUNTS` (`processorClearing`, `makerPayable`, `refundObligation`, `commissionRevenue`, `serviceFeeRevenue`, `taxPayable`, `processingExpense`, `makerCostRecovery`, `platformRemedyExpense`)
  - `postJournal(tx, {economicEventKey, kind, sellerOrderId, currency, memo?, providerRef?, postings: {account; ownerId?; amountMinor}[], now}) → { journalId; created }`. Sum must be zero. Positive = debit, negative = credit.
  - `accountBalance(db, account, ownerId?) → number`
  - `postCaptureJournal(tx, {order, attemptId, providerRef, now})`, `postReturnableCaptureJournal(tx, {order, attemptId, providerRef, now})`, `postProcessingFee(tx, {order, attemptId, feeMinor, now})`, `postRefundSettlement(tx, {refundId, sellerOrderId, currency, amountMinor, providerRef, now})`
  - `createPendingPayable(tx, {order, now})`, `markPayableEarned(tx, {sellerOrderId, now}) → boolean`, `reversePayable(tx, {sellerOrderId, now}) → boolean`
  - `getMakerStatement(db, makerId)`; route `GET /v1/maker/statement`

- [ ] **Step 1: Write the migration**

`apps/api/src/db/migrations/007_ledger.sql`:
```sql
CREATE TABLE journals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  economic_event_key text NOT NULL UNIQUE,
  kind text NOT NULL,
  seller_order_id uuid REFERENCES seller_orders(id),
  currency char(3) NOT NULL,
  memo text,
  provider_ref text,
  posted_at timestamptz NOT NULL
);

CREATE TABLE postings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  journal_id uuid NOT NULL REFERENCES journals(id),
  account text NOT NULL,
  owner_id uuid,
  amount_minor bigint NOT NULL CHECK (amount_minor <> 0),
  currency char(3) NOT NULL
);
CREATE INDEX postings_account ON postings (account, owner_id);
CREATE INDEX postings_journal ON postings (journal_id);

-- Every journal balances per currency at commit time (defense in depth behind postJournal's own check).
CREATE FUNCTION assert_journal_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE bad record;
BEGIN
  SELECT currency, sum(amount_minor) AS total INTO bad FROM postings WHERE journal_id = NEW.journal_id GROUP BY currency HAVING sum(amount_minor) <> 0 LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'journal % is unbalanced in % by %', NEW.journal_id, bad.currency, bad.total;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER postings_balanced AFTER INSERT ON postings DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION assert_journal_balanced();
CREATE TRIGGER journals_append_only BEFORE UPDATE OR DELETE ON journals FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER postings_append_only BEFORE UPDATE OR DELETE ON postings FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE payables (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_order_id uuid NOT NULL UNIQUE REFERENCES seller_orders(id),
  maker_id uuid NOT NULL REFERENCES makers(id),
  currency char(3) NOT NULL,
  amount_minor int NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'earned', 'reversed')),
  created_at timestamptz NOT NULL,
  earned_at timestamptz,
  eligible_at timestamptz,
  reversed_at timestamptz
);

CREATE TABLE maker_adjustments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  adjustment_key text NOT NULL UNIQUE,
  maker_id uuid NOT NULL REFERENCES makers(id),
  seller_order_id uuid REFERENCES seller_orders(id),
  currency char(3) NOT NULL,
  amount_minor int NOT NULL,
  reason text NOT NULL,
  journal_id uuid REFERENCES journals(id),
  created_at timestamptz NOT NULL
);
```

- [ ] **Step 2: Write the failing test**

`apps/api/test/ledger.test.ts`:
```ts
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { withTx } from '../src/db/pool';
import { ACCOUNTS, accountBalance, postJournal } from '../src/modules/ledger/journals';
import { postCaptureJournal, postProcessingFee } from '../src/modules/ledger/postings';
import { createPendingPayable, markPayableEarned } from '../src/modules/ledger/payables';
import { getOrder } from '../src/modules/orders/repo';
import { api, checkoutOne, setupPayment, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../src/sandbox/seed';
import { freshWorld } from './helpers/sandbox';

let sb: Sandbox;
let orderId: string;
const P = SANDBOX_IDS.people;
const C = CATALOG_IDS;

beforeEach(async () => {
  ({ sb } = await freshWorld());
  await setupPayment(sb, P.buyer1);
  orderId = (await checkoutOne(sb, P.buyer1, { makerId: C.makers.a, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 })).body.orders[0].sellerOrderId;
});

describe('journals', () => {
  it('posts the T12 capture: $21.20 clearing = $16.80 maker + $3.20 commission + $1.20 service fee', async () => {
    const attemptId = randomUUID();
    await withTx(sb.deps.pool, async (tx) => postCaptureJournal(tx, { order: await getOrder(tx, orderId), attemptId, providerRef: 'pi_fake_1', now: sb.clock.now() }));
    const db = sb.deps.pool;
    expect(await accountBalance(db, ACCOUNTS.processorClearing)).toBe(2120);
    expect(await accountBalance(db, ACCOUNTS.makerPayable, C.makers.a)).toBe(-1680);
    expect(await accountBalance(db, ACCOUNTS.commissionRevenue)).toBe(-320);
    expect(await accountBalance(db, ACCOUNTS.serviceFeeRevenue)).toBe(-120);
    await withTx(sb.deps.pool, async (tx) => postProcessingFee(tx, { order: await getOrder(tx, orderId), attemptId, feeMinor: 91, now: sb.clock.now() }));
    expect(await accountBalance(db, ACCOUNTS.processingExpense)).toBe(91);
    expect(await accountBalance(db, ACCOUNTS.processorClearing)).toBe(2029);
  });

  it('posts once per economic event key', async () => {
    const input = { economicEventKey: 'test:once', kind: 'test', sellerOrderId: orderId, currency: 'USD', postings: [{ account: 'a', amountMinor: 5 }, { account: 'b', amountMinor: -5 }], now: sb.clock.now() };
    const first = await withTx(sb.deps.pool, (tx) => postJournal(tx, input));
    const second = await withTx(sb.deps.pool, (tx) => postJournal(tx, input));
    expect(first.created).toBe(true);
    expect(second).toEqual({ journalId: first.journalId, created: false });
    expect((await sb.deps.pool.query(`SELECT count(*) AS n FROM postings`)).rows[0].n).toBe(2);
  });

  it('rejects unbalanced journals in code and in the database', async () => {
    await expect(withTx(sb.deps.pool, (tx) => postJournal(tx, { economicEventKey: 'bad', kind: 'test', sellerOrderId: null, currency: 'USD', postings: [{ account: 'a', amountMinor: 5 }, { account: 'b', amountMinor: -4 }], now: sb.clock.now() }))).rejects.toThrow(/balance/);
    await expect(withTx(sb.deps.pool, async (tx) => {
      const j = await tx.query(`INSERT INTO journals (economic_event_key, kind, currency, posted_at) VALUES ('raw', 'test', 'USD', now()) RETURNING id`);
      await tx.query(`INSERT INTO postings (journal_id, account, amount_minor, currency) VALUES ($1, 'a', 7, 'USD')`, [j.rows[0].id]);
    })).rejects.toThrow(/unbalanced/);
  });

  it('keeps postings append-only', async () => {
    await withTx(sb.deps.pool, (tx) => postJournal(tx, { economicEventKey: 'ok', kind: 'test', sellerOrderId: null, currency: 'USD', postings: [{ account: 'a', amountMinor: 1 }, { account: 'b', amountMinor: -1 }], now: sb.clock.now() }));
    await expect(sb.deps.pool.query(`UPDATE postings SET amount_minor = 2`)).rejects.toThrow(/append-only/);
  });
});

describe('payables and statement', () => {
  it('creates one pending payable, earns it once with a 48 h eligibility clock, and shows it only to its maker', async () => {
    await withTx(sb.deps.pool, async (tx) => {
      const order = await getOrder(tx, orderId);
      await postCaptureJournal(tx, { order, attemptId: randomUUID(), providerRef: 'pi_fake_7', now: sb.clock.now() });
      await createPendingPayable(tx, { order, now: sb.clock.now() });
      await createPendingPayable(tx, { order, now: sb.clock.now() });
    });
    expect(await withTx(sb.deps.pool, (tx) => markPayableEarned(tx, { sellerOrderId: orderId, now: sb.clock.now() }))).toBe(true);
    expect(await withTx(sb.deps.pool, (tx) => markPayableEarned(tx, { sellerOrderId: orderId, now: sb.clock.now() }))).toBe(false);
    const statement = await api(sb, P.makerA, 'GET', '/v1/maker/statement');
    expect(statement.body.lines).toHaveLength(1);
    expect(statement.body.lines[0]).toMatchObject({
      sellerOrderId: orderId, productNetMinor: 2000, commissionMinor: 320, makerPayableMinor: 1680, payableStatus: 'earned',
      earningReason: 'verified_handoff', providerRef: 'pi_fake_7', eligibleAt: '2026-12-09T15:00:00.000Z',
    });
    expect(statement.body.totals).toMatchObject({ earnedMinor: 1680, pendingMinor: 0, ledgerOwedToMakerMinor: 1680 });
    expect((await api(sb, P.makerB, 'GET', '/v1/maker/statement')).body.lines).toEqual([]);
    expect((await api(sb, P.buyer1, 'GET', '/v1/maker/statement')).status).toBe(404);
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npx vitest run test/ledger.test.ts`
Expected: FAIL, ledger modules not found.

- [ ] **Step 4: Implement journals, postings and payables**

`apps/api/src/modules/ledger/journals.ts`:
```ts
import type { Queryable, Tx } from '../../db/pool';

export const ACCOUNTS = {
  processorClearing: 'asset:processor_clearing',
  makerPayable: 'liability:maker_payable', // owner = maker id; negative balance = owed to maker
  refundObligation: 'liability:refund_obligation',
  taxPayable: 'liability:tax_payable',
  commissionRevenue: 'revenue:commission',
  serviceFeeRevenue: 'revenue:service_fee',
  processingExpense: 'expense:processing',
  makerCostRecovery: 'contra_expense:maker_processor_cost',
  platformRemedyExpense: 'expense:platform_funded_remedy',
  customerCredit: 'liability:customer_credit', // owner = customer person id (Task 15b)
} as const;

export interface PostingInput { account: string; ownerId?: string | null; amountMinor: number }

/** Positive = debit, negative = credit. Idempotent on economicEventKey. */
export async function postJournal(tx: Tx, input: {
  economicEventKey: string; kind: string; sellerOrderId: string | null; currency: string; memo?: string; providerRef?: string | null; postings: PostingInput[]; now: Date;
}): Promise<{ journalId: string; created: boolean }> {
  const postings = input.postings.filter((p) => p.amountMinor !== 0);
  if (postings.some((p) => !Number.isSafeInteger(p.amountMinor))) throw new Error('postings must be integer minor units');
  if (postings.reduce((s, p) => s + p.amountMinor, 0) !== 0) throw new Error(`journal ${input.economicEventKey} does not balance`);
  const ins = await tx.query<{ id: string }>(
    `INSERT INTO journals (economic_event_key, kind, seller_order_id, currency, memo, provider_ref, posted_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (economic_event_key) DO NOTHING RETURNING id`,
    [input.economicEventKey, input.kind, input.sellerOrderId, input.currency, input.memo ?? null, input.providerRef ?? null, input.now],
  );
  if (!ins.rowCount) {
    const existing = await tx.query<{ id: string }>(`SELECT id FROM journals WHERE economic_event_key = $1`, [input.economicEventKey]);
    return { journalId: existing.rows[0].id, created: false };
  }
  for (const p of postings) {
    await tx.query(`INSERT INTO postings (journal_id, account, owner_id, amount_minor, currency) VALUES ($1, $2, $3, $4, $5)`,
      [ins.rows[0].id, p.account, p.ownerId ?? null, p.amountMinor, input.currency]);
  }
  return { journalId: ins.rows[0].id, created: true };
}

export async function accountBalance(db: Queryable, account: string, ownerId?: string): Promise<number> {
  const r = await db.query<{ total: number | null }>(
    `SELECT sum(amount_minor)::bigint AS total FROM postings WHERE account = $1 AND ($2::uuid IS NULL OR owner_id = $2)`,
    [account, ownerId ?? null],
  );
  return r.rows[0].total ?? 0;
}
```

`apps/api/src/modules/ledger/postings.ts`:
```ts
import type { Tx } from '../../db/pool';
import type { OrderRow } from '../orders/repo';
import { ACCOUNTS, postJournal } from './journals';

/** Verified capture of a fulfillable order (p.15, arch §6 example). */
export function postCaptureJournal(tx: Tx, input: { order: OrderRow; attemptId: string; providerRef: string; now: Date }) {
  const o = input.order;
  return postJournal(tx, {
    economicEventKey: `capture:${input.attemptId}`, kind: 'capture', sellerOrderId: o.id, currency: o.currency, providerRef: input.providerRef, now: input.now,
    postings: [
      { account: ACCOUNTS.processorClearing, amountMinor: o.totalMinor },
      { account: ACCOUNTS.makerPayable, ownerId: o.makerId, amountMinor: -o.makerPayableMinor },
      { account: ACCOUNTS.commissionRevenue, amountMinor: -o.commissionMinor },
      { account: ACCOUNTS.serviceFeeRevenue, amountMinor: -o.serviceFeeMinor },
      { account: ACCOUNTS.taxPayable, amountMinor: -o.taxMinor },
    ],
  });
}

/** A capture that must be returned in full (late success after release, or cancel during payment). No revenue is recognized. */
export function postReturnableCaptureJournal(tx: Tx, input: { order: OrderRow; attemptId: string; amountMinor: number; providerRef: string; now: Date }) {
  return postJournal(tx, {
    economicEventKey: `capture:${input.attemptId}`, kind: 'capture_to_return', sellerOrderId: input.order.id, currency: input.order.currency, providerRef: input.providerRef, now: input.now,
    postings: [
      { account: ACCOUNTS.processorClearing, amountMinor: input.amountMinor },
      { account: ACCOUNTS.refundObligation, amountMinor: -input.amountMinor },
    ],
  });
}

export function postProcessingFee(tx: Tx, input: { order: OrderRow; attemptId: string; feeMinor: number; now: Date }) {
  return postJournal(tx, {
    economicEventKey: `fee:${input.attemptId}`, kind: 'processing_fee', sellerOrderId: input.order.id, currency: input.order.currency, now: input.now,
    postings: [
      { account: ACCOUNTS.processingExpense, amountMinor: input.feeMinor },
      { account: ACCOUNTS.processorClearing, amountMinor: -input.feeMinor },
    ],
  });
}

export function postRefundSettlement(tx: Tx, input: { refundId: string; sellerOrderId: string; currency: string; amountMinor: number; providerRef: string; now: Date }) {
  return postJournal(tx, {
    economicEventKey: `refund:${input.refundId}`, kind: 'refund_settled', sellerOrderId: input.sellerOrderId, currency: input.currency, providerRef: input.providerRef, now: input.now,
    postings: [
      { account: ACCOUNTS.refundObligation, amountMinor: input.amountMinor },
      { account: ACCOUNTS.processorClearing, amountMinor: -input.amountMinor },
    ],
  });
}
```

`apps/api/src/modules/ledger/payables.ts`:
```ts
import { addMs } from '@sah/domain';
import type { Tx } from '../../db/pool';
import { PAYABLE_POLICY } from '../../policy';
import type { OrderRow } from '../orders/repo';

export async function createPendingPayable(tx: Tx, input: { order: OrderRow; now: Date }): Promise<boolean> {
  const r = await tx.query(
    `INSERT INTO payables (seller_order_id, maker_id, currency, amount_minor, status, created_at) VALUES ($1, $2, $3, $4, 'pending', $5)
     ON CONFLICT (seller_order_id) DO NOTHING`,
    [input.order.id, input.order.makerId, input.order.currency, input.order.makerPayableMinor, input.now],
  );
  return r.rowCount === 1;
}

/** Verified handoff starts the proposed 48 h eligibility clock (p.20, DL-10). */
export async function markPayableEarned(tx: Tx, input: { sellerOrderId: string; now: Date }): Promise<boolean> {
  const r = await tx.query(
    `UPDATE payables SET status = 'earned', earned_at = $2, eligible_at = $3 WHERE seller_order_id = $1 AND status = 'pending'`,
    [input.sellerOrderId, input.now, addMs(input.now, PAYABLE_POLICY.eligibilityMs)],
  );
  return r.rowCount === 1;
}

export async function reversePayable(tx: Tx, input: { sellerOrderId: string; now: Date }): Promise<boolean> {
  const r = await tx.query(`UPDATE payables SET status = 'reversed', reversed_at = $2 WHERE seller_order_id = $1 AND status IN ('pending', 'earned')`, [input.sellerOrderId, input.now]);
  return r.rowCount === 1;
}
```

`apps/api/src/modules/ledger/statement.ts`:
```ts
import type { Queryable } from '../../db/pool';
import { ACCOUNTS, accountBalance } from './journals';

const REASON: Record<string, string> = { pending: 'awaiting_handoff', earned: 'verified_handoff', reversed: 'order_reversed' };

export async function getMakerStatement(db: Queryable, makerId: string) {
  const lines = await db.query(
    `SELECT o.id AS "sellerOrderId", o.created_at AS "createdAt", o.status AS "orderStatus", o.currency,
            o.net_product_minor AS "productNetMinor", o.commission_minor AS "commissionMinor", o.delivery_minor AS "deliveryMinor",
            o.maker_payable_minor AS "makerPayableMinor", p.status AS "payableStatus", p.amount_minor AS "payableMinor", p.eligible_at AS "eligibleAt",
            (SELECT j.provider_ref FROM journals j WHERE j.seller_order_id = o.id AND j.kind = 'capture' LIMIT 1) AS "providerRef"
     FROM payables p JOIN seller_orders o ON o.id = p.seller_order_id WHERE p.maker_id = $1 ORDER BY o.created_at DESC`,
    [makerId],
  );
  const adjustments = await db.query(
    `SELECT seller_order_id AS "sellerOrderId", amount_minor AS "amountMinor", reason, created_at AS "createdAt" FROM maker_adjustments WHERE maker_id = $1 ORDER BY created_at`,
    [makerId],
  );
  const sum = (status: string) => lines.rows.filter((l) => l.payableStatus === status).reduce((s, l) => s + l.payableMinor, 0);
  return {
    currency: lines.rows[0]?.currency ?? 'USD',
    lines: lines.rows.map((l) => ({ ...l, earningReason: REASON[l.payableStatus] })),
    adjustments: adjustments.rows,
    totals: {
      pendingMinor: sum('pending'),
      earnedMinor: sum('earned'),
      adjustmentsMinor: adjustments.rows.reduce((s, a) => s + a.amountMinor, 0),
      ledgerOwedToMakerMinor: -(await accountBalance(db, ACCOUNTS.makerPayable, makerId)),
    },
  };
}
```

`apps/api/src/modules/ledger/routes.ts`:
```ts
import { query } from '../../http/command';
import type { RouteModule } from '../../routes';
import { requireOwnMaker } from '../catalog/makers';
import { getMakerStatement } from './statement';

export const ledgerRoutes: RouteModule = (app, deps) => {
  app.get('/v1/maker/statement', query(deps, async ({ tx, actor }) => getMakerStatement(tx, (await requireOwnMaker(tx, actor)).id)));
};
```

Modify `apps/api/src/routes.ts`. Add `import { ledgerRoutes } from './modules/ledger/routes';` and append `ledgerRoutes,`.

- [ ] **Step 5: Run test to verify it passes**

Run: `npx vitest run test/ledger.test.ts`
Expected: PASS, 5 tests. Then `npm test -w @sah/api` → all green.

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat(ledger): balanced append-only journals, maker payables and statement"
```

---

### Task 11: Payment send, verified provider events and confirmation (T08)

> **R2 tickets (Codex engineering review, 26 November 2026).** Each ticket is built test-first: write the acceptance test, watch it fail, then make the change. The owner builds, the reviewer reviews, and for anything that moves money the named human engineering owner signs off before merge. QA records the acceptance case only on the integrated build. Status: ticketed, not yet built or run.
>
> | Ticket | Case | Finding | Owner / reviewer | Acceptance test (write first) | Required change |
> |---|---|---|---|---|---|
> | R2-11a | A02 | A worker restart after `dispatched_at` is recorded must not produce a second charge. | Finance / Orders | `payments.test.ts`: "resumes a dispatched charge after a worker restart without a second charge", with the PaymentIntent ID known, and with the reply lost before any ID was stored. Expect one provider charge and the order confirmed once. | R3: retrieve by the PaymentIntent ID when it is known. If the reply was lost before an ID was stored, replay the identical create request with its original idempotency key while inside the provider's idempotency window (Stripe: 24 hours). Outside the window, or whenever identity or retention is uncertain, reconcile first (search by metadata `attempt_id`) and never create another charge until that is settled. |
> | R2-11b | A02, A03 | A charge already sent, or verified late, must be reconciled under its original identity. | Finance / Orders | `payments.test.ts`: "matches a late verified success to the original attempt and refunds it once when the order was canceled". Cancel after dispatch, then deliver the success twice. Expect one full refund under the original attempt, and no second attempt row. | Late events are matched to the attempt by provider object ID and the attempt's idempotency key, never by order alone. |
> | R2-11c | A05 | `requestRefund` sums reservations in the same statement that waited on the capture lock. Under Read Committed that statement can keep its earlier view of other rows. | Finance / human engineering owner | `payments.test.ts`: "allocates a $21.20 capture once under two concurrent requests with $12 already owed: one $9.20 succeeds, the second is refused". Run both in parallel transactions. Also "rejects a refund against another order, currency or an uncaptured attempt". | Lock the verified capture row first (`FOR UPDATE`), then read the reservation total in a fresh statement. Check the capture belongs to this order, is `succeeded`, and has the request's currency before reserving. |
> | R2-11d | A05 | A failed-refund resend must move its existing reservation exactly once. | Finance / human engineering owner | `payments.test.ts`: "re-sends a failed refund on its existing reservation: available stays $9.20 and the ledger moves once". Fail a $12 refund, re-send it twice (the second replays). Expect one new provider refund, one reservation, one journal. | The resend marks the failed refund `superseded` and creates the new refund on the same `remedy_key` reservation inside one transaction, using the same accounting rule as a first send. |
> | R2-11e | A05 | Incoming refund snapshots are matched by amount only. | Finance / Orders | `payments.test.ts`: "does not match a provider refund with the right amount but another charge or currency". Expect it to stay unmatched and open a reconciliation exception. | Match an incoming refund on charge object ID, currency and amount together. |
>
> **R3 clarifications (R2-11a, R2-11d, R2-11e).** The provider port gains `retrievePayment(objectId)`, `replayCreate(request, key)` and `cancelPayment(objectId)`; `cancelPayment` returns `canceled`, `already_captured` or `uncertain`, and an uncertain reply keeps the order in "cancellation requested" and is retried, never assumed. One refund obligation can have several provider attempts: keep one cash reservation per obligation; retry an unknown outcome under the same attempt and key; give a new send after a *verified* failure a new attempt ID and provider key. Match an incoming refund first by its scoped refund object or operation ID, then check its charge, currency and amount. Add the test "keeps two equal refunds on the same charge apart".

**Files:**
- Create: `apps/api/src/db/migrations/008_payments.sql`
- Create: `apps/api/src/modules/payments/attempts.ts`, `failure.ts`, `fees.ts`, `refunds.ts`, `events.ts`, `jobs.ts`, `summary.ts`
- Modify: `apps/api/src/modules/orders/lifecycle.ts` (cancel closes at once when no charge is in flight, DL-21)
- Modify: `apps/api/src/modules/payments/routes.ts` (append webhook route)
- Modify: `apps/api/src/modules/orders/view.ts` (payment summary)
- Modify: `apps/api/src/jobs/registry.ts` (add `payment.start`, `payment.reconcile`, `provider_event.process`, `refund.send`)
- Modify: `apps/api/src/sandbox/driver.ts` (append `deliverEvent`, `placeConfirmedOrder`)
- Test: `apps/api/test/payments-confirm.test.ts`

**Interfaces:**
- Consumes: `PaymentProvider`, `ProviderUnavailableError` (Task 3); `acceptOrder`'s `payment.start` payload (Task 9); `commitReservations` (Task 7); `postCaptureJournal`, `postReturnableCaptureJournal`, `postProcessingFee`, `postRefundSettlement`, `createPendingPayable` (Task 10); `releaseAndClose`, `lockOrder`, `updateOrder`, `makerPersonId` (Task 8).
- Produces:
  - `AttemptRow`, `getAttempt(db, id)`, `prepareAttempt(tx, {orderId, attemptNo, operationId, predecessorId, paymentMethodRef, now}) → AttemptRow | null`, `chargeRequestFor(attempt) → ChargeRequest`, `transmitAndApply(deps, attempt) → string`, `markAttemptUnknown(tx, {attemptId, error, now})`, `applyChargeSnapshot(tx, deps, {attemptId, snapshot}) (reads the clock only after its locks, A03) → 'confirmed' | 'refund_queued' | 'pending' | 'duplicate' | string`
  - `onDefiniteFailure(tx, deps, order, attempt, snapshot, now) → string` and `onActionRequired(tx, deps, order, attempt, now) → string` (failure.ts; minimal here, replaced in Task 12)
  - `recordActualFee(tx, {order, attemptId, feeMinor, now}) → boolean` (fees.ts): posts the provider's actual fee once per attempt, whenever it is reported (Task 14 extends it)
  - Confirmation rule: confirm only if the order is accepted, not cancel-requested, inside any retry window (DL-20), and its hold is still held. Otherwise the capture is refunded in full.
  - `requestRefund(tx, {remedyKey, sellerOrderId, attemptId, amountMinor, currency, reason, now}) → {refundId, created}`, `applyRefundSnapshot(tx, {snapshot, now})`
  - Jobs `payment.start`, `payment.reconcile`, `provider_event.process`, `refund.send`
  - `paymentSummary(db, orderId) → { attempts; refunds }`
  - Route `POST /v1/provider-events/:provider` (raw body, signature-verified, inbox then 200)
  - Driver: `deliverEvent(sb, type, objectId, eventId?)`, `placeConfirmedOrder(sb, buyerId, item)`

- [ ] **Step 1: Write the migration**

`apps/api/src/db/migrations/008_payments.sql`:
```sql
CREATE TABLE payment_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_order_id uuid NOT NULL REFERENCES seller_orders(id),
  attempt_no int NOT NULL,
  predecessor_id uuid REFERENCES payment_attempts(id),
  operation_key text NOT NULL UNIQUE,
  operation_id uuid REFERENCES operations(id),
  provider text NOT NULL,
  provider_account text NOT NULL,
  environment text NOT NULL,
  provider_object_id text,
  customer_ref text NOT NULL,
  payment_method_ref text NOT NULL,
  amount_minor int NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL,
  status text NOT NULL CHECK (status IN ('processing', 'succeeded', 'definite_failure', 'unknown', 'action_required', 'suppressed')), -- suppressed: canceled before it was ever sent (A02)
  dispatched_at timestamptz, -- A02: set by the single dispatch decision; after this the request may have reached the provider
  failure_code text,
  fee_minor int,
  last_error text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  resolved_at timestamptz,
  UNIQUE (seller_order_id, attempt_no),
  UNIQUE (provider, provider_account, environment, provider_object_id)
);
-- Never two live attempts for one order (p.10: no new charge while one is unresolved).
-- The client secret for bank verification is never stored; it is fetched from the provider when the customer asks for it.
CREATE UNIQUE INDEX payment_attempts_one_live ON payment_attempts (seller_order_id) WHERE status IN ('processing', 'unknown', 'action_required');

CREATE TABLE provider_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  provider_account text NOT NULL,
  environment text NOT NULL,
  event_id text NOT NULL,
  type text NOT NULL,
  object_id text NOT NULL,
  received_at timestamptz NOT NULL,
  processed_at timestamptz,
  outcome text,
  UNIQUE (provider, provider_account, environment, event_id)
);

CREATE TABLE refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  remedy_key text NOT NULL UNIQUE,
  seller_order_id uuid NOT NULL REFERENCES seller_orders(id),
  payment_attempt_id uuid NOT NULL REFERENCES payment_attempts(id),
  amount_minor int NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL,
  reason text NOT NULL,
  status text NOT NULL CHECK (status IN ('due', 'processing', 'settled', 'failed')),
  provider_refund_id text,
  retry_of uuid REFERENCES refunds(id),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  settled_at timestamptz
);
CREATE UNIQUE INDEX refunds_provider_ref ON refunds (provider_refund_id) WHERE provider_refund_id IS NOT NULL;
-- A failed refund can be re-sent once per failure (DL-22); the re-send is a new row linked to the failed one.
CREATE UNIQUE INDEX refunds_one_retry ON refunds (retry_of) WHERE retry_of IS NOT NULL;
```

- [ ] **Step 2: Write the failing test**

Append to `apps/api/src/sandbox/driver.ts`:
```ts
export async function deliverEvent(sb: Sandbox, type: 'charge.updated' | 'refund.updated', objectId: string, eventId?: string) {
  const { rawBody, headers } = sb.fake.signEvent(type, objectId, eventId);
  const res = await sb.app.inject({ method: 'POST', url: `/v1/provider-events/${sb.deps.payments.name}`, payload: rawBody, headers });
  return { status: res.statusCode, body: res.json() };
}

export async function placeConfirmedOrder(sb: Sandbox, buyerId: string, item: { makerId: string; makerPersonId: string; listingVersionId: string; expectedTotalMinor: number; quantity?: number }): Promise<string> {
  const id = (await checkoutOne(sb, buyerId, item)).body.orders[0].sellerOrderId as string;
  await releaseToMaker(sb);
  await accept(sb, item.makerPersonId, id);
  await drain(sb);
  return id;
}
```

`apps/api/test/payments-confirm.test.ts`:
```ts
import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { withTx } from '../src/db/pool';
import { getAvailability } from '../src/modules/inventory/stock';
import { chargeRequestFor, claimDispatch, prepareAttempt, transmitAndApply } from '../src/modules/payments/attempts';
import { claimJobs } from '../src/platform/jobs';
import { accept, checkoutOne, deliverEvent, drain, getOrderAs, placeConfirmedOrder, releaseToMaker, setupPayment, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS, PRIVATE_PICKUP_MARKER, SANDBOX_IDS } from '../src/sandbox/seed';
import { freshWorld } from './helpers/sandbox';

let sb: Sandbox;
const P = SANDBOX_IDS.people;
const C = CATALOG_IDS;
const brownies = { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };

beforeEach(async () => {
  ({ sb } = await freshWorld({ clockIso: '2026-12-07T15:00:00.000Z' }));
  await setupPayment(sb, P.buyer1);
});

const count = async (sql: string, params: unknown[] = []) => (await sb.deps.pool.query(sql, params)).rows[0].n as number;
const attemptOf = async (orderId: string, n = 1) => (await sb.deps.pool.query(`SELECT * FROM payment_attempts WHERE seller_order_id = $1 AND attempt_no = $2`, [orderId, n])).rows[0];

describe('confirmation after verified payment', () => {
  it('captures once, commits stock once, posts the ledger and notifies both parties once', async () => {
    const id = await placeConfirmedOrder(sb, P.buyer1, brownies);
    const view = (await getOrderAs(sb, P.buyer1, id)).body;
    expect(view).toMatchObject({ status: 'confirmed', paymentStatus: 'succeeded', nextActions: ['show_handoff_code', 'confirm_handoff'] });
    expect(view.payment.attempts).toEqual([expect.objectContaining({ attemptNo: 1, status: 'succeeded' })]);
    expect(view.pickup.instructions).toContain(PRIVATE_PICKUP_MARKER);
    expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ onHand: 0, held: 0 });
    expect(await count(`SELECT count(*) AS n FROM journals WHERE seller_order_id = $1 AND kind = 'capture'`, [id])).toBe(1);
    expect(await count(`SELECT count(*) AS n FROM payables WHERE seller_order_id = $1 AND status = 'pending' AND amount_minor = 1680`, [id])).toBe(1);
    expect(await count(`SELECT count(*) AS n FROM notifications WHERE kind = 'order.confirmed'`)).toBe(2);
    const op = await sb.deps.pool.query(`SELECT status FROM operations WHERE id = (SELECT payment_operation_id FROM seller_orders WHERE id = $1)`, [id]);
    expect(op.rows[0].status).toBe('succeeded');
  });

  it('ignores ten duplicate deliveries and ten distinct events for the same charge', async () => {
    const id = await placeConfirmedOrder(sb, P.buyer1, brownies);
    const objectId = (await attemptOf(id)).provider_object_id;
    const first = await deliverEvent(sb, 'charge.updated', objectId, 'evt_same');
    expect(first).toEqual({ status: 200, body: { received: true, duplicate: false } });
    for (let i = 0; i < 9; i += 1) expect((await deliverEvent(sb, 'charge.updated', objectId, 'evt_same')).body.duplicate).toBe(true);
    for (let i = 0; i < 10; i += 1) await deliverEvent(sb, 'charge.updated', objectId, `evt_distinct_${i}`);
    await drain(sb);
    expect(await count(`SELECT count(*) AS n FROM provider_events`)).toBe(11);
    expect(await count(`SELECT count(*) AS n FROM provider_events WHERE outcome = 'duplicate'`)).toBe(11);
    expect(await count(`SELECT count(*) AS n FROM journals WHERE kind = 'capture'`)).toBe(1);
    expect(await count(`SELECT count(*) AS n FROM stock_movements WHERE kind = 'sale_commit'`)).toBe(1);
    expect(await count(`SELECT count(*) AS n FROM notifications WHERE kind = 'order.confirmed'`)).toBe(2);
  });

  it('rejects a bad signature, a foreign account and a live-mode event without storing anything', async () => {
    const { rawBody, headers } = sb.fake.signEvent('charge.updated', 'pi_fake_1', 'evt_1');
    const tampered = await sb.app.inject({ method: 'POST', url: '/v1/provider-events/fake', payload: rawBody.replace('pi_fake_1', 'pi_fake_2'), headers });
    expect(tampered.statusCode).toBe(400);
    for (const body of [{ account: 'acct_other', livemode: false }, { account: 'acct_fake_platform', livemode: true }]) {
      const raw = JSON.stringify({ id: `evt_${body.account}_${body.livemode}`, type: 'charge.updated', objectId: 'pi_x', ...body });
      const sig = createHmac('sha256', 'whsec_fake_local').update(raw).digest('hex');
      const res = await sb.app.inject({ method: 'POST', url: '/v1/provider-events/fake', payload: raw, headers: { 'content-type': 'application/json', 'x-fake-signature': sig } });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('unexpected_account');
    }
    expect(await count(`SELECT count(*) AS n FROM provider_events`)).toBe(0);
  });

  it('confirms from a signed event when the provider answers "processing" first', async () => {
    sb.fake.scriptCharges('processing');
    const id = await placeConfirmedOrder(sb, P.buyer1, brownies);
    expect((await getOrderAs(sb, P.buyer1, id)).body).toMatchObject({ status: 'accepted', paymentStatus: 'processing' });
    const objectId = (await attemptOf(id)).provider_object_id;
    sb.fake.settleCharge(objectId, 'succeeded');
    await deliverEvent(sb, 'charge.updated', objectId);
    await drain(sb);
    expect((await getOrderAs(sb, P.buyer1, id)).body.status).toBe('confirmed');
    sb.clock.advance(60_000);
    await drain(sb); // the safety-net reconcile poll finds the attempt already settled
    expect(await count(`SELECT count(*) AS n FROM journals WHERE kind = 'capture'`)).toBe(1);
  });

  it('lets a cancel win before the dispatch decision with zero provider calls, and treats it as in flight after (A02)', async () => {
    // Pause 1: the worker has prepared the attempt but not taken the dispatch decision.
    const a = (await checkoutOne(sb, P.buyer1, brownies)).body.orders[0].sellerOrderId;
    await releaseToMaker(sb);
    const acceptedA = await accept(sb, P.makerA, a);
    const prepared = await withTx(sb.deps.pool, (tx) => prepareAttempt(tx, { orderId: a, attemptNo: 1, operationId: acceptedA.body.operationId, predecessorId: null, paymentMethodRef: null, now: sb.clock.now() }));
    const va = (await getOrderAs(sb, P.buyer1, a)).body.version;
    expect((await api(sb, P.buyer1, 'POST', `/v1/orders/${a}/cancel`, { expectedVersion: va })).body).toMatchObject({ status: 'canceled' });
    expect(await transmitAndApply(sb.deps, prepared!)).toBe('suppressed');
    expect(sb.fake.calls.createCharge).toHaveLength(0);
    // Pause 2: the dispatch decision is taken, so the request may already be at the provider.
    const b = (await checkoutOne(sb, P.buyer2, brownies)).body.orders[0].sellerOrderId;
    await releaseToMaker(sb);
    const acceptedB = await accept(sb, P.makerA, b);
    const attemptB = await withTx(sb.deps.pool, (tx) => prepareAttempt(tx, { orderId: b, attemptNo: 1, operationId: acceptedB.body.operationId, predecessorId: null, paymentMethodRef: null, now: sb.clock.now() }));
    expect(await withTx(sb.deps.pool, (tx) => claimDispatch(tx, attemptB!.id, sb.clock.now()))).toBe(true);
    const vb = (await getOrderAs(sb, P.buyer2, b)).body.version;
    expect((await api(sb, P.buyer2, 'POST', `/v1/orders/${b}/cancel`, { expectedVersion: vb })).body.cancellationRequested).toBe(true);
    await transmitAndApply(sb.deps, attemptB!); // the provider says succeeded
    await drain(sb);
    const o = (await getOrderAs(sb, P.buyer2, b)).body;
    expect(o.status).toBe('canceled');
    expect(o.payment.refunds).toEqual([expect.objectContaining({ amountMinor: 2120, status: 'settled' })]);
    expect(sb.fake.calls.createCharge).toHaveLength(1); // one charge, refunded once
  });

  it('recovers after a worker crash between the provider call and the local update', async () => {
    const id = (await checkoutOne(sb, P.buyer1, brownies)).body.orders[0].sellerOrderId;
    await releaseToMaker(sb);
    const accepted = await accept(sb, P.makerA, id);
    const [job] = await claimJobs(sb.deps.pool, { now: sb.clock.now(), leaseMs: 60_000 });
    expect(job.kind).toBe('payment.start');
    const attempt = await withTx(sb.deps.pool, (tx) => prepareAttempt(tx, { orderId: id, attemptNo: 1, operationId: accepted.body.operationId, predecessorId: null, paymentMethodRef: null, now: sb.clock.now() }));
    await sb.deps.payments.createCharge(chargeRequestFor(attempt!)); // worker A sends, then dies before recording anything
    sb.clock.advance(60_000);
    await drain(sb); // worker B reclaims the expired lease
    expect((await getOrderAs(sb, P.buyer1, id)).body.status).toBe('confirmed');
    expect(sb.fake.calls.createCharge).toHaveLength(2);
    expect(sb.fake.chargeCount()).toBe(1);
    expect(await count(`SELECT count(*) AS n FROM journals WHERE kind = 'capture'`)).toBe(1);
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npx vitest run test/payments-confirm.test.ts`
Expected: FAIL. `payment.start` has no handler and the attempts module is missing.

- [ ] **Step 4: Implement attempts, failure (minimal), fees and refunds**

`apps/api/src/modules/payments/attempts.ts`:
```ts
import { addMs, isOpen } from '@sah/domain';
import { withTx, type Queryable, type Tx } from '../../db/pool';
import { PAYMENT_POLICY } from '../../policy';
import { recordAudit } from '../../platform/audit';
import type { Deps } from '../../platform/deps';
import { enqueueJob } from '../../platform/jobs';
import { notify } from '../../platform/notifications';
import { settleOperation } from '../../platform/operations';
import { appendOutbox } from '../../platform/outbox';
import { commitReservations } from '../inventory/stock';
import { createPendingPayable } from '../ledger/payables';
import { postCaptureJournal, postReturnableCaptureJournal } from '../ledger/postings';
import { releaseAndClose } from '../orders/lifecycle';
import { lockOrder, makerPersonId, updateOrder, type OrderRow } from '../orders/repo';
import { onActionRequired, onDefiniteFailure } from './failure';
import { recordActualFee } from './fees';
import { ProviderUnavailableError, type ChargeRequest, type ChargeSnapshot } from './provider';
import { requestRefund } from './refunds';

export type AttemptStatus = 'processing' | 'succeeded' | 'definite_failure' | 'unknown' | 'action_required';
export interface AttemptRow {
  id: string; sellerOrderId: string; attemptNo: number; operationKey: string; operationId: string | null;
  provider: string; providerAccount: string; environment: string; providerObjectId: string | null;
  customerRef: string; paymentMethodRef: string; amountMinor: number; currency: string; status: AttemptStatus; failureCode: string | null; feeMinor: number | null;
}

const COLUMNS = `id, seller_order_id AS "sellerOrderId", attempt_no AS "attemptNo", operation_key AS "operationKey", operation_id AS "operationId",
  provider, provider_account AS "providerAccount", environment, provider_object_id AS "providerObjectId", customer_ref AS "customerRef",
  payment_method_ref AS "paymentMethodRef", amount_minor AS "amountMinor", currency, status, failure_code AS "failureCode", fee_minor AS "feeMinor"`;

export async function getAttempt(db: Queryable, id: string): Promise<AttemptRow> {
  const r = await db.query<AttemptRow>(`SELECT ${COLUMNS} FROM payment_attempts WHERE id = $1`, [id]);
  if (!r.rowCount) throw new Error(`payment attempt ${id} not found`);
  return r.rows[0];
}

async function lockAttempt(tx: Tx, id: string): Promise<AttemptRow> {
  const r = await tx.query<AttemptRow>(`SELECT ${COLUMNS} FROM payment_attempts WHERE id = $1 FOR UPDATE`, [id]);
  return r.rows[0];
}

export function chargeRequestFor(a: AttemptRow): ChargeRequest {
  return {
    operationKey: a.operationKey, amountMinor: a.amountMinor, currency: a.currency, customerRef: a.customerRef, paymentMethodRef: a.paymentMethodRef,
    metadata: { seller_order_id: a.sellerOrderId, attempt_id: a.id },
  };
}

/** Creates (or finds) the attempt row. Returns null when the order is no longer waiting for payment. */
export async function prepareAttempt(tx: Tx, input: { orderId: string; attemptNo: number; operationId: string; predecessorId: string | null; paymentMethodRef: string | null; now: Date }, deps?: Pick<Deps, 'payments'>): Promise<AttemptRow | null> {
  const order = await lockOrder(tx, input.orderId);
  const operationKey = `pay:${order.id}:${input.attemptNo}`;
  const existing = await tx.query<AttemptRow>(`SELECT ${COLUMNS} FROM payment_attempts WHERE operation_key = $1`, [operationKey]);
  if (existing.rowCount) return existing.rows[0];
  if (order.status !== 'accepted') return null;
  if (order.cancelRequestedAt) {
    // Backstop for DL-21: a cancel request with no charge sent must never leave the order stuck holding stock.
    await releaseAndClose({ tx, now: input.now }, order, { status: 'canceled', reason: 'customer_free_cancel', actorId: null });
    await settleOperation(tx, { operationId: input.operationId, status: 'failed', result: { orderId: order.id, status: 'canceled' }, now: input.now });
    return null;
  }
  const session = await tx.query<{ ref: string }>(`SELECT payment_method_ref AS ref FROM checkout_sessions WHERE id = $1`, [order.sessionId]);
  const customer = await tx.query<{ ref: string }>(`SELECT customer_ref AS ref FROM payment_customers WHERE person_id = $1`, [order.customerId]);
  const provider = deps?.payments ?? { name: 'fake', account: 'acct_fake_platform', environment: 'test' };
  await tx.query(
    `INSERT INTO payment_attempts (seller_order_id, attempt_no, predecessor_id, operation_key, operation_id, provider, provider_account, environment,
       customer_ref, payment_method_ref, amount_minor, currency, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'processing', $13, $13)`,
    [order.id, input.attemptNo, input.predecessorId, operationKey, input.operationId, provider.name, provider.account, provider.environment,
      customer.rows[0].ref, input.paymentMethodRef ?? session.rows[0].ref, order.totalMinor, order.currency, input.now],
  );
  return (await tx.query<AttemptRow>(`SELECT ${COLUMNS} FROM payment_attempts WHERE operation_key = $1`, [operationKey])).rows[0];
}

/**
 * A02: the one decision point between "not sent" and "may have been sent". It locks the order first, exactly like a
 * customer cancel, so exactly one of them wins. Before this commit a cancel suppresses the attempt and nothing is sent;
 * after it the attempt counts as in flight, and a later success is refunded through the cancel path.
 */
export async function claimDispatch(tx: Tx, attemptId: string, now: Date): Promise<boolean> {
  const a0 = await getAttempt(tx, attemptId);
  const order = await lockOrder(tx, a0.sellerOrderId);
  const a = await lockAttempt(tx, attemptId);
  if (a.status !== 'processing') return a.status === 'unknown'; // unknown was already sent once: resend under the same key
  const dispatched = (await tx.query<{ at: Date | null }>(`SELECT dispatched_at AS at FROM payment_attempts WHERE id = $1`, [a.id])).rows[0].at;
  if (dispatched) return true;
  if (order.status !== 'accepted' || order.cancelRequestedAt) {
    await tx.query(`UPDATE payment_attempts SET status = 'suppressed', updated_at = $2 WHERE id = $1`, [a.id, now]);
    return false;
  }
  await tx.query(`UPDATE payment_attempts SET dispatched_at = $2, updated_at = $2 WHERE id = $1`, [a.id, now]);
  return true;
}

/** Network call between transactions. A resend after a crash reuses the operation key, so the provider returns the same charge. */
export async function transmitAndApply(deps: Deps, attempt: AttemptRow): Promise<string> {
  if (!attempt.providerObjectId && !(await withTx(deps.pool, (tx) => claimDispatch(tx, attempt.id, deps.clock.now())))) return 'suppressed';
  let snapshot: ChargeSnapshot;
  try {
    snapshot = attempt.providerObjectId
      ? await deps.payments.retrieveCharge(attempt.providerObjectId)
      : await deps.payments.createCharge(chargeRequestFor(attempt));
  } catch (error) {
    if (!(error instanceof ProviderUnavailableError)) throw error;
    await withTx(deps.pool, (tx) => markAttemptUnknown(tx, { attemptId: attempt.id, error: error.message, now: deps.clock.now() }));
    return 'unknown';
  }
  return withTx(deps.pool, (tx) => applyChargeSnapshot(tx, deps, { attemptId: attempt.id, snapshot }));
}

export async function markAttemptUnknown(tx: Tx, input: { attemptId: string; error: string; now: Date }): Promise<void> {
  const a0 = await getAttempt(tx, input.attemptId);
  const order = await lockOrder(tx, a0.sellerOrderId);
  const attempt = await lockAttempt(tx, input.attemptId);
  if (attempt.status !== 'processing' && attempt.status !== 'unknown') return;
  await tx.query(`UPDATE payment_attempts SET status = 'unknown', last_error = $2, updated_at = $3 WHERE id = $1`, [attempt.id, input.error, input.now]);
  if (order.status === 'accepted') await updateOrder(tx, order.id, { payment_status: 'unknown' });
  await enqueueJob(tx, {
    kind: 'payment.reconcile', operationKey: `payment.reconcile:${attempt.id}`, payload: { attemptId: attempt.id },
    dueAt: addMs(input.now, PAYMENT_POLICY.reconcileFirstDelayMs), now: input.now, maxAttempts: PAYMENT_POLICY.reconcileMaxAttempts,
  });
}

function assertSnapshotMatches(a: AttemptRow, s: ChargeSnapshot): void {
  const problems: string[] = [];
  if (s.account !== a.providerAccount) problems.push('account');
  if (s.environment !== a.environment) problems.push('environment');
  if (s.amountMinor !== a.amountMinor) problems.push('amount');
  if (s.currency.toUpperCase() !== a.currency) problems.push('currency');
  if (a.providerObjectId && a.providerObjectId !== s.objectId) problems.push('object');
  if (s.operationKey && s.operationKey !== a.operationKey) problems.push('operation_key');
  // Thrown as a plain Error: the job fails, retries, and lands in the payment-review inbox. Money never moves on a mismatch.
  if (problems.length) throw new Error(`provider snapshot mismatch for attempt ${a.id}: ${problems.join(', ')}`);
}

export async function applyChargeSnapshot(tx: Tx, deps: Deps, input: { attemptId: string; snapshot: ChargeSnapshot }): Promise<string> {
  const { snapshot } = input;
  const a0 = await getAttempt(tx, input.attemptId);
  const order = await lockOrder(tx, a0.sellerOrderId);
  const attempt = await lockAttempt(tx, input.attemptId);
  // A03: every deadline decision uses the time read after the order and attempt locks. A result that waited on the lock
  // past the retry deadline is treated as late, even if the expiry job has not run.
  const now = deps.clock.now();
  assertSnapshotMatches(attempt, snapshot);
  if (!attempt.providerObjectId) {
    await tx.query(`UPDATE payment_attempts SET provider_object_id = $2, updated_at = $3 WHERE id = $1`, [attempt.id, snapshot.objectId, now]);
  }
  if (attempt.status === 'succeeded') {
    // A fee the provider reports after the charge settled is recorded against the same payment (DL-23).
    if (snapshot.feeMinor !== null && attempt.feeMinor === null) await recordActualFee(tx, { order, attemptId: attempt.id, feeMinor: snapshot.feeMinor, now });
    return 'duplicate';
  }
  if (attempt.status === 'definite_failure') return 'duplicate';
  if (snapshot.status === 'processing') {
    await enqueueJob(tx, { kind: 'payment.reconcile', operationKey: `payment.reconcile:${attempt.id}`, payload: { attemptId: attempt.id }, dueAt: addMs(now, PAYMENT_POLICY.reconcileFirstDelayMs), now, maxAttempts: PAYMENT_POLICY.reconcileMaxAttempts });
    return 'pending';
  }
  if (snapshot.status === 'requires_action') {
    return attempt.status === 'action_required' ? 'pending' : onActionRequired(tx, deps, order, attempt, now);
  }
  if (snapshot.status === 'succeeded') return onChargeSucceeded(tx, order, attempt, snapshot, now);
  return onDefiniteFailure(tx, deps, order, attempt, snapshot, now);
}

async function onChargeSucceeded(tx: Tx, order: OrderRow, attempt: AttemptRow, snapshot: ChargeSnapshot, now: Date): Promise<string> {
  await tx.query(`UPDATE payment_attempts SET status = 'succeeded', failure_code = NULL, resolved_at = $2, updated_at = $2 WHERE id = $1`, [attempt.id, now]);
  // DL-20: the retry window is decided here, when the result is applied, so a late expiry job cannot let a late success confirm.
  const retryWindowEnded = order.retryDeadlineAt !== null && !isOpen(now, order.retryDeadlineAt);
  const fulfillable = order.status === 'accepted' && !order.cancelRequestedAt && !retryWindowEnded;
  if (fulfillable && (await commitReservations(tx, { sellerOrderId: order.id, now })) !== 'not_held') {
    const confirmed = await updateOrder(tx, order.id, { status: 'confirmed', payment_status: 'succeeded', confirmed_at: now, retry_deadline_at: null });
    await postCaptureJournal(tx, { order: confirmed, attemptId: attempt.id, providerRef: snapshot.objectId, now });
    if (snapshot.feeMinor !== null) await recordActualFee(tx, { order: confirmed, attemptId: attempt.id, feeMinor: snapshot.feeMinor, now });
    await createPendingPayable(tx, { order: confirmed, now });
    if (attempt.operationId) await settleOperation(tx, { operationId: attempt.operationId, status: 'succeeded', result: { orderId: order.id, status: 'confirmed' }, now });
    for (const recipientId of [order.customerId, await makerPersonId(tx, order.makerId)]) {
      await notify(tx, { recipientId, eventKey: `order.confirmed:${order.id}`, kind: 'order.confirmed', payload: { orderId: order.id }, now });
    }
    await appendOutbox(tx, { eventType: 'order.confirmed', aggregateType: 'seller_order', aggregateId: order.id, aggregateVersion: confirmed.version, marketId: order.marketId, payload: { attemptId: attempt.id }, occurredAt: now });
    await recordAudit(tx, { actorId: null, action: 'order.confirmed', subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId, after: { attemptId: attempt.id, providerRef: snapshot.objectId }, at: now });
    return 'confirmed';
  }
  // Capacity was released, the retry window ended, or the customer canceled during payment: return the full capture once (p.10).
  await postReturnableCaptureJournal(tx, { order, attemptId: attempt.id, amountMinor: attempt.amountMinor, providerRef: snapshot.objectId, now });
  if (snapshot.feeMinor !== null) await recordActualFee(tx, { order, attemptId: attempt.id, feeMinor: snapshot.feeMinor, now });
  const reason = order.cancelRequestedAt ? 'canceled_during_payment' : retryWindowEnded ? 'retry_window_ended' : 'capacity_released';
  await requestRefund(tx, {
    remedyKey: `return-capture:${attempt.id}`, sellerOrderId: order.id, attemptId: attempt.id, amountMinor: attempt.amountMinor, currency: attempt.currency, reason, now,
  });
  if (order.status === 'accepted') {
    const closeReason = order.cancelRequestedAt ? 'customer_free_cancel' : retryWindowEnded ? 'payment_retry_expired' : 'capacity_unavailable';
    await releaseAndClose({ tx, now }, order, { status: 'canceled', reason: closeReason, actorId: null });
  }
  await updateOrder(tx, order.id, { payment_status: 'succeeded' });
  if (attempt.operationId) await settleOperation(tx, { operationId: attempt.operationId, status: 'failed', result: { orderId: order.id, status: 'canceled', refund: 'queued' }, now });
  await notify(tx, { recipientId: order.customerId, eventKey: `payment.returning:${attempt.id}`, kind: 'payment.returning', payload: { orderId: order.id, amountMinor: attempt.amountMinor }, now });
  await recordAudit(tx, { actorId: null, action: 'payment.late_capture_returned', subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId, after: { attemptId: attempt.id }, at: now });
  return 'refund_queued';
}
```

`apps/api/src/modules/payments/failure.ts` (minimal here; Task 12 replaces the whole file):
```ts
import type { Tx } from '../../db/pool';
import type { Deps } from '../../platform/deps';
import { updateOrder, type OrderRow } from '../orders/repo';
import type { AttemptRow } from './attempts';
import type { ChargeSnapshot } from './provider';

export async function onDefiniteFailure(tx: Tx, _deps: Deps, order: OrderRow, attempt: AttemptRow, snapshot: ChargeSnapshot, now: Date): Promise<string> {
  await tx.query(`UPDATE payment_attempts SET status = 'definite_failure', failure_code = $2, resolved_at = $3, updated_at = $3 WHERE id = $1`, [attempt.id, snapshot.failureCode ?? 'declined', now]);
  if (order.status === 'accepted') await updateOrder(tx, order.id, { payment_status: 'definite_failure' });
  return 'failed';
}

export async function onActionRequired(tx: Tx, _deps: Deps, order: OrderRow, attempt: AttemptRow, now: Date): Promise<string> {
  await tx.query(`UPDATE payment_attempts SET status = 'action_required', failure_code = 'authentication_required', updated_at = $2 WHERE id = $1`, [attempt.id, now]);
  if (order.status === 'accepted') await updateOrder(tx, order.id, { payment_status: 'action_required' });
  return 'action_required';
}
```

`apps/api/src/modules/payments/fees.ts` (Task 14 replaces it to add the maker-cancel case):
```ts
import type { Tx } from '../../db/pool';
import { postProcessingFee } from '../ledger/postings';
import type { OrderRow } from '../orders/repo';

/** Records the provider's actual fee once per payment attempt, whenever the provider reports it (DL-23). */
export async function recordActualFee(tx: Tx, input: { order: OrderRow; attemptId: string; feeMinor: number; now: Date }): Promise<boolean> {
  const updated = await tx.query(`UPDATE payment_attempts SET fee_minor = $2 WHERE id = $1 AND fee_minor IS NULL`, [input.attemptId, input.feeMinor]);
  if (!updated.rowCount) return false;
  if (input.feeMinor > 0) await postProcessingFee(tx, { order: input.order, attemptId: input.attemptId, feeMinor: input.feeMinor, now: input.now });
  return true;
}
```

`apps/api/src/modules/payments/refunds.ts`:
```ts
import { withTx, type Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { enqueueJob, RetryLater, type JobHandler } from '../../platform/jobs';
import { notify } from '../../platform/notifications';
import { postRefundSettlement } from '../ledger/postings';
import { ProviderUnavailableError, type RefundSnapshot } from './provider';

/**
 * The single capture allocator (A05). Every cash refund (maker cancel, late capture, manual refund, owed missing item)
 * goes through here. It locks the captured attempt and counts settled, in-progress and failed-but-not-yet-re-sent
 * refunds, so the same money can never be promised twice.
 */
export async function requestRefund(tx: Tx, input: { remedyKey: string; sellerOrderId: string; attemptId: string; amountMinor: number; currency: string; reason: string; now: Date }): Promise<{ refundId: string; created: boolean }> {
  const existing = (await tx.query<{ id: string }>(`SELECT id FROM refunds WHERE remedy_key = $1`, [input.remedyKey])).rows[0];
  if (existing) return { refundId: existing.id, created: false };
  const cap = (await tx.query<{ captured: number; reserved: number }>(
    `SELECT a.amount_minor AS captured,
            COALESCE((SELECT sum(r.amount_minor) FROM refunds r WHERE r.payment_attempt_id = a.id
                        AND (r.status <> 'failed' OR NOT EXISTS (SELECT 1 FROM refunds x WHERE x.retry_of = r.id))), 0)::int AS reserved
     FROM payment_attempts a WHERE a.id = $1 FOR UPDATE OF a`, [input.attemptId])).rows[0];
  if (cap.reserved + input.amountMinor > cap.captured) throw err.conflict('exceeds_refundable', { refundableMinor: cap.captured - cap.reserved });
  const ins = await tx.query<{ id: string }>(
    `INSERT INTO refunds (remedy_key, seller_order_id, payment_attempt_id, amount_minor, currency, reason, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'due', $7, $7) ON CONFLICT (remedy_key) DO NOTHING RETURNING id`,
    [input.remedyKey, input.sellerOrderId, input.attemptId, input.amountMinor, input.currency, input.reason, input.now],
  );
  if (!ins.rowCount) {
    return { refundId: (await tx.query<{ id: string }>(`SELECT id FROM refunds WHERE remedy_key = $1`, [input.remedyKey])).rows[0].id, created: false };
  }
  await enqueueJob(tx, { kind: 'refund.send', operationKey: `refund.send:${input.remedyKey}`, payload: { refundId: ins.rows[0].id }, dueAt: input.now, now: input.now });
  return { refundId: ins.rows[0].id, created: true };
}

/** Independent executor: the worker sends the refund keyed by the remedy key (p.21 separate execution). */
export const handleRefundSend: JobHandler = async (job, deps) => {
  const { refundId } = job.payload as { refundId: string };
  const r = (await deps.pool.query(
    `SELECT r.status, r.remedy_key AS "remedyKey", r.amount_minor AS "amountMinor", r.provider_refund_id AS "providerRefundId", a.provider_object_id AS "chargeObjectId"
     FROM refunds r JOIN payment_attempts a ON a.id = r.payment_attempt_id WHERE r.id = $1`, [refundId],
  )).rows[0];
  if (!r || r.status === 'settled' || r.status === 'failed') return;
  if (!r.chargeObjectId) throw new Error(`refund ${refundId} has no captured charge`);
  await deps.pool.query(`UPDATE refunds SET status = 'processing', updated_at = $2 WHERE id = $1 AND status = 'due'`, [refundId, deps.clock.now()]);
  let snapshot: RefundSnapshot;
  try {
    snapshot = r.providerRefundId ? await deps.payments.retrieveRefund(r.providerRefundId) : await deps.payments.createRefund({ remedyKey: r.remedyKey, chargeObjectId: r.chargeObjectId, amountMinor: r.amountMinor });
  } catch (error) {
    if (error instanceof ProviderUnavailableError) throw new RetryLater('refund transport failure');
    throw error;
  }
  const outcome = await withTx(deps.pool, (tx) => applyRefundSnapshot(tx, { snapshot, now: deps.clock.now() }));
  if (outcome === 'pending') throw new RetryLater('refund pending at provider', 60_000);
};

export async function applyRefundSnapshot(tx: Tx, input: { snapshot: RefundSnapshot; now: Date }): Promise<string> {
  const { snapshot, now } = input;
  const found = await tx.query(
    `SELECT id, status, seller_order_id AS "sellerOrderId", amount_minor AS "amountMinor", currency FROM refunds
     WHERE provider_refund_id = $1 OR ($2::text IS NOT NULL AND remedy_key = $2) ORDER BY created_at LIMIT 1 FOR UPDATE`,
    [snapshot.objectId, snapshot.remedyKey],
  );
  const refund = found.rows[0];
  if (!refund) return 'unmatched';
  if (refund.status === 'settled' || refund.status === 'failed') return 'duplicate';
  if (snapshot.amountMinor !== refund.amountMinor) throw new Error(`refund ${refund.id} amount mismatch`);
  await tx.query(`UPDATE refunds SET provider_refund_id = $2, updated_at = $3 WHERE id = $1`, [refund.id, snapshot.objectId, now]);
  if (snapshot.status === 'pending') {
    await tx.query(`UPDATE refunds SET status = 'processing' WHERE id = $1`, [refund.id]);
    return 'pending';
  }
  if (snapshot.status === 'failed') {
    await tx.query(`UPDATE refunds SET status = 'failed' WHERE id = $1`, [refund.id]);
    await recordAudit(tx, { actorId: null, action: 'refund.failed', subjectType: 'seller_order', subjectId: refund.sellerOrderId, after: { refundId: refund.id }, at: now });
    return 'failed';
  }
  await tx.query(`UPDATE refunds SET status = 'settled', settled_at = $2 WHERE id = $1`, [refund.id, now]);
  await postRefundSettlement(tx, { refundId: refund.id, sellerOrderId: refund.sellerOrderId, currency: refund.currency, amountMinor: refund.amountMinor, providerRef: snapshot.objectId, now });
  const customer = (await tx.query(`SELECT customer_id FROM seller_orders WHERE id = $1`, [refund.sellerOrderId])).rows[0].customer_id;
  await notify(tx, { recipientId: customer, eventKey: `refund.settled:${refund.id}`, kind: 'refund.settled', payload: { orderId: refund.sellerOrderId, amountMinor: refund.amountMinor }, now });
  await recordAudit(tx, { actorId: null, action: 'refund.settled', subjectType: 'seller_order', subjectId: refund.sellerOrderId, after: { refundId: refund.id, providerRef: snapshot.objectId }, at: now });
  return 'settled';
}
```

- [ ] **Step 5: Implement payment jobs, event processing and the summary**

`apps/api/src/modules/payments/jobs.ts`:
```ts
import { withTx } from '../../db/pool';
import { RetryLater, type JobHandler } from '../../platform/jobs';
import { getAttempt, prepareAttempt, transmitAndApply } from './attempts';

export const handlePaymentStart: JobHandler = async (job, deps) => {
  const p = job.payload as { orderId: string; attemptNo: number; operationId: string; predecessorId: string | null; paymentMethodRef?: string | null };
  const attempt = await withTx(deps.pool, (tx) => prepareAttempt(tx, { ...p, paymentMethodRef: p.paymentMethodRef ?? null, now: deps.clock.now() }, deps));
  if (!attempt || (attempt.status !== 'processing' && attempt.status !== 'unknown')) return;
  await transmitAndApply(deps, attempt);
};

/** Polls the original provider object until it reaches a terminal state (p.10 "resolve the original attempt"). */
export const handlePaymentReconcile: JobHandler = async (job, deps) => {
  const { attemptId } = job.payload as { attemptId: string };
  const attempt = await getAttempt(deps.pool, attemptId);
  if (attempt.status === 'succeeded' || attempt.status === 'definite_failure') return;
  const outcome = await transmitAndApply(deps, attempt);
  if (outcome === 'unknown' || outcome === 'pending' || outcome === 'action_required') throw new RetryLater(`payment ${attemptId} still unresolved`);
};
```

`apps/api/src/modules/payments/events.ts`:
```ts
import { withTx, type Queryable } from '../../db/pool';
import type { JobHandler } from '../../platform/jobs';
import { applyChargeSnapshot } from './attempts';
import type { ChargeSnapshot } from './provider';
import { applyRefundSnapshot } from './refunds';

async function findAttemptId(db: Queryable, s: ChargeSnapshot): Promise<string | null> {
  const r = await db.query<{ id: string }>(
    `SELECT id FROM payment_attempts WHERE provider_object_id = $1 OR ($2::text IS NOT NULL AND operation_key = $2) LIMIT 1`,
    [s.objectId, s.operationKey],
  );
  return r.rows[0]?.id ?? null;
}

/** Events are hints. We always retrieve the provider's current state, which makes duplicates and out-of-order delivery harmless. */
export const handleProviderEvent: JobHandler = async (job, deps) => {
  const { providerEventId } = job.payload as { providerEventId: string };
  const ev = (await deps.pool.query(`SELECT id, type, object_id AS "objectId", processed_at AS "processedAt" FROM provider_events WHERE id = $1`, [providerEventId])).rows[0];
  if (!ev || ev.processedAt) return;
  let outcome = 'ignored';
  if (ev.type === 'charge.updated') {
    const snapshot = await deps.payments.retrieveCharge(ev.objectId);
    const attemptId = await findAttemptId(deps.pool, snapshot);
    outcome = attemptId ? await withTx(deps.pool, (tx) => applyChargeSnapshot(tx, deps, { attemptId, snapshot })) : 'unmatched_charge';
  } else if (ev.type === 'refund.updated') {
    const snapshot = await deps.payments.retrieveRefund(ev.objectId);
    outcome = await withTx(deps.pool, (tx) => applyRefundSnapshot(tx, { snapshot, now: deps.clock.now() }));
  }
  await deps.pool.query(`UPDATE provider_events SET processed_at = $2, outcome = $3 WHERE id = $1`, [ev.id, deps.clock.now(), outcome]);
};
```

`apps/api/src/modules/payments/summary.ts`:
```ts
import type { Queryable } from '../../db/pool';

export async function paymentSummary(db: Queryable, orderId: string) {
  const attempts = await db.query(
    `SELECT attempt_no AS "attemptNo", status, failure_code AS "failureCode", provider_object_id AS "providerRef", amount_minor AS "amountMinor"
     FROM payment_attempts WHERE seller_order_id = $1 ORDER BY attempt_no`, [orderId]);
  const refunds = await db.query(
    `SELECT amount_minor AS "amountMinor", status, reason, settled_at AS "settledAt" FROM refunds WHERE seller_order_id = $1 ORDER BY created_at`, [orderId]);
  return { attempts: attempts.rows, refunds: refunds.rows };
}
```

Modify `apps/api/src/modules/orders/view.ts`. Add `import { paymentSummary } from '../payments/summary';` and replace the line
```ts
    payment: null,
```
with
```ts
    payment: await paymentSummary(db, order.id),
```

- [ ] **Step 5b: Close a customer cancel at once when no charge is in flight (DL-21)**

Before this task, an accepted order could only be in flight, because the charge job didn't exist yet. Now a customer can cancel between the maker's acceptance and the job sending the charge. Without this step the order would sit on "cancellation requested" with the item held.

Modify `apps/api/src/modules/orders/lifecycle.ts`. Add `import { settleOperation } from '../../platform/operations';` and replace the whole `cancelByCustomer` function with:
```ts
/** Free until confirmation (p.9, p.14). Only a charge actually in flight turns a cancel into "cancellation requested" (p.10, DL-21). */
export async function cancelByCustomer(ctx: TxContext, input: { orderId: string; expectedVersion: number }): Promise<OrderRow> {
  const { tx, actor, now } = ctx;
  const order = await lockOrder(tx, input.orderId);
  if (order.customerId !== actor.personId) throw err.notFound('order_not_found');
  if (order.status === 'canceled') return order;
  if (order.version !== input.expectedVersion) throw err.conflict('stale_version', { version: order.version });
  if (order.status === 'confirmed' || order.status === 'completed') throw err.conflict('post_confirmation_cancel_not_enabled'); // DL-15, Plan 03
  if (order.status !== 'held' && order.status !== 'maker_pending' && order.status !== 'accepted') throw err.conflict('order_closed', { status: order.status });

  if (order.status === 'accepted') {
    if (order.cancelRequestedAt) return order;
    // A02: only an attempt past its dispatch decision may have reached the provider. The worker takes that decision
    // under this same order lock, so a cancel either suppresses the send or sees it as in flight.
    const inFlight = await tx.query(`SELECT 1 FROM payment_attempts WHERE seller_order_id = $1 AND (status = 'unknown' OR (status = 'processing' AND dispatched_at IS NOT NULL))`, [order.id]);
    if (inFlight.rowCount) {
      const updated = await updateOrder(tx, order.id, { cancel_requested_at: now });
      await recordAudit(tx, { actorId: actor.personId, action: 'order.cancel_requested', subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId, at: now });
      return updated;
    }
    // Not sent yet, failed, or only waiting for bank verification: nothing has been charged, so close now.
    await tx.query(`UPDATE payment_attempts SET status = 'suppressed', updated_at = $2 WHERE seller_order_id = $1 AND status = 'processing' AND dispatched_at IS NULL`, [order.id, now]);
    // A verification the customer still completes later is refunded by the late-capture path.
    if (order.paymentOperationId) {
      await settleOperation(tx, { operationId: order.paymentOperationId, status: 'failed', result: { orderId: order.id, status: 'canceled' }, now });
    }
  }

  const updated = await releaseAndClose(ctx, order, { status: 'canceled', reason: 'customer_free_cancel', actorId: actor.personId });
  if (order.status !== 'held') {
    await notify(tx, { recipientId: await makerPersonId(tx, order.makerId), eventKey: `order.canceled_by_customer:${order.id}`, kind: 'order.canceled_by_customer', payload: { orderId: order.id }, now });
  }
  return updated;
}
```

Add to `apps/api/test/payments-confirm.test.ts` (inside the `describe` block):
```ts
  it('closes a cancel at once when the maker accepted but the charge was not sent yet', async () => {
    const id = (await checkoutOne(sb, P.buyer1, brownies)).body.orders[0].sellerOrderId;
    await releaseToMaker(sb);
    await accept(sb, P.makerA, id); // payment.start is queued, not yet run
    const v = (await getOrderAs(sb, P.buyer1, id)).body.version;
    const res = await api(sb, P.buyer1, 'POST', `/v1/orders/${id}/cancel`, { expectedVersion: v });
    expect(res.body).toMatchObject({ status: 'canceled', cancelReason: 'customer_free_cancel', cancellationRequested: false });
    expect((await getAvailability(sb.deps.pool, C.listings.brownies)).available).toBe(1);
    await drain(sb);
    expect(sb.fake.calls.createCharge).toHaveLength(0);
    expect(await count(`SELECT count(*) AS n FROM payment_attempts`)).toBe(0);
  });
```
Add `api` to the driver import at the top of that test file.

- [ ] **Step 6: Add the webhook route and register the jobs**

Modify `apps/api/src/modules/payments/routes.ts`. Add the imports:
```ts
import { withTx } from '../../db/pool';
import { enqueueJob } from '../../platform/jobs';
import type { ProviderEvent } from './provider';
```
and append inside `paymentRoutes` (before its closing `};`):
```ts
  // Raw body is required for signature verification, so this route gets its own JSON parser in an encapsulated scope.
  await app.register(async (scoped) => {
    scoped.removeContentTypeParser('application/json');
    scoped.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    scoped.post<{ Params: { provider: string } }>('/v1/provider-events/:provider', async (req, reply) => {
      if (req.params.provider !== deps.payments.name) throw err.notFound('unknown_provider');
      let event: ProviderEvent;
      try {
        event = deps.payments.verifyEvent(req.body as Buffer, req.headers);
      } catch {
        return reply.code(400).send({ error: { code: 'invalid_signature', messageKey: 'errors.invalid_signature' } });
      }
      if (event.account !== deps.payments.account || event.environment !== deps.payments.environment) {
        return reply.code(400).send({ error: { code: 'unexpected_account', messageKey: 'errors.unexpected_account' } });
      }
      const now = deps.clock.now();
      // Persist to the inbox before acknowledging. If this write fails we return 5xx so the provider redelivers.
      const result = await withTx(deps.pool, async (tx) => {
        const ins = await tx.query<{ id: string }>(
          `INSERT INTO provider_events (provider, provider_account, environment, event_id, type, object_id, received_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (provider, provider_account, environment, event_id) DO NOTHING RETURNING id`,
          [deps.payments.name, event.account, event.environment, event.eventId, event.type, event.objectId, now],
        );
        if (!ins.rowCount) return { duplicate: true };
        await enqueueJob(tx, { kind: 'provider_event.process', operationKey: `provider_event:${ins.rows[0].id}`, payload: { providerEventId: ins.rows[0].id }, dueAt: now, now });
        return { duplicate: false };
      });
      return reply.code(200).send({ received: true, ...result });
    });
  });
```

Modify `apps/api/src/jobs/registry.ts`. Add the imports:
```ts
import { handleProviderEvent } from '../modules/payments/events';
import { handlePaymentReconcile, handlePaymentStart } from '../modules/payments/jobs';
import { handleRefundSend } from '../modules/payments/refunds';
```
and the entries:
```ts
  'payment.start': handlePaymentStart,
  'payment.reconcile': handlePaymentReconcile,
  'provider_event.process': handleProviderEvent,
  'refund.send': handleRefundSend,
```

- [ ] **Step 7: Run tests to verify they pass**

Run: `npx vitest run test/payments-confirm.test.ts`
Expected: PASS, 7 tests. Then `npm test -w @sah/api` → all green.

- [ ] **Step 8: Commit**

```bash
git add -A
git commit -m "feat(payments): keyed charge, signed event inbox, verified confirmation and late-capture refund"
```

---

### Task 12: Payment failure, retry window, unknown results and late capture (T09)

> **R2 tickets (Codex engineering review, 26 November 2026).** Each ticket is built test-first: write the acceptance test, watch it fail, then make the change. The owner builds, the reviewer reviews, and for anything that moves money the named human engineering owner signs off before merge. QA records the acceptance case only on the integrated build. Status: ticketed, not yet built or run.
>
> | Ticket | Case | Finding | Owner / reviewer | Acceptance test (write first) | Required change |
> |---|---|---|---|---|---|
> | R2-12a | A02, A04 | If the bank asks for customer action after cancellation was requested, `onActionRequired` can still hold stock and send an unusable prompt. | Finance / Orders | `payment-failure.test.ts`: "closes the order and sends no verification prompt when the bank asks for action after the buyer asked to cancel", in both event orders (cancel then action request; action request then cancel). Expect the hold released once, no `payment.action_required` notification after the cancel, and the provider intent canceled. | `onActionRequired` reads `cancel_requested_at` under the order lock. If set, it cancels the provider intent, closes the order as `canceled` and releases the hold instead of opening the action window. `cancelByCustomer` during `action_required` does the same. |
> | R2-12b | A03 | A queued retry can first reach the provider after its retry deadline. If expiry wins first, its pending operation stays open. | Finance / Orders | `payment-failure.test.ts`: "makes zero provider calls for a retry that is dispatched after its deadline, and closes its pending operation". Queue the retry, move the clock past the deadline, run the worker. Expect zero provider calls, the order `canceled` with `payment_retry_expired`, and the operation `abandoned`. | `claimDispatch` re-checks `retry_deadline_at` against the clock read after the order lock and suppresses the attempt when it has passed. The expiry handler marks any pending payment operation `abandoned` in the same transaction. |
> | R2-12c | A04 | The bank-action GET validates under the lock, waits on the provider, then returns a client secret without a final eligibility check. | Finance / Mobile / Web | `payment-failure.test.ts`: "returns 409 and no client secret when the order is canceled while the provider read is slow". Make the fake provider read wait, cancel during the wait. Also "returns 409 once the action window ends during the read". | After the provider read, re-lock the order, read the clock again and re-check status, `action_required` and the deadline. Return the secret only if all still hold; otherwise 409 `payment_action_unavailable`. |
>
> **R3 clarification (R2-12a).** Cancel the provider intent through `cancelPayment`: on `already_captured`, refund once through `requestRefund`; on `uncertain`, keep "cancellation requested" and retry.

**Files:**
- Modify (replace whole file): `apps/api/src/modules/payments/failure.ts`
- Create: `apps/api/src/modules/payments/retry.ts`
- Modify: `apps/api/src/modules/orders/routes.ts` (add `POST /v1/orders/:id/payment-retry`)
- Modify: `apps/api/src/modules/payments/routes.ts` (add `GET /v1/orders/:id/payment-action`, `POST /v1/orders/:id/payment-action/complete`)
- Modify: `apps/api/src/jobs/registry.ts` (add `order.retry_expiry`)
- Test: `apps/api/test/payments-recovery.test.ts`

**Interfaces:**
- Consumes: `applyChargeSnapshot` flow (Task 11), `releaseAndClose` (Task 8), `PAYMENT_POLICY` (Task 8).
- Produces:
  - `onDefiniteFailure(...)` (full p.10 behavior): opens a 5-minute retry window on the first verified failure, keeps the hold, enqueues `order.retry_expiry` (key `order.retry_expiry:{orderId}:{attemptNo}`). When retries are exhausted it releases the hold and cancels with `payment_failed`. A cancel-requested order is closed free.
  - `retryPayment(ctx, {orderId, paymentMethodRef?}) → { order; operationId }`. Errors: `410 retry_window_expired`, `409 attempt_in_progress`, `409 retry_not_available`, `409 retry_limit_reached`.
  - Job `order.retry_expiry` (`handleRetryExpiry`): releases and cancels with `payment_retry_expired`.
  - `onActionRequired(...)` (full, DL-07): holds the item in a 5-minute window while the customer verifies with the bank on the same charge, and keeps polling the provider.
  - `paymentActionFor(tx, {orderId, personId, clock})` (reads the clock after locking the order; refuses a canceled or expired order, A04) and `nudgePaymentAction(ctx, {orderId})`, behind `GET /v1/orders/:id/payment-action` (returns `{ provider, clientSecret, paymentMethodRef, until }`, customer only) and `POST /v1/orders/:id/payment-action/complete` (202).
  - `retryPayment` accepts `paymentMethodRef`, so the customer can switch cards after a definite failure.

- [ ] **Step 1: Write the failing test**

`apps/api/test/payments-recovery.test.ts`:
```ts
import { beforeEach, describe, expect, it } from 'vitest';
import { getAvailability } from '../src/modules/inventory/stock';
import { ACCOUNTS, accountBalance } from '../src/modules/ledger/journals';
import { accept, api, checkoutOne, deliverEvent, drain, getOrderAs, releaseToMaker, setupPayment, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../src/sandbox/seed';
import { freshWorld } from './helpers/sandbox';

let sb: Sandbox;
const P = SANDBOX_IDS.people;
const C = CATALOG_IDS;
const brownies = { makerId: C.makers.a, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };

beforeEach(async () => {
  ({ sb } = await freshWorld({ clockIso: '2026-12-07T15:00:00.000Z' }));
  await setupPayment(sb, P.buyer1);
  await setupPayment(sb, P.buyer2);
});

async function acceptedOrder(buyer = P.buyer1): Promise<string> {
  const id = (await checkoutOne(sb, buyer, brownies)).body.orders[0].sellerOrderId;
  await releaseToMaker(sb); // 15:05
  await accept(sb, P.makerA, id);
  await drain(sb);
  return id;
}
const order = async (id: string) => (await getOrderAs(sb, P.buyer1, id)).body;
const retry = (id: string) => api(sb, P.buyer1, 'POST', `/v1/orders/${id}/payment-retry`, {});
const attempt = async (id: string, n: number) => (await sb.deps.pool.query(`SELECT * FROM payment_attempts WHERE seller_order_id = $1 AND attempt_no = $2`, [id, n])).rows[0];

describe('definite failure and retry window', () => {
  it('keeps the hold for five minutes from the verified failure and confirms on a successful retry', async () => {
    sb.fake.scriptCharges('fail', 'succeed');
    const id = await acceptedOrder();
    const failed = await order(id);
    expect(failed).toMatchObject({ status: 'accepted', paymentStatus: 'definite_failure', deadlines: { retryDeadlineAt: '2026-12-07T15:10:00.000Z' } });
    expect(failed.nextActions).toEqual(['cancel', 'retry_payment']);
    expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ held: 1, available: 0 });
    sb.clock.advance(2 * 60_000);
    const res = await retry(id);
    expect(res.status).toBe(202);
    await drain(sb);
    expect(await order(id)).toMatchObject({ status: 'confirmed', paymentStatus: 'succeeded' });
    const second = await attempt(id, 2);
    expect(second.predecessor_id).toBe((await attempt(id, 1)).id);
    expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ onHand: 0, held: 0 });
  });

  it('releases the hold when the window ends without a retry', async () => {
    sb.fake.scriptCharges('fail');
    const id = await acceptedOrder();
    sb.clock.advance(5 * 60_000);
    await drain(sb);
    expect(await order(id)).toMatchObject({ status: 'canceled', cancelReason: 'payment_retry_expired' });
    expect((await getAvailability(sb.deps.pool, C.listings.brownies)).available).toBe(1);
    expect((await retry(id)).status).toBe(409);
  });

  it('releases immediately when the only retry also fails', async () => {
    sb.fake.scriptCharges('fail', 'fail');
    const id = await acceptedOrder();
    await retry(id);
    await drain(sb);
    expect(await order(id)).toMatchObject({ status: 'canceled', cancelReason: 'payment_failed' });
    expect((await getAvailability(sb.deps.pool, C.listings.brownies)).available).toBe(1);
  });

  it('uses now < deadline at the exact boundary', async () => {
    sb.fake.scriptCharges('fail', 'succeed');
    const id = await acceptedOrder();
    sb.clock.set('2026-12-07T15:10:00.000Z');
    const atDeadline = await retry(id);
    expect(atDeadline.status).toBe(410);
    expect(atDeadline.body.error.code).toBe('retry_window_expired');
    sb.clock.set('2026-12-07T15:09:59.999Z');
    expect((await retry(id)).status).toBe(202);
  });
});

describe('unknown results, in-flight cancellation and late capture', () => {
  it('shows "being verified", blocks any new charge, then confirms once after reconciliation', async () => {
    sb.fake.scriptCharges('lost_response');
    const id = await acceptedOrder();
    expect((await order(id)).paymentStatus).toBe('unknown');
    expect((await retry(id)).status).toBe(409);
    sb.clock.advance(30_000);
    await drain(sb);
    expect(await order(id)).toMatchObject({ status: 'confirmed', paymentStatus: 'succeeded' });
    expect(sb.fake.chargeCount()).toBe(1);
  });

  it('turns a cancel during payment into "cancellation requested", then refunds the success once', async () => {
    sb.fake.scriptCharges('processing');
    const id = await acceptedOrder();
    const v = (await order(id)).version;
    const requested = await api(sb, P.buyer1, 'POST', `/v1/orders/${id}/cancel`, { expectedVersion: v });
    expect(requested.body).toMatchObject({ status: 'accepted', cancellationRequested: true, nextActions: [] });
    const pi = (await attempt(id, 1)).provider_object_id;
    sb.fake.settleCharge(pi, 'succeeded');
    await deliverEvent(sb, 'charge.updated', pi);
    await drain(sb);
    const done = await order(id);
    expect(done).toMatchObject({ status: 'canceled', cancelReason: 'customer_free_cancel' });
    expect(done.payment.refunds).toEqual([expect.objectContaining({ amountMinor: 2120, status: 'settled', reason: 'canceled_during_payment' })]);
    expect((await getAvailability(sb.deps.pool, C.listings.brownies)).available).toBe(1);
  });

  it('refunds a late success in full after the unit was released and taken by another buyer', async () => {
    sb.fake.scriptCharges('fail', 'processing');
    const id = await acceptedOrder();
    await retry(id);
    await drain(sb);
    sb.clock.set('2026-12-07T15:10:00.000Z');
    await drain(sb); // retry window ends while attempt 2 is still processing
    expect((await order(id)).status).toBe('canceled');
    const other = await checkoutOne(sb, P.buyer2, brownies);
    expect(other.status).toBe(201);
    const pi = (await attempt(id, 2)).provider_object_id;
    sb.fake.settleCharge(pi, 'succeeded');
    await deliverEvent(sb, 'charge.updated', pi);
    await drain(sb);
    const late = await order(id);
    expect(late.payment.refunds).toEqual([expect.objectContaining({ amountMinor: 2120, status: 'settled', reason: 'retry_window_ended' })]);
    expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ onHand: 1, held: 1 });
    expect(await accountBalance(sb.deps.pool, ACCOUNTS.refundObligation)).toBe(0);
    expect(await accountBalance(sb.deps.pool, ACCOUNTS.commissionRevenue)).toBe(0);
    expect(sb.fake.calls.createRefund).toHaveLength(1);
  });

  it('refunds a success applied after the retry deadline even when the expiry job runs late (DL-20)', async () => {
    sb.fake.scriptCharges('fail', 'processing');
    const id = await acceptedOrder();
    await retry(id);
    await drain(sb);
    // A stalled worker holds the expiry job's lease, so nothing releases the hold on time.
    await sb.deps.pool.query(`UPDATE jobs SET status = 'leased', lease_expires_at = '2026-12-07T16:00:00Z' WHERE kind = 'order.retry_expiry'`);
    sb.clock.set('2026-12-07T15:10:00.000Z');
    const pi = (await attempt(id, 2)).provider_object_id;
    sb.fake.settleCharge(pi, 'succeeded');
    await deliverEvent(sb, 'charge.updated', pi);
    await drain(sb);
    const o = await order(id);
    expect(o).toMatchObject({ status: 'canceled', cancelReason: 'payment_retry_expired' });
    expect(o.payment.refunds).toEqual([expect.objectContaining({ amountMinor: 2120, status: 'settled', reason: 'retry_window_ended' })]);
    expect((await getAvailability(sb.deps.pool, C.listings.brownies)).available).toBe(1);
  });

  it('judges a payment result by the time read after it waited for the order lock (A03)', async () => {
    sb.fake.scriptCharges('fail', 'processing');
    const id = await acceptedOrder();
    await retry(id);
    await drain(sb);
    await sb.deps.pool.query(`UPDATE jobs SET status = 'leased', lease_expires_at = '2026-12-07T16:00:00Z' WHERE kind = 'order.retry_expiry'`);
    sb.clock.set('2026-12-07T15:09:59.999Z'); // the success arrives while the window is still open
    const pi = (await attempt(id, 2)).provider_object_id;
    sb.fake.settleCharge(pi, 'succeeded');
    await deliverEvent(sb, 'charge.updated', pi);
    const blocker = await sb.deps.pool.connect();
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM seller_orders WHERE id = $1 FOR UPDATE', [id]); // another transaction holds the order
    const applying = drain(sb);
    for (let i = 0; i < 100; i += 1) { // wait until the applier is blocked on that lock
      if ((await sb.deps.pool.query(`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`)).rows[0].n > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    sb.clock.set('2026-12-07T15:10:00.000Z'); // the deadline passes while it waits
    await blocker.query('COMMIT');
    blocker.release();
    await applying;
    await drain(sb);
    const o = await order(id);
    expect(o).toMatchObject({ status: 'canceled', cancelReason: 'payment_retry_expired' });
    expect(o.payment.refunds).toEqual([expect.objectContaining({ amountMinor: 2120, status: 'settled', reason: 'retry_window_ended' })]);
    expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ onHand: 1, held: 0 });
  });

  it('never opens a new window when the bank asks for verification after the retry deadline (DL-26)', async () => {
    sb.fake.scriptCharges('fail', 'processing');
    const id = await acceptedOrder();
    await retry(id);
    await drain(sb);
    await sb.deps.pool.query(`UPDATE jobs SET status = 'leased', lease_expires_at = '2026-12-07T16:00:00Z' WHERE kind = 'order.retry_expiry'`);
    sb.clock.set('2026-12-07T15:10:00.000Z');
    const pi = (await attempt(id, 2)).provider_object_id;
    sb.fake.requireAction(pi);
    await deliverEvent(sb, 'charge.updated', pi);
    await drain(sb);
    const closed = await order(id);
    expect(closed).toMatchObject({ status: 'canceled', cancelReason: 'payment_retry_expired', deadlines: { retryDeadlineAt: '2026-12-07T15:10:00.000Z' } });
    expect(closed.nextActions).toEqual([]);
    sb.fake.settleCharge(pi, 'succeeded'); // the customer finishes the bank check anyway
    await deliverEvent(sb, 'charge.updated', pi);
    await drain(sb);
    expect((await order(id)).payment.refunds).toEqual([expect.objectContaining({ amountMinor: 2120, status: 'settled' })]);
  });
});

describe('bank verification and changing the card (DL-07)', () => {
  it('waits for the customer to verify on the same charge, then confirms with no second charge', async () => {
    sb.fake.scriptCharges('requires_action');
    const id = await acceptedOrder();
    const o = await order(id);
    expect(o).toMatchObject({ status: 'accepted', paymentStatus: 'action_required', deadlines: { retryDeadlineAt: '2026-12-07T15:10:00.000Z' } });
    expect(o.nextActions).toEqual(['cancel', 'complete_payment_action']);
    const action = await api(sb, P.buyer1, 'GET', `/v1/orders/${id}/payment-action`);
    expect(action.body).toMatchObject({ provider: 'fake', clientSecret: expect.stringContaining('_secret_sandbox') });
    expect((await api(sb, P.buyer2, 'GET', `/v1/orders/${id}/payment-action`)).status).toBe(404);
    expect((await retry(id)).body.error.code).toBe('attempt_in_progress');
    sb.fake.settleCharge((await attempt(id, 1)).provider_object_id, 'succeeded'); // the customer passed the bank check
    expect((await api(sb, P.buyer1, 'POST', `/v1/orders/${id}/payment-action/complete`, {})).status).toBe(202);
    await drain(sb);
    expect(await order(id)).toMatchObject({ status: 'confirmed', paymentStatus: 'succeeded' });
    expect(sb.fake.chargeCount()).toBe(1);
  });

  it('turns a failed verification into a normal retry where the customer chooses another card', async () => {
    sb.fake.scriptCharges('requires_action');
    const id = await acceptedOrder();
    sb.fake.settleCharge((await attempt(id, 1)).provider_object_id, 'failed');
    await api(sb, P.buyer1, 'POST', `/v1/orders/${id}/payment-action/complete`, {});
    await drain(sb);
    expect((await order(id)).nextActions).toContain('retry_payment');
    expect((await api(sb, P.buyer1, 'POST', `/v1/orders/${id}/payment-retry`, { paymentMethodRef: 'pm_fake_other_card' })).status).toBe(202);
    await drain(sb);
    expect((await attempt(id, 2)).payment_method_ref).toBe('pm_fake_other_card');
    expect((await order(id)).status).toBe('confirmed');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/payments-recovery.test.ts`
Expected: FAIL. `payment-retry` returns 404 and there is no retry window.

- [ ] **Step 3: Replace the failure policy**

Replace `apps/api/src/modules/payments/failure.ts`:
```ts
import { addMs, isOpen } from '@sah/domain';
import type { Tx } from '../../db/pool';
import { PAYMENT_POLICY } from '../../policy';
import type { Deps } from '../../platform/deps';
import { enqueueJob } from '../../platform/jobs';
import { notify } from '../../platform/notifications';
import { settleOperation } from '../../platform/operations';
import { releaseAndClose } from '../orders/lifecycle';
import { makerPersonId, updateOrder, type OrderRow } from '../orders/repo';
import type { AttemptRow } from './attempts';
import type { ChargeSnapshot } from './provider';

/** p.10: a verified definite failure keeps the hold for a separate five-minute retry window. */
export async function onDefiniteFailure(tx: Tx, _deps: Deps, order: OrderRow, attempt: AttemptRow, snapshot: ChargeSnapshot, now: Date): Promise<string> {
  const failureCode = snapshot.failureCode ?? 'declined';
  await tx.query(`UPDATE payment_attempts SET status = 'definite_failure', failure_code = $2, resolved_at = $3, updated_at = $3 WHERE id = $1`, [attempt.id, failureCode, now]);
  const settle = (result: Record<string, unknown>) => attempt.operationId
    ? settleOperation(tx, { operationId: attempt.operationId, status: 'failed', result: { orderId: order.id, failureCode, ...result }, now })
    : Promise.resolve();

  if (order.status !== 'accepted') {
    await settle({ status: order.status });
    return 'failed_after_close';
  }
  if (order.cancelRequestedAt) {
    await releaseAndClose({ tx, now }, order, { status: 'canceled', reason: 'customer_free_cancel', actorId: null });
    await updateOrder(tx, order.id, { payment_status: 'definite_failure' });
    await settle({ status: 'canceled' });
    return 'canceled';
  }
  const retriesUsed = attempt.attemptNo - 1;
  if (retriesUsed < PAYMENT_POLICY.maxRetries) {
    const retryUntil = addMs(now, PAYMENT_POLICY.retryWindowMs);
    await updateOrder(tx, order.id, { payment_status: 'definite_failure', retry_deadline_at: retryUntil });
    await enqueueJob(tx, { kind: 'order.retry_expiry', operationKey: `order.retry_expiry:${order.id}:${attempt.attemptNo}`, payload: { orderId: order.id }, dueAt: retryUntil, now });
    await settle({ status: 'retry_available', retryUntil: retryUntil.toISOString() });
    await notify(tx, { recipientId: order.customerId, eventKey: `payment.failed:${attempt.id}`, kind: 'payment.failed_retry_available', payload: { orderId: order.id, retryUntil: retryUntil.toISOString() }, now });
    return 'retry_window_open';
  }
  await releaseAndClose({ tx, now }, order, { status: 'canceled', reason: 'payment_failed', actorId: null });
  await updateOrder(tx, order.id, { payment_status: 'definite_failure' });
  await settle({ status: 'canceled' });
  await notify(tx, { recipientId: order.customerId, eventKey: `payment.failed_final:${order.id}`, kind: 'payment.failed_final', payload: { orderId: order.id }, now });
  await notify(tx, { recipientId: await makerPersonId(tx, order.makerId), eventKey: `order.payment_failed:${order.id}`, kind: 'order.payment_failed', payload: { orderId: order.id }, now });
  return 'canceled';
}

/**
 * DL-07: the bank asks the customer to verify. Nothing is charged yet, the hold continues, and the customer
 * finishes on this same charge inside a 5-minute window (an already-open retry window is not extended).
 */
export async function onActionRequired(tx: Tx, _deps: Deps, order: OrderRow, attempt: AttemptRow, now: Date): Promise<string> {
  await tx.query(`UPDATE payment_attempts SET status = 'action_required', failure_code = 'authentication_required', updated_at = $2 WHERE id = $1`, [attempt.id, now]);
  // Keep polling the provider even if nobody calls "complete": a verification finished on the bank's page is still noticed.
  await enqueueJob(tx, {
    kind: 'payment.reconcile', operationKey: `payment.reconcile:${attempt.id}`, payload: { attemptId: attempt.id },
    dueAt: addMs(now, PAYMENT_POLICY.reconcileFirstDelayMs), now, maxAttempts: PAYMENT_POLICY.reconcileMaxAttempts,
  });
  if (order.status !== 'accepted') return 'action_required'; // already closed: a later success is refunded
  if (order.retryDeadlineAt && !isOpen(now, order.retryDeadlineAt)) {
    // DL-26: verification never extends a retry window that has already ended, even if the expiry job is late.
    await releaseAndClose({ tx, now }, order, { status: 'canceled', reason: 'payment_retry_expired', actorId: null });
    if (attempt.operationId) await settleOperation(tx, { operationId: attempt.operationId, status: 'failed', result: { orderId: order.id, status: 'canceled' }, now });
    await notify(tx, { recipientId: order.customerId, eventKey: `payment.retry_expired:${order.id}`, kind: 'payment.retry_expired', payload: { orderId: order.id }, now });
    return 'action_required'; // keep polling: a verification finished later is refunded
  }
  // Inside a retry window: keep its original deadline. First payment (no window yet): its own 5 minutes.
  const until = order.retryDeadlineAt ?? addMs(now, PAYMENT_POLICY.retryWindowMs);
  await updateOrder(tx, order.id, { payment_status: 'action_required', retry_deadline_at: until });
  await enqueueJob(tx, { kind: 'order.retry_expiry', operationKey: `order.retry_expiry:${order.id}:${attempt.attemptNo}`, payload: { orderId: order.id }, dueAt: until, now });
  await notify(tx, { recipientId: order.customerId, eventKey: `payment.action_required:${attempt.id}`, kind: 'payment.action_required', payload: { orderId: order.id, until: until.toISOString() }, now });
  return 'action_required';
}
```

- [ ] **Step 4: Implement retry and the expiry job**

`apps/api/src/modules/payments/retry.ts`:
```ts
import { isOpen } from '@sah/domain';
import { withTx } from '../../db/pool';
import type { TxContext } from '../../http/command';
import { PAYMENT_POLICY } from '../../policy';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { enqueueJob, RetryLater, type JobHandler } from '../../platform/jobs';
import { notify } from '../../platform/notifications';
import { createOperation } from '../../platform/operations';
import { releaseAndClose } from '../orders/lifecycle';
import { lockOrder, makerPersonId, updateOrder, type OrderRow } from '../orders/repo';

export async function retryPayment(ctx: TxContext, input: { orderId: string; paymentMethodRef?: string }): Promise<{ order: OrderRow; operationId: string }> {
  const { tx, actor } = ctx;
  const order = await lockOrder(tx, input.orderId);
  const now = ctx.deps.clock.now(); // A03: after the lock
  if (order.customerId !== actor.personId) throw err.notFound('order_not_found');
  if (order.status !== 'accepted' || !order.retryDeadlineAt) throw err.conflict('retry_not_available', { status: order.status, paymentStatus: order.paymentStatus });
  if (!isOpen(now, order.retryDeadlineAt)) throw err.gone('retry_window_expired', { retryDeadlineAt: order.retryDeadlineAt });
  if (order.paymentStatus === 'processing' || order.paymentStatus === 'unknown' || order.paymentStatus === 'action_required') throw err.conflict('attempt_in_progress');
  if (order.paymentStatus !== 'definite_failure') throw err.conflict('retry_not_available', { status: order.status, paymentStatus: order.paymentStatus });
  const last = (await tx.query<{ id: string; attemptNo: number }>(
    `SELECT id, attempt_no AS "attemptNo" FROM payment_attempts WHERE seller_order_id = $1 ORDER BY attempt_no DESC LIMIT 1`, [order.id])).rows[0];
  if (last.attemptNo - 1 >= PAYMENT_POLICY.maxRetries) throw err.conflict('retry_limit_reached');
  const operationId = await createOperation(tx, { kind: 'order.payment', subjectId: order.id, visibleTo: [order.customerId, await makerPersonId(tx, order.makerId)], now });
  const updated = await updateOrder(tx, order.id, { payment_status: 'processing', payment_operation_id: operationId });
  const attemptNo = last.attemptNo + 1;
  await enqueueJob(tx, {
    kind: 'payment.start', operationKey: `payment.start:${order.id}:${attemptNo}`,
    payload: { orderId: order.id, attemptNo, operationId, predecessorId: last.id, paymentMethodRef: input.paymentMethodRef ?? null }, dueAt: now, now,
  });
  await recordAudit(tx, { actorId: actor.personId, action: 'payment.retry_requested', subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId, after: { attemptNo }, at: now });
  return { order: updated, operationId };
}

/** The window from the verified failure ended: release the hold. A retry still in flight resolves later through the late-capture path. */
export const handleRetryExpiry: JobHandler = async (job, deps) => {
  const { orderId } = job.payload as { orderId: string };
  await withTx(deps.pool, async (tx) => {
    const order = await lockOrder(tx, orderId);
    const now = deps.clock.now(); // A03: after the lock
    if (order.status !== 'accepted' || !order.retryDeadlineAt || order.paymentStatus === 'succeeded') return;
    if (isOpen(now, order.retryDeadlineAt)) throw new RetryLater('retry window still open', order.retryDeadlineAt.getTime() - now.getTime());
    await releaseAndClose({ tx, now }, order, { status: 'canceled', reason: 'payment_retry_expired', actorId: null });
    await notify(tx, { recipientId: order.customerId, eventKey: `payment.retry_expired:${order.id}`, kind: 'payment.retry_expired', payload: { orderId: order.id }, now });
  });
};
```

Modify `apps/api/src/modules/orders/routes.ts`. Add `import { retryPayment } from '../payments/retry';` and append inside `orderRoutes`:
```ts
  app.post('/v1/orders/:orderId/payment-retry', command(deps, 'order.payment_retry', z.object({ paymentMethodRef: z.string().min(3).optional() }), async (ctx, { params, body }) => {
    const { order, operationId } = await retryPayment(ctx, { orderId: params.orderId, paymentMethodRef: body.paymentMethodRef });
    return accepted({ operationId, operationUrl: `/v1/operations/${operationId}`, order: await orderView(ctx.tx, order, 'customer', ctx.now) });
  }));
```

Add the bank-verification endpoints. Append to `apps/api/src/modules/payments/retry.ts`:
```ts
/** The customer's app needs the client secret to finish bank verification on the same charge. Customer-only, live window only. */
export async function paymentActionFor(db: Tx, input: { orderId: string; personId: string; clock: { now(): Date } }): Promise<{ objectId: string; paymentMethodRef: string; until: Date }> {
  const order = await lockOrder(db, input.orderId);
  const now = input.clock.now(); // A04: judged after the lock; a canceled or expired order offers no bank step
  if (order.customerId !== input.personId) throw err.notFound('order_not_found');
  if (order.status !== 'accepted' || order.paymentStatus !== 'action_required' || order.cancelRequestedAt || !order.retryDeadlineAt || !isOpen(now, order.retryDeadlineAt)) {
    throw err.conflict('no_payment_action', { status: order.status, paymentStatus: order.paymentStatus });
  }
  const a = (await db.query<{ objectId: string; paymentMethodRef: string }>(
    `SELECT provider_object_id AS "objectId", payment_method_ref AS "paymentMethodRef" FROM payment_attempts WHERE seller_order_id = $1 AND status = 'action_required'`, [order.id])).rows[0];
  if (!a?.objectId) throw err.conflict('no_payment_action');
  return { objectId: a.objectId, paymentMethodRef: a.paymentMethodRef, until: order.retryDeadlineAt };
}

/** "I finished the bank check": ask the reconcile job to look at the same charge now. Never creates a new charge. */
export async function nudgePaymentAction(ctx: TxContext, input: { orderId: string }): Promise<{ operationId: string | null }> {
  const order = await lockOrder(ctx.tx, input.orderId);
  if (order.customerId !== ctx.actor.personId) throw err.notFound('order_not_found');
  const a = (await ctx.tx.query<{ id: string }>(`SELECT id FROM payment_attempts WHERE seller_order_id = $1 AND status = 'action_required'`, [order.id])).rows[0];
  if (!a) throw err.conflict('no_payment_action');
  await ctx.tx.query(`UPDATE jobs SET due_at = $2, updated_at = $2 WHERE operation_key = $1 AND status = 'ready'`, [`payment.reconcile:${a.id}`, ctx.now]);
  return { operationId: order.paymentOperationId };
}
```
Add `import type { Tx } from '../../db/pool';` to the imports of `retry.ts`.

Modify `apps/api/src/modules/payments/routes.ts`. Add `import { nudgePaymentAction, paymentActionFor } from './retry';` and `import { command, accepted as acceptedResult } from '../../http/command';`, then append inside `paymentRoutes`:
```ts
  // Reads the provider (network) outside the transaction, after the scoped check inside it.
  app.get<{ Params: { orderId: string } }>('/v1/orders/:orderId/payment-action', async (req) => {
    const personId = requirePerson(req);
    const { objectId, paymentMethodRef, until } = await withTx(deps.pool, (tx) => paymentActionFor(tx, { orderId: req.params.orderId, personId, clock: deps.clock }));
    const charge = await deps.payments.retrieveCharge(objectId);
    if (charge.status !== 'requires_action' || !charge.clientSecret) throw err.conflict('no_payment_action', { providerStatus: charge.status });
    // The app confirms this same PaymentIntent on-session with the same saved card; no new charge is created.
    return { provider: deps.payments.name, clientSecret: charge.clientSecret, paymentMethodRef, until };
  });

  app.post('/v1/orders/:orderId/payment-action/complete', command(deps, 'order.payment_action_complete', z.object({}), async (ctx, { params }) =>
    acceptedResult(await nudgePaymentAction(ctx, { orderId: params.orderId }))));
```

Modify `apps/api/src/jobs/registry.ts`. Add `import { handleRetryExpiry } from '../modules/payments/retry';` and the entry `'order.retry_expiry': handleRetryExpiry,`.

- [ ] **Step 5: Run tests to verify they pass**

Run: `npx vitest run test/payments-recovery.test.ts`
Expected: PASS, 12 tests. Then `npm test -w @sah/api` → all green.

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat(payments): five-minute retry window, unknown-result reconciliation and late-capture refund"
```

---

### Task 13: Pickup handoff — code, dual confirmation and reviewed fallback (T11)

**Files:**
- Create: `apps/api/src/db/migrations/009_handoff.sql`
- Create: `apps/api/src/modules/handoff/code.ts`, `handoff.ts`, `routes.ts`
- Modify: `apps/api/src/routes.ts` (append `handoffRoutes`)
- Test: `apps/api/test/handoff.test.ts`

**Interfaces:**
- Consumes: `lockOrder`, `updateOrder`, `resolveViewer` (Task 8), `markPayableEarned` (Task 10), `requireOwnMaker` (Task 6), `requireAnyRole` (Task 5), `HANDOFF_POLICY`.
- Produces:
  - `handoffCodeFor(secret, orderId) → string` (6 digits), `codesMatch(a, b) → boolean`
  - `submitHandoffCode(ctx, {orderId, code}) → CommandResult` (200 / 422 `invalid_code` with `remainingAttempts` / 429 `code_locked` with `retryAt`). Failed attempts are committed.
  - `confirmHandoff(ctx, {orderId}) → { status: 'pending_other_party' | 'completed'; confirmedBy }`
  - `requestHandoffReview(ctx, {orderId, reason})`, `completeHandoffByReview(ctx, {orderId, evidenceNote})`
  - Routes: `GET /v1/orders/:id/handoff-code`, `POST /v1/orders/:id/handoffs/code`, `POST /v1/orders/:id/handoffs/confirm`, `POST /v1/orders/:id/handoffs/review-request`, `POST /v1/ops/orders/:id/handoffs/complete-review`

- [ ] **Step 1: Write the migration**

`apps/api/src/db/migrations/009_handoff.sql`:
```sql
CREATE TABLE handoff_code_attempts (
  seller_order_id uuid PRIMARY KEY REFERENCES seller_orders(id),
  failed_attempts int NOT NULL DEFAULT 0,
  locked_until timestamptz
);

CREATE TABLE handoff_confirmations (
  seller_order_id uuid NOT NULL REFERENCES seller_orders(id),
  party text NOT NULL CHECK (party IN ('customer', 'maker')),
  actor_id uuid NOT NULL REFERENCES persons(id),
  confirmed_at timestamptz NOT NULL,
  PRIMARY KEY (seller_order_id, party)
);

CREATE TABLE handoffs (
  seller_order_id uuid PRIMARY KEY REFERENCES seller_orders(id),
  method text NOT NULL CHECK (method IN ('code', 'dual_confirmation', 'support_review')),
  actor_id uuid NOT NULL REFERENCES persons(id),
  evidence_note text,
  completed_at timestamptz NOT NULL
);

CREATE TABLE handoff_review_requests (
  seller_order_id uuid PRIMARY KEY REFERENCES seller_orders(id),
  requested_by uuid NOT NULL REFERENCES persons(id),
  reason text NOT NULL,
  requested_at timestamptz NOT NULL,
  resolved_at timestamptz,
  resolved_by uuid REFERENCES persons(id)
);
```

- [ ] **Step 2: Write the failing test**

`apps/api/test/handoff.test.ts`:
```ts
import { beforeEach, describe, expect, it } from 'vitest';
import { handoffCodeFor } from '../src/modules/handoff/code';
import { api, getOrderAs, placeConfirmedOrder, setupPayment, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../src/sandbox/seed';
import { freshWorld } from './helpers/sandbox';

let sb: Sandbox;
const P = SANDBOX_IDS.people;
const C = CATALOG_IDS;
const brownies = { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };
const maamoul = { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 };

beforeEach(async () => {
  ({ sb } = await freshWorld({ clockIso: '2026-12-07T15:00:00.000Z' }));
  await setupPayment(sb, P.buyer1);
});
const code = (orderId: string) => handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, orderId);
const submit = (orderId: string, value: string, as = P.makerA) => api(sb, as, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code: value });

describe('pickup code', () => {
  it('rejects another order\'s code, completes with the right one, and earns the payable once', async () => {
    const a = await placeConfirmedOrder(sb, P.buyer1, brownies);
    const b = await placeConfirmedOrder(sb, P.buyer1, maamoul);
    expect((await api(sb, P.buyer1, 'GET', `/v1/orders/${a}/handoff-code`)).body.code).toBe(code(a));
    const wrong = await submit(a, code(b));
    expect(wrong.status).toBe(422);
    expect(wrong.body.error).toMatchObject({ code: 'invalid_code', remainingAttempts: 4 });
    const right = await submit(a, code(a));
    expect(right.body).toMatchObject({ status: 'completed', method: 'code', alreadyCompleted: false });
    expect((await submit(a, code(a))).body.alreadyCompleted).toBe(true);
    const payables = await sb.deps.pool.query(`SELECT status, amount_minor, eligible_at FROM payables WHERE seller_order_id = $1`, [a]);
    expect(payables.rows).toHaveLength(1);
    expect(payables.rows[0]).toMatchObject({ status: 'earned', amount_minor: 1680 });
    const audit = await sb.deps.pool.query(`SELECT actor_id, after FROM audit_events WHERE subject_id = $1 AND action = 'handoff.completed'`, [a]);
    expect(audit.rows).toEqual([{ actor_id: P.makerA, after: { method: 'code' } }]);
    expect((await getOrderAs(sb, P.buyer1, a)).body.status).toBe('completed');
  });

  it('locks after five wrong codes for fifteen minutes', async () => {
    const a = await placeConfirmedOrder(sb, P.buyer1, brownies);
    for (let i = 0; i < 5; i += 1) expect((await submit(a, '000000')).status).toBe(422);
    const locked = await submit(a, code(a));
    expect(locked.status).toBe(429);
    expect(locked.body.error.code).toBe('code_locked');
    sb.clock.advance(15 * 60_000);
    expect((await submit(a, code(a))).body.status).toBe('completed');
  });

  it('keeps the code private to the customer and the action to the order\'s maker', async () => {
    const a = await placeConfirmedOrder(sb, P.buyer1, brownies);
    expect((await api(sb, P.makerA, 'GET', `/v1/orders/${a}/handoff-code`)).status).toBe(404);
    expect((await api(sb, P.buyer2, 'GET', `/v1/orders/${a}/handoff-code`)).status).toBe(404);
    expect((await submit(a, code(a), P.makerB)).status).toBe(404);
  });
});

describe('fallbacks', () => {
  it('needs both independent confirmations', async () => {
    const a = await placeConfirmedOrder(sb, P.buyer1, brownies);
    const confirm = (as: string) => api(sb, as, 'POST', `/v1/orders/${a}/handoffs/confirm`, {});
    expect((await confirm(P.buyer1)).body).toEqual({ status: 'pending_other_party', confirmedBy: ['customer'] });
    expect((await confirm(P.buyer1)).body.status).toBe('pending_other_party');
    expect((await confirm(P.makerA)).body).toEqual({ status: 'completed', confirmedBy: ['customer', 'maker'] });
    const h = await sb.deps.pool.query(`SELECT method FROM handoffs WHERE seller_order_id = $1`, [a]);
    expect(h.rows[0].method).toBe('dual_confirmation');
  });

  it('routes an unresolved handoff to a scoped support review', async () => {
    const a = await placeConfirmedOrder(sb, P.buyer1, brownies);
    await api(sb, P.buyer1, 'POST', `/v1/orders/${a}/handoffs/review-request`, { reason: 'maker phone died, cannot enter code' });
    expect((await api(sb, P.makerA, 'POST', `/v1/ops/orders/${a}/handoffs/complete-review`, { evidenceNote: 'x' })).status).toBe(403);
    const done = await api(sb, P.support, 'POST', `/v1/ops/orders/${a}/handoffs/complete-review`, { evidenceNote: 'Both parties confirmed by phone at 15:20' });
    expect(done.body).toMatchObject({ status: 'completed', method: 'support_review' });
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npx vitest run test/handoff.test.ts`
Expected: FAIL, handoff module missing.

- [ ] **Step 4: Implement codes and handoff**

`apps/api/src/modules/handoff/code.ts`:
```ts
import { createHmac, timingSafeEqual } from 'node:crypto';

/** Derived, not stored: the customer can re-open it on any device and nothing at rest reveals it (DL-11). */
export function handoffCodeFor(secret: string, orderId: string): string {
  const mac = createHmac('sha256', secret).update(`handoff:${orderId}`).digest();
  return String(mac.readUInt32BE(0) % 1_000_000).padStart(6, '0');
}

export function codesMatch(expected: string, given: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(given.trim());
  return a.length === b.length && timingSafeEqual(a, b);
}
```

`apps/api/src/modules/handoff/handoff.ts`:
```ts
import { addMs, isOpen } from '@sah/domain';
import type { Tx } from '../../db/pool';
import { ok, type TxContext } from '../../http/command';
import { HANDOFF_POLICY } from '../../policy';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import type { CommandResult } from '../../platform/idempotency';
import { notify } from '../../platform/notifications';
import { appendOutbox } from '../../platform/outbox';
import { requireOwnMaker } from '../catalog/makers';
import { requireAnyRole } from '../identity/actor';
import { markPayableEarned } from '../ledger/payables';
import { lockOrder, makerPersonId, resolveViewer, updateOrder, type OrderRow } from '../orders/repo';
import { codesMatch, handoffCodeFor } from './code';

type Method = 'code' | 'dual_confirmation' | 'support_review';

async function completeHandoff(tx: Tx, order: OrderRow, input: { method: Method; actorId: string; evidenceNote?: string | null; now: Date }): Promise<boolean> {
  const ins = await tx.query(
    `INSERT INTO handoffs (seller_order_id, method, actor_id, evidence_note, completed_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (seller_order_id) DO NOTHING`,
    [order.id, input.method, input.actorId, input.evidenceNote ?? null, input.now],
  );
  if (!ins.rowCount) return false;
  const updated = await updateOrder(tx, order.id, { status: 'completed', completed_at: input.now, terminal_at: input.now });
  await markPayableEarned(tx, { sellerOrderId: order.id, now: input.now });
  await recordAudit(tx, { actorId: input.actorId, action: 'handoff.completed', subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId, after: { method: input.method }, at: input.now });
  await appendOutbox(tx, { eventType: 'order.completed', aggregateType: 'seller_order', aggregateId: order.id, aggregateVersion: updated.version, marketId: order.marketId, payload: { method: input.method }, occurredAt: input.now });
  for (const recipientId of [order.customerId, await makerPersonId(tx, order.makerId)]) {
    await notify(tx, { recipientId, eventKey: `order.completed:${order.id}`, kind: 'order.completed', payload: { orderId: order.id }, now: input.now });
  }
  return true;
}

async function existingMethod(tx: Tx, orderId: string): Promise<Method | null> {
  return (await tx.query(`SELECT method FROM handoffs WHERE seller_order_id = $1`, [orderId])).rows[0]?.method ?? null;
}

export async function submitHandoffCode(ctx: TxContext, input: { orderId: string; code: string }): Promise<CommandResult> {
  const { tx, actor, now, deps } = ctx;
  const maker = await requireOwnMaker(tx, actor);
  const order = await lockOrder(tx, input.orderId);
  if (order.makerId !== maker.id || order.status === 'held') throw err.notFound('order_not_found');
  if (order.status === 'completed') return ok({ status: 'completed', method: await existingMethod(tx, order.id), alreadyCompleted: true });
  if (order.status !== 'confirmed') throw err.conflict('handoff_not_available', { status: order.status });
  await tx.query(`INSERT INTO handoff_code_attempts (seller_order_id) VALUES ($1) ON CONFLICT DO NOTHING`, [order.id]);
  const att = (await tx.query<{ failed: number; lockedUntil: Date | null }>(
    `SELECT failed_attempts AS failed, locked_until AS "lockedUntil" FROM handoff_code_attempts WHERE seller_order_id = $1 FOR UPDATE`, [order.id])).rows[0];
  if (att.lockedUntil && isOpen(now, att.lockedUntil)) {
    return { statusCode: 429, body: { error: { code: 'code_locked', messageKey: 'errors.code_locked', retryAt: att.lockedUntil } } };
  }
  if (!codesMatch(handoffCodeFor(deps.config.HANDOFF_CODE_SECRET, order.id), input.code)) {
    const failures = att.failed + 1;
    if (failures >= HANDOFF_POLICY.codeMaxFailures) {
      await tx.query(`UPDATE handoff_code_attempts SET failed_attempts = 0, locked_until = $2 WHERE seller_order_id = $1`, [order.id, addMs(now, HANDOFF_POLICY.codeLockMs)]);
    } else {
      await tx.query(`UPDATE handoff_code_attempts SET failed_attempts = $2 WHERE seller_order_id = $1`, [order.id, failures]);
    }
    await recordAudit(tx, { actorId: actor.personId, action: 'handoff.code_rejected', subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId, at: now });
    // Returned, not thrown, so the failed-attempt counter commits.
    return { statusCode: 422, body: { error: { code: 'invalid_code', messageKey: 'errors.invalid_code', remainingAttempts: Math.max(0, HANDOFF_POLICY.codeMaxFailures - failures) } } };
  }
  const created = await completeHandoff(tx, order, { method: 'code', actorId: actor.personId, now });
  return ok({ status: 'completed', method: 'code', alreadyCompleted: !created });
}

export async function confirmHandoff(ctx: TxContext, input: { orderId: string }) {
  const { tx, actor, now } = ctx;
  const order = await lockOrder(tx, input.orderId);
  const party = await resolveViewer(tx, order, actor);
  const parties = async () => (await tx.query<{ party: string }>(`SELECT party FROM handoff_confirmations WHERE seller_order_id = $1 ORDER BY party`, [order.id])).rows.map((r) => r.party);
  if (order.status === 'completed') return { status: 'completed', confirmedBy: await parties() };
  if (order.status !== 'confirmed') throw err.conflict('handoff_not_available', { status: order.status });
  await tx.query(`INSERT INTO handoff_confirmations (seller_order_id, party, actor_id, confirmed_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, [order.id, party, actor.personId, now]);
  const confirmedBy = await parties();
  if (confirmedBy.includes('customer') && confirmedBy.includes('maker')) {
    await completeHandoff(tx, order, { method: 'dual_confirmation', actorId: actor.personId, now });
    return { status: 'completed', confirmedBy };
  }
  return { status: 'pending_other_party', confirmedBy };
}

export async function requestHandoffReview(ctx: TxContext, input: { orderId: string; reason: string }) {
  const { tx, actor, now } = ctx;
  const order = await lockOrder(tx, input.orderId);
  await resolveViewer(tx, order, actor);
  if (order.status !== 'confirmed') throw err.conflict('handoff_not_available', { status: order.status });
  await tx.query(`INSERT INTO handoff_review_requests (seller_order_id, requested_by, reason, requested_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, [order.id, actor.personId, input.reason, now]);
  await recordAudit(tx, { actorId: actor.personId, action: 'handoff.review_requested', subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId, reason: input.reason, at: now });
  return { status: 'review_requested' };
}

export async function completeHandoffByReview(ctx: TxContext, input: { orderId: string; evidenceNote: string }) {
  const { tx, actor, now } = ctx;
  const order = await lockOrder(tx, input.orderId);
  requireAnyRole(actor, ['OPS', 'SUP', 'LEAD'], order.marketId);
  if (actor.personId === order.customerId || actor.personId === (await makerPersonId(tx, order.makerId))) throw err.forbidden('reviewer_is_party');
  const req = await tx.query(`SELECT 1 FROM handoff_review_requests WHERE seller_order_id = $1 AND resolved_at IS NULL FOR UPDATE`, [order.id]);
  if (!req.rowCount) throw err.conflict('no_open_review_request');
  if (order.status !== 'confirmed') throw err.conflict('handoff_not_available', { status: order.status });
  await completeHandoff(tx, order, { method: 'support_review', actorId: actor.personId, evidenceNote: input.evidenceNote, now });
  await tx.query(`UPDATE handoff_review_requests SET resolved_at = $2, resolved_by = $3 WHERE seller_order_id = $1`, [order.id, now, actor.personId]);
  return { status: 'completed', method: 'support_review' };
}
```

- [ ] **Step 5: Implement routes**

`apps/api/src/modules/handoff/routes.ts`:
```ts
import { z } from 'zod';
import { command, ok, query } from '../../http/command';
import { err } from '../../platform/errors';
import type { RouteModule } from '../../routes';
import { getOrder, resolveViewer } from '../orders/repo';
import { handoffCodeFor } from './code';
import { completeHandoffByReview, confirmHandoff, requestHandoffReview, submitHandoffCode } from './handoff';

export const handoffRoutes: RouteModule = (app, deps) => {
  app.get('/v1/orders/:orderId/handoff-code', query(deps, async ({ tx, actor }, { params }) => {
    const order = await getOrder(tx, params.orderId);
    if ((await resolveViewer(tx, order, actor)) !== 'customer') throw err.notFound('order_not_found');
    if (order.status !== 'confirmed') throw err.conflict('code_not_available', { status: order.status });
    return { code: handoffCodeFor(deps.config.HANDOFF_CODE_SECRET, order.id) };
  }));

  app.post('/v1/orders/:orderId/handoffs/code', command(deps, 'handoff.code', z.object({ code: z.string().min(4).max(12) }),
    (ctx, { params, body }) => submitHandoffCode(ctx, { orderId: params.orderId, code: body.code })));

  app.post('/v1/orders/:orderId/handoffs/confirm', command(deps, 'handoff.confirm', z.object({}),
    async (ctx, { params }) => ok(await confirmHandoff(ctx, { orderId: params.orderId }))));

  app.post('/v1/orders/:orderId/handoffs/review-request', command(deps, 'handoff.review_request', z.object({ reason: z.string().min(3).max(500) }),
    async (ctx, { params, body }) => ok(await requestHandoffReview(ctx, { orderId: params.orderId, reason: body.reason }))));

  app.post('/v1/ops/orders/:orderId/handoffs/complete-review', command(deps, 'handoff.complete_review', z.object({ evidenceNote: z.string().min(1).max(1000) }),
    async (ctx, { params, body }) => ok(await completeHandoffByReview(ctx, { orderId: params.orderId, evidenceNote: body.evidenceNote }))));
};
```

Modify `apps/api/src/routes.ts`. Add `import { handoffRoutes } from './modules/handoff/routes';` and append `handoffRoutes,`.

- [ ] **Step 6: Run tests to verify they pass**

Run: `npx vitest run test/handoff.test.ts`
Expected: PASS, 5 tests. Then `npm test -w @sah/api` → all green.

- [ ] **Step 7: Commit**

```bash
git add -A
git commit -m "feat(handoff): HMAC pickup code with lockout, dual confirmation and support review fallback"
```

---

### Task 14: Maker-cancel refund and provider reconciliation (T13)

> **R2 tickets (Codex engineering review, 26 November 2026).** Each ticket is built test-first: write the acceptance test, watch it fail, then make the change. The owner builds, the reviewer reviews, and for anything that moves money the named human engineering owner signs off before merge. QA records the acceptance case only on the integrated build. Status: ticketed, not yet built or run.
>
> | Ticket | Case | Finding | Owner / reviewer | Acceptance test (write first) | Required change |
> |---|---|---|---|---|---|
> | R2-14a | A05, A12 | Unique content digests drop a report that goes A, then B, then back to A, so B stays current. Equal import times are tie-broken by a random UUID. | Finance / Platform | `reconciliation.test.ts`: "ends at A when a report goes A, then B, then A again"; "picks the same current observation every time for two imports with equal report times"; "adds nothing for an identical replay". | Keep distinct payloads in `provider_balance_observations` (unique by digest), and record every confirmation in `provider_observation_confirmations (observation_id, import_id, reported_at, import_seq)`. The current observation is the latest confirmation ordered by `(reported_at, import_seq, observation_id)`, a deterministic order. |
> | R2-14b | A05 | The fee test changes net while the fake's fee field stays the same. | Finance / QA | `fake-provider.test.ts`: "reports fee and net together, so amount = fee + net in every observation". Then the existing $0.91 → $0.70 → $0.75 test uses coherent observations. | `setFee(transactionId, feeMinor)` in the fake updates fee and net together. Observations whose fee and net do not add up to the amount are rejected at import. |
> | R2-14c | A05 | A 91¢ fee corrected to 70¢ before the maker cancels: the cancel path still reads the original 91¢. | Finance / human engineering owner | `reconciliation.test.ts`: "charges the maker 70¢ when the fee was corrected to 70¢ before the maker canceled"; "also ends at 70¢ when the correction arrives after the cancel"; "posts nothing for a stale or repeated correction". | The maker-cancel path reads the effective (current) fee under the attempt lock. A later correction posts only the difference from the amount already charged to the maker, keyed by observation, so a stale or repeated correction posts nothing. |
> | R2-14d | A08, A12 | Some charge and refund joins and exception identities omit provider, account, environment, currency or the balance transaction. The exceptions route also lets OWN read the unattributed queue, which was specified as platform-FIN only. | Finance / Lead | `reconciliation.test.ts`: "keeps two markets apart when their provider object IDs overlap, and never matches a different currency"; "lets only a platform-wide FIN read the unattributed queue (OWN and a market FIN get 403)". | Join and key on `(provider, account_id, environment, currency, balance_transaction_id)` everywhere. The unattributed queue requires a platform-wide FIN grant on every route. |
> | R2-14e | A08, A12 | A run covering the same date is not evidence that a run matched a given movement. | Finance / QA | `reconciliation.test.ts`: "records which run matched which observation and with what outcome"; the money trail lists those matches. | New table `reconciliation_matches (run_id, observation_id, seller_order_id, outcome, matched_at)`, written by `runReconciliation`, read by `moneyTrail`. |
> | R2-14f | A12 | Late reports by re-running the day: accepted for the sandbox. Old or unmatched movements need an owner, the imported interval must be recorded, and repeated runs must keep totals. | Finance / founders (DL-42) | `reconciliation.test.ts`: "keeps the same totals when the same day is run twice, and records both imported intervals"; "assigns an unmatched old movement to the Finance queue with an owner". | Runs store `imported_from` and `imported_to`. Unmatched movements older than the window get `owner_role = FIN`. Before live use, DL-42 must say how Finance finds late records that never produced an exception. |
> | R2-14g | A08 | The staff view must show the journal, maker payable and adjustments beside the charge, refund and balance transaction. | Finance (server) / Web (Plan 02 Task 8) | `reconciliation.test.ts`: "returns journals, maker payable and adjustments in the money trail". Plan 02 web test: "shows journal lines, maker payable and adjustments in the money trail". | `moneyTrail` adds `journals[]`, `makerPayable` and `adjustments[]`; the shared `MoneyTrail` schema and the staff console section render them. |
>
> **R3 clarification (R2-14a, R2-14c).** Add the test "posts the last 21¢ exactly once when a fee goes 91¢, then 70¢, then 91¢ again, with one import delayed and one repeated": the maker's final fee debit is 91¢.

**Files:**
- Create: `apps/api/src/db/migrations/010_reconciliation.sql`
- Create: `apps/api/src/modules/orders/maker-cancel.ts`
- Modify: `apps/api/src/modules/ledger/postings.ts` (append `postMakerCancelReversal`, `chargeMakerProcessorCost`)
- Modify: `apps/api/src/modules/orders/routes.ts` (add `POST /v1/orders/:id/maker-cancel`)
- Create: `apps/api/src/modules/reconciliation/reconcile.ts`, `routes.ts`
- Modify: `apps/api/src/routes.ts` (append `reconciliationRoutes`)
- Modify (replace whole file): `apps/api/src/modules/payments/fees.ts` (late fee charged to a canceling maker)
- Modify: `apps/api/src/modules/payments/refunds.ts` (append `retryFailedRefund`)
- Test: `apps/api/test/maker-cancel-recon.test.ts`

**Interfaces:**
- Consumes: `recordDisposition` (Task 7), `reversePayable`, `postJournal`, `ACCOUNTS` (Task 10), `requestRefund` (Task 11), `requireAnyRole` (Task 5).
- Produces:
  - `cancelByMaker(ctx, {orderId, expectedVersion, reason, disposition}) → OrderRow`. Refunds `totalMinor` once (remedy key `maker-cancel:{orderId}`). Reverses commission, service fee and the maker payable. Charges the maker the actual fee as a `maker_adjustments` row (key `maker-processor-cost:{orderId}`).
  - `runReconciliation(deps, actor, {marketId, localDate})` → `{ runId; marketId; localDate; timeZone; rangeFrom; rangeTo; imported; importedNew; matched; openExceptions; ledger }` (FIN for that market, A12). The window is the market-local day as a half-open UTC interval. Only a platform-wide FIN imports provider reports, with a 2-hour overlap; re-running a day backfills it. Each distinct observation of a balance transaction is stored once (`provider_balance_observations`), so a revised fee is a new observation and an identical replay adds nothing. Matching uses each transaction's latest observation, this market's orders only, and refuses a different currency (`currency_mismatch`). A movement with no order goes to the restricted queue (no market, platform FIN only). Exception keys include expected and observed amounts, so a changed difference opens a new exception; a later import resolves a `missing_provider` timing exception. `ledger` lists opening, movements and closing per account for this market's currency.
  - `moneyTrail(db, actor, orderId)` via `GET /v1/ops/orders/:id/money-trail` (OWN, FIN or OPS in the order's market, A08): charges and refunds with provider IDs, the provider's balance transactions, journals, payable, maker adjustments, covering reconciliation runs and open exceptions.
  - `explainException(tx, actor, {exceptionId, explanation, feeCorrectionMinor?, now})` (FIN only). Posts a `recon-correction:{id}` journal when a correction is given.
  - Reconciliation records a fee the provider reports late (DL-23) instead of flagging it. A fee correction on a maker-canceled order is also charged to the maker.
  - `retryFailedRefund(tx, actor, {refundId, reason, now})` (FIN only, DL-22): re-sends a provider-failed refund once, under a new key, linked to the failed one, and never above the captured amount.
  - Routes: `POST /v1/ops/reconciliation/runs {marketId, localDate}`, `GET /v1/ops/reconciliation/exceptions`, `POST /v1/ops/reconciliation/exceptions/:id/explain`, `POST /v1/ops/refunds/:id/retry`

- [ ] **Step 1: Write the migration**

`apps/api/src/db/migrations/010_reconciliation.sql`:
```sql
-- A12: a run covers one market-local business day, stored with the UTC interval it resolved to.
CREATE TABLE reconciliation_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  provider_account text NOT NULL,
  environment text NOT NULL,
  market_id uuid NOT NULL REFERENCES markets(id),
  local_date date NOT NULL,
  time_zone text NOT NULL,
  range_from timestamptz NOT NULL,
  range_to timestamptz NOT NULL,
  imported_from timestamptz, -- the provider window this run imported (null when the runner may not import)
  imported_to timestamptz,
  started_by uuid NOT NULL REFERENCES persons(id),
  started_at timestamptz NOT NULL,
  finished_at timestamptz,
  matched_count int,
  exception_count int,
  imported_new int
);

-- Every distinct observation of a provider balance transaction, once each (A05, A12). A revised fee or net under the same
-- transaction ID is a new row; an identical replay or an overlapping import adds nothing. The latest observation is current.
CREATE TABLE provider_balance_observations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  provider_account text NOT NULL,
  environment text NOT NULL,
  transaction_id text NOT NULL,
  object_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('charge', 'refund')),
  amount_minor int NOT NULL,
  fee_minor int NOT NULL,
  net_minor int NOT NULL,
  currency char(3) NOT NULL,
  provider_created_at timestamptz NOT NULL,
  observation_digest text NOT NULL,
  first_run_id uuid NOT NULL REFERENCES reconciliation_runs(id),
  observed_at timestamptz NOT NULL,
  UNIQUE (provider, provider_account, environment, transaction_id, observation_digest)
);
CREATE INDEX provider_balance_observations_latest ON provider_balance_observations (transaction_id, observed_at DESC);
CREATE INDEX provider_balance_observations_object ON provider_balance_observations (object_id);
CREATE INDEX provider_balance_observations_time ON provider_balance_observations (provider_created_at);

CREATE TABLE reconciliation_exceptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  exception_key text NOT NULL UNIQUE,
  first_run_id uuid NOT NULL REFERENCES reconciliation_runs(id),
  last_seen_run_id uuid NOT NULL REFERENCES reconciliation_runs(id),
  kind text NOT NULL CHECK (kind IN ('missing_internal', 'missing_provider', 'amount_mismatch', 'net_mismatch', 'currency_mismatch')),
  market_id uuid REFERENCES markets(id), -- null: not yet attributable to a market; platform FIN only
  provider_object_id text NOT NULL,
  seller_order_id uuid REFERENCES seller_orders(id),
  currency char(3) NOT NULL,
  expected_minor int,
  actual_minor int,
  owner_id uuid NOT NULL REFERENCES persons(id),
  status text NOT NULL CHECK (status IN ('open', 'explained', 'resolved')), -- resolved = matched by a later provider import
  explanation text,
  correction_journal_id uuid REFERENCES journals(id),
  opened_at timestamptz NOT NULL,
  resolved_at timestamptz,
  resolved_by uuid REFERENCES persons(id)
);
```

- [ ] **Step 2: Write the failing test**

`apps/api/test/maker-cancel-recon.test.ts`:
```ts
import { beforeEach, describe, expect, it } from 'vitest';
import { getAvailability } from '../src/modules/inventory/stock';
import { ACCOUNTS, accountBalance } from '../src/modules/ledger/journals';
import { jobHandlers } from '../src/jobs/registry';
import { api, checkoutOne, drain, getOrderAs, placeConfirmedOrder, releaseToMaker, setupPayment, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../src/sandbox/seed';
import { freshWorld } from './helpers/sandbox';

let sb: Sandbox;
const P = SANDBOX_IDS.people;
const C = CATALOG_IDS;
const brownies = { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };
const DAY = { marketId: SANDBOX_IDS.markets.pilot, localDate: '2026-12-07' }; // one New York business day (A12)

beforeEach(async () => {
  ({ sb } = await freshWorld({ clockIso: '2026-12-07T15:00:00.000Z' }));
  await setupPayment(sb, P.buyer1);
});
const bal = (account: string, owner?: string) => accountBalance(sb.deps.pool, account, owner);

describe('maker cancellation', () => {
  it('refunds the full amount once, removes commission and charges the maker only the actual processor fee', async () => {
    const id = await placeConfirmedOrder(sb, P.buyer1, brownies);
    const v = (await getOrderAs(sb, P.makerA, id)).body.version;
    const res = await api(sb, P.makerA, 'POST', `/v1/orders/${id}/maker-cancel`, { expectedVersion: v, reason: 'oven failure', disposition: 'return_to_stock' });
    expect(res.body).toMatchObject({ status: 'canceled', cancelReason: 'maker_canceled' });
    await drain(sb);
    const refundRow = (await sb.deps.pool.query(`SELECT id, status, amount_minor FROM refunds WHERE seller_order_id = $1`, [id])).rows;
    expect(refundRow).toEqual([expect.objectContaining({ status: 'settled', amount_minor: 2120 })]);
    await jobHandlers['refund.send']({ id: 'replay', kind: 'refund.send', operationKey: 'replay', payload: { refundId: refundRow[0].id }, attempts: 1, maxAttempts: 1, dueAt: sb.clock.now() }, sb.deps);
    expect(sb.fake.calls.createRefund).toHaveLength(1);
    expect(await bal(ACCOUNTS.commissionRevenue)).toBe(0);
    expect(await bal(ACCOUNTS.serviceFeeRevenue)).toBe(0);
    expect(await bal(ACCOUNTS.refundObligation)).toBe(0);
    expect(await bal(ACCOUNTS.makerPayable, C.makers.a)).toBe(91); // maker owes the $0.91 actual fee
    const statement = (await api(sb, P.makerA, 'GET', '/v1/maker/statement')).body;
    expect(statement.adjustments).toEqual([expect.objectContaining({ sellerOrderId: id, amountMinor: -91, reason: 'unrecovered_processor_cost' })]);
    expect(statement.lines[0]).toMatchObject({ payableStatus: 'reversed', earningReason: 'order_reversed' });
    expect((await getAvailability(sb.deps.pool, C.listings.brownies)).available).toBe(1);
    // A08: the founders can trace the whole money trail from one screen.
    const run = await api(sb, P.founderA, 'POST', '/v1/ops/reconciliation/runs', DAY);
    const trail = (await api(sb, P.founderA, 'GET', `/v1/ops/orders/${id}/money-trail`)).body;
    expect(trail.charges).toEqual([expect.objectContaining({ status: 'succeeded', amountMinor: 2120, feeMinor: 91 })]);
    expect(trail.refunds).toEqual([expect.objectContaining({ status: 'settled', amountMinor: 2120 })]);
    expect(trail.providerTransactions.map((t: { kind: string; amountMinor: number }) => [t.kind, t.amountMinor]).sort()).toEqual([['charge', 2120], ['refund', -2120]]);
    expect(trail.makerAdjustments).toEqual([expect.objectContaining({ amountMinor: -91 })]);
    expect(trail.reconciliationRuns.map((r: { runId: string }) => r.runId)).toContain(run.body.runId);
    expect((await api(sb, P.buyer1, 'GET', `/v1/ops/orders/${id}/money-trail`)).status).toBe(403);
  });

  it('is available only to the order\'s maker on a confirmed order', async () => {
    const pending = (await checkoutOne(sb, P.buyer1, { ...brownies })).body.orders[0].sellerOrderId;
    await releaseToMaker(sb);
    const v = (await getOrderAs(sb, P.makerA, pending)).body.version;
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${pending}/maker-cancel`, { expectedVersion: v, reason: 'x', disposition: 'waste' })).status).toBe(409);
    expect((await api(sb, P.makerB, 'POST', `/v1/orders/${pending}/maker-cancel`, { expectedVersion: v, reason: 'x', disposition: 'waste' })).status).toBe(404);
  });
});

describe('reconciliation', () => {
  it('keeps a one-cent break open with an owner until FIN explains it, across replays', async () => {
    const id = await placeConfirmedOrder(sb, P.buyer1, brownies);
    const pi = (await sb.deps.pool.query(`SELECT provider_object_id FROM payment_attempts WHERE seller_order_id = $1`, [id])).rows[0].provider_object_id;
    sb.fake.overrideNet(pi, -1);
    const first = await api(sb, P.founderA, 'POST', '/v1/ops/reconciliation/runs', DAY);
    expect(first.body.openExceptions).toEqual([expect.objectContaining({ kind: 'net_mismatch', providerObjectId: pi, expectedMinor: 2029, actualMinor: 2028, ownerId: P.founderA, status: 'open' })]);
    const again = await api(sb, P.founderA, 'POST', '/v1/ops/reconciliation/runs', DAY);
    expect(again.body.openExceptions.map((e: { id: string }) => e.id)).toEqual(first.body.openExceptions.map((e: { id: string }) => e.id));
    const exceptionId = first.body.openExceptions[0].id;
    expect((await api(sb, P.support, 'POST', `/v1/ops/reconciliation/exceptions/${exceptionId}/explain`, { explanation: 'x' })).status).toBe(403);
    const explained = await api(sb, P.founderA, 'POST', `/v1/ops/reconciliation/exceptions/${exceptionId}/explain`, { explanation: 'Provider report shows fee $0.92', feeCorrectionMinor: 1 });
    expect(explained.body).toMatchObject({ status: 'explained' });
    const after = await api(sb, P.founderA, 'POST', '/v1/ops/reconciliation/runs', DAY);
    expect(after.body).toMatchObject({ matched: 1, openExceptions: [] });
    expect(await bal(ACCOUNTS.processingExpense)).toBe(92);
  });

  it('flags a provider charge that has no internal record', async () => {
    await sb.fake.createCharge({ operationKey: 'stray', amountMinor: 500, currency: 'USD', customerRef: 'cus_x', paymentMethodRef: 'pm_fake_visa', metadata: {} });
    const res = await api(sb, P.founderA, 'POST', '/v1/ops/reconciliation/runs', DAY);
    expect(res.body.openExceptions).toEqual([expect.objectContaining({ kind: 'missing_internal', actualMinor: 500 })]);
  });
});

describe('late fees and failed refunds', () => {
  it('charges the maker the card fee when the provider reports it only after the cancellation (DL-23)', async () => {
    sb.fake.deferFees = true;
    const id = await placeConfirmedOrder(sb, P.buyer1, brownies);
    const v = (await getOrderAs(sb, P.makerA, id)).body.version;
    await api(sb, P.makerA, 'POST', `/v1/orders/${id}/maker-cancel`, { expectedVersion: v, reason: 'oven failure', disposition: 'waste' });
    await drain(sb);
    expect(await bal(ACCOUNTS.makerPayable, C.makers.a)).toBe(0); // fee not known yet, so nothing charged to the maker yet
    // The provider's balance report carries the actual fee.
    const run = await api(sb, P.founderA, 'POST', '/v1/ops/reconciliation/runs', DAY);
    expect(run.body.openExceptions).toEqual([]);
    expect(await bal(ACCOUNTS.processingExpense)).toBe(91);
    expect(await bal(ACCOUNTS.makerPayable, C.makers.a)).toBe(91);
    const statement = (await api(sb, P.makerA, 'GET', '/v1/maker/statement')).body;
    expect(statement.adjustments).toEqual([expect.objectContaining({ amountMinor: -91, reason: 'unrecovered_processor_cost' })]);
  });

  it('keeps a failed refund owed until FIN re-sends it, and never sends it twice (DL-22)', async () => {
    sb.fake.scriptRefunds('fail');
    const id = await placeConfirmedOrder(sb, P.buyer1, brownies);
    const v = (await getOrderAs(sb, P.makerA, id)).body.version;
    await api(sb, P.makerA, 'POST', `/v1/orders/${id}/maker-cancel`, { expectedVersion: v, reason: 'oven failure', disposition: 'waste' });
    await drain(sb);
    const failed = (await sb.deps.pool.query(`SELECT id, status FROM refunds WHERE seller_order_id = $1`, [id])).rows;
    expect(failed).toEqual([expect.objectContaining({ status: 'failed' })]);
    expect(await bal(ACCOUNTS.refundObligation)).toBe(-2120); // still owed to the customer
    expect((await api(sb, P.support, 'POST', `/v1/ops/refunds/${failed[0].id}/retry`, { reason: 'x' })).status).toBe(403);
    expect((await api(sb, P.founderA, 'POST', `/v1/ops/refunds/${failed[0].id}/retry`, { reason: 'issuer confirmed card is open' })).status).toBe(201);
    expect((await api(sb, P.founderA, 'POST', `/v1/ops/refunds/${failed[0].id}/retry`, { reason: 'again' })).body.error.code).toBe('refund_already_retried');
    await drain(sb);
    expect(await bal(ACCOUNTS.refundObligation)).toBe(0);
    expect(sb.fake.calls.createRefund).toHaveLength(2);
    const view = (await getOrderAs(sb, P.buyer1, id)).body;
    expect(view.payment.refunds.map((r: { status: string }) => r.status)).toEqual(['failed', 'settled']);
  });

  it('returns the difference to the maker when the final card fee is lower (DL-28)', async () => {
    const id = await placeConfirmedOrder(sb, P.buyer1, brownies);
    const v = (await getOrderAs(sb, P.makerA, id)).body.version;
    await api(sb, P.makerA, 'POST', `/v1/orders/${id}/maker-cancel`, { expectedVersion: v, reason: 'oven failure', disposition: 'waste' });
    await drain(sb);
    expect(await bal(ACCOUNTS.makerPayable, C.makers.a)).toBe(91);
    const pi = (await sb.deps.pool.query(`SELECT provider_object_id FROM payment_attempts WHERE seller_order_id = $1`, [id])).rows[0].provider_object_id;
    sb.fake.overrideNet(pi, 21); // the provider's report: the real fee was $0.70, not $0.91
    const run = await api(sb, P.founderA, 'POST', '/v1/ops/reconciliation/runs', DAY);
    const exc = run.body.openExceptions[0];
    expect(exc).toMatchObject({ kind: 'net_mismatch', expectedMinor: 2029, actualMinor: 2050 });
    await api(sb, P.founderA, 'POST', `/v1/ops/reconciliation/exceptions/${exc.id}/explain`, { explanation: 'Final fee on provider report is $0.70', feeCorrectionMinor: -21 });
    expect(await bal(ACCOUNTS.makerPayable, C.makers.a)).toBe(70); // the maker now owes exactly the real fee
    expect(await bal(ACCOUNTS.processingExpense)).toBe(70);
    expect((await api(sb, P.founderA, 'POST', '/v1/ops/reconciliation/runs', DAY)).body.openExceptions).toEqual([]);
    // A05: the provider revises the fee again, to $0.75. That is a new difference, not the one already explained.
    sb.fake.overrideNet(pi, 16);
    const again = await api(sb, P.founderA, 'POST', '/v1/ops/reconciliation/runs', DAY);
    expect(again.body.openExceptions).toEqual([expect.objectContaining({ kind: 'net_mismatch', expectedMinor: 2050, actualMinor: 2045 })]);
    const second = again.body.openExceptions[0];
    await api(sb, P.founderA, 'POST', `/v1/ops/reconciliation/exceptions/${second.id}/explain`, { explanation: 'Final fee on provider report is $0.75', feeCorrectionMinor: 5 });
    expect((await api(sb, P.founderA, 'POST', `/v1/ops/reconciliation/exceptions/${second.id}/explain`, { explanation: 'again', feeCorrectionMinor: 5 })).body.error.code).toBe('already_explained');
    expect(await bal(ACCOUNTS.makerPayable, C.makers.a)).toBe(75); // $0.91, then -$0.21, then +$0.05
    expect(await bal(ACCOUNTS.processingExpense)).toBe(75);
    expect((await api(sb, P.founderA, 'POST', '/v1/ops/reconciliation/runs', DAY)).body.openExceptions).toEqual([]);
  });
});

describe('reconciliation by market-local business day (A12)', () => {
  const maamoul = { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 };
  const piOf = async (orderId: string) => (await sb.deps.pool.query(`SELECT provider_object_id FROM payment_attempts WHERE seller_order_id = $1`, [orderId])).rows[0].provider_object_id as string;
  const run = (localDate: string) => api(sb, P.founderA, 'POST', '/v1/ops/reconciliation/runs', { marketId: SANDBOX_IDS.markets.pilot, localDate });

  it('puts each provider transaction in exactly one New York day, across UTC and local midnight', async () => {
    // Provider report times: two in the same local day either side of UTC midnight, two either side of local midnight.
    const times = ['2026-12-07T23:59:00Z', '2026-12-08T00:01:00Z', '2026-12-08T04:59:00Z', '2026-12-08T05:01:00Z'];
    for (const t of times) sb.fake.setReportedAt(await piOf(await placeConfirmedOrder(sb, P.buyer1, maamoul)), new Date(t));
    const dec7 = await run('2026-12-07');
    expect(dec7.body).toMatchObject({ rangeFrom: '2026-12-07T05:00:00.000Z', rangeTo: '2026-12-08T05:00:00.000Z', matched: 3, openExceptions: [] });
    const dec8 = await run('2026-12-08');
    expect(dec8.body).toMatchObject({ matched: 1, openExceptions: [] }); // 05:01Z is local Dec 8; no false "missing at provider" on Dec 7
    const rerun = await run('2026-12-07');
    expect(rerun.body).toMatchObject({ importedNew: 0, matched: 3, openExceptions: [] }); // overlapping imports post nothing new
    expect((await sb.deps.pool.query(`SELECT count(*)::int AS n FROM provider_balance_observations`)).rows[0].n).toBe(4);
    // Opening + movements = closing for every account, and one day's closing is the next day's opening.
    for (const row of dec7.body.ledger) expect(row.openingMinor + row.movementsMinor).toBe(row.closingMinor);
    for (const row of dec8.body.ledger) {
      const prior = dec7.body.ledger.find((r: { account: string; currency: string }) => r.account === row.account && r.currency === row.currency);
      expect(row.openingMinor).toBe(prior?.closingMinor ?? 0);
    }
  });

  it('picks up a report that only became available after the day was first run, by running that day again (A12)', async () => {
    const id = await placeConfirmedOrder(sb, P.buyer1, maamoul);
    sb.fake.setAvailableAt(await piOf(id), new Date('2026-12-09T12:00:00Z'));
    expect((await run('2026-12-07')).body.openExceptions).toEqual([expect.objectContaining({ kind: 'missing_provider', sellerOrderId: id })]);
    sb.clock.set('2026-12-09T12:00:00.000Z');
    expect((await run('2026-12-07')).body).toMatchObject({ importedNew: 1, matched: 1, openExceptions: [] });
  });

  it('keeps each market to its own movements and currency, and unattributed money in a restricted queue (A12)', async () => {
    const id = await placeConfirmedOrder(sb, P.buyer1, maamoul);
    sb.fake.overrideCurrency(await piOf(id), 'GBP'); // the shared account reports this pilot charge in another currency
    await sb.fake.createCharge({ operationKey: 'stray-2', amountMinor: 700, currency: 'USD', customerRef: 'cus_x', paymentMethodRef: 'pm_fake_visa', metadata: {} });
    const res = await run('2026-12-07');
    expect(res.body.matched).toBe(0); // the wrong currency is never matched
    expect(res.body.openExceptions.map((e: { kind: string }) => e.kind).sort()).toEqual(['currency_mismatch', 'missing_internal']);
    // A FIN scoped to the pilot market only: sees its market's difference, not the unattributed movement, and cannot import.
    await sb.deps.pool.query(`INSERT INTO role_grants (person_id, role, market_id, granted_at) VALUES ($1, 'FIN', $2, now())`, [P.support, SANDBOX_IDS.markets.pilot]);
    const scoped = (await api(sb, P.support, 'GET', `/v1/ops/reconciliation/exceptions?marketId=${SANDBOX_IDS.markets.pilot}`)).body.exceptions;
    expect(scoped.map((e: { kind: string }) => e.kind)).toEqual(['currency_mismatch']);
    expect((await api(sb, P.support, 'POST', '/v1/ops/reconciliation/runs', { marketId: SANDBOX_IDS.markets.pilot, localDate: '2026-12-07' })).body).toMatchObject({ imported: false });
    const stray = res.body.openExceptions.find((e: { kind: string }) => e.kind === 'missing_internal');
    expect((await api(sb, P.support, 'POST', `/v1/ops/reconciliation/exceptions/${stray.id}/explain`, { explanation: 'not ours' })).status).toBe(403);
    const mismatch = res.body.openExceptions.find((e: { kind: string }) => e.kind === 'currency_mismatch');
    expect((await api(sb, P.support, 'POST', `/v1/ops/reconciliation/exceptions/${mismatch.id}/explain`, { explanation: 'x', feeCorrectionMinor: 5 })).body.error.code).toBe('no_fee_correction_across_currencies');
  });

  it('records the 23-hour and 25-hour days and resolves a provider report that arrives late', async () => {
    expect((await run('2026-03-08')).body).toMatchObject({ rangeFrom: '2026-03-08T05:00:00.000Z', rangeTo: '2026-03-09T04:00:00.000Z' });
    expect((await run('2026-11-01')).body).toMatchObject({ rangeFrom: '2026-11-01T04:00:00.000Z', rangeTo: '2026-11-02T05:00:00.000Z' });
    const id = await placeConfirmedOrder(sb, P.buyer1, maamoul);
    sb.fake.setReportedAt(await piOf(id), new Date('2026-12-10T12:00:00Z')); // the provider reports it days later
    const first = await run('2026-12-07');
    expect(first.body.openExceptions).toEqual([expect.objectContaining({ kind: 'missing_provider', sellerOrderId: id })]);
    await run('2026-12-10');
    expect((await run('2026-12-07')).body.openExceptions).toEqual([]);
    const resolved = (await api(sb, P.founderA, 'GET', `/v1/ops/reconciliation/exceptions?status=resolved&marketId=${SANDBOX_IDS.markets.pilot}`)).body.exceptions;
    expect(resolved).toEqual([expect.objectContaining({ kind: 'missing_provider', explanation: 'Matched by a later provider import' })]);
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npx vitest run test/maker-cancel-recon.test.ts`
Expected: FAIL, routes missing.

- [ ] **Step 4: Implement maker cancellation**

Append to `apps/api/src/modules/ledger/postings.ts`:
```ts
/** Maker cancels a confirmed order (p.14): reverse revenue and the maker payable into one refund obligation. */
export function postMakerCancelReversal(tx: Tx, input: { order: OrderRow; now: Date }) {
  const o = input.order;
  return postJournal(tx, {
    economicEventKey: `maker-cancel:${o.id}`, kind: 'maker_cancel_reversal', sellerOrderId: o.id, currency: o.currency, now: input.now,
    postings: [
      { account: ACCOUNTS.makerPayable, ownerId: o.makerId, amountMinor: o.makerPayableMinor },
      { account: ACCOUNTS.commissionRevenue, amountMinor: o.commissionMinor },
      { account: ACCOUNTS.serviceFeeRevenue, amountMinor: o.serviceFeeMinor },
      { account: ACCOUNTS.taxPayable, amountMinor: o.taxMinor },
      { account: ACCOUNTS.refundObligation, amountMinor: -o.totalMinor },
    ],
  });
}

/**
 * The maker bears only the actual unrecovered processor cost (p.14, DL-12). A later correction passes its own key and
 * may be negative: a lower final fee is returned to the maker (DL-28).
 */
export async function chargeMakerProcessorCost(tx: Tx, input: { order: OrderRow; feeMinor: number; now: Date; key?: string; reason?: string }) {
  if (input.feeMinor === 0) return;
  const o = input.order;
  const key = input.key ?? `maker-processor-cost:${o.id}`;
  const j = await postJournal(tx, {
    economicEventKey: key, kind: 'maker_processor_cost', sellerOrderId: o.id, currency: o.currency, now: input.now,
    postings: [
      { account: ACCOUNTS.makerPayable, ownerId: o.makerId, amountMinor: input.feeMinor },
      { account: ACCOUNTS.makerCostRecovery, amountMinor: -input.feeMinor },
    ],
  });
  await tx.query(
    `INSERT INTO maker_adjustments (adjustment_key, maker_id, seller_order_id, currency, amount_minor, reason, journal_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (adjustment_key) DO NOTHING`,
    [key, o.makerId, o.id, o.currency, -input.feeMinor, input.reason ?? 'unrecovered_processor_cost', j.journalId, input.now],
  );
}
```

`apps/api/src/modules/orders/maker-cancel.ts`:
```ts
import type { TxContext } from '../../http/command';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { notify } from '../../platform/notifications';
import { appendOutbox } from '../../platform/outbox';
import { requireOwnMaker } from '../catalog/makers';
import { recordDisposition } from '../inventory/stock';
import { reversePayable } from '../ledger/payables';
import { chargeMakerProcessorCost, postMakerCancelReversal } from '../ledger/postings';
import { requestRefund } from '../payments/refunds';
import { lockOrder, updateOrder, type OrderRow } from './repo';

export async function cancelByMaker(ctx: TxContext, input: { orderId: string; expectedVersion: number; reason: string; disposition: 'return_to_stock' | 'waste' }): Promise<OrderRow> {
  const { tx, actor, now } = ctx;
  const maker = await requireOwnMaker(tx, actor);
  const order = await lockOrder(tx, input.orderId);
  if (order.makerId !== maker.id || order.status === 'held') throw err.notFound('order_not_found');
  if (order.version !== input.expectedVersion) throw err.conflict('stale_version', { version: order.version });
  if (order.status !== 'confirmed') throw err.conflict('maker_cancel_not_available', { status: order.status });
  const attempt = (await tx.query<{ id: string; feeMinor: number | null }>(
    `SELECT id, fee_minor AS "feeMinor" FROM payment_attempts WHERE seller_order_id = $1 AND status = 'succeeded' LIMIT 1`, [order.id])).rows[0];
  if (!attempt) throw new Error(`confirmed order ${order.id} has no succeeded payment attempt`);

  const updated = await updateOrder(tx, order.id, { status: 'canceled', cancel_reason: 'maker_canceled', terminal_at: now });
  await recordDisposition(tx, { sellerOrderId: order.id, disposition: input.disposition, actorId: actor.personId, reason: `maker cancel: ${input.reason}`, now });
  await postMakerCancelReversal(tx, { order, now });
  await reversePayable(tx, { sellerOrderId: order.id, now });
  if (attempt.feeMinor) await chargeMakerProcessorCost(tx, { order, feeMinor: attempt.feeMinor, now });
  await requestRefund(tx, { remedyKey: `maker-cancel:${order.id}`, sellerOrderId: order.id, attemptId: attempt.id, amountMinor: order.totalMinor, currency: order.currency, reason: 'maker_canceled', now });
  await notify(tx, { recipientId: order.customerId, eventKey: `order.canceled_by_maker:${order.id}`, kind: 'order.canceled_by_maker', payload: { orderId: order.id, refundMinor: order.totalMinor }, now });
  await appendOutbox(tx, { eventType: 'order.canceled', aggregateType: 'seller_order', aggregateId: order.id, aggregateVersion: updated.version, marketId: order.marketId, payload: { reason: 'maker_canceled' }, occurredAt: now });
  await recordAudit(tx, { actorId: actor.personId, action: 'order.canceled_by_maker', subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId, reason: input.reason, after: { disposition: input.disposition }, at: now });
  return updated;
}
```

Modify `apps/api/src/modules/orders/routes.ts`. Add `import { cancelByMaker } from './maker-cancel';` and append:
```ts
  app.post('/v1/orders/:orderId/maker-cancel', command(deps, 'order.maker_cancel', Version.extend({
    reason: z.string().min(1).max(300), disposition: z.enum(['return_to_stock', 'waste']),
  }), async (ctx, { params, body }) => ok(await orderView(ctx.tx, await cancelByMaker(ctx, { orderId: params.orderId, ...body }), 'maker', ctx.now))));
```

- [ ] **Step 5: Implement reconciliation**

`apps/api/src/modules/reconciliation/reconcile.ts`:
```ts
import { localDayRange } from '@sah/domain';
import { withTx, type Queryable, type Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import type { Deps } from '../../platform/deps';
import { digest } from '../../platform/idempotency';
import { err } from '../../platform/errors';
import { hasRole, requireAnyRole, type Actor } from '../identity/actor';
import { ACCOUNTS, postJournal } from '../ledger/journals';
import { chargeMakerProcessorCost } from '../ledger/postings';
import { getMarket } from '../markets/markets';
import { getOrder } from '../orders/repo';
import { recordActualFee } from '../payments/fees';

/** Provider reports can arrive late or straddle midnight. Each run re-imports this much on both sides of its window (A12). Re-running a day backfills it. */
const IMPORT_OVERLAP_MS = 2 * 3600_000;

const EXC_COLUMNS = `id, kind, market_id AS "marketId", provider_object_id AS "providerObjectId", seller_order_id AS "sellerOrderId", currency, expected_minor AS "expectedMinor",
  actual_minor AS "actualMinor", owner_id AS "ownerId", status, explanation, opened_at AS "openedAt"`;

/**
 * A market's exceptions. Movements not yet tied to any market (`market_id` null) are a restricted queue that only a
 * platform-wide FIN sees, until ownership is established (A12).
 */
export async function listExceptions(db: Queryable, status: 'open' | 'explained' | 'resolved', scope: { marketId: string; includeUnattributed: boolean }) {
  return (await db.query(
    `SELECT ${EXC_COLUMNS} FROM reconciliation_exceptions
     WHERE status = $1 AND (market_id = $2 OR ($3 AND market_id IS NULL)) ORDER BY opened_at, id`, [status, scope.marketId, scope.includeUnattributed])).rows;
}

/**
 * The key includes the observed amount. A re-run of the same facts finds the same exception (explained stays explained);
 * a new or changed difference on the same object opens a new exception instead of hiding behind an old explanation (DL-36).
 */
async function openException(tx: Tx, e: { runId: string; kind: string; marketId: string | null; objectId: string; sellerOrderId: string | null; currency: string; expected: number | null; actual: number | null; ownerId: string; now: Date }) {
  await tx.query(
    `INSERT INTO reconciliation_exceptions (exception_key, first_run_id, last_seen_run_id, kind, market_id, provider_object_id, seller_order_id, currency, expected_minor, actual_minor, owner_id, status, opened_at)
     VALUES ($1, $2, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'open', $11)
     ON CONFLICT (exception_key) DO UPDATE SET last_seen_run_id = EXCLUDED.last_seen_run_id`,
    [`${e.kind}:${e.objectId}:${e.expected ?? 'none'}:${e.actual ?? 'none'}`, e.runId, e.kind, e.marketId, e.objectId, e.sellerOrderId, e.currency, e.expected, e.actual, e.ownerId, e.now],
  );
}

/**
 * Layer 1 of arch §6 for one market and one local business day (A12):
 * - The window is the market-local day as a half-open UTC interval (23 or 25 hours across DST).
 * - Only a platform-wide FIN imports provider reports (the account is shared by markets). Each observation of a
 *   balance transaction is stored once by its content; a revised fee or net is a new observation, an identical replay adds nothing.
 * - Matching uses each transaction's latest observation, by provider object identity across all time, and only this
 *   market's orders, in this market's currency. A movement with no order is kept in the restricted queue.
 */
export async function runReconciliation(deps: Deps, actor: Actor, input: { marketId: string; localDate: string }) {
  const market = await withTx(deps.pool, (tx) => getMarket(tx, input.marketId));
  requireAnyRole(actor, ['FIN'], market.id);
  const platformFin = hasRole(actor, 'FIN', null) && actor.grants.some((g) => g.role === 'FIN' && g.marketId === null);
  const range = localDayRange(input.localDate, market.timezone);
  const importFrom = new Date(range.from.getTime() - IMPORT_OVERLAP_MS);
  const importTo = new Date(range.to.getTime() + IMPORT_OVERLAP_MS);
  // Network, outside any transaction. The provider SDK pages through the whole window.
  const imported = platformFin ? await deps.payments.listTransactions({ from: importFrom, to: importTo }) : [];
  const scope = { provider: deps.payments.name, account: deps.payments.account, environment: deps.payments.environment };
  return withTx(deps.pool, async (tx) => {
    const now = deps.clock.now();
    const run = (await tx.query<{ id: string }>(
      `INSERT INTO reconciliation_runs (provider, provider_account, environment, market_id, local_date, time_zone, range_from, range_to, imported_from, imported_to, started_by, started_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
      [scope.provider, scope.account, scope.environment, market.id, input.localDate, market.timezone, range.from, range.to,
        platformFin ? importFrom : null, platformFin ? importTo : null, actor.personId, now])).rows[0].id;
    let newObservations = 0;
    for (const t of imported) {
      const observed = { kind: t.kind, objectId: t.objectId, amountMinor: t.amountMinor, feeMinor: t.feeMinor, netMinor: t.netMinor, currency: t.currency, createdAt: t.createdAt.toISOString() };
      const r = await tx.query(
        `INSERT INTO provider_balance_observations (provider, provider_account, environment, transaction_id, object_id, kind, amount_minor, fee_minor, net_minor, currency, provider_created_at, observation_digest, first_run_id, observed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) ON CONFLICT (provider, provider_account, environment, transaction_id, observation_digest) DO NOTHING`,
        [scope.provider, scope.account, scope.environment, t.transactionId, t.objectId, t.kind, t.amountMinor, t.feeMinor, t.netMinor, t.currency, t.createdAt, digest(observed), run, now]);
      newObservations += r.rowCount ?? 0;
    }
    // The latest observation of each balance transaction that belongs to this local day.
    const txns = (await tx.query<{ transactionId: string; objectId: string; kind: 'charge' | 'refund'; amountMinor: number; feeMinor: number; netMinor: number; currency: string }>(
      `SELECT * FROM (
         SELECT DISTINCT ON (transaction_id) transaction_id AS "transactionId", object_id AS "objectId", kind, amount_minor AS "amountMinor", fee_minor AS "feeMinor",
                net_minor AS "netMinor", currency, provider_created_at AS "providerCreatedAt"
         FROM provider_balance_observations WHERE provider = $1 AND provider_account = $2 AND environment = $3
         ORDER BY transaction_id, observed_at DESC, id DESC) latest
       WHERE "providerCreatedAt" >= $4 AND "providerCreatedAt" < $5 ORDER BY "providerCreatedAt", "transactionId"`,
      [scope.provider, scope.account, scope.environment, range.from, range.to])).rows;
    const charge = async (objectId: string) => (await tx.query(
      `SELECT a.provider_object_id AS "objectId", a.id AS "attemptId", a.amount_minor AS amount, a.fee_minor AS fee, a.currency, a.seller_order_id AS "orderId", o.market_id AS "marketId",
              COALESCE((SELECT sum(p.amount_minor) FROM reconciliation_exceptions e JOIN postings p ON p.journal_id = e.correction_journal_id
                        WHERE e.provider_object_id = a.provider_object_id AND p.account = $4), 0)::int AS correction
       FROM payment_attempts a JOIN seller_orders o ON o.id = a.seller_order_id
       WHERE a.status = 'succeeded' AND a.provider = $1 AND a.provider_account = $2 AND a.provider_object_id = $3`,
      [scope.provider, scope.account, objectId, ACCOUNTS.processingExpense])).rows[0];
    const refund = async (objectId: string) => (await tx.query(
      `SELECT r.provider_refund_id AS "objectId", r.amount_minor AS amount, r.currency, r.seller_order_id AS "orderId", o.market_id AS "marketId"
       FROM refunds r JOIN seller_orders o ON o.id = r.seller_order_id WHERE r.status = 'settled' AND r.provider_refund_id = $1`, [objectId])).rows[0];

    let matched = 0;
    for (const t of txns) {
      const internal = t.kind === 'charge' ? await charge(t.objectId) : await refund(t.objectId);
      const base = { runId: run, objectId: t.objectId, ownerId: actor.personId, now };
      if (!internal) {
        // Not attributable to any market yet: the restricted queue, never shown as one market's difference.
        if (platformFin) await openException(tx, { ...base, kind: 'missing_internal', marketId: null, sellerOrderId: null, currency: t.currency, expected: null, actual: t.amountMinor });
        continue;
      }
      if (internal.marketId !== market.id) continue; // another market's movement: its own run judges it
      const ids = { ...base, marketId: market.id, sellerOrderId: internal.orderId };
      if (t.currency.toUpperCase() !== String(internal.currency).toUpperCase()) {
        await openException(tx, { ...ids, kind: 'currency_mismatch', currency: t.currency, expected: null, actual: t.amountMinor });
        continue; // a different currency can never be marked matched
      }
      const expectedAmount = t.kind === 'charge' ? internal.amount : -internal.amount;
      if (expectedAmount !== t.amountMinor) {
        await openException(tx, { ...ids, kind: 'amount_mismatch', currency: t.currency, expected: expectedAmount, actual: t.amountMinor });
        continue;
      }
      if (t.kind === 'charge' && internal.fee === null) {
        // The fee was not known when the charge settled: record the provider's actual fee now, against the same payment (DL-23).
        await recordActualFee(tx, { order: await getOrder(tx, internal.orderId), attemptId: internal.attemptId, feeMinor: t.feeMinor, now });
        internal.fee = t.feeMinor;
      }
      const expectedNet = t.kind === 'charge' ? internal.amount - internal.fee - internal.correction : -internal.amount;
      if (expectedNet !== t.netMinor) {
        await openException(tx, { ...ids, kind: 'net_mismatch', currency: t.currency, expected: expectedNet, actual: t.netMinor });
        continue;
      }
      matched += 1;
    }

    // This market's charges and refunds recorded during the local day with no provider transaction on any day: missing at the provider.
    const ours = (await tx.query<{ objectId: string; amount: number; currency: string; orderId: string }>(
      `SELECT a.provider_object_id AS "objectId", a.amount_minor AS amount, a.currency, a.seller_order_id AS "orderId" FROM payment_attempts a
         JOIN seller_orders o ON o.id = a.seller_order_id
       WHERE a.status = 'succeeded' AND a.provider = $1 AND a.provider_account = $2 AND o.market_id = $3 AND a.resolved_at >= $4 AND a.resolved_at < $5
       UNION ALL
       SELECT r.provider_refund_id, r.amount_minor, r.currency, r.seller_order_id FROM refunds r JOIN seller_orders o ON o.id = r.seller_order_id
       WHERE r.status = 'settled' AND o.market_id = $3 AND r.settled_at >= $4 AND r.settled_at < $5`,
      [scope.provider, scope.account, market.id, range.from, range.to])).rows;
    for (const c of ours) {
      const known = await tx.query(`SELECT 1 FROM provider_balance_observations WHERE provider = $1 AND provider_account = $2 AND environment = $3 AND object_id = $4`,
        [scope.provider, scope.account, scope.environment, c.objectId]);
      if (!known.rowCount) await openException(tx, { runId: run, kind: 'missing_provider', marketId: market.id, objectId: c.objectId, sellerOrderId: c.orderId, currency: c.currency, expected: c.amount, actual: null, ownerId: actor.personId, now });
    }
    // A late provider report resolves a timing exception without any correction.
    await tx.query(
      `UPDATE reconciliation_exceptions e SET status = 'resolved', explanation = 'Matched by a later provider import', resolved_at = $1
       WHERE e.status = 'open' AND e.kind = 'missing_provider' AND e.market_id = $5
         AND EXISTS (SELECT 1 FROM provider_balance_observations b WHERE b.object_id = e.provider_object_id AND b.provider = $2 AND b.provider_account = $3 AND b.environment = $4)`,
      [now, scope.provider, scope.account, scope.environment, market.id]);

    // A12: opening + movements = closing per account, for this market's orders in this market's currency only.
    const ledger = (await tx.query<{ account: string; currency: string; openingMinor: number; movementsMinor: number; closingMinor: number }>(
      `SELECT p.account, j.currency,
              COALESCE(sum(p.amount_minor) FILTER (WHERE j.posted_at < $1), 0)::int AS "openingMinor",
              COALESCE(sum(p.amount_minor) FILTER (WHERE j.posted_at >= $1 AND j.posted_at < $2), 0)::int AS "movementsMinor",
              COALESCE(sum(p.amount_minor) FILTER (WHERE j.posted_at < $2), 0)::int AS "closingMinor"
       FROM postings p JOIN journals j ON j.id = p.journal_id JOIN seller_orders o ON o.id = j.seller_order_id
       WHERE o.market_id = $6 AND j.currency = $7 AND p.account IN ($3, $4, $5) GROUP BY p.account, j.currency ORDER BY p.account, j.currency`,
      [range.from, range.to, ACCOUNTS.processorClearing, ACCOUNTS.processingExpense, ACCOUNTS.refundObligation, market.id, market.currency])).rows;

    const openExceptions = await listExceptions(tx, 'open', { marketId: market.id, includeUnattributed: platformFin });
    await tx.query(`UPDATE reconciliation_runs SET finished_at = $2, matched_count = $3, exception_count = $4, imported_new = $5 WHERE id = $1`, [run, now, matched, openExceptions.length, newObservations]);
    return { runId: run, marketId: market.id, localDate: input.localDate, timeZone: market.timezone, rangeFrom: range.from, rangeTo: range.to, imported: platformFin, importedNew: newObservations, matched, openExceptions, ledger };
  });
}

/** Never silently balance: an explanation is a named FIN decision in that exception's market, and any correction is a new journal (F8). */
export async function explainException(tx: Tx, actor: Actor, input: { exceptionId: string; explanation: string; feeCorrectionMinor?: number; now: Date }) {
  const e = (await tx.query(`SELECT id, status, kind, currency, market_id AS "marketId", seller_order_id AS "sellerOrderId" FROM reconciliation_exceptions WHERE id = $1 FOR UPDATE`, [input.exceptionId])).rows[0];
  if (!e) throw err.notFound('exception_not_found');
  requireAnyRole(actor, ['FIN'], e.marketId); // an unattributed movement (no market) needs a platform-wide FIN
  if (e.status !== 'open') throw err.conflict('already_explained');
  if (e.kind === 'currency_mismatch' && input.feeCorrectionMinor) throw err.invalid('no_fee_correction_across_currencies');
  let journalId: string | null = null;
  if (input.feeCorrectionMinor) {
    journalId = (await postJournal(tx, {
      economicEventKey: `recon-correction:${e.id}`, kind: 'reconciliation_correction', sellerOrderId: e.sellerOrderId, currency: e.currency, memo: input.explanation, now: input.now,
      postings: [{ account: ACCOUNTS.processingExpense, amountMinor: input.feeCorrectionMinor }, { account: ACCOUNTS.processorClearing, amountMinor: -input.feeCorrectionMinor }],
    })).journalId;
    // On a maker-canceled order the maker bears exactly the actual fee, so the difference follows to the maker
    // in both directions: charged more if the fee rose, refunded if it fell (DL-23, DL-28). Keyed by exception: once each.
    if (e.sellerOrderId) {
      const order = await getOrder(tx, e.sellerOrderId);
      if (order.status === 'canceled' && order.cancelReason === 'maker_canceled') {
        await chargeMakerProcessorCost(tx, {
          order, feeMinor: input.feeCorrectionMinor, now: input.now,
          key: `maker-processor-cost-correction:${e.id}`, reason: 'processor_cost_correction',
        });
      }
    }
  }
  await tx.query(
    `UPDATE reconciliation_exceptions SET status = 'explained', explanation = $2, correction_journal_id = $3, resolved_at = $4, resolved_by = $5 WHERE id = $1`,
    [e.id, input.explanation, journalId, input.now, actor.personId],
  );
  await recordAudit(tx, { actorId: actor.personId, action: 'reconciliation.explained', subjectType: 'reconciliation_exception', subjectId: e.id, marketId: e.marketId, reason: input.explanation, after: { feeCorrectionMinor: input.feeCorrectionMinor ?? 0 }, at: input.now });
  return { id: e.id, status: 'explained', correctionJournalId: journalId };
}

/**
 * A08: one order's whole money trail for founders and Finance, without querying the database: each charge and refund
 * with its provider IDs, the provider's balance transactions (latest observation), the journals, the maker's payable
 * and adjustments, and the reconciliation runs whose window covered those transactions.
 */
export async function moneyTrail(db: Queryable, actor: Actor, orderId: string) {
  const order = await getOrder(db, orderId);
  requireAnyRole(actor, ['OWN', 'FIN', 'OPS'], order.marketId);
  const charges = (await db.query(
    `SELECT id AS "attemptId", attempt_no AS "attemptNo", provider_object_id AS "providerObjectId", amount_minor AS "amountMinor", fee_minor AS "feeMinor", status
     FROM payment_attempts WHERE seller_order_id = $1 ORDER BY attempt_no`, [orderId])).rows;
  const refunds = (await db.query(
    `SELECT id AS "refundId", provider_refund_id AS "providerRefundId", amount_minor AS "amountMinor", status, reason FROM refunds WHERE seller_order_id = $1 ORDER BY created_at`, [orderId])).rows;
  const objectIds = [...charges.map((c) => c.providerObjectId), ...refunds.map((r) => r.providerRefundId)].filter(Boolean);
  const providerTransactions = (await db.query(
    `SELECT DISTINCT ON (transaction_id) transaction_id AS "transactionId", object_id AS "objectId", kind, amount_minor AS "amountMinor", fee_minor AS "feeMinor",
            net_minor AS "netMinor", currency, provider_created_at AS "providerCreatedAt"
     FROM provider_balance_observations WHERE object_id = ANY($1::text[]) ORDER BY transaction_id, observed_at DESC, id DESC`, [objectIds])).rows;
  const journals = (await db.query(
    `SELECT id AS "journalId", kind, economic_event_key AS "economicEventKey", provider_ref AS "providerRef", posted_at AS "postedAt" FROM journals WHERE seller_order_id = $1 ORDER BY posted_at, id`, [orderId])).rows;
  const payable = (await db.query(`SELECT status, amount_minor AS "amountMinor", eligible_at AS "eligibleAt" FROM payables WHERE seller_order_id = $1`, [orderId])).rows[0] ?? null;
  const makerAdjustments = (await db.query(`SELECT amount_minor AS "amountMinor", reason, created_at AS "createdAt" FROM maker_adjustments WHERE seller_order_id = $1 ORDER BY created_at`, [orderId])).rows;
  const reconciliationRuns = (await db.query(
    `SELECT DISTINCT r.id AS "runId", r.local_date::text AS "localDate", r.finished_at AS "finishedAt" FROM reconciliation_runs r
     JOIN provider_balance_observations b ON b.provider_created_at >= r.range_from AND b.provider_created_at < r.range_to
     WHERE r.market_id = $1 AND b.object_id = ANY($2::text[]) ORDER BY r.finished_at`, [order.marketId, objectIds])).rows;
  const openExceptions = (await db.query(`SELECT id, kind, status FROM reconciliation_exceptions WHERE seller_order_id = $1 AND status = 'open'`, [orderId])).rows;
  return { orderId, marketId: order.marketId, status: order.status, totalMinor: order.totalMinor, charges, refunds, providerTransactions, journals, payable, makerAdjustments, reconciliationRuns, openExceptions };
}
```

`apps/api/src/modules/reconciliation/routes.ts`:
```ts
import { z } from 'zod';
import { withTx } from '../../db/pool';
import { command, ok, query, requirePerson } from '../../http/command';
import { hasRole, requireAnyRole, loadActor } from '../identity/actor';
import type { RouteModule } from '../../routes';
import { explainException, listExceptions, moneyTrail, runReconciliation } from './reconcile';

export const reconciliationRoutes: RouteModule = (app, deps) => {
  // Safe to repeat: runs are additive and exceptions are keyed, so this route needs no idempotency key.
  app.post('/v1/ops/reconciliation/runs', async (req) => {
    const personId = requirePerson(req);
    // The server resolves the local day into UTC in the market's zone; a browser zone or a fixed 24 hours never decides it (A12).
    const body = z.object({ marketId: z.string().uuid(), localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(req.body);
    const actor = await withTx(deps.pool, (tx) => loadActor(tx, personId, deps.clock.now()));
    return runReconciliation(deps, actor, body);
  });

  app.get('/v1/ops/reconciliation/exceptions', query(deps, async ({ tx, actor }, { query: q }) => {
    const marketId = z.string().uuid().parse(q.marketId);
    requireAnyRole(actor, ['FIN', 'OWN'], marketId);
    const status = q.status === 'explained' || q.status === 'resolved' ? q.status : 'open';
    // The restricted queue (movements with no market yet) is shown only to a platform-wide FIN or OWN.
    const includeUnattributed = hasRole(actor, 'FIN', null) || hasRole(actor, 'OWN', null);
    return { exceptions: await listExceptions(tx, status, { marketId, includeUnattributed }) };
  }));

  app.get('/v1/ops/orders/:orderId/money-trail', query(deps, async ({ tx, actor }, { params }) => moneyTrail(tx, actor, params.orderId)));

  app.post('/v1/ops/reconciliation/exceptions/:exceptionId/explain', command(deps, 'reconciliation.explain', z.object({
    explanation: z.string().min(3).max(1000), feeCorrectionMinor: z.number().int().optional(),
  }), async ({ tx, actor, now }, { params, body }) => ok(await explainException(tx, actor, { exceptionId: params.exceptionId, ...body, now }))));
};
```

Modify `apps/api/src/routes.ts`. Add `import { reconciliationRoutes } from './modules/reconciliation/routes';` and append `reconciliationRoutes,`.

- [ ] **Step 5b: Charge late fees to a canceling maker, and re-send failed refunds (DL-22, DL-23)**

Replace `apps/api/src/modules/payments/fees.ts`:
```ts
import type { Tx } from '../../db/pool';
import { chargeMakerProcessorCost, postProcessingFee } from '../ledger/postings';
import type { OrderRow } from '../orders/repo';

/** Records the provider's actual fee once per payment attempt, whenever it is reported (DL-23). */
export async function recordActualFee(tx: Tx, input: { order: OrderRow; attemptId: string; feeMinor: number; now: Date }): Promise<boolean> {
  const updated = await tx.query(`UPDATE payment_attempts SET fee_minor = $2 WHERE id = $1 AND fee_minor IS NULL`, [input.attemptId, input.feeMinor]);
  if (!updated.rowCount || input.feeMinor <= 0) return Boolean(updated.rowCount);
  await postProcessingFee(tx, { order: input.order, attemptId: input.attemptId, feeMinor: input.feeMinor, now: input.now });
  // A maker who canceled bears the actual fee (p.14). If it was unknown at cancel time, charge it now, once.
  const current = (await tx.query<{ status: string; cancelReason: string | null }>(
    `SELECT status, cancel_reason AS "cancelReason" FROM seller_orders WHERE id = $1`, [input.order.id])).rows[0];
  if (current.status === 'canceled' && current.cancelReason === 'maker_canceled') {
    await chargeMakerProcessorCost(tx, { order: input.order, feeMinor: input.feeMinor, now: input.now });
  }
  return true;
}
```

Append to `apps/api/src/modules/payments/refunds.ts`:
```ts
/**
 * DL-22: a refund the provider failed stays owed (no settlement journal was posted). A FIN user re-sends it once per
 * failure, under a new remedy key, and only while total live refunds stay within the captured amount.
 */
export async function retryFailedRefund(tx: Tx, actor: Actor, input: { refundId: string; reason: string; now: Date }) {
  requireAnyRole(actor, ['FIN'], null);
  const r = (await tx.query(
    `SELECT id, status, remedy_key AS "remedyKey", seller_order_id AS "sellerOrderId", payment_attempt_id AS "attemptId", amount_minor AS "amountMinor", currency, reason
     FROM refunds WHERE id = $1 FOR UPDATE`, [input.refundId])).rows[0];
  if (!r) throw err.notFound('refund_not_found');
  if (r.status !== 'failed') throw err.conflict('refund_not_failed', { status: r.status });
  if ((await tx.query(`SELECT 1 FROM refunds WHERE retry_of = $1`, [r.id])).rowCount) throw err.conflict('refund_already_retried');
  const totals = (await tx.query<{ captured: number; live: number }>(
    `SELECT a.amount_minor AS captured, COALESCE((SELECT sum(x.amount_minor) FROM refunds x WHERE x.payment_attempt_id = a.id AND x.status <> 'failed'), 0)::int AS live
     FROM payment_attempts a WHERE a.id = $1`, [r.attemptId])).rows[0];
  if (totals.live + r.amountMinor > totals.captured) throw err.conflict('exceeds_refundable', { refundableMinor: totals.captured - totals.live });
  const n = (await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM refunds WHERE remedy_key LIKE $1`, [`${r.remedyKey.split(':retry:')[0]}%`])).rows[0].n;
  const remedyKey = `${r.remedyKey.split(':retry:')[0]}:retry:${n}`;
  const ins = await tx.query<{ id: string }>(
    `INSERT INTO refunds (remedy_key, seller_order_id, payment_attempt_id, amount_minor, currency, reason, status, retry_of, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'due', $7, $8, $8) RETURNING id`,
    [remedyKey, r.sellerOrderId, r.attemptId, r.amountMinor, r.currency, r.reason, r.id, input.now],
  );
  await enqueueJob(tx, { kind: 'refund.send', operationKey: `refund.send:${remedyKey}`, payload: { refundId: ins.rows[0].id }, dueAt: input.now, now: input.now });
  await recordAudit(tx, { actorId: actor.personId, action: 'refund.retried', subjectType: 'seller_order', subjectId: r.sellerOrderId, reason: input.reason, after: { failedRefundId: r.id, newRefundId: ins.rows[0].id }, at: input.now });
  return { refundId: ins.rows[0].id, status: 'due' };
}
```
Add to the imports of `refunds.ts`: `import { requireAnyRole, type Actor } from '../identity/actor';` (`err` is already imported, Task 11).

Modify `apps/api/src/modules/reconciliation/routes.ts`. Add `import { created } from '../../http/command';` and `import { retryFailedRefund } from '../payments/refunds';`, then append inside `reconciliationRoutes`:
```ts
  app.post('/v1/ops/refunds/:refundId/retry', command(deps, 'refund.retry', z.object({ reason: z.string().min(3).max(500) }),
    async ({ tx, actor, now }, { params, body }) => created(await retryFailedRefund(tx, actor, { refundId: params.refundId, reason: body.reason, now }))));
```

- [ ] **Step 6: Run tests to verify they pass**

Run: `npx vitest run test/maker-cancel-recon.test.ts`
Expected: PASS, 11 tests. Then `npm test -w @sah/api` → all green.

- [ ] **Step 7: Commit**

```bash
git add -A
git commit -m "feat(finance): maker-cancel refund with actual processor cost, and keyed provider reconciliation"
```

---

### Task 15: Operations — timeline, payment-review inbox, approvals with distinct people, job requeue (T14)

> **R2 tickets (Codex engineering review, 26 November 2026).** Each ticket is built test-first: write the acceptance test, watch it fail, then make the change. The owner builds, the reviewer reviews, and for anything that moves money the named human engineering owner signs off before merge. QA records the acceptance case only on the integrated build. Status: ticketed, not yet built or run.
>
> | Ticket | Case | Finding | Owner / reviewer | Acceptance test (write first) | Required change |
> |---|---|---|---|---|---|
> | R2-15a | A06 | Decision uniqueness covers the whole request while reads count signatures for the current hash, so an old signature can permanently occupy a required slot. | Finance / human engineering owner | `approvals.test.ts`: "needs fresh signatures for the new terms revision after the tier changes, and an old signature no longer fills a slot"; "lets a second eligible person complete it and the worker executes once". | New `approval_terms_revisions (request_id, revision, terms_hash, aggregate_minor, tier)`; the revision increases on every material change. Decisions are unique per `(request_id, revision, person_id)` and only the current revision's decisions count. |
> | R2-15b | A06 | The refresh overlooks an aggregate change within the same tier. | Finance / QA | `approvals.test.ts`: "creates a new revision when the order's remedy total changes within the same tier, and asks again". | Any change of the material terms (aggregate amount, payee, funding) creates a new revision, not only a tier change. |
> | R2-15c | A06 | Role scope is checked after a response can disclose the amount or update the request. | Finance / Lead | `approvals.test.ts`: "returns 404 to a FIN from another market and reveals nothing about the amount". | Check market access first, before reading or updating the request; a request outside the actor's scope returns 404. |
> | R2-15d | A06 | Replays of the stored 409 must stay exact. | Finance / QA | `approvals.test.ts`: "replays the stored 409 for the original key and body; a decision on the new revision uses a fresh key". | No change to the idempotent command; the test pins the behaviour. |
>
> **R3 clarification (R2-15a).** Scope both uniqueness rules to the same terms revision: `UNIQUE (request_id, revision, person_id)` and `UNIQUE (request_id, revision, slot)`. Decisions on earlier revisions stay in the audit trail and are never deleted.

**Files:**
- Create: `packages/domain/src/authority.ts`; Modify: `packages/domain/src/index.ts` (export it)
- Test: `packages/domain/test/authority.test.ts`
- Create: `apps/api/src/db/migrations/011_approvals.sql`
- Create: `apps/api/src/modules/operations/timeline.ts`, `inbox.ts`, `approvals.ts`, `jobs-admin.ts`, `routes.ts`
- Modify: `apps/api/src/routes.ts` (append `operationsRoutes`)
- Test: `apps/api/test/operations.test.ts`

**Interfaces:**
- Consumes: `requireAnyRole`, `hasRole`, `grantRole` (Task 5), `digest` (Task 4), `requestRefund` (Task 11), `postJournal`, `ACCOUNTS` (Task 10).
- Produces:
  - `manualRefundApprovalSlots(amountMinor) → StaffRole[][]`. Any one role in a slot fills it. ≤1500 `[[SUP,LEAD,OWN]]`; ≤7500 `[[LEAD,OWN]]`; ≤25000 `[[LEAD,OWN],[FIN]]`; else `[[OWN],[FIN]]` (p.21, DL-13).
  - `proposeManualRefund(ctx, {orderId, amountMinor, reason}) → { requestId; termsHash; aggregateMinor; requiredSlots; status }`. The tier follows the total of pending and approved remedies on the same order (DL-24).
  - `decideApproval(ctx, {requestId, termsHash, decision}) → { status: 'pending' | 'approved' | 'rejected'; filledSlots; requiredSlots }`. Errors: `409 terms_changed`, `409 same_person_already_approved`, `403 no_eligible_approval_slot`, `409 approval_closed`.
  - `orderTimeline(db, actor, orderId)`, `paymentReviewInbox(db, actor, {marketId, now})` (every list is scoped to the market; jobs not tied to an order are visible only to platform-wide OWN/FIN), `requeueDeadJob(tx, actor, {jobId, reason, now})`
  - Routes: `GET /v1/ops/orders/:id/timeline`, `GET /v1/ops/payment-review?marketId=`, `POST /v1/ops/approvals/manual-refunds`, `POST /v1/ops/approvals/:id/decisions`, `POST /v1/ops/jobs/:id/requeue`

- [ ] **Step 1: Write the failing domain test, then implement authority**

`packages/domain/test/authority.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { manualRefundApprovalSlots } from '../src';

describe('manual refund approval slots (p.21)', () => {
  it.each([
    [1500, [['SUP', 'LEAD', 'OWN']]],
    [1501, [['LEAD', 'OWN']]],
    [7500, [['LEAD', 'OWN']]],
    [7501, [['LEAD', 'OWN'], ['FIN']]],
    [25000, [['LEAD', 'OWN'], ['FIN']]],
    [25001, [['OWN'], ['FIN']]],
  ])('%i minor units → %j', (amount, slots) => {
    expect(manualRefundApprovalSlots(amount)).toEqual(slots);
  });
  it('rejects non-positive amounts', () => {
    expect(() => manualRefundApprovalSlots(0)).toThrow(RangeError);
  });
});
```

Run: `npm test -w @sah/domain` → Expected: FAIL (`manualRefundApprovalSlots` not exported).

`packages/domain/src/authority.ts`:
```ts
import { assertMinor } from './money';
import type { StaffRole } from './roles';

/** Each slot needs one distinct person holding any listed role. A higher role may fill a lower slot (DL-13). USD thresholds only (p.21). */
export function manualRefundApprovalSlots(amountMinor: number): StaffRole[][] {
  assertMinor(amountMinor);
  if (amountMinor <= 0) throw new RangeError('refund amount must be positive');
  if (amountMinor <= 1500) return [['SUP', 'LEAD', 'OWN']];
  if (amountMinor <= 7500) return [['LEAD', 'OWN']];
  if (amountMinor <= 25000) return [['LEAD', 'OWN'], ['FIN']];
  return [['OWN'], ['FIN']];
}
```

Append to `packages/domain/src/index.ts`: `export * from './authority';`

Run: `npm test -w @sah/domain` → Expected: PASS.

- [ ] **Step 2: Write the migration**

`apps/api/src/db/migrations/011_approvals.sql`:
```sql
CREATE TABLE approval_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  action text NOT NULL CHECK (action IN ('manual_refund')),
  market_id uuid NOT NULL REFERENCES markets(id),
  subject_type text NOT NULL,
  subject_id uuid NOT NULL,
  amount_minor int NOT NULL CHECK (amount_minor > 0),
  aggregate_minor int NOT NULL,
  currency char(3) NOT NULL,
  terms jsonb NOT NULL,
  terms_hash text NOT NULL,
  required_slots jsonb NOT NULL,
  proposed_by uuid NOT NULL REFERENCES persons(id),
  status text NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at timestamptz NOT NULL,
  decided_at timestamptz
);

CREATE TABLE approval_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL REFERENCES approval_requests(id),
  approver_id uuid NOT NULL REFERENCES persons(id),
  slot_index int NOT NULL,
  role text NOT NULL,
  decision text NOT NULL CHECK (decision IN ('approve', 'reject')),
  terms_hash text NOT NULL,
  decided_at timestamptz NOT NULL,
  UNIQUE (request_id, approver_id),
  UNIQUE (request_id, slot_index)
);
CREATE TRIGGER approval_decisions_append_only BEFORE UPDATE OR DELETE ON approval_decisions FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
```

- [ ] **Step 3: Write the failing API test**

`apps/api/test/operations.test.ts`:
```ts
import { beforeEach, describe, expect, it } from 'vitest';
import { handoffCodeFor } from '../src/modules/handoff/code';
import { api, drain, placeConfirmedOrder, setupPayment, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS, PRIVATE_PICKUP_MARKER, SANDBOX_IDS } from '../src/sandbox/seed';
import { freshWorld } from './helpers/sandbox';

let sb: Sandbox;
const P = SANDBOX_IDS.people;
const C = CATALOG_IDS;
const pilot = SANDBOX_IDS.markets.pilot;

beforeEach(async () => {
  ({ sb } = await freshWorld({ clockIso: '2026-12-07T15:00:00.000Z' }));
  await setupPayment(sb, P.buyer1);
});

async function completedOrder(item = { listingVersionId: C.versions.brownies, expectedTotalMinor: 2120, quantity: 1 }) {
  const id = await placeConfirmedOrder(sb, P.buyer1, { makerId: C.makers.a, makerPersonId: P.makerA, ...item });
  await api(sb, P.makerA, 'POST', `/v1/orders/${id}/handoffs/code`, { code: handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, id) });
  return id;
}
const propose = (as: string, orderId: string, amountMinor: number) => api(sb, as, 'POST', '/v1/ops/approvals/manual-refunds', { orderId, amountMinor, reason: 'damaged box' });
const decide = (as: string, requestId: string, termsHash: string, decision = 'approve') => api(sb, as, 'POST', `/v1/ops/approvals/${requestId}/decisions`, { termsHash, decision });

describe('manual refund approvals', () => {
  it('lets a support agent approve up to $15.00 and executes through the worker', async () => {
    const id = await completedOrder();
    const p = await propose(P.support, id, 1500);
    expect(p.body.requiredSlots).toEqual([['SUP', 'LEAD', 'OWN']]);
    expect((await decide(P.support, p.body.requestId, p.body.termsHash)).body.status).toBe('approved');
    await drain(sb);
    const refunds = await sb.deps.pool.query(`SELECT amount_minor, status, reason FROM refunds WHERE seller_order_id = $1`, [id]);
    expect(refunds.rows).toEqual([{ amount_minor: 1500, status: 'settled', reason: 'manual_refund' }]);
  });

  it('routes $15.01 to a supervisor', async () => {
    const id = await completedOrder();
    const p = await propose(P.support, id, 1501);
    expect((await decide(P.support, p.body.requestId, p.body.termsHash)).body.error.code).toBe('no_eligible_approval_slot');
    expect((await decide(P.founderB, p.body.requestId, p.body.termsHash)).body.status).toBe('approved');
  });

  it('never lets one person fill two slots, and leaves the request pending without a second eligible person', async () => {
    const id = await completedOrder({ listingVersionId: C.versions.maamoul, expectedTotalMinor: 9540, quantity: 5 });
    const p = await propose(P.founderB, id, 7501);
    expect(p.body.requiredSlots).toEqual([['LEAD', 'OWN'], ['FIN']]);
    expect((await decide(P.founderA, p.body.requestId, p.body.termsHash)).body).toMatchObject({ status: 'pending', filledSlots: 1 });
    expect((await decide(P.founderA, p.body.requestId, p.body.termsHash)).body.error.code).toBe('same_person_already_approved');
    expect((await decide(P.founderB, p.body.requestId, p.body.termsHash)).body.error.code).toBe('no_eligible_approval_slot');
    expect((await sb.deps.pool.query(`SELECT status FROM approval_requests WHERE id = $1`, [p.body.requestId])).rows[0].status).toBe('pending');
    await api(sb, P.founderA, 'POST', '/v1/ops/grants', { personId: P.support, role: 'FIN', marketId: pilot, expiresAt: null });
    expect((await decide(P.support, p.body.requestId, p.body.termsHash)).body.status).toBe('approved');
  });

  it('invalidates approval when the terms hash differs and refuses more than the refundable amount', async () => {
    const id = await completedOrder();
    const p = await propose(P.support, id, 500);
    expect((await decide(P.support, p.body.requestId, 'stale-hash')).body.error.code).toBe('terms_changed');
    expect((await propose(P.support, id, 1621)).body.error.code).toBe('exceeds_refundable');
  });

  it('chooses the tier from the total on the order: $12 then $5 needs a supervisor because the total is $17 (p.21)', async () => {
    const id = await completedOrder();
    const first = await propose(P.support, id, 1200);
    expect(first.body).toMatchObject({ aggregateMinor: 1200, requiredSlots: [['SUP', 'LEAD', 'OWN']] });
    expect((await decide(P.support, first.body.requestId, first.body.termsHash)).body.status).toBe('approved');
    const second = await propose(P.support, id, 500);
    expect(second.body).toMatchObject({ aggregateMinor: 1700, requiredSlots: [['LEAD', 'OWN']] });
    expect((await decide(P.support, second.body.requestId, second.body.termsHash)).body.error.code).toBe('no_eligible_approval_slot');
    expect((await decide(P.founderB, second.body.requestId, second.body.termsHash)).body.status).toBe('approved');
  });

  it('keeps a failed refund reserved so no other remedy can use it (DL-27)', async () => {
    const id = await completedOrder();
    sb.fake.scriptRefunds('fail');
    const p = await propose(P.support, id, 1200);
    await decide(P.support, p.body.requestId, p.body.termsHash);
    await drain(sb);
    expect((await sb.deps.pool.query(`SELECT status FROM refunds WHERE seller_order_id = $1`, [id])).rows).toEqual([{ status: 'failed' }]);
    const next = await propose(P.founderB, id, 1000);
    expect(next.body.error).toMatchObject({ code: 'exceeds_refundable', refundableMinor: 920 });
    expect((await propose(P.founderB, id, 1200)).body.error.code).toBe('exceeds_refundable'); // A05: no second $12 award
    expect((await propose(P.founderB, id, 920)).status).toBe(201); // at most the remaining $9.20
  });

  it('cannot dodge the $15 limit by splitting a request into two at the same moment (A06)', async () => {
    const id = await completedOrder();
    const [a, b] = await Promise.all([propose(P.support, id, 1000), propose(P.support, id, 1000)]);
    const tiers = [a.body, b.body].sort((x, y) => x.aggregateMinor - y.aggregateMinor);
    expect(tiers.map((t) => t.aggregateMinor)).toEqual([1000, 2000]);
    expect(tiers[0].requiredSlots).toEqual([['SUP', 'LEAD', 'OWN']]);
    expect(tiers[1].requiredSlots).toEqual([['LEAD', 'OWN']]); // the second $10 is judged on the $20 total
  });
});

describe('operations views', () => {
  it('shows a scoped order timeline without private pickup details', async () => {
    const id = await completedOrder();
    expect((await api(sb, P.buyer1, 'GET', `/v1/ops/orders/${id}/timeline`)).status).toBe(403);
    const t = await api(sb, P.support, 'GET', `/v1/ops/orders/${id}/timeline`);
    const types = t.body.entries.map((e: { type: string }) => e.type);
    for (const expected of ['order.submitted', 'order.accepted', 'order.confirmed', 'handoff.completed', 'capture']) expect(types).toContain(expected);
    expect(JSON.stringify(t.body)).not.toContain(PRIVATE_PICKUP_MARKER);
  });

  it('lists unresolved payments and dead jobs, and lets FIN requeue a dead job with a reason', async () => {
    sb.fake.scriptCharges('lost_response');
    await placeConfirmedOrder(sb, P.buyer1, { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 });
    sb.clock.advance(10 * 60_000);
    await sb.deps.pool.query(`UPDATE jobs SET status = 'dead', last_error = 'simulated' WHERE kind = 'payment.reconcile'`);
    const inbox = (await api(sb, P.founderA, 'GET', `/v1/ops/payment-review?marketId=${pilot}`)).body;
    expect(inbox.unresolvedPayments).toHaveLength(1);
    expect(inbox.deadJobs).toEqual([expect.objectContaining({ kind: 'payment.reconcile', lastError: 'simulated' })]);
    expect((await api(sb, P.support, 'GET', `/v1/ops/payment-review?marketId=${pilot}`)).status).toBe(403);
    const requeued = await api(sb, P.founderA, 'POST', `/v1/ops/jobs/${inbox.deadJobs[0].id}/requeue`, { reason: 'provider recovered' });
    expect(requeued.body.status).toBe('ready');
    await drain(sb);
    expect((await api(sb, P.founderA, 'GET', `/v1/ops/payment-review?marketId=${pilot}`)).body.unresolvedPayments).toEqual([]);
  });

  it('scopes the inbox to the staff member\'s market; unlinked jobs are platform-only', async () => {
    await completedOrder();
    await sb.deps.pool.query(`UPDATE jobs SET status = 'dead', last_error = 'simulated' WHERE kind = 'order.response_expiry'`);
    await sb.deps.pool.query(`INSERT INTO jobs (kind, operation_key, payload, status, due_at, created_at, updated_at) VALUES ('provider_event.process', 'provider_event:unlinked', '{}', 'dead', now(), now(), now())`);
    await api(sb, P.founderA, 'POST', '/v1/ops/grants', { personId: P.support, role: 'OPS', marketId: pilot, expiresAt: null });
    await api(sb, P.founderA, 'POST', '/v1/ops/grants', { personId: P.buyer2, role: 'OPS', marketId: SANDBOX_IDS.markets.london, expiresAt: null });
    const kinds = (body: { deadJobs: { kind: string }[] }) => body.deadJobs.map((j) => j.kind).sort();
    expect(kinds((await api(sb, P.support, 'GET', `/v1/ops/payment-review?marketId=${pilot}`)).body)).toEqual(['order.response_expiry']);
    expect(kinds((await api(sb, P.founderA, 'GET', `/v1/ops/payment-review?marketId=${pilot}`)).body)).toEqual(['order.response_expiry', 'provider_event.process']);
    expect((await api(sb, P.buyer2, 'GET', `/v1/ops/payment-review?marketId=${SANDBOX_IDS.markets.london}`)).body.deadJobs).toEqual([]);
    expect((await api(sb, P.buyer2, 'GET', `/v1/ops/payment-review?marketId=${pilot}`)).status).toBe(403);
  });
});
```

Run: `npx vitest run test/operations.test.ts` → Expected: FAIL, routes missing.

- [ ] **Step 4: Implement approvals**

`apps/api/src/modules/operations/approvals.ts`:
```ts
import { manualRefundApprovalSlots, type StaffRole } from '@sah/domain';
import type { Tx } from '../../db/pool';
import type { TxContext } from '../../http/command';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { digest } from '../../platform/idempotency';
import { hasRole, requireAnyRole } from '../identity/actor';
import { ACCOUNTS, postJournal } from '../ledger/journals';
import { lockOrder } from '../orders/repo';
import { requestRefund } from '../payments/refunds';

export async function proposeManualRefund(ctx: TxContext, input: { orderId: string; amountMinor: number; reason: string }) {
  const { tx, actor, now } = ctx;
  const order = await lockOrder(tx, input.orderId);
  requireAnyRole(actor, ['SUP', 'LEAD', 'OWN', 'OPS'], order.marketId);
  if (order.status !== 'completed') throw err.conflict('manual_refund_requires_completed_order', { status: order.status });
  // DL-27: a failed refund that has not been re-sent is still owed, so its amount stays reserved.
  const refunded = (await tx.query<{ n: number }>(
    `SELECT COALESCE(sum(r.amount_minor), 0)::int AS n FROM refunds r
     WHERE r.seller_order_id = $1 AND (r.status <> 'failed' OR NOT EXISTS (SELECT 1 FROM refunds x WHERE x.retry_of = r.id))`, [order.id])).rows[0].n;
  const pending = (await tx.query<{ n: number }>(`SELECT COALESCE(sum(amount_minor), 0)::int AS n FROM approval_requests WHERE subject_id = $1 AND status = 'pending'`, [order.id])).rows[0].n;
  const refundableMinor = order.totalMinor - refunded - pending;
  if (input.amountMinor > refundableMinor) throw err.invalid('exceeds_refundable', { refundableMinor });
  // p.21 / DL-24: the approval tier follows the total of related remedies, not this amount alone. Until support cases
  // exist (Plan 04), "related" means every pending or approved remedy on the same order.
  const related = await caseAggregate(tx, order.id);
  const aggregateMinor = related + input.amountMinor;
  const terms = { action: 'manual_refund', orderId: order.id, amountMinor: input.amountMinor, aggregateMinor, currency: order.currency, reason: input.reason, funding: 'platform' };
  const termsHash = digest(terms);
  const requiredSlots = manualRefundApprovalSlots(aggregateMinor);
  const r = await tx.query<{ id: string }>(
    `INSERT INTO approval_requests (action, market_id, subject_type, subject_id, amount_minor, aggregate_minor, currency, terms, terms_hash, required_slots, proposed_by, status, created_at)
     VALUES ('manual_refund', $1, 'seller_order', $2, $3, $4, $5, $6, $7, $8, $9, 'pending', $10) RETURNING id`,
    [order.marketId, order.id, input.amountMinor, aggregateMinor, order.currency, JSON.stringify(terms), termsHash, JSON.stringify(requiredSlots), actor.personId, now],
  );
  await recordAudit(tx, { actorId: actor.personId, action: 'approval.proposed', subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId, after: { requestId: r.rows[0].id, amountMinor: input.amountMinor, aggregateMinor }, reason: input.reason, at: now });
  return { requestId: r.rows[0].id, termsHash, aggregateMinor, requiredSlots, status: 'pending' };
}

/** Total of every remedy already tied to the order: pending and approved requests (Task 15b adds owed refunds). */
async function caseAggregate(tx: Tx, orderId: string): Promise<number> {
  return (await tx.query<{ n: number }>(
    `SELECT COALESCE(sum(amount_minor), 0)::int AS n FROM approval_requests WHERE subject_id = $1 AND status IN ('pending', 'approved')`, [orderId])).rows[0].n;
}
const slotsFor = (_action: string, aggregateMinor: number): StaffRole[][] => manualRefundApprovalSlots(aggregateMinor);

/** Checks are made at decision time against the actual person, role, scope and exact terms (p.21, p.23, security S03). */
export async function decideApproval(ctx: TxContext, input: { requestId: string; termsHash: string; decision: 'approve' | 'reject' }) {
  const { tx, actor, now } = ctx;
  const head = (await tx.query<{ orderId: string }>(`SELECT subject_id AS "orderId" FROM approval_requests WHERE id = $1`, [input.requestId])).rows[0];
  if (!head) throw err.notFound('approval_not_found');
  await lockOrder(tx, head.orderId); // A06: lock the case (the order) before the request, as every remedy does
  const req = (await tx.query(
    `SELECT id, action, market_id AS "marketId", subject_id AS "orderId", amount_minor AS "amountMinor", aggregate_minor AS "aggregateMinor", currency, terms, terms_hash AS "termsHash", required_slots AS "slots", status
     FROM approval_requests WHERE id = $1 FOR UPDATE`, [input.requestId])).rows[0];
  if (req.status !== 'pending') throw err.conflict('approval_closed', { status: req.status });
  // A06: a related remedy may have appeared since the proposal. Re-price the tier on the order's total now. If it
  // changed, store the new terms (earlier approvals no longer count) and ask for a decision on them.
  const aggregateMinor = await caseAggregate(tx, req.orderId);
  const fresh = slotsFor(req.action, aggregateMinor);
  if (JSON.stringify(fresh) !== JSON.stringify(req.slots)) {
    const terms = { ...req.terms, aggregateMinor };
    const termsHash = digest(terms);
    await tx.query(`UPDATE approval_requests SET aggregate_minor = $2, terms = $3, terms_hash = $4, required_slots = $5 WHERE id = $1`,
      [req.id, aggregateMinor, JSON.stringify(terms), termsHash, JSON.stringify(fresh)]);
    await recordAudit(tx, { actorId: actor.personId, action: 'approval.tier_refreshed', subjectType: 'seller_order', subjectId: req.orderId, marketId: req.marketId, after: { requestId: req.id, aggregateMinor, requiredSlots: fresh }, at: now });
    return { status: 'terms_changed' as const, termsHash, aggregateMinor, requiredSlots: fresh };
  }
  if (input.termsHash !== req.termsHash) throw err.conflict('terms_changed', { termsHash: req.termsHash, requiredSlots: req.slots });
  const slots = req.slots as StaffRole[][];
  const decisions = (await tx.query<{ approverId: string; slotIndex: number }>(
    `SELECT approver_id AS "approverId", slot_index AS "slotIndex" FROM approval_decisions WHERE request_id = $1 AND terms_hash = $2`, [req.id, req.termsHash])).rows;
  if (decisions.some((d) => d.approverId === actor.personId)) throw err.conflict('same_person_already_approved');
  const filled = new Set(decisions.map((d) => d.slotIndex));
  const slotIndex = slots.findIndex((roles, i) => !filled.has(i) && roles.some((r) => hasRole(actor, r, req.marketId)));
  if (slotIndex < 0) throw err.forbidden('no_eligible_approval_slot');
  const role = slots[slotIndex].find((r) => hasRole(actor, r, req.marketId))!;
  await tx.query(
    `INSERT INTO approval_decisions (request_id, approver_id, slot_index, role, decision, terms_hash, decided_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [req.id, actor.personId, slotIndex, role, input.decision, input.termsHash, now],
  );
  await recordAudit(tx, { actorId: actor.personId, action: `approval.${input.decision}`, subjectType: 'seller_order', subjectId: req.orderId, marketId: req.marketId, after: { requestId: req.id, role, slotIndex }, at: now });

  if (input.decision === 'reject') {
    await tx.query(`UPDATE approval_requests SET status = 'rejected', decided_at = $2 WHERE id = $1`, [req.id, now]);
    return { status: 'rejected', filledSlots: filled.size + 1, requiredSlots: slots.length };
  }
  if (filled.size + 1 < slots.length) return { status: 'pending', filledSlots: filled.size + 1, requiredSlots: slots.length };

  await tx.query(`UPDATE approval_requests SET status = 'approved', decided_at = $2 WHERE id = $1`, [req.id, now]);
  const attempt = (await tx.query<{ id: string }>(`SELECT id FROM payment_attempts WHERE seller_order_id = $1 AND status = 'succeeded' LIMIT 1`, [req.orderId])).rows[0];
  // Sandbox funding is platform-only (DL-14); maker-debit remedies with the 24 h objection window arrive in Plan 04.
  await postJournal(tx, {
    economicEventKey: `remedy:${req.id}`, kind: 'platform_funded_remedy', sellerOrderId: req.orderId, currency: req.currency, now,
    postings: [{ account: ACCOUNTS.platformRemedyExpense, amountMinor: req.amountMinor }, { account: ACCOUNTS.refundObligation, amountMinor: -req.amountMinor }],
  });
  await requestRefund(tx, { remedyKey: `manual-refund:${req.id}`, sellerOrderId: req.orderId, attemptId: attempt.id, amountMinor: req.amountMinor, currency: req.currency, reason: 'manual_refund', now });
  await recordAudit(tx, { actorId: null, action: 'approval.queued_for_execution', subjectType: 'seller_order', subjectId: req.orderId, marketId: req.marketId, after: { requestId: req.id }, at: now });
  return { status: 'approved', filledSlots: slots.length, requiredSlots: slots.length };
}
```

- [ ] **Step 5: Implement timeline, inbox, requeue and routes**

`apps/api/src/modules/operations/timeline.ts`:
```ts
import type { Queryable } from '../../db/pool';
import { requireAnyRole, type Actor } from '../identity/actor';
import { getOrder } from '../orders/repo';

export async function orderTimeline(db: Queryable, actor: Actor, orderId: string) {
  const order = await getOrder(db, orderId);
  requireAnyRole(actor, ['OWN', 'OPS', 'SUP', 'LEAD', 'FIN', 'COMP'], order.marketId);
  const rows = await db.query(
    `SELECT 'audit' AS source, action AS type, actor_id AS "actorId", reason, at FROM audit_events WHERE subject_type = 'seller_order' AND subject_id = $1
     UNION ALL SELECT 'outbox', event_type, NULL, NULL, occurred_at FROM outbox WHERE aggregate_id = $1
     UNION ALL SELECT 'journal', kind, NULL, provider_ref, posted_at FROM journals WHERE seller_order_id = $1
     UNION ALL SELECT 'payment_attempt', 'attempt_' || attempt_no || '_' || status, NULL, provider_object_id, updated_at FROM payment_attempts WHERE seller_order_id = $1
     UNION ALL SELECT 'refund', 'refund_' || status, NULL, reason, updated_at FROM refunds WHERE seller_order_id = $1
     ORDER BY at, source`,
    [orderId],
  );
  return { orderId, status: order.status, paymentStatus: order.paymentStatus, entries: rows.rows };
}
```

`apps/api/src/modules/operations/inbox.ts`:
```ts
import { addMs } from '@sah/domain';
import type { Queryable } from '../../db/pool';
import { hasRole, requireAnyRole, type Actor } from '../identity/actor';
import { listExceptions } from '../reconciliation/reconcile';

export async function paymentReviewInbox(db: Queryable, actor: Actor, input: { marketId: string; now: Date }) {
  requireAnyRole(actor, ['OWN', 'FIN', 'OPS', 'LEAD'], input.marketId);
  const staleBefore = addMs(input.now, -5 * 60_000);
  const unresolvedPayments = await db.query(
    `SELECT a.id, a.seller_order_id AS "sellerOrderId", a.status, a.updated_at AS "since", a.last_error AS "lastError"
     FROM payment_attempts a JOIN seller_orders o ON o.id = a.seller_order_id
     WHERE o.market_id = $1 AND a.status IN ('unknown', 'processing') AND a.updated_at < $2 ORDER BY a.updated_at`, [input.marketId, staleBefore]);
  const refunds = await db.query(
    `SELECT r.id, r.seller_order_id AS "sellerOrderId", r.status, r.amount_minor AS "amountMinor", r.updated_at AS "since"
     FROM refunds r JOIN seller_orders o ON o.id = r.seller_order_id
     WHERE o.market_id = $1 AND NOT EXISTS (SELECT 1 FROM refunds x WHERE x.retry_of = r.id)
       AND (r.status = 'failed' OR (r.status IN ('due', 'processing') AND r.updated_at < $2)) ORDER BY r.updated_at`, [input.marketId, staleBefore]);
  // Jobs carry no market column, so the market comes from the order behind the job. Jobs that cannot be tied to
  // any order (e.g. an unmatched provider event) are shown only to platform-wide OWN or FIN.
  const platformWide = hasRole(actor, 'OWN', null) || hasRole(actor, 'FIN', null);
  const deadJobs = await db.query(
    `SELECT j.id, j.kind, j.operation_key AS "operationKey", j.last_error AS "lastError", j.updated_at AS "since", o.market_id AS "marketId"
     FROM jobs j
     LEFT JOIN payment_attempts pa ON pa.id = (j.payload->>'attemptId')::uuid
     LEFT JOIN refunds rf ON rf.id = (j.payload->>'refundId')::uuid
     LEFT JOIN seller_orders o ON o.id = COALESCE((j.payload->>'orderId')::uuid, pa.seller_order_id, rf.seller_order_id)
     WHERE j.status = 'dead' AND (o.market_id = $1 OR (o.market_id IS NULL AND $2::boolean))
     ORDER BY j.updated_at`, [input.marketId, platformWide]);
  const handoffReviews = await db.query(
    `SELECT r.seller_order_id AS "sellerOrderId", r.reason, r.requested_at AS "requestedAt" FROM handoff_review_requests r JOIN seller_orders o ON o.id = r.seller_order_id
     WHERE o.market_id = $1 AND r.resolved_at IS NULL ORDER BY r.requested_at`, [input.marketId]);
  const approvals = await db.query(
    `SELECT id, action, subject_id AS "orderId", amount_minor AS "amountMinor", required_slots AS "requiredSlots", created_at AS "createdAt"
     FROM approval_requests WHERE market_id = $1 AND status = 'pending' ORDER BY created_at`, [input.marketId]);
  return {
    unresolvedPayments: unresolvedPayments.rows,
    refundsNeedingAttention: refunds.rows,
    deadJobs: deadJobs.rows,
    handoffReviews: handoffReviews.rows,
    pendingApprovals: approvals.rows,
    reconciliationExceptions: hasRole(actor, 'FIN', input.marketId) ? await listExceptions(db, 'open', { marketId: input.marketId, includeUnattributed: hasRole(actor, 'FIN', null) }) : [],
  };
}
```

`apps/api/src/modules/operations/jobs-admin.ts`:
```ts
import type { Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { requireAnyRole, type Actor } from '../identity/actor';

/** An authorized operator replays the original operation (same operation key) after recording why (arch §4). */
export async function requeueDeadJob(tx: Tx, actor: Actor, input: { jobId: string; reason: string; now: Date }) {
  requireAnyRole(actor, ['OWN', 'FIN'], null);
  const job = (await tx.query(`SELECT id, kind, status FROM jobs WHERE id = $1 FOR UPDATE`, [input.jobId])).rows[0];
  if (!job) throw err.notFound('job_not_found');
  if (job.status !== 'dead') throw err.conflict('job_not_dead', { status: job.status });
  await tx.query(`UPDATE jobs SET status = 'ready', attempts = 0, lease_token = NULL, due_at = $2, updated_at = $2 WHERE id = $1`, [job.id, input.now]); // same operation key; a new claim gets a new token
  await recordAudit(tx, { actorId: actor.personId, action: 'job.requeued', subjectType: 'job', subjectId: job.id, reason: input.reason, after: { kind: job.kind }, at: input.now });
  return { id: job.id, kind: job.kind, status: 'ready' };
}
```

`apps/api/src/modules/operations/routes.ts`:
```ts
import { z } from 'zod';
import { command, created, ok, query } from '../../http/command';
import type { RouteModule } from '../../routes';
import { decideApproval, proposeManualRefund } from './approvals';
import { paymentReviewInbox } from './inbox';
import { requeueDeadJob } from './jobs-admin';
import { orderTimeline } from './timeline';

export const operationsRoutes: RouteModule = (app, deps) => {
  app.get('/v1/ops/orders/:orderId/timeline', query(deps, async ({ tx, actor }, { params }) => orderTimeline(tx, actor, params.orderId)));

  app.get('/v1/ops/payment-review', query(deps, async ({ tx, actor, now }, { query: q }) =>
    paymentReviewInbox(tx, actor, { marketId: z.string().uuid().parse(q.marketId), now })));

  app.post('/v1/ops/approvals/manual-refunds', command(deps, 'approval.propose_manual_refund', z.object({
    orderId: z.string().uuid(), amountMinor: z.number().int().positive(), reason: z.string().min(3).max(500),
  }), async (ctx, { body }) => created(await proposeManualRefund(ctx, body))));

  app.post('/v1/ops/approvals/:requestId/decisions', command(deps, 'approval.decide', z.object({
    termsHash: z.string().min(8), decision: z.enum(['approve', 'reject']),
  }), async (ctx, { params, body }) => {
    const result = await decideApproval(ctx, { requestId: params.requestId, ...body });
    // A refreshed tier is stored (not rolled back) and returned as a conflict carrying the new terms to decide on.
    return result.status === 'terms_changed' ? { statusCode: 409, body: { error: { code: 'terms_changed', messageKey: 'errors.terms_changed', ...result } } } : ok(result);
  }));

  app.post('/v1/ops/jobs/:jobId/requeue', command(deps, 'job.requeue', z.object({ reason: z.string().min(3).max(500) }),
    async ({ tx, actor, now }, { params, body }) => ok(await requeueDeadJob(tx, actor, { jobId: params.jobId, reason: body.reason, now }))));
};
```

Modify `apps/api/src/routes.ts`. Add `import { operationsRoutes } from './modules/operations/routes';` and append `operationsRoutes,`.

- [ ] **Step 6: Run tests to verify they pass**

Run: `npx vitest run test/operations.test.ts`
Expected: PASS, 10 tests. Then `npm test` (root) → all green.

- [ ] **Step 7: Commit**

```bash
git add -A
git commit -m "feat(ops): scoped timeline, payment-review inbox, distinct-person approval matrix and job requeue"
```

---

### Task 15b: Owed missing-item refund and goodwill credit (thin slice of Plan 04, p.14 and p.21)

> **R2 tickets (Codex engineering review, 26 November 2026).** Each ticket is built test-first: write the acceptance test, watch it fail, then make the change. The owner builds, the reviewer reviews, and for anything that moves money the named human engineering owner signs off before merge. QA records the acceptance case only on the integrated build. Status: ticketed, not yet built or run.
>
> | Ticket | Case | Finding | Owner / reviewer | Acceptance test (write first) | Required change |
> |---|---|---|---|---|---|
> | R2-15e | A05, A06 | Every cash remedy goes through the shared allocator, including the missing-item refund, with the R2-11c lock order. | Finance / human engineering owner | `remedies.test.ts`: "refuses an owed refund larger than what is left after a concurrent manual refund". | Missing-item refunds call `requestRefund` only (no direct inserts). |

**Why now:** the founders' acceptance example from p.21 must run in P1. A $12 owed refund proceeds on its own rule, and a $5 goodwill award needs a supervisor because the order's total is $17. Plan 04 later adds customer-reported cases, evidence, objections, partial quantities, tax shares and credit redemption.

**Files:**
- Modify: `packages/domain/src/authority.ts` (append `goodwillApprovalSlots`); Test: `packages/domain/test/authority.test.ts` (append)
- Create: `apps/api/src/db/migrations/012_remedies.sql`
- Create: `apps/api/src/modules/operations/remedies.ts`
- Modify: `apps/api/src/modules/operations/approvals.ts` (aggregate via `relatedRemediesMinor`; execute goodwill on approval)
- Modify: `apps/api/src/modules/operations/routes.ts` (two routes)
- Test: `apps/api/test/remedies.test.ts`

**Interfaces:**
- Consumes: `requestRefund` (Task 11), `postJournal`, `ACCOUNTS` (Task 10), `decideApproval` (Task 15), `requireOwnMaker` (Task 6).
- Produces:
  - `goodwillApprovalSlots(aggregateMinor)`: ≤1500 `[[SUP,LEAD,OWN]]`, ≤7500 `[[LEAD,OWN]]`, above that `[[LEAD,OWN],[FIN]]` (p.21: "then financial escalation").
  - `relatedRemediesMinor(db, orderId)`: owed remedies plus pending and approved discretionary remedies on the order. Both manual refunds and goodwill use it to pick a tier (DL-24).
  - `confirmMissingItem(ctx, {orderId, lineId})` (the order's maker only, completed orders): refunds that line plus its service-fee share at once, with no discretionary approval. It removes that line's commission and records a maker adjustment. Idempotent per line (DL-29).
  - `proposeGoodwillCredit(ctx, {orderId, amountMinor, reason})`. On final approval, `decideApproval` books platform-funded customer credit (DL-30). Nothing is paid out in cash.
  - Routes: `POST /v1/orders/:id/missing-items {lineId}` and `POST /v1/ops/approvals/goodwill-credits {orderId, amountMinor, reason}`

- [ ] **Step 1: Domain tiers for goodwill**

Append to `packages/domain/test/authority.test.ts`:
```ts
describe('goodwill approval slots (p.21)', () => {
  it.each([
    [1500, [['SUP', 'LEAD', 'OWN']]],
    [1700, [['LEAD', 'OWN']]],
    [7500, [['LEAD', 'OWN']]],
    [7501, [['LEAD', 'OWN'], ['FIN']]],
  ])('%i minor units → %j', (amount, slots) => {
    expect(goodwillApprovalSlots(amount)).toEqual(slots);
  });
});
```
Change that file's import to `import { goodwillApprovalSlots, manualRefundApprovalSlots } from '../src';`.

Append to `packages/domain/src/authority.ts`:
```ts
/** p.21 goodwill: Agent up to $15, Supervisor above $15 through $75, then financial escalation with a distinct Finance reviewer. */
export function goodwillApprovalSlots(aggregateMinor: number): StaffRole[][] {
  assertMinor(aggregateMinor);
  if (aggregateMinor <= 0) throw new RangeError('goodwill amount must be positive');
  if (aggregateMinor <= 1500) return [['SUP', 'LEAD', 'OWN']];
  if (aggregateMinor <= 7500) return [['LEAD', 'OWN']];
  return [['LEAD', 'OWN'], ['FIN']];
}
```
Run: `npm test -w @sah/domain` → Expected: PASS.

- [ ] **Step 2: Write the migration**

`apps/api/src/db/migrations/012_remedies.sql`:
```sql
ALTER TABLE approval_requests DROP CONSTRAINT approval_requests_action_check;
ALTER TABLE approval_requests ADD CONSTRAINT approval_requests_action_check CHECK (action IN ('manual_refund', 'goodwill_credit'));

-- Objective, policy-owed remedies (p.21 "policy-owed refund"). One per order line.
CREATE TABLE owed_remedies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  remedy_key text NOT NULL UNIQUE,
  seller_order_id uuid NOT NULL REFERENCES seller_orders(id),
  line_id uuid NOT NULL REFERENCES item_snapshots(id),
  kind text NOT NULL CHECK (kind IN ('missing_item')),
  amount_minor int NOT NULL CHECK (amount_minor > 0),
  confirmed_by uuid NOT NULL REFERENCES persons(id),
  refund_id uuid REFERENCES refunds(id),
  created_at timestamptz NOT NULL,
  UNIQUE (seller_order_id, line_id)
);

-- Platform-funded store credit. Redemption arrives in Plan 04.
CREATE TABLE customer_credits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES persons(id),
  market_id uuid NOT NULL REFERENCES markets(id),
  seller_order_id uuid REFERENCES seller_orders(id),
  source_request_id uuid NOT NULL UNIQUE REFERENCES approval_requests(id),
  currency char(3) NOT NULL,
  amount_minor int NOT NULL CHECK (amount_minor > 0),
  created_at timestamptz NOT NULL
);
```

- [ ] **Step 3: Write the failing test**

`apps/api/test/remedies.test.ts`:
```ts
import { beforeEach, describe, expect, it } from 'vitest';
import { handoffCodeFor } from '../src/modules/handoff/code';
import { ACCOUNTS, accountBalance } from '../src/modules/ledger/journals';
import { accept, api, checkout, drain, getOrderAs, releaseToMaker, setupPayment, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../src/sandbox/seed';
import { freshWorld } from './helpers/sandbox';

let sb: Sandbox;
const P = SANDBOX_IDS.people;
const C = CATALOG_IDS;

beforeEach(async () => {
  ({ sb } = await freshWorld({ clockIso: '2026-12-07T15:00:00.000Z' }));
  await setupPayment(sb, P.buyer1);
});

/** Brownie tray ($20) + date maamoul ($18) from Maker A in one order: $38.00 + $2.28 fee = $40.28, then picked up. */
async function completedTwoLineOrder(): Promise<{ id: string; browniesLine: string }> {
  const res = await checkout(sb, P.buyer1, { sellers: [{ makerId: C.makers.a, expectedTotalMinor: 4028, lines: [
    { listingVersionId: C.versions.brownies, quantity: 1 }, { listingVersionId: C.versions.maamoul, quantity: 1 },
  ] }] });
  const id = res.body.orders[0].sellerOrderId as string;
  await releaseToMaker(sb);
  await accept(sb, P.makerA, id);
  await drain(sb);
  await api(sb, P.makerA, 'POST', `/v1/orders/${id}/handoffs/code`, { code: handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, id) });
  const items = (await getOrderAs(sb, P.buyer1, id)).body.items as { lineId: string; title: string }[];
  return { id, browniesLine: items.find((i) => i.title === 'Brownie tray')!.lineId };
}
const bal = (account: string, owner?: string) => accountBalance(sb.deps.pool, account, owner);

describe('owed refund for a missing item (DL-29)', () => {
  it('refunds the line and its fee share at once, with no approval, and only once', async () => {
    const { id, browniesLine } = await completedTwoLineOrder();
    expect((await api(sb, P.support, 'POST', `/v1/orders/${id}/missing-items`, { lineId: browniesLine })).status).toBe(404);
    const first = await api(sb, P.makerA, 'POST', `/v1/orders/${id}/missing-items`, { lineId: browniesLine });
    expect(first.body).toMatchObject({ amountMinor: 2120, alreadyConfirmed: false });
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${id}/missing-items`, { lineId: browniesLine })).body.alreadyConfirmed).toBe(true);
    await drain(sb);
    const refunds = (await sb.deps.pool.query(`SELECT amount_minor, status, reason FROM refunds WHERE seller_order_id = $1`, [id])).rows;
    expect(refunds).toEqual([{ amount_minor: 2120, status: 'settled', reason: 'missing_item' }]);
    expect(await bal(ACCOUNTS.commissionRevenue)).toBe(-288); // only the maamoul line's commission remains
    expect(await bal(ACCOUNTS.serviceFeeRevenue)).toBe(-108);
    const statement = (await api(sb, P.makerA, 'GET', '/v1/maker/statement')).body;
    expect(statement.adjustments).toEqual([expect.objectContaining({ amountMinor: -1680, reason: 'missing_item' })]);
  });
});

describe('goodwill credit (DL-30) and the p.21 example', () => {
  it('lets the owed refund proceed on its own rule, then routes goodwill on the order total', async () => {
    const { id, browniesLine } = await completedTwoLineOrder();
    await api(sb, P.makerA, 'POST', `/v1/orders/${id}/missing-items`, { lineId: browniesLine }); // owed, no approval
    const goodwill = await api(sb, P.support, 'POST', '/v1/ops/approvals/goodwill-credits', { orderId: id, amountMinor: 500, reason: 'sorry for the missing tray' });
    expect(goodwill.body).toMatchObject({ aggregateMinor: 2620, requiredSlots: [['LEAD', 'OWN']] });
    const decide = (as: string) => api(sb, as, 'POST', `/v1/ops/approvals/${goodwill.body.requestId}/decisions`, { termsHash: goodwill.body.termsHash, decision: 'approve' });
    expect((await decide(P.support)).body.error.code).toBe('no_eligible_approval_slot');
    expect((await decide(P.founderB)).body.status).toBe('approved');
    expect(await bal(ACCOUNTS.customerCredit, P.buyer1)).toBe(-500); // owed to the customer as store credit
    expect(await bal(ACCOUNTS.platformRemedyExpense)).toBe(500);
    await drain(sb);
    expect((await sb.deps.pool.query(`SELECT count(*)::int AS n FROM refunds WHERE seller_order_id = $1`, [id])).rows[0].n).toBe(1); // no cash for goodwill
  });

  it('re-checks the tier when an owed refund arrives between the proposal and the approval (A06)', async () => {
    const { id, browniesLine } = await completedTwoLineOrder();
    const goodwill = await api(sb, P.support, 'POST', '/v1/ops/approvals/goodwill-credits', { orderId: id, amountMinor: 500, reason: 'late pickup' });
    expect(goodwill.body.requiredSlots).toEqual([['SUP', 'LEAD', 'OWN']]);
    await api(sb, P.makerA, 'POST', `/v1/orders/${id}/missing-items`, { lineId: browniesLine }); // $21.20 now owed on the same order
    const decide = (as: string, termsHash: string) => api(sb, as, 'POST', `/v1/ops/approvals/${goodwill.body.requestId}/decisions`, { termsHash, decision: 'approve' });
    const stale = await decide(P.support, goodwill.body.termsHash);
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatchObject({ code: 'terms_changed', aggregateMinor: 2620, requiredSlots: [['LEAD', 'OWN']] });
    expect((await decide(P.support, stale.body.error.termsHash)).body.error.code).toBe('no_eligible_approval_slot');
    expect((await decide(P.founderB, stale.body.error.termsHash)).body.status).toBe('approved');
  });

  it('refuses an owed refund larger than what is left of the charge, through the same cap as every refund (A05)', async () => {
    const { id, browniesLine } = await completedTwoLineOrder();
    const full = await api(sb, P.founderB, 'POST', '/v1/ops/approvals/manual-refunds', { orderId: id, amountMinor: 3000, reason: 'whole order spoiled' });
    await api(sb, P.founderB, 'POST', `/v1/ops/approvals/${full.body.requestId}/decisions`, { termsHash: full.body.termsHash, decision: 'approve' });
    const owed = await api(sb, P.makerA, 'POST', `/v1/orders/${id}/missing-items`, { lineId: browniesLine });
    expect(owed.status).toBe(409);
    expect(owed.body.error).toMatchObject({ code: 'exceeds_refundable', refundableMinor: 1028 }); // $40.28 captured, $30.00 already promised
  });

  it('keeps a lone $5 goodwill award at support level', async () => {
    const { id } = await completedTwoLineOrder();
    const goodwill = await api(sb, P.support, 'POST', '/v1/ops/approvals/goodwill-credits', { orderId: id, amountMinor: 500, reason: 'late pickup' });
    expect(goodwill.body.requiredSlots).toEqual([['SUP', 'LEAD', 'OWN']]);
    const done = await api(sb, P.support, 'POST', `/v1/ops/approvals/${goodwill.body.requestId}/decisions`, { termsHash: goodwill.body.termsHash, decision: 'approve' });
    expect(done.body.status).toBe('approved');
  });
});
```

Run: `npx vitest run test/remedies.test.ts` → Expected: FAIL, routes missing.

- [ ] **Step 4: Implement remedies**

`apps/api/src/modules/operations/remedies.ts`:
```ts
import { goodwillApprovalSlots } from '@sah/domain';
import type { Queryable } from '../../db/pool';
import type { TxContext } from '../../http/command';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { digest } from '../../platform/idempotency';
import { notify } from '../../platform/notifications';
import { requireOwnMaker } from '../catalog/makers';
import { requireAnyRole } from '../identity/actor';
import { ACCOUNTS, postJournal } from '../ledger/journals';
import { lockOrder } from '../orders/repo';
import { requestRefund } from '../payments/refunds';

/** Every remedy already tied to the order: owed refunds plus pending and approved discretionary ones (p.21, DL-24). */
export async function relatedRemediesMinor(db: Queryable, orderId: string): Promise<number> {
  const r = await db.query<{ n: number }>(
    `SELECT (COALESCE((SELECT sum(amount_minor) FROM owed_remedies WHERE seller_order_id = $1), 0)
           + COALESCE((SELECT sum(amount_minor) FROM approval_requests WHERE subject_id = $1 AND status IN ('pending', 'approved')), 0))::int AS n`,
    [orderId],
  );
  return r.rows[0].n;
}

/**
 * DL-29: the maker confirms a whole line was missing. That makes the refund objective and owed, so it runs at once with
 * no discretionary approval (p.21), refunding the line plus its service-fee share and removing its commission (p.14).
 */
export async function confirmMissingItem(ctx: TxContext, input: { orderId: string; lineId: string }) {
  const { tx, actor, now } = ctx;
  const maker = await requireOwnMaker(tx, actor);
  const order = await lockOrder(tx, input.orderId);
  if (order.makerId !== maker.id) throw err.notFound('order_not_found');
  if (order.status !== 'completed') throw err.conflict('missing_item_requires_completed_order', { status: order.status });
  const line = (await tx.query<{ id: string; title: string; netMinor: number; serviceFeeMinor: number; commissionMinor: number }>(
    `SELECT id, title, net_minor AS "netMinor", service_fee_minor AS "serviceFeeMinor", commission_minor AS "commissionMinor"
     FROM item_snapshots WHERE id = $1 AND seller_order_id = $2`, [input.lineId, order.id])).rows[0];
  if (!line) throw err.notFound('line_not_found');
  const existing = (await tx.query(
    `SELECT id, amount_minor AS "amountMinor", refund_id AS "refundId" FROM owed_remedies WHERE seller_order_id = $1 AND line_id = $2`, [order.id, line.id])).rows[0];
  if (existing) return { owedRemedyId: existing.id, amountMinor: existing.amountMinor, refundId: existing.refundId, alreadyConfirmed: true };

  const amountMinor = line.netMinor + line.serviceFeeMinor; // tax is zero in this slice; Plan 04 adds the tax share
  const makerShare = line.netMinor - line.commissionMinor;
  const attempt = (await tx.query<{ id: string }>(`SELECT id FROM payment_attempts WHERE seller_order_id = $1 AND status = 'succeeded' LIMIT 1`, [order.id])).rows[0];
  const remedyKey = `missing-item:${order.id}:${line.id}`;
  await postJournal(tx, {
    economicEventKey: remedyKey, kind: 'missing_item_refund', sellerOrderId: order.id, currency: order.currency, now,
    postings: [
      { account: ACCOUNTS.makerPayable, ownerId: order.makerId, amountMinor: makerShare },
      { account: ACCOUNTS.commissionRevenue, amountMinor: line.commissionMinor },
      { account: ACCOUNTS.serviceFeeRevenue, amountMinor: line.serviceFeeMinor },
      { account: ACCOUNTS.refundObligation, amountMinor: -amountMinor },
    ],
  });
  await tx.query(
    `INSERT INTO maker_adjustments (adjustment_key, maker_id, seller_order_id, currency, amount_minor, reason, created_at) VALUES ($1, $2, $3, $4, $5, 'missing_item', $6)`,
    [remedyKey, order.makerId, order.id, order.currency, -makerShare, now],
  );
  const { refundId } = await requestRefund(tx, { remedyKey, sellerOrderId: order.id, attemptId: attempt.id, amountMinor, currency: order.currency, reason: 'missing_item', now });
  const ins = await tx.query<{ id: string }>(
    `INSERT INTO owed_remedies (remedy_key, seller_order_id, line_id, kind, amount_minor, confirmed_by, refund_id, created_at)
     VALUES ($1, $2, $3, 'missing_item', $4, $5, $6, $7) RETURNING id`,
    [remedyKey, order.id, line.id, amountMinor, actor.personId, refundId, now],
  );
  await recordAudit(tx, { actorId: actor.personId, action: 'remedy.missing_item_confirmed', subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId, after: { lineId: line.id, amountMinor }, at: now });
  await notify(tx, { recipientId: order.customerId, eventKey: `refund.missing_item:${remedyKey}`, kind: 'refund.missing_item', payload: { orderId: order.id, amountMinor }, now });
  return { owedRemedyId: ins.rows[0].id, amountMinor, refundId, alreadyConfirmed: false };
}

/** DL-30: platform-funded store credit, approved on the order's total of related remedies (p.21). */
export async function proposeGoodwillCredit(ctx: TxContext, input: { orderId: string; amountMinor: number; reason: string }) {
  const { tx, actor, now } = ctx;
  const order = await lockOrder(tx, input.orderId);
  requireAnyRole(actor, ['SUP', 'LEAD', 'OWN', 'OPS'], order.marketId);
  if (order.status !== 'completed') throw err.conflict('goodwill_requires_completed_order', { status: order.status });
  const aggregateMinor = (await relatedRemediesMinor(tx, order.id)) + input.amountMinor;
  const terms = { action: 'goodwill_credit', orderId: order.id, customerId: order.customerId, amountMinor: input.amountMinor, aggregateMinor, currency: order.currency, reason: input.reason, funding: 'platform' };
  const termsHash = digest(terms);
  const requiredSlots = goodwillApprovalSlots(aggregateMinor);
  const r = await tx.query<{ id: string }>(
    `INSERT INTO approval_requests (action, market_id, subject_type, subject_id, amount_minor, aggregate_minor, currency, terms, terms_hash, required_slots, proposed_by, status, created_at)
     VALUES ('goodwill_credit', $1, 'seller_order', $2, $3, $4, $5, $6, $7, $8, $9, 'pending', $10) RETURNING id`,
    [order.marketId, order.id, input.amountMinor, aggregateMinor, order.currency, JSON.stringify(terms), termsHash, JSON.stringify(requiredSlots), actor.personId, now],
  );
  await recordAudit(tx, { actorId: actor.personId, action: 'approval.proposed', subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId, after: { requestId: r.rows[0].id, kind: 'goodwill_credit', amountMinor: input.amountMinor, aggregateMinor }, reason: input.reason, at: now });
  return { requestId: r.rows[0].id, termsHash, aggregateMinor, requiredSlots, status: 'pending' };
}
```

- [ ] **Step 5: Wire approvals and routes**

Modify `apps/api/src/modules/operations/approvals.ts`:
1. Add `import { relatedRemediesMinor } from './remedies';`.
2. Replace the body of `caseAggregate` with `return relatedRemediesMinor(tx, orderId);`, so proposals and decisions count owed refunds too. Replace `slotsFor` with `const slotsFor = (action: string, aggregateMinor: number) => (action === 'goodwill_credit' ? goodwillApprovalSlots(aggregateMinor) : manualRefundApprovalSlots(aggregateMinor));` and add `goodwillApprovalSlots` to the `@sah/domain` import.
   In the same function, limit the `pending` query to cash: add `AND action = 'manual_refund'` so a pending goodwill credit does not reduce the refundable amount.
3. In `decideApproval` (which already selects `action`), replace the block that starts at the line `const attempt = (await tx.query<{ id: string }>(...` and ends at the `requestRefund(...)` call with:
```ts
  if (req.action === 'goodwill_credit') {
    const customerId = (await tx.query<{ id: string }>(`SELECT customer_id AS id FROM seller_orders WHERE id = $1`, [req.orderId])).rows[0].id;
    await postJournal(tx, {
      economicEventKey: `goodwill:${req.id}`, kind: 'goodwill_credit', sellerOrderId: req.orderId, currency: req.currency, now,
      postings: [{ account: ACCOUNTS.platformRemedyExpense, amountMinor: req.amountMinor }, { account: ACCOUNTS.customerCredit, ownerId: customerId, amountMinor: -req.amountMinor }],
    });
    await tx.query(
      `INSERT INTO customer_credits (customer_id, market_id, seller_order_id, source_request_id, currency, amount_minor, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [customerId, req.marketId, req.orderId, req.id, req.currency, req.amountMinor, now],
    );
  } else {
    const attempt = (await tx.query<{ id: string }>(`SELECT id FROM payment_attempts WHERE seller_order_id = $1 AND status = 'succeeded' LIMIT 1`, [req.orderId])).rows[0];
    // Sandbox funding is platform-only (DL-14); maker-debit remedies with the 24 h objection window arrive in Plan 04.
    await postJournal(tx, {
      economicEventKey: `remedy:${req.id}`, kind: 'platform_funded_remedy', sellerOrderId: req.orderId, currency: req.currency, now,
      postings: [{ account: ACCOUNTS.platformRemedyExpense, amountMinor: req.amountMinor }, { account: ACCOUNTS.refundObligation, amountMinor: -req.amountMinor }],
    });
    await requestRefund(tx, { remedyKey: `manual-refund:${req.id}`, sellerOrderId: req.orderId, attemptId: attempt.id, amountMinor: req.amountMinor, currency: req.currency, reason: 'manual_refund', now });
  }
```

Modify `apps/api/src/modules/operations/routes.ts`. Add `import { confirmMissingItem, proposeGoodwillCredit } from './remedies';` and append inside `operationsRoutes`:
```ts
  app.post('/v1/orders/:orderId/missing-items', command(deps, 'remedy.missing_item', z.object({ lineId: z.string().uuid() }),
    async (ctx, { params, body }) => ok(await confirmMissingItem(ctx, { orderId: params.orderId, lineId: body.lineId }))));

  app.post('/v1/ops/approvals/goodwill-credits', command(deps, 'approval.propose_goodwill', z.object({
    orderId: z.string().uuid(), amountMinor: z.number().int().positive(), reason: z.string().min(3).max(500),
  }), async (ctx, { body }) => created(await proposeGoodwillCredit(ctx, body))));
```

- [ ] **Step 6: Run tests to verify they pass**

Run: `npx vitest run test/remedies.test.ts test/operations.test.ts`
Expected: PASS (remedies 5, operations 10). Then `npm test` (root) → all green.

- [ ] **Step 7: Commit**

```bash
git add -A
git commit -m "feat(remedies): maker-confirmed missing item as owed refund, and goodwill credit approved on the order total"
```

---

### Task 16: Stripe test-mode adapter (T08 real provider)

**Required before the day-30 founder demo (DL-32).** The fake provider stays the default for automated tests, but the founders' first financial demo runs against Stripe test mode. A founder must create the Stripe test account and hand over the `sk_test_` key and the CLI webhook secret before Plan 02 Task 10 starts.

**Files:**
- Create: `apps/api/src/modules/payments/stripe-provider.ts`
- Modify (replace whole file): `apps/api/src/platform/payment-factory.ts`
- Test: `apps/api/test/payments/stripe-provider.test.ts`

**Interfaces:**
- Consumes: `PaymentProvider` port (Task 3).
- Produces: `class StripePaymentProvider implements PaymentProvider` with `static create(secretKey, webhookSecret)` (refuses non-`sk_test_` keys and looks up the platform account). Its `verifyEvent` maps `payment_intent.*` and `charge.*` to `charge.updated` (object = PaymentIntent id), and `refund.*` / `charge.refund.*` to `refund.updated`. `createCharge` sends `confirm: true, off_session: true` with `idempotencyKey = operationKey` and expands `latest_charge.balance_transaction` for the actual fee. Card declines map to `failed`. Connection, API and rate-limit errors map to `ProviderUnavailableError`.

- [ ] **Step 1: Write the failing tests**

`apps/api/test/payments/stripe-provider.test.ts`:
```ts
import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import { beforeAll, describe, expect, it } from 'vitest';
import { InvalidSignatureError } from '../../src/modules/payments/provider';
import { StripePaymentProvider } from '../../src/modules/payments/stripe-provider';

describe('Stripe webhook mapping (no network)', () => {
  const stripe = new Stripe('sk_test_offline_unit');
  const provider = new StripePaymentProvider(stripe, 'acct_test_platform', 'whsec_unit');
  const sign = (payload: string) => stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_unit' });

  it('maps a payment_intent event and rejects a forged body', () => {
    const payload = JSON.stringify({ id: 'evt_1', object: 'event', type: 'payment_intent.succeeded', livemode: false, data: { object: { id: 'pi_123', object: 'payment_intent' } } });
    const header = sign(payload);
    expect(provider.verifyEvent(Buffer.from(payload), { 'stripe-signature': header })).toEqual({ eventId: 'evt_1', type: 'charge.updated', objectId: 'pi_123', account: 'acct_test_platform', environment: 'test' });
    expect(() => provider.verifyEvent(Buffer.from(payload.replace('pi_123', 'pi_999')), { 'stripe-signature': header })).toThrow(InvalidSignatureError);
  });

  it('maps charge and refund events onto the PaymentIntent and the refund', () => {
    const charge = JSON.stringify({ id: 'evt_2', object: 'event', type: 'charge.succeeded', livemode: false, data: { object: { id: 'ch_1', object: 'charge', payment_intent: 'pi_456' } } });
    expect(provider.verifyEvent(Buffer.from(charge), { 'stripe-signature': sign(charge) })).toMatchObject({ type: 'charge.updated', objectId: 'pi_456' });
    const refund = JSON.stringify({ id: 'evt_3', object: 'event', type: 'charge.refund.updated', livemode: false, data: { object: { id: 're_1', object: 'refund', payment_intent: 'pi_456' } } });
    expect(provider.verifyEvent(Buffer.from(refund), { 'stripe-signature': sign(refund) })).toMatchObject({ type: 'refund.updated', objectId: 're_1' });
  });

  it('refuses live keys', async () => {
    await expect(StripePaymentProvider.create('sk_live_x', 'whsec_x')).rejects.toThrow(/test-mode/);
  });
});

const contract = process.env.STRIPE_CONTRACT === '1' && (process.env.STRIPE_SECRET_KEY ?? '').startsWith('sk_test_');

describe.skipIf(!contract)('Stripe test-mode contract (network; set STRIPE_CONTRACT=1)', () => {
  let provider: StripePaymentProvider;
  let stripe: Stripe;
  let customer: string;
  beforeAll(async () => {
    provider = await StripePaymentProvider.create(process.env.STRIPE_SECRET_KEY!, 'whsec_contract');
    stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);
    customer = (await stripe.customers.create({ email: 'contract@example.test' })).id;
  });
  const attach = async (pm: string) => (await stripe.paymentMethods.attach(pm, { customer })).id;

  it('charges once per operation key, reports the actual fee and refunds', async () => {
    const req = { operationKey: `contract:${randomUUID()}`, amountMinor: 2120, currency: 'USD', customerRef: customer, paymentMethodRef: await attach('pm_card_visa'), metadata: {} };
    const a = await provider.createCharge(req);
    const b = await provider.createCharge(req);
    expect(b.objectId).toBe(a.objectId);
    expect(a).toMatchObject({ status: 'succeeded', amountMinor: 2120, currency: 'USD', operationKey: req.operationKey, environment: 'test' });
    expect(a.feeMinor).toBeGreaterThan(0);
    const refund = await provider.createRefund({ remedyKey: `contract:${randomUUID()}`, chargeObjectId: a.objectId, amountMinor: 2120 });
    expect(['succeeded', 'pending']).toContain(refund.status);
  });

  it('maps a decline to a definite failure', async () => {
    const s = await provider.createCharge({ operationKey: `contract:${randomUUID()}`, amountMinor: 500, currency: 'USD', customerRef: customer, paymentMethodRef: await attach('pm_card_chargeCustomerFail'), metadata: {} });
    expect(s.status).toBe('failed');
  });
});
```

Run: `npx vitest run test/payments/stripe-provider.test.ts` → Expected: FAIL, module missing.

- [ ] **Step 2: Implement the adapter**

`apps/api/src/modules/payments/stripe-provider.ts`:
```ts
import Stripe from 'stripe';
import { err } from '../../platform/errors';
import {
  InvalidSignatureError, ProviderUnavailableError,
  type ChargeRequest, type ChargeSnapshot, type ChargeStatus, type PaymentProvider, type PaymentSetup,
  type ProviderEvent, type ProviderTransaction, type RefundRequest, type RefundSnapshot,
} from './provider';

const PI_STATUS: Record<string, ChargeStatus> = {
  succeeded: 'succeeded', processing: 'processing', requires_action: 'requires_action',
  requires_payment_method: 'failed', canceled: 'failed', requires_confirmation: 'processing', requires_capture: 'processing',
};
const REFUND_STATUS: Record<string, RefundSnapshot['status']> = { succeeded: 'succeeded', pending: 'pending', requires_action: 'pending', failed: 'failed', canceled: 'failed' };
const idOf = (v: string | { id: string } | null | undefined) => (typeof v === 'string' ? v : v?.id ?? null);

/** Test mode only. One platform charge per seller order (DL-18); transfers to makers arrive in Plan 04. */
export class StripePaymentProvider implements PaymentProvider {
  readonly name = 'stripe' as const;
  readonly environment = 'test' as const;

  constructor(private readonly stripe: Stripe, readonly account: string, private readonly webhookSecret: string) {}

  static async create(secretKey: string, webhookSecret: string): Promise<StripePaymentProvider> {
    if (!secretKey.startsWith('sk_test_')) throw new Error('StripePaymentProvider accepts test-mode keys only (sk_test_...)');
    const stripe = new Stripe(secretKey, { maxNetworkRetries: 1, timeout: 20_000 });
    const account = await stripe.accounts.retrieve();
    return new StripePaymentProvider(stripe, account.id, webhookSecret);
  }

  async createPaymentSetup(customerRef: string | null, email: string): Promise<PaymentSetup> {
    const customer = customerRef ?? (await this.call(() => this.stripe.customers.create({ email, metadata: { environment: 'sandbox' } }))).id;
    const si = await this.call(() => this.stripe.setupIntents.create({ customer, usage: 'off_session', automatic_payment_methods: { enabled: true } }));
    return { customerRef: customer, setupId: si.id, clientSecret: si.client_secret! };
  }

  async completePaymentSetup(setupId: string, customerRef: string): Promise<{ paymentMethodRef: string }> {
    const si = await this.call(() => this.stripe.setupIntents.retrieve(setupId));
    if (idOf(si.customer) !== customerRef) throw err.forbidden('setup_not_owned');
    const pm = idOf(si.payment_method);
    if (si.status !== 'succeeded' || !pm) throw err.conflict('payment_setup_incomplete', { status: si.status });
    return { paymentMethodRef: pm };
  }

  async createCharge(req: ChargeRequest): Promise<ChargeSnapshot> {
    try {
      const pi = await this.stripe.paymentIntents.create({
        amount: req.amountMinor, currency: req.currency.toLowerCase(), customer: req.customerRef, payment_method: req.paymentMethodRef,
        confirm: true, off_session: true, metadata: { ...req.metadata, operation_key: req.operationKey },
        expand: ['latest_charge.balance_transaction'],
      }, { idempotencyKey: req.operationKey });
      return this.toCharge(pi);
    } catch (error) {
      const e = error as { payment_intent?: Stripe.PaymentIntent; raw?: { payment_intent?: Stripe.PaymentIntent } };
      const declined = e.payment_intent ?? e.raw?.payment_intent;
      if (error instanceof Stripe.errors.StripeCardError && declined) return this.toCharge(declined);
      throw this.mapTransport(error);
    }
  }

  async retrieveCharge(objectId: string): Promise<ChargeSnapshot> {
    return this.toCharge(await this.call(() => this.stripe.paymentIntents.retrieve(objectId, { expand: ['latest_charge.balance_transaction'] })));
  }

  async createRefund(req: RefundRequest): Promise<RefundSnapshot> {
    return this.toRefund(await this.call(() => this.stripe.refunds.create(
      { payment_intent: req.chargeObjectId, amount: req.amountMinor, metadata: { remedy_key: req.remedyKey } },
      { idempotencyKey: `refund:${req.remedyKey}` },
    )));
  }

  async retrieveRefund(objectId: string): Promise<RefundSnapshot> {
    return this.toRefund(await this.call(() => this.stripe.refunds.retrieve(objectId)));
  }

  verifyEvent(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): ProviderEvent {
    const signature = headers['stripe-signature'];
    if (typeof signature !== 'string') throw new InvalidSignatureError('missing stripe-signature header');
    let event: Stripe.Event;
    try {
      event = this.stripe.webhooks.constructEvent(rawBody, signature, this.webhookSecret);
    } catch (error) {
      throw new InvalidSignatureError((error as Error).message);
    }
    const obj = event.data.object as { id: string; object: string; payment_intent?: string | { id: string } | null };
    let type: ProviderEvent['type'] = 'other';
    let objectId = obj.id;
    if (event.type.startsWith('payment_intent.')) type = 'charge.updated';
    else if (event.type.startsWith('charge.refund.') || event.type.startsWith('refund.')) type = 'refund.updated';
    else if (event.type.startsWith('charge.') && obj.object === 'charge' && idOf(obj.payment_intent)) {
      type = 'charge.updated';
      objectId = idOf(obj.payment_intent)!;
    }
    return { eventId: event.id, type, objectId, account: event.account ?? this.account, environment: event.livemode ? 'live' : 'test' };
  }

  async listTransactions(range: { from: Date; to: Date }): Promise<ProviderTransaction[]> {
    const out: ProviderTransaction[] = [];
    const params = { created: { gte: Math.floor(range.from.getTime() / 1000), lt: Math.floor(range.to.getTime() / 1000) }, limit: 100, expand: ['data.source'] };
    for await (const bt of this.stripe.balanceTransactions.list(params)) {
      const src = bt.source as unknown as { id: string; object: string; payment_intent?: string | { id: string } | null } | null;
      const common = { transactionId: bt.id, amountMinor: bt.amount, feeMinor: bt.fee, netMinor: bt.net, currency: bt.currency.toUpperCase(), createdAt: new Date(bt.created * 1000) };
      if (src?.object === 'charge' && idOf(src.payment_intent)) out.push({ objectId: idOf(src.payment_intent)!, kind: 'charge', ...common });
      else if (src?.object === 'refund') out.push({ objectId: src.id, kind: 'refund', ...common });
    }
    return out;
  }

  private toCharge(pi: Stripe.PaymentIntent): ChargeSnapshot {
    const charge = typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
    const bt = charge && typeof charge.balance_transaction === 'object' ? charge.balance_transaction : null;
    // Off-session charges report "the bank wants the customer" as a decline with code authentication_required.
    // That is not a definite failure (DL-07): the customer can confirm this same PaymentIntent on-session.
    const needsCustomer = pi.status === 'requires_action'
      || (pi.status === 'requires_payment_method' && pi.last_payment_error?.code === 'authentication_required');
    return {
      objectId: pi.id, status: needsCustomer ? 'requires_action' : PI_STATUS[pi.status] ?? 'processing', amountMinor: pi.amount, currency: pi.currency.toUpperCase(),
      failureCode: pi.last_payment_error?.decline_code ?? pi.last_payment_error?.code ?? null, feeMinor: bt ? bt.fee : null,
      account: this.account, environment: pi.livemode ? 'live' : 'test', operationKey: pi.metadata?.operation_key ?? null,
      clientSecret: needsCustomer ? pi.client_secret : null,
    };
  }

  private toRefund(r: Stripe.Refund): RefundSnapshot {
    return {
      objectId: r.id, status: REFUND_STATUS[r.status ?? 'pending'] ?? 'pending', amountMinor: r.amount, currency: r.currency.toUpperCase(),
      chargeObjectId: idOf(r.payment_intent) ?? '', remedyKey: r.metadata?.remedy_key ?? null,
    };
  }

  private mapTransport(error: unknown): Error {
    if (error instanceof Stripe.errors.StripeConnectionError || error instanceof Stripe.errors.StripeAPIError || error instanceof Stripe.errors.StripeRateLimitError) {
      return new ProviderUnavailableError((error as Error).message);
    }
    return error as Error;
  }

  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try { return await fn(); } catch (error) { throw this.mapTransport(error); }
  }
}
```

Replace `apps/api/src/platform/payment-factory.ts`:
```ts
import type { Config } from '../config';
import { FakePaymentProvider } from '../modules/payments/fake-provider';
import type { PaymentProvider } from '../modules/payments/provider';
import { StripePaymentProvider } from '../modules/payments/stripe-provider';
import type { Clock } from './clock';

export async function createPaymentProvider(config: Config, clock: Clock): Promise<PaymentProvider> {
  if (config.PAYMENT_PROVIDER === 'fake') return new FakePaymentProvider({ now: () => clock.now() });
  return StripePaymentProvider.create(config.STRIPE_SECRET_KEY!, config.STRIPE_WEBHOOK_SECRET!);
}
```

- [ ] **Step 3: Run tests to verify they pass**

Run: `npx vitest run test/payments/stripe-provider.test.ts`
Expected: PASS, 3 tests and 2 skipped. Then, with the founder's Stripe **test** secret key (required before day 30), run:
```bash
STRIPE_CONTRACT=1 STRIPE_SECRET_KEY=sk_test_... npx vitest run test/payments/stripe-provider.test.ts
```
Expected: 5 passed. Save the output as `evidence/runs/<time>-stripe-contract.txt`. Never paste a live key.

- [ ] **Step 4: Commit**

```bash
git add -A
git commit -m "feat(payments): Stripe test-mode adapter with keyed charges, fee capture and event mapping"
```

---

### Task 17: Resilience — worker restart, control totals, restore drill, fenced worker, queue health (T15)

> **R2 tickets (Codex engineering review, 26 November 2026).** Each ticket is built test-first: write the acceptance test, watch it fail, then make the change. The owner builds, the reviewer reviews, and for anything that moves money the named human engineering owner signs off before merge. QA records the acceptance case only on the integrated build. Status: ticketed, not yet built or run.
>
> | Ticket | Case | Finding | Owner / reviewer | Acceptance test (write first) | Required change |
> |---|---|---|---|---|---|
> | R2-17a | A11 | The API entrypoint creates its own provider and starts an embedded worker without the fence. | Platform / Finance | `resilience.test.ts`: "starts the API entrypoint fenced, with no Stripe credentials, and its embedded worker makes zero provider calls". | `main-api.ts` and `main-worker.ts` both build their dependencies through `workerDeps(config)`, which returns `FencedPaymentProvider` when `RESTORE_FENCE=1`. A fenced start does not require provider credentials. |
> | R2-17b | A11 | Restore drill: boot the restored database with pending provider work and prove zero external calls. | Platform / QA | `resilience.test.ts`: "boots a restored database with pending charge, refund and event jobs and makes zero external calls through both entrypoints". | The drill script starts the API (with its embedded worker) and the dedicated worker against the restored copy, then reads the fence's call counter. |
>
> **R3 clarification (R2-17a, R2-17b).** Both entrypoints read the same restore setting (`RESTORE_FENCE`) through `workerDeps(config)`. The drill counts outbound calls outside the adapter, through a recording proxy or a fetch interceptor installed before any provider module loads, so a call that bypasses the fenced adapter is still counted.

**Files:**
- Create: `apps/api/src/ops/control-totals.ts`, `apps/api/src/ops/queue-health.ts`, `apps/api/src/ops/fenced-provider.ts`, `apps/api/src/worker-deps.ts`
- Modify (replace whole file): `apps/api/src/main-worker.ts` (fence chosen before any provider is built)
- Create: `apps/api/scripts/restore-drill.ts`
- Modify: `apps/api/package.json` (add `drill:restore` script)
- Modify: `apps/api/src/modules/operations/routes.ts` (add `GET /v1/ops/health/queues`)
- Test: `apps/api/test/resilience.test.ts`

**Interfaces:**
- Produces: `class FencedPaymentProvider implements PaymentProvider` (A11: every method is refused at the adapter boundary and counted in `attempted`; it never reaches a provider, so `networkCalls` is always 0), `controlTotals(db) → ControlTotals` (orders by status, held units, on-hand units, succeeded captures count/sum, payables by status, refunds by status, ledger sum per `account:currency`, journal count, unprocessed provider events), `diffTotals(a, b) → string[]` (differing paths), `queueHealth(db, now) → { oldestReadyJobAgeSeconds; deadJobs; unresolvedPayments; oldestUnresolvedPaymentAgeSeconds }`, and the `npm run drill:restore -w @sah/api` script.

- [ ] **Step 1: Write the failing test**

`apps/api/test/resilience.test.ts`:
```ts
import { beforeEach, describe, expect, it } from 'vitest';
import { jobHandlers } from '../src/jobs/registry';
import { controlTotals, diffTotals } from '../src/ops/control-totals';
import { FencedPaymentProvider } from '../src/ops/fenced-provider';
import { claimJobs, drainJobs } from '../src/platform/jobs';
import { workerDeps } from '../src/worker-deps';
import { accept, api, checkoutOne, deliverEvent, drain, getOrderAs, placeConfirmedOrder, releaseToMaker, setupPayment, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../src/sandbox/seed';
import { freshWorld } from './helpers/sandbox';

let sb: Sandbox;
const P = SANDBOX_IDS.people;
const C = CATALOG_IDS;
const brownies = { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };

beforeEach(async () => {
  ({ sb } = await freshWorld({ clockIso: '2026-12-07T15:00:00.000Z' }));
  await setupPayment(sb, P.buyer1);
});

describe('resilience', () => {
  it('processes a signed event exactly once when the worker dies between receipt and processing', async () => {
    sb.fake.scriptCharges('processing');
    const id = await placeConfirmedOrder(sb, P.buyer1, brownies);
    const pi = (await sb.deps.pool.query(`SELECT provider_object_id FROM payment_attempts WHERE seller_order_id = $1`, [id])).rows[0].provider_object_id;
    sb.fake.settleCharge(pi, 'succeeded');
    await deliverEvent(sb, 'charge.updated', pi, 'evt_restart');
    const claimed = await claimJobs(sb.deps.pool, { now: sb.clock.now(), leaseMs: 60_000 });
    expect(claimed.map((j) => j.kind)).toEqual(['provider_event.process']); // worker A dies holding the lease
    sb.clock.advance(61_000);
    await drain(sb);
    expect((await getOrderAs(sb, P.buyer1, id)).body.status).toBe('confirmed');
    const ev = await sb.deps.pool.query(`SELECT outcome, processed_at FROM provider_events WHERE event_id = 'evt_restart'`);
    expect(ev.rows[0].outcome).toBe('confirmed');
    expect((await sb.deps.pool.query(`SELECT count(*) AS n FROM journals WHERE kind = 'capture'`)).rows[0].n).toBe(1);
  });

  it('produces stable control totals and names the field that changed', async () => {
    await placeConfirmedOrder(sb, P.buyer1, brownies);
    const a = await controlTotals(sb.deps.pool);
    expect(diffTotals(a, await controlTotals(sb.deps.pool))).toEqual([]);
    expect(a.ledgerByAccount['asset:processor_clearing:USD']).toBe(2029);
    await api(sb, P.makerA, 'POST', `/v1/listings/${C.listings.maamoul}/stock`, { quantity: 1, reason: 'extra batch' });
    expect(diffTotals(a, await controlTotals(sb.deps.pool))).toEqual(['stockOnHandUnits']);
  });

  it('a fenced worker never calls the provider; an unfenced worker then completes the work once', async () => {
    const id = (await checkoutOne(sb, P.buyer1, brownies)).body.orders[0].sellerOrderId;
    await releaseToMaker(sb);
    await accept(sb, P.makerA, id);
    await drain(sb, { fenced: true });
    expect(sb.fake.calls.createCharge).toHaveLength(0);
    await drain(sb);
    expect((await getOrderAs(sb, P.buyer1, id)).body.status).toBe('confirmed');
  });

  it('starts the normal fenced worker entrypoint without building a real provider, even with Stripe configured (A11)', async () => {
    const stripeConfig = { ...sb.deps.config, PAYMENT_PROVIDER: 'stripe' as const, STRIPE_SECRET_KEY: 'sk_test_never_used', STRIPE_WEBHOOK_SECRET: 'whsec_never_used' };
    const deps = await workerDeps(stripeConfig, { fenced: true }); // a real adapter would try to reach Stripe here
    expect(deps.payments).toBeInstanceOf(FencedPaymentProvider);
    await deps.pool.end();
  });

  it('refuses every provider call at the adapter boundary, including the reads webhook processing makes (A11)', async () => {
    sb.fake.scriptCharges('processing');
    const id = await placeConfirmedOrder(sb, P.buyer1, brownies); // stays accepted: the charge is still processing
    const pi = (await sb.deps.pool.query(`SELECT provider_object_id FROM payment_attempts WHERE seller_order_id = $1`, [id])).rows[0].provider_object_id;
    sb.fake.settleCharge(pi, 'succeeded');
    await deliverEvent(sb, 'charge.updated', pi); // queues webhook processing, which would re-read the charge
    const fenced = new FencedPaymentProvider();
    const before = JSON.stringify(sb.fake.calls);
    // Even a worker that forgot to exclude provider job kinds cannot reach the provider through this adapter.
    await drainJobs({ ...sb.deps, payments: fenced }, jobHandlers, { maxRounds: 3 });
    expect(fenced.networkCalls).toBe(0);
    expect(fenced.attempted.retrieveCharge).toBeGreaterThan(0);
    expect(JSON.stringify(sb.fake.calls)).toBe(before);
    expect((await getOrderAs(sb, P.buyer1, id)).body.status).toBe('accepted'); // nothing applied while fenced
    sb.clock.advance(10 * 60_000);
    await drain(sb); // fence lifted: the same event and operation keys finish the work once
    expect((await getOrderAs(sb, P.buyer1, id)).body.status).toBe('confirmed');
    expect((await sb.deps.pool.query(`SELECT count(*)::int AS n FROM journals WHERE kind = 'capture'`)).rows[0].n).toBe(1);
  });

  it('reports queue lag and unresolved payments', async () => {
    sb.fake.scriptCharges('lost_response');
    await placeConfirmedOrder(sb, P.buyer1, brownies);
    sb.clock.advance(10 * 60_000);
    const health = (await api(sb, P.founderA, 'GET', '/v1/ops/health/queues')).body;
    expect(health.unresolvedPayments).toBe(1);
    expect(health.oldestReadyJobAgeSeconds).toBe(570);
    expect((await api(sb, P.buyer1, 'GET', '/v1/ops/health/queues')).status).toBe(403);
  });
});
```

Run: `npx vitest run test/resilience.test.ts` → Expected: FAIL, `ops/control-totals` missing.

- [ ] **Step 2: Implement control totals and queue health**

`apps/api/src/ops/control-totals.ts`:
```ts
import type { Queryable } from '../db/pool';

export interface ControlTotals {
  ordersByStatus: Record<string, number>;
  heldUnits: number;
  stockOnHandUnits: number;
  succeededCaptures: { count: number; sumMinor: number };
  payablesByStatus: Record<string, number>;
  refundsByStatus: Record<string, number>;
  ledgerByAccount: Record<string, number>;
  journalCount: number;
  unprocessedProviderEvents: number;
}

const one = async (db: Queryable, sql: string) => (await db.query(sql)).rows[0];
const map = async (db: Queryable, sql: string) => Object.fromEntries((await db.query<{ k: string; v: number }>(sql)).rows.map((r) => [r.k, r.v]));

/** Compared between a live database and a restored copy before traffic is allowed back (arch §7). */
export async function controlTotals(db: Queryable): Promise<ControlTotals> {
  const captures = await one(db, `SELECT count(*)::int AS count, COALESCE(sum(amount_minor), 0)::int AS "sumMinor" FROM payment_attempts WHERE status = 'succeeded'`);
  return {
    ordersByStatus: await map(db, `SELECT status AS k, count(*)::int AS v FROM seller_orders GROUP BY status ORDER BY status`),
    heldUnits: (await one(db, `SELECT COALESCE(sum(quantity), 0)::int AS n FROM reservations WHERE status = 'held'`)).n,
    stockOnHandUnits: (await one(db, `SELECT COALESCE(sum(on_hand), 0)::int AS n FROM stock_items`)).n,
    succeededCaptures: { count: captures.count, sumMinor: captures.sumMinor },
    payablesByStatus: await map(db, `SELECT status AS k, sum(amount_minor)::int AS v FROM payables GROUP BY status ORDER BY status`),
    refundsByStatus: await map(db, `SELECT status AS k, sum(amount_minor)::int AS v FROM refunds GROUP BY status ORDER BY status`),
    ledgerByAccount: await map(db, `SELECT account || ':' || currency AS k, sum(amount_minor)::bigint AS v FROM postings GROUP BY account, currency ORDER BY 1`),
    journalCount: (await one(db, `SELECT count(*)::int AS n FROM journals`)).n,
    unprocessedProviderEvents: (await one(db, `SELECT count(*)::int AS n FROM provider_events WHERE processed_at IS NULL`)).n,
  };
}

/** Top-level field names whose values differ. */
export function diffTotals(a: ControlTotals, b: ControlTotals): string[] {
  return (Object.keys(a) as (keyof ControlTotals)[]).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
}
```

`apps/api/src/ops/queue-health.ts`:
```ts
import type { Queryable } from '../db/pool';

export async function queueHealth(db: Queryable, now: Date) {
  const oldest = (await db.query<{ due: Date | null }>(`SELECT min(due_at) AS due FROM jobs WHERE status = 'ready' AND due_at <= $1`, [now])).rows[0].due;
  const dead = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM jobs WHERE status = 'dead'`)).rows[0].n;
  const pay = (await db.query<{ n: number; since: Date | null }>(`SELECT count(*)::int AS n, min(updated_at) AS since FROM payment_attempts WHERE status IN ('unknown', 'processing')`)).rows[0];
  const age = (d: Date | null) => (d ? Math.round((now.getTime() - d.getTime()) / 1000) : 0);
  return { oldestReadyJobAgeSeconds: age(oldest), deadJobs: dead, unresolvedPayments: pay.n, oldestUnresolvedPaymentAgeSeconds: age(pay.since) };
}
```

Modify `apps/api/src/modules/operations/routes.ts`. Add imports `import { queueHealth } from '../../ops/queue-health';` and `import { requireAnyRole } from '../identity/actor';`, then append inside `operationsRoutes`:
```ts
  app.get('/v1/ops/health/queues', query(deps, async ({ tx, actor, now }) => {
    requireAnyRole(actor, ['OWN', 'FIN'], null);
    return queueHealth(tx, now);
  }));
```

- [ ] **Step 3: Run the test to verify it passes**

Run: `npx vitest run test/resilience.test.ts`
Expected: PASS, 6 tests.

- [ ] **Step 4: Write the restore drill script**

`apps/api/src/ops/fenced-provider.ts`:
```ts
import type { ChargeRequest, PaymentProvider, ProviderEvent, ProviderTransaction, RefundRequest } from '../modules/payments/provider';

export class ProviderFencedError extends Error {}

type Method = 'createPaymentSetup' | 'completePaymentSetup' | 'createCharge' | 'retrieveCharge' | 'createRefund' | 'retrieveRefund' | 'verifyEvent' | 'listTransactions';

/**
 * A11: the restored environment's only provider. It holds no credentials and opens no connection; every read and write,
 * including the charge lookups webhook processing makes, is refused here and counted. Lifting the fence means
 * restarting with the real adapter after Finance signs off the reconciliation.
 */
export class FencedPaymentProvider implements PaymentProvider {
  readonly name = 'fake' as const;
  readonly account = 'acct_fenced';
  readonly environment = 'test' as const;
  readonly networkCalls = 0;
  readonly attempted: Record<Method, number> = {
    createPaymentSetup: 0, completePaymentSetup: 0, createCharge: 0, retrieveCharge: 0, createRefund: 0, retrieveRefund: 0, verifyEvent: 0, listTransactions: 0,
  };

  private refuse(method: Method): never {
    this.attempted[method] += 1;
    throw new ProviderFencedError(`provider call ${method} refused: this worker is fenced`);
  }
  async createPaymentSetup(): Promise<never> { return this.refuse('createPaymentSetup'); }
  async completePaymentSetup(): Promise<never> { return this.refuse('completePaymentSetup'); }
  async createCharge(_req: ChargeRequest): Promise<never> { return this.refuse('createCharge'); }
  async retrieveCharge(_objectId: string): Promise<never> { return this.refuse('retrieveCharge'); }
  async createRefund(_req: RefundRequest): Promise<never> { return this.refuse('createRefund'); }
  async retrieveRefund(_objectId: string): Promise<never> { return this.refuse('retrieveRefund'); }
  verifyEvent(): ProviderEvent { return this.refuse('verifyEvent'); }
  async listTransactions(): Promise<ProviderTransaction[]> { return this.refuse('listTransactions'); }
}
```

`apps/api/src/worker-deps.ts`:
```ts
import type { Config } from './config';
import { createPool } from './db/pool';
import { FencedPaymentProvider } from './ops/fenced-provider';
import { systemClock } from './platform/clock';
import { createPaymentProvider } from './platform/payment-factory';

/**
 * A11: the fence is decided before anything provider-related exists. A fenced worker never builds the real adapter,
 * so it never reads provider credentials, looks up the account or opens a connection, not even at startup.
 */
export async function workerDeps(config: Config, opts: { fenced: boolean }) {
  const payments = opts.fenced ? new FencedPaymentProvider() : await createPaymentProvider(config, systemClock);
  return { pool: createPool(config.DATABASE_URL), clock: systemClock, config, payments };
}
```

Replace `apps/api/src/main-worker.ts`:
```ts
import { setTimeout as sleep } from 'node:timers/promises';
import { loadConfig } from './config';
import { jobHandlers } from './jobs/registry';
import { runDueJobs } from './platform/jobs';
import { workerDeps } from './worker-deps';

const fenced = process.env.WORKER_FENCED === 'true';
const deps = await workerDeps(loadConfig(), { fenced });
let stopping = false;
process.on('SIGINT', () => { stopping = true; });
process.on('SIGTERM', () => { stopping = true; });
console.log(`worker started${fenced ? ' (fenced: no provider adapter, no provider calls)' : ''}`);
while (!stopping) {
  const processed = await runDueJobs(deps, jobHandlers, { fenced });
  if (processed === 0) await sleep(1000);
}
await deps.pool.end();
```

This slice sends notifications only as in-app rows in the same database, so no outbound channel needs fencing yet. When Plan 07 adds email or push, the restore fence must refuse those transports the same way.

`apps/api/scripts/restore-drill.ts`:
```ts
// Restores the sandbox database into an isolated copy, compares control totals and runs a fenced worker (no provider calls).
// Usage: npm run drill:restore -w @sah/api   (requires `docker compose up -d db` and the sah_dev database)
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config';
import { createPool } from '../src/db/pool';
import { jobHandlers } from '../src/jobs/registry';
import { controlTotals, diffTotals } from '../src/ops/control-totals';
import { systemClock } from '../src/platform/clock';
import { drainJobs } from '../src/platform/jobs';
import { FencedPaymentProvider } from '../src/ops/fenced-provider';

const started = Date.now();
const config = loadConfig();
const sourceUrl = config.DATABASE_URL;
const restoreUrl = sourceUrl.replace(/\/[^/?]+(\?|$)/, '/sah_restore$1');
const compose = (args: string[], input?: Buffer) => execFileSync('docker', ['compose', 'exec', '-T', 'db', ...args], { input, maxBuffer: 1 << 30 });

const dump = compose(['pg_dump', '-U', 'sah', '-Fc', '--exclude-table-data=public.spatial_ref_sys', 'sah_dev']);
compose(['psql', '-U', 'sah', '-d', 'postgres', '-c', 'DROP DATABASE IF EXISTS sah_restore']);
compose(['psql', '-U', 'sah', '-d', 'postgres', '-c', 'CREATE DATABASE sah_restore']);
compose(['pg_restore', '-U', 'sah', '-d', 'sah_restore', '--no-owner'], dump);

const source = createPool(sourceUrl, 2);
const restored = createPool(restoreUrl, 2);
const before = await controlTotals(source);
const after = await controlTotals(restored);
const differences = diffTotals(before, after);

// Restored workers start fenced (arch §7, A11): provider job kinds are not claimed, and the only provider is one that
// refuses every call and has no credentials. Timers may run; nothing reaches a payment provider.
const payments = new FencedPaymentProvider();
const fencedDeps = { pool: restored, clock: systemClock, config, payments };
await drainJobs(fencedDeps, jobHandlers, { fenced: true, maxRounds: 5 });
const externalJobsClaimed = (await restored.query(`SELECT count(*)::int AS n FROM jobs WHERE kind IN ('payment.start','payment.reconcile','refund.send','provider_event.process') AND status = 'done' AND updated_at > to_timestamp($1 / 1000.0)`, [started])).rows[0].n;

const evidence = {
  drill: 'restore', build: config.BUILD_ID, startedAt: new Date(started).toISOString(), elapsedMs: Date.now() - started,
  differences, totals: before, fencedWorker: { externalJobsClaimed, attemptedProviderCalls: payments.attempted, networkCalls: payments.networkCalls },
  pass: differences.length === 0 && externalJobsClaimed === 0 && payments.networkCalls === 0 && Object.values(payments.attempted).every((n) => n === 0),
};
const dir = path.resolve('evidence/runs');
mkdirSync(dir, { recursive: true });
const file = path.join(dir, `${evidence.startedAt.replace(/[:.]/g, '-')}-restore-drill.json`);
writeFileSync(file, JSON.stringify(evidence, null, 2));
console.log(`${evidence.pass ? 'PASS' : 'FAIL'} restore drill in ${evidence.elapsedMs} ms → ${file}`);
await source.end();
await restored.end();
process.exit(evidence.pass ? 0 : 1);
```

Modify `apps/api/package.json` scripts. Add:
```json
"drill:restore": "tsx --env-file=../../.env scripts/restore-drill.ts"
```

- [ ] **Step 5: Run the drill**

Prerequisite: Task 18's seed has been run at least once (`npm run seed -w @sah/api`). If you are executing tasks in order, run this step after Task 18 Step 5 and tick it then.
Run: `npm run drill:restore -w @sah/api`
Expected: `PASS restore drill in <n> ms → evidence/runs/...-restore-drill.json`.

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat(ops): control totals, fenced restore drill, worker-restart proof and queue health"
```

---

### Task 18: Sandbox runtime, founder scenarios and evidence pack (T16)

**Files:**
- Create: `apps/api/src/sandbox/offset-clock.ts`, `apps/api/src/sandbox/dev-routes.ts`, `apps/api/src/sandbox/seed-cli.ts`, `apps/api/src/sandbox/scenarios.ts`, `apps/api/scripts/scenarios.ts`
- Modify (replace whole file): `apps/api/src/main-api.ts`
- Modify: `apps/api/src/routes.ts` (append `devRoutes`), `apps/api/package.json` (scripts `seed`, `scenarios`)
- Create: `docs/runbooks/sandbox.md`
- Test: `apps/api/test/scenarios.test.ts`

**Interfaces:**
- Produces: `class OffsetClock implements Clock { advance(ms); offsetMs }`. Sandbox-only routes `GET /v1/dev/clock`, `POST /v1/dev/clock/advance {ms}`, `POST /v1/dev/jobs/drain`, and `POST /v1/dev/orders/:id/payment-action/approve {outcome}` (fake provider only: plays the bank's verification page). These register only when the clock can advance. `runScenarios(pool) → Check[]` where `Check = { id; title; pass; details }`. `npm run seed -w @sah/api` and `npm run scenarios -w @sah/api`, which writes `evidence/runs/<ts>-scenarios.json`.

- [ ] **Step 1: Write the failing test**

`apps/api/test/scenarios.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { runScenarios } from '../src/sandbox/scenarios';
import { testPool } from './helpers/db';

describe('founder scenario set (first-30-days T16)', () => {
  it('passes every check', async () => {
    const checks = await runScenarios(await testPool());
    const failed = checks.filter((c) => !c.pass);
    expect(failed).toEqual([]);
    expect(checks.map((c) => c.id)).toEqual(['S1', 'S2.1', 'S2.2', 'S2.3', 'S3', 'S4', 'S5', 'S6', 'S7']);
  }, 180_000);
});
```

Run: `npx vitest run test/scenarios.test.ts` → Expected: FAIL, module missing.

- [ ] **Step 2: Implement the clock, dev routes and truncate helper**

`apps/api/src/sandbox/offset-clock.ts`:
```ts
import type { Clock } from '../platform/clock';

/** Real time plus an offset the founders can advance during a demo ("show 4:59 and 5:00 without waiting"). */
export class OffsetClock implements Clock {
  offsetMs = 0;
  now(): Date { return new Date(Date.now() + this.offsetMs); }
  advance(ms: number): void { this.offsetMs += ms; }
}
```

`apps/api/src/sandbox/dev-routes.ts`:
```ts
import { z } from 'zod';
import { jobHandlers } from '../jobs/registry';
import { drainJobs } from '../platform/jobs';
import type { RouteModule } from '../routes';

type Advanceable = { advance(ms: number): void; now(): Date };

export const devRoutes: RouteModule = (app, deps) => {
  if (typeof (deps.clock as Partial<Advanceable>).advance !== 'function') return;
  const clock = deps.clock as Advanceable;
  app.get('/v1/dev/clock', async () => ({ now: clock.now() }));
  app.post('/v1/dev/clock/advance', async (req) => {
    const { ms } = z.object({ ms: z.number().int().min(1).max(7 * 24 * 3600_000) }).parse(req.body);
    clock.advance(ms);
    return { now: clock.now() };
  });
  app.post('/v1/dev/jobs/drain', async () => ({ processed: await drainJobs(deps, jobHandlers) }));

  // Stands in for the bank's verification page when the sandbox runs on the fake provider (DL-07 demo).
  app.post<{ Params: { orderId: string } }>('/v1/dev/orders/:orderId/payment-action/approve', async (req) => {
    if (!(deps.payments instanceof FakePaymentProvider)) throw err.notFound('not_available');
    const { outcome } = z.object({ outcome: z.enum(['succeeded', 'failed']) }).parse(req.body);
    const a = (await deps.pool.query<{ objectId: string }>(
      `SELECT provider_object_id AS "objectId" FROM payment_attempts WHERE seller_order_id = $1 AND status = 'action_required'`, [req.params.orderId])).rows[0];
    if (!a) throw err.conflict('no_payment_action');
    deps.payments.settleCharge(a.objectId, outcome);
    return { outcome };
  });
};
```
Add to the imports of `dev-routes.ts`: `import { FakePaymentProvider } from '../modules/payments/fake-provider';` and `import { err } from '../platform/errors';`.

Modify `apps/api/src/routes.ts`. Add `import { devRoutes } from './sandbox/dev-routes';` and append `devRoutes,`.

`apps/api/src/ops/truncate.ts` is created in Task 1 (R3): `resetOwnedDatabase(db, runId)` is the only way to empty a database, and it refuses anything that is not the caller's own run database.

Replace `apps/api/src/main-api.ts`:
```ts
import { setTimeout as sleep } from 'node:timers/promises';
import { loadConfig } from './config';
import { createPool } from './db/pool';
import { jobHandlers } from './jobs/registry';
import { runDueJobs } from './platform/jobs';
import { createPaymentProvider } from './platform/payment-factory';
import { OffsetClock } from './sandbox/offset-clock';
import { buildServer } from './server';

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
const clock = new OffsetClock(); // sandbox-only build: APP_ENV is always 'sandbox' or 'test'
const deps = { pool, clock, config, payments: await createPaymentProvider(config, clock) };
const app = await buildServer(deps);
await app.listen({ port: Number(process.env.PORT ?? 3000), host: '0.0.0.0' });

// One process shares the demo clock with its worker loop. Run `npm run worker` separately only with RUN_WORKER_IN_PROCESS=false.
if (process.env.RUN_WORKER_IN_PROCESS !== 'false') {
  void (async () => {
    for (;;) {
      const processed = await runDueJobs(deps, jobHandlers).catch((e) => { app.log.error(e); return 0; });
      if (processed === 0) await sleep(1000);
    }
  })();
}
```

- [ ] **Step 3: Implement the scenario set**

`apps/api/src/sandbox/scenarios.ts`:
```ts
import type { Pool } from '../db/pool';
import { handoffCodeFor } from '../modules/handoff/code';
import { getAvailability } from '../modules/inventory/stock';
import { ownRun, resetOwnedDatabase } from '../ops/truncate';
import { FakeClock } from '../platform/clock';
import { api, checkoutOne, createSandbox, deliverEvent, drain, getOrderAs, placeConfirmedOrder, setupPayment, type Sandbox } from './driver';
import { CATALOG_IDS, SANDBOX_IDS, seedWorld } from './seed';

export interface Check { id: string; title: string; pass: boolean; details: Record<string, unknown> }

const P = SANDBOX_IDS.people;
const C = CATALOG_IDS;
const BROWNIES = { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };
const DAY = { marketId: SANDBOX_IDS.markets.pilot, localDate: '2026-12-07' }; // one New York business day (A12)

async function world(pool: Pool): Promise<Sandbox> {
  await resetOwnedDatabase(pool, ownRun()); // R3: the same ownership-checked reset as the unit tests
  const sb = await createSandbox({ pool, clock: new FakeClock('2026-12-07T15:00:00.000Z') });
  await seedWorld(pool);
  await setupPayment(sb, P.buyer1);
  await setupPayment(sb, P.buyer2);
  return sb;
}
const n = async (pool: Pool, sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0].n as number;

export async function runScenarios(pool: Pool): Promise<Check[]> {
  const checks: Check[] = [];
  const check = (id: string, title: string, pass: boolean, details: Record<string, unknown> = {}) => checks.push({ id, title, pass, details });

  { // S1 — README milestone: $20 pickup → $21.20 charge, $16.80 payable; duplicates change nothing
    const sb = await world(pool);
    const id = await placeConfirmedOrder(sb, P.buyer1, BROWNIES);
    const order = (await getOrderAs(sb, P.buyer1, id)).body;
    const providerRef = order.payment.attempts[0].providerRef;
    for (let i = 0; i < 10; i += 1) await deliverEvent(sb, 'charge.updated', providerRef, 'evt_s1');
    await drain(sb);
    const line = (await api(sb, P.makerA, 'GET', '/v1/maker/statement')).body.lines[0];
    const captures = await n(pool, `SELECT count(*)::int AS n FROM journals WHERE kind = 'capture'`);
    const commits = await n(pool, `SELECT count(*)::int AS n FROM stock_movements WHERE kind = 'sale_commit'`);
    check('S1', '$20 pickup charges $21.20 and accrues a $16.80 payable; 10 duplicate events change nothing',
      order.totals.totalMinor === 2120 && line.makerPayableMinor === 1680 && line.commissionMinor === 320 && captures === 1 && commits === 1,
      { orderId: id, providerRef, captures, commits });
  }

  for (let run = 1; run <= 3; run += 1) { // S2 — last-tray race, three independent runs of 100
    const sb = await world(pool);
    const results = await Promise.all(Array.from({ length: 100 }, (_, i) => checkoutOne(sb, i % 2 ? P.buyer2 : P.buyer1, BROWNIES)));
    const winners = results.filter((r) => r.status === 201).length;
    const stock = await getAvailability(pool, C.listings.brownies);
    check(`S2.${run}`, '100 concurrent buyers for the last tray: exactly one hold, stock never negative',
      winners === 1 && stock.onHand === 1 && stock.held === 1 && stock.available === 0, { winners, ...stock });
  }

  { // S3 — buffer boundary
    const sb = await world(pool);
    const id = (await checkoutOne(sb, P.buyer1, BROWNIES)).body.orders[0].sellerOrderId;
    sb.clock.set('2026-12-07T15:04:59.000Z');
    await drain(sb);
    const hidden = (await getOrderAs(sb, P.makerA, id)).status === 404;
    const freeCancelOffered = (await getOrderAs(sb, P.buyer1, id)).body.nextActions.includes('cancel');
    sb.clock.set('2026-12-07T15:05:00.000Z');
    await drain(sb);
    const visible = (await getOrderAs(sb, P.makerA, id)).status === 200;
    check('S3', 'At 4:59 the maker cannot see the request and the buyer can cancel free; at 5:00 it appears', hidden && freeCancelOffered && visible);
  }

  { // S4 — failure, separate retry window, late success refunded once
    const sb = await world(pool);
    sb.fake.scriptCharges('fail', 'processing');
    const id = await placeConfirmedOrder(sb, P.buyer1, BROWNIES);
    const retryUntil = (await getOrderAs(sb, P.buyer1, id)).body.deadlines.retryDeadlineAt as string;
    await api(sb, P.buyer1, 'POST', `/v1/orders/${id}/payment-retry`, {});
    await drain(sb);
    sb.clock.set(retryUntil);
    await drain(sb);
    const pi = (await pool.query(`SELECT provider_object_id FROM payment_attempts WHERE seller_order_id = $1 AND attempt_no = 2`, [id])).rows[0].provider_object_id;
    sb.fake.settleCharge(pi, 'succeeded');
    await deliverEvent(sb, 'charge.updated', pi);
    await drain(sb);
    const o = (await getOrderAs(sb, P.buyer1, id)).body;
    check('S4', 'A definite failure opens its own 5-minute window; a late success after release is refunded once',
      retryUntil === '2026-12-07T15:10:00.000Z' && o.status === 'canceled' && o.payment.refunds.length === 1 && o.payment.refunds[0].status === 'settled',
      { retryUntil, refunds: o.payment.refunds });
  }

  { // S5 — pickup proof
    const sb = await world(pool);
    const id = await placeConfirmedOrder(sb, P.buyer1, BROWNIES);
    const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, id);
    const wrong = await api(sb, P.makerA, 'POST', `/v1/orders/${id}/handoffs/code`, { code: '000000' === code ? '111111' : '000000' });
    await api(sb, P.makerA, 'POST', `/v1/orders/${id}/handoffs/code`, { code });
    await api(sb, P.makerA, 'POST', `/v1/orders/${id}/handoffs/code`, { code });
    const payables = (await pool.query(`SELECT status, amount_minor FROM payables WHERE seller_order_id = $1`, [id])).rows;
    check('S5', 'Wrong code is refused; the right code completes once; repeating leaves the payable unchanged',
      wrong.status === 422 && payables.length === 1 && payables[0].status === 'earned' && payables[0].amount_minor === 1680, { payables });
  }

  { // S6 — maker cancellation
    const sb = await world(pool);
    const id = await placeConfirmedOrder(sb, P.buyer1, BROWNIES);
    const v = (await getOrderAs(sb, P.makerA, id)).body.version;
    await api(sb, P.makerA, 'POST', `/v1/orders/${id}/maker-cancel`, { expectedVersion: v, reason: 'oven failure', disposition: 'waste' });
    await drain(sb);
    const refunds = (await pool.query(`SELECT amount_minor, status FROM refunds WHERE seller_order_id = $1`, [id])).rows;
    const commission = await n(pool, `SELECT COALESCE(sum(amount_minor), 0)::int AS n FROM postings WHERE account = 'revenue:commission'`);
    const makerOwes = await n(pool, `SELECT COALESCE(sum(amount_minor), 0)::int AS n FROM postings WHERE account = 'liability:maker_payable'`);
    check('S6', 'Maker cancel refunds $21.20 once, zero commission, maker bears only the actual processor fee',
      refunds.length === 1 && refunds[0].amount_minor === 2120 && refunds[0].status === 'settled' && commission === 0 && makerOwes === 91, { refunds, commission, makerOwes });
  }

  { // S7 — reconciliation break
    const sb = await world(pool);
    const id = await placeConfirmedOrder(sb, P.buyer1, BROWNIES);
    const pi = (await pool.query(`SELECT provider_object_id FROM payment_attempts WHERE seller_order_id = $1`, [id])).rows[0].provider_object_id;
    sb.fake.overrideNet(pi, -1);
    const first = (await api(sb, P.founderA, 'POST', '/v1/ops/reconciliation/runs', DAY)).body;
    const replay = (await api(sb, P.founderA, 'POST', '/v1/ops/reconciliation/runs', DAY)).body;
    const stillOpen = replay.openExceptions.length === 1 && replay.openExceptions[0].id === first.openExceptions[0]?.id && replay.openExceptions[0].ownerId === P.founderA;
    await api(sb, P.founderA, 'POST', `/v1/ops/reconciliation/exceptions/${first.openExceptions[0].id}/explain`, { explanation: 'Fee confirmed on provider report', feeCorrectionMinor: 1 });
    const closed = (await api(sb, P.founderA, 'POST', '/v1/ops/reconciliation/runs', DAY)).body;
    check('S7', 'A one-cent break stays open with an owner across replays until FIN explains it', stillOpen && closed.openExceptions.length === 0, { exception: first.openExceptions[0] });
  }

  return checks;
}

/**
 * The roadmap register A01–A12 is the definition of done. This runner covers part of it with the fake provider.
 * A case stays "pending" until its other evidence (named here) is attached on the integrated build; nothing here marks a case passed.
 */
export const ACCEPTANCE_SOURCES: Record<string, { checks: string[]; otherEvidence: string }> = {
  A01: { checks: [], otherEvidence: 'test/checkout.test.ts (A01), contracts lost-reply test, mobile and web recovery screens (Plan 02 Task 9)' },
  A02: { checks: [], otherEvidence: 'payments tests for cancel before send and in flight (Tasks 11, 12), client pending views' },
  A03: { checks: ['S4'], otherEvidence: 'test/payments-recovery.test.ts boundary and lock-wait cases (Task 12)' },
  A04: { checks: [], otherEvidence: 'Task 12 verification tests plus Stripe test-mode 3DS and decline runs on mobile and web (Plan 02 Task 10)' },
  A05: { checks: ['S6'], otherEvidence: 'test/maker-cancel-recon.test.ts fee revisions and failed refund, test/operations.test.ts reserved refund' },
  A06: { checks: [], otherEvidence: 'test/operations.test.ts and test/remedies.test.ts (thresholds, $12 + $5, split requests, scope)' },
  A07: { checks: [], otherEvidence: 'two-maker basket from real screens on mobile and web (Plan 02 Tasks 5, 7, 9)' },
  A08: { checks: ['S1', 'S6'], otherEvidence: 'Stripe test-mode run with balance-transaction IDs (Plan 01 Task 16, Plan 02 Task 10, founder demo)' },
  A09: { checks: ['S2.1', 'S2.2', 'S2.3', 'S3'], otherEvidence: 'two-phone day-12 demo record' },
  A10: { checks: ['S5'], otherEvidence: 'test/handoff.test.ts and both clients' },
  A11: { checks: [], otherEvidence: 'test/platform/kernel.test.ts lease test, test/resilience.test.ts fence test, restore-drill evidence file' },
  A12: { checks: ['S7'], otherEvidence: 'test/maker-cancel-recon.test.ts local-day and DST cases, calendar tests' },
};

export function acceptanceSummary(checks: Check[]) {
  return Object.entries(ACCEPTANCE_SOURCES).map(([id, src]) => {
    const own = checks.filter((c) => src.checks.includes(c.id));
    const failed = own.some((c) => !c.pass);
    return { id, scenarioChecks: own.map((c) => ({ id: c.id, pass: c.pass })), otherEvidence: src.otherEvidence, status: failed ? 'fail' : 'pending' };
  });
}
```

`apps/api/scripts/scenarios.ts`:
```ts
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createPool } from '../src/db/pool';
import { migrate } from '../src/db/migrate';
import { acceptanceSummary, runScenarios } from '../src/sandbox/scenarios';
import { createRunDatabase, dropRunDatabase } from '../test/helpers/run-db';

// R2 (T01): the scenario set gets its own database, like every test run, and drops it afterwards.
const run = await createRunDatabase();
process.env.TEST_RUN_ID = run.runId;
process.env.TEST_OWNER_TOKEN = run.ownerToken;
const pool = createPool(run.url, 25);
const startedAt = new Date().toISOString();
let checks;
try {
  await migrate(pool);
  checks = await runScenarios(pool);
} finally { // R3: success, failure and failed startup all clean up
  await pool.end();
  if (process.env.KEEP_TEST_DB !== '1') await dropRunDatabase(run.dbName, run);
}
let gitSha = 'unknown';
try { gitSha = execFileSync('git', ['rev-parse', 'HEAD']).toString().trim(); } catch { /* not committed yet */ }
const evidence = { run: 'founder-scenarios', startedAt, gitSha, build: process.env.BUILD_ID ?? 'local', provider: 'fake', pass: checks.every((c) => c.pass), checks, acceptance: acceptanceSummary(checks) };
const dir = path.resolve('evidence/runs');
mkdirSync(dir, { recursive: true });
const file = path.join(dir, `${startedAt.replace(/[:.]/g, '-')}-scenarios.json`);
writeFileSync(file, JSON.stringify(evidence, null, 2));
for (const c of checks) console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.id.padEnd(5)} ${c.title}`);
for (const a of evidence.acceptance) console.log(`${a.status.toUpperCase().padEnd(8)} ${a.id}  still needs: ${a.otherEvidence}`);
console.log(`\nEvidence: ${file}`);
process.exit(evidence.pass ? 0 : 1);
```

`apps/api/src/sandbox/seed-cli.ts`:
```ts
import { loadConfig } from '../config';
import { createPool } from '../db/pool';
import { migrate } from '../db/migrate';
import { seedWorld } from './seed';

const config = loadConfig();
const pool = createPool(config.DATABASE_URL, 2);
await migrate(pool);
await seedWorld(pool);
console.log('Seeded sandbox world: 2 founders, 1 support agent, 2 makers, 2 buyers, 3 listings (brownie tray stock = 1)');
await pool.end();
```

Modify `apps/api/package.json` scripts. Add:
```json
"seed": "tsx --env-file=../../.env src/sandbox/seed-cli.ts",
"scenarios": "tsx --env-file=../../.env scripts/scenarios.ts"
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run test/scenarios.test.ts`
Expected: PASS, 1 test, 9 checks.

- [ ] **Step 5: Write the runbook and run everything end to end**

`docs/runbooks/sandbox.md`:
````markdown
# Sandbox runbook (Plan 01)

Synthetic data and test-mode money only. Never use real people, addresses or live keys.

## First run
```bash
copy .env.example .env
npm install
npm run db:up
npm run db:migrate
npm run seed -w @sah/api
npm run dev -w @sah/api
```
The API listens on http://localhost:3000 and runs its worker in the same process, so the demo clock is shared.

## Sign in as a persona
`GET /v1/dev/personas`, then `POST /v1/dev/sessions {"personId": "..."}`. Send the returned token as `Authorization: Bearer <token>`. Every write also needs an `Idempotency-Key` header.

## Demo the five-minute buffer without waiting
`POST /v1/dev/clock/advance {"ms": 299000}` moves to 4:59. Then `{"ms": 1000}` moves to 5:00. `POST /v1/dev/jobs/drain` runs due jobs immediately.

## Evidence
- `npm run scenarios -w @sah/api` runs the founder scenario set (S1–S7) against its own run database `sah_test_<run id>` and writes `evidence/runs/<time>-scenarios.json`. The file also lists A01–A12 with the scenario checks behind each and the other evidence still needed. Every case stays `pending` until that evidence is attached on the integrated build.
- `npm run drill:restore -w @sah/api` restores `sah_dev` into `sah_restore`, compares control totals, runs a fenced worker, and writes `evidence/runs/<time>-restore-drill.json`.

## Stripe test mode (required for the day-30 demo)
1. A founder creates a Stripe account in **test mode** and copies the `sk_test_...` secret key. Never use a live key; the build refuses one.
2. Install the Stripe CLI from Stripe's official site, then run `stripe listen --forward-to localhost:3000/v1/provider-events/stripe` and copy the printed `whsec_...`.
3. In `.env`, set `PAYMENT_PROVIDER=stripe`, `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`, then restart the API.
4. Contract tests: `STRIPE_CONTRACT=1 npx vitest run test/payments/stripe-provider.test.ts` (from `apps/api`).
5. After each demo run, run reconciliation (`POST /v1/ops/reconciliation/runs`, shown on the Ops reconciliation screen) and compare every charge and refund with the Stripe test dashboard. Both must show the same amounts and no differences.
````

Run, in order:
```bash
npm test
npm run seed -w @sah/api
npm run scenarios -w @sah/api
npm run drill:restore -w @sah/api
```
Expected: all tests pass. `scenarios` prints 9 `PASS` lines. `drill:restore` prints `PASS`. Tick Task 17 Step 5 as well.

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat(sandbox): demo clock, in-process worker, founder scenario set and evidence runbook"
```

---

## Exit checklist for Plan 01 (maps to `first-30-days.md` T16 and roadmap §6)

- [ ] `npm test` is green from a clean checkout on a second machine (T01 "another engineer repeats setup").
- [ ] `evidence/runs/*-scenarios.json` shows S1–S7 passing, including three S2 races, and no A01–A12 case marked `fail`.
- [ ] Each of A01–A12 has its evidence attached (test output, drill files, Stripe IDs, screen recordings) and is marked pass by a person who checked it. Plan 02 supplies A07, A08 and the client parts of A01–A04.
- [ ] `evidence/runs/*-restore-drill.json` shows `pass: true`, no differences and no provider calls by the fenced worker.
- [ ] `docs/decision-log.md` lists every proposed value used. Founders have seen it and assigned an owner to each `Proposed` row.
- [ ] `remedies.test.ts` passes, including the p.21 rule: an owed missing-item refund proceeds with no approval, and a $5 goodwill credit on top is approved on the order total (p.21: $12 + $5 = $17 needs a supervisor).
- [ ] Stripe test-mode contract tests pass against the founders' own Stripe test account (`evidence/runs/*-stripe-contract.txt`). This is required before the day-30 demo, not optional.
- [ ] Plan 02 can start: the order, maker queue, statement, operations and dev-session endpoints exist and return stable shapes.

