> Historical checkpoint. See [current scope and subsequent reports](FINAL-VERDICT.md).

# Plan 05 · Verification after #290

**PARTIAL · 26 December 2026 UTC.** No new defect was observed in the checked sandbox flows. The automated results do not establish final human or cross-plan acceptance.

| Identity | Verified value |
| --- | --- |
| GitHub main | [fe5c66971c74c4736129e1bcf10536d684d9eab4](https://github.com/Sweets-Home/Sweets-Home/commit/fe5c66971c74c4736129e1bcf10536d684d9eab4) |
| Tree | `add159f236e5222ac7d0377cbe2f533a96b90dd4` |
| Parents | #289 `482ec7f52ac3e551af162dcabc9c44afd000c7e1` and [#290](https://github.com/Sweets-Home/Sweets-Home/pull/290) `fb46a6b4d2939ffd976271ad9622e52b46388b18` |
| Verification | Tree equals reviewed #290 head. Three evidence files differ from #289. Diff checks clean. [Main CI](https://github.com/Sweets-Home/Sweets-Home/actions/runs/51875161713/job/160381293255) passed including typecheck, web production build, npm test, overlap, QA helpers and the A01 PostgreSQL recovery rehearsal. |
| Scope | Local Windows, Node 24.24.0, PostgreSQL 16/PostGIS in separately retained test databases. Synthetic actors, fake payments, no external sends. Atlas coordinated. Independent reviewers merge25e and matrix25e checked financial evidence and requirement coverage respectively. |

## Results on this revision

- **PASS · Independent payment regressions.** [113 selected tests](selected.json) passed across nine files, 191 excluded by name filter and zero failures. The 510.84-second run used sah_test_455e6124bd83. Covered a $21.20 → $23.32 changed offer needing consent with the other seller preserved, original card, retry, reply loss, stock, cancellation and buyer funding privacy. Includes all 19 closing cases for #289. This is separate from repository-wide CI.
- **PASS · F1, F2, F7, F8.** Baseline `3f6df3582a69e0937871e87a667ea731f85ad281` and candidate passed 22 checks each. The $50.40 sale yielded $41.60 payable. The other maker's decline released stock. The $52.80 case returned $11.20 once with $1.80 tax remaining. Replacement resulted in a single $41.60 net payment and zero outstanding. A fee correction to $1.80 retained $41.60 maker proceeds. Recovery collected $8.40 once with $11.60 next. See [observations](observations.json) for exact references and dates.
- **PASS · E1–E4 protected scenarios.** Two independent fixture sets per plan, initial state and two replays each. All 12 digest entries matched. The $100 marketplace sale started at $16 commission. Basic +$2 and −$1 left $85 allocated. Premium +$4 and −$2 left $86 allocated. Ten reviews, 48 stars and 19 points across 20 decisions met 4.8/5 and 95% on both plans. The decisions are synthetic. Historical stale-source and expiry regressions remain documented in the [earlier report](https://github.com/Sweets-Home/Sweets-Home/blob/fe5c6697/docs/delivery/qa/p05-resume25c/REPORT.md).
- **PASS · E3.2 concurrent replay.** The original runner concurrently invokes repricing and close. This [extra probe](replay.diff) concurrently invoked the duplicate claim, settled refund projection and close after allocation on both restarts. [Two more histories](concurrent.json) retained one refund, one balanced negative adjustment and one corresponding allocation each. All six digest entries matched with zero sends. This tests concurrent invocation, not forced database interleaving at first settlement. Earlier independent restoration histories show Basic +200/−100/+100 and Premium +400/−200/+200 cents. No ledger, operations, orders or Plan 05 API suite changes since those [cases](https://github.com/Sweets-Home/Sweets-Home/blob/fe5c6697/docs/delivery/qa/p05-resume25c/cases.json).
- **PASS · Chromium recovery.** The repository W6 browser test lost a 201 response. One POST committed, with one public rating, English and Arabic receipts and 404 for an unrelated buyer. This ran on the current API.
- **PASS · Chromium keyboard and zoom.** An isolated standard Chromium profile at 200% page zoom measured 1200 outer pixels, 591 inner and client pixels, device pixel ratio 2 and CSS zoom 1. In both languages the header fit, Tab reached four links, language and account, and Enter and Shift+Tab opened and closed the menu. Previewing global 3/5 → 4/6 displayed America/New_York and a disabled publish control. Document width remained 591. Preview closed without publication. This is automation, not a human accessibility verdict.

## Reuse and limits

See [the trace](TRACE.md) for each P05 ticket and A01–A12. There is no mobile, web or package diff since 938a45c9. The Samsung SM-S928U1 Android 17 evidence in [#290](https://github.com/Sweets-Home/Sweets-Home/pull/290) used the same app source with the earlier isolated API, not a fresh same-build native run. The installed binary's source revision is unknown. The human four-star claim could not be reconciled with the empty forms. The separate two-star automated result and selected-state checks do not close TalkBack. No screen reader or iPhone pass is inferred.

## Remaining gates

1. See [human decisions](DECISIONS.md) for the retrospective record. Both technical reviews are reported complete.
2. [Founders and QA](https://github.com/Sweets-Home/Sweets-Home/blob/fe5c6697/docs/delivery/qa/plan05/FOUNDERS.md) own actual camera and verified signup evidence, bilingual and accessibility observations, iOS and shared two-person checks. A human test must use an available matching fixture. A working localhost browser session cannot establish Android association, remote access for Ahmed or VoiceOver.
3. The separate Plan 03 team owns changed-order final accounting and upstream fulfillment decisions. Recheck those integrations once delivered. Producers remain off. Plan 06 enrolment, Plan 07 production links and external provider matching are separate. No live launch or full roadmap acceptance is asserted.

## Reproduction

Use this commit in a clean checkout with Node 24, PowerShell 7, installed dependencies and cached PostGIS. Use only the isolated harness. From the repository root run

```powershell
git diff --check 482ec7f5 fe5c6697
git diff --exit-code fb46a6b4 fe5c6697
pwsh -NoProfile -File docs/delivery/qa/plan05/rehearse.ps1 -Base fe5c66971c74c4736129e1bcf10536d684d9eab4 -Mode isolated -Scenario all
```

Use the [prior comparator procedure](https://github.com/Sweets-Home/Sweets-Home/blob/fe5c6697/docs/delivery/qa/p05-resume25a/REPORT.md#reproduction-and-limits) with this build and tree. Only the temporary comparison tree pin changed. The observation export uses local artifact links. For the additional concurrent probe, apply replay.diff to a temporary copy of drill.test.ts.txt in its own directory. Use the resulting fixture in a separate isolated run. Never patch the shared checkout. The extra run here used one independent database per plan. The W6 command was `node --import tsx ../web/e2e/review-recovery.mts` from the archived apps/api in the [isolated browser harness](https://github.com/Sweets-Home/Sweets-Home/blob/fe5c6697/docs/delivery/handoffs/P05-20W.md). The archived header checks record the temporary Windows probe and depend on the synthetic p05-human-fe5c6697 station and locally installed Playwright Core and Chromium. That station was stopped after use.

From this evidence directory run `node check.mjs` for an offline consistency check of the six saved histories, all 18 digest comparisons and a duplicate-debit negative control. This does not contact any service, rerun application tests or replace independent review.
