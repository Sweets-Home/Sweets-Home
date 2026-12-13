# Phase 1 Android and web follow-up · PARTIAL

December 12–13, 2026 Eastern. UTC timestamps are host observations. The fake sandbox clock starts December 7. All databases are separate retained fixtures on loopback. No Stripe SDK or live payment test. The Samsung SM-S928U1, Android 17, ran the installed development app. ADB checked the foreground package before taps. Captures in [native](native) mask the status area and were visually inspected. A transient notification during navigation is excluded. Binary revision unknown. Edge 158.0.4370.61 ran Next through Playwright on Windows. Browser results are separate.

## Cross-device run

Main e0545e4ef7c7cb48ed1b994e04f716a81c95831a after #165. Metro on 8086 used 96831cb3 with matching mobile, packages and lockfile. The only product delta to 6d15ab14 was the expired/declined maker detail in #166. None of these buyer checks exercises that branch. [Paired state, references and payment IDs](paired/readback.json). PNG stems below refer to native unless prefixed with paired.

| Case | Result | Actual and evidence |
|---|---|---|
| D06 / A02 payment verification across app restart | PASS | API staged lost response. Order 7133ab90… showed Payment being verified. Force-stopped only the QA app, verified the process was absent, opened Edge, then reopened Android and signed back in as Buyer One. Same reference and status on all three. One original attempt confirmed at $21.20 on both after 60s fixture advance. unknown, paired/verifying, reopened, confirmed, paired/confirmed. Steps 1–3. |
| A01 simultaneous phone and web submission | PASS | Advanced beyond the previous duplicate window. Both reviewed one $21.20 tray with stock two. Web POST waited inside the test server until native POST arrived 2.817s later. Different intent IDs. One additional order 5efa9e35…, one hold and no new charge. Phone explicitly attributed the submission to the other device. After API acceptance exactly one additional successful payment. Steps 9–13, ready, paired/ready, claimed, paired/race, held, second (transition), accepted, paired/second. |
| A10 one-sided then dual pickup | PASS | Native buyer waited. Simulated maker via API confirmed. Same screen automatically changed to Picked up without stale waiting copy. One dual handoff and one tray still available. waiting, picked, paired/pickup, step 14. Web checked outcome by loading the detail, not continuous polling. |

The prior synthetic Ghorayeba line on the test profile was temporarily removed for the matched basket under the prior scoped permission. Restored quantity one through Discover after removing the unsent tray. See basket-with-prior and restored.

## Integrated maker and basket run

Main 6d15ab1403c403e06db942eedc9ebbd7e59b632b after #166. Clean offline dependencies and fresh Metro cache on 8089. Verified the Android bundle referenced localhost:33821 and the new maker text. [Orders, attempts, intents and stock](receipts/readback.json). Three initial setup POSTs through the driver count in submitted. Remaining checkout POSTs came from the phone.

| Case | Result | Actual and evidence |
|---|---|---|
| #166 terminal maker detail | PASS | Opened pending A request, advanced through expiry. Declined another on the Samsung with a synthetic reason. Repeated expiry in Arabic and reopened the same decline. No promised maker income, both locales identify the buyer as uncharged. Earnings zero. Five trays available, zero holds, zero attempts. Steps 1–8, maker-pending, expired-en/ar, declined-en/ar, zero-en/ar. Human language sign-off remains separate. |
| D05 two makers / #162 total | PASS | Submitted once from phone. Two holds. One maker accepted and the other declined via API. Result refreshed from $0 to A $21.20 charged, B not charged, total $21.20. Steps 8–11, pair-review, pair-sent, pair-final. |
| D18 and D21 consecutive revisions | PASS | New two-maker review. Repriced A through catalog. Phone showed $20 to $22 and $21.20 to $23.32. While revised terms were open, declared peanut at the same price. Attempting old terms caused a new warning and fresh review including peanut. B stayed held once. No A order until explicit final Place request. A confirmed $23.32, B declined. Steps 12–19, prior-terms, price-change, price-only, peanut-block, peanut-current, peanut-accepted, peanut-final. Button wording observed was Place request. |
| Buyer separation | PASS | Buyer Two had an empty My orders on the phone and received 404 via API for every sampled order. isolated, steps 19–20. Limited to synthetic buyer scope. |
| D17 full maker cancellation | PASS for settlement | On the test order fb3eee58… maker selected return to stock then confirmed. One [settled refund](receipts/refunds.txt), $23.32. Both receipts reflected full reversal. Stock 3 → 4, no holds. Steps 19–20, stock-choice, maker-refund, buyer-refund. |
| D17 adjustment label | FAIL | On that same order go to Maker A → Earnings → Adjustments. [English](native/statement.png) and [Arabic](native/statement-ar.png) show unrecovered_processor_cost next to a negative $0.98. Expected localized card processing fee description. MakerStatement renders the reason directly. No numeric discrepancy observed. |

