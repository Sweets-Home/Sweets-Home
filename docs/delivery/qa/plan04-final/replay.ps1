# Run from the repo root in PowerShell 7 with Node 24 and the cached test image.
param([Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{40}$')][string]$Base)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$runner = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ('p04-drill-' + [guid]::NewGuid().ToString('N')))
foreach ($file in 'check.ps1','journey.mts') {
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot "../plan04-integrated/$file") -Destination $runner.FullName
}
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'finance.ts.txt') -Destination $runner.FullName
& (Join-Path $runner.FullName 'check.ps1') -Base $Base -Heads $Base -Mode finance
