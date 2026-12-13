# Android receipt retest

Source da27f40d348eace59974c3d2bc8413d6f3faf6a1 plus the held-child correction in this PR against f3dc0b2cd564bc102a855acdb730ec90ec834dba. See [the tests](../../../../apps/mobile/src/__tests__/receipt-freshness.test.tsx). No changes to server, payments, storage, prices or authorization. Synthetic personas only.

| Case | Expected | Automated result |
|---|---|---|
| N1 | Maker A confirms $21.20, B declines. Gross capture updates without another checkout. | PASS component |
| N2 | After a price change then peanut, review the linked child's new ingredients without submitting. | PASS component |
| N2 cold receipt | Validate the child and display peanut after reading an uncached root. | PASS component |
| N2 cached receipt | A remembered root with no child links must check the server before requesting consent. | PASS component |
| Pending revision | A processing child resolves on the original parent screen with no duplicate checkout. | PASS component |
| Held revision | Review discovers a held order placed elsewhere. That order updates to confirmed and $21.20 without another submission. | PASS component |
| N3 English and Arabic | Canceled pickup labels the original maker amount as historical, consistent with canceled delivery. | PASS two component tests |
| Handoff | Authoritative Completed replaces the waiting notice after the other party confirms. | PASS component |

## Test trail

The two additional cases requested in [review 6317019946](https://github.com/Sweets-Home/Sweets-Home/pull/162#pullrequestreview-6317019946) failed separately on 8e70fd3. A remembered offer still showed wheat and milk alone. A processing child still showed no capture. After correction the mobile TypeScript compiler exited 0 and the full suite passed 222/222 across 22 suites in 50.894 seconds. See the handoff for exact commands.

[Review 6317081147](https://github.com/Sweets-Home/Sweets-Home/pull/162#pullrequestreview-6317081147) confirmed both prior reproductions resolved. A distinct interaction remained when Review discovered a held order. The new test failed on f40935d. After removing the obsolete step guard, TypeScript passed and Jest passed 223/223 tests in 22 suites, 51.441 s.

## Device provenance

Samsung SM-S928U1, Android 17, installed development app 0.0.0. Local fresh PostgreSQL synthetic run 7d8e341bb742, fake provider, API label nfix-cf328da4, Metro 8083, API 33813. The initial virtual entry resolved the earlier m1-auto12 screen via a dependency junction. Exclude that build's UI observations from fix acceptance. The API banner alone does not identify the native bundle. The isolated workspace now resolves @sah/mobile locally.

## Remaining scope

This PR does not mark any roadmap exit passed. Reconcile accepted evidence against main after merge. The [prior matrix](../m1-android-web-closeout-2026-12-11/ACCEPTANCE-MATRIX.md) and [automation supplement](../m1-auto-1212/RESULTS.md) still require engineering evidence for simultaneous claims, time boundaries and dispatch, staff recovery, adjustments, remedies and reconciliation, restored frontend readback, delivery coverage and accessibility. Keep the stopped TalkBack evidence follow-up partial. iPhone and VoiceOver are deferred. [Founder steps](../m1-auto-1212/FOUNDERS.md) remain separate.
