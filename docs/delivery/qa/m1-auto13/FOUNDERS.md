# Phase 1 · Abdulrahman and Ahmed

All steps below are pending unless a previous record is explicitly linked. Use separate synthetic users, fake payments for rehearsals and Stripe **TEST** only for the joint provider demonstration. Never send credentials, signing details, card data, pickup codes or unredacted screens.

## Now

1. **Ahmed** · If you have write access and did not author [#163](https://github.com/Sweets-Home/Sweets-Home/pull/163), open Files changed and review the waiting notice fix and its tests. Check the independent review covers the current head and main. If satisfied, use Review changes → Approve → Submit review. If ineligible, a different write-access reviewer must do this. **Abdulrahman** · Use the normal merge only after GitHub clears all checks and reviews. Record the merge SHA. Stop if the head or base moved until review is refreshed.
2. **Abdulrahman** · Read the [40 decisions and owners](../h07-decision-review-2026-12-11.md) against the [decision log](../../../decision-log.md). Ahmed's December 11 review is already recorded. Reply with your review date and any exceptions by DL number, confirming or correcting the proposed owners. Decide whether goodwill above $250 requires an Owner plus a different Finance approver. The current sandbox allows Lead or Owner plus separate Finance above $75. The stricter cash refund rule was tested separately. Any policy change requires its own implementation, tests and named approval.
3. **Both** · Confirm whether the buyer should see the existing localized explanation that our team could not place this maker's request and no charge occurred, or a more specific customer-safe reason selected by staff. The entered free text is an internal audit note. See [the buyer view](fourth/reject-reason.png). Never copy internal notes into a customer response.

## When the second computer is available

**Ahmed** or another qualified independent engineer should use a separate machine with Windows PowerShell, Git, Node 24, Docker and repository access. Use a private development machine, a fresh directory and no project environment loaded. Wait for the integrated revision to be ready. Do not copy a configuration file. This runs repository tests on a brand-new isolated database. Stop and retain the first error if anything fails.

```powershell
$ErrorActionPreference = 'Stop'
$folder = 'ocp-clean-' + [guid]::NewGuid().ToString('N')
git clone --branch main --single-branch https://github.com/Sweets-Home/Sweets-Home.git $folder
if ($LASTEXITCODE) { throw 'Clone failed' }
Set-Location $folder
git rev-parse HEAD
git rev-parse HEAD:package-lock.json
node --version
npm ci
if ($LASTEXITCODE) { throw 'Install failed' }
npm run typecheck
if ($LASTEXITCODE) { throw 'Typecheck failed' }
$container = docker run -d --name $folder -p 127.0.0.1::5432 -e POSTGRES_HOST_AUTH_METHOD=trust postgis/postgis:16-3.4
if ($LASTEXITCODE) { throw 'Database startup failed' }
try {
  for ($i=0; $i -lt 60; $i++) {
    docker exec $container pg_isready -h 127.0.0.1 -U postgres
    if ($LASTEXITCODE -eq 0) { break }
    Start-Sleep -Seconds 1
  }
  if ($i -eq 60) { throw 'Database unavailable' }
  $binding = docker port $container 5432/tcp
  if ($binding -notmatch '^127\.0\.0\.1:(\d+)$') { throw 'Unexpected database binding' }
  $env:DATABASE_URL_TEST_ADMIN = "postgres://postgres@127.0.0.1:$($Matches[1])/postgres"
  $env:APP_ENV = 'test'
  $env:PAYMENT_PROVIDER = 'fake'
  $env:KEEP_TEST_DB = '1'
  npm test
  $testExit = $LASTEXITCODE
  Write-Output "Test exit $testExit"
} finally {
  docker stop $container
}
```

Expected install, typecheck and tests exit 0. Record computer alias, OS, Node, both Git hashes, commands, exit codes, totals, skips and any workaround. The container stays stopped and retained. Do not troubleshoot by resetting Docker.

## Book a joint session with QA

1. **Abdulrahman** · Connect and unlock the Samsung, open the installed portal, keep other apps and floating windows offscreen and run `adb devices -l`. Tell QA whether it shows one device. No need to send the serial number. Wait for QA to verify the isolated build, market, and starting quantities. Do not reuse earlier port commands or start a purchase yet.
2. **Ahmed** · Use the phone as Buyer One. Abdulrahman uses a separate PC buyer profile and a private maker window. Follow [the remaining device steps](../m1-auto-1212/FOUNDERS.md#remaining-device-help) with QA controlling the interruption and simultaneous submit. A lost reply must leave one request, one hold and at most one charge. For the smaller physical Android record device size, locale, scale, readable totals, times and digit order. Restore settings. The prior TalkBack artifact request remains stopped.
3. **Abdulrahman** · Privately resolve the previous TEST webhook HTTP 400 with the dedicated listener and matching signing configuration. Verify a signed event is accepted, stored and linked on the correct TEST account before continuing. Stop if unsuccessful. No secrets in chat. QA must prepare a separate clean demo with two available $20 trays and no holds. Do not reseed an existing environment.
4. **Both** · Follow [the joint demo and evidence checklist](../m1-auto-1212/FOUNDERS.md#abdulrahman-and-ahmed--one-joint-stripe-test-demonstration) and [runbook](../../../runbooks/founder-demo.md). Ahmed dismisses card setup first, then places the first order on Android. Abdulrahman accepts after the buffer and verifies pickup on web. Place the second order from web and cancel as maker with stock return. Expect two $21.20 captures, one settled $21.20 refund, $16.80 earned on the first order, reversal on the second and exactly one stock return. Reconcile twice, compare the actual fees and check signed redelivery has no second effect. Use separate assigned TEST orders for bank challenge cancel and failure. Fake checks and the earlier standalone contract do not satisfy these steps.

For each case send only tester, time and zone, build, surface, safe order/payment references, expected and observed amounts, result and redacted evidence filename. Stop at the first mismatch. iPhone and VoiceOver are scheduled for Phase 2.
