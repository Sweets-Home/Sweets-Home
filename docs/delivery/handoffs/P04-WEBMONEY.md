# P04-WEBMONEY · Order credit and maker payouts

## Done

Rami, CX-4, P1. Atlas assigned epoch 1 on `codex/P04-WEBMONEY` at `0265bc156fce75079fe67326ef0e330361ff35a1`. Requested gpt-6.3-astra xhigh for money and session handling. Actual inherited runtime settings were unavailable.

- The buyer opens **Order credit** on a scoped order. The view reads current balances and the order reservation before showing actions. USD input supports Arabic and Western digits and a positive card remainder. Editing the amount or refreshing the allocation resets consent. Reserve and release require separate, explicit confirmation. No action applies credit, starts payment or dispatches automatically.
- The request and original key are saved before sending, scoped to the backend, market, buyer, order and currency in tab storage. A lost response, denial, stale session or inconsistent receipt leaves the selection available for an explicit same-request retry. A verified receipt or a recognized business refusal clears only that selection. Refresh reads current state even after replay. Inaccessible or malformed storage fails closed.
- Receipts display gross refund status, card and credit portions and a card net based only on settled card returns. Canceled mixed orders compare the gross settled sum to the order total before saying the whole payment was returned.
- Makers open **Payouts** from the statement. Their read-only view shows the schedule, minimum, cutoffs, payout runs, eligibility per order, reviews, adjustments, included amounts and transfer history. Processor confirmation, balance return and replacement references stay distinct from bank arrival. The view rejects foreign targets, a different timezone or currency, and Finance-only fields.
- English and draft Arabic use existing panel styles, native controls, isolated identifiers and localized amounts and market times. Test-only reads require the loopback-backed web sandbox with a healthy test or sandbox build and current session. The API enforces the fake provider. No provider, database, external service, stored credential or real account was used.

## Tests run (commands and results)

PowerShell from this worktree. The unmerged dependency was isolated by archiving web sources from the base with only the contracts from #196 `b59476272f01e2b32d4939d20d9887f854afdcdc`. Existing dependencies were linked. No dependency source was changed.

```powershell
$ErrorActionPreference='Stop'
$archive=Join-Path $env:TEMP ('ocp-webmoney15-'+[guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $archive | Out-Null
$bundle=Join-Path $archive source.tar
git archive --format=tar --output=$bundle 0265bc1 apps/web packages/domain packages/i18n tsconfig.base.json package.json
if ($LASTEXITCODE) { throw 'web archive failed' }
tar -xf $bundle -C $archive
if ($LASTEXITCODE) { throw 'web extract failed' }
git archive --format=tar --output=$bundle b594762 packages/contracts
if ($LASTEXITCODE) { throw 'contract archive failed' }
tar -xf $bundle -C $archive
if ($LASTEXITCODE) { throw 'contract extract failed' }
New-Item -ItemType Junction -Path (Join-Path $archive node_modules) -Target (Resolve-Path node_modules).Path | Out-Null
foreach ($where in 'apps/web','packages') {
  $mods=Join-Path $archive "$where/node_modules/@sah"
  New-Item -ItemType Directory -Path $mods -Force | Out-Null
  foreach ($p in 'domain','i18n','contracts') {
    New-Item -ItemType Junction -Path (Join-Path $mods $p) -Target (Join-Path $archive "packages/$p") | Out-Null
  }
}
Write-Output $archive
```

The archive printed `C:\Users\abdul\AppData\Local\Temp\ocp-webmoney15-9c079346232346f4b5d11db966f0d444`. For the initial red run only the test existed under `order-money` and `order.tsx` was unchanged. Each subsequent run reused the same archive and copied the then-current scoped files. These were the setup lines before each check, using the generated archive path in a fresh shell.

