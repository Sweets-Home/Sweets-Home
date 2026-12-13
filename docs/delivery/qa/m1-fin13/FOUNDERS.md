# Phase 1 founder checklist · Android and web

## Abdulrahman

1. For #167, #168 and the financial evidence PR, check the latest head and base have independent QA and successful checks. Switch from Draft to Ready for review when appropriate. Have a different eligible write-access reviewer review and approve the exact diff. Use ordinary merge only. If main changes, refresh independent review before the next merge. Record merge SHAs.
2. Check [40 decisions](../h07-decision-review-2026-12-11.md) against the [decision log](../../../decision-log.md). Send date, owner corrections and exceptions by DL number. Ahmed's earlier review is recorded. Decide whether goodwill over $250 needs Owner plus a distinct Finance person. Current goodwill allows Lead or Owner plus distinct Finance. Cash already requires Owner and Finance there.
3. With Ahmed choose the current generic no-charge buyer explanation or an approved list of specific customer-safe reasons. Keep private staff text internal. Record any English/Arabic wording corrections. Any policy change needs separate implementation and review.

## Ahmed · independent setup

Use another clean development machine on the agreed merged SHA. This supersedes the earlier passwordless database command. Use PowerShell 7, Git, Docker, Node 24 and genuine PostgreSQL **16** pg_dump and pg_restore on PATH. Use a clean shell without project configuration, credentials or preloaded database URLs. Do not copy .env. Stop on missing tools. If the Windows restore child cannot start, record the error and use a supported Linux host with PowerShell 7 and PG16 clients. Do not skip tests.

```powershell
$ErrorActionPreference = 'Stop'
$folder = 'ocp-clean-' + [guid]::NewGuid().ToString('N')
git clone --branch main --single-branch https://github.com/Sweets-Home/Sweets-Home.git $folder
if ($LASTEXITCODE) { throw 'Clone failed' }
Set-Location $folder
git rev-parse HEAD
git rev-parse HEAD:package-lock.json
node --version
foreach ($tool in 'pg_dump','pg_restore') {
  $version = & $tool --version
  if ($LASTEXITCODE -or $version -notmatch 'PostgreSQL\) 16\.') { throw "Need PG16 $tool" }
}
npm ci
if ($LASTEXITCODE) { throw 'Install failed' }
npm run typecheck
if ($LASTEXITCODE) { throw 'Typecheck failed' }
$env:POSTGRES_PASSWORD = [guid]::NewGuid().ToString('N')
try {
  $container = docker run -d --name $folder -p 127.0.0.1::5432 -e POSTGRES_PASSWORD postgis/postgis:16-3.4
  if ($LASTEXITCODE) { throw 'Database start failed' }
  try {
    for ($i=0; $i -lt 60; $i++) {
      docker exec $container pg_isready -h 127.0.0.1 -U postgres
      if ($LASTEXITCODE -eq 0) { break }
      Start-Sleep -Seconds 1
    }
    if ($i -eq 60) { throw 'Database unavailable' }
    $binding = docker port $container 5432/tcp
    if ($binding -notmatch '^127\.0\.0\.1:(\d+)$') { throw 'Unexpected binding' }
    $env:DATABASE_URL_TEST_ADMIN = "postgres://postgres:$($env:POSTGRES_PASSWORD)@127.0.0.1:$($Matches[1])/postgres"
    $env:APP_ENV = 'test'
    $env:PAYMENT_PROVIDER = 'fake'
    $env:KEEP_TEST_DB = '1'
    npm test
    if ($LASTEXITCODE) { throw 'Test failed' }
  } finally { docker stop $container }
} finally {
  $env:POSTGRES_PASSWORD = $null
  $env:DATABASE_URL_TEST_ADMIN = $null
}
```

Expect a clean install, typecheck and tests with exit 0. Report machine alias, OS, Node version, both hashes, totals, skips, exit codes and any workaround. Keep logs private and share only redacted errors. The stopped container is retained. This procedure is pending independent execution.

## Both founders · supervised checks

- Confirm the integrated build with QA. For [physical checks](../m1-auto-1212/FOUNDERS.md#remaining-device-help), Ahmed uses Android, Abdulrahman the PC. Only run outstanding physical cases against designated synthetic orders. Record loss of connectivity and recovery without a duplicate, legibility and digit order on smaller Android in both languages at enlarged text. Restore settings. Report accessibility and Arabic usability issues. The skipped TalkBack evidence follow-up stays partial. iPhone and VoiceOver move to Phase 2.
- Abdulrahman privately confirm the correct Stripe TEST listener accepts and stores a signed event on the intended account. Stop on any HTTP 400 or wrong account. Do not share configuration. Use [joint TEST instructions](../m1-auto-1212/FOUNDERS.md#abdulrahman-and-ahmed--one-joint-stripe-test-demonstration) and [demo runbook](../../../runbooks/founder-demo.md) only on a separately prepared fixture. Ahmed dismisses setup once then completes the Android purchase. Abdulrahman accepts and verifies pickup on web. Use a second web purchase for maker cancellation with stock return. Expect two $21.20 captures, one $21.20 settled refund, $16.80 earned on pickup, cancellation reversal and one stock return. Reconcile twice with actual fees, redeliver once and verify no additional effect. Use separate assigned TEST orders for challenge cancellation and failure.
- Record tester, time with zone, build, device, safe references, observed versus expected amounts, result and redacted evidence filename for each. Stop at the first discrepancy. No pickup codes, private notes, card data, keys or raw logs. Final QA must match evidence to the integrated build and outstanding matrix before acceptance.
