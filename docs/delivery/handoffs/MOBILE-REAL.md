# MOBILE-REAL · Customer mobile test journey

## Done

Founder requested real mobile login/signup, pickup/delivery and test payments after finding only the development sandbox. Source starts from integrated main418124b; existing M4/W7 source is preserved. Explicit serial CX1/CX4/CL1 delegation was published in intake2c54d463d6d93e5182fcb9fe0d448f68aa8d88d9 before source admission. External Q3-STRIPE-DEVICE app.json/evidence ownership is untouched; five unknown holds remain counted. This source reservation is distinct from the surrendered intake coordinator.

Customer builds now start at account login/signup and protect authenticated routes; explicit development sandbox mode retains persona/fixture testing. Added salted bounded scrypt passwords, opaque hashed/revocable eight-hour sessions, database-backed account/IP attempt budgets, bounded password-derivation concurrency, strict signup validation and no role grants. Tokens and passwords remain in memory, outside AsyncStorage, commands, URLs and logs. Restart requires login; server-side cart/order identity survives.

Added maker-owned delivery settings with market ZIP coverage, exact authorized products, fee and ETA; default off. Customer basket accepts pickup or a complete covered address per maker. Unsaved edits invalidate/hide review and block re-review until saved. Saved choices use the existing cart-version/pending-request fencing and durable storage. Server-priced delivery terms (address, fee, ETA, revision) are digested, repriced under existing maker/market admission locks, persisted to the order, and shown only to authorized order parties. Changed terms require renewed consent; fees flow through the existing per-order price/payable/payment pipeline. The original stock, buffer, maker acceptance, verified test payment and protected handoff flow is retained. Public signup cannot claim a seeded maker/founder account.

Existing native Stripe setup, card binding, same-intent action/retry and stale-callback guards remain. Customer test transport is restricted to loopback/USB pending separately isolated remote ingress; development sandbox origin restrictions remain. Customer and sandbox storage namespaces are separate. README contains Windows Docker/API/ADB/Metro commands and private test-configuration steps. No dependency/lock/root manifest, active app.json, QA case evidence, live provider or production environment changes.

## Tests run (commands and results)

- Initial new password/delivery tests failed on missing implementation, then passed (3 unit cases).
- `npm run typecheck`: all six workspaces passed; final source recheck also passed after final test edits.
- `npm test -w @sah/contracts`: 12 files, 216 tests passed.
- Retained mobile suites were run per-file with `NODE_OPTIONS=--max-old-space-size=768` because a whole-process run was killed with exit137. Existing account/shell/checkout/catalog/fixture/hooks/locale/maker/orders/persistence/R3R4/real-mode/rehearsal/repeat/random/Stripe checks pass. Routing fixtures were explicitly put in sandbox mode, preserving all original assertions, with a new customer release login/signup/deep-link test (4 routing cases pass). New account component tests:3 pass. New fulfillment component tests:2 pass. Total:189 mobile cases pass across18 suites, executed per-file; no original test was deleted or weakened. The initial new fulfillment mock needed a Jest-hoisting name correction before its2 cases ran.
- `node_modules/.bin/vitest run apps/api/test/mobile-real.test.ts -t 'customer account password boundary|maker-authorized delivery'`:3 unit cases pass; five database cases are excluded by that explicit unit selection, not verified by it.
- `npm test -w @sah/api -- --run test/mobile-real.test.ts`: cannot establish owned test database, PostgreSQL connection ECONNREFUSED on localhost5432. No database assertions executed locally. Available embedded PostgreSQL is18.6 without required PostGIS and was deliberately not substituted for required16. Hosted required CI must run migrations and all API/integration/overlap/rehearsal checks.
- Five new owned-PostgreSQL integration cases cover signup/login/logout/expiry/no-grants, normalization/strict fields, throttling, quoted delivery through maker acceptance and verified fake payment, and unauthorized/tampered/out-of-area/stale quote rejection. Native Stripe external/device evidence remains separate from mocks/fake.

