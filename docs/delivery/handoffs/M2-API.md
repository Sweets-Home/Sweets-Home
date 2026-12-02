# M2-API · Mobile app against the real local sandbox API

Lane CL-1, contributed by Ahmed Salah. Shared admission: reservation `ahmed-m2api-mx6f91dy`, ticket owner M2-API epoch 1, branch `cl1/M2-API-real-sandbox`, exclusive paths `apps/mobile/` and this handoff.

## Done

- **API mode:** `ApiProvider` exposes `mode` (`fixture` for the in-app sandbox, `real` when `EXPO_PUBLIC_API_URL` names a loopback sandbox). Tests can inject it.
- **Server-registered test cards:** against the real API the card picker offers **Add a sandbox test card**, which calls `setupPayment` then `completePayment` and uses the returned reference. The server charges only cards it registered (`payment_method_not_owned` otherwise) and its fake provider has no bank-check card, so the scripted fixture cards are not offered in real mode. A non-fake provider is refused (`sandbox_payment_unavailable`). The result screen labels the card accordingly.
- **Live smoke script:** `apps/mobile/scripts/live-sandbox-smoke.mts` drives the app's own `@sah/contracts` client and `createCheckoutFlow` through a full order against a running loopback sandbox: buyer, Maker A and Founder A personas; server card registration; server review; placement; founder clock advance past the buffer; maker accept and capture; pickup code; maker statement; buyer receipt. It refuses non-loopback origins and prints no tokens.

## Tests run (commands and results)

`real-mode.test.tsx` was written first: three real-mode cases failed before the change (the fixture-mode case already passed).

```sh
npm test -w @sah/mobile              # 11 suites, 67 tests passed
npx tsc --noEmit  (in apps/mobile)   # exit 0
node --import tsx apps/mobile/scripts/live-sandbox-smoke.mts   # all steps ok (below)
```

Live smoke against the local sandbox API (PostgreSQL 16.16 + PostGIS 3.4.2, freshly seeded `sah_test_…`, `PAYMENT_PROVIDER=fake`): server card `pm_fake_visa`; review total 2120; placed `held`; after the buffer the maker sees `maker_pending` with accept/decline; accept captured in 1 attempt; pickup code `completed`; statement `verified_handoff`, payable 1680, commission 320; buyer receipt `completed`, charged 2120.

**Founder device run on the real API** (Salah's phone, Android 17, Expo Go 58.0.5, linked over USB with `adb reverse` for ports 3000 and 8081, Expo started with `EXPO_PUBLIC_API_URL=http://localhost:3000`): the persona list came from the server (7 seeded personas); Buyer One added a Date maamoul box, registered a sandbox test card, reviewed and placed the request; after a founder clock advance Maker A accepted from Requests; the server captured the payment; the buyer showed the pickup code and the maker completed the pickup; the server statement shows the order `completed`, `verified_handoff`, net 1800, commission 288, payable 1512, earned.

## Contract

None changed. Uses the existing `setupPayment`, `completePayment` and `dev.*` client methods.

## Requests to other lanes

- **Atlas (board):** M2 and M3 now have a real-API run (scripted and on a device). The board's "then against the API" half for M2 can reference this handoff; independent QA is still required.
- **Atlas / CX-1:** the AsyncStorage dependency request from M2 (R3-A1) is unchanged.

## Known gaps

- **First load in Expo Go:** the first open of the project by typing the URL into an already-running Expo Go showed `Cannot find native module 'ExpoCrypto'`. A clean relaunch (force-stop Expo Go, reopen the link) loaded normally with no code change. Not reproduced since; recorded in case it recurs.
- Physical devices reach the API only through `adb reverse` (the app accepts loopback origins only, by design). No LAN option was added.
- Bank verification and declined-card retry are not available on the real fake provider from the app (it registers only a succeeding card); they remain covered by unit tests and the in-app sandbox.
- No iOS run. No A01–A12 case is marked passed.

## Next ticket can start (yes/no and why)

**M4: no**, it still needs F5's founder-run Stripe proof. Independent QA can now rerun `live-sandbox-smoke.mts` against its own seeded sandbox.
