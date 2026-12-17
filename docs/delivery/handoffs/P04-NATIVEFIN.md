# P04-NATIVEFIN · Order credit and maker payouts on mobile

## Done

Noor, CL-1, P1, `/root/guardcorr`, epoch 1 on `codex/P04-NATIVEFIN`. Atlas bound `nativefin15-01a25dc5-owner` at `318c00b3e42ff714912d2a72db3fcecb15a417ad`. Requested `gpt-6.3-astra` with `xhigh` reasoning for payment identity and recovery. Runtime confirmation was unavailable.

Atlas bound the same implementer and branch for epoch 2 under `trionative-01a25dc5-owner` at `54a3d64c341326297f2b944d9278e3ae736d00e9`. The requested model and reasoning were unchanged and unconfirmed. Merge `2bada0c6a51c27490fa828cbc316ad1180cae6b4` integrates main after #196. The mobile source and tests are unchanged from the original local commit.

For epoch 3 Atlas bound the same implementer and branch under `trionfix-01a25dc5-owner` at `976be98b515f3d08673e5484a0085dc84e222b5a`, with the same requested model and reasoning and no runtime confirmation. This correction addresses #214 review 6359478015. A customer cancellation before departure now compares the settled return to the delivery fee. When the full $5 fee settles on a $26.20 order, the buyer and maker see $21.20 retained regardless of the card contribution. During settlement both see the amount after completed refunds. Buyers can distinguish a full return to the card from a full order refund. Maker receipts and maker projections opened through buyer links omit the funding details.

English and Arabic buyer order details offer an optional local sandbox credit panel. The buyer enters a partial USD amount, reviews the remaining card amount and explicitly requests a reservation or releases a held reservation. A release can resume the full card payment. No credit is applied by the app. Requests persist before dispatch under the sandbox origin, buyer, market, maker and order. An ambiguous response leaves the original key and body available for an explicit retry, including after reopening. A changed account or order invalidates the old screen. Maker projections suppress buyer controls even through a buyer deep link.

The buyer receipt retains refund status and amount alongside each card and credit allocation. Only settled card amounts reduce the displayed card charge. A full card return with outstanding credit still shows the order refund as pending. Maker receipts show customer payment status and aggregate refunds. The original or remaining card amount would disclose buyer credit by subtraction and is omitted on maker views and maker projections.

The maker statement retains existing earnings and case navigation. A separate read checks maker ownership before fetching the typed payout statement. It shows eligibility, payout schedule, hold reasons and next steps, adjustments, batches, failed attempts, returned balances and linked replacements. Provider status and bank arrival have separate labels. Neither arrival estimate nor actual arrival is supplied by this contract.

## Tests run (commands and results)

### Epoch 3 delivery cancellation

Windows, Node 24.22.1, synthetic responses, offline. I used the epoch 1 archive and package junction layout with #214 head `bc2782876bf71133a99965b3d96f23906bb94bf8`. I added 36 bilingual regressions for customers, makers and maker projections on buyer links. These cover $3, $5 and $8 contributions with a settled $5 delivery refund, a pending fee, a partially settled fee and a genuine full return after maker cancellation. The four independent QA cases in `trioclient.test.tsx` ran from an unchanged temporary copy outside the repository. The copy and original had SHA-256 `C69EC8EFA13081B92776B865F46746512BDE6FCAB80106EF7BCD8E69371ECB04`.

I ran the first Jest command in the archive's `apps/mobile` directory with only the new tests overlaid. I added the corrected `OrderDetail.tsx` before the second Jest command and typecheck.

```powershell
$env:NODE_OPTIONS='--max-old-space-size=1024'
$env:EXPO_OFFLINE='1'
$env:EXPO_NO_TELEMETRY='1'
$env:EXPO_NO_DOTENV='1'
node ../../node_modules/jest/bin/jest.js --runInBand --no-cache --no-color --runTestsByPath __tests__/order-money.test.tsx __tests__/trioclient.test.tsx
node ../../node_modules/jest/bin/jest.js --runInBand --no-cache --no-color --runTestsByPath __tests__/order-money.test.tsx __tests__/trioclient.test.tsx __tests__/delivery-copy.test.tsx __tests__/refund-polling.test.tsx __tests__/maker.test.tsx __tests__/orders.test.tsx __tests__/support.test.tsx
node ../../node_modules/typescript/bin/tsc --noEmit --incremental false -p tsconfig.json
```

```text
Before the correction, exit 1 including all four independent QA failures
Test Suites: 2 failed, 2 total
Tests:       34 failed, 34 passed, 68 total
Time:        20.087 s

After the correction, exit 0
Test Suites: 7 passed, 7 total
Tests:       135 passed, 135 total
Snapshots:   0 total
Time:        26.002 s

TypeScript exit 0, no diagnostics
```

The full cold run below predates this change. I ran only the seven affected suites for epoch 3.

### Epoch 2 integration

I checked the pinned branch, clean worktree and both merge parents, then compared the integrated source with the exact candidate Atlas tested. The mobile app, all three local packages, root manifest, lockfile and base TypeScript configuration match byte for byte. The earlier focused tests and typecheck used these same mobile and package files.

