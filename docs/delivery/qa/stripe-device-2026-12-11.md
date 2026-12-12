# Stripe sandbox device tests 2–4 · 11 December 2026

Lane CL-1 (QA), contributed by Ahmed Salah. Shared admission `ahmed-q3stripeb-mxjfa4bh`. **Agent-driven on the founder's phone.** At the founder's request, Claude drove the app over USB with `adb` (taps, typing and screenshots). The founder started the Stripe listener and Metro and entered every key and secret himself, and he unlocked the phone when it locked. No agent handled any key or secret, and no pickup code was revealed. These results are **not** founder-run and do not replace the day-30 demo (E14, P02.06) or any screen-reader row.

## Build and environment

| Item | Value |
|---|---|
| Source | `main` at `ca91abb`, served by Metro with `EXPO_PUBLIC_APP_MODE=sandbox`. The native development build was the same one from 9 December; no native dependency changed since. |
| Device | Samsung SM-S938B, Android 17, USB with `adb reverse` for ports 3000 and 8081 |
| API | `npm run dev -w @sah/api` plus `npm run worker -w @sah/api`, `PAYMENT_PROVIDER=stripe`, sandbox database `sah_test_97bb357ced16` (migration 014 applied) |
| Stripe | The founder's sandbox, Stripe CLI listener forwarding to `/v1/provider-events/stripe`, published Stripe test cards only |

## Results

All amounts are USD minor units (cents).

| # | Test | Result | Observed |
|---|---|---|---|
| 2 | Maker cancel after acceptance → one full refund | **Pass** (signed-event part missing) | Order `a618397f`, Maker A, 1,908. Released exactly at the 5-minute buffer. Accepted: one Stripe attempt succeeded, 1,908 (fee 85). Maker canceled with restock: one Stripe refund `re_…` of 1,908 settled 2 s later; the 1,512 payable was reversed; `sale_commit` then `return_to_stock`. The maker and buyer screens both show "Refunded · $19.08". **This rechecks the F-M1-REFUND-01 fix (#142) on a physical phone: the buyer screen no longer stays on "Refund queued".** Webhooks for this test were rejected with HTTP 400 (signing-secret mismatch, see F-STRIPE-05), so no signed event was stored for it. |
| 3 | Declined card → deliberate retry with another card | **Pass** | Order `7f8071b5`, Maker A, 1,908, card `4000 0000 0000 0341` (saves, then declines when charged). Before sending, the app warned "You already sent this request at 3:30 PM" for the identical basket from test 2, and the agent chose "Send a new request" (same device; bounded evidence for E12/P02.07). Acceptance gave attempt 1 a `definite_failure` (`generic_decline`) with a retry deadline of 20:58:29Z. The buyer screen showed "Payment failed · Your item is held while you retry" with a countdown. The buyer added `4242…` and tapped "Retry payment with this card": attempt 2 succeeded at 20:56:13Z (1,908, fee 85), inside the window. The order was confirmed with exactly one successful charge. Signed `charge.updated` events were accepted. |
| 4 | Bank authentication completes the original payment | **Pass** | Order `6c786240`, Maker B, 1,590, card `4000 0027 6000 3184` (authentication on every payment). Stripe's test 3D Secure page appeared when saving the card and was completed. Maker B accepted, using the Arabic maker UI (Maker B's preferred language). Attempt 1 became `action_required` (`authentication_required`), with a deadline of 21:11:34Z. The buyer screen showed "Confirm with your bank" with a countdown, then "Continue to bank" and Stripe's test page, and the agent chose Complete. **The same attempt 1 (same `pi_…`) succeeded** at 21:11:08Z, 26 s before the deadline. No second attempt was created, the order was confirmed, and the fee reported was 100. Signed events: 2 `action_required` and 1 `confirmed` were processed. |

Signed provider events stored from 20:00Z on: 8 `charge.updated` (5 duplicates, 2 action_required, 1 confirmed). These are all from tests 3–4.

### Scope limits

- Tests 3 and 4 orders were left `confirmed`; pickup was not completed.
- No web comparison of the same orders, and no money-trail or reconciliation view, was checked.
- The test-4 fee of 100 (versus 85 for the 4242 charges) is recorded as Stripe reported it and wasn't investigated.
- The phone screen locked during test 4. The founder unlocked it; that lock-screen screenshot was deleted.

## Findings

- **F-STRIPE-05 (setup steps):** the webhook signing secret in `.env` must match the one the current `stripe listen` session prints. When they differed, every webhook got HTTP 400 and none were stored, while charges and refunds still completed through the API's direct provider reads. The founder steps should say to copy the secret after each listener start and restart the API.
- **F-STRIPE-06 (setup steps):** since #118, the Stripe device steps need `EXPO_PUBLIC_APP_MODE=sandbox` for the persona sign-in. Without it the app opens the customer email sign-in.
- **Environment:** the USB connection dropped once mid-test; the keeper loop restored `adb reverse` after the founder replugged the phone.
