# Plan 04 · Guarded case refunds in a local sandbox

Case execution is off by default. This procedure is for a separately approved rehearsal with synthetic orders in a disposable local database. Keep the existing dev, staging, production and Stripe environments unchanged. The setting does not approve an individual case.

## Before opting in

1. Confirm independent review, required checks and the applicable named approval for the exact release. Record the build revision of the API, embedded worker, dedicated worker and any process that can drain jobs. They must include the case execution logic, the dispatch and Finance retry guard from #199, and this version of queue admission.
2. Use a fresh isolated local PostgreSQL 16 and PostGIS sandbox with the current migrations and synthetic seed. Keep automatic database sweeping off. Do not connect to an existing service database, use provider keys or copy personal data.
3. Stop new requests and drain existing work on the previous installation before changing versions. Stop the old API processes, embedded workers, standalone workers and development job drains. Verify they have exited and will not restart against the rehearsal database. Verify no old leases or unresolved sends remain. An expired lease or an empty queue cannot establish that an old process stopped. If any process is unaccounted for, keep the feature off and isolate the rehearsal database from it.
4. Use one worker for the entire sale and refund. The fake payment provider holds charges, payment methods and operation history in process memory. Prefer the embedded worker. If a separate worker is required, set `RUN_WORKER_IN_PROCESS=false` for the API, use one dedicated worker, use the same wall clock and disable all other job drains. A replacement fake provider cannot recover the first provider's state.

## Opt-in and verification

Set these values only for the approved rehearsal processes. Use the same released build and deployment version for the API and worker.

| Setting | Value |
| --- | --- |
| `APP_ENV` | `sandbox` or `test` |
| `PAYMENT_PROVIDER` | `fake` |
| `SANDBOX_CASE_REFUNDS` | `guard-v1` |
| `HOST` | Loopback, preferably `127.0.0.1` |
| `DATABASE_URL` | Local loopback PostgreSQL URL naming the isolated sandbox database, with no query or fragment |
| `RESTORE_FENCE` | Unset or `0` on a fresh sandbox. Never remove a restore fence from a restored copy. |

Guarded startup rejects a missing database path, a lone `/` or a name containing only whitespace after URL decoding. Include the database name explicitly so the PostgreSQL client cannot select a local default. No name prefix is required.

The API and worker resolve the same server-side guard. A missing setting or `off` leaves new case debits unavailable. Unknown versions fail startup. Either restore fence, including legacy `WORKER_FENCED=true`, overrides the opt-in. A Stripe configuration cannot enable guarded case refunds. The version setting identifies the supported change in the current build. Older executables can ignore new settings and SQL filters. The stop and isolation steps above remain necessary.

1. Check the API's `/health` build and environment and verify the worker process revision. Verify the focused `test/platform/case-wire` suite on the candidate build with an isolated test database.
2. Use a completed synthetic order and the existing case routes. Require the correct maker response or reviewed release, current signers and an independent Finance executor. Expect `verifying` on execution. Confirm a single attempt, one settled reservation and one balanced refund journal before treating the return as settled.
3. An opted-out worker must leave a case refund's ready or expired lease untouched. A current worker checks the case, grant expiry, dispute status and original operation identity again at dispatch. A rejected or ambiguous send needs review. A verified failed attempt needs a new decision before a Finance retry. Never manufacture a replacement, extend retention, edit a lease or clear a reservation manually.

## Stop or roll back

Block new commands first. Reconcile outstanding work on the current build with the same provider before stopping it. Preserve the case history, attempt IDs, operation keys, reservations, journal evidence and outstanding holds. If the owning fake process has already stopped, keep unresolved work isolated. Do not start an older worker against that queue. Return all new rehearsal processes to the default off configuration. Verify ordinary independent maker refunds still work and guarded case execution is unavailable.
