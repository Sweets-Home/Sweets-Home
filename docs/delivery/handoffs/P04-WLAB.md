# P04-WLAB · Web case history

## Done

CX-4, after #189 on `44d6a97726d23a7c398563da5801bc88887050f9`. The shared case history displays the Finance `execute` event as “Refund obligation recorded” or “تم تسجيل التزام الاسترداد”. The status still identifies a refund that is due. No new action, permission, API call or settlement change.

## Tests run (commands and results)

PowerShell from the checkout root in fresh temporary archives. The two source files came from this ticket. The red run preceded the label change. I used the first reference for red and main green, then the second for the #196 green run. No install or shared dependency changes.

```powershell
$ref='44d6a97'
# For the separate #196 run use this assignment instead
$ref='c019693'
```

Common setup after choosing one reference

```powershell
$ErrorActionPreference='Stop'
$archive=Join-Path $env:TEMP ('ocp-wlab15-'+[guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $archive | Out-Null
$bundle=Join-Path $archive source.tar
git archive --format=tar --output=$bundle 44d6a97 apps/web packages/domain packages/i18n tsconfig.base.json package.json
if ($LASTEXITCODE) { throw 'web archive failed' }
tar -xf $bundle -C $archive
if ($LASTEXITCODE) { throw 'web extract failed' }
git archive --format=tar --output=$bundle $ref packages/contracts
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
$folder='apps/web/src/components/resolution'
foreach ($file in 'resolution.test.tsx','copy.ts') {
  Copy-Item -LiteralPath "$folder/$file" -Destination (Join-Path $archive "$folder/$file")
}
Write-Output $archive
```

Initial red on main

```powershell
Push-Location (Join-Path $archive apps/web)
try {
  node -e "console.log(require.resolve('@sah/contracts'))"
  node ../../node_modules/vitest/vitest.mjs run --no-cache src/components/resolution/resolution.test.tsx -t 'labels the recorded obligation'
  $code=$LASTEXITCODE
} finally { Pop-Location }
exit $code
```

```text
× labels the recorded obligation separately from settlement in en case history
× labels the recorded obligation separately from settlement in ar case history
Test Files  1 failed (1)
Tests  2 failed | 22 skipped (24)
Duration  7.10s (transform 1.06s, setup 1.10s, import 1.32s, tests 843ms, environment 3.54s)
```

For #196 `c01969317e114546d4851dda8be56a7980bd3f20` only, the following temporary assertion verifies the local synthetic record against the new schema and renders the candidate's actual customer fixture.

```powershell
$testPath=Join-Path $archive "$folder/resolution.test.tsx"
$body=Get-Content -LiteralPath $testPath -Raw
$needle='    session({ orderCases: async () => ({ cases: [summary] }), caseDetails: async () => detail });'
if (!$body.Contains($needle)) { throw 'test missing' }
$body=$body.Replace($needle, @'
    const { CaseDetails, fixtureCaseExecution } = await import('@sah/contracts');
    const wire = fixtureCaseExecution().customer;
    expect(CaseDetails.customer.parse(detail)).toEqual(wire);
    session({ orderCases: async () => ({ cases: [summary] }), caseDetails: async () => wire });
'@)
Set-Content -LiteralPath $testPath -Value $body
```

Green command for each reference after setup

```powershell
Push-Location (Join-Path $archive apps/web)
try {
  node -e "console.log(require.resolve('@sah/contracts'))"
  node ../../node_modules/typescript/bin/tsc --noEmit --incremental false -p tsconfig.json
  if ($LASTEXITCODE) { throw 'typecheck failed' }
  node ../../node_modules/vitest/vitest.mjs run --no-cache src/components/resolution/resolution.test.tsx
  $code=$LASTEXITCODE
} finally { Pop-Location }
exit $code
```

```text
44d6a97 main
tsc exit 0 with no diagnostics
Test Files  1 passed (1)
Tests  24 passed (24)
Duration  22.90s (transform 3.20s, setup 5.39s, import 4.11s, tests 4.42s, environment 8.30s)

c019693 candidate contracts
tsc exit 0 with no diagnostics
Test Files  1 passed (1)
Tests  24 passed (24)
Duration  26.55s (transform 3.75s, setup 3.65s, import 4.26s, tests 4.60s, environment 13.47s)
```

## Contract

No changes. The proposed customer history contains `{ "version": 4, "role": "FIN", "action": "execute", "at": "2026-12-07T15:25:00.000Z" }`. The example still has `settlement: "due"`.

## Requests to other lanes

Atlas to arrange independent review and required checks. Track mobile localization and the account-aware payout preview separately before integrating #196.

## Known gaps

Synthetic React component tests and web typecheck only. No deployed browser, payment provider, financial command or integrated acceptance run.

## Next ticket can start

Yes for independent review. This change supplies the web label prerequisite for #196 once merged.