```powershell
$archive=Join-Path $env:TEMP 'ocp-webmoney15-9c079346232346f4b5d11db966f0d444'
$folder='apps/web/src/components'
$dest=Join-Path $archive "$folder/order-money"
New-Item -ItemType Directory -Path $dest -Force | Out-Null
Copy-Item -Path "$folder/order-money/*" -Destination $dest
Copy-Item -LiteralPath "$folder/order.tsx" -Destination (Join-Path $archive "$folder/order.tsx")
```

Initial test command and output excerpt

```powershell
Push-Location (Join-Path $archive apps/web)
try {
  $env:DEBUG_PRINT_LIMIT=500
  node ../../node_modules/vitest/vitest.mjs run --no-cache src/components/order-money
  $code=$LASTEXITCODE
} finally { Pop-Location }
exit $code
```

```text
TestingLibraryElementError: Unable to find role="button" and name "Order credit"\nTest Files  1 failed (1)\nTests  12 failed (12)\nStart at  07:29:36\nDuration  14.23s (transform 905ms, setup 409ms, import 1.72s, tests 10.21s, environment 1.62s)
```

After the first implementation, 11 passed and 1 failed. Adding `-t "opens buyer credit"` to that Vitest command confirmed the checkbox was still checked after a fast reserve response. Further tests exposed a late response clearing an earlier buyer's pending selection. The storage-denial probe switched from an ineffective global prototype spy to a directly denied storage stub. After resetting consent and binding completions to the mounted client, the same focused command passed 17 tests.

Initial full suite used the command below without setting `NODE_OPTIONS`. Node 26.15.0 supplied no usable native localStorage, so the existing Stripe mock teardown hit `TypeError: Cannot read properties of undefined (reading 'clear')` at `stripe-payments.test.tsx:132`. This reported 43 failed, 255 passed and 18 errors. With the documented P04-WEB jsdom storage setting, that revision passed 298/298 in 22 files. No existing tests were modified.

Further focused runs with the same jsdom setting first reproduced two premature full-refund messages (2 failed, 19 passed), then passed 21/21 after comparing gross returns to gross total. A final race probe exposed a stale retry button after a background order revision (1 failed, 21 passed). A fresh credit read follows the latest revision after submission.

Final focused run

```powershell
$env:NODE_OPTIONS='--no-experimental-webstorage'
Push-Location (Join-Path $archive apps/web)
try {
  $env:DEBUG_PRINT_LIMIT=500
  node ../../node_modules/vitest/vitest.mjs run --no-cache src/components/order-money
  $code=$LASTEXITCODE
} finally { Pop-Location }
exit $code
```

```text
Test Files  1 passed (1)\nTests  22 passed (22)\nStart at  07:41:39\nDuration  6.48s (transform 1.19s, setup 595ms, import 1.88s, tests 1.37s, environment 2.33s)
```

Final full suite

```powershell
$env:NODE_OPTIONS='--no-experimental-webstorage'
Push-Location (Join-Path $archive apps/web)
try {
  $env:DEBUG_PRINT_LIMIT=500
  node ../../node_modules/vitest/vitest.mjs run --no-cache --maxWorkers=2
  $code=$LASTEXITCODE
} finally { Pop-Location }
exit $code
```

```text
Test Files  22 passed (22)\nTests  303 passed (303)\nStart at  07:41:51\nDuration  55.96s (transform 2.77s, setup 12.08s, import 18.23s, tests 18.65s, environment 53.96s)
```

Final web typecheck

```powershell
Push-Location (Join-Path $archive apps/web)
try {
  node ../../node_modules/typescript/bin/tsc --noEmit --incremental false -p tsconfig.json
  $code=$LASTEXITCODE
} finally { Pop-Location }
exit $code
```

Exit 0 with no diagnostics.

## Contract

No API changes. These are #195 and #194 calls through #196 typed methods. Synthetic fixture IDs below use `id(n) = '00000000-0000-4000-8000-' + String(n).padStart(12, '0')`.

