# Run from the repository root with PowerShell 7, local dependencies and cached PostGIS.
param(
  [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{40}$')][string]$Base,
  [ValidatePattern('^[a-f0-9]{40}$')][string[]]$Heads = @()
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$candidate = git rev-parse --verify "$Base^{commit}"
foreach ($head in $Heads) {
  $tree = git merge-tree --write-tree $candidate $head
  if ($tree -notmatch '^[a-f0-9]{40}$') { throw 'Expected a clean merged tree' }
  $candidate = git commit-tree $tree -p $candidate -p $head -m 'Local verification only'
}
$runner = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ('p04-credit-' + [guid]::NewGuid().ToString('N')))
$harness = Join-Path $PSScriptRoot '../plan04-integrated'
Copy-Item -LiteralPath (Join-Path $harness 'journey.mts') -Destination $runner.FullName
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'credit-delivery.ts.txt') -Destination (Join-Path $runner.FullName 'finance.ts.txt')
$script = Join-Path $runner.FullName 'check.ps1'
Copy-Item -LiteralPath (Join-Path $harness 'check.ps1') -Destination $script
& $script -Base $candidate -Heads $candidate -Mode finance
