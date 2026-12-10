# Final case results

Recorded 2026-12-10T03:24:47.684466+00:00. {'PASS': 13, 'FAIL': 3, 'BLOCKED': 15}. Three failed scenarios arise from two P1 product defects.

PASS is scoped to the surface and subcase stated. BLOCKED means no pass is claimed.

| Case | Result | Android | Web | API |
|---|---|---|---|---|
| ADB detection | PASS | PASS | BLOCKED | BLOCKED |
| Cancellation before acceptance | PASS | PASS | PASS | PASS |
| Maker decline | PASS | PASS | BLOCKED | PASS |
| Full maker-cancellation refund | PASS | PASS | BLOCKED | PASS |
| Declined-card retry | PASS | PASS | PASS | PASS |
| Bank authentication success | PASS | PASS | PASS | PASS |
| Bank authentication cancellation | FAIL | FAIL | FAIL | FAIL |
| Bank authentication failure | FAIL | FAIL | FAIL | FAIL |
| Payment-sheet cancellation | PASS | PASS | PASS | PASS |
| Duplicate submissions | PASS | PASS | BLOCKED | PASS |
| Interruption / restart recovery | PASS | PASS | BLOCKED | PASS |
| Two-maker outcomes and receipt | FAIL | FAIL | BLOCKED | PASS |
| Delivery coverage | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| Delivery fees | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| Delivery departure | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| Delivery handoff | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| Delivery cancellation | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| Account isolation | PASS | PASS | BLOCKED | PASS |
| Stock accuracy | PASS | PASS | BLOCKED | PASS |
| English layout | PASS | PASS | PASS | BLOCKED |
| Arabic layout | PASS | PASS | PASS | BLOCKED |
| Phone-submitted two-maker purchase (checklist 5) | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| Initial native failure fixture | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| TalkBack | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| iPhone / VoiceOver | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| Concurrent browser-tab UI | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| Airplane mode / network-off at submit | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| Maximum font size | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| Bilingual copy approval | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| Other browser/device matrix | BLOCKED | BLOCKED | BLOCKED | BLOCKED |
| Complete keyboard-only web journey | BLOCKED | BLOCKED | BLOCKED | BLOCKED |

## DEVICE — ADB detection

**PASS**. Initial adb devices -l detected authorized Samsung SM-S928U1 / Android 17. Reconnected after a real USB interruption; final detection also succeeded.

## CANCEL — Cancellation before acceptance

**PASS**. Native and web each canceled a newly submitted held order. No attempts or refunds on either; native order recovered after force-stop before cancellation.

Order references: `2c2b68c3-7a52-4ced-bfa9-0921c4a8c415`, `c4ebd591-d3b2-40b9-945d-c30337692dea`.

Evidence: [native-canceled-order.png](native-canceled-order.png), [web-ar-canceled.jpg](web-ar-canceled.jpg).

## DECLINE — Maker decline

**PASS**. Maker A opened the new native request, entered a synthetic reason and declined. Server status declined, zero payment attempts. Separate two-maker B decline was driven through API.

Order references: `f0f32c0f-9453-414f-a2a8-4d9a60d35d7a`, `d7a53f93-d178-4b6e-8cd9-b4dfa8b719f1`.

Evidence: [verified-native-decline-reason.png](verified-native-decline-reason.png), [verified-native-maker-declined.png](verified-native-maker-declined.png).

## REFUND — Full maker-cancellation refund

**PASS**. Native Maker B chose return to stock and confirmed cancellation in Arabic. Exactly one settled 1590-cent full refund; buyer native screen then displayed refunded in full. Separate API-driven full refund also settled once.

Order references: `bf017ad8-c359-404b-bb87-3f978671dd53`, `017639a4-c6cd-4cf0-91f0-9f3a35218933`.

Evidence: [verified-native-maker-cancel-confirm.png](verified-native-maker-cancel-confirm.png), [verified-native-buyer-refund-result.png](verified-native-buyer-refund-result.png).

## RETRY — Declined-card retry

**PASS**. Native and web each selected a new successful TEST card after a generic decline. Each retained its order and has exactly two attempts: one definite failure and one succeeded capture.

Order references: `4d7e9933-e3ad-4efc-b3ee-2a9b21eb6f7c`, `b365809a-94b5-43ad-afa6-f0fe2bc077db`.

Evidence: [verified-native-retry-confirmed.png](verified-native-retry-confirmed.png), [web-retry-confirmed.jpg](web-retry-confirmed.jpg).

## BANK-SUCCESS — Bank authentication success

**PASS**. Actual Stripe TEST challenges completed through native Secure Checkout activity and through web. Each order retained one original PaymentIntent and one capture. Native challenge is SDK UI, including its bank WebView; it is not a mobile browser test.

