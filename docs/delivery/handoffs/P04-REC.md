# P04-REC · Post-payout recovery and dispute overlap

## Done

Implemented the F5 and F6 server workflow from Plan 04 and R20.03 for synthetic captures. Migration 015 depends only on the integrated schema through 014. It stores immutable actor, time, provider evidence, scope and journal links. The service uses the established order then capture lock order. Its replay reads after the locks and verifies current market Finance authority, including expiry after a write wait.

* **F5** — Verify the original $41.60 payment against the eligible earned payable. The existing missing-item journal already reverses $1.60 commission and $0.60 service fee. After the verified $10.60 settlement, move its $8.40 maker debit from the payable to one receivable. Keep original and corrected sale proceeds ($41.60 and $33.20) separate. One cap covers all pending and successful claims, including partial collections. Separate holds, single-use authorizations and the $20 offset fixture protect the $11.60 residual payout.
* **F6** — Retain the settled refund and its provider proof. Show $39.80 pre-dispute net and flag $10.60 overlap on a $50.40 dispute. Post full actual movements, separate fees, the decision and any superseding decision. Keep the seller debt independent. New manual refund reservations and first dispatch are blocked on this capture during open or lost disputes and until principal is reconciled on a win. Mandatory owed remedies, retrieval and settlement continue.

## Tests run (commands and results)

Ran from the repository root using the existing local PostGIS image with PostgreSQL 16.4, loopback binding, isolated synthetic data, fake provider and `KEEP_TEST_DB=1`. Each invocation stopped only its own container. No automatic sweep.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','test/payments/recovery/').Replace('ocp-gw-', 'ocp-rec-')
& ([scriptblock]::Create($script))
```

* Initial red — `Cannot find module '../../../src/modules/ledger/recovery'`. First integration run reached the maker-access guard. Supplied the missing fixture response deadline and widened the fixture's maker ID type. First six cases passed.
* Additional red — the won-but-unreturned case initially accepted a manual reservation (7 passed, 1 failed). Added the outstanding principal check. A targeted run replacing the filter with `test/payments/recovery/ -t expires` reproduced the Finance-expiry race. Recheck after the final insert now rolls back the event, journal and payout group on expiry.
* Final focused run — `Test Files  1 passed (1)`, `Tests  9 passed (9)` in 21.77s. Both concurrency tests observed the actual blocking PostgreSQL session.
* Broader regression — `Test Files  7 passed (7)`, `Tests  105 passed (105)` in 207.79s. The regression began before the expiry check was added. The separate focused run and TypeScript check ran after the final code change. TypeScript and staged whitespace checks exited 0 without diagnostics.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','test/payments/recovery/ test/approvals.test.ts test/remedies.test.ts test/ledger.test.ts test/payments-confirm.test.ts test/payments/refund-retention.test.ts test/payments-recovery.test.ts').Replace('ocp-gw-', 'ocp-rec-')
& ([scriptblock]::Create($script))
node node_modules/typescript/bin/tsc -p apps/api/tsconfig.json
git diff --cached --check
```

### Correction after independent review 6342622068

Merged `origin/main` at `691e3b80f85cade8851ce04056e3ca020cd51c64` locally before amending #179. The initial timestamp precedes the charge lookup. A dispute could arrive during that lookup or before a later attempt without a provider object ID. Migration 015 now shares the same predicate with the final provider dispatch guard. The worker checks the original capture under the job lease after preflight, including retries. A conflict leaves the processing attempt, original timestamp and key intact. Confirmed provider objects still use retrieval and verified events can settle an ambiguous send. Existing retry limits and retention checks remain in force. Finance must reconcile unresolved attempts when those limits are reached. A report arriving after the final check may concern money already in flight.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','test/payments/recovery/dispatch.test.ts').Replace('ocp-gw-', 'ocp-recfix-')
& ([scriptblock]::Create($script))
```

Initial red reported `Tests 4 failed | 2 passed (6)`. A manual request reached the fake provider during the initial charge lookup, between attempts and during the retry lookup. A lost reply produced an extra request. A first broader run stopped on a malformed SQL function delimiter before test execution. After correcting that delimiter the focused run reported `Test Files 1 passed (1)`, `Tests 6 passed (6)` in 22.13s. The checks include resolution on a verified win, retaining an unknown attempt until a verified event, retrieving a known refund, and settling an independently owed refund.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','test/payments/recovery/ test/payments/refund-retention.test.ts test/payments-confirm.test.ts test/payments/payout-retry.test.ts').Replace('ocp-gw-', 'ocp-recfix-')
& ([scriptblock]::Create($script))
node node_modules/typescript/bin/tsc --noEmit -p apps/api/tsconfig.json
git diff --cached --check
```

