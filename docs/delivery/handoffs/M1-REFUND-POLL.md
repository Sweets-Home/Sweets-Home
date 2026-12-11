# M1-REFUND-POLL

## Done

Fixed the source cause of F-M1-REFUND-01. Native customer/maker pickup order details now continue refreshing a due/processing refund after the order becomes canceled, just as delivery already did. Polling stops once the refund is settled or failed. The three-line production diff changes only that read-only condition and its effect dependency; all stale-view, identity, unmount, interval and money-command behavior is retained.

Founder explicitly requested fixing outstanding problems before broader testing. Fresh serial eighth-slot source reservation `m1-refund-poll-fix-01a25dc5-20261210`, branch `codex/M1-REFUND-POLL-20261210`, source base11f46be5. Requested high for lifecycle/identity regression risk; actual inherited runtime confirmation unavailable. Source/test/handoff/new evidence paths only; seven existing reservations/uncertain holds are preserved. Separate qualified review follows positive author surrender.

## Tests run (commands and results)

- `node node_modules/jest/bin/jest.js --config apps/mobile/package.json --runInBand --runTestsByPath apps/mobile/__tests__/refund-polling.test.tsx`: before source fix, exit1,5failures. Four failed because the poll never made the expected second GET; the first cold run also timed out. Original red output retained.
- Same command including `apps/mobile/__tests__/delivery-copy.test.tsx`: after fix, exit0,15/15. New customer/maker tests cover due→processing→settled and due→processing→failed, stop after final result, and stop after unmount with a request in flight. Existing delivery regressions pass unchanged.
- `node node_modules/jest/bin/jest.js --config apps/mobile/package.json --runInBand`: exit0,214tests/21suites.
- `node node_modules/typescript/bin/tsc -p apps/mobile/tsconfig.json --noEmit`: exit0, no diagnostics.
- `git diff --check`: exit0. Hosted required CI and exact-head/current-base independent source review remain required; attach their actual verdict/links on the PR.

Raw red/green/full outputs and scope: `docs/delivery/qa/m1-refund-poll-fix-2026-12-10/`. No full acceptance case or device PASS is inferred from these source checks.

## Contract (endpoints, sample requests and responses, or none)

No contract or endpoint changes. Only the existing order GET continues while a refund status is due or processing. No new POST, payment/refund dispatch, approval, permission, migration, production configuration or private credential handling. Synthetic fixture tests only; shared sandbox orders/stock and device state untouched.

## Requests to other lanes

Independent QA: review this exact source/head/current base and required CI, verify the retained delivery/stale-view safeguards, and record the source verdict before integration. Integration coordinator/founder: merge only after the independent exact-pair verdict and required checks. Follow-up QA: after source fixes are integrated, rerun the actual Samsung pickup-cancel/refund convergence check against that build and keep original FAIL evidence unchanged. The already-sent notice is a distinct source ticket.

## Known gaps

Source regression is fixed and automated checks pass. A new native-phone retest is pending for the testing phase; no iPhone/VoiceOver or other unexecuted acceptance row is passed. The milestone remains blocked by remaining acceptance criteria. This PR does not update or overwrite the prior accepted matrix, manifests or captured evidence.

## Next ticket can start (yes or no, and why)

Yes, after this author positively submits/surrenders and the next review/implementation owner wins fresh admission in the serial eighth slot. First independent source review, then the separate already-sent notice correction. Broader testing follows the fixes as requested.
