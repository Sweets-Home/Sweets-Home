# W8-WEB-RECOVERY · Explicit web repeat and durable-result navigation

## Done

- Added the existing “Send a new request” action to a claimed or untracked, complete all-rejected receipt when it matches the buyer's current nonempty cart in the selected market. A placed order, unresolved maker, checkout-attention item, active recovery or linked revision excludes the action. An old receipt without a contents digest can match only the cart's exact listing versions and quantities.
- The new action uses the existing transactional repeat operation with the canonical earlier intent. It advances one durable cart generation, publishes the cart update and takes the buyer back to the basket for a fresh review and deliberate placement. The action itself issues no preview or checkout POST. The existing tracked “Send again” action still uses the checkout controller.
- The basket shows and navigates to a received checkout outcome when the controller finishes persisting it. The follow-up basket refresh runs in the background. Pending attempts and ambiguous failures remain recoverable. Changing the buyer, API client, backend or market prevents the old page from navigating or displaying a late outcome.
- Updated the retained two-tab fixture browser assertion to check receipt and order identity across both history sections. It retains the byte-identical POST body and key, 201/200 statuses, one API order and one reserved portion.

## Tests run

Local source base was the detached runtime snapshot `3d8e71d082ca04643ae8fa1d1cf47815da8a434f`. The scoped preimages and new-path absence matched canonical base `b0e8705b00b925c0d43640aad1f93cce7f9724f6` and observed main `0ebf4772f3fb89c4726930e924d5935c23362f77`. The candidate and its local runtime checks exclude the concurrent W5-LIVE source and the later mobile integration.

| Command | Observed result |
| --- | --- |
| `npm test -w @sah/web -- src/components/claimed-repeat.test.tsx src/components/checkout-navigation.test.tsx` | Test-first run had 14 failures and 11 passes. It reproduced the absent repeat action and the delayed navigation after a durable result. Final run passed all 25. |
| `npm test -w @sah/web -w @sah/contracts -w @sah/i18n -w @sah/domain` | Web 148/148 with 123 retained cases, contracts 202/202, i18n 32/32 and domain 101/101. |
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
