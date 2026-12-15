# Run from the root with PowerShell 7, Node 24, installed dependencies and cached PostGIS.
# Supply reviewed local commit IDs in dependency order. All files come from committed trees.
[CmdletBinding(DefaultParameterSetName='Full')]
param(
  [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{40}$')][string]$Base,
  [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{40}$')][string[]]$Heads,
  [Parameter(ParameterSetName='Offset')][switch]$OffsetOnly,
  [Parameter(ParameterSetName='Delivery')][switch]$DeliveryOnly,
  [Parameter(ParameterSetName='Execution')][switch]$ExecutionOnly,
  [Parameter(ParameterSetName='Full')][switch]$Full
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
  git archive --format=tar "--output=$archive" $tree -- apps/api apps/web/src packages tsconfig.base.json package.json package-lock.json
  tar -xf $archive -C $stage.FullName
} finally {
  $env:GIT_INDEX_FILE = $previousIndex
}
New-Item -ItemType Junction -Path (Join-Path $stage.FullName 'node_modules') -Target $deps | Out-Null
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'fee-proof.ts.txt') -Destination (Join-Path $stage.FullName 'apps/api/test/plan04-fee.test.ts')
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'delivery-proof.ts.txt') -Destination (Join-Path $stage.FullName 'apps/api/test/plan04-delivery.test.ts')
$hasBoth = (Test-Path (Join-Path $stage.FullName 'apps/api/test/payments/recovery/fixture.ts')) -and (Test-Path (Join-Path $stage.FullName 'apps/api/src/modules/ledger/payouts/index.ts'))
if ($hasBoth) {
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'offset-proof.ts.txt') -Destination (Join-Path $stage.FullName 'apps/api/test/plan04-offset.test.ts')
} elseif ($OffsetOnly) { throw 'Missing PAY or REC source' }
$execution = $hasBoth -and (Test-Path (Join-Path $stage.FullName 'apps/api/src/modules/ledger/execution/index.ts'))
if ($execution) {
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'execution-proof.ts.txt') -Destination (Join-Path $stage.FullName 'apps/api/test/plan04-execution.test.ts')
} elseif ($ExecutionOnly) { throw 'Missing PAY, REC or EXEC source' }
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
    $cases = @('test/ledger.test.ts','test/approvals.test.ts','test/remedies.test.ts','test/reconciliation.test.ts','test/maker-cancel-recon.test.ts')
    $cases += Get-ChildItem test/payments -Recurse -Filter '*.test.ts' | Where-Object {
      $_.FullName -match '[/\\](payout-retry\.test\.ts|(partial-refunds|credit|recovery|cases|payouts|execution|bank)[/\\])'
    } | ForEach-Object { [IO.Path]::GetRelativePath($PWD.Path, $_.FullName).Replace('\','/') }
    if (Test-Path 'test/platform/governance') { $cases += @('test/platform/governance','test/identity.test.ts') }
    $cases += 'test/plan04-fee.test.ts','test/plan04-delivery.test.ts'
    if ($execution) { $cases += 'test/plan04-execution.test.ts' }
    if ($DeliveryOnly) { $cases = @('test/plan04-delivery.test.ts') }
    if ($hasBoth -and !$DeliveryOnly) { $cases += 'test/plan04-offset.test.ts' }
    if ($OffsetOnly) { $cases = @('test/plan04-offset.test.ts') }
    if ($ExecutionOnly) { $cases = @('test/plan04-execution.test.ts') }
    Write-Output "Suites $cases"
    node ../../node_modules/vitest/vitest.mjs run --reporter=verbose @cases
    if ($LASTEXITCODE) { throw 'Integration tests failed' }
  } finally {
    docker stop $id | Out-Null
  }
} finally {
  Pop-Location
}
