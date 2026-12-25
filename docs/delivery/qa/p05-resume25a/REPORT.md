# Plan 05 · Merged build verification

**PARTIAL · 25 December 2026.** The integrated server tests below cover the specified sandbox histories. The [original failed review](../plan05/RESULTS.md) and [earlier combined candidate](../plan05/combined/REPORT.md) remain separate records. Preserve the original discrepancies. No historical payout was corrected by this run.

| Build | Commit | Tree |
| --- | --- | --- |
| Main after #282 and #281 | `1d733a74414e17dd3e7260b6b1bf694561b79c2e` | `affcb5f39b964f6d05641827ff258770cdacbc5b` |
| Finance baseline | `3f6df3582a69e0937871e87a667ea731f85ad281` | `40aa6df50600c25d089d307f2d6047d157b7dc70` |

The main tree matched a clean merge of `c1d29f17` with approved head `887be7ce`. The earlier proposed merge used another base. The [CI run on main](https://github.com/Sweets-Home/Sweets-Home/actions/runs/51741782298) is separate from these local results.

## Results by scope

Synthetic buyers, makers and staff used isolated PostgreSQL 16 with PostGIS, Node 24 and the fake provider. All amounts are USD. See [observations](observations.json) for UTC capture times, role and fixture identifiers, journal references, policies, original amounts, corrections and replay digests. Server tests have API locale and no physical device.

| Scope | Expected and observed | Result |
| --- | --- | --- |
| R16.01–03 · E1 | First attribution survived competing links. A earned the acquired rate on $18, B used marketplace pricing on $15. Commission was $1.44 and $2.40. Each history retained its own acquisition, capture and audit identities across two replays. | PASS for the exercised synthetic flow |
| R17.01, R17.02, R17.04 · E2 | The two notices survived replay. Removing one qualifying sale changed five to four. A policy request that outlived the administrator grant was rejected and left no partial publication. | PASS for the selected policy and week scenarios |
| R17.03 · E3 | On the $100 beneficiary, Basic's $2 credit fell by $1 and Premium's $4 credit fell by $2. Final fake proceeds were $85 and $86. The separate stale-source checks blocked an outdated credit before payment. | PASS for the exercised postings |
| R19.01–03 · E4 | Each fixture produced 19 weighted points out of 20 and 48 stars over ten reviews. Both plans met 95% and 4.8 exactly. These historical outcomes are fixtures. | PASS at the threshold |
| F1, F2, F7, F8 · original and current | Each build passed 22 checks. One retry left one $41.60 payout journal and no outstanding amount. Recovery from $41.60 to $33.20 collected $8.40 once, with $11.60 in the next batch. | PASS for fake settlement |
| #279 and #281 after #282 | The original sale stays held for accounting. The $3 reduction leaves $17.17 product and $1.03 fee. A returned top-up retains $20 product. A confirmed dropped refund no longer blocks an otherwise eligible adjustment. | PASS for the covered orders |

The independent reviewer repeated 16 changed-order checks on the merged tree in `sah_test_4a02bd238ae6`. This included a lower gross price with $38 food instead of $36, a mixed refund retaining $2, a Finance retry while allocation waited, and one acquired anniversary. These were temporary supplemental probes. The permanent [revision tests](../../../../apps/api/test/payments/revision-basis.test.ts) and [payout tests](../../../../apps/api/test/payments/payouts/batches.test.ts) provide reproducible coverage.

## What remains open

| Area | Required evidence and owner |
| --- | --- |
| Changed order accounting | CX-3 and Plan 03 must verify allocation out of the unapplied balance, the original commission rate on revised product, service fees, adjustments before and after payout, statement and investigation parity, recovery and case limits. A held sale does not prove this settlement. See [P03-07](../../handoffs/P03-07.md) and [P05-07D](../../handoffs/P05-07D.md). |
| Event delivery | [P05-20R](https://github.com/Sweets-Home/Sweets-Home/pull/283) exercises explicit delivery in an isolated test on a separate branch. No shared producer, periodic scheduler or repair of previously consumed events was enabled. Keep operator activation and unavailable upstream integration separate. |
| Device and founder checks | Follow [F01–F12](../plan05/FOUNDERS.md). Record cold and warm camera opening, share cancellation, new and existing accounts, interrupted and cross-client review, bilingual economics and badges, keyboard and zoom, TalkBack and VoiceOver separately. Earlier Android and browser evidence cannot establish these observations for this build. |
| Review and reconciliation | Founders retain #274 review. Reconcile outstanding human and current-base evidence, including [#271](https://github.com/Sweets-Home/Sweets-Home/pull/271). A later review cannot establish an earlier approval. Keep independent provider reconciliation separate from this fake run. |
| Final verdict | Independent QA must review the integrated candidate against the [exit requirements](../../../superpowers/plans/2026-12-17-05-maker-economics-and-trust.md#exit-record-and-ownership). Carry forward missing producer, external test, device and subscription evidence explicitly. No live launch or Premium collection is authorized. |

## Reproduction and limits

Use the exact build above in a clean checkout with installed dependencies, Node 24, PowerShell 7 and the cached PostGIS image. The runner creates its own isolated databases. Keep its printed evidence directory as `$out`.

```powershell
$build = '1d733a74414e17dd3e7260b6b1bf694561b79c2e'
pwsh -NoProfile -File docs/delivery/qa/plan05/rehearse.ps1 -Base $build -Mode isolated -Scenario all
```

Seven verifier controls passed. Both finance runs produced 1/1 payout, 1/1 recovery and 20/20 additional tests. A-basic, A-premium, B-basic and B-premium each passed 1/1. Exit 0. The server was stopped and the synthetic evidence retained. The collector's explanatory text refers to an earlier build. The result here is limited to the observed rows.

The [prior comparison](../plan05/combined/evidence.mjs) pins a temporary candidate tree. In a temporary archive only, substitute the independently checked tree, pass the current commit explicitly and leave every comparison intact. From the checkout root after setting `$out` to the new run folder, use PowerShell 7.

```powershell
$tree = git rev-parse "$build^{tree}"
if ($tree -ne 'affcb5f39b964f6d05641827ff258770cdacbc5b') { throw 'Wrong candidate' }
git archive --format=tar "--output=$out/controls.tar" $build -- docs/delivery/qa/plan05 docs/delivery/qa/plan04 docs/delivery/qa/plan04-integrated docs/delivery/qa/plan04-final
tar -xf "$out/controls.tar" -C $out
$folder = "$out/docs/delivery/qa/plan05/combined"
$old = Get-Content "$folder/evidence.mjs" -Raw
$old.Replace('a2f64a867e5c44a97ec2e2730692c43ba145776d',$tree) | Set-Content "$folder/integrated.mjs"
node "$folder/integrated.mjs" $out $build
```

Output was `Four independent histories match the original positive path. Each has two identical replays.` A second calculation hashed each candidate's JSON fields from `pair` through `reviews` in their saved order using SHA-256 and compared the result with each of the three checksums. All 12 matched. The retained copy updates relative artifact links only. Fresh runs generate different synthetic references.

For the regression commands, use the repository's isolated Vitest environment and retained databases as in [reproduction](../plan05/reproduction.md). From the archived `apps/api` directory with no shared database connection and automatic sweep disabled

```powershell
node ../../node_modules/vitest/vitest.mjs run --no-cache --maxWorkers=1 test/handoff.test.ts test/plan05/postings.test.ts test/plan05/policy-expiry.test.ts -t 'co-qualifier|P05-02S policy authority|pickup code primitives|pickup handoff with PostgreSQL'
# Test Files 3 passed (3)
# Tests 32 passed | 24 skipped (56)
# Duration 224.46s

node ../../node_modules/vitest/vitest.mjs run --no-cache --maxWorkers=1 test/payments/dropped-refunds.test.ts test/payments/revision-basis.test.ts test/payments/payouts/batches.test.ts test/plan05/qualification.test.ts test/plan05/benefits.test.ts test/plan05/recompute.test.ts test/plan05/weeks.test.ts
# Test Files 7 passed (7)
# Tests 126 passed (126)
# Duration 820.42s
```

The first command selected pickup, stale credit and expired administrator cases. Its 24 unselected tests are excluded from the count. Do not total overlapping suites. [Earlier browser results](../plan05/combined/REPORT.md) include English and Arabic at 200% Chromium tab zoom. No application CSS or mobile source changed between that combined repair and the build here. Human accessibility and device observations remain separate.
