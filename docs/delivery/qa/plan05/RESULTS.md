# Plan 05 integrated sandbox review

**FAIL · 23 December 2026 · Do not close Plan 05.** Independent QA reproduced a $2 overpayment in fake settlement and a policy update after authority expired. Either finding blocks acceptance. No real money, external messages, production identity, bank activity or Premium collection was involved.

| Build | Commit | Tree |
|---|---|---|
| Candidate, P05-01 through P05-19 including #260–263 | `985d49e66b418031fa295596ba6397ab098cc2b2` | `ab5c3f2c39653f3197c22cc3e2b922647ab407b1` |
| Plan 05 baseline | `3f6df3582a69e0937871e87a667ea731f85ad281` | `40aa6df50600c25d089d307f2d6047d157b7dc70` |

The [source history](source-history.json) records the two Git parents, integrated commits and trees of all 25 Plan 05 implementation merges. These records establish ancestry. Review and approval evidence belongs on the respective PRs. This evidence uses the [Plan 05 decisions and drills](../../../superpowers/plans/2026-12-17-05-maker-economics-and-trust.md). QA rehearsal and the separate independent verifier examined the integrated source. Atlas provided the client captures and additional regression runs. A separate reviewer must assess this evidence PR against its exact head and current base. A new application build needs another verdict. No A01–A12 register change or live approval is made here.

## Blocking findings

| Finding and owner | Required | Observed on candidate | Disposition |
|---|---|---|---|
| E3 · P05-11 · CX-3 Ledger and Finance | Block a new payment using stale qualification facts. After a $50 qualifying sale is fully returned, the $100 beneficiary can receive at most $86 under the fixture's 1/2 Premium thresholds. | **FAIL**. Two independent time orderings both yielded $88 preview, $88 new allocation and $88 fake settlement. Authoritative classification already excluded the returned sale. One credit was posted before projection. The other already existed when projection completed but repricing was still outstanding. | $2 excess per independent synthetic history. Finance owns the difference. Hold any affected new posting or allocation pending authoritative recomputation. Preserve prior sealed batches, grants, unrelated makers and original ledger entries. |
| E2 · P05-02 · CX-1 Platform | Recheck scoped ADM authority after a lock wait and before disclosing a replay receipt. An expired grant must yield 403 and must not publish new terms. | **FAIL**. At exact expiry after the insert waited for a policy lock, publication returned 201 and persisted one regional version. Separately, after a valid publication, a direct read returned 403 at expiry but the same-key retry returned the 201 receipt. | Require rollback with no notices after the wait and enforce current authority on replay. Verify a still-authorized retry continues to work. |

