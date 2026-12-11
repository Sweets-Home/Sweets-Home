# Local QA only. Does not edit .env, install dependencies, or stop the original Metro.
$ErrorActionPreference = 'Stop'
$qaMobileProject = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../../../apps/mobile'))
$qaExpoCli = [System.IO.Path]::GetFullPath((Join-Path $qaMobileProject '../../node_modules/expo/bin/cli'))
if (-not (Test-Path -LiteralPath $qaExpoCli)) { throw 'Existing Expo CLI is unavailable' }
$env:EXPO_PUBLIC_APP_MODE = 'sandbox'
$env:EXPO_PUBLIC_API_URL = 'http://localhost:33741'
$env:EXPO_NO_DOTENV = '1'
$env:EXPO_OFFLINE = '1'
# Only this new terminal's process environment; no private value is read or printed.
foreach ($qaStripeVariable in @('STRIPE_SECRET_KEY','STRIPE_WEBHOOK_SECRET','EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY','NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY')) {
    Remove-Item -LiteralPath ('Env:' + $qaStripeVariable) -ErrorAction SilentlyContinue
}
Set-Location -LiteralPath $qaMobileProject
Write-Output 'Starting isolated QA Metro on 8083, with fresh fake API 33741. Leave Metro 8081 unchanged.'
& node $qaExpoCli start $qaMobileProject --dev-client --localhost --port 8083
