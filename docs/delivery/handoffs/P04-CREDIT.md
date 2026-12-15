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

## Contract

Internal TypeScript from `modules/operations/credit`. Call inside `withTx` with server-owned dependencies, authenticated person ID, and rollback on rejection. No public endpoint.

* `creditBalance(tx, deps, personId, {marketId, currency: 'USD'})` returns issued, available, held and spent amounts for that principal.
* `moveCredit(tx, deps, personId, command)` takes a globally stable UUID `id`, `orderId`, `marketId`, `currency`, and `kind`. The buyer's `reserve` takes `amountMinor`. The buyer's `release`, Finance's `apply` and Finance's `refund` reference the original `reservationId`. Exact replays return the prior movement. Buyer credit and the journaled purchase allocation move in opposite directions on application and restoration.
* `reviewAutomation(tx, deps, personId, rule, decision)` records an OWN vote on exact sandbox terms. A revocation prevents use of the revision. `automationEligibility(tx, deps, personId, {rule, orderId, amountMinor})` returns `eligible` and `executionEnabled: false`. A rule names an ID, revision, market, USD currency, goodwill action, criteria digest and cap. This checks prerequisites only.

## Requests to other lanes

* **Required before wiring CASE** — in `cases/decisions.ts`, import `nonCaseRemediesMinor as relatedRemediesMinor` from `../approval-terms` or call the base function directly. That module already adds sibling and proposed maker debits, excluding the decision being reviewed. Calling the inclusive F7 helper there would double-count. F7 callers must keep `relatedRemediesMinor`. Rehearse new, appealed, withdrawn and reversed decisions in both directions with the actual CASE and TAX migrations before activation.
* Checkout and payments must implement joint tender authorization, net charge and split settlement journals before enabling redemption through a client. Ensure abandonment releases the hold and cancellation restores any applied credit. Keep the charge guard until the replacement checks are independently reviewed.
* Atlas owns publication, `needs-human-signoff`, exact-head independent QA, CI and named approval. CX-4 and CL-1 own customer-visible contract and clients.

## Known gaps

The internal workflow stops at a purchase allocation. Current checkout still prepares the full card amount and fails closed on a credit-funded order. No post-capture credit refunds, split tender dispatch or client activation. Unapplied reservations require explicit release and cancellation before charge requires a Finance restoration. A dispute history routes to manual review even after resolution. No automated criteria runner or exemption from F7 approval exists. The policy and database checks do not establish production readiness or formal acceptance.

## Next ticket can start

Yes for separately admitted integration and QA. Live use and unattended execution stay disabled.