- `GET /v1/credit/balance` and `GET /v1/orders/{id(921)}/credit` use query `marketId=id(101)&currency=USD`. Sample balance is 1,000 issued, 500 held, 0 spent and 500 available, all in cents. The order projection echoes the target and returns a nullable reservation. For a $21.20 order the reserved example has ID `id(922)`, 500 credit, 1,620 card and 0 returned. Applied, partially restored and restored states come from this same lookup.
- `POST /v1/orders/{id(921)}/credit/reserve` uses `{ marketId: id(101), currency: 'USD', tender: 'mixed', amountMinor: 500 }`. A sample receipt is `{ kind: 'reserve', id: id(922), reservationId: id(922), amountMinor: 500, cashDueMinor: 1620 }`.
- `POST /v1/orders/{id(921)}/credit/release` uses `{ marketId: id(101), currency: 'USD', reservationId: id(922) }`. A sample receipt is `{ kind: 'release', id: id(924), reservationId: id(922), amountMinor: 500, cashDueMinor: 2120 }`. Both writes send their own required `Idempotency-Key`. A retry uses the saved key and body. Finance application is outside this buyer view.
- `GET /v1/maker/payouts` derives identity from the session. The client checks `makerId=id(501)` and `marketId=id(101)`. The complete sample is `fixturePayoutDesk().maker` with zero available, a below-minimum reason, one 1,680-cent batch, a failed attempt with a returned balance and a confirmed replacement. Arrival dates stay null.

## Requests to other lanes

Atlas must land #196 before publication, review the new combined tree and arrange independent QA against the current head and base. Keep existing sign-off controls. Verify reserve, release, separate Finance application, mixed returns and statement history against an integrated synthetic environment. No live configuration or rollout is authorized.

## Known gaps

Evidence here covers React and jsdom with typed synthetic responses and TypeScript. No integrated browser, live backend, provider or bank verification is claimed. Replay recovery lasts while the original tab's session storage survives. Current balances and the order lookup are separate server reads. The server rechecks availability and eligibility. Existing contracts outside these paths still expose generic charge helpers, so other consumers need to distinguish gross refunds from card returns.

## Next ticket can start

No publication or integration before #196 lands. The coordinator can prepare independent validation using the isolated combined tree.

## Epoch 2 · Maker receipt privacy

### Done

Atlas rebound Rami at epoch 2 on `7c3b18dd8739f24329f9e8524bd1bd340f702651` after independent QA found the buyer's payment amount in a maker receipt. The maker presentation now uses gross order and refund amounts even if an older API returns the buyer's card attempt or split. Real sandbox maker details and the shared order-list charge row show payment status alone. The maker queue still shows the gross sale. Each refund keeps its gross amount and settlement state. Canceled orders compare gross amounts before declaring the refund complete. The local fixture's existing capture and remainder messages use gross amounts only.

### Tests run (commands and results)

The same isolated archive setup above used the new branch head as its baseline. The only changed setup lines were

```powershell
$archive=Join-Path $env:TEMP ('ocp-webpriv15-'+[guid]::NewGuid().ToString('N'))
git archive --format=tar --output=$bundle 7c3b18d apps/web packages/domain packages/i18n tsconfig.base.json package.json
```

Archive output was `C:\Users\abdul\AppData\Local\Temp\ocp-webpriv15-eb7e69a3c3cd4967857d8b37f8967d5d`. The contract archive stayed at #196 `b594762`. Each subsequent command reused the copy block above with this archive name. jsdom used the same Node storage flag. Tests adapted the independent QA reproduction to assert privacy in both languages before and after any refund, on account switch, queue, direct buyer-history access and canceled orders.

The exact test and typecheck command blocks were the same as **Final focused run**, **Final full suite** and **Final web typecheck** above. The focused block first ran with the four new tests before the source change.

