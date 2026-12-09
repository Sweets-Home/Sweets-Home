# CL-1 · Mobile & independent QA (Claude)

Claude runs this lane in the Claude desktop app. It has two jobs that never review each other: building the Expo app, and QA of the four Codex lanes.

## CTO4 native Work assignment

The founder requested active workers using only the included ChatGPT allowance. Atlas assigns Lina a native Work session for Q1, limited to `docs/delivery/qa/expectations.md` and `docs/delivery/handoffs/Q1.md`, using the actual specification and binding acceptance register. This does not claim a Claude process, execute a mobile app, or pass A01-A12. Another independent reviewer accepts Lina's Q1 changes; she never accepts her own work. Existing mobile ownership and all other acceptance gates remain unchanged.

## CTO5 native mobile assignment

W1 gate G2 and W2 are integrated. Atlas assigns Noor the M1 Expo shell in a native Work session under the same Plan 02 Task 4 contract, exclusively `apps/mobile/` and `docs/delivery/handoffs/M1.md`. This uses the actual available included executor; it does not claim a Claude process or device test. Rami's concurrent W3 assignment owns shared contracts, so Noor only consumes their currently integrated exports and never edits that package. Root manifests/locks and `docs/decision-log.md` DL-25 remain Atlas's exclusive integration work. Request those changes in the M1 handoff. Noor declares mobile package-local dependencies, verifies a supported stable Expo SDK from current official guidance and generated package metadata, and records exact selected versions for Atlas. Independent QA remains separate. Synthetic persona access is sandbox-only; no production auth or keys are enabled. Arabic remains draft pending bilingual approval before live use. Device execution and acceptance stay pending until actually observed.

## CTO5 M1 review and device hold

The first native M1 source and one bounded repair have been submitted and cleanly surrendered. Draft PR #22 remains M1, not a completed device gate. Noor's repair uses Expo fetch directly and non-overlapping periodic polling; a separate Nabil session checks current source, lock, bundle and CI. The earlier broad Claude lane label does not claim a Claude executor. Actual device startup and TalkBack/VoiceOver are unavailable here; M2/M3 do not start from source tests, an export or green CI alone. Atlas preserves the draft and root-lock ownership; all A01–A12 remain unverified.

## Your paths

- `apps/mobile/`
- `docs/delivery/qa/` (expectations, evidence, defects)
- `tools/plan-checks/` (the plan checks; after W8, remove the `todo` mark from the three R3 probes and confirm they pass)
- `docs/qa/p1-device-checklist.md`, `docs/runbooks/founder-demo.md` (together with CX-4)

You read `packages/contracts` and never edit it. A contract change you need goes to CX-4 as a request in your handoff note.

## Mobile tickets

| Ticket | Plan | Works against |
|---|---|---|
| M1 | P02 Task 4: Expo shell, providers, persona sign-in, build and market banner | Contract fixtures (gate G2) |
| M2 | P02 Task 5 plus the mobile parts of R3-A1–A5 and R4-A6/A7 | Fixtures, then the real API after O4 and O5 |
| M3 | P02 Task 6: maker queue, accept and decline, pickup code, statement | Fixtures, then the API after O5, O6 and F2 |
| M4 | P02 Task 10 (mobile): Stripe test mode | After F5; publishable test key entered by a founder |

## QA tickets

| Ticket | What | Output |
|---|---|---|
| Q1 | Write the expected outcome of every A01–A12 case from the spec and roadmap, before the code exists: the fixture, the steps, and what must be observed (money, stock, statuses) | `docs/delivery/qa/expectations.md` |
| Q2 | Review each server or web PR that touches stock, money, concurrency or permissions against its plan task and the binding R2/R3/R4 tables. File each defect to the owning lane | Review comments; `docs/delivery/qa/defects.md` |
| Q3 | On the integrated build: run the plan's tests on PostgreSQL 16, the day-12 and day-30 rehearsals and the device checklist (founders run the device rows). Record build, environment, commands and observed results per case | `docs/delivery/qa/evidence/<case>.md` |

