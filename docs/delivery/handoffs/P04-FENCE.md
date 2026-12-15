# P04-FENCE · Payment route startup

## Done

CX-3 on `fb76183a5c4cb873c742fe45f6dd49371c7ea565`. Deferred loading `./stripe-routes` until the configured provider and test adapter match, the app environment is supported and the restore fence is off. Both the setup routes and the buyer recheck use this module. A Stripe payment action still requires the buyer check and the deadline check before the response. A missing Stripe module for such an action fails closed. Normal fake registration stays in place. Existing startup probes are unchanged.

## Tests run (commands and results)

PowerShell from the checkout root. The existing startup test and the new route test each reproduced the static import before the change.

```powershell
node --import tsx --test apps/api/test/platform/sandbox-controls.node.ts
node --import tsx --test apps/api/test/payments/fenced-startup/routes.node.ts
```

```text
✖ a fenced API can build its routes without importing the fake adapter or factory
ℹ tests 4
ℹ pass 3
ℹ fail 1
AssertionError [ERR_ASSERTION]: The input was expected to not match the regular expression /payment-factory|fake-provider|stripe/. Input:
'./stripe-routes'

✖ payment routes load Stripe setup only for a matching, unfenced test adapter
ℹ tests 1
ℹ pass 0
ℹ fail 1
AssertionError [ERR_ASSERTION]: loading the module should not register an adapter
true !== false
```

After the change

```powershell
node --import tsx --test apps/api/test/platform/sandbox-controls.node.ts apps/api/test/payments/fenced-startup/routes.node.ts
```

```text
✔ payment routes load Stripe setup only for a matching, unfenced test adapter (1661.9215ms)
✔ the offset clock adds wall elapsed time to a fixed demo start and rejects invalid advances (25.19ms)
✔ only an embedded fake, unfenced sandbox gets an advanceable runtime clock (4.9969ms)
✔ database CLI preflight accepts only explicitly fake, unfenced local sandbox settings (2.2357ms)
✔ a fenced API can build its routes without importing the fake adapter or factory (5119.8501ms)
ℹ tests 5
ℹ pass 5
ℹ fail 0
ℹ duration_ms 6402.0422
```

Additional Windows probe run with Node 26.15.0

```powershell
node --import tsx --test apps/api/test/platform/sandbox-controls.node.ts apps/api/test/platform/resilience.node.ts apps/api/test/payments/fenced-startup/routes.node.ts
```

```text
✖ outbound probe counts and blocks fetch, HTTPS and raw TCP before a provider loads
✖ fenced dependency construction does not import the provider factory or adapter
ℹ tests 11
ℹ pass 9
ℹ fail 2
Error [ERR_UNSUPPORTED_ESM_URL_SCHEME]: Only URLs with a scheme in: file, data, and node are supported by the default ESM loader. On Windows, absolute paths must be valid file:// URLs. Received protocol 'c:'
```

Both failures came from the child scripts in `test/platform/resilience.node.ts`, which interpolate the Windows paths returned by `fileURLToPath` directly into ESM imports. The sandbox-controls test uses URL strings and passed.

For the existing route tests I used the offline mocked transport and the fake sandbox in a fresh archive with a dedicated loopback PostGIS container and `KEEP_TEST_DB=1`. Vitest runs one test file at a time.

```powershell
$ErrorActionPreference='Stop'
$archive=Join-Path $env:TEMP ('ocp-fence15-'+[guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $archive | Out-Null
$tar=Join-Path $archive source.tar
git archive --format=tar --output=$tar fb76183 apps/api apps/web/src packages/contracts packages/domain packages/i18n package.json tsconfig.base.json
if ($LASTEXITCODE) { throw 'archive failed' }
tar -xf $tar -C $archive
if ($LASTEXITCODE) { throw 'extract failed' }
New-Item -ItemType Junction -Path (Join-Path $archive node_modules) -Target (Resolve-Path node_modules).Path | Out-Null
foreach ($where in 'apps/api','apps/web','packages') {
  $mods=Join-Path $archive "$where/node_modules/@sah"
  New-Item -ItemType Directory -Path $mods -Force | Out-Null
  foreach ($p in 'domain','i18n','contracts') {
    New-Item -ItemType Junction -Path (Join-Path $mods $p) -Target (Join-Path $archive "packages/$p") | Out-Null
  }
}
foreach ($file in 'apps/api/src/modules/payments/routes.ts','apps/api/test/payments/fenced-startup/routes.node.ts') {
  $dest=Join-Path $archive $file
  New-Item -ItemType Directory -Path (Split-Path $dest) -Force | Out-Null
  Copy-Item -LiteralPath $file -Destination $dest
}
Write-Output $archive
$test=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-','ocp-fence15-').Replace('test/approvals.test.ts test/remedies.test.ts','--no-cache test/payments/stripe-routes.test.ts test/sandbox-controls.test.ts')
Push-Location $archive
try { & ([scriptblock]::Create($test)); $code=$LASTEXITCODE } finally { Pop-Location }
exit $code
```

```text
Test Files  2 passed (2)
Tests  22 passed (22)
Duration  70.99s (transform 2.70s, setup 292ms, import 4.92s, tests 60.48s, environment 0ms)
```

Typecheck using that same archive

```powershell
$archive=Join-Path $env:TEMP 'ocp-fence15-4309284f8952415996a364be8ba6b5b2'
Push-Location $archive
try {
  node node_modules/typescript/bin/tsc --noEmit --incremental false -p apps/api/tsconfig.json
  $code=$LASTEXITCODE
} finally { Pop-Location }
exit $code
```

TypeScript exited 0 with no diagnostics. To confirm the two Windows errors predate this change, I repeated the archive setup through the package junctions in a fresh location without copying any changed files. This was the command in that untouched `fb76183` archive.

```powershell
Push-Location $archive
try {
  node --import tsx --test apps/api/test/platform/resilience.node.ts
  $code=$LASTEXITCODE
} finally { Pop-Location }
exit $code
```

```text
✖ outbound probe counts and blocks fetch, HTTPS and raw TCP before a provider loads (238.3594ms)
✖ fenced dependency construction does not import the provider factory or adapter (169.6446ms)
ℹ tests 6
ℹ pass 4
ℹ fail 2
Error [ERR_UNSUPPORTED_ESM_URL_SCHEME]: Only URLs with a scheme in: file, data, and node are supported by the default ESM loader. On Windows, absolute paths must be valid file:// URLs. Received protocol 'c:'
```

## Contract

No wire changes. Eligible fake and Stripe test setups retain both payment method routes, both buyer payment action routes and the raw event route. The new test checks route presence, the 401 response to an unauthenticated setup request and the 404 response with no registered setup. Neither an unsupported environment nor a provider mismatch loads the Stripe module. Restore with Stripe configuration never loads it, including a synthetic matching adapter. Existing fake restore behavior remains under the credential-free fenced adapter.

## Requests to other lanes

Atlas to arrange independent review, CI and applicable rule 6 sign-off. CX-1 can track Windows import portability for the two unrelated resilience probes in their own scope. No probe was modified here.

## Known gaps

The Windows resilience child scripts still fail with the same ESM path error as the base. All new route checks use synthetic metadata and the existing offline suite uses its mocked transport. No real provider, credential entry, live traffic or restore drill was used.

## Next ticket can start

Yes for independent review. Check the unchanged resilience probes on the CI platform before integrating.
