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
