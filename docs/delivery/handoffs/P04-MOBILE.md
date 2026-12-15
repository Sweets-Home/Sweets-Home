# P04-MOBILE • Order support and maker notices

## Done

Noor, CL-1, P1, branch `codex/P04-MOBILE`, base `3f877ef28033008fb67755f908a078c27e63bf27`, session `/root/mobile15`, epoch 1. Requested gpt-6.3-astra / xhigh for financial integrity and private case data. Runtime-confirmed settings unavailable. The scope covers `apps/mobile/` and this handoff.

- **Customer** — My orders → order → Order support. Report affected order lines, urgency, statements and up to 12 opaque evidence references. Food safety remains available before handoff. The case view shows policy, deadlines in market time, private history, late and overdue facts, proposed or original decision, pending amount, maker response, review mode, reversals and linked settlement when exposed.
- **Maker** — Open a queue order or a past sale through Statement → View order and cases. Add private statements and evidence, report safety, accept explicitly, object or appeal. The order screen checks signed-in maker ownership and refreshes the version after a change. The statement distinguishes eligibility from bank arrival and shows the provider payment reference when supplied.
- **Missing items** — A maker reviews the whole line or a partial quantity before confirming the refund obligation. The app writes the scoped event and key before sending, checks for concurrent screen changes and recovers the same request on remount. Only a separate deliberate action starts another claim. Server amounts, obligation references and payment settlement remain distinct.
- **Maker notices** — Home → Suspension notices takes the supplied notice reference. Read the reason, deadlines, current effect, disagreement and joint reconsideration. Respond to a proposal or appeal a suspension. Existing delivery settings remain reachable.
- English and draft Arabic use the native layout, selectable references, accessible controls and Arabic-Indic quantity entry. The mobile-only text lives inside this ticket’s paths. No dependency, contract, server, provider, grant or deployment changes.

## Tests run (commands and results)

Windows PowerShell. Synthetic local transport through `createApiClient`, with no external provider or device. The shared dependency directory points at an older checkout, so this checkout’s initially absent `apps/mobile/node_modules/@sah` was created locally with three package junctions.

```powershell
$env:EXPO_NO_DOTENV='1'
$env:EXPO_OFFLINE='1'
New-Item -ItemType Directory -Path apps/mobile/node_modules/@sah
foreach ($package in @("contracts","domain","i18n")) {
  New-Item -ItemType Junction -Path "apps/mobile/node_modules/@sah/$package" -Target (Resolve-Path "packages/$package")
}
Set-Location apps/mobile
node -p "require.resolve('@sah/contracts')"
node ../../node_modules/jest/bin/jest.js --runInBand --runTestsByPath __tests__/support.test.tsx --verbose --no-color
```

Initial red and first green on the checkout’s default Node 26.15.0

```text
Unable to find an element with role: button, name: Order support
Unable to find an element with role: button, name: Suspension notices
Test Suites: 1 failed, 1 total
Tests:       9 failed, 9 total

Test Suites: 1 passed, 1 total
Tests:       9 passed, 9 total
Time:        16.986 s, estimated 33 s
```

An initial TypeScript check exposed narrowing of the restored quantity. A numeric guard corrected it. After eight more cases, `node ../../node_modules/jest/bin/jest.js --runInBand --no-color` beside Metro reported 251/252 passing and a 5-second timeout in the existing Stripe test for RequiresAction. A further focused run with `-t "deadline refusal|objections available"` reported 1 failed, 1 passed and 17 filtered. Added explicit suspension refusal feedback. No timeouts or original tests were changed.

Final application source on Node 24.22.1, commands from repository root

```powershell
$env:PATH="$env:USERPROFILE/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin;$env:PATH"
$env:NODE_OPTIONS='--max-old-space-size=1024'
Set-Location apps/mobile
node ../../node_modules/jest/bin/jest.js --runInBand --no-color
```

