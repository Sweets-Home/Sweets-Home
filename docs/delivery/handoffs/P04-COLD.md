# P04-COLD · Windows mobile support tests

## Done

Noor, CL-1, `/root/guardcorr`, epoch 1 on `codex/P04-COLD`. Atlas bound `cold15-01a25dc5-owner` at `2b294858835e67f19dbacf9ebf4707fae0bbeb33`. Requested `gpt-6.3-astra` with `xhigh` reasoning. Runtime confirmation was unavailable. This P1 test fix addresses the Windows timeout in [review 6349864838](https://github.com/Sweets-Home/Sweets-Home/pull/196#pullrequestreview-6349864838).

On a cold Jest cache, the first OrderDetail render triggered React Native's lazy ScrollView getter. In a diagnostic copy, the getter took 4689 ms to load 116 modules, starting with the preset's ScrollView mock. Loading Text took another 464 ms. After resolving the native dependencies the same diagnostic reached the error assertion in 176 ms. A separate instrumented single-test run timed out during render and left an open process, which I stopped. All diagnostic changes stayed outside the submitted source.

The suite now reads only the ScrollView export during module setup. It uses the existing preset. No extra render, API request or preliminary test runs. The hooks, routes, test order, interactions, assertions and five-second timeout are unchanged.

## Tests run (commands and results)

Windows, Node 24.22.1. Each measured suite used a fresh archive, local package junctions, one Jest process and no transform cache. Base was `fb76183a5c4cb873c742fe45f6dd49371c7ea565`. The combined run used #198 `30e2c6b1981a696a95553048730c4e52c57852f9` and #196 `c01969317e114546d4851dda8be56a7980bd3f20`. The patch applied cleanly to #198. Combined support test blob `c94f4d3c95b28b0b06c039d1245ce32a5d393b48`.

Run from each archive's `apps/mobile` directory.

```powershell
$env:PATH="$env:USERPROFILE/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin;$env:PATH"
$env:NODE_OPTIONS='--max-old-space-size=1024'
$env:EXPO_OFFLINE='1'
$env:EXPO_NO_TELEMETRY='1'
node -p "require.resolve('@sah/contracts')"
node ../../node_modules/jest/bin/jest.js --runInBand --runTestsByPath __tests__/support.test.tsx --verbose --no-color --no-cache
node ../../node_modules/typescript/bin/tsc --noEmit --incremental false -p tsconfig.json
```

The first run used unchanged main. Both corrected runs included the typecheck. The contract paths resolved inside each archive.

```text
Base before changes, exit 1
● does not show maker tools through a deep link to another maker
Exceeded timeout of 5000 ms for a test.
Tests:       1 failed, 29 passed, 30 total
Time:        23.612 s

Base plus P04-COLD, Jest and TypeScript exit 0
Tests:       30 passed, 30 total
Time:        19.959 s

#198 plus #196 and P04-COLD, Jest and TypeScript exit 0
Tests:       32 passed, 32 total
Time:        22.025 s
```

To prepare fresh copies from this commit, run the following in the checkout root. Use `$variant='base'`, `'fixed'` or `'combined'`.

```powershell
$archive=Join-Path $env:TEMP ("ocp-cold15-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $archive | Out-Null
$ref=if ($variant -eq 'combined') { '30e2c6b' } else { 'fb76183' }
git archive $ref --format=tar -o "$archive/mobile.tar" -- tsconfig.base.json package.json package-lock.json apps/mobile packages/domain packages/contracts packages/i18n
tar -xf "$archive/mobile.tar" -C $archive
if ($variant -eq 'combined') {
  git archive c019693 --format=tar -o "$archive/contract.tar" -- packages/contracts
  tar -xf "$archive/contract.tar" -C $archive
  git diff --output="$archive/support.patch" fb76183 HEAD -- apps/mobile/__tests__/support.test.tsx
  git -C $archive apply --check "$archive/support.patch"
  git -C $archive apply "$archive/support.patch"
} elseif ($variant -eq 'fixed') {
  Copy-Item -LiteralPath 'apps/mobile/__tests__/support.test.tsx' -Destination "$archive/apps/mobile/__tests__/support.test.tsx" -Force
}
New-Item -ItemType Junction -Path "$archive/node_modules" -Target (Resolve-Path node_modules).Path | Out-Null
foreach ($where in 'apps/mobile','packages') {
  $mods=Join-Path $archive "$where/node_modules/@sah"
  New-Item -ItemType Directory -Path $mods | Out-Null
  foreach ($p in 'domain','i18n','contracts') {
    New-Item -ItemType Junction -Path "$mods/$p" -Target "$archive/packages/$p" | Out-Null
  }
}
Set-Location "$archive/apps/mobile"
```

## Contract

None. No app or shared package changes.

## Requests to other lanes

Atlas owns publication, independent review, current checks and integration with #198 and #196.

## Known gaps

Timings are local observations. These synthetic Jest checks provide no installed app, physical device, database, provider or integrated product acceptance evidence.

## Next ticket can start

Yes for independent review of this test change and the combined candidate.
