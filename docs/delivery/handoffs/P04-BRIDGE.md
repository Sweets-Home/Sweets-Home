# P04-BRIDGE · Scheduled payout execution and settlement

## Done

Implemented the internal R20 sandbox integration on `3f877ef28033008fb67755f908a078c27e63bf27`. Migration 023 adds immutable fake destination observations, scheduler bindings, settlement groups and per-payable lines. No backfill, worker registration, route, role change or live activation.

* At scheduling, the service checks current Finance authority and atomically reserves the exact authorized recovery claim if requested. A bound reservation cannot be collected or released by a separate import ahead of verified payment. A low-level standalone batch binds on first use through this adapter.
* At queue and dispatch, the adapter locks the scheduler scope, sale orders, captures and payables before rechecking the sealed items, maker and currency, capture proof, verified handoff, eligibility window, continuous provider funding, current destination, holds, reconciliation exceptions, disputes, outstanding claims and original adjustments. The execution scope includes a digest of ordered items, linked captures, amounts and offset. Changes block sending.
* Both worker and manual reconciliation check current original receipts and replay the paid report under the execution lock. The provider payment, canonical REC journals, recovery claim receipt and settlement rows commit together. A deferred database check verifies a complete batch, references, currency, net amount and offset. New holds or destination changes after sending do not hide an actual payment.
* One shared fake provider reference covers the batch. Each original payable has a distinct allocation reference and exactly one `payout-paid:<payable UUID>` key. Proceeds include the original missing-item journal once. The authorized recovery offset is assigned in sealed payable order, using `liability:payout_offset` for the in-transaction deduction and collection. Only the net cash portion credits processor clearing. The existing `recovered:<claim ID>` journal clears that liability and the older receivable. The group's amount is provider cash. REC proof and the settlement lines retain offset shares separately.

## Tests run (commands and results)

PowerShell from the repository root. Each invocation adapts the existing test harness in memory. Fresh loopback-only PostGIS 16, fake payments, synthetic accounts, `KEEP_TEST_DB=1`, no sweep. Each harness stops only its own container.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','test/payments/bridge/').Replace('ocp-gw-', 'ocp-bridge-')
& ([scriptblock]::Create($script))
```

First run before implementation, exit 1.

```text
Error: Cannot find module '../../../src/modules/ledger/execution/bridge' imported from C:/Users/abdul/.codex/worktrees/p04-bridge15/Sweets-Home/apps/api/test/payments/bridge/settlement.test.ts
 Test Files  1 failed (1)
      Tests  no tests
kept sah_test_e18846e31113 for inspection
```

Same command after the initial implementation, exit 0.

```text
 Test Files  1 passed (1)
      Tests  6 passed (6)
   Start at  01:52:21
   Duration  25.00s (transform 2.03s, setup 168ms, import 3.13s, tests 18.34s, environment 0ms)
kept sah_test_a89651236451 for inspection
```

Additional regression before binding the claim at schedule time, exit 1.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','test/payments/bridge/ -t "F5 locks|canonical journal|actual payment evidence|adjusted sale"').Replace('ocp-gw-', 'ocp-bridge-')
& ([scriptblock]::Create($script))
```

```text
AssertionError: promise resolved "{ created: true, …(1) }" instead of rejecting
 Test Files  1 failed (1)
      Tests  1 failed | 3 passed | 5 skipped (9)
kept sah_test_002f3e968685 for inspection
```

The early collection succeeded before queueing. Moving the binding into the scheduler transaction closed this gap.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','test/payments/bridge/ test/payments/execution/ test/payments/payouts/ test/payments/recovery/ test/payments/payout-retry.test.ts test/payments/partial-refunds/ test/ledger.test.ts').Replace('ocp-gw-', 'ocp-bridge-')
& ([scriptblock]::Create($script))
```

Exit 0 after binding at schedule time.

```text
 Test Files  9 passed (9)
      Tests  97 passed (97)
   Start at  01:55:14
   Duration  267.19s (transform 3.15s, setup 1.30s, import 12.08s, tests 245.31s, environment 1ms)
kept sah_test_49774a3fd074 for inspection
```

The broader run started before the additional test of a bridge-paid original sale followed by a later refund. Final focused run with that additional case follows.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','test/payments/bridge/').Replace('ocp-gw-', 'ocp-bridge-final-')
& ([scriptblock]::Create($script))
```