Order references: `c81fcd95-e0cc-4851-bcbe-45bfa4309370`, `bf017ad8-c359-404b-bb87-3f978671dd53`.

Evidence: [verified-native-3ds-challenge-loaded.png](verified-native-3ds-challenge-loaded.png), [verified-native-bank-success-confirmed.png](verified-native-bank-success-confirmed.png), [web-bank-success.jpg](web-bank-success.jpg).

## BANK-CANCEL — Bank authentication cancellation

**FAIL**. QA-PAYMENT-02: native and web cancellation retained one original PaymentIntent and zero captures but extended the original deadline. Native: 03:08:46.377Z -> 03:11:03.045Z. Same-intent subchecks passed; full case fails.

Order references: `8c0b6410-772f-4adb-b750-26f7d81dd856`, `e553ae4b-ecf2-41a5-982c-42c3bca40673`.

Evidence: [verified-native-bank-cancel-return.png](verified-native-bank-cancel-return.png), [web-bank-canceled.jpg](web-bank-canceled.jpg).

## BANK-FAIL — Bank authentication failure

**FAIL**. QA-PAYMENT-02: actual Fail was selected in native and web challenges. Same PaymentIntent, zero capture, but deadline extended. Native replacement: 03:19:44.607Z -> 03:20:43.248Z. Initial native fixture expired unexecuted and is separately BLOCKED.

Order references: `ab23259f-d01f-4239-bb76-ce2665e5e886`, `890e886f-136a-44c2-95f7-dd9660f2edfe`.

Evidence: [verified-native-failure-challenge-loaded.png](verified-native-failure-challenge-loaded.png), [verified-native-bank-failure-result.png](verified-native-bank-failure-result.png), [web-bank-failed.jpg](web-bank-failed.jpg).

## SHEET-CANCEL — Payment-sheet cancellation

**PASS**. Native Stripe TEST sheet and web setup were opened and canceled. No card was selected and Review remained disabled. No order was submitted by those cancellation actions.

Evidence: [native-payment-sheet.png](native-payment-sheet.png), [native-payment-canceled.png](native-payment-canceled.png).

## DUPLICATES — Duplicate submissions

**PASS**. Two rapid native submit taps plus immediate force-stop produced exactly one new buyer order. Two concurrent API submissions with distinct idempotency keys but the same client intent returned the same two-maker purchase/order IDs. Concurrent two-browser-tab UI is unexecuted.

Order references: `2c2b68c3-7a52-4ced-bfa9-0921c4a8c415`, `583091fa-27ca-4733-9ff2-7d5c927b7e7b`, `d7a53f93-d178-4b6e-8cd9-b4dfa8b719f1`.

Evidence: [native-recovered-basket.png](native-recovered-basket.png).

## RECOVERY — Interruption / restart recovery

**PASS**. Force-stop immediately after native double submit; relaunch, choose same buyer, reopen basket. App recovered the same receipt and server had one order. Airplane-mode and sign-in expiry variants were not executed.

Order references: `2c2b68c3-7a52-4ced-bfa9-0921c4a8c415`.

Evidence: [native-restarted-ready.png](native-restarted-ready.png), [native-recovered-basket.png](native-recovered-basket.png).

## TWO-MAKER — Two-maker outcomes and receipt

**FAIL**. API purchase created one order per maker; A accepted and captured 1908, B declined without a payment attempt. Native history and deep-link receipt render both as Unknown maker (QA-ANDROID-01). Phone-submitted two-maker purchase itself remains BLOCKED below.

Order references: `583091fa-27ca-4733-9ff2-7d5c927b7e7b`, `d7a53f93-d178-4b6e-8cd9-b4dfa8b719f1`.

Evidence: [verified-native-normal-history-receipt.png](verified-native-normal-history-receipt.png), [verified-native-unknown-maker.png](verified-native-unknown-maker.png).

## DELIVERY-COVERAGE — Delivery coverage

**BLOCKED**. Current integrated client contract and synthetic listings support pickup only. No executable delivery selection, coverage/fee quote, departure or delivery order state was available. Pickup is not substituted for delivery evidence.

## DELIVERY-FEES — Delivery fees

**BLOCKED**. Current integrated client contract and synthetic listings support pickup only. No executable delivery selection, coverage/fee quote, departure or delivery order state was available. Pickup is not substituted for delivery evidence.

## DELIVERY-DEPARTURE — Delivery departure

**BLOCKED**. Current integrated client contract and synthetic listings support pickup only. No executable delivery selection, coverage/fee quote, departure or delivery order state was available. Pickup is not substituted for delivery evidence.

## DELIVERY-HANDOFF — Delivery handoff

**BLOCKED**. Current integrated client contract and synthetic listings support pickup only. No executable delivery selection, coverage/fee quote, departure or delivery order state was available. Pickup is not substituted for delivery evidence.