The broader run reported `Test Files 5 passed (5)` and `Tests 57 passed (57)` in 123.68s. The API typecheck and staged whitespace check exited 0. This includes offline refund retention, payment confirmation, payout retry and both recovery files. No external provider was contacted.

## Contract

Internal TypeScript only. No endpoint, permission grant, provider call or contract change. Import from `modules/ledger/recovery` and pass a single `withTx` transaction. Any rejection must abort the transaction. Supply the authenticated Finance person's UUID. The caller is responsible for authenticating provider reports and verifying the referenced terms, available batch and conclusive outcomes.

* `applyRecovery(tx, scope, event)` returns `{created, journalId}`. Use globally stable event IDs and the original actor on replay. Exact duplicates return the prior journal. Changed payloads and duplicate economic references are rejected. Scope is `{sellerOrderId, paymentAttemptId, makerId, marketId, currency, chargeRef, account}` on fake/test.
* `paid` takes the earned payable UUID, distinct allocation reference, actual group payout reference, paid timestamp, allocation amount and verified payout total. Multiple allocations can share the same group when maker, market, account, currency, time and total match. Locking the group caps their sum. Use the canonical journal key `payout-paid:<payable UUID>` once per original payable. The recovery key is `receivable:<reservation UUID>`, including when a retry settled the reservation.
* `receivable` references the settled refund attempt. Record an `authorized` event for a single specific method, amount limit, terms reference and debt. Use `reserved` for reversal or direct repayment. For an offset call `reserveOffset(tx, scope, {id, actor, refundId, authorizationRef, amountMinor}, {batchId, makerId, marketId, currency, availableMinor})` from the scheduler in its locked transaction and persist the returned `{reference, amountMinor}` with the net batch.
* `readRecovery(tx, scope, actor)` returns the history, settled refund proof, original and corrected proceeds, outstanding claims, debts and dispute balances. Finance must retain ambiguous claims and inspect the original provider reference. Only `collected` with exact amount and unique balance proof closes a claim. A verified `failed` releases it for new authorization. For a dispute, submit the linked refund proof by its deadline, record every balance movement, then append the decision and investigate any unreconciled principal and fees. A correction names the prior decision ID.

## Requests to other lanes

CX-1 and CX-3 must supply verified payout evidence, bind the scheduler callback and reuse the journal key when integrating payout execution. Distinguish partial group import from a completely reconciled group. Expose held manual refunds to Finance in the operations integration. CX-4 and CL-1 own client statements and bilingual verification. Atlas owns publication, board updates, independent QA, required CI and `needs-human-signoff` routing.

## Known gaps

This slice accepts only fully paid, initially unadjusted sales and linked whole-line missing-item corrections. It does not decide recourse limits, taxes, line allocation policy, provider readiness or live activation. No outbound collection, retry worker, automatic authorization, schedule, browser or device integration was added. Unverified or conflicting external evidence requires Finance investigation. No formal product acceptance is claimed.

## Next ticket can start

Yes, the scheduler and adapter integration can use these interfaces under separate admission. Merge and activation remain gated by the applicable checks and named human approval.
