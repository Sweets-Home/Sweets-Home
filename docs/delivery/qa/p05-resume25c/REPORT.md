# Plan 05 · Integrated sandbox review on 25 December 2026

**PARTIAL.** Main `938a45c99efd883b5034e052250f6d737eb5c7ef` has tree `fc87995c5a9f30719ebc679345dcc3238a41011f`. It includes #283 and #285–287. Since the [previous verification](../p05-resume25a/REPORT.md) the only apps or packages differences are five test, worker-test and browser harness files. This supports reusing unchanged component evidence, including the expired administrator and stale posting regressions. It does not confer physical-device acceptance.

Atlas coordinated the isolated run. Independent reviewers exit25c (E1–E3) and client25c (E4 and clients) checked the merged source. All money below is synthetic USD. Server tests used Node 24, isolated PostgreSQL 16 with PostGIS, fake payments, synthetic accounts and no device locale. See [replay evidence](observations.json) for UTC times, policy and transaction references and [supplemental cases](cases.json) for order and journal identities. No private config, real transfer, production activation or A-case acceptance is part of this report.

## Expected and observed results

Each PASS covers only the listed observation. See the [original findings](../plan05/RESULTS.md) and [combined repairs](../plan05/combined/REPORT.md) for the earlier counterexamples.

| Requirement | Expected and observed on the tested scope | Verdict |
| --- | --- | --- |
| R16.01 | After an A acquisition and B visit the same customer bought from A and B. Commissions were $1.44 and $2.40. The makers incurred $2.88 and $2.40 marketplace commissions for an existing direct customer following A. The same two order IDs and two charges survived each retry. | PASS API |
| R16.02 | Buyer fees stayed $1.08 and $0.90. On $40 food plus $8 delivery and $2.40 fee the buyer owed $50.40 under all four splits below. | PASS |
| R16.03 | The first qualifying handoff anchored the acquisition anniversary. Cancellation and ordinary refund expectations retain the [earlier fixture results](../plan05/RESULTS.md). New installed signup is separate. | PASS fixture |
| R17.01 | Three marketplace sales and two referrals qualified as five. Explicitly delivering committed changes reduced the affected count from one to zero after a refund without removing its rating. | PASS isolated delivery |
| R17.02 | Next-week Basic and day-three/day-six Premium calculations matched the table. The administrator expiry regression on unchanged code rejected publication after expiry. No grant was extended. | PASS scoped |
| R17.03 | On $100 the original $16 commission became $14 then $15 Basic or $12 then $14 Premium. The original +$2/+$4 and later −$1/−$2 produced $85/$86 allocated, never sent. See separate restart and partial return tests below. | PASS |
| R17.04 | The exact cutoff belongs to the next local week. Spring and fall weeks spanned 167 and 169 hours. The move and prospective change kept earlier history intact. | PASS |
| R19.01 | The review and moderation tests kept one verified rating per purchase. A lost success response in Chromium resulted in one POST, one public rating, the same English and Arabic receipt and 404 for another buyer. | PASS API and browser |
| R19.02 | One missing item yielded 19.75/20. Correction to 19/19 applied once and left the earlier as-of view intact. | PASS synthetic decisions |
| R19.03 | 19/20 points and 48 stars on ten reviews qualified. Short samples, 47/50 stars and measured zero success did not. | PASS fixture |

### Independent financial probes

| Plan and qualifying sales | Final commission | Scheduled maker amount | Platform gross including fee |
| --- | ---: | ---: | ---: |
| Basic 3 | $6.00 | $42.00 | $8.40 |
| Basic 5 | $5.60 | $42.40 | $8.00 |
| Premium 3 | $5.60 | $42.40 | $8.00 |
| Premium 5 | $4.80 | $43.20 | $7.20 |

Each row scheduled two items with zero settlement. A separate $10.60 return left $39.80 charged including $1.80 fee. Posting before the return or afterwards converged on the same result. Basic +80 then −20 cents equalled +60 directly ($33.80 payable and $4.20 commission). Premium +160 then −40 equalled +120 ($34.40 and $3.60).

Separate reversals and restorations posted +200, −100, +100 cents Basic and +400, −200, +200 Premium with three balanced journals each. F10 split $2.08 and $1.25, leaving $36.67 product, $2.20 fee and $5.87 commission. Delivery-only refunds retained all $40 food. See cases.json groups e12 (re-entry), e14 (allocations), e34 (partial returns) and e3r (restorations). Retained isolated database suffixes in that order were aed3fd6dc7b5, e29ba4f2bf27, 2c86b6eaac85 and 621e385e1de4.

The [restart test](../../../../apps/api/test/payments/tier-post-restart.test.ts) lost the worker reply after commit (exit 73). Recovery reused one $4 journal and one fake $88 payment. The later $2 debit remained held. This is distinct from the pre-dispatch correction above. The [delivery test](../../../../apps/api/test/platform/plan05-integrated.test.ts) exercises eight jobs explicitly. It does not run a shared scheduler.

### Financial baseline and replay

Baseline `3f6df3582a69e0937871e87a667ea731f85ad281` and candidate each passed 22 checks. F1 yielded $50.40 captured and $41.60 payable. The second seller's $21.20 decline expired and released stock. F2 returned $11.20 once from $52.80 leaving $1.80 tax and $33.20 payable. F7 yielded one $41.60 net payment and no outstanding amount. F8 updated processing cost from $1.50 to $1.80 once, leaving $7 contribution and unchanged maker proceeds. Recovery collected $8.40 once and left $11.60 next. The reviewer independently checked seven fixture hashes, 100 distinct pooled references, balanced postings and all 12 digests.

## Reproduction

Use the [previous reproduction steps](../p05-resume25a/REPORT.md#reproduction-and-limits) for the rehearsal and comparison with the commit and tree at the top of this file. Only the temporary comparator's tree pin changed. No assertions changed. The JSON here replaces local artifact paths with repository links. The original collector's historical narrative is not a verdict for this commit. The [handoff](../../handoffs/P05-RESUME25C.md) records commands, independent counts and limits.

## Open gates

- **BLOCKED for human acceptance.** Use [F01–F12](../plan05/FOUNDERS.md) and retain redacted build, device, role, locale, UTC time, expected and actual result and evidence per step. Abdulrahman owns F01–09 including both installed link states, share cancellation, verified signup, cross-client review, controlled lost response, both statements, badges, keyboard zoom and TalkBack. Ahmed owns F10–11 including independent bilingual review and installed iOS/VoiceOver. Both own F12 on one shared test backend. No Samsung was visible in ADB during this pass. No iOS build was supplied. Chromium recovery cannot close those rows.
- **BLOCKED for retrospective governance.** Record independent current-pair evidence for #271 and #274 and named approval for the corrected #274 head. A later review cannot recreate a pre-merge approval.
- **Separate integration work.** Keep producers off. Plan 03 owns real upstream fulfillment decisions and changed-order allocation, recovery and statement parity. A held changed offer is not a settled changed offer. Plan 06 owns subscription transitions. Preserve provider reconciliation and actual live launch decisions separately.
- **Final decision pending.** Check the [exit register](../../../superpowers/plans/2026-12-17-05-maker-economics-and-trust.md#exit-record-and-ownership), protected CI, remaining human evidence and approvals on the eventual integrated revision. Do not infer completion from this evidence PR.
