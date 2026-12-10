# Independent P1 source review · 9–10 December 2026

## QA-ANDROID-01 · PR 137

Repository `Sweets-Home/Sweets-Home`. Reviewed head `323a93885c8a729890df53a69dc3650bcb017ea2` on main base `5a84def4b0c147d49f61c6c7489a82bec4ac05f9`. The four-file diff contains the native receipt, its new regressions, a retained fixture test clock, and the ticket handoff.

Source review found no blocking defect. Receipt reads use the scoped order client and check exact order, checkout and maker identity before accepting its public name. Resolutions from a superseded effect or invalidated persona are ignored. Individual read failures retain the other maker’s name and expose a retry. The existing receipt amounts and order actions remain bound to the original receipt. The fixture clock now advances in chronological order across the retained scenarios. Its existing checks are intact. Native behavior is recorded separately in the retest report.

- Independent targeted run of `receipt-maker-names.test.tsx` and `fixture-checkout.test.tsx` passed all 11 tests.
- `node node_modules/jest/bin/jest.js --config apps/mobile/package.json --runInBand` passed 209 tests in 20 suites.
- `node node_modules/typescript/bin/tsc -p apps/mobile/tsconfig.json --noEmit` and `git diff --check 5a84def4 323a9388` passed.
- Hosted [PR CI](https://github.com/Sweets-Home/Sweets-Home/actions/runs/48467529905) and [push CI](https://github.com/Sweets-Home/Sweets-Home/actions/runs/48467493543) passed, including clean install, audit, typecheck, web build, all workspace tests, PostgreSQL 16 overlap, and the existing owned fake-recovery run.
- Independent QA accepted this exact pair after the four empty-basket native checks and both action targets passed. [GitHub evidence comment](https://github.com/Sweets-Home/Sweets-Home/pull/137#pullrequestreview-6273721653).

## QA-PAYMENT-02 · PR 136

Repository `Sweets-Home/Sweets-Home`. Reviewed head `0e853292bd057927ce57fbdb277ea5ba530e3bd3` on stacked base `323a93885c8a729890df53a69dc3650bcb017ea2`. The five-file diff is the payment failure module, three payment test files and the handoff. The imported mobile prerequisite equals the reviewed PR 137 commit.

Source review found no blocking defect. The locked failure handler retains an existing deadline and creates a new window only when no deadline exists. Existing closed and expired branches remain reachable, and persisted Stripe-route coverage checks one attempt, one provider create, zero capture and expiry at the original instant for both canceled and failed outcomes. The retained replacement-card regression now retries at the original deadline minus 1 ms and still requires the second attempt to use the replacement card and confirm the same order. The label and named human engineering owner’s approval remain required before merge.

- Independent `vitest` rerun of `failure-deadline.test.ts`, `retry.test.ts`, `fake-provider.test.ts` and `stripe-provider.test.ts` passed all 113 tests in four files under the same offline unit config documented in the handoff. That config has no database setup files or global hooks.
- `node node_modules/typescript/bin/tsc -p apps/api/tsconfig.json` and `git diff --check 323a9388 0e853292` passed.
- Hosted [PR CI](https://github.com/Sweets-Home/Sweets-Home/actions/runs/48467699923) and [push CI](https://github.com/Sweets-Home/Sweets-Home/actions/runs/48467692943) passed, including clean install, audit, workspace checks, retained tests and the PostgreSQL 16 run. The local existing database was not used for the isolated CI harness.
- Independent QA accepted this exact pair after all four Android and browser Stripe TEST Cancel/Fail retests passed. `needs-human-signoff` was verified. [GitHub evidence comment](https://github.com/Sweets-Home/Sweets-Home/pull/136#pullrequestreview-6273721893).

## Admission and candidate environment

Source implementer closeouts precede the reviewer reserve at `84b13ff3b7162b438ed357f568574942c13f2eeb` and once-only launch at `01954c589d743a6b135eaef30e8e95a3115d0230`. This independent reviewer bound the distinct `/root/independent_p1_review` session at `a6c68d08ccc467278c06f13c38487033b6b28ce3`. The integrated dispatch snapshot and transition validator passed. The state commit contains only `dispatch/state.json`, uses the observed prior SHA as sole parent, and won its non-force expected-SHA update. The original seven prior reservations were preserved. The scoped eighth-slot exception authorizes this serial assignment and its documented runtime installation. It leaves the existing holds and financial merge gate in place.

The device and browser rehearse the original runtime checkout at `418124b3e8422f0185e86dc2982c734a3bf14512` with the two exact reviewed production blobs installed after matching original and current-main preimages. Original CRLF worktree files matched the Git preimages after line-ending normalization, and exact raw Git blob bytes were installed. Payment `failure.ts` has Git blob `f305272f11d8469d29196508c7fca9338b648558` and SHA-256 `3e4c654347c7c0fbc3775e515d6ce2d08389e56ead8f0e136a19c8e71bd9d071`. Mobile `CheckoutResult.tsx` has Git blob `bcd6af53b00fc5525f603c3dde5f6717d297daac` and SHA-256 `44d57bda25bb21d55dece743600b0c6df574d828b9ded46cb41926369c7350fe`. Byte hashes of unrelated dirty `apps/mobile/app.json` and `apps/mobile/package.json` stayed `fbf8f8e5dcad13f3cb76ccb2be9db93db2bae7e2` and `7337d9b77d9777c0989ff43e4962a401302cfe0f` respectively as Git blob hashes.

API watcher listener changed PID 29200 to 31720 at 03:57:09 UTC. The existing plain-`tsx` background worker was restarted via `npm --workspace apps/api run worker` before accepting challenge orders. Worker runtime PID changed 8476 to 12760 at 04:01:57 UTC. Tests used the configured sandbox at API 3000, web 3200 and Metro 8081 without reading credential files. This evidence concerns the candidate runtime and two defect retests. Integrated A01–A12 acceptance remains a separate gate.
