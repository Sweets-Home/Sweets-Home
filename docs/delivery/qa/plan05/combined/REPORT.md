# Plan 05 · Combined repair rehearsal

**23 December 2026 · PASS for the tested repairs on a temporary candidate. Integrated acceptance remains open.** The [original verdict](../RESULTS.md) on `985d49e66b418031fa295596ba6397ab098cc2b2` remains **FAIL**. Both incorrect $88 fake settlements remain recorded against that build. No original journal, decision, observation or discrepancy was rewritten. This rehearsal tested proposed changes together without merging to main.

The disposable local commit was `d52f8f34c72660643748431adcc779c97ade5818`. Its tree was `a2f64a867e5c44a97ec2e2730692c43ba145776d`. Each input below had the same original base above. The evidence PR is separate from these application changes.

| Order | Proposed change | Exact head | Tree after combination |
|---|---|---|---|
| 1 | [#264 · P05-11S](https://github.com/Sweets-Home/Sweets-Home/pull/264) | `8dbf05f9e1a290739c2afc06ab2ca5c310804bd8` | `100a2040a1c0abe337f87d6c20351276047a5fdd` |
| 2 | [#266 · P05-02S](https://github.com/Sweets-Home/Sweets-Home/pull/266) | `dd507beda1b2566e2885ba18f5054419b8c96d88` | `0c3ad5c0fb0edd6b7dbf4de4a16d71eb4cf159d4` |
| 3 | [#267 · P05-18Z](https://github.com/Sweets-Home/Sweets-Home/pull/267) | `dc18f18ec6e528719a8cbb818954ce64ae6a3b3d` | `a2f64a867e5c44a97ec2e2730692c43ba145776d` |

## What changed in the adverse cases

These tests use synthetic actors, an isolated PostgreSQL 16 database and fake providers. A posted adjustment, sealed batch and settled payment are distinct events. The [original reproduction](../reproduction.md#independent-failure-reproductions) still documents what failed.

| Risk | Expected and observed on the repair candidate | Result |
|---|---|---|
| R17.03 · $50 qualifying order fully refunded before projection | The old $4 Premium credit was rejected as stale. No correction posting or tier journal was created. | PASS |
| R17.03 · credit already posted, refund projected before repricing | Preview required Finance review and showed zero available. No new batch could be scheduled. After authorized recalculation and a single −$2 debit, the permanent regression settled the $100 beneficiary at $86. | PASS |
| R17.03 · earlier Basic week and a concurrent change | Prior-week eligibility, waits for a contributing order, queueing and dispatch all have regression coverage. Stale evidence prevented sending. Already frozen history remained distinct from the new decision. | PASS |
| R17.02 · synthetic ADM expires while policy or command insert waits | At 15:05 UTC the request returned 403. The policy version, receipt, audit, outbox event and notice job all rolled back. A later authorized retry created exactly one set. | PASS |
| R17.02 · expired or revoked ADM retries or reads | Protected history and same-key replay returned 403 when authority was absent. A local grant did not permit a regional read. Valid concurrent retries kept one receipt. | PASS |

**Independent probes.** The first combined run reported 11/12. The original stale-payment probe attempted to continue through posting so it could check the eventual amount. The repaired writer rejected the stale command earlier. The updated probe requires that rejection and zero postings and journals. The second sequence still requires a blocked preview and no settlement. These two cases and both policy probes passed 4/4 in `sah_test_61c0bd475ceb`. A separate version checking stale rejection, absence of the posting and the maximum payout passed 2/2 in `sah_test_1facbc496ed1`. The original result is retained as an earlier test outcome.

**Permanent regressions.** On the combined tree the six co-qualifier cases, eight policy expiry cases and all 18 pickup tests passed. Vitest 4.1.12 reported `Test Files 3 passed (3)`, `Tests 32 passed | 24 skipped (56)`, `Duration 212.76s` and exit 0. The name filter excluded 24 other posting tests. Retained database `sah_test_ebeb965b8a5a`. The separate source reviews reported 30 posting tests, six selected companion cases and ten independent checks for #264, plus 30 policy cases and 16 independent checks for #266. Those counts refer to individual heads.

## Linked histories and clients

Atlas ran the [original isolated runner](../rehearse.ps1) with Node 24.24.0 and the combined candidate. All seven controls passed. The Plan 05 baseline and candidate each passed 22/22 finance tests. The stopped test container identifier begins `b0177b5b3755`. [Observed facts](observations.json) retain the run times, database names, qualifying and beneficiary weeks, policy IDs, order aliases, journal links, score membership and response hashes. The original fixture hashes and positive outcomes matched. Each repeated history used the same operation IDs through two app restarts. Every fresh history had a distinct database and new operations.

| Fixture | Retained databases A and B | Expected and observed |
|---|---|---|
| Basic | `sah_test_53c51dcfec0d`, `sah_test_baad11246d83` | $84 capture payable, +$2 then −$1, one $85 allocation, 18 journals and 52 postings. |
| Premium | `sah_test_3e60a8438c60`, `sah_test_908a9f64c598` | $84 capture payable, +$4 then −$2, one $86 allocation, 16 journals and 46 postings. |
| Both | All four histories | A acquired, B marketplace, two notices, ten reviews, 190000 points across 20 orders, 48/10 stars and a recommended badge. No bank settlement in the repeated histories. |

The original F1/F2/F7/F8 assertions passed on both builds. Only one replacement payout won, net outflow $41.60, zero outstanding. Recovery preserved $41.60 paid, $33.20 corrected, $8.40 collected once, $11.60 left in the next batch and no unreconciled dispute.

- **Combined Chromium.** [W6 result](journeys.json) passed 3/3 on the disposable commit. The English and Arabic purchase had a $21.20 capture and $16.80 payable, with no serious axe finding. Two sellers produced only the accepting maker's $19.08 charge. A separate cancellation settled one $15.90 refund.
- **Operator header.** On the served #267 CSS, the synthetic operator passed ten geometry and focus checks in English and Arabic. At 100% the tested widths were 390, 600 and 1200 pixels. At 200% root CSS zoom they were 600 and 1200. The prior 1200px overflow was gone in both languages. Separately, Chromium native tab zoom at 200% in a 1200 × 900 window gave 600px viewport and 600px document in both languages. CSS zoom gave 1200px and 1200px. At 390px and doubled CSS zoom the effective width is 195px, below the existing 280px body minimum. Horizontal scrolling remains there.
- **Source comparison.** `git diff --name-only dc18f18e d52f8f34 -- apps/web packages` and `git diff --name-only 985d49e6 d52f8f34 -- apps/mobile packages` were empty. Header results concern unchanged web code on #267. The combined API changed payout batch and eligibility, tier current evidence and posting, and market policy service and routes. Prior device or staff actions do not become combined-build tests through that comparison.

## Original Windows follow-up and remaining decisions

The original Windows order subset completed after the first evidence cutoff. It passed 267/268 in `sah_test_8d6967c1680b`. Same-person handoff denial failed once, then passed alone 1/1 in `sah_test_d765a3ed09af` and in the complete handoff suite 18/18 in `sah_test_b9dd27d51b9d`. The cause is unresolved. The combined rerun above also passed all 18. CX-2 and QA should retain that signal. The [original restore limitation](../../../handoffs/P05-20.md) remains separate.

The [founder checklist](../FOUNDERS.md) covers camera scanning, installed link routing, language, screen readers, private recovery and coordinated device checks. Those observations remain **BLOCKED** where no tester, device or reachable isolated environment is available. No provider or live money test was run. The candidate cannot establish protected integration, named human approval, A01–A12 acceptance, live readiness or completion of Plan 05. Atlas must verify the current head and base for each PR, required checks and human sign-off on gated changes. Recheck the actual integrated revision and rerun affected cases after changes. Finance owns the original discrepancies.

## Reproduce the combined tree

Use a disposable local test environment with the [original prerequisites](../reproduction.md). Obtain the exact heads in the table and the original commit objects before running the following from the repository root. [prepare.ps1](prepare.ps1) combines each pair with `git merge-tree --write-tree`, checks the resulting tree and creates a temporary two-parent object with `git commit-tree`. It updates no branch. It uses synthetic authorship and a fixed clock, so the recreated commit identifier can differ. The verified reproduction was `9dc29a37b8dfedc03ca842e4d83692183cb0592e`, with an empty diff against the local rehearsal commit and identical tree.

```powershell
$q = 'docs/delivery/qa/plan05'
$build = pwsh -NoProfile -File "$q/combined/prepare.ps1"
git rev-parse "$build^{tree}"
node --test "$q/combined/evidence.test.mjs"
pwsh -NoProfile -File "$q/rehearse.ps1" -Base $build -Mode isolated -Scenario all
# Set $out to the new evidence folder printed by that invocation.
node "$q/combined/evidence.mjs" $out $build
```

The final command checks the build's tree, fixture and baseline correspondence, fresh identities, replay counts, balances and trust records. It writes a new `observations.json` in that output folder. The evidence test uses the retained combined sample. Its nine negative controls include substituting the failed source, mixing builds, replay drift and a reused refund. The original collector's explanatory links and gap text refer to the first build. The combined extract updates those references while preserving observed fields.

Run the permanent cases below **from the candidate's staged apps/api** with the same isolated test lifecycle, fake provider, fresh database and retention as the [runner](../rehearse.ps1). Run the browser command separately from a staged web checkout with the two isolated origins and Chromium tools described in the #267 handoff. Use the W6 procedure from [the supplemental commands](../reproduction.md#supplemental-commands) for the other three journeys.

```powershell
node ../../node_modules/vitest/vitest.mjs run --no-cache --maxWorkers=1 test/handoff.test.ts test/plan05/postings.test.ts test/plan05/policy-expiry.test.ts -t 'co-qualifier|P05-02S policy authority|pickup code primitives|pickup handoff with PostgreSQL'
# From the staged repository root with the candidate stylesheet already served
node apps/web/test/header-zoom.browser.mjs
```