## DELIVERY-CANCEL — Delivery cancellation

**BLOCKED**. Current integrated client contract and synthetic listings support pickup only. No executable delivery selection, coverage/fee quote, departure or delivery order state was available. Pickup is not substituted for delivery evidence.

## ISOLATION — Account isolation

**PASS**. Buyer One could not read Buyer Two new order or purchase; unrelated Maker B could not read Maker A order (403/404). Native wrong-buyer order showed a generic error with no order details. Scope is read isolation of these references, not every permission/mutation.

Order references: `583091fa-27ca-4733-9ff2-7d5c927b7e7b`.

Evidence: [native-other-buyer-denied.png](native-other-buyer-denied.png).

## STOCK — Stock accuracy

**PASS**. Observed API available-stock deltas matched the unique QA order quantities and releases; native Discover/listing reflected sold out and unavailable Add. Final audit stockPassed=True. No database stock-ledger or full last-unit concurrency proof is claimed.

Evidence: [native-stock-soldout.png](native-stock-soldout.png), [native-stock-disabled-add.png](native-stock-disabled-add.png), [verified-native-two-maker-listing-a.png](verified-native-two-maker-listing-a.png).

## EN — English layout

**PASS**. Observed native home, discovery, listing, basket, review, result, retry and confirmed screens; web basket and order at 390px. Actions and amounts were legible in the sampled screens. No complete accessibility or maximum-font pass.

Evidence: [native-buyer-home.png](native-buyer-home.png), [verified-native-retry-confirmed.png](verified-native-retry-confirmed.png), [web-en-basket-390.jpg](web-en-basket-390.jpg).

## AR — Arabic layout

**PASS**. Observed native canceled/refunded order and maker cancellation, and web confirmed order at 390px RTL. Currency/order reference remained legible; web main/heading bounds were within viewport. Maker-name content defect remains a separate FAIL. No bilingual approval or small-physical-phone/screen-reader signoff.

Evidence: [native-ar-canceled.png](native-ar-canceled.png), [verified-native-buyer-refund-result.png](verified-native-buyer-refund-result.png), [verified-web-ar-confirmed-390.jpg](verified-web-ar-confirmed-390.jpg).

## PHONE-TWO-SUBMIT — Phone-submitted two-maker purchase (checklist 5)

**BLOCKED**. Native basket contained one item per maker. New TEST-card entry hit a system autofill interruption, then two bounded driver repairs failed: clearing ended with blank fields; focused-entry validation rejected mismatched input. Under AGENTS rule 8 the approach stopped. No Place request was sent. Existing successful single-maker phone submission is not substituted.

Evidence: [verified-native-two-maker-basket.png](verified-native-two-maker-basket.png), [verified-native-two-card-filled.png](verified-native-two-card-filled.png).

## NATIVE-FAIL-INITIAL — Initial native failure fixture

**BLOCKED**. UIAutomator could not obtain a fresh idle tree; initial native Fail challenge was not reached before expiry. That order was preserved. Replacement ab23259f executed Fail successfully and exposed the deadline defect.

Order references: `a21fbf8b-88ae-4b83-819e-3ce7e4a78e12`.

## TALKBACK — TalkBack

**BLOCKED**. Not executed; native accessibility-tree inspection is not TalkBack.

## IPHONE — iPhone / VoiceOver

**BLOCKED**. No iPhone or VoiceOver session was executed.

## WEB-TABS — Concurrent browser-tab UI

**BLOCKED**. API concurrency does not pass the two-tab browser/device checklist.

## OFFLINE — Airplane mode / network-off at submit

**BLOCKED**. Only force-stop/restart was executed; USB disconnection during setup is not the required offline-submit case.

## FONT — Maximum font size

**BLOCKED**. Observed Android font scale was 1.0; scale 2.0 was not executed.

## BILINGUAL — Bilingual copy approval

**BLOCKED**. Arabic remains draft; no qualified bilingual approval supplied.

## OTHER-BROWSERS — Other browser/device matrix

**BLOCKED**. No Safari, Firefox, small physical phone or other unexecuted device is passed.

## KEYBOARD — Complete keyboard-only web journey

**BLOCKED**. Keyboard interaction with Stripe challenge controls does not pass the full keyboard-navigation checklist.

## Final observed stock

API observation: 2026-12-10T03:22:11.518Z. Pending retry expiry can change availability after this instant.

| Listing | Baseline available | QA held/consumed | Expected | Actual |
|---|---|---|---|---|
| 00000000-0000-4000-8000-000000000602 | 5 | 4 | 1 | 1 |
| 00000000-0000-4000-8000-000000000603 | 3 | 1 | 2 | 2 |
| 00000000-0000-4000-8000-000000000601 | 0 | 0 | 0 | 0 |
