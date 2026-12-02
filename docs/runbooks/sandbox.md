# Online Cook Portal sandbox runbook

Use a local PostgreSQL 16 server with PostGIS, synthetic sandbox personas and the in-process fake payment provider.

## Start a clean demo

1. Copy `.env.example` to `.env`. Use `APP_ENV=sandbox`, `PAYMENT_PROVIDER=fake` and a local `DATABASE_URL_TEST_ADMIN` targeting `postgres`.
2. Install the repository dependencies with `npm ci` and start the existing local database with `npm run db:up` or `bash scripts/codex-start-db.sh`.
3. Run `npm run seed -w @sah/api`. It creates a fresh, marked, retained `sah_test_…` database and prints its name. Point `DATABASE_URL` in `.env` to that name using the same local PostgreSQL credentials. Repeat the seed command for a clean copy.
4. Run `SANDBOX_CLOCK_START=2026-12-07T15:00:00.000Z npm run dev -w @sah/api`. This starts the API and its worker in one process. Both use the same clock and fake provider. The demo listens on `127.0.0.1:3000` by default. For a controlled two-device rehearsal, set `HOST` explicitly to the local interface available to those devices.

The fixed start puts the demo on the same New York business day as the scenarios. Omit `SANDBOX_CLOCK_START` to begin at wall time. The clock normally ticks while the API is running. Restart the demo process to reset its offset.

Use `RUN_WORKER_IN_PROCESS=false` when starting a dedicated worker with `npm run worker -w @sah/api`. Separate processes use wall clocks and independent fake provider memory. Use the embedded mode for interactive fake setup, bank verification, and timed demos. A restored process uses the existing credential-free `RESTORE_FENCE=1` path.

## Choose the persona

`GET /v1/dev/personas` lists the seeded people. `POST /v1/dev/sessions` takes `{"personId":"<persona ID>"}` and returns a token for the `Authorization: Bearer` header. Keep the token and payment/pickup secrets out of evidence.

Use a platform Owner or platform OPS token for clock and drain controls. Use the ordering customer's token for the fake bank simulation. A market-only OPS grant does not control the shared clock.

| Method and path | Demo action |
| --- | --- |
| `GET /v1/dev/clock` | Read the server clock as `{"now":"<ISO instant>"}`. |
| `POST /v1/dev/clock/advance` | Advance by the requested positive milliseconds with `{"ms":299000}` for example. This is a process-local clock adjustment. |
| `POST /v1/dev/jobs/drain` | Run due jobs through the worker registry and return `{"processed":n}`. |
| `POST /v1/dev/orders/:orderId/payment-action/approve` | The customer simulates the current bank action with `{"outcome":"succeeded"}` or `{"outcome":"failed"}`. Then call the normal `/v1/orders/:orderId/payment-action/complete` with an idempotency key and drain from the operator session. |

The controls are available only with an advanceable clock in an unfenced fake environment. For a live timed rehearsal, read the order's `serverNow` and `bufferEndsAt` and adjust from the reported time. The deterministic backend scenario records the exact boundary.

## Rehearse 4:59 and 5:00

Submit a pickup request and bring the first order to 4:59. The maker cannot see it and the buyer can cancel free. Cancel, drain, and confirm the tray is available and the canceled request never reaches the maker. Have a buyer submit a fresh request. At that order's 5:00 boundary, drain and confirm it appears with its own full maker reply window.

## Collect evidence

Run `npm run scenarios -w @sah/api` for the nine backend checks. It creates and verifies its own test database, resets only that database between checks and removes it afterward. Set `KEEP_TEST_DB=1` to retain the owned run for inspection. The command writes a private JSON evidence file under `evidence/runs/` and exits unsuccessfully if a scenario fails.

Use the seeded demo as the source for `npm run drill:restore -w @sah/api` with host PostgreSQL 16 clients. The drill writes its own restore evidence and uses `RESTORE_FENCE=1` in both restored entrypoints. Review the matching totals and zero provider and outbound attempts. Database cleanup is limited to explicitly owned copies. Automatic sweeping stays off.

The scenario report links its backend checks to A01–A12. Passing checks leave those cases pending for integrated QA evidence, including the requested browser, device and founder Stripe test records.
