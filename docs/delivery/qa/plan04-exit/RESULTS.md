# Plan 04 · Finance and governance sandbox exit

16 December 2026 · [Scope](../../../superpowers/plans/2026-12-14-04-finance-and-governance.md) · [F04 roles and recovery instructions](../plan04-final/F04.md)

Main after #218 was `b6a54b3d56a082b9580188ae055cb72448248dcf`, tree `eff7750540d016d4913ad3231fa127c076707ca7`. Its tree matches the reviewed #218 head. Only documentation and evidence changed from the Samsung run. Independent exit review found that the two web views still combined estimated and actual bank arrival. P04-ARRIVAL corrects that display. Its tested application source is `aeb65f4b702e1c1407983a171b692bf6a301f9be`. The exit decision requires independent acceptance of the final head against that base, green required checks and protected merge. See the PR review for the exact hashes.

## Results by plan item

USD, synthetic identities, fake provider. JSON amounts are in cents. These are engineering observations for the sandbox.

| Item | Observed outcome | Evidence |
|---|---|---|
| 1 · Failed payout F7 | PASS. A pending attempt and a failure without return both blocked retry. Two holds cleared separately. After the exact $41.60 return and destination review, concurrent retries produced one linked replacement. One paid journal, zero outstanding. | [Payout references](payout.json) · [drill](../plan04-integrated/finance.ts.txt) |
| 2 · Recovery F5 | PASS. A $10.60 refund reversed $2.20 and opened one $8.40 debt. An authorized offset left $11.60 from $20. Replay collected nothing extra. Original $41.60 and corrected $33.20 remain distinguishable. | [Recovery references](recovery.json) · [drill](../plan04-final/finance.ts.txt) |
| 3 · Dispute F6 | PASS. $50.40 debit plus $1.50 fee posted once. The $10.60 overlap left $39.80. Voluntary refund blocked. A corrected win still required both credits before clearing balanced. | [Recovery](recovery.json) · [tests](../../../../apps/api/test/payments/recovery/) |
| 4 · Allocation and scheduling | PASS. Regression covered persistence, retry, worker fencing, cutoff, availability and holds. Finance schedules and explicitly starts a fake run. A queued receipt leaves settlement unconfirmed. | [Payouts](../../../../apps/api/test/payments/payouts/) · [bridge](../../../../apps/api/test/payments/bridge/) · [web run](https://github.com/Sweets-Home/Sweets-Home/pull/216#issuecomment-7790968763) |
| 5 · Refunds, tax and reconciliation | PASS. F1 preserved A's $41.60 payable while B's failed $21.20 expired and released stock. F2 refunded $11.20 once from $52.80 with $1.80 tax left. F3 had no pre-confirmation capture, $8 refunded before departure and zero after. F4 maker cancellation returned $50.40 with $1.50 processing cost. F8 corrected $1.50 to $1.80 once, leaving platform $7 and maker $41.60. | [Fixture IDs](fixtures.json) · [F2](../../../../apps/api/test/payments/partial-refunds/refunds.test.ts) · [bank](../../../../apps/api/test/payments/bank/) |
| 6 · Intake and remedies | PASS. Time boundaries, safety escalation, objections, grant expiry and duplicate requests exercised. The installed buyer receipt showed $3 returned to card and $2 to credit. Maker views withheld buyer funding details. | [Cases](../../../../apps/api/test/payments/cases/) · [web](../plan04-integrated/browser-corrected.json) · [Android](../plan04-native/RESULTS.md) |
| 7 · Appeals and permissions | PASS. Regression covered revoked authority, founder disagreement and limited reviewer availability. Two votes executed the synthetic suspension. Joint reconsideration remained pending. | [Governance](../../../../apps/api/test/platform/governance/) · [reconciliation](../plan04-native/reconciled.json) |
| 8 · Clients and verification | PASS on corrected web candidate and unchanged Android app. English and Arabic maker and Finance web screens show separate unavailable estimates and actual dates with an unconfirmed warning. The Samsung showed a linked $30.24 replacement in a separate drill. | [Chromium](browser.json) · [Samsung review](https://github.com/Sweets-Home/Sweets-Home/pull/218#pullrequestreview-6383820745) · [web tests](../../handoffs/P04-ARRIVAL.md) |

## Operations and limits

Finance owns outstanding returns and disputes. Keep the original allocation, provider references, journal, holds, evidence and deadline. Reconcile ambiguous sends against the same operation before retry. Escalate mismatches. The F04 runs below close their test balances. The separate [native replay](../plan04-native/RESULTS.md) intentionally leaves two $19.08 obligations unsettled and a joint appeal open. Neither a scheduled date nor a fake paid report proves a bank deposit.

This decision covers sandbox engineering only. Live provider capability, signed market tax fixtures, bank verification, recourse, payout minimums and cadence, automation and production authority require separate review. F4 used maker cancellation. Rescheduling and weekly volume tiers belong to other plans. No iOS, staff phone or screen-reader result is implied. The Android shell hash was unavailable. #212 and #214 had retrospective founder confirmations. This record cannot establish earlier approval timing.

## Replay and validation

Windows PowerShell host, PowerShell 7 scripts, Node 24.22.1, isolated PostGIS 16 with retained test databases. Run from the repository root with installed dependencies and the cached test image. The correction changes only web presentation, tests and documentation. The API drills therefore apply unchanged.

```powershell
$h = 'b6a54b3d56a082b9580188ae055cb72448248dcf'
$q = 'docs/delivery/qa'
pwsh -NoProfile -File "$q/plan04-integrated/check.ps1" -Base $h -Heads $h -Mode regression
pwsh -NoProfile -File "$q/plan04-integrated/check.ps1" -Base $h -Heads $h -Mode finance
pwsh -NoProfile -File "$q/plan04-final/replay.ps1" -Base $h
```

All three commands exited 0. Regression passed 333/333 in 28 files. Payout and recovery passed 1/1 each. The two finance.json outputs are stored here as payout.json and recovery.json.

For the six extra scenarios, in a temporary copy of the finance runner use [delivery-proof](../plan04/delivery-proof.ts.txt) as test/f04-rehearsal.test.ts and [fee-proof](../plan04/fee-proof.ts.txt) as test/fee-check.test.ts in the isolated API stage. Run `node ../../node_modules/vitest/vitest.mjs run --reporter=verbose test/f04-rehearsal.test.ts test/fee-check.test.ts`. Collect the six JSON console records. The first wrapper expected an unused finance.json after successful tests. Removing that read from the temporary wrapper gave 6/6 and exit 0.

For [browser results](browser.json) use the [integrated browser harness](../plan04-integrated/browser.mts) in browser mode at the corrected source. The temporary probe uses CATALOG_IDS from the seed module. A missing import interrupted the first probe. The corrected run exited 0 with all four checks. Reproduce in each locale with Maker A at 390px on /maker/statement → Payouts and Founder A at 1200px on /ops → Review payouts for maker A. Check the exact two labels in the JSON, the unconfirmed warning, document direction and both labels' horizontal bounds. The [handoff](../../handoffs/P04-ARRIVAL.md) records the red and green component runs and typecheck.
