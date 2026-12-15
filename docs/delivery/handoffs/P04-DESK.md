## Done

P04-DESK, CX-3, R20.01–03 and R22.02 on `16913afa81a4941d7e2077ca2363ba8e4f22e331`. Zain, branch `codex/P04-DESK`, reservation `desk15-01a25dc5`, epoch 1, session `/root/desk15`. P1 financial integrity. Requested gpt-6.3-astra / xhigh. Runtime confirmation unavailable.

- The maker sees only their own payout statement. Market Finance can inspect the same statement with private safeguard history and balance return references. The existing earnings endpoint remains unchanged. The new routes run only against the unfenced synthetic provider.
- The statement reads scheduler evidence, replays immutable execution events and retains order, item, adjustment, batch, attempt and replacement links. An unsent reservation has no provider reference. A paid import needs matching evidence, group, account and journal. A journal alone blocks a new hold and flags reconciliation. No bank arrival is inferred from a provider status.
- Finance records explicit versioned terms per maker, market and currency through the existing scheduler. A future transition suppresses a superseded run projection. No defaults or live policy choices.
- Finance can document imminent financial risk against one unsent payable. Migration 026 links each immutable staff action to its grant and scheduler version or signal. Recheck the order, payable, execution and paid evidence after acquiring their locks. An independent named founder with active platform OWN can inspect and release exactly that hold. The maker, buyer and original actor cannot release it. The review deadline never auto-releases money.
- Commands use scoped idempotency and recheck the signing grant after receipt writes and on replay. Protected staff reads verify the same authority after waits. In-app notices keep private risk evidence separate from maker updates.

### Review correction on #191

Epoch 2, reservation `deskfix15-01a25dc5`, same session and paths. Normal `git merge --no-edit a22affde26dded98e7accd0b74a57489d31f1700` advanced the base to #191 at local merge `1f6b45cf6a8982b6df227d169b9ba9ab50f550fd`. The maker-cancellation regression exercises two holds on the same sale, the original Finance actor, unauthorized staff, the independent founder, a replay, a fresh duplicate and the immutable release audit. Reversing a payable no longer strands its earlier safeguard. It still rejects new holds on reversed payables and blocks changes after a recorded send or paid import. Closing a hold cannot restore the payable.

### Account-aware statements on the integrated bridge

Epoch 3, reservation `deskfinal15-01a25dc5`, same session and paths. The normal merge `git merge --no-edit fb76183a5c4cb873c742fe45f6dd49371c7ea565` at `bc755800ec35c898cb0becbef1e381fb4be4984f` includes #188, #193 and #195. It supplies the reviewed scheduler interface. The desk now passes the active fake provider account into `inspectLockedPayout` and uses the scheduler's available amount and review decision. It no longer calculates its own adjustments or advertises unsupported sales. The implementation matches the isolated candidate below. A fourth regression opens a second synthetic account against the same sale and checks both viewers.

## Tests run (commands and results)

PowerShell from the ticket worktree root. The local root dependency junction points to an older worktree. The two ignored workspace links below select this worktree's packages without editing shared dependencies. Omit this setup on a normal installation.

```powershell
New-Item -ItemType Directory apps/api/node_modules/@sah
foreach ($pkg in 'domain','contracts') {
  New-Item -ItemType Junction -Path "apps/api/node_modules/@sah/$pkg" -Target (Resolve-Path "packages/$pkg")
}
```

Each database invocation used the checked-in harness in memory. The harness starts its own cached PostGIS 16 container with `--pull=never`, a dynamic loopback port, `APP_ENV=test`, `PAYMENT_PROVIDER=fake` and `KEEP_TEST_DB=1`. It stops that container in `finally`. No sweep. The desk's execution test only writes synthetic evidence through the store. The retained execution regression suite uses its existing in-process fake.

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-desk15-').Replace('test/approvals.test.ts test/remedies.test.ts', 'test/payments/desk')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

