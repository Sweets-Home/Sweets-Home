# P03-FIX-6 · What reads an order's money understands a changed price

Lane CX-3. Built by a Claude session acting as Maya, at Ahmed Salah's direction (2026-12-25), on branch `cx3/P03-FIX-6-change-economics`. Cut from `origin/main` `4c341077`, then moved onto `main` as PR 279, P03-FIX-5 and PR 281 were merged. The base is now `1d733a74`. Reservation `maya-p03-fix-6-my2edzvj`. The author does not accept this work; it needs independent review by QA (Lina) and security (Nabil).

**Label `needs-human-signoff`** (rule 6), for Abdulrahman Ibrahim: this decides what a payout pays and which refunds are refused.

**Nothing writes the new posting yet.** P03-07 leaves the difference of an agreed change in `liability:revision_unapplied`. P03-08 will split it. This ticket fixes the exact form of that split (see Contract) and makes the readers accept that form and no other. The tests use a stand-in for P03-08, marked as such.

## Done

### 1. One question decides whether a change is explained

`appliedChanges` in `reconciliation/money-trail.ts` lists the changes whose money is final and whose posting is exactly the agreed one. The trail, the trace, the statement and the payouts all use it. A posting is not listed if any of these differs: key, kind, currency, order, one line, one cent of the split, the maker adjustment, its time, the settlement, the journal of the money itself, the price it started from, or the invoice of an activated change. The change's own money in `liability:revision_unapplied` must also end at exactly zero. Then it explains no commission, is flagged, and is not paid out.

### 2. Trail, trace and statements

| Reader | What it does now |
|---|---|
| Money trail | Verifies the posting and its adjustment. Anything else that touches the commission or the maker's pay is still flagged. |
| Economics page and Finance trace | Original figures as before, and `priceChange` with each change and the revised product and commission. |
| Finance trace | Also flags a change that was activated without its posting (`unreconciled_totals`). |
| `GET /v1/maker/statement` | Original line and separate adjustment as before, and `revised` on the line. Original + adjustment = revised = what the ledger owes. |

The order, its first payment, invoice 1, the payable and the commission record are never rewritten. A test compares them before and after.

An agreed discount without new terms is shown as `price_only`: paid back after the handover, less food paid back when all of it was handed over (DL-52), or cancelled on its way. It is never called activated.

### 3. Commission above the original

`packages/contracts/src/economics.ts` accepts it only up to the commission that recorded changes add. Each change needs its own verified journal with the same amounts. An increase without one is still refused.

In the Finance trace each explained change must also be one price step between two invoices, in order. A price step that no change explains is shown only when the answer says `requiresReview`. So Finance can open a sale with two changes when one of them has no correct posting. The maker's answer has no invoices. It shows `requiresReview` and the changes that are explained.

### 4. Payouts

- **Posted before the weekly payout:** paid with the sale, up or down.
- **Posted after it:** the difference goes with the next payout, once. It waits until there is another sale to pay, as a weekly bonus correction does.
- **Unfinished change:** the sale stays held. Other sales are paid.
- **`price_only`:** held until its difference is posted, then paid. The change itself stays `settling`.
- **Not backed by its exact posting:** Finance review, and nothing is paid.
- **Increase:** the bank must have the extra money too. Otherwise only that sale waits.
- **Cancelled before departure with a part of the discount left over:** only that sale stops. The maker's other sales are paid.
- **Discounted sale not handed over yet:** waits, and does not stop the maker's other sales.
- **Change posted between preparing and sending a payout:** the payout is not sent. Posted after sending: the payout still closes, and the difference goes with the next one.

### 5. Refunds at the original line price are stopped

`allocation.ts` refunds a missing item at the line's original price, and the database enforces that. So a changed order was refunded wrongly:

| One box, 19.08 | Refunded on `main` | Right amount |
|---|---|---|
| after +3.00 | 19.08 | 22.08 |
| after −3.00, discount not paid back yet | 19.08 | 16.08 |
| after −3.00, discount already paid back | refused, `exceeds_refundable` | 16.08 |

Until the follow-up ticket below, the maker's missing-item button and a `maker_debit` case (decision, Finance approval, execution) answer **409 `order_change_refund_review_required`**. One function asks (`assertOriginalPrices` in `operations/remedies.ts`), under the existing order lock and before any money row.

