# P04-PAYWORK · Sandbox payout worker

## Done

CX-1, Zain, `/root/guardf` on `codex/P04-PAYWORK`. Atlas bound `paywork15-01a25dc5-owner` epoch 1 at `05ee49a97f12e5c58486278df2c841b39f88c772` from `fb76183a5c4cb873c742fe45f6dd49371c7ea565`. The requested model was `gpt-6.3-astra` with `xhigh` reasoning for financial integrity. Runtime confirmation was unavailable. This P1 integration follows Plan 04 step 4, P04-WIRE and #188.

- The shared registry now routes `payout.send` to the existing `sandboxBatchPayouts` handler. Both the standalone and embedded workers already use that registry. The adapter checks the fake sandbox configuration before loading provider modules and requires an actual `FakePaymentProvider`. A restore adapter can also advertise a fake test account and is refused.
- Each runtime gets a private account-matched `FakePayoutProvider` on first use. The registry retains only the bound handler in a weak map. Polls using the same dependency object can observe earlier receipts. A different runtime with the same account has no access to those receipts. The original command, lease, order, holds, destination, authority, dispatch marker and evidence checks belong to #188 and remain intact.
- The worker accepts only an explicitly queued Finance command. There is no scheduler trigger, automatic approval, paid report, report injection endpoint, client change, refund activation or live integration. A sent marker alone leaves the payable earned.

## Tests run (commands and results)

Used the existing loopback-only PostGIS 16-3.4 harness with a new database and container for each test run. The fake provider, owned Vitest database and `KEEP_TEST_DB=1` stayed in effect. Each container was stopped by the harness. No sweep ran. The ignored API links resolve local workspace packages without modifying the shared root dependency junction.

```powershell
New-Item -ItemType Directory -Path apps/api/node_modules/@sah | Out-Null
foreach($pkg in 'domain','contracts','i18n'){ New-Item -ItemType Junction -Path apps/api/node_modules/@sah/$pkg -Target (Resolve-Path packages/$pkg) | Select-Object Name,Target }
```

Before and after registration, I ran

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-paywork15-').Replace('test/approvals.test.ts test/remedies.test.ts', '--no-cache test/platform/payout-worker')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

```text
Test Files  1 failed (1)
     Tests  5 failed (5)
kept sah_test_3a4de2e3cb84 for inspection

Test Files  1 passed (1)
     Tests  5 passed (5)
kept sah_test_e3e060c86ca4 for inspection
```

All initial failures showed `no handler registered for job kind payout.send`. The real worker loop then sent one $41.60 instruction and only looked up its receipt on the next poll. A lost reply left one sent marker. A separate Node process checked the same database ownership marker and observed `Payout requires reconciliation`. The original runtime still observed `Payout awaiting confirmation`. Neither process inferred payment. An expired lease before dispatch left no marker, so a new owner could send once. An unbacked job failed with `Missing payout command`.

The final fence test calls the registered handler directly for an incompatible runtime. This checks fail-closed behavior even for a job claimed before a configuration change. The restore and optional claim fences use the real queue. After this test refinement, API TypeScript exited 0 and I ran the focused and retained regressions.

```powershell
node node_modules/typescript/bin/tsc --noEmit -p apps/api
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-paywork15-').Replace('test/approvals.test.ts test/remedies.test.ts', '--no-cache test/platform/payout-worker test/platform/plan04/wiring.test.ts test/payments/execution/execution.test.ts test/resilience.test.ts -t "registered sandbox payout worker|leases the registered deadline|leaves a due payout|fences stale leases|keeps an unknown provider outcome|uses the configured fence|rechecks live source"')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

```text
Test Files  4 passed (4)
     Tests  11 passed | 22 skipped (33)
  Start at  05:42:30
  Duration  81.26s (transform 4.70s, setup 641ms, import 9.92s, tests 60.78s, environment 4ms)
kept sah_test_667f2c79aa19 for inspection
```

The Vitest filter selected worker, hold, restart, lease and fence checks. I also checked the fenced startup paths.

```powershell
Push-Location apps/api
try {
  node --import tsx --test --test-concurrency=1 --test-name-pattern='RESTORE_FENCE selects|fenced dependency construction|a fenced API' test/platform/resilience.node.ts test/platform/sandbox-controls.node.ts
  $code=$LASTEXITCODE
} finally { Pop-Location }
exit $code
```

```text
tests 3
pass 1
fail 2
ERR_UNSUPPORTED_ESM_URL_SCHEME ... Received protocol 'c:'
The input was expected to not match the regular expression /payment-factory|fake-provider|stripe/. Input: './stripe-routes'
```

These additional checks exited 1 on Node 26.15.0 for Windows. I reproduced both errors on a clean archive of the unchanged base `fb76183a5c4cb873c742fe45f6dd49371c7ea565` using the same dependency links. The first child program passes a Windows path to an ESM import. The second rejects an existing route registration by name. Neither original test was modified. I added a separate check that resolves module URLs and checks for payment adapters, the Stripe SDK, the payout fake and bridge while building both the registry and API under the restore fence.

```powershell
Push-Location apps/api
try {
  node --import tsx --test test/platform/payout-worker/fence.node.ts
  $code=$LASTEXITCODE
} finally { Pop-Location }
exit $code
```

```text
✔ restore startup loads the payout job registry without loading the adapters or bridge (2249.8333ms)
tests 1
pass 1
fail 0
```

## Contract

No HTTP changes. The existing internal `queue(personId, { allocationId, attemptId, replaces: null })` command returns `payout.send:<attemptId>` and creates a job with payload `{ attemptId }`. The worker checks the stored authenticated command and live lease. No external service is contacted.

## Requests to other lanes

- Atlas owns publication, independent review on the current head and base, CI, `needs-human-signoff` and named approval.
- CX-1 owns the separate P04-PAYCLAIM change. The queue in this base can still claim a payout under a Stripe configuration and consume an attempt before the handler refuses it. Exclude payout jobs during claim for incompatible environments while preserving ordinary payments and both existing fences.
- CX-1 should investigate the two existing standalone startup failures above in a separate scope. The new focused check does not close them.
- Finance needs a separate review workflow for uncertain outcomes and exhausted attempts. Retain the original operation key and obtain independently verified evidence before treating a transfer as paid.

## Known gaps

Receipts are local to one dependency object and disappear on process restart. A committed marker without a matching receipt requires reconciliation. The worker never fabricates evidence or reissues that send. An unconfirmed job can still exhaust its existing retry budget. This change supplies no payment proof, bank confirmation, live readiness, integrated F04 acceptance or full CI result.

## Next ticket can start

Yes for independent QA and separate claim filtering. Further payout workflow integration requires the applicable checks and approval. I submit this local result to Atlas and surrender engineering authority on this reservation.
