# M2-PERSIST — durable mobile checkout recovery

## Done

- Refreshed PR #74 epoch 2 from main `3bc692966be7b701b18ca74ac7dc49bdd1631bf0`, which includes the partner PR #73 callback fix, PR #77 rehearsal fixes, PR #72 API checks and PR #71 browser journeys. Ported the native storage work from source `04decfb562b59c6935f23a15c712803f706bc9b5` and PR #74 head `a36ac06e075955e3dff588138459d0b80225aea5` onto that runtime base.
- The default `BasketProvider` now uses the shared transactional AsyncStorage adapter. Fresh store instances reload carts, pending request identity and receipts. The persisted namespace separates the in-app fixture backend from each normalized real sandbox origin. The shared store scopes records by buyer and market, and the provider includes backend identity when fencing late updates.
- Existing quantity edits, `startNewRequest`/`repeatOf`, and stable `remember`/`rememberReceipt` callbacks remain in the provider. A fresh native store reads the edited quantity and repeat link written by those methods.
- A successful pending-state write precedes the checkout POST. After a committed reply is lost, a fresh store and controller find the original purchase by intent. Storage write failures prevent sending, and corrupted records remain available for diagnosis. Protected recovery requires signing in again because the session token stays in memory.
- Uses AsyncStorage `2.2.0`, the version bundled for Expo `58.1.0`. The matching CX-1 and CL-1 lane sections at PR #79 head `09ebb76f4d32d62db3c8156bf5b29a21aa288012` explicitly delegate the mobile dependency's required root lock records under AGENTS rule 3.

## Tests run (commands and results)

- Before switching the default provider to native storage, `npm test -w @sah/mobile -- __tests__/persistence.test.tsx` reported 6 passed and 2 failed. The default provider loaded a different cart ID, and the fresh native store found an empty cart after the quantity and repeat edits.
- After wiring the provider, `npm test -w @sah/mobile -- __tests__/persistence.test.tsx` passed all 8 cases. They cover fresh-store restoration, default provider wiring, quantity and repeat persistence, stable receipt callbacks during hydration, committed fixture-reply loss and recovery, write failure, backend/buyer/market separation and corrupt-state refusal. The lost-reply test checks the original body and key, an exact intent GET after restart, one POST total, one stock decrement, and absence of the session token in storage.
- `npm test -w @sah/mobile` passed 85 tests across 14 suites, including all 77 current-main tests. The new lookup assertion matches the exact intent path because checkout review also calls the recent-intents endpoint.
- `npm run typecheck -w @sah/mobile`, `npm audit --audit-level=moderate` and `git diff --check` passed. The audit reported 0 vulnerabilities.
- A parsed lock comparison with current main found 1,324 existing records and 1,327 resulting records. The mobile workspace dependency list is the only modified record. AsyncStorage, `is-plain-obj` and `merge-options` are the three added records. No records were removed.

## Contract

Uses the existing checkout store and controller contracts. Jest uses the package's official AsyncStorage mock for fresh store lifetimes and the actual in-app fixture backend through the shared API client for recovery.

## Requests to other lanes

- Atlas/CX-4, publish the scoped source on the existing canonical branch and independently verify the exact resulting PR head and current base after required hosted CI.
- Founder/device QA, verify physical Android force-close and reopen during placement, sign in as the same synthetic buyer and confirm the original request. Check storage failure, TalkBack for the updated controls, and the iOS/VoiceOver path when hardware is available.

## Known gaps

Physical restart recovery, Android TalkBack, iOS/VoiceOver, bilingual approval, Stripe provider proof and A01–A12 acceptance remain open. The test results cover the mocked native storage boundary and synthetic fixture transport.

## Next ticket can start (yes or no, and why)

Yes, independent source review can start once Atlas publishes the candidate. Integrated mobile acceptance remains dependent on the required current CI and physical-device evidence.