Exit 0.

```text
 Test Files  1 passed (1)
      Tests  10 passed (10)
   Start at  01:56:15
   Duration  47.28s (transform 2.86s, setup 209ms, import 4.39s, tests 37.20s, environment 0ms)
kept sah_test_629ead4dcf2b for inspection
```

```powershell
node node_modules/typescript/bin/tsc --noEmit -p apps/api/tsconfig.json
git diff --cached --check
```

Both exited 0. The real PostgreSQL contention test observes `pg_blocking_pids` while another session holds the maker's scheduler lock. Concurrent queue and settlement calls exercise the same reservation and one group payment. F2 pays $33.20 on the adjusted sale with $1.80 tax still payable, sharing one $53.20 group with a second $20 sale. F5 sends $11.60 from $20 and collects $8.40 once. F7 retains the failed $41.60 attempt and pays only the replacement.

### Review 6346197740 on #188

Both reviewer cases failed against `d9a61d2a504cce276131f0cb1c611f14a8cc3f84` with only the two supplied tests appended. The first left a paid $11.60 payout unresolved when the original offset scheduler's Finance grant expired. The second sealed a disputed $41.60 sale alongside an eligible $20 sale.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','--no-cache test/payments/bridge/ -t QA').Replace('ocp-gw-', 'ocp-bridgefix-')
& ([scriptblock]::Create($script))
```

Exit 1 with the following output excerpts.

```text
QA worker result [ { status: 'ready', last_error: 'missing_grant' } ] [ { count: 0 } ]
QA disputed batch 6160 [ { count: 2 } ]
Error: missing_grant
Error: Payout source held or unavailable
 Test Files  1 failed (1)
      Tests  2 failed | 10 skipped (12)
   Start at  02:17:16
   Duration  23.29s (transform 2.13s, setup 194ms, import 3.25s, tests 11.90s, environment 0ms)
kept sah_test_c494867889c5 for inspection
```

The composed scheduler locks capture rows after the sale locks and checks each sale against the provider account, journal, dispute, maker debit and unsettled refund evidence also checked before dispatch. A preexisting dispute now leaves its sale unallocated and held. Standalone scheduling retains its existing pending missing-item adjustment behavior. Dispatch still requires the original offset scheduler to be authorized and the debt to be available. After verified payment the settlement transaction uses the current reconciler’s authority. Recovery replays the reserved claim and matches the amount, batch and payment evidence before collecting once.

The review probes now assert the job result, journal counts, held sale and residual liability. Additional cases cover expiry before dispatch and a newly authorized manual reconciler after the worker's original grant expires.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','--no-file-parallelism --no-cache test/payments/bridge/ test/payments/payouts/batches.test.ts').Replace('ocp-gw-', 'ocp-bridgefix-')
& ([scriptblock]::Create($script))
```

The first combined run exited 1. The review cases and all bridge tests passed, but the standalone preview lost its 91-cent journaled cancellation cost while the associated refund was pending.

```text
 FAIL  test/payments/payouts/batches.test.ts > earned payable allocation in PostgreSQL > carries signed maker cancellation costs until an eligible batch clears the configured minimum
-   "availableMinor": -91,
+   "availableMinor": 0,
 Test Files  1 failed | 1 passed (2)
      Tests  1 failed | 32 passed (33)
   Start at  02:22:01
   Duration  128.86s (transform 3.19s, setup 358ms, import 5.80s, tests 118.33s, environment 0ms)
kept sah_test_a01f66da0423 for inspection
```

The standalone preview now retains journaled adjustment behavior for pending refunds. The account-bound scheduler and dispatch still block every unsettled refund. Repeating the same combined command exited 0.

```text
 Test Files  2 passed (2)
      Tests  33 passed (33)
   Start at  02:24:47
   Duration  109.89s (transform 2.29s, setup 342ms, import 4.48s, tests 99.33s, environment 0ms)
kept sah_test_7d3ca9fb0347 for inspection
```

```powershell
node node_modules/typescript/bin/tsc --noEmit -p apps/api/tsconfig.json
git diff --cached --check
```

Both exited 0 with no output. The combined runs used the fake provider and a fresh loopback-only PostgreSQL database with `KEEP_TEST_DB=1`. No global handler or live provider was enabled.

