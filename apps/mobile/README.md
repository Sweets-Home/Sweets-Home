# Customer mobile app and development sandbox

Node 24, Android SDK/JDK 17 and an Android development build are required. The native Stripe SDK is not available in Expo Go. This app uses the repository's isolated sandbox/test API; this change does not enable a live market or a production server.

## Windows: start the API and customer app

From the repository root in Command Prompt, install locked dependencies with `npm ci`. If `.env` does not already exist, copy `.env.example` to `.env`; do not overwrite an existing configuration. Start Docker Desktop, then:

```cmd
npm run db:up
npm run db:migrate
npm run seed -w @sah/api
set HOST=127.0.0.1
npm run dev -w @sah/api
```

Keep that terminal open. The default fake provider runs a worker in the API process. For Stripe, start the separate worker in another terminal with `npm run worker -w @sah/api`.

Create `apps\mobile\.env.local` with:

```dotenv
EXPO_PUBLIC_APP_MODE=customer
EXPO_PUBLIC_API_URL=http://127.0.0.1:3000
```

In another Command Prompt, connect and unlock your phone, allow USB debugging, then:

```cmd
adb reverse tcp:3000 tcp:3000
adb reverse tcp:8081 tcp:8081
cd apps\mobile
npx.cmd expo run:android --device
```

Later sessions can use `npx.cmd expo start --dev-client --localhost`. Keep the API and Metro terminals open. Re-run the `adb reverse` commands after reconnecting the phone. Changing app environment variables requires restarting Metro with `--clear`. Native dependency or scheme changes require rebuilding.

The customer app starts at real account login/signup, never at the persona picker. Use synthetic `example.test` accounts and synthetic addresses. Signup creates a customer only, without maker or staff grants. Sessions last eight hours and are held in memory, never AsyncStorage; closing the app requires signing in again. Logout revokes the server session. Password reset, verified email and production account lifecycle are separate public-launch prerequisites.

## Pickup and delivery

Browse, add items to the basket, choose pickup or available delivery per maker, save the address, register a test card, review the server quote and place the request. Unsaved fulfillment edits hide the prior review and disable a new review. A changed fee, address, coverage or ETA invalidates the old offer; the buyer must review again. Stock, submission buffer, maker acceptance, payment verification and receipt recovery use the existing authoritative order flow.

Delivery is disabled by default. An authenticated maker sets ZIP coverage (within the configured market), fee, estimated minutes after dispatch and the exact products authorized for delivery in **Home → Delivery settings**. This is maker delivery, with a quoted ETA rather than live courier tracking. No geocoding, radius calculation or shipping service is assumed. Address, fee and ETA are bound to the accepted offer and order; another customer cannot read them. After confirmed test payment, the maker records actual departure with Start delivery. Delivery handoff stays blocked until departure and uses the existing code/party confirmation protections. A confirmed delivery cancellation requires explicit retained-charge consent: products and their service fee are retained; delivery is refunded only before departure. Dispatch and cancellation lock the same order, and a changed version invalidates the old cancellation review. Retained cancellation proceeds are recorded as explicit maker adjustments, without claiming a verified handoff or enabling a payout. The existing pickup cancellation scope remains unchanged. Nonzero-tax late cancellation or refund promises leaving insufficient refundable cash require financial review; the current pilot quotes use zero tax.

Seeded makers retain their sandbox persona identities; public signup cannot claim a seeded maker or founder email. To configure or accept a synthetic maker's order, use the preserved real-API sandbox mode below (use the preserved mobile sandbox to validate delivery; the current web delivery presentation is not part of this ticket). New customer accounts see the same catalog and their own server orders. Maker onboarding and production credential enrollment are not supplied by public customer signup.

## Preserve and use the sandbox

Set `EXPO_PUBLIC_APP_MODE=sandbox` and restart Metro to use the existing development persona picker. With `EXPO_PUBLIC_API_URL` set to the loopback API, personas use the real isolated API. Remove that URL for the original in-app fixtures. Fixture mode has no new account or delivery-settings endpoints; use the real sandbox API for those checks. The fixture-backed screens and persona picker remain development-only; release builds cannot enable them by setting the sandbox flag. Customer and sandbox checkout storage have separate stable namespaces. This deliverable accepts only loopback/USB API origins. Do not expose the sandbox API on a public host: its development persona endpoints include privileged test actors. Remote use requires a separately reviewed private ingress or removal/isolation of those endpoints.

## Stripe test mode

The existing server provider chooses fake or Stripe. Missing Stripe configuration never falls back to fake cards. Founders enter `sk_test_...` and webhook signing configuration privately in the backend environment and `EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_...` in the mobile environment. Agents do not read those files or receive keys in chat. Use the same Stripe test account, its existing webhook setup and the payment proof runbook; keep live mode off. Restart the API, worker and Metro after changing environment settings.

Test native PaymentSheet success, cancellation, failure and bank authentication on the phone. A card is selected only after the backend verifies setup; bank authentication resumes the same original payment. A successful client sheet alone is not payment confirmation. Provider webhooks/reconciliation and maker acceptance must run. Source tests use injected SDK boundaries and deterministic fake payments; they do not prove an external Stripe charge or device behavior.

## Validation

```cmd
npm run typecheck
npm test -w @sah/contracts
npm test -w @sah/mobile
npm test -w @sah/api
```

API integration tests require PostgreSQL 16/PostGIS and create owned per-run databases. Do not bypass the version, namespace or ownership checks. Arabic copy remains draft pending bilingual device review. Public distribution still requires reviewed backend deployment, secure HTTPS configuration, account lifecycle, platform/market approvals and separate native/provider acceptance.