```text
AssertionError: expected 'ReceiptTotal\u2068$21.20\u2069Charged…' not to contain '\u2068$16.20\u2069'
Test Files  1 failed (1)
Tests  4 failed | 22 passed (26)
Start at  07:53:52
Duration  6.19s (transform 1.36s, setup 507ms, import 1.87s, tests 1.95s, environment 1.52s)

Test Files  1 passed (1)
Tests  26 passed (26)
Start at  07:54:39
Duration  7.73s (transform 1.79s, setup 390ms, import 2.34s, tests 2.47s, environment 2.13s)

Test Files  22 passed (22)
Tests  307 passed (307)
Start at  07:55:03
Duration  37.09s (transform 3.09s, setup 5.92s, import 12.38s, tests 16.93s, environment 30.65s)
```

Typecheck exited 0 without diagnostics. No original test was deleted or weakened.

### Contract

No wire change. The synthetic $21.20 order fixture contains a $16.20 payment attempt and a $17.40 gross settled refund. The maker sees a payment status, $21.20 gross total and $17.40 gross refund. The private funding allocation stays on the buyer side.

### Requests to other lanes

Server-side filtering remains necessary. Verify gross-only maker attempts and gross-only refund rows at the API and retest with this client against the integrated head. The coordinator separately reported a successful Chromium 159 buyer reserve and Arabic release flow with distinct listings. This worker did not run that browser check.

### Known gaps

These are presentation tests on the archived dependency. They cannot establish wire privacy for a server still returning tender details.

### Next ticket can start

Independent review can proceed. Keep the original #196 landing condition and publication controls.

## Epoch 3 · Integrated contracts

### Done

Atlas rebound Rami under `trioweb-01a25dc5` after #196 landed. The previously staged web commit `dc93016d6e151aef96bcb298d0a846d7947cf55d` merged pinned main `bb5bb67d8d80a999a541e225cb8e302acc882242` without conflicts or amendments. Local merge `9b57420be8ead282cfc41f160733041e63f70b8e` has exactly those parents in that order and tree `8e0aefb46b9ea56e86c9751fec054d4d20d63c41`, matching Git's predicted tree. The follow-up commit changes this handoff only.

The web, domain and i18n source trees match the epoch 2 candidate byte for byte. The contracts tree is `9d4865af15c0842d0199b2a05d308d0c0e7a160b`, exactly the tree from `b594762`. Relative to the older virtual combination of `dc93016` and `b594762`, the new merge additionally carries main's API, API tests, two handoffs and worker runbook changes. Relative to the pinned main, only `order.tsx`, the five `order-money` files and this handoff differ.

### Tests run (commands and results)

```powershell
git merge-tree --write-tree HEAD origin/main
git merge --no-ff --no-edit origin/main
git log -1 --format="%H %P %T"
git diff --exit-code dc93016d6e151aef96bcb298d0a846d7947cf55d HEAD -- apps/web packages/domain packages/i18n
git diff --exit-code b594762 HEAD -- packages/contracts
git diff --name-only bb5bb67d8d80a999a541e225cb8e302acc882242 HEAD
git diff --check bb5bb67d8d80a999a541e225cb8e302acc882242 HEAD
```

The first command returned `8e0aefb46b9ea56e86c9751fec054d4d20d63c41`. Merge used the ort strategy. Both tree comparisons and the whitespace check exited 0 without diagnostics. The seven changed files are the scoped paths described above.

A fresh archive of the exact merge used no additional source overlay.