```text
FAIL __tests__/support.test.tsx (26.106 s)
  ● collects affected lines and valid opaque evidence, reuses a lost intake key and reads the returned case
    thrown: "Exceeded timeout of 5000 ms for a test."
Test Suites: 1 failed, 24 passed, 25 total
Tests:       1 failed, 253 passed, 254 total
Snapshots:   0 total
Time:        165.645 s, estimated 247 s
```

All 235 existing tests passed, including Stripe. Only the new test file changed after this run. It starts with the short maker access check and looks up controls synchronously before waiting when needed. The assertions and 5-second timeout remain. Re-ran that entire suite independently and typechecked the final tree.

```powershell
node ../../node_modules/jest/bin/jest.js --runInBand --runTestsByPath __tests__/support.test.tsx --verbose --no-color
Set-Location ../..
node node_modules/typescript/bin/tsc --noEmit --incremental false -p apps/mobile/tsconfig.json
```

```text
Test Suites: 1 passed, 1 total
Tests:       19 passed, 19 total
Snapshots:   0 total
Time:        10.04 s, estimated 27 s
Ran all test suites within paths "__tests__/support.test.tsx".
Focused Jest 0, TypeScript 0
```

All 254 tests passed across the two runs. No single all-green process is claimed.

### Isolated Android development export

Used a fresh PowerShell session on default Node 26.15.0. The root `node_modules` is an existing junction on this machine. The staging directory received regular files only, excluding shared workspace junctions. The archive came from the base and `Copy-Item` overlaid the current source. Metro resolved the actual P04-CLIENT from the staged packages. The first copy already contained an empty `@sah` directory, so the replay below guards its creation. Choose a fresh staging directory when repeating.

```powershell
$env:EXPO_NO_DOTENV='1'
$env:EXPO_OFFLINE='1'
$stage=Join-Path $env:TEMP 'ocp-p04-mobile15-01a25dc5'
New-Item -ItemType Directory -Path $stage | Out-Null
$source=(Get-Item node_modules).Target
robocopy $source "$stage/node_modules" /E /XJ /XD @sah .cache /XF .env* /MT:8 /R:1 /W:1 /NFL /NDL /NP /NJH
if ($LASTEXITCODE -gt 7) {throw 'Module copy failed'}
git archive HEAD --format=tar -o "$stage/base.tar" -- package.json package-lock.json apps/mobile packages/contracts packages/domain packages/i18n
tar -xf "$stage/base.tar" -C $stage
if (!(Test-Path "$stage/node_modules/@sah")) {New-Item -ItemType Directory -Path "$stage/node_modules/@sah" | Out-Null}
foreach ($package in @("contracts","domain","i18n")) {
  New-Item -ItemType Junction -Path "$stage/node_modules/@sah/$package" -Target "$stage/packages/$package" | Out-Null
}
New-Item -ItemType Junction -Path "$stage/node_modules/@sah/mobile" -Target "$stage/apps/mobile" | Out-Null
$stage=Join-Path $env:TEMP 'ocp-p04-mobile15-01a25dc5'
Copy-Item -Path 'apps/mobile/src' -Destination "$stage/apps/mobile" -Recurse -Force
Set-Location "$stage/apps/mobile"
node -p "require.resolve('@sah/contracts')"
$env:CI='1'
$env:NODE_OPTIONS='--max-old-space-size=1024'
$env:EXPO_NO_TELEMETRY='1'
node ../../node_modules/expo/bin/cli export --dev --no-bytecode --platform android --max-workers 1
if ($LASTEXITCODE -ne 0) {throw 'Android export failed'}
$bundle=Get-ChildItem dist -Recurse -Filter *.js | Sort-Object Length -Descending | Select-Object -First 1
$js=Get-Content -LiteralPath $bundle.FullName -Raw
@("Order support","Suspension notices","/missing-items","confirmMissingItem","caseDetails","Your submission was not recorded.") | ForEach-Object {if(-not $js.Contains($_)){ throw "Missing $_ marker"}}
Write-Host 'Android source markers present'
```

