# Phase 1 automation supplement · December 12, 2026

**PARTIAL** for this test assignment. **BLOCKED** for milestone exit. These are observed checks under individual rows of the [accepted matrix](../m1-android-web-closeout-2026-12-11/ACCEPTANCE-MATRIX.md). A separate reviewer must assess this supplement. The 50 overlapping open rows in that audit are not reduced mechanically by the number of tests below.

Source `825fca9b1bb494671cc684ca8a812bf6a2634998`, Windows, Node 24.21.0, Chromium 159 and Firefox 118, real Next web app and API using fake payments. Each run used a fresh isolated PostGIS 16-3.4 container on a random loopback port, a repository-owned test database and synthetic data. The harness created only new worlds. No prior sandbox was reset. Orders and stock in the new databases were retained, containers stopped. The execution date in New York is December 12. Machine timestamps in JSON are UTC and cross midnight. The fake market clock starts December 7. Native phone and live Stripe are excluded from this browser/API run.

## Browser results

Each linked JSON includes build, intent submissions, order references and stock snapshots. The screenshots beside it are synthetic app content captured from isolated browser contexts. No personal desktop, Stripe credentials or real cards were used.

| Requirement and expected outcome | Actual observation | Result and evidence |
|---|---|---|
| A01, D24. Failed recent lookup must require an explicit choice | One blocked GET, no ordinary placement, POST or stock change. Try again restored review. One order after Place request. | [PASS](retry-1/result.json) · [warning](retry-1/unavailable.png) |
| D24. Send anyway may submit once | No POST until the explicit choice. One held tray and zero attempts. | [PASS](anyway-1/result.json) |
| D25. Editing the basket invalidates the outage prompt | Removed Brownie while warning visible. Send anyway disappeared. Only Maker B had an order after fresh review. | [PASS](remove-1/result.json) · [review](remove-1/fresh-review.png) |
| D25. Both tabs add and submit without Web Locks | Firefox reported no Web Locks. Both tabs added a box. Two checkout POSTs used the same ID. One Maker B order held two boxes, no charge. | [PASS](tabs-1/result.json) · [basket](tabs-1/two-tabs.png) |
| A07, D26. Show the changed town on first review | Maker changed pickup to Towson. First review showed Towson without any checkout POST or hold. | [PASS](town-1/result.json) · [review](town-1/new-town.png) |
| A07, D18. Require fresh price consent for Maker A without blocking B | Review showed $20.00 → $22.00 and $23.32 total. Only B had a held order before assent. A followed on explicit revision. Same synthetic card across both requests. | [PASS](price-2/result.json) · [change](price-2/changed.png) |
| A07, D21. Peanut addition at unchanged price requires fresh consent | Explicit peanut change. No order or attempt until revised placement. One held order, same fake card. | [PASS](peanut-2/result.json) · [change](peanut-2/changed.png) |
| A01, E12, D16. HTTP 401 before commit | Intercepted the first checkout before sending it to the API. After signing in as the same buyer and opening Basket, both submissions had the same ID and there was one checkout. | [PASS](pre401-3/result.json) |
| A01, E12, D16. HTTP 401 after commit | Returned 401 to the browser after the API returned 201. One order already existed. Sign-in recovered it with one total POST. Both 401 cases exercise the client response path using synthetic HTTP faults. | [PASS](post401-3/result.json) |
| A01, D20. Lose a successful reply and recover | Withheld an actual 201. Used Recover earlier request, reloaded and observed the same receipt with one POST, one hold, no payment. No storage clearing or physical network toggle. | [PASS](lost-4/result.json) · [interruption](lost-4/lost-reply.png) |
| D09. Reach final placement by keyboard | From review, Tab reached Place request with a solid 3px focus outline. Enter submitted once. Prior navigation used automated clicks. | [PASS](keyboard-2/result.json) · [focus](keyboard-2/keyboard-focus.png) |
| A05, A12. Verify staff amounts and local-day windows | Founder A saw a $21.20 fake charge and $16.80 pending payable. March 8 and November 1 produced 23 and 25 hours. Two December 7 runs each matched one movement with no open exceptions and unchanged order, stock and attempt snapshots. | [PASS](finance-3/result.json) · [trail](finance-3/trail.png) · [spring](finance-3/day-1.png) · [fall](finance-3/day-2.png) |
| A07. New cross-contact disclosure requires fresh review | The changed receipt identified possible cross-contact with peanut. Zero orders until the revision. One order after fresh consent using the original fake card. | [PASS](cross-5/result.json) · [change](cross-5/changed.png) |
| A07. Pickup changes after review at the same price | The receipt showed Perry Hall and Towson. No order until the explicit revised request. | [PASS](move-5/result.json) · [change](move-5/changed.png) |

## API results

