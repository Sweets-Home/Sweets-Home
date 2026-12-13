# M1-NATIVE13 · PARTIAL

December 12, 2026 ET (December 13 UTC). Integrated main 801bbb0a2d810105f7b3972be3b4e9956041fd7b. Windows, Next and Edge 158.0.4370.61, or installed Samsung SM-S928U1 Android 17 development app via ADB. Metro 8086 came from 96831cb3 with identical apps/mobile, packages and lockfile to main. Native shell binary revision unknown. Synthetic fixtures only, loopback, separate retained PostgreSQL databases, fake payments. No Stripe SDK conclusions. Each PASS covers only the stated observation.

## Browser checks formerly blocked

| Case | Result | Observation and evidence |
|---|---|---|
| Edit during acknowledgement | PASS | Sign both tabs in first. Hold checkout response while tab B adds Ghorayeba. After tab A continues browsing the basket still has both lines at quantity one. One order, one hold and zero charges. [Readback](probe/edit.json) and probe/edit-*.png. |
| Losing session repeats intentionally | PASS | Two independent contexts submitted different intents together. One order until the losing session navigated back to its preserved basket, removed the unsent line, recreated the same draft and explicitly chose Send a new request. Third POST linked to winner. Two confirmed, two successful test charges and zero remaining stock after API acceptance. [Readback](repeat/parallel.json) and repeat/*.png. Direct full reload originally returned the receipt and timed out at the basket selector [BLOCKED probe](probe/parallel.json). Runner now uses app navigation. No claim of a repeat directly from that receipt or a physical second device. |

## Samsung

PNG names below are in [native](native). UIAutomator snapshots have paired JSON. Rapid countdown screens also used foreground-checked ADB taps and status-masked screencaps. The original sandbox was untouched. Browser and native results are distinct.

| Check | Result | Observed result and evidence |
|---|---|---|
| Lookup outage and removing a maker | PASS | HTTP 503 on recent lookup. No order or hold. Removed Date while warning visible, reviewed only Ghorayeba. outage, choices, removed, onlyb, outage-state.txt. |
| Synthetic sign-in interruption | PASS | 401 before processing left no order. Returned as Buyer One, then 401 instead of a committed 201. Same buyer recovered the single $15.90 request 593588b5… with one hold. Canceled before acceptance, no payment and all three held counts zero. before401, post401, recovered, free and matching .txt readbacks. |
| Actual session expiry and unchanged first intent | BLOCKED | Injected responses bypass real expiry. No initial transmitted ID capture before commit. |
| Delivery eligibility and departure | PASS | API rejected 21128, accepted 21236 for $4.50. Native Maker A started delivery, buyer API confirmed first, native maker completed it. One dual handoff, one $25.70 payment. ready, departed, delivered, [history](worlds/deliver.json). |
| Buyer cancels before departure | PASS | Native prompt quoted $4.50. Settled that amount, retained $21.20. before-terms, before-refund, [history](worlds/before.json). |
| Buyer cancels after API departure | PASS | Native prompt quoted zero, charged $25.70 with no refund. after-terms, after-canceled, [history](worlds/after.json). |
| Lost provider response | PASS | Verifying without Retry, then confirmed on the original attempt after advancing the fixture clock. verifying, verified, [history](worlds/unknown.json). Cross-client restart remains open. |
| Decline and retry | PASS | Added a new sandbox test card in Retry. One definite failure followed by one success for $21.20. failed, retry-card, paid, [attempts](worlds/retry.json). |
| Bank panel close and simulated success | PASS | Closed before Continue to bank, original action remained available. Reopened, continued and approved test check. Same payment succeeded once. bank, bank-choice, bank-result (intermediate), bank-paid, [history](worlds/bank.json). |
| Simulated bank failure and timeout | PASS | Fail test bank check offered Retry with stock held. Advanced 30 minutes. Canceled without charge and hold released. bank-failed, retry-expired, [history](failure/bank.json). |
| Maker buffer and expiry | PASS | At 4:59 empty queue and maker 404. At 5:00 visible with relative and absolute deadline. At 35:00 expired, no attempt, held 1 → 0. hidden, released, pending, expired, [history](worlds/window.json). |
| Maker expired receipt | FAIL | Open new request as maker and leave detail open through expiry. [Receipt](native/expired.png) says “You receive $16.80” and “You were not charged”. [Earnings](native/expired-earnings.png) shows zero. Expected no promised income and maker-facing copy. OrderDetail only distinguishes canceled in the amount label. |
| Pickup | PASS | Maker confirmed on phone, waited for buyer API confirmation, then Picked up. One handoff. pickup-wait, picked, [history](worlds/lock.json). Fixture name lock does not imply wrong-code testing. |
| Isolation | PASS | Other buyer received 404 on each sampled order via API. No conclusion about all native account transitions. |

World orders were prepared through the API. Each JSON identifies its order, intent, payment attempts, simulation time and readbacks. The fake charge counter includes unsuccessful attempts. Frozen time makes countdown seconds reset between polls. Replacing the database at one URL sometimes showed the prior build suffix, a connection warning or the previous buyer receipt until Done and refresh. Same synthetic buyer and build throughout these transitions. Match order IDs and step records, not banner suffix alone. No real upgrade or stale-account conclusion.

## Replay in a disposable checkout

Use Node 24, installed workspace dependencies, Docker with cached postgis/postgis:16-3.4, Python with Pillow and one selected Android QA device. Keep private configuration out. Use fresh output names and a separate test app profile. Use the tracked m1-auto-1212 fixture only. It stops its own container and retains data. Set PLAYWRIGHT_MODULE and CHROMIUM_BIN to local Playwright and Edge paths.

```powershell
$q = 'docs/delivery/qa/m1-native13'
node --import tsx "$q/browser.mts" newweb edit parallel
$stop = Join-Path $env:TEMP ([guid]::NewGuid().ToString())
node --import tsx "$q/server.mts" $stop
# In a separate shell create that stop file when finished before running worlds.
node --import tsx "$q/worlds.mts" newworlds deliver before after unknown retry bank window lock
node --import tsx "$q/worlds.mts" newfailure bank
```

Use the sandbox build with EXPO_NO_DOTENV=1, EXPO_OFFLINE=1, EXPO_PUBLIC_APP_MODE=sandbox and EXPO_PUBLIC_API_URL=http://localhost:33817. Select the single USB device locally with `$env:OCP_QA_DEVICE=(adb -d get-serialno).Trim()`. After selecting the device, list `adb -s $env:OCP_QA_DEVICE reverse --list`. If 33817 is occupied stop and preserve it. Otherwise run `adb -s $env:OCP_QA_DEVICE reverse --no-rebind tcp:33817 tcp:33817`. Use the same no-replacement procedure for Metro if needed (device 8083 to host 8086 in this run). Afterward verify the targets and remove only mappings created by this run with `adb -s $env:OCP_QA_DEVICE reverse --remove tcp:33817` and similarly for 8083 if created. Use the same checkout HEAD for the server and driver, and keep English selected. The driver now requires the sandbox banner and the first eight hex characters of that checkout's HEAD. On the empty chooser run `python "$q/native/steps.py" '@newchooser' 'Buyer One*'`. Use My orders only after creating a request. Verify the sandbox and order before any tap. Keep session files local. For server.mts use empty files in the generated private controlDirectory. Create outage before duplicate lookup, remove that flag after removing the maker, then arm before401 before submission and after401 before returning to the basket. Read back the owned fixture only. For worlds, recreate the corresponding step-N.txt in increasing numeric order in the new output directory **one at a time** after the associated UI action. Wait for each JSON update. Never preload steps. Stop with the next numbered stop command. Leave original orders and configuration alone.

## Open scope

Carry forward the [prior verdict](../m1-android-web-closeout-2026-12-11/FINAL-VERDICT.md), [device checklist](../../../qa/p1-device-checklist.md) and [founder tasks](../m1-auto-1212/FOUNDERS.md) except where independently superseded. Outstanding examples include the receipt defect, native verification across restart and web, physical interruption, code lock, small Android and full accessibility, private Stripe TEST including payment sheet and bank cancellation, independent machine setup and decisions. TalkBack follow-up stopped by request. iOS deferred to Phase 2. These results do not close the milestone.
