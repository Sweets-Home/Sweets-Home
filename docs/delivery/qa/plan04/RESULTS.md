# Plan 04 candidate evidence · December 14, 2026

The coordinator tested local source archives on Windows with PowerShell 7, Node 26.15.0, Vitest 4.1.12 and isolated loopback PostGIS 16 containers. The runner uses the fake provider. The retained test database IDs below are local diagnostic references. No live or founder sandbox data is required. Results below are engineering observations pending independent acceptance on integrated source.

## Source manifest

| Ref | Commit | Scope |
|---|---|---|
| main after #176 | 691e3b80f85cade8851ce04056e3ca020cd51c64 | F7 replay |
| [#177](https://github.com/Sweets-Home/Sweets-Home/pull/177) | 8c452f07f52a9a7f845f1c883fec46214830d94c | Scheduling and holds |
| [#178](https://github.com/Sweets-Home/Sweets-Home/pull/178) | 8125d05873219b829eb7aed3f2941d046949f0c0 | Intake, review and appeal |
| [#179](https://github.com/Sweets-Home/Sweets-Home/pull/179) | 6422b36b32e779b015e25ca72b53ef81b6885304 | Recovery, dispute and dispatch checks |

## Repeat locally

Use a clean checkout with the commits available, matching installed dependencies, a cached postgis/postgis:16-3.4 image and Docker running. Use a dedicated PowerShell process. The runner stages tracked apps and packages changes in a temporary Git index and creates a separate database. It retains the stopped container. An overlapping patch or unavailable fixture should stop the run.

```powershell
$base = '691e3b80f85cade8851ce04056e3ca020cd51c64'
$heads = @(
  '8c452f07f52a9a7f845f1c883fec46214830d94c'
  '8125d05873219b829eb7aed3f2941d046949f0c0'
  '6422b36b32e779b015e25ca72b53ef81b6885304'
)
node --import tsx docs/delivery/qa/plan04/replay.mts .
& ./docs/delivery/qa/plan04/combined.ps1 -Base $base -Heads $base -DeliveryOnly
& ./docs/delivery/qa/plan04/combined.ps1 -Base $base -Heads $heads
```

The replay command reads the local checkout. The combined command includes the five delivery scenarios added after the 126-test run. Each tree ID predates the supplemental test files copied from this evidence folder.

## Observed

- Main tree 2a8e2bb40ca7c0dd94b5f0492609ff4e4c6a1a23. F7 enumerated 720 sequences. Only SFRVNP and SRFVNP settled. All 42 duplicate probes preserved the result and all 42 changed-actor conflicts were rejected. See [F04](F04.md).
- Main delivery tests passed 5/5 on sah_test_28bad72801d7. The first draft incorrectly expected one fake object including declines and compared negative zero with zero. The revised proof checks two objects with one 5040 balance entry and uses integer subtraction. The fixture publishes an isolated 2000 version for maker B.
- F1. A confirmed with maker payable 4160 and gross platform proceeds 880. B's 2120 failure offered retry and held one unit. After 301 seconds and worker drain it held none, with no payable. A remained confirmed.
- F3. Cancellation before confirmation produced no charge. Before departure the settled refund was 800 and maker balance 3360. After departure the refund was zero and maker balance 4160. Both late cases retained 880 gross platform proceeds. Tier counting remains unverified.
- F4. Maker cancellation settled 5040, reversed sale revenue and left 150 processor cost to the maker. Reschedule refusal is outside this fixture.
- Candidate tree 64cc0e5c1718027637d0734d9fe8c694e5abb245 passed API typecheck and 126/126 tests across 13 files on sah_test_e2bb90fb761c. Includes F5–F8, real PostgreSQL contention, scoped authorizations, deadlines, refund worker preflight and the supplemental fee and offset proofs. The case suite registers routes and jobs locally. A server using the shared registry still needs integration.
- Historical baseline before fixes, tree e148add64b2de6a22f1f44bfbc7e3100d8c20300, passed 106 tests and a separate offset proof. Independent review still found payout eligibility and clock issues, case review and reversal issues, and a discretionary refund race during preflight or retry. Those results cannot be used to accept the replacement heads.

## Integration failures retained for regression

All six draft revisions below passed their individual hosted checks. Testing the branches together exposed two compatibility failures. Keep the original revisions for reproduction only.

| Initial head | Result |
|---|---|
| #180 a273be616205ea22c70b360e2e9cab538dc2ca8e | Governance, delayed notice regressions in independent review 6342870004 |
| #181 5845b53c43e3efa9f5c90498d216752945c73bfb | Partial refund and tax allocation |
| #182 45ae5cc653858a4a3e5fbf543b4f63388986155e | Platform goodwill and aggregate thresholds |

- The three commits from the source manifest plus #180–182 produced tree 8adac4b01d14d3f45ce0b44cbd5656af3932378a. API typecheck stopped in payments/recovery/fixture.ts at line 59. The tax revision required a fifth argument for an existing whole-item call. No database tests ran on that tree.
- Excluding #181 isolated tree 61c80ee5240403755d34ed3352602c50027a33bd. On sah_test_4aae4a44ddee, 156 passed and eight case decision tests failed. The credit revision added maker debits to a helper used by the cases workflow, which already included the proposed and sibling debits. Recheck both approval directions, reversal, expiry and release.
- Separate QA accepted #177 in review 6342847012 and #179 in 6342860114. Review 6342857629 held #178 because a nonfounder Owner could resolve a founder appeal. Review 6342870004 demonstrated a response deadline could pass before notice and an appeal could end less than seven days from notice.

## Eight-branch regression

[Manifest and test references](candidate-209.json) record the exact input commits in order. The runner applied only the apps and packages changes from those heads. The candidate passed API typecheck and 209/209 tests in 21 files. All eight earlier failures passed. This includes the compatibility fix for #179, pending and reversed debit accounting, role-gated review, and delayed notice tests. After the run began, #177 merged at 6ece6cc78d409244bb94a9bc4efd32e824b8979f. Its apps and packages matched the tested payout head exactly.

```powershell
$manifest = Get-Content ./docs/delivery/qa/plan04/candidate-209.json -Raw | ConvertFrom-Json
& ./docs/delivery/qa/plan04/combined.ps1 -Base $manifest.base -Heads $manifest.heads
```

[The execution test](execution-proof.ts.txt) binds a real persisted synthetic batch with 840 net to the fake execution worker. It discards the first reply, recreates the service, rejects an early replacement, reconciles original evidence, pays the linked replacement once and closes one receivable on independent collection proof. The test supplies current eligibility, hold status and destination. It is not a production adapter.

Two additional independent probes in review 6343034820 blocked the #183 revision in this manifest despite the green suite. A late hold release could outlast an expiring grant and a conflicting original payout report could permit a queued replacement. The historical manifest does not establish readiness to send funds.

## Follow-up gates

Require review tied to each current base and head, hosted checks and named signoff for protected changes. Wire cases and timers, prove remedy totals count maker debits exactly once in both directions, enforce a distinct executor and reconcile partial adjustments. Keep payout dispatch disabled pending durable attempts, current-signal checks, settlement and three-way reconciliation. Verify credit tender integration and signed tax bindings separately. Require scoped client contracts, English and Arabic web and device evidence and an independent integrated verdict before closing Plan 04.