```text
Android Bundled 6921ms node_modules\expo-router\entry.js (1593 modules)
› android bundles (1):
_expo/static/js/android/entry-d41d8cd98f00b204e9800998ecf8427e.js (3.5MB)
Exported: dist
Android source markers present
```

Metro warned about the requested debug bytecode setting and resolved `@noble/hashes/crypto.js` through its file fallback. No dependency changes were made.

### Epoch 2 · Independent review 6346385942

Noor, `/root/mobile15`, reservation `mobfix15-01a25dc5`, on head `79ee08261bc6c96a33de3a9f8dbefdd407220177`. The [PR 190 review](https://github.com/Sweets-Home/Sweets-Home/pull/190#pullrequestreview-6346385942) identified a refused two-unit refund that blocked a later one-unit correction. The client now distinguishes specific HTTP 409 business refusals from ambiguous or access-denied attempts. It retains the previous receipt alongside a fresh pending command until the result is known. Remount waits for an in-flight write to finish. A changed saved claim prevents a late result from clearing or replacing it.

Nine additional tests cover corrected quantities, a different line, the previous receipt, lost replies followed by HTTP 401, 403 or 503, a remount during a refusal and late success or rejection after a stored claim changes. No original assertions changed. Both Expo flags above remained set. Node 24.22.1 from the same bundled runtime, from `apps/mobile`

```powershell
node ../../node_modules/jest/bin/jest.js --runInBand --runTestsByPath __tests__/support.test.tsx --verbose --no-color
node ../../node_modules/jest/bin/jest.js --runInBand --runTestsByPath __tests__/support.test.tsx --verbose --no-color -t "newer saved claim"
node ../../node_modules/jest/bin/jest.js --runInBand --runTestsByPath __tests__/support.test.tsx --verbose --no-color
Set-Location ../..
node node_modules/typescript/bin/tsc --noEmit --incremental false -p apps/mobile/tsconfig.json
```

```text
Tests:       4 failed, 22 passed, 26 total
Tests:       2 failed, 26 skipped, 28 total
Test Suites: 1 passed, 1 total
Tests:       28 passed, 28 total
Snapshots:   0 total
Time:        7.049 s, estimated 8 s
Focused Jest 0, TypeScript 0
```

The second red command selected the two late-response tests. For the final export I copied the updated `MissingItems.tsx` to the same isolated workspace and ran the reviewer's unmodified synthetic test there. Commands from repository root

```powershell
$stage=Join-Path $env:TEMP 'ocp-p04-mobile15-01a25dc5'
Copy-Item -LiteralPath 'apps/mobile/src/support/MissingItems.tsx' -Destination "$stage/apps/mobile/src/support/MissingItems.tsx" -Force
Copy-Item -LiteralPath "$env:TEMP/ocp-uiqa15-01a25dc5/mobile/apps/mobile/__tests__/support.uiqa15.test.tsx" -Destination "$stage/apps/mobile/__tests__/support.uiqa15.test.tsx" -Force
Set-Location "$stage/apps/mobile"
node -p "require.resolve('@sah/contracts')"
$env:CI='1'
$env:EXPO_NO_TELEMETRY='1'
$env:NODE_OPTIONS='--max-old-space-size=1024'
node ../../node_modules/expo/bin/cli export --dev --no-bytecode --platform android --max-workers 1
if ($LASTEXITCODE -ne 0) {throw 'Android export failed'}
$bundle=Get-ChildItem dist -Recurse -Filter *.js | Sort-Object Length -Descending | Select-Object -First 1
$js=Get-Content -LiteralPath $bundle.FullName -Raw
@("Partial refunds are unavailable","exceeds the refundable balance","confirmMissingItem") | ForEach-Object {if(-not $js.Contains($_)){ throw "Missing $_ marker"}}
Write-Host 'Android correction markers present'
$env:PATH="$env:USERPROFILE/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin;$env:PATH"; node -v; $env:NODE_OPTIONS='--max-old-space-size=1024'; node ../../node_modules/jest/bin/jest.js --runInBand --runTestsByPath __tests__/support.uiqa15.test.tsx --verbose --no-color
```

```text
Android Bundled 7112ms node_modules\expo-router\entry.js (1593 modules)
Exported: dist
Android correction markers present
Test Suites: 1 passed, 1 total
Tests:       2 passed, 2 total
Snapshots:   0 total
Time:        3.239 s, estimated 47 s
```

The first cold-start reviewer run timed out on the first test and could not find the button on the second. The output above is the unchanged warm rerun. The Android export retained the same debug and package-resolution warnings. These focused checks cover the correction. The earlier broader suite results are for epoch 1. Fresh independent review, required checks and named signoff still apply.

### Epoch 3 · Independent review 6346546978

Noor, `/root/mobile15`, reservation `mobvalidation15-01a25dc5`, source `93bf03c989da1bd95d9ec87588f8be538915ed25`. The [follow-up review](https://github.com/Sweets-Home/Sweets-Home/pull/190#pullrequestreview-6346546978) confirmed the earlier 409 correction and exposed a separate P0. Generic HTTP 400 and 422 validation errors can occur before the server checks an earlier receipt. The client now keeps the original key and event across those replies and remounts. Only `exceeds_refundable`, `partial_refund_fake_only` and `exceeds_remaining_quantity` with HTTP 409 release a refused claim for correction. Success still records the returned receipt.

Two new synthetic tests send a one-unit claim, lose the reply, receive `invalid_request` on retry, remount and recover the original receipt. They verify the same path, key and body on all three writes and no new quantity form on remount. Existing tests and timeouts are unchanged.

From the repository root on Node 24.22.1 with the same local package junctions as above

```powershell
$env:EXPO_NO_DOTENV='1'
$env:EXPO_OFFLINE='1'
$env:PATH="$env:USERPROFILE/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin;$env:PATH"
$env:NODE_OPTIONS='--max-old-space-size=1024'
Set-Location apps/mobile
node ../../node_modules/jest/bin/jest.js --runInBand --runTestsByPath __tests__/support.test.tsx --verbose --no-color
Set-Location ../..
node node_modules/typescript/bin/tsc --noEmit --incremental false -p apps/mobile/tsconfig.json
```

Before and after the fix

```text
FAIL __tests__/support.test.tsx (14.764 s)
invalid_request HTTP 400 before lookup
    Unable to find an element with role: button, name: Retry same request
invalid_request HTTP 422 before lookup
    Unable to find an element with role: button, name: Retry same request
Tests:       2 failed, 28 passed, 30 total

Test Suites: 1 passed, 1 total
Tests:       30 passed, 30 total
Snapshots:   0 total
Time:        11.063 s, estimated 15 s
Focused Jest 0, TypeScript 0
```

Unmodified reviewer reproductions in a separate temporary archive with the revised source

```powershell
$stage=Join-Path $env:TEMP 'ocp-mobvalidation15-01a25dc5'
New-Item -ItemType Directory -Path $stage | Out-Null
git archive HEAD --format=tar -o "$stage/base.tar" -- package.json apps/mobile packages/contracts packages/domain packages/i18n
tar -xf "$stage/base.tar" -C $stage
if ($LASTEXITCODE -ne 0) {throw 'archive failed'}
New-Item -ItemType Junction -Path "$stage/node_modules" -Target (Get-Item node_modules).Target | Out-Null
New-Item -ItemType Directory -Path "$stage/apps/mobile/node_modules/@sah" | Out-Null
foreach ($package in @("contracts","domain","i18n")) {
  New-Item -ItemType Junction -Path "$stage/apps/mobile/node_modules/@sah/$package" -Target "$stage/packages/$package" | Out-Null
}
Copy-Item -LiteralPath apps/mobile/src/support/MissingItems.tsx -Destination "$stage/apps/mobile/src/support/MissingItems.tsx" -Force
Copy-Item -LiteralPath apps/mobile/__tests__/support.test.tsx -Destination "$stage/apps/mobile/__tests__/support.test.tsx" -Force
foreach ($probe in @('uiqa15','uicheck15')) {
  Copy-Item -LiteralPath "$env:TEMP/ocp-$probe-01a25dc5/mobile/apps/mobile/__tests__/support.$probe.test.tsx" -Destination "$stage/apps/mobile/__tests__/"
}
Set-Location "$stage/apps/mobile"
node -p "require.resolve('@sah/contracts')"
node ../../node_modules/jest/bin/jest.js --runInBand --runTestsByPath __tests__/support.uiqa15.test.tsx __tests__/support.uicheck15.test.tsx --verbose --no-color
```

```text
Test Suites: 2 passed, 2 total
Tests:       4 passed, 4 total
Snapshots:   0 total
Time:        4.193 s, estimated 25 s
```

The cold start timed out in the earlier UIQA15 probe, leaving 2/4 passing. Both new UICHECK15 tests passed on that run. The unchanged rerun above passed all four. These are targeted synthetic tests. The earlier Android staging folder was left intact for the previous device evidence. Fresh review, CI and named human approval remain required.

## Contract

Consumed #186 through the authenticated `@sah/contracts` API, using opaque references and explicit unique command keys. The expected party projection is customer or maker only. All examples are synthetic. IDs in paths denote server-issued UUIDs.

- `GET /v1/orders/:orderId/cases` returns `{"cases":[]}` or summaries. `POST` to the same path takes e.g. `{"issue":"missing_item","lineIds":["00000000-0000-4000-8000-000000000111"],"statement":"One tray was missing.","timeSensitive":false,"evidence":[{"kind":"photo","reference":"synthetic_box"}]}` and returns `{"caseId":"00000000-0000-4000-8000-000000000211","version":1,"status":"open","late":false}`.
- `GET /v1/cases/:caseId` returns a role-filtered detail. `POST /v1/cases/:caseId/actions` takes a statement, acceptance, objection or appeal. Example `{"type":"object","reason":"Packing slip differs","expectedVersion":2}` returns `{"caseId":"00000000-0000-4000-8000-000000000211","version":3,"status":"under_review","late":false}`.
- `POST /v1/orders/:orderId/missing-items` takes `{"lineId":"00000000-0000-4000-8000-000000000111"}` for a whole line. A partial claim adds `{"quantity":1,"eventId":"00000000-0000-4000-8000-000000000413"}`. The reply contains `owedRemedyId`, `refundId`, `amountMinor`, `alreadyConfirmed` and the allocation for a partial claim. The F2 example returns 1120 minor units.
- `GET /v1/makers/me/suspensions/:id` returns the affected maker’s notice. A `POST` to its `/responses` or `/appeals` suffix takes `{"statement":"Review again"}` and returns e.g. `{"requestId":"00000000-0000-4000-8000-000000000801","recorded":"appeal"}`.

## Requests to other lanes

Atlas should obtain separate exact-head/current-base mobile review, required CI and named human signoff under Rule 6 for the maker refund and acceptance controls. Keep `needs-human-signoff`. Verify integrated case and governance route registration before the installed-app rehearsal. A maker notice list, payment arrival data and a refund ID in order settlement rows would allow direct navigation and stronger correlation in a future contract.

## Known gaps

- The new screens require real local sandbox API mode. The in-app fixture transport has no Plan 04 routes or compatible item IDs. The notice lookup requires a reference. Backend authority and deadlines govern every write.
- Evidence uses references only. Case and suspension statements remain in memory. Exact retry of those forms is available while the form stays open. Only missing-item recovery persists the last scoped command and receipt across remount. Order payment rows lack a refund ID, so the app never infers verified settlement from a matching amount alone.
- The export checks JavaScript resolution. No APK, installation, simulator, physical-device accessibility, external provider, bilingual signoff, integrated QA or A01–A12 pass is claimed.

## Next ticket can start

Yes for independent mobile review and isolated integrated verification. Merge and release remain subject to the gates above.
