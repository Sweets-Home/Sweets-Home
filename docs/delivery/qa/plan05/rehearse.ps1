# PowerShell 7, Node 24, installed workspaces and the locally cached PostGIS image.
[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{40}$')][string]$Base,
  [Parameter(Mandatory)][ValidateSet('isolated')][string]$Mode,
  [Parameter(Mandatory)][ValidateSet('all')][string]$Scenario
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$root = git rev-parse --show-toplevel
if ((git rev-parse "$Base^{commit}") -cne $Base) { throw 'Expected an exact commit' }
if ((node -p "process.versions.node.split('.')[0]") -ne '24') { throw 'Requires Node 24' }
$deps = (Resolve-Path ($env:P05_DEPS ?? (Join-Path $root 'node_modules'))).Path
$out = (New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ('p05-' + [guid]::NewGuid().ToString('N')))).FullName
Write-Output "Evidence folder $out"
node --test "$PSScriptRoot/controls.test.mjs"
$baseline = '3f6df3582a69e0937871e87a667ea731f85ad281'
function New-RehearsalStage([string]$sha, [string]$label) {
  $stage = (New-Item -ItemType Directory -Path "$out/$label").FullName
  git archive --format=tar "--output=$stage/source.tar" $sha -- apps/api apps/web/src/lib packages tsconfig.base.json package.json package-lock.json docs/delivery/qa/plan04 docs/delivery/qa/plan04-integrated docs/delivery/qa/plan04-final
  tar -xf "$stage/source.tar" -C $stage
  New-Item -ItemType Junction -Path "$stage/node_modules" -Target $deps | Out-Null
  foreach ($relative in 'apps/api','packages/contracts','packages/i18n','packages/domain') {
    $links = New-Item -ItemType Directory -Path "$stage/$relative/node_modules/@sah" -Force
    foreach ($lib in 'domain','contracts','i18n') {
      if ($relative -ne "packages/$lib") {
        New-Item -ItemType Junction -Path "$($links.FullName)/$lib" -Target "$stage/packages/$lib" | Out-Null
      }
    }
  }
  return $stage
}

function Invoke-RehearsalTests([string]$name, [string[]]$tests) {
  $report = "$env:QA_OUTPUT/$name.json"
  node ../../node_modules/vitest/vitest.mjs run --no-cache --maxWorkers=1 --reporter=default --reporter=json "--outputFile.json=$report" @tests
  $result = Get-Content -LiteralPath $report -Raw | ConvertFrom-Json
  if (!$result.success -or !$result.numPassedTests -or $result.numPassedTests -ne $result.numTotalTests) { throw "Incomplete $name" }
  Write-Output "$name $($result.numPassedTests)/$($result.numTotalTests)"
}

function Invoke-FinanceDrill([string]$stage) {
  $qa = "$stage/docs/delivery/qa"
  foreach ($item in @(@('payout','plan04-integrated'), @('recovery','plan04-final'))) {
    Copy-Item -LiteralPath "$qa/$($item[1])/finance.ts.txt" -Destination "test/p05-$($item[0]).test.ts"
    Invoke-RehearsalTests "tests-$($item[0])" @("test/p05-$($item[0]).test.ts")
    Move-Item -LiteralPath "$stage/finance.json" -Destination "$stage/$($item[0]).json"
  }
  Copy-Item -LiteralPath "$qa/plan04/delivery-proof.ts.txt" -Destination 'test/p05-delivery.test.ts'
  Copy-Item -LiteralPath "$qa/plan04/fee-proof.ts.txt" -Destination 'test/p05-fee.test.ts'
  Invoke-RehearsalTests 'tests-F1-F2-F8' @('test/p05-delivery.test.ts','test/p05-fee.test.ts','test/payments/partial-refunds/refunds.test.ts')
}

# One private local test server per invocation. The server and all fresh run databases
# remain available for inspection after shutdown. No shared connection or automatic sweep.
$server = docker run --pull=never -d -p 127.0.0.1::5432 -e POSTGRES_HOST_AUTH_METHOD=trust postgis/postgis:16-3.4
if ($server -notmatch '^[0-9a-f]{64}$') { throw 'No isolated PostGIS server' }
try {
  $binding = docker port $server 5432/tcp
  if ($binding -notmatch '^127\.0\.0\.1:(\d+)$') { throw 'Unexpected PostGIS binding' }
  $env:DATABASE_URL_TEST_ADMIN = "postgres://postgres@127.0.0.1:$($Matches[1])/postgres"
  $env:KEEP_TEST_DB = '1'
  $env:APP_ENV = 'test'
  $env:PAYMENT_PROVIDER = 'fake'
  for ($i = 0; $i -lt 60; $i++) {
    try { docker exec $server pg_isready -q -h 127.0.0.1 -U postgres; if (!$LASTEXITCODE) { break } } catch { }
    Start-Sleep -Seconds 1
  }
  if ($i -eq 60) { throw 'PostGIS did not start' }
  foreach ($label in 'baseline','candidate') {
    $sha = if ($label -eq 'baseline') { $baseline } else { $Base }
    $env:QA_BUILD = $sha
    $env:QA_TREE = git rev-parse "$sha^{tree}"
    $env:QA_OUTPUT = New-RehearsalStage $sha $label
    Write-Output "$label $sha $env:QA_TREE"
    Push-Location "$env:QA_OUTPUT/apps/api"
    try {
      Invoke-FinanceDrill $env:QA_OUTPUT
      if ($label -eq 'candidate') {
        Copy-Item -LiteralPath "$PSScriptRoot/drill.test.ts.txt" -Destination 'test/p05-drill.test.ts'
        Copy-Item -LiteralPath "$PSScriptRoot/verify.mjs" -Destination 'test/verify.mjs'
        Copy-Item -LiteralPath "$PSScriptRoot/verify.d.mts" -Destination 'test/verify.d.mts'
        foreach ($set in 'A','B') {
          foreach ($plan in 'basic','premium') {
            $env:QA_SET = $set
            $env:QA_PLAN = $plan
            Invoke-RehearsalTests "tests-$set-$plan" @('test/p05-drill.test.ts')
          }
        }
      }
    } finally { Pop-Location }
  }
} finally {
  docker stop $server | Out-Null
  Write-Output "Retained stopped server $server"
}
node "$PSScriptRoot/collect.mjs" $out
