# P04-EXEC · Durable sandbox payout execution

## Done

Plan 04 R20.03 on integrated P04-F7, base `691e3b80f85cade8851ce04056e3ca020cd51c64`. Migration 021 stores the sealed batch scope, approved commands and append-only, ordered evidence. A command reserves one UUID and one position in its replacement chain across all workers. The first attempt has a null predecessor. One global unique index prevents crediting the same balance return twice.

The handler locks the allocation, reads committed evidence after the wait and calls `replayPayout` before appending. It checks the active job claim, original FIN grant, current source, destination and holds at the fake dispatch boundary. A committed send marker means the attempt might have left the worker. Every subsequent pass looks up the original operation key. Only verified provider evidence can settle or restore funds. The $41.60 fixture covers both orderings of failure and return across the execution and F7 suites, an independently released pair of holds and one linked replacement.

## Tests run (commands and results)

From the repository root in PowerShell. Each test run adapts the existing harness in memory, using a new loopback-only PostGIS 16 container, synthetic fixtures, fake payments, `KEEP_TEST_DB=1` and no sweep. The harness stops its own container.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','test/payments/execution/').Replace('ocp-gw-', 'ocp-exec-')
& ([scriptblock]::Create($script))
```

First run, exit 1 before implementation.

```text
Error: Cannot find module '../../../src/modules/ledger/execution' imported from C:/Users/abdul/.codex/worktrees/p04-exec14/Sweets-Home/apps/api/test/payments/execution/execution.test.ts
 Test Files  1 failed (1)
      Tests  no tests
kept sah_test_b128141080b9 for inspection
```

Same command after implementation, exit 1. The synthetic revocation omitted the actor and reason required by migration 003. Filled in both fields and added a separate unknown-outcome restart regression.

```text
error: new row for relation "role_grants" violates check constraint "role_grants_check3"
 Test Files  1 failed (1)
      Tests  1 failed | 7 passed (8)
kept sah_test_2ebff0c2500f for inspection
```

Initial regression run, exit 0.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','test/payments/execution/ test/payments/payout-retry.test.ts test/ledger.test.ts').Replace('ocp-gw-', 'ocp-exec-')
& ([scriptblock]::Create($script))
```

```text
 Test Files  3 passed (3)
      Tests  26 passed (26)
   Start at  20:48:56
   Duration  32.01s (transform 1.39s, setup 315ms, import 2.78s, tests 25.60s, environment 0ms)
kept sah_test_3f43110148c5 for inspection
```

```powershell
node node_modules/typescript/bin/tsc --noEmit -p apps/api/tsconfig.json
```

Exit 0 with no output, both before and after the fixture correction. The nine execution tests include competing sessions with an observed PostgreSQL lock wait, restart with and without provider memory, conflict rollback, stale lease, changed source and independent allocation progress.

### Independent review correction

For [review 6343034820](https://github.com/Sweets-Home/Sweets-Home/pull/183#pullrequestreview-6343034820) merged scheduler base `6ece6cc78d409244bb94a9bc4efd32e824b8979f` with `git merge --no-edit origin/main`. The clean merge produced `2f021b4d3d41f302a6000eaca8d0cc175692bdd4`. The following tests exercised the reviewed implementation before any source fix.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','test/payments/execution/ -t "release grant|replacement evidence"').Replace('ocp-gw-', 'ocp-exfix-')
& ([scriptblock]::Create($script))
```

Exit 1. The expired release persisted and the fake accepted a replacement for each of the conflicting, missing, partial and preflight-change scenarios.

```text
AssertionError: expected 'committed' to be 'rejected' // Object.is equality
AssertionError: expected { instruction: { …(14) }, …(2) } to be undefined
 Test Files  1 failed (1)
      Tests  5 failed | 9 skipped (14)
kept sah_test_1fb954bb260f for inspection
```

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','test/payments/execution/ -t "changed replacement evidence|duplicate replacement evidence"').Replace('ocp-gw-', 'ocp-exfix-')
& ([scriptblock]::Create($script))
```

Exit 1. A late paid report arrived while a PostgreSQL SHARE lock blocked the replacement marker. The exact replay test passed.

```text
AssertionError: expected [ { …(5) }, { …(5) } ] to have a length of 1 but got 2
 Test Files  1 failed (1)
      Tests  1 failed | 1 passed | 14 skipped (16)
kept sah_test_b6e72969df62 for inspection
```

The write transaction now rechecks the exact Finance grant after a hold or release event and after enqueue. The expiry case verifies a concurrent grant cannot replace the original and a subsequent authorized release succeeds. The worker reads each original key again, compares the full provider history against durable facts, and checks the fake's local receipt for change after preflight, after lock waits and immediately before acceptance. A conflict or missing evidence prevents that replacement and leaves other allocations independent. The check is specific to the in-memory fake.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','test/payments/execution/ test/payments/payout-retry.test.ts test/payments/payouts/ test/ledger.test.ts').Replace('ocp-gw-', 'ocp-exfix-')
& ([scriptblock]::Create($script))
```

Exit 0, including all 16 execution cases, integrated scheduler tests, F7 replay and ledger tests.

```text
 Test Files  5 passed (5)
      Tests  55 passed (55)
   Start at  21:10:25
   Duration  79.98s (transform 1.78s, setup 608ms, import 3.95s, tests 71.34s, environment 1ms)