## Contract

Additive `POST /v1/auth/signup`, `/login`, `/logout`; account session has personId, displayName, opaque token, expiresAt. Signup accepts email/password/displayName/preferredLanguage only. No permissions are granted.

Additive public `GET /v1/makers/:makerId/fulfillment`, authenticated owner `PUT /v1/maker/fulfillment` with enabled/listingIds/postalCodes/feeMinor/etaMinutes. Server validates listing ownership and market coverage, increments revision and records audit history. Delivery eligibility is an explicit maker policy for selected products; the original catalog version defaults to pickup and is not silently rewritten.

Preview sellers accept optional `fulfillment: {method:'pickup'}` or `{method:'delivery',address:{line1,line2?,city,region,postalCode}}`; clients never supply price/ETA/revision. Offers and authorized orders optionally include immutable delivery terms; order.method may now be delivery. Existing pickup requests/replies remain compatible. Existing Stripe setup/complete/payment-action endpoints unchanged.

## Requests to other lanes

Independent exact-head/current-main security/payment QA and green full PostgreSQL16 CI are required before integration. CX1 retains root/shared-file ownership. The founder subsequently authorized one additional counted reviewer reservation, and independent review accepted that narrow exception as recorded below; this source does not release Q3 or any unknown hold. Named human engineering owner approves the concrete financial/authentication revision before merge (`needs-human-signoff`). Public web delivery presentation is not expanded in this mobile ticket; CX4 should separately validate labels for mobile-origin delivery orders before enabling that path on the website.

## Known gaps

Not a production launch: backend still supports only isolated sandbox/test environments. Public account email verification/reset/deletion, maker credential enrollment/onboarding, production retention/hosting and native store/device/provider acceptance remain separate. This ticket handles maker delivery using approved ZIPs and a quoted ETA, not geocoding/radius calculation, third-party courier dispatch or continuous tracking. Arabic copy requires bilingual device review. Sessions deliberately do not persist tokens across process restarts. Real data, real keys, live transactions, automatic sweeping and purchases stay off. Agents never read founder keyfiles or call Stripe.

## Next ticket can start

Independent QA can start after source submission and available admitted review capacity. Do not mark product A-cases passed from this source or merge without the required independent/current-CI/human gates.

## Follow-up validation and review admission

First exact source20a CI48286040104 executed actual PostgreSQL16/PostGIS:579 API cases passed, including the new account/session/no-grant tests and delivery through maker acceptance/verified fake payment; one new stale-quote test failed because it read a standardized checkout-rejected409 response at the top level instead of its error envelope. Corrected the assertion to require status409, codecheckout_rejected, zero admitted orders and the changed offer inside that envelope; no implementation guard or existing test was weakened. All189 mobile cases,216 contracts and retained other workspace suites passed in that run. A fresh full corrected-head CI remains required.

Android release JavaScript export succeeded with a single Metro worker and768MB heap (1394modules,3.8MB Hermes), with new account/delivery strings verified in the output. Initial default parallel export was killed by resource limits. This is not an APK/device/provider acceptance.

After the concrete PR and capacity question, the authenticated founder stated: "i dont have access to this chat, i approve u for another slot to keep working". Apply this only as one additional counted independent reviewer reservation for MOBILE-REAL, up to the existing founder ceiling8, retaining all five unknown holds and external Q3 reservation unchanged. This is a narrow administrative admission exception, not evidence that any old execution ended or that the platform's seven native slots increased. Only root plus one new actual native reviewer are launched here. Reviewer must independently assess this exact exception and source before acceptance; no self-review, purchases or live activation are authorized.

## Independent review corrections

Independent actual /root/mobile_real_review requested changes on exactd6f0143/base418124b and explicitly surrendered. Its extra counted slot was independently accepted under the current founder instruction; all original holds remained unchanged. Corrected-head CI48287346595 passed the full PostgreSQL16/PostGIS run before these further review fixes.

