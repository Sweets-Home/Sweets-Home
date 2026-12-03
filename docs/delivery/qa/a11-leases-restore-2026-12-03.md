# A11 stale leases and fenced restore · 3 December 2026

Q3-A11 by CL-1 for founder Ahmed Salah on the founder's Windows PC. It adds a Windows run to the owned restore rehearsal already recorded in [`evidence/A11.md`](evidence/A11.md) ([CTO19 rehearsal](cto19-owned-restore-2026-12-03.md)), which covered all three steps on Linux. Local PostgreSQL only; the drill requests Stripe mode with no credentials, and no provider call was made.

## Build and environment

| Item | Value |
|---|---|
| Source | `main` at `c8258d7` |
| Database | Local PostgreSQL 16.16 with PostGIS 3.4.2, on Windows 11 |
| PostgreSQL clients | `pg_dump` / `pg_restore` 16.16 from `D:\PostgreSQL\16\bin`, put on `PATH` for the drill (the drill looks for them on `PATH` or `/usr/lib/postgresql/16/bin`) |
| Commands | `vitest run test/platform/jobs.test.ts test/platform/kernel.test.ts test/resilience.test.ts …` in `apps/api`; `npm run drill:restore -w @sah/api` |

## 1. Stale leases (part 1)

All passed on owned PostgreSQL:

| Test | What it shows |
|---|---|
| `jobs` › refuses the business effect of a handler that lost its lease while it ran | A stale token can't commit the effect |
| `jobs` › holds the lease row lock in the same transaction as a valid local business write | The lease check and the irreversible local write share one transaction |
| `jobs` › rolls back a local business write if the guarded transaction fails | No partial effect |
| `kernel` › reclaims a job whose lease expired after a worker crash | Worker B takes over after expiry |
| `kernel` › never lets a worker whose lease expired finish, fail or renew a job another worker reclaimed (A11) | Stale complete/fail/renew return false |
| `kernel` › skips a job whose lease ran out while an earlier job in the same batch was running (A11) | The batch case: the original worker skips the expired later job before its handler starts |
| `kernel` › dedupes by operation key and waits for the due time | Stable operation-scoped keys |
| `kernel` › does not claim external-effect kinds when fenced | The fence at the claim |
| `resilience` › reclaims a signed event after a worker crash and records one capture and payable | One capture and one payable after a crash |
| `resilience` › uses the configured fence even when a caller explicitly requests an unfenced job batch | The fence can't be bypassed by the caller |

`jobs.test.ts` 3/3, `kernel.test.ts` passed, `resilience.test.ts` 4 of 5 (see §2).

## 2. Fenced restore drill (part 2) on Windows

`npm run drill:restore -w @sah/api` and the matching test **failed on this Windows PC as shipped**. Two Windows-only problems in `apps/api/scripts/restore-drill.ts`, both outside the app:

- **F-A11-01 (blocks the drill on Windows).** `launch()` passes its own file to Node as `--import <Windows path>` (`fileURLToPath(import.meta.url)`). Node on Windows only accepts `file://` URLs there (`ERR_UNSUPPORTED_ESM_URL_SCHEME`, reproduced directly), so both child entrypoints exit at start-up. Their output is discarded (`stdio: 'ignore'`), so the drill reports only `health: false`, 0 polls. Passing `import.meta.url` itself fixes it.
- **F-A11-02 (clean stop on Windows).** The drill stops children with `child.kill('SIGTERM')`. On Windows that terminates the process at once, so the exit code isn't 0 and `cleanStop` is false.

To get real evidence on this PC, the one-line F-A11-01 change was applied locally for one run and reverted straight away (nothing committed). Result (`evidence/runs/2026-12-03T18-23-29-108Z-restore-drill.json`, kept local):

| Item | Observed |
|---|---|
| Backup and restore | `host-pg16` (local `pg_dump` / `pg_restore` 16.16) of the rehearsal database into an isolated copy |
| Source vs restored control totals | **No differences.** Orders by status: expired 10, canceled 4, declined 1, completed 6, confirmed 16. Held units 0, on hand 22. Succeeded captures 22 / 103,668. Payables earned 12,768, pending 69,384. Ledger balances by account, 44 journals, 0 unprocessed provider events |
| Queued external work | Synthetic `payment.start`, `refund.send` and `provider_event.process` jobs |
| Normal API entrypoint (`main-api`, embedded worker, `RESTORE_FENCE=1`, Stripe mode, no credentials) | Health OK on loopback; 2 worker polls; **0 provider-adapter attempts, 0 outbound attempts** |
| Dedicated worker (`main-worker`, same settings) | 3 polls; **0 adapter attempts, 0 outbound attempts** |
| External jobs | Not changed |
| Clean stop | false (F-A11-02) |
| Overall `pass` | false, only because of the clean stop |

The resilience test that boots both entrypoints showed the same split. As shipped: both processes failed to start. With the local change: everything except the clean stop matched.

On Linux CI the full API suite (468 tests, including this restore-boot test) passed on PostgreSQL 16.4 for PR #93 (independent QA's report).

## Not covered

- Part 3 on Windows (it is covered by the owned Linux rehearsal: one 2,120 charge, one 2,120 refund, one stock commitment and one 1,680 payable, with signed replay adding nothing and the same IDs in buyer and maker reads).
- A recording proxy or an interceptor loaded before the provider modules, beyond the drill's own probe.

## Other observation (outside A11)

- **F-A11-03 · Test-database lifecycle test fails on Windows (test infrastructure).** `test/platform/lifecycle-r4.test.ts` › R4-4 ("expired but connected run is skipped; plain DROP refuses without terminating it") failed twice in a row here with `refusing to drop sah_test_…: not owned by run …`. The other 7 lifecycle tests passed.