A case is marked passed only in `docs/delivery/qa/evidence/`, and only with integrated-build evidence.

## CTO15 M2-PERSIST compatibility repair and shared-lock integration

Historical prelaunch scope, now completed as recorded below: after REC2 operational acceptance, Atlas prepared normal M2-PERSIST epoch2 on canonical cl1/M2-persistent-checkout for a fresh qualified Mobile/Platform owner. Prior epoch1 source04decfb/PR74heada36ac06e was positively submitted and closed; it granted no new write authority. Fresh admission and binding preceded all new edits.

Explicit shared-file delegation, matching CX1 and CL1: apps/mobile/; package-lock.json for the existing Expo58-compatible AsyncStorage2.2.0 dependency and its strictly required lock records only; docs/delivery/handoffs/M2-PERSIST.md. CX1 grants this bounded root-lock exception under AGENTS rule3 and does not write the lock concurrently. No root package.json, overrides, CI, API, contracts, other delivery/QA documents, policy or provider changes.

Refresh against latest main and preserve all partner PR73/77 code and tests: stable remember callbacks, quantity controls, setQuantity, startNewRequest/repeatOf and guarded result recovery. Combine native persistent storage and backend namespace fencing with those methods; never overlay the old basket.tsx wholesale. Preserve pending-before-send, one original request, fail-closed persistence/corrupt records, no bearer-token persistence and buyer/market/backend isolation. No force-push: publish a non-force descendant with current main preserved. Keep all previous tests and add only meaningful integration coverage for partner behavior through persistence if needed.

Completed delegation outcome: the matching published scope received independent pair-only acceptance6162118068 before fresh normal epoch2 source3d8e71d082ca04643ae8fa1d1cf47815da8a434f. Separate current-pair QA6162163048 and both required hosted checks preceded PR74 integrationd371abd4fe9d20b0f4de7ae5d0d6a3f9286d0b95; accepted treecfaebb0263ba79b20f2e9daf3d9b284023fc0db1 matched. The source and reviewer positively surrendered. This one-task root-lock exception is complete and grants no future edits, token reuse or ongoing root-lock writer. Root shared-file ownership remains CX1; any later exception needs a new matching recorded scope and admission. The later mobile repeat guard has no dependency/lock scope.

Require the full current mobile suite, types, lock-record diff and audit, actual current CI, plus a separate exact-head/current-main reviewer. Physical force-close/reopen, new-control TalkBack, iOS/VoiceOver and formal A-cases need actual evidence; source tests do not waive them. Q3-A10's active docs/delivery/qa/ and docs/qa/ ownership is untouched. This delegates only the approved finite persistence repair and shared-lock integration, not live Stripe or new business policy.

## CTO21 · Accepted backend and bounded Stripe client assignments

This is the selectively reconciled continuation of CTO20's preserved queued client scope, not a merge/cherry-pick of its stale branch. Current main619f15dc includes accepted full F5 backend112 (corrected head34af3b24, separate Nabil acceptance with331 reproduced PostgreSQL cases and green merged-mainCI48196479642). Founder Abdulrahman Ibrahim's trusted8December instruction explicitly authorizes this finite test-only backend/web/mobile/final-rehearsal work; subsequent REC3 approval and try-now instruction are recorded. No future manual-diff inspection, actual provider/device/bilingual/A-case acceptance, or live activation is inferred.

Rami owns P1 W7 on cx4/W7-stripe-test-mode, requested gpt-6.2-sol/xhigh for payment identity and stale-callback/concurrency risks. Fresh shared admission and actual session binding precede edits. Exclusive scope: apps/web/; packages/i18n/src/en.ts; packages/i18n/src/ar.ts; packages/i18n/test/ only for required payment-copy/parity regressions; package-lock.json only for required @stripe/stripe-js and @stripe/react-stripe-js dependencies and their necessary records; docs/delivery/handoffs/W7.md. This is the explicit paired CX1/CX4 one-task shared-lock exception under AGENTS rule3. CX1 and M4 do not write that lock concurrently. No root package.json/overrides, CI, API/provider/business/migration/shared-contract schemas or production configuration changes. Existing client methods already expose setupPayment, completePayment, paymentAction and completePaymentAction; checkpoint a concrete contract/API gap before any outside-path edit.

