# Run from the root with PowerShell 7, Node 24, installed dependencies and cached PostGIS.
# Supply reviewed local commit IDs in dependency order. All files come from committed trees.
param(
  [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{40}$')][string]$Base,
  [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{40}$')][string[]]$Heads,
  [ValidateSet('browser','registered','baseline','regression','finance','native','approvals','mixed')][string]$Mode='registered'
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$root = (git rev-parse --show-toplevel)
$deps = (Resolve-Path (Join-Path $root 'node_modules')).Path
$dir = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ('p04-' + [guid]::NewGuid().ToString('N')))
$stage = New-Item -ItemType Directory -Path (Join-Path $dir.FullName 'stage')
$previousIndex = $env:GIT_INDEX_FILE
try {
  $env:GIT_INDEX_FILE = Join-Path $dir.FullName 'index'
  git read-tree $Base
  foreach ($head in $Heads) {
    $ancestor = git merge-base $Base $head
    if ($ancestor -eq $head) { continue }
    $patch = Join-Path $dir.FullName ($head + '.patch')
    git diff --binary --full-index "--output=$patch" $ancestor $head -- apps packages
    if ((Get-Item $patch).Length -gt 0) {
      git apply --cached --whitespace=error $patch
    }
  }
  $tree = git write-tree
  Write-Output "Base $Base heads $Heads tree $tree"
  $archive = Join-Path $dir.FullName 'source.tar'
  git archive --format=tar "--output=$archive" $tree -- apps/api apps/web packages tsconfig.base.json package.json package-lock.json
  tar -xf $archive -C $stage.FullName
} finally {
  $env:GIT_INDEX_FILE = $previousIndex
}
New-Item -ItemType Junction -Path (Join-Path $stage.FullName 'node_modules') -Target $deps | Out-Null
# Resolve workspace libraries from the staged commits, even when root dependencies are linked.
foreach ($relative in 'apps/api','apps/web','packages/contracts','packages/i18n','packages/domain') {
  $links = New-Item -ItemType Directory -Path (Join-Path $stage.FullName "$relative/node_modules/@sah") -Force
  foreach ($lib in 'domain','i18n','contracts') {
    if ($relative -ne "packages/$lib") {
      New-Item -ItemType Junction -Path (Join-Path $links.FullName $lib) -Target (Join-Path $stage.FullName "packages/$lib") | Out-Null
    }
  }
}
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'journey.mts') -Destination (Join-Path $stage.FullName 'apps/api/journey.mts')
if ($Mode -eq 'browser') {
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'browser.mts') -Destination (Join-Path $stage.FullName 'apps/api/browser.mts')
}
$env:QA_TREE = $tree
$env:QA_OUTPUT = $dir.FullName
Write-Output "Evidence folder $($dir.FullName)"
Push-Location $stage.FullName
try {
  node node_modules/typescript/bin/tsc --noEmit -p apps/api
  $id = docker run --pull=never -d --name ('ocp-p04-' + [guid]::NewGuid().ToString('N')) -p 127.0.0.1::5432 -e POSTGRES_HOST_AUTH_METHOD=trust postgis/postgis:16-3.4
  if ($id -notmatch '^[0-9a-f]{64}$') { throw 'No isolated container' }
  try {
    $binding = docker port $id 5432/tcp
    if ($binding -notmatch '^127\.0\.0\.1:(\d+)$') { throw 'Unexpected binding' }
    $env:DATABASE_URL_TEST_ADMIN = "postgres://postgres@127.0.0.1:$($Matches[1])/postgres"
    $env:KEEP_TEST_DB = '1'
    $env:APP_ENV = 'test'
    $env:PAYMENT_PROVIDER = 'fake'
    for ($i = 0; $i -lt 60; $i++) {
      try { docker exec $id pg_isready -q -h 127.0.0.1 -U postgres; if (!$LASTEXITCODE) { break } } catch { }
      Start-Sleep -Seconds 1
    }
    if ($i -eq 60) { throw 'PostGIS did not start' }
    Set-Location apps/api
    if ($Mode -eq 'finance') {
      Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'finance.ts.txt') -Destination 'test/f04-rehearsal.test.ts'
      node ../../node_modules/vitest/vitest.mjs run test/f04-rehearsal.test.ts
      if ($LASTEXITCODE) { throw 'Finance rehearsal failed' }
      Get-Content -Raw (Join-Path $dir.FullName 'finance.json')
    } elseif ($Mode -eq 'mixed') {
      foreach ($suite in 'bridge','tender') {
        if (!(Test-Path "test/payments/$suite")) { throw "Missing $suite" }
      }
      node ../../node_modules/vitest/vitest.mjs run test/payments/bridge/ test/payments/tender/ test/approvals.test.ts test/platform/plan04/
      if ($LASTEXITCODE) { throw 'Mixed payment and settlement regression failed' }
    } elseif ($Mode -eq 'approvals') {
      node ../../node_modules/vitest/vitest.mjs run test/approvals.test.ts
      if ($LASTEXITCODE) { throw 'Approvals regression failed' }
    } elseif ($Mode -eq 'regression') {
      $suites = @('test/ledger.test.ts','test/approvals.test.ts','test/remedies.test.ts','test/reconciliation.test.ts',
        'test/maker-cancel-recon.test.ts','test/identity.test.ts','test/payments/payout-retry.test.ts',
        'test/platform/governance','test/platform/plan04')
      $suites += Get-ChildItem test/payments -Directory | ForEach-Object { 'test/payments/' + $_.Name + '/' }
      foreach ($suite in $suites) { if (!(Test-Path $suite)) { throw "Missing $suite" } }
      Write-Output "Suites $suites"
      node ../../node_modules/vitest/vitest.mjs run @suites
      if ($LASTEXITCODE) { throw 'Integrated regression failed' }
    } else {
      node --import tsx journey.mts $Mode
      if ($LASTEXITCODE) { throw 'Journey check failed' }
    }
  } finally {
    docker stop $id | Out-Null
  }
} finally {
  Pop-Location
}