```powershell
$ErrorActionPreference='Stop'
$work=Join-Path $env:TEMP 'ocp-trioweb-01a25dc5'
if (Test-Path $work) { throw 'temp path occupied' }
New-Item -ItemType Directory -Path $work | Out-Null
git archive --format=tar --output=$work/source.tar 9b57420be8ead282cfc41f160733041e63f70b8e apps/web packages/domain packages/i18n packages/contracts tsconfig.base.json package.json
if ($LASTEXITCODE) { throw 'source archive' }
tar -xf $work/source.tar -C $work
if ($LASTEXITCODE) { throw 'source unpack' }
New-Item -ItemType Junction -Path "$work/node_modules" -Target (Resolve-Path node_modules).Path | Out-Null
foreach($directory in 'apps/web','packages'){
  $mods=Join-Path $work "$directory/node_modules/@sah"
  New-Item -ItemType Directory -Path $mods -Force | Out-Null
  foreach($p in 'domain','i18n','contracts'){
    New-Item -ItemType Junction -Path "$mods/$p" -Target "$work/packages/$p" | Out-Null
  }
}
$env:NODE_OPTIONS='--no-experimental-webstorage'
Push-Location "$work/apps/web"
try {
  node ../../node_modules/vitest/vitest.mjs run --no-cache src/components/order-money
  if ($LASTEXITCODE) {throw 'focused tests failed'}
  node ../../node_modules/typescript/bin/tsc --noEmit --incremental false -p tsconfig.json
  if ($LASTEXITCODE) {throw 'typecheck failed'}
  Write-Output 'tsc exit 0'
} finally { Pop-Location }
```

```text
Test Files  1 passed (1)
Tests  26 passed (26)
Start at  15:06:18
Duration  69.68s (transform 13.67s, setup 7.71s, import 21.54s, tests 7.81s, environment 29.97s)
tsc exit 0
```

### Contract

Unchanged. This branch now includes the integrated #196 typed client and its dependencies.

### Requests to other lanes

Atlas should obtain independent QA against the current head and base and preserve any required sign-off. Check server-side maker privacy during integration.

### Known gaps

Epoch 3 repeated the focused web suite and typecheck only. Full web evidence above used the matching web and contracts sources before merging main. No browser or backend run was performed by this worker in epoch 3.

### Next ticket can start

Yes for independent review. The #196 prerequisite is satisfied. Publication and integration remain with the coordinator.

## Epoch 4 · Delivery-only returns

### Done

Atlas rebound Rami under `triowfix-01a25dc5` to address #212 review `6359473124` at `935ea12e3cbbbe7370c565e2fb3d62c92aeabe6b`. Compared the confirmed delivery policy in `apps/api/src/modules/orders/delivery.ts` with mobile revision `9403712`. No API or mobile changes.

A customer canceling before dispatch receives the delivery fee back. The web detail and list rows now check the gross settled returns and any unsettled obligation. Pending cases show the amount after settled refunds. Once the fee is returned the receipt explains the retained products and service fee and shows the amount retained. A full reversal remains distinct.

The buyer's original and net card amounts stay separately labeled when the successful capture is smaller than the order total, even when the response omits split fields. Maker views show gross results. A maker projection on a buyer-facing row cannot display tender details. A mismatched buyer deep link stops before any credit lookup. English and Arabic tests cover both audiences, direct links, order lists and the maker queue.

### Tests run (commands and results)

PowerShell from this ticket checkout, disposable archive of `935ea12`. Used the epoch 3 archive procedure with these paths and the unmodified reviewer probe. SHA-256 was `14FD4E9FC61621B9389C408AB9F8029BA255DA5327D672F1DD5182DB35B737B9`.

```powershell
$proof = "$env:TEMP/ocp-trioclient-01a25dc5/web/apps/web/src/components/order-money/trioclient.test.tsx"
$work=Join-Path $env:TEMP 'ocp-triowfix-01a25dc5'
$folder='apps/web/src/components'
$dest=Join-Path $work "$folder/order-money"
$env:NODE_OPTIONS='--no-experimental-webstorage'
$env:DEBUG_PRINT_LIMIT='350'
$ErrorActionPreference='Stop'
if(Test-Path $work){ throw 'occupied temp path' }
New-Item -ItemType Directory -Path $work | Out-Null
git archive --format=tar --output=$work/web.tar 935ea12e3cbbbe7370c565e2fb3d62c92aeabe6b apps/web packages/domain packages/i18n packages/contracts tsconfig.base.json package.json
if ($LASTEXITCODE) { throw 'web archive' }
tar -xf $work/web.tar -C $work
if ($LASTEXITCODE) { throw 'web unpack' }
New-Item -ItemType Junction -Path "$work/node_modules" -Target (Resolve-Path node_modules).Path | Out-Null
foreach($directory in 'apps/web','packages'){
  $mods=Join-Path $work "$directory/node_modules/@sah"
  New-Item -ItemType Directory -Path $mods -Force | Out-Null
  foreach($p in 'domain','i18n','contracts'){
    New-Item -ItemType Junction -Path "$mods/$p" -Target "$work/packages/$p" | Out-Null
  }
}
Copy-Item -LiteralPath $proof -Destination $dest
Get-FileHash -LiteralPath $proof | Select-Object -ExpandProperty Hash
Push-Location "$work/apps/web"
try {
  node ../../node_modules/vitest/vitest.mjs run --no-cache --maxWorkers=1 src/components/order-money/trioclient.test.tsx
  $code=$LASTEXITCODE
} finally { Pop-Location }
exit $code
```

