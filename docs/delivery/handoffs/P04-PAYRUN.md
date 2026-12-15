# P04-PAYRUN · Explicit Finance sandbox payout runs

## Done

**Epoch 1 is a blocked checkpoint. Do not publish or activate.** Maya, CX-3, `/root/guardf`, owner `payrun15-01a25dc5-owner`, bound at `325353c78342f7e2f53d3437b61a540281d30178` on `codex/P04-PAYRUN` from `fb76183a5c4cb873c742fe45f6dd49371c7ea565`. Atlas requested `gpt-6.3-astra` with `xhigh` reasoning for financial integrity. Runtime settings were unavailable. This is a P1 Plan 04 step 4 command after #188.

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

The tests observe the actual blocking PostgreSQL PID. During a scheduling scope wait, replacing the revoked grant left one sealed batch. During an order lock wait in queue, revoking or expiring the original grant and granting a new one left a ready job. The actor check on the final receipt is too late to protect those separate transactions.

## Contract

Draft `POST /v1/ops/payout-runs` requires authentication and an Idempotency-Key. Send `{"makerId":"00000000-0000-4000-8000-000000000411","runDate":"2026-12-16","action":"schedule"}` to seal a batch between the local cutoff and run instant, inclusive. This returns HTTP 200 with `state: scheduled`. Use a distinct key and `action: start` at or after the run instant to receive HTTP 202 with `state: queued`. At exactly the run instant both operations can succeed in one start request. Later starts require a previously sealed batch. Scheduling alone never starts a payout. The receipt describes the original command and gives no proof of settlement.

## Requests to other lanes

Atlas should re-admit this ticket with `apps/api/src/modules/ledger/execution/bridge.ts` and `apps/api/src/modules/ledger/execution/index.ts` in scope. Pass the server-bound original grant through both #188 transactions and reject any substitution before commit. Preserve the existing checks and trusted non-HTTP callers. Rerun all thirteen cases and relevant existing bridge and execution regressions. Keep this draft blocked pending #201, #202, independent QA, required CI, `needs-human-signoff` and named approval.

## Known gaps

The three failing grant-rotation cases block publication and activation. No live transfer, automated approval, bank evidence or integrated F04 acceptance is claimed.

## Next ticket can start

No for integration. Only the wider-scope correction can proceed after fresh admission. I submit this checkpoint to Atlas and surrender epoch 1 authority.
