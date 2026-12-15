# P04-GUARD · Case refund dispatch and Finance retry

## Done

Maya, CX-3, `/root/guardf`, epoch 1 on `codex/P04-GUARD`, based on #193 at `44d6a97726d23a7c398563da5801bc88887050f9`. Atlas bound `guard15-01a25dc5-owner` at `280c4d5ea96a2887757483df4e12541b71bac7d8` and requested `gpt-6.3-astra` with `xhigh` reasoning. Runtime confirmation was unavailable. This P1 prerequisite for Plan 04 steps 6–7 protects the existing case decision and reserved refund.

- The registered refund worker calls `assertCaseRefundDispatch` inside the final leased transaction, after provider preflight and before capture and reservation locks. A first send and every original-key replay use the current order, case, attempt and signer grants. The existing lease, provider identity, retention and dispute checks remain. A known object and verified inbox events can still settle during an appeal.
- Finance passes server dependencies and the authorized actor to the same check before replacing a failed attempt. The actorless `resendRefund` helper rejects case debits. Ordinary retries still use the existing reservation and successor logic. Requeuing a dead job preserves its operation key and repeats the guard. The Finance command still checks current platform FIN authority before returning a stored receipt.
- Tests bind the actual function on the in-memory sandbox only. No composition root, production setting, migration, role policy or client contract changed.

### Correction after review 6349260314 on #199

Maya, CX-3, `/root/guardcorr`, epoch 2, took over the surrendered branch at `f1d7a7ec3621a4c8ef8e029edb42ed9f68dc2432`. Atlas bound `guardcorr15-01a25dc5-owner` at `4e4d34a79dcc9232cb7d3ed31f5d470175cf13a2`. Requested `gpt-6.3-astra` with `xhigh` reasoning. Runtime confirmation was unavailable.

The grant row locks prevent concurrent edits during the transaction. Time can still pass while PostgreSQL waits on refunds or commands. The guard now takes the earliest deadline across the signed terms and the locked grants of every required signer, executor, release and review vote. It also checks that the final clock reading covers every signature.

- Sends and original-key replays use the same final timestamp for case authority, the lease and provider retention after all SQL waits. A separately confirmed maker obligation still follows its own path.
- A new Finance retry checks the deadlines after inserting the command receipt, at the same time as the final FIN check. Expiry rolls back the entire transaction. A stored receipt still requires current FIN authority and creates no new attempt.

## Tests run (commands and results)

I used the repository's PostGIS 16-3.4 harness with a fresh loopback-only container and owned test database for each run, synthetic data, fake payments and `KEEP_TEST_DB=1`. The harness stopped each container. No sweep ran. These ignored, worktree-local package links let the API resolve the current workspace packages without changing the shared root dependency junction.

```powershell
New-Item -ItemType Directory -Path apps/api/node_modules/@sah | Out-Null
foreach($pkg in 'domain','contracts','i18n'){ New-Item -ItemType Junction -Path apps/api/node_modules/@sah/$pkg -Target (Resolve-Path packages/$pkg) | Select-Object Name,Target }
```

Ran before and after the implementation, then again with the expanded settlement and lock-wait tests.

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-guard15-').Replace('test/approvals.test.ts test/remedies.test.ts', '--no-cache test/payments/guard')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

```text
Test Files  1 failed (1)
     Tests  7 failed | 3 passed (10)
kept sah_test_f2bec08e05d1 for inspection

Test Files  1 passed (1)
     Tests  10 passed (10)
kept sah_test_e882da725f3c for inspection

Test Files  1 passed (1)
     Tests  11 passed (11)
  Start at  05:25:57
  Duration  75.98s (transform 2.31s, setup 229ms, import 3.07s, tests 62.98s, environment 0ms)
kept sah_test_9f6858e32ee7 for inspection
```

The initial failures reproduced sends without the binding, an appeal during preflight, signer revocation during an order lock wait and a replay under appeal. The actorless helper created a successor. The Finance route returned 201 when the binding was absent and when a reviewer had lost authority.

The final tests observe the specific blocking PostgreSQL session, the worker's job lock and the availability of the capture lock while the order is held. They check revocation while Finance waits, the restore fence, duplicate commands, revoked receipt access, settlement during replay preflight and independent maker confirmation. A successful synthetic return posts one $10.60 settlement against one reservation.