| Counted | Not counted: refunds work as before |
|---|---|
| `settling`, whatever its payment state | proposed, rejected, expired, superseded, canceled |
| `activated` | `failed`: extra payment declined, timed out or returned |
| `failed`, where the bank first refused the refund for less food and later reported it paid | `failed`, where that refund stayed refused |

Only changes of food or price count: another total, split, product, option, quantity or unit price. A change of words does not. Two boxes of A and one of B that become one and two at the same total do count. The same food in another line layout also counts, on purpose, because the refund works line by line. No request can agree such a layout today.

- **The claim is not lost.** The customer's case stays open and in the staff inbox. No deadline closes it as resolved.
- **A refund that already exists** is never refused, including its replay and retry.
- **Refunds that do not use the line price** work as before, for example a maker cancellation.
- **After the change ends without a price difference,** the same request works.

A refund that the bank dropped no longer blocks the execution of a case (`cases/execution.ts`).

### 6. Recovery evidence: no change was needed

`ledger/recovery/evidence.ts` is unchanged. Tests show that an imported payout of the original amount is refused for a changed sale, and that a dispute counts the discount that was paid back.

## Tests run (commands and results)

Local PC, real PostgreSQL, fake payments, one database file at a time. From `apps/api`: `node ../../node_modules/vitest/vitest.mjs run <file>`. From the root: `npm run typecheck`.

**Red first:** refusals 19 failed of 23, readers 8 failed of 9, payouts 11 failed of 14 (8 for the missing feature, 3 for a mistake in a test helper), shared schema failed. The one recovery test passed at once, so that file is unchanged.

**New file** `payments/order-change-economics`: **47 passed**. Contracts package: **313 passed** in 20 files. Typecheck: clean.

**Existing suites that this may affect, on `cb27d347`: 36 files, 777 passed, none failed.**

| Folder | Files and tests |
|---|---|
| `payments/` | payouts/batches 28, run/run 14, recovery/recovery 9, recovery/tier 7, recovery/dispatch 6, case-execution/execution 23, case-execution/mixed 8, cases/cases 28, partial-refunds/refunds 14, maker-privacy/receipts 5, bank/matching 12, bridge/settlement 20, desk/desk 13, credit/credit 10, guard/dispatch 13, tender/tender 14, dropped-refunds 6 |
| `plan05/` | trace 17, postings 30, qualification 21, recompute 19, benefits 18, upgrade 17, trust-drill 1 |
| `plan03/` | settlement 146, upgrade 25, change-restrictions 63, amendments 88 |
| `platform/` | case-wire/binding 11, governance/governance 15, plan04/wiring 4 |
| `test/` | ledger 12, reconciliation 19, remedies 4, approvals 22, contracts 15 |

**After the move to `c1d29f17` (P03-FIX-5):** no conflict. New file 47 passed, change-restrictions 65 passed, typecheck clean.

**Together with P05-07D (`887be7ce`, PR 281):** it was a trial merge at first. PR 281 has since been merged, so this is now the code of this branch: no conflict, typecheck clean, 11 files, 408 passed: the new file 47, revision-basis 11, payouts/batches 28, trace 17, postings 30, qualification 21, recompute 19, benefits 18, settlement 166, settlement-restrictions 45, dropped-refunds 6. The first run of the new file failed in 2 tests. The test helper projected only the completion, before the Finance notice existed. The real worker also reads the refund's event, and retries. The helper now does the same; no assertion changed. PR 279 is already in `main`.

**Deliberate faults:** 33, one line each. The first run caught 29. The other four showed checks without a test: an unverified maker adjustment, extra lines that cancel out, an increase never activated on an ended order, and an earlier payout still open. A case was added for each, and all 33 are caught now.

**Not run:** the full API suite, the web, mobile and `*.node.ts` suites, and a real or test-mode Stripe payment. CI must run the full suite before the merge.

## Contract

### For P03-08: how to post a settled change

**One transaction, under the order lock, together with the activation.** Otherwise a payout can be prepared between the two. It could then never be sent, and it cannot be voided. While the change is `settling` the sale is held, so one transaction closes that gap.

**Lock order:** the order first, then `order_agreements`. `Δ` is new minus old, from `proposed_snapshot.totals` and `base_agreement.totals`.

