# W8-WEB-RECOVERY · Explicit web repeat and durable-result navigation

## Done

- Added the existing “Send a new request” action to a claimed or untracked, complete all-rejected receipt when it matches the buyer's current nonempty cart in the selected market. A placed order, unresolved maker, checkout-attention item, active recovery or linked revision excludes the action. An old receipt without a contents digest can match only the cart's exact listing versions and quantities.
- The new action uses the existing transactional repeat operation with the canonical earlier intent. It advances one durable cart generation, publishes the cart update and takes the buyer back to the basket for a fresh review and deliberate placement. The action itself issues no preview or checkout POST. The existing tracked “Send again” action still uses the checkout controller.
- The basket shows and navigates to a received checkout outcome when the controller finishes persisting it. The follow-up basket refresh runs in the background. Pending attempts and ambiguous failures remain recoverable. Changing the buyer, API client, backend or market prevents the old page from navigating or displaying a late outcome.
- Updated the retained two-tab fixture browser assertion to check receipt and order identity across both history sections. It retains the byte-identical POST body and key, 201/200 statuses, one API order and one reserved portion.
- The receipt repeat checks for pending consent in the same buyer-store transaction as the shared exact-draft check and generation write. If another tab saved an attempt first, the receipt stays open and the cart and pending attempt are untouched. If the repeat wins, the other tab's old draft cannot submit.

## Tests run

The initial source used runtime snapshot `3d8e71d082ca04643ae8fa1d1cf47815da8a434f`. The correction used local parent `68f4f89b2168a4c3a8014d4113291cb0996cf953` with runtime blobs from the published PR head `0671b37ec496088fffc5fc29d7a37ee1f09e43ab` over main `bf8ae5bf53fe69d661586fd5130a22917cc30b8f`. Complete manifests verified main tree `93cd52ac1472ae001aabbb32a65f1cb2fb4add6d` and the pre-correction union tree `ae70c69eb07e6678ee36782e9a68e55ee83d57fd`. Local execution included integrated W5-LIVE and M3-FIX. Publish the three corrected blobs over the canonical tree to preserve the non-runtime files omitted from the local checkout.

Independent Finance review reproduced a gap between the initial pending-state read and the repeat write. The test uses the real shared checkout controller and transactional test store. A second tab persists its attempt after the first transaction, and basket hydration replays it when the intent lookup returns 404. Before the correction the cart advanced from generation 1 to 2, navigated to the basket and posted the other tab's request. The corrected test verifies both transaction orderings, including unchanged pending body and key, unchanged cart, no route change and zero POSTs when the competing attempt commits first.

| Command | Observed result |
| --- | --- |
| `npm test -w @sah/web -- src/components/claimed-repeat.test.tsx src/components/checkout-navigation.test.tsx` | Initial implementation went from 14 failures and 11 passes to 25 passes. The correction reproduced one failing concurrency case with 25 passes, then passed all 26. |
| `npm test -w @sah/web -w @sah/mobile -w @sah/contracts -w @sah/i18n -w @sah/domain` | Correction passed web 169/169, mobile 87/87, contracts 202/202, i18n 32/32 and domain 101/101. |
| `NEXT_TELEMETRY_DISABLED=1 npm run typecheck` | All workspace typechecks passed. |
| `NEXT_TELEMETRY_DISABLED=1 npm run build -w @sah/web` | Production build passed. |
| `npm run test:browser -w @sah/web` with Chromium and local fixture `next dev` | Passed the full retained journey through staff. The two tabs replayed the same request for one order and one stock decrement, with each history link targeting that order. |
| `npm run e2e -w @sah/web` with Chromium, canonical absolute axe path and local PostgreSQL 16.16/PostGIS | Three of three passed against the real API and fake provider. Covered EN/AR order, pickup, earnings and accessibility, two-maker isolation, and one full refund after maker cancellation. The runner dropped its marker-owned database. |
| `git diff --check` and `git diff --cached --check` | Passed. |

## Contract

Placement and recovery use the existing `POST /v1/checkouts` and authenticated purchase reads. The explicitly reviewed repeat sends the existing `repeatOf` field with the canonical earlier purchase ID and a new `clientIntentId`. The server retains responsibility for validating buyer ownership, market, basket contents and consent. The browser reserves no inventory while starting the repeat.

## Requests to other lanes

- Review the actual candidate head and current main with qualified Finance and functional QA. Run the required current-head CI.
- CL-1 can include the web result fallback and prompt navigation in its integrated acceptance checks after merge.

## Known gaps

- The two new scenario suites use the real web provider and checkout controller with a transactional test store and controlled HTTP replies. The full fixture suite uses browser IndexedDB with Web Locks disabled for its two-tab case. The fixture result does not establish an integrated acceptance case.
- Physical device verification, approved Arabic wording, Stripe provider evidence and A01–A12 acceptance remain separate.

## Next ticket can start

Yes for independently admitted work with disjoint ownership. This source is ready for independent review.
