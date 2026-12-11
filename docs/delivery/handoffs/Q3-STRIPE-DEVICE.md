# Q3-STRIPE-DEVICE · Founder-run Stripe sandbox purchase on a physical Android phone

Lane CL-1 (QA), contributed by Ahmed Salah. Shared admission `ahmed-q3stripe-mxfx55ik`, branch `cl1/Q3-STRIPE-DEVICE-rehearsal`. Paths: this handoff and `docs/delivery/qa/stripe-device-2026-12-09.md`. Documentation only. The reserved path `apps/mobile/app.json` was changed only locally by Expo prebuild and is not part of this PR.

## Done

- The founder ran real Stripe test mode end to end on a physical Samsung SM-S938B (Android 17), using a local native development build of `main` at `418124b`. The phone talked to a local API with `PAYMENT_PROVIDER=stripe` and a separate job worker, on a fresh seeded database. The founder entered every key and secret; no agent handled any.
- **Test 1 passed:** a phone purchase as Buyer One with test card 4242, then Maker A's acceptance, then pickup. The order went held → maker_pending → confirmed → completed. There was exactly one Stripe payment attempt (2,120¢ succeeded, fee 91¢), two signed provider events were processed, and one 1,680¢ payable was recorded as `earned`.
- Recorded four setup findings (F-STRIPE-01 to F-STRIPE-04), the build and device details, and the tests not yet run. See [stripe-device-2026-12-09.md](../qa/stripe-device-2026-12-09.md).

## Tests run (commands and results)

```powershell
npx expo run:android --device RZCY6060G3L          # third attempt built and installed; see F-STRIPE-04
npm run dev -w @sah/api                             # PAYMENT_PROVIDER=stripe; /health 200
npm run worker -w @sah/api                          # "worker started"; required, see F-STRIPE-01
stripe listen --events-from '@self' --events=<payment_intent.*, charge.*, charge.refund.updated, refund.*> --forward-to localhost:3000/v1/provider-events/stripe
npx expo start --dev-client --localhost --clear     # founder-run, with the founder's publishable key
```

Results were read from the sandbox database after each step: `seller_orders`, `payment_attempts`, `provider_events`, `jobs` and `payables`. No order, stock or payment rows were edited by hand. Migration `014` was later applied to this sandbox database after the run; test 1's order and payable were unchanged.

## Contract

None.

## Requests to other lanes

- **Atlas / founder setup steps (F-STRIPE-01):** add `npm run worker -w @sah/api` to the Stripe device steps. `main-api.ts` embeds the worker only for the fake provider. Without it, orders stay `held`.
- **Platform (F-STRIPE-02):** add an `error` listener on the `pg` pool. An idle-connection `ECONNRESET` currently crashes the API.
- **Setup steps (F-STRIPE-03):** Stripe CLI 1.56 requires `--events`, and PowerShell needs `'@self'` in quotes.
- **CX-1 / CL-1 (F-STRIPE-04):** document the Windows native-build prerequisites: long paths enabled, CMake 3.31.6 or newer (ninja 1.12), and reduced Gradle parallelism on machines with 8 GB of RAM.
- **QA:** fold test 1 into the milestone matrix as bounded evidence for A08 and P02.05 only, after independent review.

## Known gaps

- Tests 2 to 6 and the web comparison were not run. The real Stripe maker-cancel refund through the app and the native recheck of #142 remain open.
- The source `418124b` predates #118, #142, #154 and #155, so a rerun on current main is needed for acceptance.
- No Stripe Dashboard export or balance-transaction match is attached. Test 1's values come from the sandbox database.

## Next ticket can start (yes or no, and why)

Yes. This is documentation only. The remaining Stripe journeys need a founder-run session on current main with the job worker running.
