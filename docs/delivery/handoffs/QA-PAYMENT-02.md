# QA-PAYMENT-02 · Preserve the original bank-authentication deadline

## Done

P1: a verified bank cancellation/failure used to replace an existing retry/action deadline with five minutes from the outcome. `onDefiniteFailure` now reuses the original deadline, opening a new window only when no deadline exists. Existing expiry/cancellation/retry-limit paths are retained. Based on main `5a84def4b0c147d49f61c6c7489a82bec4ac05f9`; no schema, credentials, production configuration or existing data edits.

Founder explicitly authorized a scoped eighth-slot exception for both P1 fixes and independent review, serially. Reservation `fix-payment-02-01a25dc5-20261209`; all seven existing reservations/uncertain holds preserved. No extra implementer launched; actual inherited model/reasoning unavailable, requested xhigh. Author does not accept own work.

## Tests run (commands and results)

- Before source fix: `node node_modules/vitest/vitest.mjs run --root apps/api --config C:/Users/abdul/AppData/Local/Temp/ocp-payment-unit.config.mjs test/payments/failure-deadline.test.ts`: **2 failed, 4 passed**. Both cancellation/failure expected 20:05, received 20:06:30.
- After fix: same command with `test/payments/retry.test.ts test/payments/fake-provider.test.ts test/payments/stripe-provider.test.ts`: **113 passed / 4 files**. Config contains only `test: { fileParallelism:false, testTimeout:30000, globalSetup:[], setupFiles:[], env:{APP_ENV:'test',PAYMENT_PROVIDER:'fake'} }`; it deliberately runs these offline unit tests without the normal database bootstrap. No tests were skipped/weakened.
- `node node_modules/typescript/bin/tsc -p apps/api/tsconfig.json`: **PASS**.
- Added PostgreSQL Stripe-route cancellation/failure regressions for persisted deadline, one provider create, one attempt, no capture and expiry at the original cutoff. Local execution pending: the existing sandbox is preserved; no create/migrate/seed/drop harness run against it. Required full PostgreSQL/retained CI and independent exact-head/current-base review remain pending.
- Actual native/browser challenge retests will be recorded separately after independent review. Unit tests do not pass native/browser or A01–A12 cases.

## Contract

No endpoint/schema changes. Existing order `deadlines.retryDeadlineAt`, notification `retryUntil`, operation result and scheduled expiry all use the original deadline after a bank failure/cancellation.

## Requests to other lanes

Independent payment/Orders review of exact PR head/base; retain `needs-human-signoff` and named human engineering-owner approval before merge. No merge is authorized by this handoff. Serial review must use a distinct admission after source author surrender.

## Known gaps

Required hosted CI, independent review, real Stripe TEST UI/native retest and named human approval are recorded separately when observed. The source is not merged. Existing sandbox orders remain intact. No live payment activation, secret access, reseed, deletion, global clock advance, sweep or purchases.

## Next ticket can start

Yes, QA-ANDROID-01 can take the same eighth slot only after this owner submits and cleanly closes; all existing seven reservations remain counted. Reviews follow serially and are independent of this source author.
