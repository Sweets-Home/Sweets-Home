# P04-PAYOUTREF · Keep Finance history independent of payout startup

## Done

Maya, CX-3, `/root/desk15`, epoch 1 on `codex/P04-PAYOUTREF`, from main `0265bc156fce75079fe67326ef0e330361ff35a1`. Atlas bound `payoutref15-01a25dc5-owner` at `f804df507a9aaa1a6a2f864e9a7fb3536a2cc4b2`. P1, Plan 04 step 4, requested `gpt-6.3-astra` with `xhigh` reasoning. Runtime confirmation unavailable.

I reproduced [the #202 startup finding](https://github.com/Sweets-Home/Sweets-Home/pull/202#pullrequestreview-6350787496) on current main and on the local combination with #202. The Finance batch projection needed only the reference formatter. It now imports that function directly from `ledger/execution/reference.ts`, which has no dependencies. The fake adapter imports and re-exports the same function for existing consumers. No provider, route, authorization, ledger or worker logic changed.

## Tests run (commands and results)

Windows PowerShell, Node 24.22.1. I tested isolated archives of main and the clean merge tree with #202 `2f7fad24627b2ebe259f91e3ee3c89e811b8ec7f`. No branch merge. The new probe builds the real server under the restore fence. It rejects resolution of the payout adapter and bridge, confirms the ledger route is present and checks that the payout desk stays unavailable. The #202 probe is unchanged.

Run from this checkout with a fresh temporary directory. The setup below includes the two web imports used by the API tests. My first typecheck of the API-only archive failed with TS2307 for `sandbox-backend` and derivative implicit-any errors. I extracted the two unchanged web files from each corresponding tree and linked the same local packages before repeating the checks.

```powershell
$ErrorActionPreference='Stop'
$base='0265bc156fce75079fe67326ef0e330361ff35a1'
$worker=git merge-tree --write-tree $base 2f7fad24627b2ebe259f91e3ee3c89e811b8ec7f
if ($worker -ne 'bc518866b510e7120ff577429d7360329a63ecf8') {throw 'unexpected candidate'}
$root=Join-Path $env:TEMP ('ocp-payoutref15-'+[guid]::NewGuid().ToString('N'))
$env:PATH="$env:USERPROFILE/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin;$env:PATH"
$env:NODE_OPTIONS='--max-old-space-size=1024'
foreach($variant in 'main','worker') {
  $dir=Join-Path $root $variant
  New-Item -ItemType Directory -Path $dir | Out-Null
  $tree=if ($variant -eq 'main') { $base } else { $worker }
  git archive -o "$dir/source.tar" $tree -- apps/api apps/web/src/lib/sandbox-backend.ts apps/web/src/lib/sandbox-config.ts packages package.json tsconfig.base.json docs/delivery/qa/m1-gw13/test.ps1
  if($LASTEXITCODE){throw 'archive'}
  tar -xf "$dir/source.tar" -C $dir
  if($LASTEXITCODE){throw 'unpack'}
  New-Item -ItemType Junction -Path "$dir/node_modules" -Target (Get-Item -LiteralPath node_modules).Target | Out-Null
  $mods=Join-Path $dir 'apps/api/node_modules/@sah'
  New-Item -ItemType Directory -Path $mods | Out-Null
  foreach ($p in 'domain','i18n','contracts'){ New-Item -ItemType Junction -Path "$mods/$p" -Target "$dir/packages/$p" | Out-Null }
  New-Item -ItemType Junction -Path "$dir/apps/web/node_modules" -Target "$dir/apps/api/node_modules" | Out-Null
  Copy-Item -LiteralPath apps/api/test/payments/payout-ref -Destination "$dir/apps/api/test/payments" -Recurse
}
```

Before the change, each of these commands exited 1 with one failed test. Both resolution hooks reported `apps/api/src/modules/ledger/execution/fake.ts`.

```powershell
Push-Location "$root/main/apps/api"
try { node --import tsx --test test/payments/payout-ref/startup.node.ts } finally { Pop-Location }
Push-Location "$root/worker/apps/api"
try { node --import tsx --test test/platform/payout-worker/fence.node.ts } finally { Pop-Location }
```

I then applied the three implementation files to each temporary tree and ran the following checks.

```powershell
foreach($variant in 'main','worker') {
  foreach($file in 'desk/batches.ts','execution/fake.ts','execution/reference.ts') {
    $path='apps/api/src/modules/ledger/'+$file
    Copy-Item -LiteralPath $path -Destination "$root/$variant/$path" -Force
  }
}
Push-Location "$root/main/apps/api"
try { node --import tsx --test test/payments/payout-ref/startup.node.ts } finally { Pop-Location }
Push-Location "$root/worker/apps/api"
try {
  node --import tsx --test --test-concurrency=1 test/platform/resilience.node.ts test/platform/sandbox-controls.node.ts test/payments/fenced-startup/routes.node.ts test/platform/payout-worker/fence.node.ts test/payments/payout-ref/startup.node.ts
} finally { Pop-Location }
foreach($variant in 'main','worker') {
  Push-Location "$root/$variant"
  try {
    node node_modules/typescript/bin/tsc --noEmit --incremental false -p apps/api
    "tsc $variant exit $LASTEXITCODE"
    if ($LASTEXITCODE) {throw 'typecheck failed'}
  } finally {Pop-Location}
}
```

```text
main startup        tests 1, pass 1, fail 0
#202 startup group  tests 13, pass 13, fail 0
tsc main exit 0
tsc worker exit 0
```

I ran the Finance desk and reference tests against the corrected main archive. The existing harness used the cached PostGIS 16-3.4 image, a fresh loopback-only database, synthetic fixtures, fake payments and `KEEP_TEST_DB=1`. It stopped its own container and ran no sweep.

```powershell
Push-Location "$root/main"
try {
  $script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-payoutref15-').Replace('test/approvals.test.ts test/remedies.test.ts', '--no-cache --maxWorkers=1 test/payments/desk test/payments/payout-ref')
  & ([scriptblock]::Create($script))
  exit $LASTEXITCODE
} finally {Pop-Location}
```

```text
Test Files  2 passed (2)
     Tests  14 passed (14)
  Duration  40.30s
kept sah_test_b145e54e96da for inspection
```

## Contract

No HTTP changes. `fakeRef(attemptId)` remains exported by `ledger/execution/fake.ts`. For attempt `5ccaaea7-f60f-4341-9932-aa2283bc8e57` both imports return `fake_payout:5ccaaea7-f60f-4341-9932-aa2283bc8e57`. The desk regression also checks references across failed and paid attempts.

## Requests to other lanes

Atlas to publish and obtain independent QA and required CI for this correction. Rerun the unchanged #202 startup check and refresh that review on its updated base. The new Node startup check runs separately from Vitest.

## Known gaps

Local synthetic checks only. No hosted CI, deployment, provider dispatch, bank receipt, worker activation or milestone acceptance. The combined tree is temporary evidence for #202.

## Next ticket can start

Yes for independent review. #202 integration still requires fresh validation on its actual base. I hand off the local source to Atlas for publication.
