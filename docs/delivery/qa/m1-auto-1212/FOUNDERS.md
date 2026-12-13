# Phase 1 founder checks

Use the reviewed Android and web build for each run. Record the actual commit, time and timezone, tester, surface, order reference, observed amounts, PASS/FAIL/BLOCKED and the filename of redacted evidence. Stop at a mismatch and record it. Do not send account secrets, full dashboard screenshots, card details, pickup codes, personal notifications or device identifiers. Keep the original sandbox and all existing orders intact.

## Abdulrahman — decision record

1. Read [the 40-row worksheet](../h07-decision-review-2026-12-11.md) alongside [the decision log](../../../decision-log.md). Ahmed recorded his review December 11. Record your name, review date and any exceptions by DL number. Confirm or correct each proposed owner assignment.
2. Decide whether goodwill **above $250** must require an Owner and a **different** Finance approver. Ahmed proposed this rule. The current code permits a Lead or Owner plus Finance above $75 even above $250. Reply with your decision or alternative. This review does not approve a money or permission change. If agreed, the new rule still requires implementation, boundary tests at 25,000 and 25,001 cents, separate review and named approval on that change.

## Ahmed — independent setup when a second computer is available

Use a separate computer with Git, Node 24, Docker and repository access. A qualified engineer independent of the changes being verified should perform the setup. Use an empty directory and a new terminal with no project configuration loaded. Do not copy any .env or existing data. The commands below are for Windows PowerShell. Record the computer alias, OS, Node version, commit, Git lockfile blob and exit codes. Stop after any failure and keep redacted output.

```powershell
git clone https://github.com/Sweets-Home/Sweets-Home.git ocp-independent-1212
Set-Location ocp-independent-1212
git switch --detach 825fca9b1bb494671cc684ca8a812bf6a2634998
git rev-parse HEAD
git rev-parse HEAD:package-lock.json
node --version
npm ci
$LASTEXITCODE
npm run typecheck
$LASTEXITCODE
$qaName = 'ocp-clean-' + [guid]::NewGuid().ToString('N')
docker run -d --name $qaName -p 127.0.0.1::5432 -e POSTGRES_HOST_AUTH_METHOD=trust postgis/postgis:16-3.4
docker exec $qaName pg_isready -h 127.0.0.1 -U postgres
```

Wait for “accepting connections” from the last command. Use this fresh loopback-only database on a private development PC. The test harness may reset its own synthetic fixtures. Never point this at another database.

```powershell
$qaPort = (docker port $qaName 5432/tcp) -replace '^127\.0\.0\.1:', ''
if ($qaPort -notmatch '^[0-9]+$') { throw 'Unexpected port' }
$env:DATABASE_URL_TEST_ADMIN = "postgres://postgres@127.0.0.1:$qaPort/postgres"
$env:APP_ENV = 'test'
$env:PAYMENT_PROVIDER = 'fake'
$env:KEEP_TEST_DB = '1'
npm test
$LASTEXITCODE
docker stop $qaName
```

Expect install, typecheck and all suites to exit 0. Record suite totals, any skipped tests and any manual workaround. Leave this isolated container stopped and retained. The command sheet is pending execution on that computer.

## Abdulrahman and Ahmed — one joint Stripe TEST demonstration

