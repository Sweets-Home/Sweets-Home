# M1-REFUND-POLL · source correction

Fixes F-M1-REFUND-01 from the accepted milestone evidence: a canceled pickup order stopped refreshing while its full refund was due/processing, leaving the native screen on Refund queued after the server settled it.

Base: integrated main `11f46be570f2fcf77d5401664f914b9b05f71faa`. The only production change is the OrderDetail read-only polling condition: pending refunds keep a terminal order refreshing for pickup as well as delivery. Settled/failed results end polling. Existing order/persona/unmount guards, timer interval, API contract and all payment/refund commands remain unchanged.

Fresh founder-authorized serial eighth-slot implementer `m1-refund-poll-fix-01a25dc5-20261210`, branch `codex/M1-REFUND-POLL-20261210`, bind098f814d34eb23d93a57685a3fca5f96eb8ea0a2. Seven prior reservations/uncertain holds/history preserved. Source author and separate reviewer run serially; actual inherited model/effort confirmation unavailable, requested high for lifecycle/identity behavior.

## Test-first observations

1. Added five focused component regressions before changing production source. Four customer/maker settled/failed cases and an in-flight-unmount case require the second order read after3500ms. [Red output](red.txt): exit1, five failures; four explicitly show one read instead of two, and the first cold run also hit a5000ms timeout. No test was deleted, weakened or skipped.
2. Changed the polling guard to consider pending refunds for either fulfillment method. [Targeted green output](green.txt): exit0,15tests across the five new cases and ten retained delivery-copy checks. The new regressions require due→processing→settled/failed UI transitions, then no further reads; an unresolved read after unmount cannot restart polling.
3. [Full mobile output](full-mobile.txt): exit0,214tests in21suites. Typecheck `node node_modules/typescript/bin/tsc -p apps/mobile/tsconfig.json --noEmit`: exit0, no diagnostic output. `git diff --check` passes.

Exact commands:

```powershell
node node_modules/jest/bin/jest.js --config apps/mobile/package.json --runInBand --runTestsByPath apps/mobile/__tests__/refund-polling.test.tsx
node node_modules/jest/bin/jest.js --config apps/mobile/package.json --runInBand --runTestsByPath apps/mobile/__tests__/refund-polling.test.tsx apps/mobile/__tests__/delivery-copy.test.tsx
node node_modules/jest/bin/jest.js --config apps/mobile/package.json --runInBand
node node_modules/typescript/bin/tsc -p apps/mobile/tsconfig.json --noEmit
```

These are automated source/component checks, **not native-phone or full milestone acceptance**. The prior physical FAIL remains historical evidence. Per the founder's latest instruction, broader device testing follows the source fixes; a fresh integrated Samsung due→settled retest remains pending. iPhone/VoiceOver/TalkBack/other unexecuted rows are not passed. No existing order, stock, database, private configuration, Stripe object, app.json, dependency/lock or device setting was changed. The fix cannot issue a new payment/refund; it only repeats the existing authorized order GET while the observed refund is pending.
