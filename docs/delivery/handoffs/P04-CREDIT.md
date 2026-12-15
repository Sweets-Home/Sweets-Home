# P04-CREDIT · Sandbox goodwill and discretionary approval limits

## Done

* Implemented R21.03–05 for the synthetic USD market. Spendable goodwill requires an executed F7 approval and its linked platform-funded customer credit journal. There is no expiry, withdrawal or beneficiary override. Balances and spending use integer minor units.
* A reservation belongs to the buyer and a specific platform order. A separate FIN actor in that market can apply the reservation once after acceptance and restore the same credit on cancellation before any card attempt. Application and restoration use balanced journals and leave cash and maker obligations untouched. Release returns an unapplied hold. Buyer locking serializes competing orders and the order lock coordinates checkout. The database rejects card attempts while credit remains committed.
* F7 approval terms include each latest nonreversed maker-debit case decision when CASE is present. They count each whole or partial `owed_remedies` row and each pending or approved F7 proposal once. Linking the existing owed remedy in a case adds nothing. A change at review or execution uses F7’s revision and signature refresh.
* Recorded sandbox rule review and revocation with current distinct founder identities and exact criteria, version, currency, market and cap. Automated eligibility is advisory only and requires a separate scoped person. It fails closed without both case and dispute data, on active issues, or if requested or aggregate relief exceeds the approved cap of at most $15. Every result keeps execution disabled. No rule, route, role grant or automatic financial action is installed.

## Tests run (commands and results)

From base `691e3b80f85cade8851ce04056e3ca020cd51c64`. Each invocation used the repository's isolated loopback PostGIS 16 harness, fresh synthetic database, fake provider, `KEEP_TEST_DB=1` and no sweep. The commands below were run separately.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','test/payments/credit/ test/approvals.test.ts -t "includes each outstanding|platform-only goodwill"').Replace('ocp-gw-', 'ocp-credit-')
& ([scriptblock]::Create($script))
```

First red — the new module was missing and outstanding maker relief returned 0 instead of 1200. The initial implementation also exposed a missing fixture import and two wrong maker lookup arguments. Corrected those. The first six credit cases passed.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','test/payments/credit/ -t rechecks').Replace('ocp-gw-', 'ocp-credit-')
& ([scriptblock]::Create($script))
```

Additional red — the saved receipt returned after grant expiry. The final check now rejects that replay. The buyer's original debit remains recorded once.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','test/payments/credit/').Replace('ocp-gw-', 'ocp-credit-')
& ([scriptblock]::Create($script))
node node_modules/typescript/bin/tsc --noEmit -p apps/api/tsconfig.json
git diff --cached --check
```

After the final change, `Test Files 1 passed (1)`, `Tests 7 passed (7)` in 25.10s. API typecheck and staged whitespace checks exited 0. The same-wallet race observed actual PostgreSQL blocking with two sessions. The checkout test drove the regular charge worker before and after application and found no additional charge.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','test/approvals.test.ts -t "maker debit"').Replace('ocp-gw-', 'ocp-credit-')
& ([scriptblock]::Create($script))
```

Both selected maker-debit cases passed. This includes the F7 approval action receiving two partial owed rows, a $9 pending debit and a $5 goodwill request. Aggregate $17 required fresh supervisor approval. The tests use transaction-local projections for independent, unmerged CASE, TAX and REC sources.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','test/payments/credit/ test/approvals.test.ts test/remedies.test.ts test/payments-confirm.test.ts test/payments-recovery.test.ts test/ledger.test.ts').Replace('ocp-gw-', 'ocp-credit-')
& ([scriptblock]::Create($script))
```

Broader regression reported `Test Files 6 passed (6)` and `Tests 95 passed (95)` in 235.42s. This run began before the final grant replay check and additional approval coverage. The focused runs above cover those additions.

### CASE aggregate correction

Coordinator rehearsal `61c80ee5240403755d34ed3352602c50027a33bd` exposed eight CASE decision failures. The credit branch had extended the shared base helper while CASE already added the sibling debits and the decision being reviewed. On `45ae5cc653858a4a3e5fbf543b4f63388986155e` the smaller isolated regression reproduced the incorrect $18 total at the $15 threshold and a $17 base where $8 was expected.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','test/approvals.test.ts -t "CASE aggregate|remedy refresh|proposal and rejection"').Replace('ocp-gw-', 'ocp-crfix-')
& ([scriptblock]::Create($script))
```

Exit 1 before correction.

```text
AssertionError: expected 1800 to be 1500 // Object.is equality
AssertionError: expected 1700 to be 800 // Object.is equality
 Test Files  1 failed (1)
      Tests  2 failed | 1 passed | 19 skipped (22)
kept sah_test_c2734dd9257a for inspection
```

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','test/approvals.test.ts test/remedies.test.ts test/payments/credit/').Replace('ocp-gw-', 'ocp-crfix-')
& ([scriptblock]::Create($script))
```

Exit 0 after correction.

```text
 Test Files  3 passed (3)
      Tests  33 passed (33)
   Start at  20:54:05
   Duration  77.23s (transform 1.33s, setup 331ms, import 3.55s, tests 70.33s, environment 0ms)
