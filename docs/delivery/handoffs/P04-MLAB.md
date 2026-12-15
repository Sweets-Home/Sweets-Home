# P04-MLAB · Mobile case history

## Done

Noor, CL-1, on `fb76183a5c4cb873c742fe45f6dd49371c7ea565`. Added “Refund obligation recorded” and “تم تسجيل التزام الاسترداد” for the Finance `execute` event. The customer and maker history still shows only the staff role. The separate refund status remains queued while settlement is due. No action or payment behavior changed.

## Tests run (commands and results)

Node 24.22.1, PowerShell. I used one temporary archive per contract version. Each contained the same mobile source from main and the two scoped files from this ticket. Local dependency junctions only. No installs. Use `$ref='fb76183'` for main or `$ref='c019693'` for #196 before this common setup.

```powershell
$env:PATH="$env:USERPROFILE/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin;$env:PATH"
$env:NODE_OPTIONS='--max-old-space-size=1024'
$ErrorActionPreference='Stop'
$archive=Join-Path $env:TEMP ('ocp-mlab15-'+[guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $archive | Out-Null
$bundle=Join-Path $archive source.tar
git archive --format=tar --output=$bundle fb76183 apps/mobile packages/domain packages/i18n tsconfig.base.json package.json
if ($LASTEXITCODE) { throw 'mobile archive failed' }
tar -xf $bundle -C $archive
if ($LASTEXITCODE) { throw 'mobile extract failed' }
git archive --format=tar --output=$bundle $ref packages/contracts
if ($LASTEXITCODE) { throw 'contract archive failed' }
tar -xf $bundle -C $archive
if ($LASTEXITCODE) { throw 'contract extract failed' }
New-Item -ItemType Junction -Path (Join-Path $archive node_modules) -Target (Resolve-Path node_modules).Path | Out-Null
foreach ($where in 'apps/mobile','packages') {
  $mods=Join-Path $archive "$where/node_modules/@sah"
  New-Item -ItemType Directory -Path $mods -Force | Out-Null
  foreach ($p in 'domain','i18n','contracts') {
    New-Item -ItemType Junction -Path (Join-Path $mods $p) -Target (Join-Path $archive "packages/$p") | Out-Null
  }
}
$folder='apps/mobile'
foreach ($file in '__tests__/support.test.tsx','src/support/labels.ts') {
  Copy-Item -LiteralPath "$folder/$file" -Destination (Join-Path $archive "$folder/$file")
}
Write-Output $archive
```

Before the label change I ran the focused regression on main and the typecheck with #196 in separate sessions.

```powershell
Push-Location (Join-Path $archive apps/mobile)
try {
  node -e "console.log(require.resolve('@sah/contracts'))"
  node ../../node_modules/jest/bin/jest.js --runInBand --runTestsByPath __tests__/support.test.tsx --verbose --no-color -t 'labels the recorded obligation'
  $code=$LASTEXITCODE
} finally { Pop-Location }
exit $code

Push-Location (Join-Path $archive apps/mobile)
try {
  node ../../node_modules/typescript/bin/tsc --noEmit --incremental false -p tsconfig.json
  $code=$LASTEXITCODE
} finally { Pop-Location }
exit $code
```

```text
Main
Unable to find an element with text: Refund obligation recorded · Staff
Test Suites: 1 failed, 1 total
Tests:       2 failed, 30 skipped, 32 total
Time:        66.179 s
#196
src/support/CaseRecord.tsx(28,45): error TS7053
Property 'execute' does not exist on type ...
```

After the label change I refreshed both files in each temporary archive with the same copy loop above. Only the #196 run included the following extra assertion and fixture substitution in the temporary test. It verifies the synthetic customer and maker examples against the candidate's role-specific schemas and renders each actual fixture.

```powershell
$testPath=Join-Path $archive "$folder/__tests__/support.test.tsx"
$body=Get-Content -LiteralPath $testPath -Raw
$needle='    const client = fakeClient({ caseDetails: jest.fn().mockResolvedValue(detail) });'
if (!$body.Contains($needle)) { throw 'test missing' }
$body=$body.Replace('createApiClient, fixtureCase,','CaseDetails, fixtureCaseExecution, createApiClient, fixtureCase,')
$body=$body.Replace($needle, @'
    const wire = fixtureCaseExecution()[viewer];
    expect(CaseDetails[viewer].parse(detail)).toEqual(wire);
    const client = fakeClient({ caseDetails: jest.fn().mockResolvedValue(wire) });
'@)
Set-Content -LiteralPath $testPath -Value $body
```

Full support tests and mobile typecheck on each revision

```powershell
Push-Location (Join-Path $archive apps/mobile)
try {
  node -e "console.log(require.resolve('@sah/contracts'))"
  node ../../node_modules/jest/bin/jest.js --runInBand --runTestsByPath __tests__/support.test.tsx --verbose --no-color
  if ($LASTEXITCODE) { throw 'support failed' }
  node ../../node_modules/typescript/bin/tsc --noEmit --incremental false -p tsconfig.json
  $code=$LASTEXITCODE
} finally { Pop-Location }
exit $code
```

The first main run hit the five-second limit in the existing maker deep-link test and its order screen remained visible during the following English assertion. I placed the two small case record tests before that flow, preserving all previous tests, assertions and timeouts. The synthetic examples verify the displayed history, accessibility language, pending state and absence of verified settlement.

```text
Initial main full run
Test Suites: 1 failed, 1 total
Tests:       2 failed, 30 passed, 32 total
Time:        30.293 s, estimated 60 s

Final main
Test Suites: 1 passed, 1 total
Tests:       32 passed, 32 total
Snapshots:   0 total
Time:        15.512 s, estimated 30 s
tsc exit 0 with no diagnostics

First #196 run
Test Suites: 1 failed, 1 total
Tests:       1 failed, 31 passed, 32 total
Time:        29.429 s

Unchanged #196 rerun
Test Suites: 1 passed, 1 total
Tests:       32 passed, 32 total
Snapshots:   0 total
Time:        9.387 s, estimated 29 s
tsc exit 0 with no diagnostics
```

Both new fixture checks passed on the first #196 run. The sole failure was the same five-second maker deep-link timeout. An unchanged rerun in the same archive passed all 32 tests. The underlying timing sensitivity remains.

## Contract

No contract changes. The baseline mock supplies a synthetic `execute` event before that action is available from main. The temporary #196 overlay used `c01969317e114546d4851dda8be56a7980bd3f20`, `fixtureCaseExecution().customer` and `fixtureCaseExecution().maker` with `settlement: "due"`.

## Requests to other lanes

Atlas to coordinate exact revision QA and CI. Check web localization and the account-aware payout preview separately before integrating #196.

## Known gaps

React Native tests and mobile typechecking only. No physical device, emulator, external service or payment interaction. Accessibility language was checked through the rendered text property. Native screen reader behavior and bilingual approval remain for later review.

## Next ticket can start

Yes for independent review. Once merged, this supplies the mobile label prerequisite for #196.