### Review 6346544188 on #188

Both supplied tests failed on `a01ed5439312871ba40042ca3d00d93d274e84f1` before source changes. I appended the two test bodies to the existing bridge fixture and ran them separately.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','--no-cache --no-file-parallelism test/payments/bridge/ -t "QA net-zero|QA unsupported"').Replace('ocp-gw-', 'ocp-bridgeadj-')
& ([scriptblock]::Create($script))
```

Exit 1 with the following output excerpts.

```text
QA-netzero 2000 [
  { amount_minor: -840 },
  { amount_minor: 840 },
  { amount_minor: 2000 }
]
QA-cancel 1909 [ { amount_minor: -91 }, { amount_minor: 2000 } ]
Error: No positive payable after adjustments
Error: Unsupported payout adjustment
 Test Files  1 failed (1)
      Tests  2 failed | 14 skipped (16)
   Start at  02:46:37
   Duration  14.45s (transform 2.81s, setup 157ms, import 3.91s, tests 7.16s, environment 0ms)
kept sah_test_48e4436b6bf3 for inspection
```

The account-bound preview checks the same journal, remedy and settled reservation as dispatch. It computes net proceeds per sale before checking the minimum, reserving an offset or writing any immutable membership. A settled $8.40 missing-item reversal and the $8.40 payable remain linked by order outside the payment group. The unrelated $20 sale dispatches and settles once. A 91-cent cancellation debit remains on the ledger and appears in `reviewAdjustments` with `requiresReview: true`. The bridge returns null with no schedule, binding or recovery reservation. The standalone preview still computes $19.09.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','--no-cache --no-file-parallelism test/payments/bridge/ test/payments/payouts/batches.test.ts').Replace('ocp-gw-', 'ocp-bridgeadj-')
& ([scriptblock]::Create($script))
```

Exit 0 in one isolated PostgreSQL instance with fake payments and `KEEP_TEST_DB=1`.

```text
 Test Files  2 passed (2)
      Tests  36 passed (36)
   Start at  02:49:21
   Duration  121.30s (transform 3.10s, setup 434ms, import 5.33s, tests 111.39s, environment 0ms)
kept sah_test_67beb29b5b29 for inspection
```

```powershell
node node_modules/typescript/bin/tsc --noEmit -p apps/api/tsconfig.json
git diff --cached --check
```

Both exited 0 without output. This run used the local PR branch. Current main `16913afa81a4941d7e2077ca2363ba8e4f22e331` includes separate wiring that needs independent integration validation.

### Review 6346762505 on #188

The supplied two-session test failed on `a89da536ff4166238084450a6d78192e21aa8afe` with just the new test appended. The transaction held a valid queue grant while the offset scheduler's market FIN grant expired during the blocked event insert.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','--no-cache --no-file-parallelism test/payments/bridge/ -t "QA retains offset"').Replace('ocp-gw-', 'ocp-bridgegrant-')
& ([scriptblock]::Create($script))
```

Exit 1 with the following output excerpts.

```text
QA before wait 2026-12-16T14:05:00.001Z
QA after wait 2026-12-16T14:05:01.001Z 1160 [ { kind: 'sent', recorded_at: 2026-12-16T14:05:00.001Z } ]
AssertionError: expected { instruction: { …(14) }, …(2) } to be undefined
 Test Files  1 failed (1)
      Tests  1 failed | 17 skipped (18)
   Start at  03:05:42
   Duration  11.68s (transform 4.22s, setup 145ms, import 5.29s, tests 3.17s, environment 0ms)
kept sah_test_c84fbd416392 for inspection
```

Before changing the source I also tested expiry during job insertion and ran the event-insert case with the command grant expiring first.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','--no-cache --no-file-parallelism test/payments/bridge/ -t "QA retains offset|rolls back an enqueued job"').Replace('ocp-gw-', 'ocp-bridgegrant-')
& ([scriptblock]::Create($script))
```

Exit 1. The original command grant protection passed. The offset scheduler cases failed.

```text
AssertionError: expected { instruction: { …(14) }, …(2) } to be undefined
AssertionError: expected null to match object { message: 'Payout authority expired' }
 Test Files  1 failed (1)
      Tests  2 failed | 1 passed | 17 skipped (20)
   Start at  03:07:45
   Duration  16.24s (transform 2.53s, setup 167ms, import 3.63s, tests 8.08s, environment 0ms)
kept sah_test_aedb4461758a for inspection
```

