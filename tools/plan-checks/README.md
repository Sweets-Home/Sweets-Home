# Plan checks (kickoff package, 29 November 2026)

These scripts check the plan documents. They do not start PostgreSQL, a server, a browser, a phone or Stripe.

## Run

From this folder (Node 24 or later):

```
npm ci
node static-checks.cjs
node typecheck.cjs
SANITY=1 node typecheck.cjs      # must FAIL with one planted error per program: proves the checker is live
node extract.cjs && node --test scenarios.test.mts
```

Paths are relative. By default the plans are read from the folder above (`..`) and the previous revision from `./baseline`. Override with `PLANS_DIR` and `BASELINE_DIR`.

## Pinned versions (`package.json`, `package-lock.json`)

TypeScript 5.9.3, zod 3.25.76 (the plan pins zod 3), @noble/hashes 1.4.0, @types/node 20.11.0, pg 8.22.0, @types/pg 8.20.0.

## What each script covers

| Script | Covers | Stand-ins |
|---|---|---|
| `static-checks.cjs` | Code-fence balance; TypeScript syntax of every code block that differs from `./baseline` (the R4 revision Codex approved for kickoff); names that the revisions removed; ticket and amendment IDs | None |
| `typecheck.cjs` | Strict type check. **Client:** the 7 shared contract modules and 3 test files from Plan 02. **Server:** `checkout.ts` and `policy.ts` from Plan 01 Task 8, and T01's `src/ops/truncate.ts` and `test/helpers/run-db.ts` against the real `pg` types. Both use the plan's real `@sah/domain` package from Plan 01 Task 2 | `vitest`'s API; for the server, the platform modules `checkout.ts` imports (pool, command context, errors, idempotency, jobs, audit, outbox, notifications, stock, markets), declared from the plan's Interfaces sections because they are written in other tasks |
| `extract.cjs` + `scenarios.test.mts` | 13 scenarios on code copied from the plans, with real zod schemas, real `@noble/hashes` and the real domain package. Plus 3 `todo` tests that reproduce Codex's R3 findings (fresh tabs, a different basket, a removed maker); they are expected to fail until amendments R3-A1 and R3-A2 are built | `ApiError` (Node's type stripping cannot run constructor parameter properties) and a fake server that applies the per-intent rule |

Outputs from the run in this package are in `out/`.
