# M1-NFIX

## Held child follow-up

Fresh admission m1-nfix3-01a25dc5, epoch 3. Review-discovered held orders now remain eligible for refresh. The new test failed on f40935d and passed with the correction. Final TypeScript exit 0 and 223/223 tests green, superseding prior counts.

## Review follow-up

[Updated tests and provenance](../qa/m1-nfix/RETEST.md) cover the two findings from independent review 6317019946. Fresh admission m1-nfix2-01a25dc5, epoch 2. Both new tests failed before correction and the full suite passed 222/222 after da27f40. The earlier 220 count below applies only to the first candidate.

## Done

CL-1 mobile display fixes for [PR 161](https://github.com/Sweets-Home/Sweets-Home/pull/161) N1–N3 and the Android counterpart to F-M1-HANDOFF-NOTICE-01. Source f3dc0b2c → cf328da4 → 11596d57. No money movement, authorization, API, pricing or database changes. Fresh serial reservation m1-nfix-01a25dc5, epoch 1. Requested xhigh for order state and disclosure, runtime settings unconfirmed.

## Tests run (commands and results)

From apps/mobile, using the existing matching dependency tree and direct CLI entry points because the local junction does not have .bin shims.

- `node ../../node_modules/jest/bin/jest.js --runInBand receipt-freshness --testTimeout=15000` initially failed all four cases on the prior code. The total stayed zero, review omitted peanut and both canceled pickup translations still promised proceeds. All four passed after the fix. A fifth test reproduced stale cold-open terms and passed after validating server revision links.
- `node ../../node_modules/jest/bin/jest.js --runInBand receipt-freshness -t "waiting notice" --silent` reproduced the pending notice alongside Picked up. The notice now depends on confirmed status.
- `node ../../node_modules/typescript/bin/tsc --noEmit` exited 0 with no output.
- `node ../../node_modules/jest/bin/jest.js --runInBand --silent` passed 22/22 suites and 220/220 tests in 46.18 s after all fixes.
- `git diff --check` passed.

## Contract

No contract changes. Read the existing scoped intent for live orders every five seconds, check identities and update order rows only. Follow linked revision metadata when re-opening a cold receipt. Canceled receipts identify original proceeds. Earnings remains authoritative for payable and adjustments.

## Requests to other lanes

CX-4 should fix the web waiting notice and verify refresh of placed orders. Independent QA must check the exact PR head and base.

## Known gaps

Component tests do not establish physical or integrated acceptance. Samsung replay pending. Earlier Phase 1 matrix and PRs 160/161 remain separate. Real Stripe test configuration and the existing sandbox remain untouched.

## Next ticket can start

Yes for the separate web fix after serial handoff. No for milestone closure.