```text
Before routes
Tests  2 failed (2)
Tests  4 failed (4)
Expected 404 to be 401. Expected a 201 cycle receipt, received 404. No command wait observed.

After initial implementation
Test Files  1 passed (1)
Tests  4 passed (4)

After adding four regressions
Test Files  1 failed (1)
Tests  2 failed | 6 passed (8)
```

The read revocation and concurrent paid-import tests passed. The remaining two exposed a projected run after a planned transition and a hold ID in the maker notification key. The statement now returns the next version, suppressing a superseded projection. The notice now uses a digest. The final command had no test-name filters.

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-desk15-').Replace('test/approvals.test.ts test/remedies.test.ts', 'test/payments/desk test/payments/payouts test/payments/payout-retry.test.ts test/payments/execution test/ledger.test.ts')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

```text
Test Files  6 passed (6)
Tests  66 passed (66)
Duration  166.39s (transform 2.42s, setup 659ms, import 5.52s, tests 154.53s, environment 1ms)
kept sah_test_89c40b9ebda1 for inspection
exit 0
```

```powershell
node node_modules/typescript/bin/tsc --noEmit -p apps/api
git diff --cached --check
```

Both exited 0.

### Review correction tests

The same local harness ran from each respective root. The command below shows the source regression before the correction. Substitute the exact argument strings listed below for the remaining runs.

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-deskfix15-').Replace('test/approvals.test.ts test/remedies.test.ts', 'test/payments/desk -t "closes an outstanding safeguard"')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

```text
test/payments/desk -t "closes an outstanding safeguard"
AssertionError: expected 409 to be 200
Tests  1 failed | 8 skipped (9)
kept sah_test_2d7b8cbe18e7 for inspection

test/payments/desk test/ledger.test.ts
Test Files  2 passed (2)
Tests  21 passed (21)
kept sah_test_a2220366747b for inspection

node node_modules/typescript/bin/tsc --noEmit -p apps/api
exit 0
```

### Prior isolated candidate against #188