Follow [A08 in the acceptance register](../expectations.md#a08--founder-stripe-test-financial-demo) and use the [founder demo prerequisites](../../../runbooks/founder-demo.md) and a **separate clean synthetic demo fixture**. Do not run a seed against a populated database. The fake browser and native QA servers cannot perform this demo. The standalone Stripe contract already passed. Do not repeat it.

Before placing either order, verify **two available $20 Brownie trays for Maker A in Maryland** with no holds. The default fixture has only one. QA must provision the two trays in the separate fresh fixture using the maker-scoped inventory API before the demo. Stop if the starting quantity cannot be verified. Record on hand / held / available as 2 / 0 / 2 initially.

1. Abdulrahman privately verifies the same Stripe TEST account for phone, web, API, worker, listener and dashboard. Check that the listener signing configuration matches the current listener and restart only the dedicated demo API after a change. Verify a signed TEST delivery is accepted and stored before proceeding. The previous $19.08 cancellation showed a full refund but its event delivery returned HTTP 400. Stop if that recurs. Use sandbox persona mode for the installed development build.
2. Ahmed signs in as Buyer One on both the installed Android app and a separate web profile. Abdulrahman signs into a separate PC browser as Maker A. First open the card sheet and dismiss it before saving. Expect an editable basket, no request or charge and no new stock hold. Record the safe before/after counts. Save a successful TEST card and review one $20 Brownie tray. Confirm $21.20, then place once. Check the same order in a separate buyer web window.
3. Abdulrahman waits for the five-minute buffer and accepts only that order. Both verify one $21.20 capture. Confirm stock 1 / 0 / 1. Ahmed privately shows the pickup code on the phone. Abdulrahman enters it on Maker A’s web screen and verifies Completed on both clients. Do not record the code or include it in screenshots. Expect one stock commitment and $16.80 earned. Record the $1.20 service fee, $3.20 commission and actual processor fee separately. In the TEST dashboard resend the original event to the dedicated listener where supported. Verify one economic effect and unchanged balances. Leave this pending if redelivery is unavailable.
4. Ahmed places a second $20 order on web, choosing a new request explicitly if prompted. After the five-minute buffer Abdulrahman accepts. Verify the second capture and stock 0 / 0 / 0 before proceeding. Maker A cancels before pickup, selecting return to stock. Expect one $21.20 capture, one settled $21.20 refund, reversed payable and one stock return. Verify stock 1 / 0 / 1 and net buyer cash $21.20 across the two orders. Check both orders in English and Arabic on the phone and web. On Maker A’s web statement, verify $0 payable for the canceled sale, the reversal reason and aggregate adjustments. The original commission may still be displayed. Use Staff Money trail for the actual maker fee adjustment. Replay the cancellation/refund event using the approved TEST tooling. Verify no second refund, stock return or posting. Keep signed-event evidence and the separate automated proof for ten exact duplicates and distinct events on the same charge pending until verified.
5. In Staff → Money trail, enter each order ID. Match charges, the refund, actual fees, net and balance-transaction references against the TEST dashboard. Record journal IDs, kinds and run IDs for QA. Run reconciliation twice for the Maryland local business day in USD once the provider has reported the movements. Expect both charges and the refund matched, zero open exceptions and unchanged ledger totals. Confirm the buyer has no staff money access. Record both founders' names and date in the meeting notes, with safe references and redacted screenshots. Distinguish missing evidence from a failed observation.

**QA evidence after the demo.** Authorized staff should use the existing read-only GET `/v1/ops/orders/:orderId/money-trail` for each synthetic order. Match the UI journal IDs to `journals[].postings` and the run IDs to `reconciliationRuns[].matches`. Verify balanced journals and that the second sale reverses the $3.20 commission, $1.20 service fee and $16.80 payable, leaving only the actual unrecovered provider fee as a maker adjustment. Retain a redacted extract of the relevant amounts and references only. Individual posting lines are unavailable on the maker statement and staff screen. If staff readback is unavailable, leave this check pending.

## Remaining device help

- For a separate bank cancellation or failure case use an assigned fresh TEST order that requires authentication after maker acceptance. Complete setup authentication first. On the payment challenge choose Cancel for one case and Fail for another if those options exist. Record the original attempt, deadline and status on both clients. Cancellation must not create a second charge or extend time. A replacement card is allowed only after definite failure. If the simulator lacks an action, record BLOCKED. The prior native success and different-card retry already have [separate evidence](../stripe-device-2026-12-11.md).
- For the actual airplane-mode case, wait for a fresh two-unit fixture and QA coordination. On the phone submit once, interrupt connectivity and reconnect, then use the offered recovery or submit action once. Airplane mode alone can leave USB forwarding working. Record whether the API really became unreachable, request ID, one resulting order, one stock hold, no duplicate charge, and restoration of all starting settings. Do not disconnect an unrelated session.
- A small physical Android is required for the outstanding small-screen Arabic case. On a dedicated synthetic order check the entire amount, absolute deadline, leading zero and digit order, focus and spoken order. Record the device size, scale, language, result and redacted capture. Keep the pickup code private. The previous TalkBack follow-up remains closed at the founder's request. iPhone and VoiceOver are deferred to Phase 2.
