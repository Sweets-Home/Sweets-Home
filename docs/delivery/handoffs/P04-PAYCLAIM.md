# P04-PAYCLAIM · Worker payout eligibility

## Done

Zain, CX-1, on `fb76183a5c4cb873c742fe45f6dd49371c7ea565`. In `runDueJobs`, only a worker configured with the fake provider and the existing sandbox or test environment can claim `payout.send`. The current SQL exclusion applies before the batch limit and lease update to ready and expired jobs alike. The explicit provider fence still excludes all external job kinds. Restore still allows only its audited local kinds.

The database tests check an earlier payout alongside a payment reconciliation and a local release. A single free slot goes to the eligible job. The payout's full row, including its attempt count and token, is unchanged until an eligible worker takes over. Separate scenarios check both allowed environments, both fences and the distinction between an ordinary deadline and the restore allow-list.

## Tests run (commands and results)

PowerShell from this worktree. Each run used a fresh temporary archive, loopback-only PostGIS, `KEEP_TEST_DB=1` and the fake provider. The Stripe branch is an in-memory configuration string on fake dependencies. Test handlers only assert lease ownership and record the job kind. No provider is contacted.

For red I set `$suite='test/platform/payout-claim/claim.test.ts'` before the claim change. For green I set `$suite='test/platform/payout-claim/claim.test.ts test/platform/jobs.test.ts test/platform/plan04/wiring.test.ts'`. The API Vitest configuration sets `fileParallelism: false` so each file runs serially.

```powershell
$ErrorActionPreference='Stop'
$archive=Join-Path $env:TEMP ('ocp-payclaim15-'+[guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $archive | Out-Null
$tar=Join-Path $archive source.tar
git archive --format=tar --output=$tar fb76183 apps/api packages/contracts packages/domain packages/i18n package.json tsconfig.base.json
if ($LASTEXITCODE) { throw 'archive failed' }
tar -xf $tar -C $archive
if ($LASTEXITCODE) { throw 'extract failed' }
New-Item -ItemType Junction -Path (Join-Path $archive node_modules) -Target (Resolve-Path node_modules).Path | Out-Null
foreach ($where in 'apps/api','packages') {
  $mods=Join-Path $archive "$where/node_modules/@sah"
  New-Item -ItemType Directory -Path $mods -Force | Out-Null
  foreach ($p in 'domain','i18n','contracts') {
    New-Item -ItemType Junction -Path (Join-Path $mods $p) -Target (Join-Path $archive "packages/$p") | Out-Null
  }
}
foreach ($file in 'apps/api/src/platform/jobs.ts','apps/api/test/platform/payout-claim/claim.test.ts') {
  $dest=Join-Path $archive $file
  New-Item -ItemType Directory -Path (Split-Path $dest) -Force | Out-Null
  Copy-Item -LiteralPath $file -Destination $dest
}
Write-Output $archive
$test=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-','ocp-payclaim15-').Replace('test/approvals.test.ts test/remedies.test.ts',"--no-cache $suite")
Push-Location $archive
try { & ([scriptblock]::Create($test)); $code=$LASTEXITCODE } finally { Pop-Location }
exit $code
```

```text
Red
FAIL  test/platform/payout-claim/claim.test.ts > leaves ready and expired payouts untouched for stripe workers
FAIL  test/platform/payout-claim/claim.test.ts > leaves ready and expired payouts untouched for outside-sandbox workers
AssertionError: expected [ 'payout.send' ] to deeply equal [ 'payment.reconcile' ]
Test Files  1 failed (1)
Tests  2 failed | 4 passed (6)
Duration  37.26s (transform 426ms, setup 330ms, import 771ms, tests 26.26s, environment 0ms)

Green
Test Files  3 passed (3)
Tests  13 passed (13)
Duration  80.85s (transform 2.42s, setup 406ms, import 3.56s, tests 69.88s, environment 1ms)
```

I ran the typecheck in the green archive. The initial archive omitted the web module imported by `test/web-client.test.ts`. Including the unmodified dependency from the same revision resolved that harness error.

```powershell
$archive=Join-Path $env:TEMP 'ocp-payclaim15-ed186dc0baa54cb69f9766aed23468b2'
Push-Location $archive
try {
  node node_modules/typescript/bin/tsc --noEmit --incremental false -p apps/api/tsconfig.json
  $code=$LASTEXITCODE
} finally { Pop-Location }
exit $code
```

```text
apps/api/test/web-client.test.ts(5,63): error TS2307: Cannot find module '../../web/src/lib/sandbox-backend' or its corresponding type declarations.
apps/api/test/web-client.test.ts(21,25): error TS7006: Parameter 'input' implicitly has an 'any' type.
apps/api/test/web-client.test.ts(21,32): error TS7006: Parameter 'init' implicitly has an 'any' type.
apps/api/test/web-client.test.ts(37,46): error TS7006: Parameter 'item' implicitly has an 'any' type.
apps/api/test/web-client.test.ts(45,37): error TS7031: Binding element 'id' implicitly has an 'any' type.
```

```powershell
$archive=Join-Path $env:TEMP 'ocp-payclaim15-ed186dc0baa54cb69f9766aed23468b2'
$web=Join-Path $archive web.tar
git archive --format=tar --output=$web fb76183 apps/web/src
if ($LASTEXITCODE) { throw 'web archive failed' }
tar -xf $web -C $archive
if ($LASTEXITCODE) { throw 'web extract failed' }
$mods=Join-Path $archive 'apps/web/node_modules/@sah'
New-Item -ItemType Directory -Path $mods -Force | Out-Null
New-Item -ItemType Junction -Path (Join-Path $mods contracts) -Target (Join-Path $archive 'packages/contracts') | Out-Null
Push-Location $archive
try {
  node node_modules/typescript/bin/tsc --noEmit --incremental false -p apps/api/tsconfig.json
  $code=$LASTEXITCODE
} finally { Pop-Location }
exit $code
```

TypeScript exited 0 with no diagnostics. `git diff --cached --check` passed.

## Contract

No HTTP or schema change. A worker configured for Stripe or an unsupported environment leaves `payout.send` unclaimed. Other eligible work still advances. The worker returns zero when no eligible jobs remain.

## Requests to other lanes

Coordinate the separate PAYWORK handler registration and runtime provider checks. Atlas to arrange independent review, CI and applicable rule 6 approval before merge.

## Known gaps

The claim filter examines configuration. The payout handler retains responsibility for the runtime adapter, test mode, account, authorization and lease validation. No provider identity is inferred from the opaque kernel slot. No live configuration, provider delivery or end-to-end acceptance was exercised.

## Next ticket can start

Yes for independent QA and PAYWORK integration checks. Keep financial activation gated.