Each queue or pre-send transaction locks and selects the offset scheduler's current Finance grant before reading further evidence. Only its expiry travels with the in-memory batch. The provider instruction, immutable scope and replay identity stay unchanged. The earlier deadline of the scheduler and command grants applies through the destination, binding, execution and grant locks. Queue checks it on replay and after the final grant check following enqueue. Dispatch checks it after the marker insert and final lease query. Expiry during either blocked insert rolls back the transaction.

The fake checks the deadline again immediately after commit before acceptance. If expiry occurs during commit itself, a committed marker without a receipt remains uncertain and follows the existing lookup-only path. Verified post-send receipts still use the authorized reconciler. These checks do not enable a live transfer.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','--no-cache --no-file-parallelism test/payments/bridge/ test/payments/execution/').Replace('ocp-gw-', 'ocp-bridgegrant-')
& ([scriptblock]::Create($script))
```

Exit 0 using one loopback-only PostgreSQL instance, the fake provider and `KEEP_TEST_DB=1`.

```text
 Test Files  2 passed (2)
      Tests  39 passed (39)
   Start at  03:09:02
   Duration  119.73s (transform 1.73s, setup 208ms, import 2.99s, tests 110.56s, environment 0ms)
kept sah_test_234cf75d1eeb for inspection
```

```powershell
node node_modules/typescript/bin/tsc --noEmit -p apps/api/tsconfig.json
git diff --cached --check
```

Both exited 0 with no output. This focused run was on the local PR branch. Fresh independent review must use the actual current main and PR head.

## Contract

Internal TypeScript in `modules/ledger/execution/bridge`. No HTTP contract. A trusted fake-provider observer calls `recordPayoutDestination(tx, scope, { provider: 'fake', environment: 'test', account, reference, destination, verified, observedAt })`. The reference is stable and the destination is an opaque test identifier. Never bind this API or the fake's report method to client input.

* Compose `sandboxBatchPayouts(deps, fake)` with the worker's sandbox dependencies and an account-matched `FakePayoutProvider`. Supply the authenticated Finance person separately. The service and REC share the server-owned clock.
* Trusted Finance callers can pass the server's provider account to `inspectPayout(tx, scope, runDate, clock, account)` inside the same locking transaction. Check `requiresReview` before interpreting any available total. The `reviewAdjustments` list includes the source IDs and signed amounts. A fully reversed sale has reason `no_proceeds`. Omitting the account preserves the standalone scheduler's preview.
* `schedule(personId, { makerId, marketId, currency }, runDate, offset?)` returns the existing schedule result or null. An offset includes a REC capture scope, claim ID, refund ID, authorization reference and amount. The original REC authorization must already exist. Repeating a reservation with different terms fails.
* `queue(personId, { allocationId: batchId, attemptId, replaces: null })` returns the original operation key. Replacements name the prior UUID. The existing `hold`, `read`, `reconcile` and `handlers` APIs remain available. Use the composed service consistently for both dispatch and reconciliation. A ready job, send marker or known return alone posts no payment.

## Requests to other lanes

Atlas should obtain fresh independent QA and required CI. Keep `needs-human-signoff` and require named engineering approval. CX-1 must add `payout.send` to the optional fenced worker exclusion list before global registration. Finance and client owners should distinguish allocated sale proceeds, authorized offset, provider payment and independently matched bank arrival. The recorded time is the fake provider report observation time.

## Known gaps

Only earned positive sale proceeds with supported journal-backed, settled pre-payout missing-item adjustments can flow. A verified full reversal needs no send. Standalone cancellation costs, unmatched or unsupported corrections, negative sale proceeds, incomplete evidence, inconsistent captures and post-send source conflicts require Finance review. The existing downstream receivable calculation supports its original whole-line corrections. The synthetic adapter does not decide real recourse, subscription policy, eligibility exceptions, stale-command recovery, first payout or provider capabilities. Bank matching and live readiness remain separate. No F04 or A-case acceptance claim.

## Next ticket can start

Yes for independent validation and separately admitted integration. Keep live activation and global job registration disabled.
