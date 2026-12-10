# Independent P1 retest · 9 December 2026 Eastern

QA ran against original runtime `418124b3e8422f0185e86dc2982c734a3bf14512` with the exact reviewed payment and receipt files installed. [Source review and build provenance](../review/SOURCE-REVIEW.md).

Physical Android used Samsung `SM-S928U1` serial `R5CX81QDEXJ`, Android 17 / API 37, 1440×3120 at density 600. Installed package `com.anonymous.onlinecookportal` was version `0.0.0` / code 1, Expo development client from local Metro. The phone first disconnected from ADB and later idled into the lock screen. USB reverse was restored, the user unlocked directly, and the phone remained awake while attached via USB for the remaining tests. Browser tests were in the in-app Chromium browser at 1280×720 against the same sandbox API.

## QA-ANDROID-01 · Maker identities after recovery

**PASS** in English and Arabic through My orders and the registered receipt deep link `online-cook-portal://checkout-result?intent=c8aa0c54-d4a0-44d5-ac88-b78957d4096b`. This run used a physically empty basket after a cold app start and real Sandbox Buyer Two sign-in. Each path showed a distinct maker heading and localized order action for each maker. Both amounts and the captured total agreed with the original orders on the API. A matching-cart Arabic observation was recorded first and excluded from this result.

| Route | English | Arabic |
|---|---|---|
| My orders → View request matching `c8aa0c54` | [PASS](native-en-empty-normal.png) | [PASS](native-ar-empty-normal.png) |
| Receipt deep link | [PASS](native-en-empty-deep-link.png) | [PASS](native-ar-empty-deep-link.png) |

- **Maker A Sweets** opened order `583091fa-27ca-4733-9ff2-7d5c927b7e7b`, confirmed and charged **$19.08**. [English action destination](native-en-empty-order-a.png).
- **Maker B Bakery** opened order `d7a53f93-d178-4b6e-8cd9-b4dfa8b719f1`, declined and uncharged, with a quoted total of **$15.90**. [Arabic action destination](native-ar-empty-order-b.png).
- Both languages showed a captured total of **$19.08**. The screenshot and UI text pairs were taken from fresh app observations. `python -B docs/delivery/qa/p1-fixes-2026-12-09/retest/verify-receipts.py` passed all four receipt checks and both action target checks.

## QA-PAYMENT-02 · Original deadline after bank Cancel or Fail

**PASS** for all four actual Stripe TEST UI actions. Fresh synthetic orders used Buyer Two’s existing registered test card ending 3184. The normal cancellation buffer elapsed and each order was accepted through the usual maker API. Android opened the real Stripe SDK `PaymentAuthWebViewActivity` from the native order screen. The browser opened the real Stripe test challenge and used keyboard focus for its controls. Both flows reached the production app’s retry UI in sandbox mode. Supplemental authenticated order and ops reads verified the exact invariants below. Test setup and observation used the sandbox application APIs only.

| Executed outcome | Order | Original PaymentIntent | Before and after retry deadline, 10 December UTC | Result |
|---|---|---|---|---|
| Android Secure Checkout **Cancel** | `01abf6ed-5ca9-49e2-b320-7e067c114830` | `pi_3UkydERkQmk3osGZ1g6SHX0l` | `04:11:58.471Z` | [PASS](native-cancel.json) |
| Android challenge **Fail** | `a3e1c85f-1e1f-4c03-82e5-56b19afe1d9f` | `pi_3UkyfGRkQmk3osGZ0A0tBfKW` | `04:14:04.548Z` | [PASS](native-fail.json) |
| Browser challenge **Cancel** | `ff9bd2db-7b82-4dba-b47b-65b4f32c4518` | `pi_3Ukya2RkQmk3osGZ0mBonyCa` | `04:08:40.875Z` | [PASS](web-cancel.json) |
| Browser challenge **Fail** | `553982cb-0bba-4f45-8c37-08fbe701e0fe` | `pi_3Ukyk7RkQmk3osGZ1OOe8hnU` | `04:19:06.160Z` | [PASS](web-fail.json) |

Every order moved from `action_required` to `definite_failure` and kept its single original attempt and PaymentIntent. Each ops trail had zero capture journals and zero successful attempts. The first browser Cancel checker counted all entries in the ops `charges` list as captures and produced an incorrect intermediate failure. That list contains all payment attempts. The saved first observation was retained, and the same order was independently rechecked using capture journal kind and successful attempt status. The browser action was performed once. [Preserved intermediate read](web-cancel-verifier-initial.json).

- [Android Cancel challenge](native-cancel-provider-tree.png) and [return](verified-native-cancel-return.png)
- [Android Fail challenge](verified-native-fail-bank-screen.png) and [return](verified-native-fail-return.png)
- [Browser Cancel challenge](web-cancel-challenge.jpg) and [return](web-cancel-return.jpg)
- [Browser Fail challenge](web-fail-challenge.jpg) and [return](web-fail-return.jpg)

## Sandbox preservation and draft restoration

The user approved temporary removal and restoration of exactly two unsent synthetic basket lines through the app. The starting basket had one Date maamoul box (listing suffix `602`, version `702`) and one Ghorayeba box (`603`, version `703`), with no card selected. [Exact listing IDs and quantities](draft-before.json), [original UI](native-draft-before-removal.png), [empty Arabic UI](native-ar-empty-basket.png), [empty English UI](native-en-empty-basket.png).

All four new orders expired naturally with reason `payment_retry_expired`, the original deadline and PaymentIntent, and zero captures. The last expiry was observed at `04:19:08.687Z`. All 16 original orders in the baseline and first QA run remained readable. Listing availability returned to one Date maamoul box, two Ghorayeba boxes, and zero Brownie trays. [Final order and stock audit](final-audit.json).

The original draft was restored through the exact two listing pages in its original order. The post-restore Arabic basket UI matches the original labels, quantities, pricing and enabled controls and still has no selected card. The temporary USB stay-awake setting was restored from `2` to its original `0` at 04:20:27 UTC. [Restored basket](native-restored-ar-basket.png), [restoration record](draft-restoration.json).

## Reproduce the bounded checks

- Work only under fresh shared QA admission. `bank-retest.mts stage <case>` creates one fresh synthetic order per case file and refuses an existing case file. `accept` waits for the normal buffer, then records the bank action state. After pressing the requested control in the actual UI, `verify` reads the order and capture journal. Reserve stock naturally and preserve existing case files. `final-audit.mts` reads original and new orders and verifies natural expiry and restored listing availability.
- For native receipt evidence, use `phone.py` to capture fresh redacted screenshots and `history.py` after opening My orders. `screen.py` is the screenshot fallback for countdowns and the bank screen. It verifies that the target app is focused. No card-form replay is required.
- iPhone and VoiceOver, TalkBack, new native two-maker checkout submission and formal integrated A01–A12 remain unexecuted for this retest. The original evidence remains in its own run folder.