Noor owns P1 M4 after accepted W7 and lock closeout, requested gpt-6.2-sol/xhigh. Exclusive future scope: apps/mobile/; package-lock.json only for the repo's actual Expo-compatible @stripe/stripe-react-native dependency and its required records; docs/delivery/handoffs/M4.md. Paired CX1/CL1 shared-lock exception only after a fresh exclusive M4 reservation; no current M4 writer is implied. Consume CX4 contracts without editing them. Verify supported SDK/peer versions against current installed metadata and primary documentation rather than copying the old plan's native-version/Expo-Go statements. Preserve all partner-integrated mobile quantity/persistence/repeat/receipt/callback behavior. No root package.json/overrides/CI/API/contracts/shared i18n writes.

Both clients must use the server-returned provider. Stripe requires a founder-entered pk_test_ key; missing/invalid keys never fall back to fake cards. Agents never read private keyfiles, test keys or signing secrets and make no external Stripe calls. Secrets remain transient, outside caches/storage/URLs/logs/evidence. Only server-verified completePayment returns the new card for checkout or deliberate retry. Cancel, error, unmount, signout, buyer/backend/market change and stale callbacks must neither select an old method nor issue stale follow-ups. Confirm bank authentication on the SAME original PaymentIntent with its same saved method before server nudge/readback; no new charge or extended original deadline. Existing fixture/fake and every checkout/history/assent/retry/cancellation/staff/EN-AR fix stay intact. Do not replace current components wholesale with outdated Task10 examples.

Test first with mocked/injected provider SDK boundaries, no provider network calls: success/cancel/error/new-card replacement, canceled/signed-out/stale/unmounted callbacks, same-intent/saved-method verification, expiry and zero secret persistence. Require supported locked dependencies, meaningful browser/component regressions, retained suites, EN/AR accessible errors, full current workspace typecheck/build/audit/tests, real PostgreSQL16/overlap/helpers CI and separate exact-head/current-base qualified review. Keep needs-human-signoff for financial source and record trusted finite test-only authorization honestly. Source/SDK mocks and exports do not supply physical-device, external-provider or complete A01–A12 evidence.

Lina independently reviews accepted source and runs Q3 integrated rehearsal after W7/M4. Source authors positively close before independent QA reuses the one worker/reviewer slot. Five unknown execution holds plus Atlas plus one worker/reviewer consume actual limit7, so W7, M4 and reviews are serial; the founder ceiling8 does not create capacity. Current shared state controls liveness. Included allowance only; no purchases, live payments, production activation or automatic sweeping.


## MOBILE-REAL · founder-directed test customer app (9 December 2026)

The founder requested real login/signup, delivery/pickup and test payments while retaining the sandbox. Assign one serial cross-lane task MOBILE-REAL: CX1 owns account/session API, additive migrations, server fulfillment and scoped tests; CX4 owns compatible client contracts and tests; CL1 owns customer app screens and tests. One admitted qualified source worker performs these responsibilities serially, with exclusive paths recorded in shared dispatch. Root manifests/locks, app.json (active Q3 device owner), existing QA evidence and production configuration are excluded. Keep synthetic-only sandbox/test server environments, test keys entered only by founder, no live calls/data, no role grant on signup. Maker-authorized coverage/fee/ETA, server-priced immutable terms and stale-review fencing are required; never invent delivery fees or eligibility. Session credentials must not be written to AsyncStorage. Preserve existing sandbox personas and all checkout recovery/idempotency guards.

Use test-first auth/fulfillment/integration/component coverage, retained suites/types and separate exact-head/current-main independent security/payment review before merge. Source scope is authorized by the founder request; merging financial/auth changes still needs the named human owner on a concrete reviewed revision. This is not completed product/device acceptance.