```powershell
git merge --no-ff --no-edit origin/main
git show -s --format="%H %P %T" HEAD
git diff --exit-code fca1eebd7367633d0c01bb25871410314c6f7b2b HEAD -- apps/mobile packages/contracts packages/domain packages/i18n package.json package-lock.json tsconfig.base.json
git diff --exit-code b59476272f01e2b32d4939d20d9887f854afdcdc HEAD -- packages/contracts packages/domain packages/i18n package.json package-lock.json tsconfig.base.json
git diff --exit-code 1ae487b3cd3579edc9898be4c72ef077220905fa HEAD -- apps/mobile
git diff --check bb5bb67d8d80a999a541e225cb8e302acc882242 HEAD
```

```text
Merge made by the 'ort' strategy.
2bada0c6a51c27490fa828cbc316ad1180cae6b4 1ae487b3cd3579edc9898be4c72ef077220905fa bb5bb67d8d80a999a541e225cb8e302acc882242 658e6c0bb4d007f60b16ed957ab26f1c633741ae
All four diff checks exited 0 with no output.
```

Atlas reported the following cold Windows Jest run in a separate archive of candidate tree `fca1eebd7367633d0c01bb25871410314c6f7b2b`, from `apps/mobile`. I verified the inputs above and reused that run for this integration.

```powershell
$env:EXPO_NO_DOTENV='1'
$env:EXPO_OFFLINE='1'
$env:EXPO_NO_TELEMETRY='1'
node ../../node_modules/jest/bin/jest.js --runInBand --no-cache --no-color
```

```text
Test Suites: 26 passed, 26 total
Tests:       295 passed, 295 total
Time:        88.198 s
```

### Epoch 1 implementation

Windows, Node 24.22.1, one offline Jest process at a time, synthetic HTTP responses through the actual contract client and mocked native services. Used a temporary archive of approved #196 `b59476272f01e2b32d4939d20d9887f854afdcdc` based on `0265bc156fce75079fe67326ef0e330361ff35a1`. Mobile source matches that base before overlay. Only the two screens, new source folder and test were overlaid. Local package junctions resolved the archived contracts, domain and i18n. Existing dependencies stayed unchanged.

```powershell
$ErrorActionPreference='Stop'
$env:PATH="$env:USERPROFILE/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin;$env:PATH"
$env:NODE_OPTIONS='--max-old-space-size=1024'
$env:EXPO_OFFLINE='1'
$env:EXPO_NO_TELEMETRY='1'
$archive=Join-Path $env:TEMP 'ocp-nativefin15-01a25dc5'
New-Item -ItemType Directory -Path $archive | Out-Null
git archive b594762 --format=tar -o "$archive/mobile.tar" -- tsconfig.base.json package.json package-lock.json apps/mobile packages/domain packages/contracts packages/i18n
if($LASTEXITCODE){throw 'archive failure'}
tar -xf "$archive/mobile.tar" -C $archive
if($LASTEXITCODE){throw 'extract failure'}
New-Item -ItemType Junction -Path "$archive/node_modules" -Target (Get-Item node_modules).Target | Out-Null
foreach ($where in 'apps/mobile','packages') {
  $mods=Join-Path $archive "$where/node_modules/@sah"
  New-Item -ItemType Directory -Path $mods | Out-Null
  foreach ($p in 'domain','i18n','contracts') {
    New-Item -ItemType Junction -Path "$mods/$p" -Target "$archive/packages/$p" | Out-Null
  }
}
foreach($relative in 'apps/mobile/__tests__/order-money.test.tsx','apps/mobile/src/screens/MakerStatement.tsx','apps/mobile/src/screens/OrderDetail.tsx'){Copy-Item -LiteralPath $relative -Destination "$archive/$relative" -Force}
if(Test-Path apps/mobile/src/order-money){Copy-Item -LiteralPath apps/mobile/src/order-money -Destination "$archive/apps/mobile/src" -Recurse -Force}
Set-Location "$archive/apps/mobile"
node -p "require.resolve('@sah/contracts')"
node ../../node_modules/jest/bin/jest.js --runInBand --runTestsByPath __tests__/order-money.test.tsx --verbose --no-color --no-cache
node ../../node_modules/typescript/bin/tsc --noEmit --incremental false -p tsconfig.json
node ../../node_modules/jest/bin/jest.js --runInBand --no-cache --no-color
```

```text
Before implementation, exit 1
Unable to find an element with role: button, name: Order credit
Tests:       16 failed, 3 passed, 19 total
Time:        38.848 s

Initial implementation, exit 1
Tests:       8 failed, 11 passed, 19 total
Time:        61.354 s

After checking exact labels and bidi isolates, clearing call history and allowing a pending save to finish after navigation, exit 0
Tests:       19 passed, 19 total
Time:        19.131 s

Added cancellation and hold coverage before correcting the mixed cancellation status, exit 1
● keeps a canceled mixed return pending with 1620 card cents settled
The payment was refunded in full.
Tests:       1 failed, 23 passed, 24 total
Time:        30.711 s

First full cold run after the cancellation correction, exit 1
● verifies RequiresAction on the same intent and saved card, then reconciles and rereads
Exceeded timeout of 5000 ms for a test.
Test Suites: 1 failed, 25 passed, 26 total
Tests:       1 failed, 290 passed, 291 total
Time:        131.849 s
```

