# P04-PAYRUN · Explicit Finance sandbox payout runs

## Done

**Draft for independent review.** Maya, CX-3, `/root/guardf` on `codex/P04-PAYRUN` from `fb76183a5c4cb873c742fe45f6dd49371c7ea565`. Atlas requested `gpt-6.3-astra` with `xhigh` reasoning for financial integrity. Runtime settings were unavailable. This is a P1 Plan 04 step 4 command after #188.

Epoch 1 (`payrun15-01a25dc5-owner`, binding `325353c78342f7e2f53d3437b61a540281d30178`) stopped at checkpoint `5d6eed00be62b6274787b6da2ec0758f856f18f2` for wider path authority. Epoch 2 (`runpinb15-01a25dc5-owner`, binding `cda365b5d5582823efa22e42e0e139f766ab50f5`) carries the initial FIN grant ID and expiry through both bridge transactions. Scheduling and enqueue recheck the original authority after lock waits and before commit. The bridge still checks current grants, the scheduler deadline and the fake account.

The route authenticates a market FIN actor, derives the maker's USD market from the database and uses the trusted fake account. It binds the HTTP key before either bridge commit. A server-generated batch UUID supplies exactly one initial attempt identity in the payout.send namespace. The batch, queue record and original operation survive a lost receipt. Only an explicit start queues a job. The endpoint has no authority to assert an amount, offset, paid result, replacement or destination.

## Tests run (commands and results)

Each run used the repository's fresh PostGIS 16-3.4 loopback harness with a synthetic fake provider, `KEEP_TEST_DB=1` and no sweep. Worktree-local ignored links resolve the current workspace without changing the shared dependency junction.

```powershell
New-Item -ItemType Directory -Path apps/api/node_modules/@sah | Out-Null
foreach($pkg in 'domain','contracts','i18n'){ New-Item -ItemType Junction -Path apps/api/node_modules/@sah/$pkg -Target (Resolve-Path packages/$pkg) | Select-Object Name,Target }
```

Before registration and after implementation, including additional receipt-failure checks, I ran

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-payrun15-').Replace('test/approvals.test.ts test/remedies.test.ts', '--no-cache test/payments/run')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

```text
Test Files  1 failed (1)
     Tests  8 failed (8)
kept sah_test_8e1b3f51ec1a for inspection

Test Files  1 passed (1)
     Tests  10 passed (10)
kept sah_test_c3e960c4bb9e for inspection
```

The original eight cases lacked a route. Ten tests then passed including a $41.60 preview and exact queue amount, missing destination, duplicate starts, lost HTTP response, failed receipt transactions after schedule and queue, scope denial, grant revocation, holds and fencing. `node node_modules/typescript/bin/tsc --noEmit -p apps/api` exited 0 before the last tests were added.

I added three tests for a second, newly granted FIN role while the request is waiting.

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-payrun15-').Replace('test/approvals.test.ts test/remedies.test.ts', '--no-cache test/payments/run -t "grant rotation"')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

```text
Test Files  1 failed (1)
     Tests  3 failed | 10 skipped (13)
kept sah_test_43a0c62cb717 for inspection
```

The tests observe the actual blocking PostgreSQL PID. During a scheduling scope wait, replacing the revoked grant left one sealed batch. During an order lock wait in queue, revoking or expiring the original grant and granting a new one left a ready job. The original receipt check happened too late to prevent these commits.

A fourth race extended the same grant while the queue was blocked. The original request passed its first deadline and still created a ready job before the fix.

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-payrun15-').Replace('test/approvals.test.ts test/remedies.test.ts', '--no-cache test/payments/run -t "original grant is extended"')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

```text
Test Files  1 failed (1)
     Tests  1 failed | 13 skipped (14)
kept sah_test_8e69591968c7 for inspection
```

After the correction I ran the API compiler and the route, bridge and execution tests together.

```powershell
node node_modules/typescript/bin/tsc --noEmit -p apps/api
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-payrun15-').Replace('test/approvals.test.ts test/remedies.test.ts', '--no-cache test/payments/run test/payments/bridge test/payments/execution')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

```text
tsc exited 0
Test Files  3 passed (3)
     Tests  53 passed (53)
kept sah_test_5e4b03438acb for inspection
```

## Contract

Draft `POST /v1/ops/payout-runs` requires authentication and an `Idempotency-Key` of 8–200 characters without commas. The request has exactly three JSON fields and no query parameters. The actor needs a current FIN grant covering the maker’s market. Only the fake test adapter in test or sandbox with the restore fence clear can process this request.

**Schedule** during the interval from the local cutoff through the run instant, inclusive. This seals eligible items and creates no job. Below is the synthetic pilot example, followed by its HTTP 200 receipt.

```json
{"makerId":"00000000-0000-4000-8000-000000000501","runDate":"2026-12-16","action":"schedule"}
```

```json
{"makerId":"00000000-0000-4000-8000-000000000501","marketId":"00000000-0000-4000-8000-000000000101","currency":"USD","batchId":"00000000-0000-4000-8000-000000000901","runDate":"2026-12-16","netMinor":4160,"cutoffAt":"2026-12-16T05:00:00.000Z","scheduledAt":"2026-12-16T05:00:00.000Z","runAt":"2026-12-16T14:00:00.000Z","state":"scheduled"}
```

**Start** with a distinct key at or after the run instant. Early starts return 409 without sealing. At exactly the run instant both windows are open and a single start can seal and queue. Later starts require an earlier seal. The following start returns HTTP 202 for a queued command.

```json
{"makerId":"00000000-0000-4000-8000-000000000501","runDate":"2026-12-16","action":"start"}
```

```json
{"makerId":"00000000-0000-4000-8000-000000000501","marketId":"00000000-0000-4000-8000-000000000101","currency":"USD","batchId":"00000000-0000-4000-8000-000000000901","runDate":"2026-12-16","netMinor":4160,"cutoffAt":"2026-12-16T05:00:00.000Z","scheduledAt":"2026-12-16T05:00:00.000Z","runAt":"2026-12-16T14:00:00.000Z","state":"queued","attemptId":"00000000-0000-4000-8000-000000000901","queuedAt":"2026-12-16T14:01:00.000Z"}
```

After a timeout or receipt failure, repeat the same action with the same key and actor. A committed seal can survive a queue refusal. After enqueue, retries verify the original command, amount, scope, account, actor and grant. Equivalent keys converge on the same receipt for the same binding. `idempotent-replayed` describes the receipt. A recovered receipt may be the first successful receipt write. A scheduled receipt remains historical even after a later start. Neither response proves dispatch or payment.

## Requests to other lanes

CX-4 can draft the client contract from these examples. Keep the command in draft pending #201, #202, independent QA, required CI, `needs-human-signoff` and named human approval. Review the integrated worker separately before enabling a UI.

## Known gaps

The seal, enqueue and receipt are separate transactions. Authority changes after a valid commit can deny access to its receipt. Revoked or expired grants cannot recover it by substituting another grant. The job remains subject to #188’s dispatch-time checks on the recorded actor, grant ID, current expiry and payout eligibility. This change pins the initial deadline through enqueue and receipt, without adding a new deadline column to queued commands. No live transfer, automated approval, bank evidence or integrated F04 acceptance is claimed.

## Next ticket can start

Yes for independent draft review. Integration and activation remain blocked on the dependencies and approvals above.