| | |
|---|---|
| Journal kind and key | `revision_applied`, `revision-applied:<revisionId>` |
| Scope | the order and its currency, no provider reference, `posted_at` not before the settlement's `settled_at` |
| `liability:revision_unapplied` | `+Δtotal` |
| `liability:maker_payable`, owner the maker | `−Δmaker`, where `Δmaker = Δproduct − Δcommission + Δdelivery` |
| `revenue:commission` | `−Δcommission`: the order's own `commission_bps` on the new full product amount, minus the same on the old one, each rounded with `applyBps` |
| `revenue:service_fee` | `−Δfee` |
| Tax payable | `−Δtax` |
| `maker_adjustments` | reason `order_change`, key = the journal key, amount `Δmaker`, that journal, `created_at` = `posted_at` |

- A zero line is left out. If `Δmaker` is 0 there is no adjustment. **If nothing differs, for example only words changed, there is no journal at all.**
- No `correction_lines` or `correction_postings`. Those belong to the weekly bonus.
- Order, first payment, payable, commission record and invoice 1 stay as they are.
- **Activated:** same transaction as the invoice (`version > 1`, `revision_id`, the new totals) and `active_invoice_version`.
- **`price_only`** (only a lower total): the revision stays `settling`, no invoice. The payout hold ends with the posting. Only on an order that is `completed`, or `canceled` with the reason `customer_delivery_cancel_after_dispatch`.
- **Any other cancelled order: post nothing.** The cancellation already counted the discount, or a part of it, in what it returned. If it counted all of it, the change is closed. If a part is left, it stays in `revision_unapplied`, the change stays `settling`, and Finance has its existing notice. Example: 19.08 plus 4.50 delivery, discount 6.00, cancelled before departure. 4.50 counts for the delivery fee and 1.50 is left. A full posting would take too much from the maker. It is flagged and not paid out. **What happens with the 1.50 is Abdulrahman's decision, not an automatic one.**
- **The change's own money ends at zero** in `liability:revision_unapplied`: its extra payments and their returns, its refund, this posting and, for `price_only`, the cancellation of the order.
- Checked against migrations 007, 017, 024, 032 and 037: no new migration is needed.

Example, one box at 18.00 with a 1.08 fee and 2.88 commission, after +3.00: unapplied +300, maker payable −238, commission −45, service fee −17. Adjustment +238.

### Responses

No new endpoint. `GET /v1/maker/economics` and `GET /v1/ops/economics/orders/:id` may add, per order:

```json
"priceChange": {
  "changes": [{ "revisionId": "…", "version": 2, "outcome": "activated", "appliedAt": "2026-12-08T15:00:00.000Z",
    "basisDeltaMinor": 283, "commissionDeltaMinor": 45, "deliveryDeltaMinor": 0, "makerDeltaMinor": 238 }],
  "revisedBasisMinor": 2083, "revisedCommissionMinor": 333
}
```

Only Finance sees `journalId`. `GET /v1/maker/statement` may add `"revised": { "productNetMinor": 2083, "commissionMinor": 333, "deliveryMinor": 0, "makerPayableMinor": 1750 }` to a line. Without a change neither field exists.

New error: 409 `order_change_refund_review_required`.

## Requests to other lanes

### Required before P03-08 goes live and before real payments

1. **Missing-item and case refunds at the revised price.** Needs a migration, `partial-refunds/allocation.ts` and `operations/remedies.ts`. While a change is settled but not activated, Ahmed Salah wants the new price to apply. Abdulrahman's agreement is still open. It then removes the stop in section 5.
2. **The payout pages (CX-4), ticket P03-FIX-8,** built on top of this branch and reviewed after it. In `packages/contracts/src/payouts.ts`, `validStatement` adds only `missing_item` and weekly bonus adjustments. A payout preview with an `order_change` therefore fails the client's check, and the maker and Finance payout pages do not load. `ledger/desk/statement.ts` and the web page `finance-money/run/review.ts` need the new reason too.
3. **P03-08 itself:** replace the stand-in in `order-change-economics.test.ts` with the real command.
4. **A dispute of the extra payment must hold the payout.** Today it does not: the dispute check reads only the first payment.
5. **An order that is cancelled after its change was posted must not stop the maker's other payouts.** Today it does, for an increase and a discount, whoever cancels. Every `order_change` adjustment on a cancelled sale asks for a Finance review of the whole maker, and nothing ends that review. A Finance hold and its release do not help. See the proposal below.
6. **A maker cancellation after activation must reverse the revised amounts.** `orders/maker-cancel.ts` reverses only the original ones. After +3.00 the customer gets 19.08 of 22.08 back, and the maker keeps 2.38. After −3.00 the maker cannot cancel at all: 409 `refund_exceeds_capture`.
7. **The delivery fee can be returned twice.** A change removes the fee of 4.50 and is posted. Then the customer cancels before departure, and `cancelConfirmedDelivery` returns the original 4.50 again. The maker's 15.12 becomes 10.62, and no check shows it. P03-08 or that command must use the fee of the active invoice.
8. **The weekly bonus must accept the posting** (point 3 for Abdulrahman). Until then one posted change stops the maker's whole weekly bonus.
9. **Apps first.** A client from before this contract refuses any answer with `priceChange`, because its schema allows no unknown field. Web and phone must be updated before P03-08 goes live. The same is true for `order_change` in payouts (P03-FIX-8).