## Process checks on 6d15ab14

Each read starts a fresh Node process using the sandbox Fastify driver with in-process HTTP injection and a new database pool. IPC passes owned test fixture identity only. No project configuration is forwarded. Parent keeps the fake provider and job coordinator for payments. This covers process recreation across requests, not a power loss during an individual transaction.

- **PASS A01** [Delayed maker](backstop/admission.json). Locked B stock, submitted via a child process, HTTP 202. A new process found the same processing checkout with A only. Released the lock. Concurrent job drains still showed one at 29,999 ms. At 30,000 ms two orders existed. Draining again left those same IDs, one hold each and no payment. [Initial probe](delayed/admission.json) expected recovery at 10s and failed. Corrected to the 30s policy in apps/api/src/policy.ts.
- **PASS A02** [Queued](restarts/queued.json) and [prepared](restarts/prepared.json) canceled after a fresh API start with no provider call. [Sent](restarts/sent.json) had a capture before local application. Cancellation followed by duplicate delivery settled one $21.20 refund and released stock.
- **PASS A03/A04 subset** [Decline](restarts/retry.json) and [bank action](restarts/auth.json) stopped offering recovery actions at the five-minute boundary before draining expiry. Fresh post-drain buyer and maker reads agreed on cancellation. No second attempt. The fake charge counter includes failed and unresolved attempts.

## Replay

Use a clean checkout, Node 24, cached postgis/postgis:16-3.4, Docker, installed workspace dependencies and a separate sandbox app profile. Use fresh output labels. No private configuration. For dual set PLAYWRIGHT_MODULE to a local Playwright module and CHROMIUM_BIN to Edge. Run commands from the [handoff](../../handoffs/M1-CROSS13.md) sequentially. For phone tests use offline Expo dev client with EXPO_NO_DOTENV=1, EXPO_PUBLIC_APP_MODE=sandbox and EXPO_PUBLIC_API_URL=http://localhost:33821. Follow [USB no-replacement instructions](../m1-native13/RESULTS.md) with device API 33821 and the selected Metro port. Original paired run forwarded device 33817 to host 33821. Verify current sandbox checkout banner and isolated database before input.

For each interactive runner use its new directory. Recreate the corresponding step-N.txt files manually one at a time after the matching phone action, waiting for each sequence number in readback.json. Never copy steps in advance. In paired, open first order on Android, close for web, reopen before recover, prepare both baskets after clock steps, arm web before tapping Place request, finish after receipt, accept, confirm on phone before maker. In receipts open maker requests before expiry, decline the second on phone, then use Buyer One for the two successive two-maker runs. Price after original review, peanut after opening the price revision. Cancel the new $23.32 order as maker before step 19. For a read-only refund check in the owned test container use `SELECT r.id,s.seller_order_id,r.status,s.amount_minor,r.provider_object_id FROM refunds r JOIN refund_reservations s ON s.id=r.reservation_id`. Stop via final stop step, remove only newly created routes. The offline verifier reads the published records. It does not interpret screenshots.

## Still open

Carry forward [mandatory gaps](../m1-android-web-closeout-2026-12-11/FINAL-VERDICT.md), [earlier subsets](../m1-auto13/RESULTS.md) and [founder checks](../m1-auto13/FOUNDERS.md) unless independently superseded. #163–166 have merged. This supplement does not certify every lock, retry, delayed reconciliation, allocator or role combination, real sign-in expiry, physical radio loss, pickup lock UI, small phone, complete accessibility, native Stripe TEST flows and webhook delivery, independent setup or decisions. TalkBack follow-up stopped by request. iOS deferred. No full milestone verdict change.