[Reproduce both findings](reproduction.md#independent-failure-reproductions). The independent verifier ran four negative cases on this commit. The money fixture used retained database `sah_test_3906997389e6`. The policy fixture used `sah_test_030d426e9a0e`. P05-11S and P05-02S own the respective repairs. Confirm both fixes with new focused regressions and repeat this rehearsal before reassessing closure. The positive path below explicitly recalculates before scheduling.

## Repeated service observations

[Economics and journals](economics.json) · [Trust and score membership](trust.json) · [Fixture driver](drill.test.ts.txt) · [Procedure](reproduction.md)

All rows below refer to the candidate and December 23 run unless individually labelled. Node 24.24.0, Vitest 4.1.12, PostgreSQL 16.4, PostGIS 3.4.3, injected API, synthetic Maryland actors, fake provider and market timezone America/New_York. The API rows have no UI locale or device. The files identify each database, real recording time, simulated bounds, source fixture checksums and policy references. Every amount is USD. JSON uses cents and basis points. In the extracts `first` is A's first referral, `other` is B's sale in that checkout, and `orderId` is the marketplace beneficiary. `policy` on a snapshot is its historical rule. The top-level policy of each history is the later regional publication.

| Drill | Expected | Observed in sets A and B | Status |
|---|---|---|---|
| E1 · new buyer | First valid A link wins despite B's later context. One pair, two seller prices, no new capture on restart. | A commission $1.44 on $18, B $2.40 on $15. Buyer fees $1.08 and $0.90. Signup repetition conflicted. Original client intent returned both original orders after each restart. | PASS |
| E2 · founder and both makers | Publish 4/7 for US-MD on December 21 midnight local. Keep prior global v1 at 3/5. | Two in-app notices after replay. Earlier sales kept policy `00000000-0000-4000-8000-000000000901`. Five eligible completions became four. | PASS for authorized publication |
| E3 · Basic, Finance | $100 following-week beneficiary, $16 capture commission, $14 earned, $15 after refund. | $2 credit then −$1, two balanced linked journals. Original $84 payable plus net $1 produced $85 in a single batch. | PASS after repricing |
| E3 · Premium, Finance | $100 same-week beneficiary, $16 capture commission, $12 earned, $14 after refund. | $4 credit then −$2, two balanced linked journals. Original $84 payable plus net $2 produced $86 in a single batch. | PASS after repricing |
| E4 · purchaser, A and guest | 19 full outcomes, one failure, eight five-star and two four-star ratings. | 190000/200000 point units, 48/10 stars. Both plans recommended. Wrong purchaser received 404 and second review 409. Exactly ten reviews and one snapshot. | PASS at boundary |

Each history was observed once, then replayed twice against the same operations after rebuilding the app. Both replays matched each initial digest, including balances, journal identities, statement and economics response hashes, and trust membership. The Basic histories retained 18 journals and 52 postings each. Premium retained 16 and 46. Both had three allocation rows and zero settlements. The prior charge, refund and journal references remain separate. Cross-set comparison uses numeric facts and row counts because fresh UUIDs change statement and score hashes. The histories use explicitly queued work, dated entitlements and synthetic FIN authority. [Registry integration](../../handoffs/P05-15B.md) does not start a general event relay or enrollment process.

## Requirement trace

The [backlog](../../../../requirements-and-backlog.md) is interpreted with the founder's D1–D5 overrides. The [Plan 05 API tests](../../../../apps/api/test/plan05/) and the Plan 03 amendments and slots suites ran on the identical candidate tree, 413/413. These additional scenarios are focused test results. The four retained histories above cover the linked path. A pass in this table applies only to the evidence named in that row.

| Requirement | Focused evidence and expected behavior | Result |
|---|---|---|
| R16.01 | E1, `links`, `signup`, `capture`. A first valid context survives B, later A orders preserve acquisition, existing login discards, and direct signup has no claim. | PASS API. Native cross-device signup remains blocked. |
| R16.02 | E1, `rates` and `benefits`. $40 net product plus $8 delivery and $2.40 fee stays $50.40 for every split. Commission at 16/15/14/12/8/10% is $6.40/$6/$5.60/$4.80/$3.20/$4. Referral commission stays separate. | PASS |
| R16.03 | E1, `qualification`, `signup`, `capture`. Cancellation cannot start the clock. Verified first completion does. Ordinary refund preserves it. Recovery, identity conflict, merge and confirmation history use synthetic evidence. | PASS fixture |
| R17.01 | E2–E3, `qualification` and `weeks`. Three marketplace plus two referrals count five. Family can count. No-show, cancellation, record-only and proven fabrication or split add zero. Partial retained product and pending disputes keep count. | PASS classification |
| R17.02 | E2, `policies`, `benefits`, `trace`. Basic next week and Premium activation Thursday or Sunday include earlier eligible sales as specified. Best rate applies once. Notices identify the scope, effective time and agreement. | FAIL on expired ADM |
| R17.03 | E3, `recompute`, `postings` and `trace`. Independent disqualification and restoration preserve −$1/+$1 Basic and −$2/+$2 Premium. $40 → $30 retained cuts Premium savings from $1.60 to $1.20 and Basic from $0.80 to $0.60. F10 gives $36.67 net and $5.87 commission. | FAIL on incomplete recalculation |
| R17.04 | E2, `weeks` and `policies`. Local Mondays span 167/169 hours in the spring/fall fixtures. The exact end moves to the next week. Local precedence, the next-week move and prospective midweek revisions retain confirmed terms. | PASS calendar |
| R19.01 | E4, `reviews` and `trust-drill`. One-star taste changed the rating without changing points, ledger or tier. Day 13/15 and hour 47/49 accepted then refused. Report to moderation took three simulated hours. Hide and reinstatement retained versions. | PASS |
| R19.02 | E4, `score` and `discovery`. One missing item produces 19.75/20 or 98.75%. Mixed responsibility remains pending. Exclusions and correction versions do not stack. Relevant available results retain priority. | PASS fixture |
| R19.03 | E4, `badge` and `score`. Exact 95% and 4.8 pass. A one-unit miss, short sample, restriction and stale snapshot cannot qualify. 0/20 is measured zero. 0/0 has insufficient history. | PASS |

Plan 03 rescheduling, exception and adjudication producers need their own integrated evidence. The amended-invoice checks include the original order identity and restricted invoice fixtures. They do not prove a general changed-price settlement path. Plan 06 owns actual subscriptions, grant and renewal transitions. Plan 07 owns production identity and distribution.

## Finance regression

The same [F04 payout](../plan04-integrated/finance.ts.txt), [recovery](../plan04-final/finance.ts.txt), [delivery](../plan04/delivery-proof.ts.txt), [fee](../plan04/fee-proof.ts.txt) and [partial refund](../../../../apps/api/test/payments/partial-refunds/refunds.test.ts) checks ran on the baseline and candidate in fresh databases. Both passed 22/22. The three retained baseline run IDs were `sah_test_e0cbfac69069`, `sah_test_d8ae406ad2dd` and `sah_test_25554f832a82`. The matching candidate IDs were `sah_test_71101912736a`, `sah_test_ea192d4ecbde` and `sah_test_2e67eb74f93c`. [Recorded comparisons](economics.json) include synthetic order, payout, recovery and settlement references.

| Fixture | Required and observed on both builds |
|---|---|
| F1 | One $50.40 capture and $41.60 maker payable. The other maker's $21.20 decline expired, released stock and created no payable. |
| F2 | $52.80 captured, $11.20 returned once, $1.80 tax left and $33.20 owed to the maker. |
| F7 | After the return and release of two holds, one replacement won. One paid journal, $41.60 net outflow and zero outstanding. |
| F8 | Processing cost rose from $1.50 to $1.80 once. Platform contribution became $7. Maker retained $41.60. |

Candidate F1 orders were `2aa93150-e03a-40bb-9cbc-842bad9c4dab` and `75ac4fc6-0273-490d-ac2f-01f98ecb860f`. The F8 correction journal was `3f0f94b9-5732-4b73-b335-43ece57384ea` on `23ff55ae-84e3-47be-8f3d-2070a6c89890`. The overlapping recovery also closed the $8.40 debt, left $11.60 of available proceeds and ended with zero unreconciled dispute amount. These simulated recoveries do not resolve the stale tier credit above.

## Browser and installed evidence

The [screen matrix](../../../superpowers/plans/2026-12-17-05-maker-economics-and-trust.md#screen-acceptance-matrix) requires separate evidence per client. All captures here use isolated synthetic sessions. No QR image, URL containing a referral, credentials, contact or full phone screen is retained.

| Scenario | Build and observation | Status |
|---|---|---|
| Maker performance, English and Arabic | Candidate Chromium, 390 and 1200 CSS pixels. The exact row displayed Recommended, 95%, 20 eligible and 4.8/5 across 10 reviews. No sample showed insufficient history. [EN threshold](web/en-threshold.png) · [AR threshold](web/ar-threshold.png) · [EN empty](web/en-empty.png) · [AR empty](web/ar-empty.png) · [wide views](web/) | PASS |
| Web share and checkout | On the candidate, both maker QRs decoded. Guest store opened after token removal. Real browser, isolated fake backend, Playwright and axe-core 4.11.0. [Three W6 journeys](web/journeys.json) passed. The EN/AR journey had no serious axe finding. | PASS for these checks |
| Web statement, policy and duplicate | Earlier 390/1200 captures record a +$4 pending credit and policy preview. A corrected build returned both statement pages and used 4/7 for the intermediate preview. One of two concurrent review submissions persisted. [EN credit](web/en-correction.png) · [AR credit](web/ar-correction.png) · [EN page 2](web/en-page2.png) · [AR page 2](web/ar-page2.png) · [EN preview](web/en-intermediate.png) · [AR preview](web/ar-intermediate.png) · [EN review](web/en-duplicate-final.png) · [AR review](web/ar-duplicate-final.png) | Historical only |
| Keyboard and zoom | Earlier [English](web/en-keyboard2x.png) and [Arabic](web/ar-keyboard2x.png) operator panels accepted keyboard input and cancellation at 600 CSS pixels, scale 2. At 1200 pixels with CSS zoom 200%, the operator header overflowed to 1449 EN and 1299 AR. The policy panel fit. | FAIL for simulated zoom. CX-4 to resolve and verify native zoom. |
| Installed Samsung SM-S928U1, development client 0.0.0 (1) | Earlier Android UIAutomator observed a persisted five-star receipt in [English](android/en-android.txt), [Arabic](android/ar-android.txt) and [after restart](android/en-restart.txt). [Market time](android/native-market.txt) showed the New York offset. Two decoders verified the corrected on-screen QR at two scroll positions. | Historical only |
| Installed links, review recovery and access technology | Require Android and iOS cold/warm invite delivery, independent camera scan, share target, same-account restart, cross-device replay, signed adjustment, large text, TalkBack, VoiceOver and human bilingual review on the integrated build. | BLOCKED. CL-1 and founders own device evidence. CX-4 owns human browser checks. |

**Source comparison.** The prior client checks used API `4be03ba0070e7e24b8e855f275beeea03a024dc8`. The corrected browser source `4da3afd55cf1afc36e5af25a4cf325b1bbe02873` and native QR source `0c32cf34e9b9fdaaf818e6f850c3e19b7de0ede8` have empty respective client and package diffs against the candidate. The API changed in the job registry, inventory slots and order amendments, repository, routes and view. Reuse is limited to unchanged panels for ordinary, unamended orders.

Original web credit and policy captures used `2fdb777490d7e21a72a5f350ce1c75ebcc0f47c4`. Economics, policy, review, share and copy changed later. Corrected pagination, intermediate preview, duplicate and keyboard records are from the later web revision. Android's initial receipt used `06fe0d005a0e1ef9a0258d72b2f2a019c7f99e40` and the intermediate market display used `0eca88420547245dd4eceefe64c8945ece4f4272`. Review, economics, trust, share and copy changed after the initial run. These observations alone cannot establish installed parity on the candidate.

## A01–A12 impact review

Only the QA register can establish milestone acceptance. Atlas reran affected tests on the candidate with a retained database per invocation. [Commands](reproduction.md#supplemental-commands) and [browser result](web/journeys.json). The [candidate hosted job](https://github.com/Sweets-Home/Sweets-Home/actions/runs/51285930486/job/158424766629) passed API 2732/2732, web 434/434 and contracts 312/312. It included all five resilience tests and the scenario suite. The Windows Finance and operations subset passed 106/107 on `sah_test_5a6ce1f76a0a`. Restore was blocked locally by missing host PostgreSQL 16 clients and the Docker socket requirement. The [handoff](../../handoffs/P05-20.md) records the two attempts. The additional local order path run was still in progress at evidence cutoff. No local pass is inferred from hosted CI.

| Case | Scope of this run | Remaining evidence |
|---|---|---|
| A01 | Checkout identity, recovery, lost response and same intent after two API restarts. | Installed and cross-device interruption, expired-session and tab matrix. |
| A02–A04 | Queue cutoff, cancellation, dispatch and retry deadline, replacement payment and late result paths. | Device and external bank authentication. |
| A05–A06 | Fee revisions, reserved remedies, approval limits and actors. F2/F8 above compare tax and processing. | Distinct new tier and permission findings remain open. |
| A07 | Changed-offer and seller isolation tests. Chromium two-maker checkout captured $19.08 for the accepting seller only. | Installed consent, changed terms and original-card matrix. |
| A08 | Fake browser order charged $21.20 with $16.80 payable. A separate fake cancellation returned $15.90 once. | BLOCKED. Founders and Finance must supply the independent provider test-mode phone, browser, cancellation and reconciliation records. |
| A09–A10 | Inventory, maker visibility and pickup suites. W6 also demonstrated one earned payable after handoff. | Independent acceptance of the full concurrency and device register. |
| A11 | Job, payout worker and payment factory suite 11/11, retained `sah_test_0516a37a6a67`. Native Node startup and resilience tests 8/8. | Local restore BLOCKED. Hosted resilience suite passed. |
| A12 | Reconciliation and ledger tests plus F8. | Independent matching to external observations and real provider references. |

**Next decision.** Keep sandbox acceptance open. CX-3 and CX-1 need repaired source with named human approval where required, protected checks and independent exact-pair review. Rerun both adverse paths and the linked histories on one integrated build. The reviewer then needs the remaining client and producer evidence. No real transfer, customer launch or Premium billing is authorized.
