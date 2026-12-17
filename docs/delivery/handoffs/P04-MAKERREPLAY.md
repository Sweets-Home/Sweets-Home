# P04-MAKERREPLAY · Maker command receipt privacy

## Done

Omar, CX-2, P1, `codex/P04-MAKERREPLAY`, base `0265bc156fce75079fe67326ef0e330361ff35a1`. Atlas bound `makerreplay15-01a25dc5` to `/root/replay15`. Requested gpt-6.3-astra with xhigh reasoning for financial privacy. Runtime settings were inherited and unconfirmed.

- Maker replays still validate the command digest and current maker access under the existing locks. The receipt uses its original order, version, operation, statuses and timestamps. Each attempt shows the saved gross order total with a null provider reference. The public refund fields exclude card and credit splits.
- The only additional read checks immutable `return-capture:<attempt id>` links for attempts already successful in the saved receipt. A failed attempt that later succeeds keeps its historical failure. The replay cannot add a newer payment, refund or settlement. It never writes back to `commands`.
- Saved refunds have no reservation ID. The code consumes at most one matching refund per return link by amount and reason. The capture handler supplies `canceled_during_payment`, `retry_window_ended` or `late_or_canceled_capture`. Funded refunds use `maker_canceled`, `customer_delivery_canceled_before_dispatch`, `manual_refund` or `missing_item`. The regression includes a funded cancellation and a late return of the same amount.

## Tests run (commands and results)

Each run used a temporary copy of the integrated harness, an archived staged tree, synthetic data, fake payments, isolated loopback PostGIS 16 and `KEEP_TEST_DB=1`. No sweep. The copied harness ran `node node_modules/typescript/bin/tsc --noEmit -p apps/api` before Vitest. Typechecking exited 0 without diagnostics. Reproduce from the worktree root with these staged changes or the submitted commit.

```powershell
$tree = git write-tree
$base = git rev-parse HEAD
$testFolder = (New-Item -ItemType Directory -Path (Join-Path $env:TEMP ('p04-replay-' + [guid]::NewGuid().ToString('N')))).FullName
$harness = (Get-Content -Raw docs/delivery/qa/plan04-integrated/check.ps1).Replace('git read-tree $Base', "git read-tree $tree").Replace('run test/approvals.test.ts','run test/maker-queue.test.ts --no-cache -t "legacy maker receipt|saved acceptance"')
Set-Content -LiteralPath (Join-Path $testFolder 'check.ps1') -Value $harness -Encoding utf8NoBOM
Copy-Item -LiteralPath docs/delivery/qa/plan04-integrated/journey.mts -Destination $testFolder
Write-Output "Script $testFolder tree $tree"
& (Join-Path $testFolder 'check.ps1') -Base $base -Heads $base -Mode approvals
```

- Red tree `35eaaa725635bee4b23f1b6f0b25d48f4f4bb37a` exited 1. Both legacy cancellation cases exposed 1,620 instead of 2,120, provider references and the 1,620/500 split. The earlier late capture also returned an extra attempt and refund. Acceptance passed. The name filter excluded 26 existing cases.
- Green tree `dfee633dd8ff837de12d15163be5d64f3e02a27b` ran the same harness with the replacement command `node ../../node_modules/vitest/vitest.mjs run test/maker-queue.test.ts test/maker-cancel-recon.test.ts test/mobile-real.test.ts --no-cache`. Exit 0.

```text
Test Files  3 passed (3)
Tests  45 passed (45)
Start at  08:08:54
Duration  84.93s (transform 2.22s, setup 340ms, import 4.12s, tests 76.94s, environment 1ms)
kept sah_test_d89962e1acb5 for inspection
```

I then limited each immutable return link to one matching saved refund. For the final run I used staged tree `a97b5566ec391f4d474561a9d0aa0e3a247f5f95` and the focused command above with `-Heads ccaa34848a9810867c99e29932adc29ebb50b9d4` (P04-PRIVPAY). Only the temporary test tree combined these changes (`a1b0904bffd542d5e554673c1e374928b8987864`). The name filter excluded the same 26 cases. Exit 0. `git diff --cached --check` also exited 0.

```text
Test Files  1 passed (1)
      Tests  3 passed | 26 skipped (29)
   Start at  08:12:41
   Duration  11.22s (transform 1.71s, setup 122ms, import 2.29s, tests 6.19s, environment 0ms)

kept sah_test_942d08be4cbe for inspection
```

## Contract

Existing POST routes under `/v1/orders/:orderId` use the same request body and idempotency key on retry. `accept` returns HTTP 202 with its original operation ID, URL and nested order. `decline`, `start-delivery` and `maker-cancel` return HTTP 200 with the order directly. Replays retain `idempotent-replayed: true` and `cache-control: no-store`.

For a `maker-cancel` request such as `{"expectedVersion":4,"reason":"Oven unavailable","disposition":"waste"}`, the saved payment portion of a replay can read

```json
{"attempts":[{"attemptNo":2,"status":"succeeded","failureCode":null,"providerRef":null,"amountMinor":2120}],"refunds":[{"amountMinor":2120,"reason":"maker_canceled","status":"due","settledAt":null}]}
```

## Requests to other lanes

Atlas to coordinate P04-PRIVPAY for fresh maker receipts, independent QA on the exact PR head and base, and required CI. Recheck the distinct reason sets before introducing any future refund producer.

## Known gaps

The legacy fixtures insert synthetic command snapshots with the old card and credit fields. They use real sandbox retry, cancellation, late return and settlement events. This change only affects replayed maker reads. Fresh payment projection belongs to P04-PRIVPAY. The local runs do not establish integrated acceptance.

## Next ticket can start

Yes for independent QA. Both projections need integration before closing the maker receipt privacy issue.
