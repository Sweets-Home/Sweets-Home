# Plan checks (kickoff package, 29 November 2026)

These scripts check the plan documents and run three checkout regression probes against the current repository code. The scenario runner uses synthetic data in Node.

## Run

From the repository root with Node 24:

```sh
npm ci
cd tools/plan-checks
npm ci
node static-checks.cjs
node typecheck.cjs
SANITY=1 node typecheck.cjs      # must FAIL with one planted error per program: proves the checker is live
node extract.cjs
node --import tsx --test scenarios.test.mts
```

The root install supplies the current workspaces and the `tsx` loader needed by the current TypeScript modules. The install in this folder supplies the separately pinned dependencies used by the plan examples.

The repository plans are read from `../../docs/superpowers/plans` and the previous revision from `./baseline` by default. Override these with `PLANS_DIR` and `BASELINE_DIR`.

## Pinned versions (`package.json`, `package-lock.json`)

TypeScript 5.9.3, zod 3.25.76 (the plan pins zod 3), @noble/hashes 1.4.0, @types/node 20.11.0, pg 8.22.0, @types/pg 8.20.0.

## What each script covers

| Script | Covers | Stand-ins |
|---|---|---|
| `static-checks.cjs` | Code-fence balance; TypeScript syntax of every code block that differs from `./baseline` (the R4 revision Codex approved for kickoff); names that the revisions removed; ticket and amendment IDs | None |
| `typecheck.cjs` | Strict type check. **Client:** the 7 shared contract modules and 3 test files from Plan 02. **Server:** `checkout.ts` and `policy.ts` from Plan 01 Task 8, and T01's `src/ops/truncate.ts` and `test/helpers/run-db.ts` against the real `pg` types. Both use the plan's real `@sah/domain` package from Plan 01 Task 2 | `vitest`'s API; for the server, the platform modules `checkout.ts` imports (pool, command context, errors, idempotency, jobs, audit, outbox, notifications, stock, markets), declared from the plan's Interfaces sections because they are written in other tasks |
| `extract.cjs` + `scenarios.test.mts` | 13 historical scenarios run on extracted plan code. Three required R3-A1/A2 probes run on the current checkout contracts: one cart from concurrent opens without Web Locks, separate purchases after a cart edit, and fresh consent after removing a maker | The historical scenarios use a shim `ApiError` and a fake per-intent server. The R3 probes use the current `ApiError`, checkout controller and AsyncStorage adapter with in-memory persistence and a typed fixture checkout server. |

The concurrent-open probe exercises two instances of the AsyncStorage adapter in Node. For real browser tabs and IndexedDB coverage, run the separate `packages/contracts/test/indexeddb.browser.mjs` check with Chromium and Playwright.

Outputs from the run in this package are in `out/`.