```powershell
node node_modules/typescript/bin/tsc --noEmit -p apps/api
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-guard15-').Replace('test/approvals.test.ts test/remedies.test.ts', '--no-cache test/payments/case-execution/execution.test.ts test/payments/recovery/dispatch.test.ts test/payments-confirm.test.ts test/reconciliation.test.ts test/payments/tender/tender.test.ts -t "case execution|dispute at manual refund dispatch|resends a verified failed refund|keeps equal refunds|retries an unknown refund|does not apply a valid different refund|denies a blocked (settled|failed) refund retry|caps maker cancellation"')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

API TypeScript exited 0 with no diagnostics. The Vitest filter selected existing case execution, manual refund dispute, payment identity, mixed-tender retry and Finance expiry regressions.

```text
Test Files  5 passed (5)
     Tests  36 passed | 49 skipped (85)
  Start at  05:25:07
  Duration  220.08s (transform 3.53s, setup 716ms, import 8.19s, tests 199.26s, environment 1ms)
kept sah_test_2d5ae291f6b0 for inspection
```

### Epoch 2 validation

I added both review reproductions to `test/payments/guard/dispatch.test.ts`. Each waits for the specific blocking backend through `pg_blocking_pids` before setting the synthetic clock to the expiry boundary. Each Vitest command used a fresh loopback PostGIS 16-3.4 container, a fresh synthetic database, fake payments, one worker and `KEEP_TEST_DB=1`. The harness stopped only that run's container.

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-guardcorr15-').Replace('test/approvals.test.ts test/remedies.test.ts', '--no-cache --maxWorkers=1 test/payments/guard -t "expires during"')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

Before the correction a SUP expiry during the final refund lock allowed one fake refund. An OWN expiry during receipt insertion returned 201 and a new attempt.

```text
Test Files  1 failed (1)
     Tests  2 failed | 11 skipped (13)
kept sah_test_8e4452c14c5c for inspection
```

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-guardcorr15-').Replace('test/approvals.test.ts test/remedies.test.ts', '--no-cache --maxWorkers=1 test/payments/guard')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

```text
Test Files  1 passed (1)
     Tests  13 passed (13)
kept sah_test_5b1a2fe14e5c for inspection
```

The worker recorded `case_authority_changed` with zero fake dispatches and zero settlement journals. Retry returned 409 with the same code. The original failed refund and its single job remained, with no retry audit event or command receipt.

```powershell
node node_modules/typescript/bin/tsc --noEmit -p apps/api
```

Exit 0 with no diagnostics.

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-guardcorr15-').Replace('test/approvals.test.ts test/remedies.test.ts', '--no-cache --maxWorkers=1 test/payments/case-execution/execution.test.ts test/payments/recovery/dispatch.test.ts test/payments-confirm.test.ts test/reconciliation.test.ts test/payments/tender/tender.test.ts -t "reopens a failed attempt|denies an unreviewed failed resend|QA checks the linked revision|denies a blocked (settled|failed) refund retry|holds the original key when disputed|resends a verified failed refund|retries an unknown refund|caps maker cancellation"')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

```text
Test Files  5 passed (5)
     Tests  11 passed | 74 skipped (85)
kept sah_test_0f7e99a36c1d for inspection
```

The name filter selected eleven existing regressions across five suites. The 74 other tests were outside this targeted run.

## Contract

The existing `POST /v1/ops/refunds/:refundId/retry` accepts a platform FIN actor, Idempotency-Key and `{"reason":"Synthetic packing review"}`. A successful replacement returns HTTP 201 with `{"refundId":"00000000-0000-4000-8000-000000000211","status":"due"}`. An unreviewed discretionary failure returns HTTP 409 `case_failure_review_required`. Missing binding or a restore fence returns HTTP 503 `case_execution_unavailable` for a new case retry. A revoked Finance actor cannot read a stored receipt.

## Requests to other lanes

- Atlas owns publication, independent review against current main, required CI, `needs-human-signoff` and named approval before integration.
- CX-1 needs a separate authorized ticket to bind the same function as `deps.caseRefundGuard` in API and worker composition roots and fence incompatible workers. Keep the fake sandbox and restore restrictions intact. Verify process-level wiring and the scoped client contract before enabling execution.

## Known gaps

The default application still denies case execution. A held send can exhaust its ordinary job budget or original replay window. Staff should reconcile uncertain outcomes before any further action. A requeue does not extend retention or authorize a new attempt. Testing used isolated fake payments only. No live payment, deployed-worker, full CI or integrated F04 evidence is claimed.

## Next ticket can start

Yes for independent review and CX-1 preparation. Activation remains blocked on separate integration and approval. I submit this local source to Atlas and surrender further engineering authority on this reservation.