kept sah_test_cde2e6573af7 for inspection
```

```powershell
node node_modules/typescript/bin/tsc --noEmit -p apps/api/tsconfig.json
git diff --cached --check
```

Both checks exited 0. The existing inclusive assertions now exercise `allRelatedRemediesMinor` with their original values. Additional tests cover pending sibling and current decisions, reversal, partial awards, repeated refreshes and a rejection reducing the F7 aggregate from $16 to $14. The isolated tests use transaction-local projections. The coordinator owns the new combined rehearsal.

### Named founder correction

[Independent review 6343140716](https://github.com/Sweets-Home/Sweets-Home/pull/182#pullrequestreview-6343140716) found that an additional platform Owner could substitute for a founder. Merged `origin/main` at `6ece6cc78d409244bb94a9bc4efd32e824b8979f` with `git merge --no-edit origin/main`, producing `6c3df64b29edd617f72ebbeeb20cbb9b20659164`. The isolated tests model the resulting platform OWN grant directly in synthetic PostgreSQL and use a copied review row to represent historical votes. The governance routes are outside this branch.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','test/payments/credit/ -t "additional Owner|named founder"').Replace('ocp-gw-', 'ocp-cr3-')
& ([scriptblock]::Create($script))
```

Exit 1 before correction. The extra Owner's vote succeeded and a separate support assessment with the historical vote returned `eligible: true` for 100 cents with execution disabled.

```text
AssertionError: promise resolved "undefined" instead of rejecting
AssertionError: expected { eligible: true, …(2) } to deeply equal { eligible: false, …(1) }
 Test Files  1 failed (1)
      Tests  2 failed | 1 passed | 7 skipped (10)
kept sah_test_72af88abce6d for inspection
```

Only the two named `SANDBOX_IDS.people` founders with current platform OWN grants can approve, replay or revoke reviews. Historical eligibility requires the exact pair on the same revision and revalidates each original grant. A grant replacement cannot renew a previous signature. Revisions with unexpected votes fail closed without rewriting evidence. A separate eligible assessor can still evaluate a rule approved by both founders. Execution stays disabled.

```powershell
$script = Get-Content docs/delivery/qa/m1-gw13/test.ps1 -Raw
$script = $script.Replace('test/approvals.test.ts test/remedies.test.ts','test/payments/credit/ test/approvals.test.ts test/remedies.test.ts').Replace('ocp-gw-', 'ocp-cr3-')
& ([scriptblock]::Create($script))
```

Exit 0 after correction.

```text
 Test Files  3 passed (3)
      Tests  36 passed (36)
   Start at  21:15:22
   Duration  90.23s (transform 2.68s, setup 430ms, import 5.42s, tests 80.39s, environment 0ms)
kept sah_test_4c8e4ea023ac for inspection
```

```powershell
node node_modules/typescript/bin/tsc --noEmit -p apps/api/tsconfig.json
git diff --cached --check
```

Both exited 0.

## Contract

Internal TypeScript from `modules/operations/credit`. Call inside `withTx` with server-owned dependencies, authenticated person ID, and rollback on rejection. No public endpoint.

* `creditBalance(tx, deps, personId, {marketId, currency: 'USD'})` returns issued, available, held and spent amounts for that principal.
* `moveCredit(tx, deps, personId, command)` takes a globally stable UUID `id`, `orderId`, `marketId`, `currency`, and `kind`. The buyer's `reserve` takes `amountMinor`. The buyer's `release`, Finance's `apply` and Finance's `refund` reference the original `reservationId`. Exact replays return the prior movement. Buyer credit and the journaled purchase allocation move in opposite directions on application and restoration.
* `reviewAutomation(tx, deps, personId, rule, decision)` records a platform OWN vote from a named founder on exact sandbox terms. A revocation prevents use of the revision. `automationEligibility(tx, deps, personId, {rule, orderId, amountMinor})` returns `eligible` and `executionEnabled: false`. A rule names an ID, revision, market, USD currency, goodwill action, criteria digest and cap. This checks prerequisites only.

## Requests to other lanes

* CASE retains its existing `relatedRemediesMinor` import for owed remedies and F7 proposals. It adds sibling debits and the proposed amount, excluding the decision being reviewed. F7 callers use `allRelatedRemediesMinor` and `refreshApprovalsAtAggregate` for inclusive terms. The existing owed-remedy path passes the base to `refreshRelatedApprovals`, which adds current case debits once. Rehearse new, appealed, withdrawn and reversed decisions in both directions with the actual CASE and TAX migrations before activation.
* Checkout and payments must implement joint tender authorization, net charge and split settlement journals before enabling redemption through a client. Ensure abandonment releases the hold and cancellation restores any applied credit. Keep the charge guard until the replacement checks are independently reviewed.
* Atlas owns publication, `needs-human-signoff`, exact-head independent QA, CI and named approval. CX-4 and CL-1 own customer-visible contract and clients.

## Known gaps

The internal workflow stops at a purchase allocation. Current checkout still prepares the full card amount and fails closed on a credit-funded order. No post-capture credit refunds, split tender dispatch or client activation. Unapplied reservations require explicit release and cancellation before charge requires a Finance restoration. A dispute history routes to manual review even after resolution. No automated criteria runner or exemption from F7 approval exists. The policy and database checks do not establish production readiness or formal acceptance.

## Next ticket can start

Yes for separately admitted integration and QA. Live use and unattended execution stay disabled.