Points 5 to 8 were found by QA (Lina) on `7ef93b26`. This ticket builds nothing for them.

### For Abdulrahman Ibrahim

1. **Please confirm** the stop in section 5. It is the coordinating session's scoping decision, not yours or Ahmed's.
2. **Please confirm** the posting above: no weekly correction rows, and `price_only` changes stay `settling`.
3. `tiers/recompute.ts` accepts only `capture`, `missing_item_refund` and `tier_correction` journals, and `readiness` in `tiers/post.ts` compares the same list. Both must accept a verified `revision_applied`. **Until then one posted change stops the maker's whole weekly bonus, not only that sale.** `calculate` plans all sales of the week in one step, and `planLine` stops it for the changed sale, so nothing of it is saved. In QA's test two sales should each have earned 4.00, and neither did.
4. `tiers/qualification.ts`, `beneficiaries.ts` and `revision-basis.ts` (P05-07D) read the agreed totals, not this posting. They fit the contract as they are. After a discount without new terms, the week stays `week_evidence_pending` until the worker has read the refund's event. That is their rule, and it works together with this ticket.
5. **An order cancelled after its change was posted** stops all of the maker's payouts, and **no command can release them** (required point 5 above). What the maker keeps when a customer cancels a delivery late (`customer_late_cancel_retained`) already has no way into a payout today. Please decide before P03-08; the proposal is below.
6. **The rest of a discount after a cancellation before departure** (1.50 in the example under Contract). Please decide who gets it.

### Proposal for point 5, not built

The cancelled sale stays out of the payout and out of the review, and the maker's other sales are paid, only in these cases. Each price change on it must be explained by its exact posting.

| Who cancelled | Extra condition | What happens to that sale |
|---|---|---|
| Customer, a delivery | It has a backed `customer_late_cancel_retained` adjustment, and that plus all its price changes is not below zero. Up: 19.62 + 2.38 = 22.00. Down: 19.62 − 2.38 = 17.24. | It waits. |
| Maker | The cancellation has also reversed the maker's share of the change, in its own backed adjustment, and the two add up to exactly zero. | Nothing is owed for the change. |

Everything else stays a Finance review, as today.

**The maker case needs required point 6 first.** Today the cancellation writes no such reversal, so a payout rule alone cannot solve it. After an increase the 2.38 is not the maker's money, and the review is right.

Files: `ledger/payouts/eligibility.ts`, `validStatement` in `packages/contracts/src/payouts.ts`, their tests and the changelog. For the maker case also `orders/maker-cancel.ts` and `ledger/postings.ts`. We expect no migration.

**What stays open:**

- The amount a customer cancellation leaves has no way to be paid yet, so the maker must be able to see that it waits. When that way is built, all amounts of the sale must be paid together, or the maker gets 2.38 too much.
- The amount is wrong while the delivery fee can be returned twice (required point 7).
- Finance still has no command to end any other review of this kind. Seen by reading only, not run: when the scheduler works with a payment provider account, the processing cost charged after a maker cancellation asks for the same review today, without any price change.
- A mistake in the conditions would hide a real debt.

## Known gaps

- **Activated without a posting** is flagged in the Finance trace but does not hold the payout, because an existing payout test expects that sale to be paid. P03-08 must do both in one transaction.
- **A lower bank balance:** the database wants a balance of at least the original amount before a sale is paid. If the bank reports only the discounted amount, the sale waits. Missing items have the same limit today.
- **A dispute of the extra payment itself** is refused by the recovery reader, which knows only the first payment.
- **Manual refunds** stay limited to the original payment.
- **A refused missing-item button records nothing.** The customer's own case is the claim.
- The new code shows no text in the app. Its English and Arabic messages belong to CX-4.

## Next ticket can start

**P03-08: yes**, on the contract above, after Abdulrahman confirms it. It may not go live before all required requests above are done.