Addressed the review findings: authentication now uses a client/session generation guard independent of market loading (both delayed-market login/signup regressions failed before the fix and pass afterward); customer UI expires at server session expiry. Delivery term changes carry actual prior/new fees and ETA and show method-aware EN/AR consent, handoff instructions/actions, complete address region, and neutral real-API statement labels. Normalized saved address is reflected locally. Customer test transport remains loopback/USB-only; README binds API HOST127.0.0.1 and no longer advertises the current web delivery UI as a validation alternative. A fresh exact-head independent review and CI are required for these corrections.

Focused corrections validation:11 mobile account/fulfillment/delivery cases pass,217 shared contracts pass and all workspace typechecks pass. Full retained mobile rerun, corrected native export, hosted CI and fresh independent exact-head review remain required; no prior acceptance is carried forward.

## Delivery lifecycle completion and normal source continuation

Review2 identified fee disclosure/completion wording and the still-missing R12.03/R14.01 lifecycle. Added explicit customer receipt delivery-fee rows, maker delivery pass-through/original fee rows, Delivered wording where the method is known, neutral Completed history where it is unknown, and locale-aware history quote changes.

Added authoritative maker departure (paid confirmed delivery only, immediate eligibility, immutable original timestamp), delivery handoff only after departure, and customer confirmed-delivery cancellation with version-bound explicit retained-charge consent. Both actions lock the same order; a stale review cannot authorize changed refund terms. Before departure the original delivery fee returns once; after departure it is retained. Products and their service fee remain collected. The immutable original pending payable is reversed and replaced by an explicit retained-proceeds maker adjustment, with a balanced reclassification journal and any delivery refund obligation. No handoff or payout eligibility is invented. Actual transfer/payout activation remains off. Existing pickup cancellation scope is unchanged. Nonzero tax and refund promises leaving insufficient refundable cash fail closed for financial review. Existing manual and missing-item remedies require completed orders under the same order lock, so they cannot normally overlap a confirmed delivery cancellation.

Source continuation preflight caught an invalid combined same-branch close/reserve transition for source2 (42fe137); that reserved row was never launched and performed no engineering. Its historical transition remains audited, rather than rewritten or represented as accepted. Separately published93592ac closed it as positively no-start. Fresh source3 epoch3 then reserved/launched/bound in three individually validated transitions f3c8940/def0bad/bce986b after the prior owner was already closed. A narrow handoff guard file was added to the new source scope to enforce departure at the authoritative server boundary. The founder's real-mobile completion instruction and already-agreed R12/R14 requirements control this test-only continuation; all five unknown holds and external Q3 stayed untouched. Current source actor is mobile-real-source3-b375-20261209, not either closed old token. Independent final review must assess the continuation and financial changes.

New PostgreSQL cases cover before/after-departure cancellation, exact refund/retained liability, duplicate requests, unauthorized departure, immutable replay, direct predeparture handoff refusal and concurrent dispatch/cancellation; the original delivery case now continues through departure and verified completed handoff. New mobile cases cover itemized fees, completed delivery/history wording and stale cancellation consent. Fresh full CI and independent financial/security review are required; prior cd63 CI48289199163 passed but does not accept this newer source.

Final reviewer found the maker order-detail receipt still described the immutable original payable as "You receive" after retained-charge cancellation. A new regression failed on that label; canceled delivery now explicitly labels it Original maker amount while the statement remains authoritative for retained proceeds and adjustments. Prior199 mobile tests/19files,217 contracts, all types and single-worker Android release JS export passed at5b9dcca. Fresh CI/review on the resulting source is required.

The canceled-delivery receipt now keeps its existing polling interval while a refund is due/processing, stopping when settled or failed. Two regressions observed no refresh before the fix and cover both terminal outcomes after it; pickup polling behavior is unchanged. Quoted delivery duration is an estimate after actual departure, not an implemented agreed arrival-window policy or continuous tracking.
