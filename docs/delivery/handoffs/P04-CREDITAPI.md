# P04-CREDITAPI · Buyer credit and Finance application

## Done

CX-3 Maya, P1, Plan 04 R21.04–05. Branch `codex/P04-CREDITAPI` starts at `a22affde26dded98e7accd0b74a57489d31f1700` after #191. Atlas bound `/root/creditapi15` at epoch 1. Requested gpt-6.3-astra xhigh for payment authorization and replay. Runtime settings were inherited and unconfirmed.

- Added five authenticated sandbox routes to Operations. They use the existing transaction services, fake test provider, USD market checks, restore fence, strict inputs and no-store responses. Only executed, journaled F7 goodwill is available. A buyer must explicitly choose mixed payment on their own order and leave a positive card amount.
- A buyer can release their hold before application. After maker acceptance, a separate Finance actor with a current FIN grant covering the order market can apply it. Neither the buyer nor the maker can act as Finance on this order. Mixed controls refuse legacy reservations. The existing payment worker resumes the original card amount after release or only the remaining card amount after application.
- Idempotent writes use server-generated event UUIDs. Receipt checks bind the actor, order, movement, original fake account and original Finance grant. A replacement grant cannot recover a revoked grant's receipt. The order lookup gives the buyer or eligible Finance actor the current reservation and returned credit without disclosing the buyer's wallet, staff identity, provider account or journal.

## Tests run (commands and results)

From the repository root in separate PowerShell processes, using loopback PostGIS 16, synthetic data, fake payments, fresh databases, `KEEP_TEST_DB=1` and no sweep. The worktree used local ignored `apps/api/node_modules/@sah` junctions to its own domain, contracts and i18n packages.

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-creditapi15-').Replace('test/approvals.test.ts test/remedies.test.ts','test/payments/credit-api/ test/payments/tender/ test/payments/credit/')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

Vitest arguments used in the second replacement and observed results

- `test/payments/credit-api/ -t "uses only executed"` exited 1. Balance returned 404 instead of 200.
- `test/payments/credit-api/` initially reported 6 failed without the routes. After registration all 6 passed in 80.60s.
- `test/payments/credit-api/ -t "supplied market Finance"` exited 1. The unauthorized request for an unknown order returned 404 instead of 403. The first combined run also picked up this added regression, reporting 1 failed and 27 passed. Moved the initial FIN market check ahead of order lookup.
- `test/payments/credit-api/` exited 0 after correction. All 8 passed in 34.37s, including concurrent reservation replay and a PostgreSQL session revoking a grant while both the Finance receipt and the lookup waited.

The final combined command above exited 0. It covered all 8 HTTP cases plus the existing mixed tender and credit suites.

```text
Test Files  3 passed (3)
Tests  28 passed (28)
Start at  03:34:48
Duration  119.40s (transform 1.76s, setup 333ms, import 3.83s, tests 110.48s, environment 0ms)
kept sah_test_7e1f6a3d6631 for inspection
```

```powershell
node node_modules/typescript/bin/tsc --noEmit -p apps/api/tsconfig.json
git diff --cached --check
```

Both checks exited 0.

## Contract

Authenticate every request. Use a distinct `Idempotency-Key` of 8–200 characters without commas for each POST and reuse it with the identical request on retry. A changed payload or order under the same actor, action and key returns 409. Successful writes return 200 and the `idempotent-replayed` header. A receipt records the original action. Read the order again for current status.

`GET /v1/credit/balance?marketId=00000000-0000-4000-8000-000000000101&currency=USD` returns the caller's wallet. Example after reserving 500 cents

```json
{"currency":"USD","issuedMinor":2300,"heldMinor":500,"spentMinor":0,"availableMinor":1800}
```

`POST /v1/orders/:orderId/credit/reserve` takes the first object below and returns the second. All IDs are UUIDs. A reservation uses its event ID as its reference.

```json
{"marketId":"00000000-0000-4000-8000-000000000101","currency":"USD","amountMinor":500,"tender":"mixed"}
```

```json
{"id":"00000000-0000-4000-8000-000000000221","kind":"reserve","reservationId":"00000000-0000-4000-8000-000000000221","amountMinor":500,"cashDueMinor":1620}
```

`GET /v1/orders/:orderId/credit?marketId=00000000-0000-4000-8000-000000000101&currency=USD` returns 200 for the buyer or separate eligible Finance actor. Card-only orders, legacy holds and released reservations have `reservation: null`. Status is `reserved` or `applied` before any credit returns, `partially_restored` after a partial return, and `restored` after a full return. The original split stays visible.

```json
{"orderId":"00000000-0000-4000-8000-000000000223","marketId":"00000000-0000-4000-8000-000000000101","currency":"USD","reservation":{"reservationId":"00000000-0000-4000-8000-000000000221","status":"reserved","amountMinor":500,"cashDueMinor":1620,"restoredMinor":0}}
```

`POST /v1/orders/:orderId/credit/release` for the buyer and `POST /v1/ops/orders/:orderId/credit/apply` for Finance accept the same body. Only one resolution can succeed.

```json
{"marketId":"00000000-0000-4000-8000-000000000101","currency":"USD","reservationId":"00000000-0000-4000-8000-000000000221"}
```

Example release

```json
{"id":"00000000-0000-4000-8000-000000000224","kind":"release","reservationId":"00000000-0000-4000-8000-000000000221","amountMinor":500,"cashDueMinor":2120}
```

Example application

```json
{"id":"00000000-0000-4000-8000-000000000225","kind":"apply","reservationId":"00000000-0000-4000-8000-000000000221","amountMinor":500,"cashDueMinor":1620}
```

## Requests to other lanes

- Atlas owns publication, `needs-human-signoff`, independent review of the exact head and base, CI and named rule 6 approval by Abdulrahman Ibrahim before merge.
- CX-4 and CL-1 own contracts and user interfaces. Keep the buyer's opt-in explicit. Use the order lookup for recovery and show settled credit returns separately from card refunds.

## Known gaps

Sandbox USD only. Migration 025 and matching API and worker versions are required. The caller needs an existing seller order ID. There is no Finance-wide discovery feed, client activation, credit-only purchase, withdrawal, expiry, automatic issue or new refund action. No live provider, production or integrated acceptance claim.

## Next ticket can start

Yes for separately admitted client integration and independent QA. Release and activation remain gated.