kept sah_test_4bc91881f1dd for inspection
```

```powershell
node node_modules/typescript/bin/tsc --noEmit -p apps/api/tsconfig.json
git diff --cached --check
```

Both exited 0.

### Manual reconciliation authority

[Independent review 6343192257](https://github.com/Sweets-Home/Sweets-Home/pull/183#pullrequestreview-6343192257) confirmed the previous fixes and identified a separate R23.01 expiry race in manual reconciliation. The following command reproduced it on `6d12d555c8f6d0980b6ffd196e5365a0666569cf`.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','test/payments/execution/ -t "manual reconciliation|queue grant"').Replace('ocp-gw-', 'ocp-ex3-')
& ([scriptblock]::Create($script))
```

Exit 1. A second PostgreSQL session held a SHARE lock on the evidence table. The test observed blocking with `pg_blocking_pids`, advanced the clock to the reviewer's exact grant expiry and released the lock. The paid event committed. A separate test also returned paid when a successor grant became active during the fake receipt lookup. The independent enqueue expiry regression passed.

```text
AssertionError: expected 'committed' to be 'rejected' // Object.is equality
AssertionError: promise resolved "{ …(5) }" instead of rejecting
 Test Files  1 failed (1)
      Tests  2 failed | 1 passed | 16 skipped (19)
kept sah_test_4cb6c0291635 for inspection
```

Manual reconciliation now retains the initial FIN grant ID and expiry across both transactions. It checks the same authority again after all inserts, before returning a financial result. The tests assert that the failed write leaves only the original sent event, a fresh authorized call can reconcile the same receipt, and the leased job can reconcile independently without another send.

The other manual writes already lock and recheck the exact grant after their final writes. The new queue test blocks the jobs table and verifies both the command and job roll back at exact expiry. The hold and release path uses one shared append and grant check, covered by the earlier two-session release regression. A read or duplicate queue command makes no intervening write after its final authority check.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','test/payments/execution/ test/payments/payout-retry.test.ts test/payments/payouts/ test/ledger.test.ts').Replace('ocp-gw-', 'ocp-ex3-')
& ([scriptblock]::Create($script))
```

Exit 0 after the correction. All 19 execution tests passed along with F7, scheduler and ledger coverage.

```text
 Test Files  5 passed (5)
      Tests  58 passed (58)
   Start at  21:20:54
   Duration  172.06s (transform 4.86s, setup 781ms, import 9.51s, tests 157.37s, environment 1ms)
kept sah_test_3af71be78d5c for inspection
```

```powershell
node node_modules/typescript/bin/tsc --noEmit -p apps/api/tsconfig.json
git diff --cached --check
```

Both exited 0.

## Contract

No HTTP or global worker registration. Internal `sandboxPayouts(deps, lockBatch, fake)` requires an explicit `FakePayoutProvider` matching the test payment account. The application supplies the authenticated FIN person to `queue`, `hold`, `read` and `reconcile`. Call `queue(personId, { allocationId, attemptId, replaces: null })` with canonical UUIDs for an initial attempt. It returns `payout.send:<attemptId>`. Replacement commands specify the failed attempt UUID in `replaces`. An identical command returns its existing key. Provider events come only from an exact fake receipt lookup. The fake's `report` method is fixture setup and must never accept request data.

## Requests to other lanes

- CX-3 and the scheduler integrator should implement `LockBatch(tx, allocationId)` against the merged #177 scheduler. In the supplied transaction lock all scheduler and eligibility sources in the scheduler's order, then read current evidence. Return `allocationId = payout_batches.id`, `amountMinor = net_minor`, maker, market, currency, run time, a deterministic SHA-256 hex digest of sealed ordered items and offsets, verified opaque destination, a current eligibility result including funding and authorization, and all independent holds reduced to `held`. Reject missing or uncertain evidence. Test the real scheduler binding under concurrent hold and eligibility changes.
- CX-1 should include `payout.send` in `EXTERNAL_EFFECT_JOB_KINDS` before registering any handler so the optional `runDueJobs(..., { fenced: true })` also excludes this kind. The restore configuration already restricts claims to local kinds and the handler independently checks the restore fence. Keep registration disabled until integrated tests and approvals.
- Settlement integration must share one `fake_payout:<attemptId>` reference across the paid batch, preserve a distinct allocation reference per payable and reuse REC's `payout-paid:<payable UUID>` journal identity. Allocate offsets and adjustments against the batch total before posting. No journals or payables change here.
- Independent QA and named human engineering approval under `needs-human-signoff` remain required. No acceptance claim.

## Known gaps

Only the execution side of the adapter is present. Tests supply synthetic batches and an independent in-memory fake provider. A crash after the marker and before acceptance remains uncertain. No blind replay, automatic replacement, dead-job recovery, cancellation of a stale queued command, actual bank receipt or live activation. Reconcile ambiguous attempts by the existing key. An authorized operations workflow is still needed to review permanently blocked commands, unresolved evidence and exhausted jobs.

## Next ticket can start

Yes for independent QA. Scheduler integration can proceed after its dependency and execution are available together. No payout activation.