[Independent review 6346976172](https://github.com/Sweets-Home/Sweets-Home/pull/194#pullrequestreview-6346976172) requires matching the provider account and settlement evidence. The unmerged bridge supplies the sixth parameter of `inspectLockedPayout`. The isolated patch passes the configured fake account to that function and consumes its lines, available amount and review gate. No duplicate calculation of payable and adjustment totals. An unsupported cancellation cost sends the schedule to Finance review. Both views then show zero available for that schedule, retaining the other earned line and its review action.

Created a temporary archive of the merge above with the changed API files from `40f81d57555596f54d02b808851d768da0952e73`. The following commands describe the overlay in a new empty directory. The four independent probes came unchanged from the reviewer archive. Package links selected the archived domain and contracts. The initial archive typecheck found a missing web-client dependency. Including `apps/web/src` in the archive supplied that dependency without changing any project code.

```powershell
$bridge='40f81d57555596f54d02b808851d768da0952e73'
git archive --format=tar --output="$work/current.tar" 1f6b45c apps/api apps/web/src packages/domain packages/contracts docs/delivery/qa/m1-gw13/test.ps1 tsconfig.base.json package.json
tar -xf "$work/current.tar" -C $work
$changes=git diff --name-only "a22affd...$bridge" -- apps/api
git archive --format=tar --output="$work/bridge.tar" $bridge -- $changes
tar -xf "$work/bridge.tar" -C $work
Copy-Item -Path "$env:TEMP/ocp-payoutqa15-01a25dc5/both/apps/api/test/payments/desk/*-qa.test.ts" -Destination "$work/apps/api/test/payments/desk"
```

```text
test/payments/desk/bridge-qa.test.ts test/payments/desk/case-qa.test.ts test/payments/desk/mixed-qa.test.ts test/payments/desk/zero-qa.test.ts
Test Files  2 failed | 2 passed (4)
Tests  2 failed | 2 passed (4)
QA mixed 1680 1680
QA zero 0 available await_run
kept sah_test_8e188a589f1c for inspection
```

The final archive adds the corrected desk source and its cancellation test, plus the account-aware candidate and three new regressions. The reviewer probes exercise a held fake send and release, a private maker-debit case, mixed tender and fully refunded proceeds. The candidate tests check both viewers before and after refund settlement, unsupported cancellation costs and a real synthetic mixed purchase.

```text
test/payments/desk
Test Files  5 passed (5)
Tests  16 passed (16)
kept sah_test_cec358c28d2b for inspection
node node_modules/typescript/bin/tsc --noEmit -p apps/api
exit 0
git apply --check "$work/desk-account-preview.patch"
exit 0
```

Verified that applying the patch to fresh copies of the corrected source reproduces both tested files after normalizing Windows line endings.

### Current source on integrated main

Verified the candidate SHA-256 `3670683d17f8221a7cf275439f20c9870f72e62cd6f78ae4f5939e057add2e30`. Applied the test file first, then added the second-account regression. Each database run used the same local harness, with this invocation for the first three tests.

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-deskfinal15-').Replace('test/approvals.test.ts test/remedies.test.ts', 'test/payments/desk -t "keeps unresolved|unsupported cancellation|excludes a mixed"')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

```text
test/payments/desk -t "keeps unresolved|unsupported cancellation|excludes a mixed"
Tests  3 failed | 9 skipped (12)
kept sah_test_d9dd8ce29e50 for inspection

test/payments/desk -t "uses the active provider account"
Tests  1 failed | 12 skipped (13)
kept sah_test_279e4b51fa88 for inspection
```

The pending refund showed an available line. An unsupported cancellation cost showed 1589 available. Mixed tender and a mismatched provider account each showed 1680. All four should require review. Only the two reproduction commands used name filters.

Applied the implementation and compared it to the archived candidate after normalizing line endings. To repeat the combined check, extract the current source into a fresh directory and copy the four independent probes alongside its tests. The tested archive used the merge above plus byte-checked copies of the corrected statement and desk test. The same local workspace links selected its packages.

```powershell
git archive --format=tar --output="$final/current.tar" HEAD apps/api apps/web/src packages/domain packages/contracts docs/delivery/qa/m1-gw13/test.ps1 tsconfig.base.json package.json
tar -xf "$final/current.tar" -C $final
Copy-Item -Path "$env:TEMP/ocp-payoutqa15-01a25dc5/both/apps/api/test/payments/desk/*-qa.test.ts" -Destination "$final/apps/api/test/payments/desk"
Set-Location -LiteralPath $final
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-deskfinal15-').Replace('test/approvals.test.ts test/remedies.test.ts', 'test/payments/desk')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

```text
Test Files  5 passed (5)
Tests  17 passed (17)
Duration  144.57s (transform 2.91s, setup 643ms, import 7.34s, tests 127.11s, environment 1ms)
kept sah_test_ca4b61a187b8 for inspection
exit 0
```

All 13 tracked desk cases and four unchanged reviewer probes passed. The probes covered mixed tender, net-zero proceeds, private case isolation and an independently reviewed hold blocking a queued fake payment until release. To run only the tracked cases, run the same harness from the worktree root with `test/payments/desk`. Typecheck and staged whitespace checks ran directly from that root.

```powershell
node node_modules/typescript/bin/tsc --noEmit -p apps/api
git diff --cached --check
```

Both exited 0. Protected CI and independent review of the published revision remain separate.

## Contract

All endpoints require authentication. All POST requests require an Idempotency-Key header, use strict request bodies and return a receipt. Repeating the same request under the same key and active signer returns its receipt. Reusing that key for another payload conflicts. A fresh key cannot reuse an existing cycle version, the same evidence on that payable or a released hold.

- `GET /v1/maker/payouts` uses the authenticated maker.
- The staff base is `/v1/ops/markets/:marketId/makers/:makerId/payouts`. GET on that base requires current FIN for the named market or a global FIN grant. The server derives currency and timezone. A scoped founder review does not give general Finance access.
- The following example shows part of a maker response. Fields for estimated and confirmed bank arrival are explicitly nullable. A line amount is the order payable. Use the batch net only once across all its items, adjustments and offsets. The statement's availableMinor follows the authenticated provider account and unclaimed scheduler sources. When the schedule requires Finance review, this amount is zero and eligible lines retain their individual state with nextAction set to finance_review. Returned money stays attached to the failed batch for Finance review.

```json
{
  "currency": "USD",
  "availableMinor": 0,
  "nextRun": null,
  "lines": [{
    "payableId": "00000000-0000-4000-8000-000000000901",
    "orderId": "00000000-0000-4000-8000-000000000902",
    "amountMinor": 1680,
    "state": "held",
    "reason": "financial_hold",
    "nextAction": "review_hold",
    "reviewAt": "2026-12-16T10:00:00.000Z",
    "eligibleAt": "2026-12-09T15:10:00.000Z",
    "providerRef": null,
    "batchId": null,
    "expectedBankArrivalAt": null,
    "actualBankArrivalAt": null
  }],
  "batches": [],
  "adjustments": []
}
```

The full response includes maker and market IDs, timezone, current and next cycle, schedule reason and run window when known. Batches include run date, cutoff, scheduled and run instants, version, net and offset minor units, ordered items, provider reference, status, reason, next action and attempts. Each attempt identifies its predecessor and whether the balance returned. Only Finance gets the return reference and the safeguards list. Failed payments awaiting confirmed return show `verify_return`. Confirmed returns without a verified destination show `verify_destination`.

FIN can POST to `/cycles` beneath the staff base. Use a future effective timestamp no later than the first cutoff. Example request for a fresh synthetic world follows.

```json
{"version":"basic-v1","plan":"basic","cadence":"fortnightly","effectiveAt":"2026-12-08T05:00:00.000Z","anchor":"2026-12-16","cutoffDaysBefore":0,"cutoffTime":"00:00","runTime":"09:00","minimumMinor":1}
```

HTTP 201 returns `{"actionId":"00000000-0000-4000-8000-000000000903","version":"basic-v1"}`.

FIN can POST to `/safeguards` beneath the same base. Supply an external evidence reference and a private reason. Never enter credentials.

```json
{"payableId":"00000000-0000-4000-8000-000000000901","risk":"imminent_financial_risk","evidenceRef":"00000000-0000-4000-8000-000000000904","reason":"Synthetic account discrepancy","reviewAt":"2026-12-16T10:00:00.000Z"}
```

HTTP 201 returns `{"actionId":"00000000-0000-4000-8000-000000000905","holdId":"00000000-0000-4000-8000-000000000905"}`. An eligible independent named founder can GET `/safeguards/:holdId` to see the documented risk, payable, actor, review time and any release. POST `{"reason":"Independent verification completed"}` to `/safeguards/:holdId/release` as that reviewer. HTTP 200 returns `{"actionId":"00000000-0000-4000-8000-000000000906","holdId":"00000000-0000-4000-8000-000000000905"}`.

## Requests to other lanes

Atlas should request independent exact-head/current-base QA, protected CI and named rule 6 approval under `needs-human-signoff`. Independent QA should repeat the current-account, refund and mixed-tender checks, plus the held fake send and release through the integrated bridge. CX-4 owns typed contracts and clients. Finance should investigate ambiguous statuses and unresolved returns, validate private evidence and route overdue or unstaffed founder reviews.

## Known gaps

Synthetic scope only. No client bank changes, scheduling job, dispatch, retry, provider calls from the desk, bank authentication, or live activation. A reviewer assesses the referenced risk evidence outside this API. No automated investigation, deadline escalation job or new authority. An existing sealed batch cannot be split by this desk. A targeted hold can pause that indivisible batch while separate batches and unclaimed unrelated payables continue. Actual seller bank evidence, market terms, funding, recourse, first-run and minimum approvals remain separate. No F04 or A-case acceptance claimed.

## Next ticket can start

Yes for independent review against the current base and separate client work. No payout activation. Atlas owns publication and integration.