Before the correction both buyer checks failed and both maker checks passed. The $5 card case claimed a full payment refund. The $3 card case claimed the refund was still pending. With the new regression matrix and original proof the first combined run reported 36 failed and 32 passed. The correction passed all 68. Two further projection and deep-link checks brought the focused total to 70.

For the following checks, repeated the variable assignments above in fresh shells. The review probe was included in the focused run only. Each rerun copied current scoped files into the temporary archive.

```powershell
Copy-Item -Path "$folder/order-money/*" -Destination $dest
Copy-Item -LiteralPath "$folder/order.tsx" -Destination (Join-Path $work "$folder/order.tsx")
Push-Location "$work/apps/web"
try {
  node ../../node_modules/vitest/vitest.mjs run --no-cache --maxWorkers=1 src/components/order-money
  $code=$LASTEXITCODE
} finally { Pop-Location }
exit $code
```

```text
Test Files  2 passed (2)
Tests  70 passed (70)
Start at  15:35:38
Duration  6.59s (transform 1.13s, setup 462ms, import 1.91s, tests 1.74s, environment 2.04s)
```

```powershell
Move-Item -LiteralPath (Join-Path $dest 'trioclient.test.tsx') -Destination (Join-Path $work 'trioclient-final.test.tsx')
Copy-Item -Path "$folder/order-money/*" -Destination $dest
Copy-Item -LiteralPath "$folder/order.tsx" -Destination (Join-Path $work "$folder/order.tsx")
Push-Location "$work/apps/web"
try {
  node ../../node_modules/vitest/vitest.mjs run --no-cache --maxWorkers=2
  if ($LASTEXITCODE) {throw 'web suite failed'}
  node ../../node_modules/typescript/bin/tsc --noEmit --incremental false -p tsconfig.json
  $code=$LASTEXITCODE
  Write-Output "tsc exit $code"
} finally { Pop-Location }
exit $code
```

```text
Test Files  22 passed (22)
Tests  347 passed (347)
Start at  15:35:52
Duration  32.56s (transform 2.84s, setup 5.41s, import 11.73s, tests 15.67s, environment 25.77s)
tsc exit 0
```

### Contract

No transport change. The synthetic canceled order has 2,000 product cents, 120 service cents and 500 delivery cents. With cancellation reason `customer_delivery_cancel_before_dispatch`, a settled 500-cent delivery refund leaves 2,120 gross cents. Successful card captures of 300, 500 and 800 cents leave card nets of 0, 0 and 300 cents respectively. For a 300-cent settled card return and 200-cent outstanding credit return, the gross remaining amount is still 2,320 cents.

### Requests to other lanes

Atlas should obtain a fresh independent verdict against the submitted head and current main, preserving rule 6 and CI checks. Verify the integrated maker projection and delivery workflow separately.

### Known gaps

This correction used typed synthetic data and jsdom. No browser, database, provider, deployment or integrated acceptance run was performed here. The generic order title in the buyer list remains owned by the shared checkout presenter. Its adjacent payment row supplies the fee settlement and retained amount.

### Next ticket can start

Yes for independent review. Publication remains with Atlas.
