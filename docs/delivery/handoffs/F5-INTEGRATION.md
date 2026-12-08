# F5-INTEGRATION · Stripe sandbox API and refund dispatch

## Done

The `cx3/F5-stripe-integration` branch starts at main `51b3db08cc7063b13782308a3caccf30b3584980`. Import `42e4771` preserves all seven precursor blobs from `f8757a94a495114540a14c2c5793072439b7a6ff`. This branch addresses the three findings at draft PR 110's reviewed head `c7460a2885b06990bbbecf5f3f1e7a1973fef41e` and adds the previously missing Stripe routes. [Independent review](https://github.com/Sweets-Home/Sweets-Home/pull/110#pullrequestreview-6249946851) · [Precursor record](F5-ADAPTER.md)

- A modern automated refund requires a separate dispatch guard. The job binds its persisted refund, capture, key, provider scope, original dispatch and current lease. It stamps the first protected send once and keeps existing timestamps across recovery. The adapter calls the guard after the capture lookup and immediately before the refund POST. The guard reads the application clock after its protected database reads and checks the narrower of known recorded and current retention. Equality, elapsed expiry and missing or ambiguous dispatch evidence open one scoped Finance exception and preserve the existing cash reservation. A recorded refund ID goes through retrieval even when the key would be too old for a send. The fake accepts the guard separately from its stored economic request. [Stripe v1 idempotency](https://docs.stripe.com/api/idempotent_requests)
- Stripe refund creation and retrieval verify the actual captured Charge associated with the PaymentIntent before normalizing refund status for settlement. The adapter uses matching SDK 402 evidence for bank action or decline when the Stripe PaymentIntent lacks its own last error. Contradictory error evidence stays unresolved. [Stripe refund object](https://docs.stripe.com/api/refunds/object) · [Stripe off-session authentication](https://docs.stripe.com/payments/save-and-reuse)
- The Stripe test/sandbox server exposes setup, completion, bank action and raw signed webhooks. Stripe setup and completion calls run outside database transactions. A short protected write checks the current mapping and buyer. An expired buyer credential detected after the final write rolls back the new mapping or method before commit. The bank-action read rechecks the order's payment deadline and buyer ownership after the provider round trip. The buyer nudges the same accepted attempt. The webhook still verifies bytes before writing the event inbox. The fake routes and the restore fence retain their previous behavior.

## Tests run (commands and results)

- Red on the imported precursor, with an owned PostgreSQL 16.13 / PostGIS 3.5.4 cluster: `bash /tmp/cto20-pg16/with-pg16.sh npm test -w @sah/api -- test/payments/stripe-provider.test.ts test/payments/stripe-routes.test.ts` produced 8 expected failures and 45 passes. The regressions reproduced the top-level 402 regression, POST at the retention boundary after capture retrieval, missing guard and missing Stripe routes. The independent injected SDK probe separately reproduced a successful response tied to the wrong Stripe Charge.
- Red refund job tests: `bash /tmp/cto20-pg16/with-pg16.sh npm test -w @sah/api -- test/payments/refund-retention.test.ts` produced 6 expected failures and 2 passes. Expired and uncertain attempts sent refund POSTs on the precursor. Known-ID retrieval and in-window same-key replay were controls.
- The additional blocker test failed as expected before the lock-order correction. `bash /tmp/cto20-pg16/with-pg16.sh npm test -w @sah/api -- test/payments/refund-retention.test.ts -t 'takes the order lock'` reproduced the held refund row while the exception foreign key waited on the order. The correction takes the order lock before inspecting the refund for a hold.
- Initial green: the API typecheck and 97 focused provider, factory and PostgreSQL tests passed after the corrections. Both provider and webhook tests use synthetic fixtures and the installed Stripe SDK. The PostgreSQL wrapper retains its own databases, stops only its owned server and keeps sweeping off.
- The first concurrent full workspace run had 533/536 API passes, including failures in the two existing checkout and Finance timing tests and the newly added lock-order test against code loaded before the lock fix. The retry with the corrected lock order, before the final Stripe route authorization change, passed the complete workspace run with `bash /tmp/cto20-pg16/with-pg16.sh npm test`: API 536, mobile 118, web 198, contracts 213, domain 101 and i18n 32. Both previously failed retained cases passed in this run.
- Red buyer expiry cases: `bash /tmp/cto20-pg16/with-pg16.sh npm test -w @sah/api -- test/payments/stripe-routes.test.ts -t 'expires during the final write'` failed both new cases. Setup had committed its mapping and completion returned 200. The PostgreSQL blockers now verify 401 and rollback for both routes.
- Final focused suite passed 103/103 across five files after the buyer expiry fix. `bash /tmp/cto20-pg16/with-pg16.sh npm test -w @sah/api -- test/payments/refund-retention.test.ts test/payments/stripe-routes.test.ts test/payments/stripe-provider.test.ts test/payments/fake-provider.test.ts test/platform/payment-factory.test.ts`. Includes the new authorization and lock-order tests, known-ID race, bank-action deadline and setup ownership. `npm run typecheck -w @sah/api` passed on the final source.
- `npm run typecheck` passed across workspaces. `npm run test:foundation:unit -w @sah/api` passed 15 cases and `node --import tsx --test apps/api/test/platform/kernel.node.ts` passed six. `bash /tmp/cto20-pg16/with-pg16.sh npm run test:overlap -w @sah/api` passed both database isolation probes. `NEXT_TELEMETRY_DISABLED=1 npm run build -w @sah/web -- --webpack` built the production bundle and generated all 18 static pages.
- The concurrent QA helper run passed 56/57 and timed out on the existing IPC disconnect test. `node --import tsx --test --test-concurrency=1 docs/delivery/qa/a01-driver.test.mts docs/delivery/qa/a07-helper.test.mts docs/delivery/qa/loopback-http.test.mts` passed 57/57 without a test change. The CI workflow's strict TypeScript command for those helpers also passed.

## Contract (endpoints, sample requests and responses, or none)

| Route | Stripe test-mode behavior |
| --- | --- |
| `POST /v1/payment-methods/setup` | Authenticated buyer, empty request. Returns `provider`, `customerRef`, `setupId` and `clientSecret` with `Cache-Control: no-store`. |
| `POST /v1/payment-methods/complete` | Authenticated buyer submits `setupId`. Stripe verifies the same customer, succeeded setup and its attached card. Returns `paymentMethodRef`. |
| `GET /v1/orders/:orderId/payment-action` | The current buyer receives the original intent's action details only while its order window is open. |
| `POST /v1/orders/:orderId/payment-action/complete` | The buyer's command enqueues the existing attempt's idempotent reconciliation nudge. |
| `POST /v1/provider-events/stripe` | Raw JSON and `Stripe-Signature` verify before the scoped provider event is persisted or treated as a replay. |

The optional internal `RefundDispatchGuard` is separate from `RefundRequest`. The automatic Stripe path requires it. A legacy single-attempt call without it remains a caller-owned one-shot. HTTP schemas and client packages are unchanged.

## Requests to other lanes

- Atlas owns publication, the successor link from draft PR 110, independent Finance/Platform review of the exact current GitHub pair and the required hosted CI. Keep `needs-human-signoff`. The founder's 8 December instruction authorizes this finite test-only implementation. Runtime-confirmed model and effort were unavailable for the admitted request of `gpt-6.2-sol` with `xhigh`. Session `/root/maya_f5_stripe_adapter` held F5-INTEGRATION epoch 1 with reservation `maya-f5-integration-20261208-43c7b731`.
- Orders owns the separate F5-CHECKOUT patch. Card lookup in `apps/api/src/modules/orders/registration.ts` currently selects the fake provider, so ordinary checkout cannot use a registered Stripe card. Require that patch's reviewed current base before enabling the combined Stripe runtime or starting W7/M4.
- The founder and QA still need redacted evidence from the completed adapter and the actual client bank-action, device and day-30 rehearsal. The prior founder proof ran the separate Task 16a harness. [Task 16a result](F5-PROOF.md)

## Known gaps

The existing database allows one buyer-to-provider mapping per person. Switching a buyer with a fake mapping into Stripe is refused. Stripe holds the SetupIntent's durable ownership binding. Concurrent first requests may create two remote setup objects, and only the canonical mapping's setup secret is disclosed. The port still has no durable setup creation key across HTTP retries or crashes.

The application has offline coverage for the configured account and authenticated webhook delivery. Actual sandbox credentials, Stripe operations, customer bank verification, mobile devices and formal acceptance remain outside these results. Production payment activation stays off. The default Turbopack build requires an installation inside the worktree root and is part of hosted CI.

## Next ticket can start (yes or no, and why)

**Yes for the separately admitted F5-CHECKOUT patch and exact-revision integration review.** W7/M4 and the full rehearsal depend on the accepted combined backend. No A01–A12 result follows from these source checks.