The Stripe case timed out on the first OrderDetail render of the full run. I ran the same Stripe suite separately in a clean #196 archive and with this overlay, then repeated the focused suite and typecheck. All used the original five-second test budget. No Stripe test, preset or timeout changed.

```powershell
node ../../node_modules/jest/bin/jest.js --runInBand --runTestsByPath __tests__/stripe.test.tsx --verbose --no-color --no-cache
```

```text
Isolated Stripe on unchanged #196, exit 0
Tests:       64 passed, 64 total
Time:        21.994 s

Isolated Stripe with the overlay, exit 0
Tests:       64 passed, 64 total
Time:        16.486 s

Order-money suite before the additional maker privacy regression, exit 0
Tests:       24 passed, 24 total
Time:        18.585 s

TypeScript exit 0, no diagnostics

Second full cold run, unchanged source, exit 1
● verifies RequiresAction on the same intent and saved card, then reconciles and rereads
Exceeded timeout of 5000 ms for a test.
Test Suites: 1 failed, 25 passed, 26 total
Tests:       1 failed, 290 passed, 291 total
Time:        158.778 s
```

Following Atlas's request to investigate a web privacy finding, I reproduced the issue on mobile before editing the receipt. Four focused cases showed the original 1620 cents or remaining 1120 cents on maker receipts, including buyer links that returned maker-only fields. I corrected the presentation and reran the full focused file, typecheck and six affected suites. The earlier full cold runs precede this final correction.

```powershell
node ../../node_modules/jest/bin/jest.js --runInBand --runTestsByPath __tests__/order-money.test.tsx --verbose --no-color --no-cache --testNamePattern='keeps the original and remaining'
node ../../node_modules/jest/bin/jest.js --runInBand --runTestsByPath __tests__/order-money.test.tsx --verbose --no-color --no-cache
node ../../node_modules/typescript/bin/tsc --noEmit --incremental false -p tsconfig.json
node ../../node_modules/jest/bin/jest.js --runInBand --runTestsByPath __tests__/order-money.test.tsx __tests__/maker.test.tsx __tests__/orders.test.tsx __tests__/refund-polling.test.tsx __tests__/delivery-copy.test.tsx __tests__/support.test.tsx --verbose --no-color --no-cache
```

```text
Focused privacy reproduction, exit 1
Tests:       4 failed, 24 skipped, 28 total
Time:        18.051 s

Final order-money suite, exit 0
Tests:       28 passed, 28 total
Time:        17.682 s

TypeScript exit 0, no diagnostics

Final affected mobile suites, exit 0
Test Suites: 6 passed, 6 total
Tests:       95 passed, 95 total
Time:        28.111 s
```

## Contract

Consumes #196 without changing shared packages. `fixtureMixedCredit()` and `fixturePayoutDesk()` provide synthetic request and response examples. The buyer reads `GET /v1/orders/:orderId/credit` and `GET /v1/credit/balance` with the same market ID and USD currency. The maker reads `GET /v1/makers/me` and then `GET /v1/maker/payouts` with the verified maker and market bound in the client. Existing order and statement reads remain in place.

For a 2120-cent test order, an explicit reservation and release use separate idempotency keys. These samples show request bodies followed by the expected receipts.

```text
POST /v1/orders/:orderId/credit/reserve
{"marketId":"00000000-0000-4000-8000-000000000101","currency":"USD","tender":"mixed","amountMinor":500}
{"kind":"reserve","id":"00000000-0000-4000-8000-000000000922","reservationId":"00000000-0000-4000-8000-000000000922","amountMinor":500,"cashDueMinor":1620}

POST /v1/orders/:orderId/credit/release
{"marketId":"00000000-0000-4000-8000-000000000101","currency":"USD","reservationId":"00000000-0000-4000-8000-000000000922"}
{"kind":"release","id":"00000000-0000-4000-8000-000000000924","reservationId":"00000000-0000-4000-8000-000000000922","amountMinor":500,"cashDueMinor":2120}
```

## Requests to other lanes

Atlas should arrange independent QA of the current head and base and apply the human signoff gate for financial actions. CX-4 should check other consumers of the shared charge helpers when split refunds occur. A settled 700-cent refund split into 500 card and 200 credit leaves 1120 cents of a 1620-cent card charge, where the shared helper on the unmodified order returned 920.

## Known gaps

The two earlier Windows runs timed out at the first OrderDetail render in `apps/mobile/__tests__/stripe.test.tsx:222`. The isolated Stripe suites and Atlas's later full cold run passed. The earlier timing issue remains unexplained. No Stripe test or timeout changed.

This branch now includes #196 through main. No device, installed build, database, network service, payment provider, accessibility reader or live money was used for the mobile checks. Bilingual approval, integrated QA, installed mobile evidence and any acceptance case decisions remain pending.

## Next ticket can start

Yes for independent review. Current checks and required approvals remain necessary before merge.
