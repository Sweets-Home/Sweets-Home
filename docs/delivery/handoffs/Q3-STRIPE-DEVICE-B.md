# Q3-STRIPE-DEVICE-B · Agent-driven Stripe sandbox tests 2–4 on the founder's Android phone

Lane CL-1 (QA), contributed by Ahmed Salah. Shared admission `ahmed-q3stripeb-mxjfa4bh`, branch `cl1/Q3-STRIPE-DEVICE-B-tests`. Paths: this handoff and `docs/delivery/qa/stripe-device-2026-12-11.md`. Documentation only.

## Done

- At the founder's request, Claude drove the app over `adb` on the founder's Samsung SM-S938B (Android 17), against `main` at `ca91abb` and real Stripe test mode. The founder entered every key and secret.
- **Test 2, pass:** a maker cancellation after acceptance gave one full refund (1,908) and a reversed payable. The buyer screen showed the settled refund, which rechecks F-M1-REFUND-01 (#142) on the phone. Its webhooks were rejected because of a secret mismatch.
- **Test 3, pass:** the declined card failed definitely, then a deliberate retry with another card inside the 5-minute window gave exactly one successful charge. The same-basket warning appeared before sending.
- **Test 4, pass:** bank authentication completed the **original** payment attempt before its deadline, with no second attempt.
- Two new setup findings: F-STRIPE-05 (webhook secret) and F-STRIPE-06 (`EXPO_PUBLIC_APP_MODE=sandbox`). Details are in [stripe-device-2026-12-11.md](../qa/stripe-device-2026-12-11.md).

## Tests run (commands and results)

```powershell
npm run dev -w @sah/api ; npm run worker -w @sah/api      # PAYMENT_PROVIDER=stripe; /health 200
adb reverse tcp:3000 tcp:3000 ; adb reverse tcp:8081 tcp:8081
adb shell input tap|text|keyevent ...                     # agent-driven UI; screenshots via adb exec-out screencap
```

The founder ran `stripe listen` (events `payment_intent.*`, `charge.*`, `refund.*`) and `npx expo start --dev-client --localhost --clear` with `EXPO_PUBLIC_APP_MODE=sandbox`. Results were read from `seller_orders`, `payment_attempts`, `refunds`, `refund_reservations`, `payables`, `stock_movements`, `provider_events` and `jobs`. No row was edited by hand.

## Contract

None.

## Requests to other lanes

- **Atlas / founder setup steps:** add F-STRIPE-05 and F-STRIPE-06, as well as F-STRIPE-01 (run the separate worker).
- **QA:** treat these as bounded, agent-driven native evidence toward A02, A04, E11, E12/P02.07 (same device only) and P02.05, plus the F-M1-REFUND-01 device recheck, after independent review. They do not pass any whole A-case or the founder-run day-30 demo.

## Known gaps

- Test 2 has no stored signed event.
- No web view of the same orders, and no money-trail or reconciliation check.
- Tests 3–4 orders are left `confirmed` without pickup.
- Not founder-run, and no screen reader was used.

## Next ticket can start (yes or no, and why)

Yes. This is documentation only. The day-30 demo still needs both founders.