- **PASS** [A01 restart before either maker admission](restart.json). A child process registered the purchase through the production registration function, committed and exited before either child was admitted. A second Node process rebuilt the API against that same isolated database. History reported processing with both makers pending. The scheduled job completed both. Replaying the same request returned the original two orders, two holds and zero attempts. This is a controlled process boundary using server injection, without a phone restart or external HTTP server kill.
- **PASS** [delivery handoff](delivery-checked.json). The maker covered 21236 and excluded 21128. Fee $4.50, total $25.70. Repeated departure retained the first timestamp. Buyer confirmation alone left the order confirmed. Maker confirmation completed it, including a repeat confirmation. One successful payment, $21.30 owed, no remaining hold.
- **PASS** [customer cancellation before departure](delivery-checked.json). A repeated cancellation resulted in exactly one settled $4.50 refund and $16.80 owed.
- **PASS** [customer cancellation after departure](delivery-checked.json). No refund. $21.30 owed, no remaining hold.
- **PASS** [A09 response boundaries](delivery-checked.json). Maker order read returned 404 at 4:59 and pending at 5:00. Accept was offered one millisecond before the deadline. At exactly 30 minutes acceptance returned 409 and the worker expired the order. Stock returned to one available, zero held, zero payment attempts. These are deterministic API timings. Physical screen timing remains open.

## Applicability and gaps

- Current main contains exactly the [reviewed basket fix](https://github.com/Sweets-Home/Sweets-Home/pull/155#pullrequestreview-6298849480), blob `94148e7392b34607287a80b6a3944606674746de`. That file is the only apps/packages change from 7ff4c9bb. Four earlier English/Arabic Samsung basket amounts apply to this code. Full D08 actions remain open.
- The [December 11 Samsung Stripe report](../stripe-device-2026-12-11.md) at ca91abb has no subsequent app, package or root dependency changes. Reuse its full $19.08 maker refund, different-card retry and original-attempt bank success within their actual limits. The refund event failed signature verification. The successful attempts did not exercise cancellation or failure of the bank challenge, PaymentSheet dismissal or the joint founder demonstration.
- The [human steps](FOUNDERS.md) cover the second computer, decision review, TEST demo, smaller device and remaining device assistance. The stopped TalkBack artifact follow-up remains closed and PARTIAL. iPhone/VoiceOver remain deferred to Phase 2.
- Still open under the prior [verdict](../m1-android-web-closeout-2026-12-11/FINAL-VERDICT.md) are cross-client and physical-device equivalents, simultaneous phone/web claims, delayed acknowledgement with concurrent edits, client views during admission locks and staff recovery, dispatch and retry timing including unknown and late outcomes, concurrent revision and duplicate-prompt edits, fulfillment lock/unlock and support views, broad keyboard and accessibility coverage, finance corrections, remedy thresholds and maker/customer visibility, restricted queues, later imports, restored frontend rehearsal and named approvals. No complete A01–A12 row is inferred. The stale waiting notice remains open. These are engineering and evidence gaps in addition to founder tasks.

## Android preflight — BLOCKED

ADB initially had no devices. It then detected Samsung SM-S928U1. The isolated fake backend auto12-825fca9b was reachable on the PC, Metro reported running, and the temporary USB routes were present. UIAutomator found zero portal nodes and the display subsequently dozed. No new native case, app launch, purchase, screen capture, font change or bundle change was performed by this runner. I stopped the owned backend and retained its database sah_test_9f88fb9ce632. The two temporary routes were removed and zero routes verified, matching the start of this run. The original bundle value from December 11 was not verified. The user's Metro terminal remains theirs to close. Wait for a new coordinated run before using the phone.

## Execution and diagnostics

Run from the repository root with Node 24, installed workspace dependencies and the local Docker image postgis/postgis:16-3.4. This PC reused installed dependency directories and local workspace links. No clean-machine claim. Run one Next instance per checkout. Set PLAYWRIGHT_MODULE and AXE_CORE_PATH to absolute installed Playwright index.mjs and axe.min.js paths, CHROMIUM_BIN to the browser executable, FIREFOX_PLAYWRIGHT_MODULE and FIREFOX_BIN to the compatible Firefox pair. Use a new output label for every browser run. The helper creates only fresh PostgreSQL containers. Retain failed output for diagnosis.

```powershell
$qa = 'docs/delivery/qa/m1-auto-1212'
node --import tsx "$qa/web.mts" retry retry-new
node --import tsx "$qa/delivery.mts" fresh
node --import tsx "$qa/restart.mts" fresh
```

For web.mts substitute the mode from the result JSON and a fresh label. After execution the browser runner received a reporting guard so a later teardown exception cannot preserve PASS. No successful run reported a teardown error. The original restart proof wrote restart.json. The retained runner now takes a fresh label to prevent a rerun overwriting that report. The [first delivery attempt](delivery-first.json) reached the API but used the wrong refund amount column and deadline field. The corrected report joins refund reservations and uses the order view deadline. Early browser selectors expected [different price](price-1/result.json) and [allergen](peanut-1/result.json) button wording, a [buyer homepage for staff](finance-2/result.json) and [automatic navigation after transport loss](lost-2/result.json). These are retained harness blocks. The later attempts use Review updated offer, the staff landing route and explicit recovery. A browser trace showing a button alone does not verify native behavior.
