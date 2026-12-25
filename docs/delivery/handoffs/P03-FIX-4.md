# P03-FIX-4 · What a restricted maker or a stopped product still allows on an order

Lane CX-2. Built by a Claude session acting as Kareem, at Ahmed Salah's direction, on branch `cx2/P03-FIX-4-change-restrictions` from `origin/main` `e519a9b7`, then moved onto `4c341077` when P03-07 (#278) was merged. Reservation `kareem-p03-fix-4`. The author does not accept this work; it needs independent review by QA (Lina) and security (Nabil).

**Label `needs-human-signoff`** (rule 6), for Abdulrahman Ibrahim: this decides who may raise the price of a paid order.

It applies his decisions 8 and 9 of 2026-12-24. They replace points 8 and 9 in the P03-06 handoff.

**Ahmed Salah, 2026-12-25, awaiting Abdulrahman Ibrahim's confirmation.** Asked whether a suspended maker should be blocked from giving less food for the same total, in ready orders, preorders and custom orders: "Yes, block all three". Lina and Nabil had both found that case when they accepted `305aca30`. The rule is in section 1.

## Done

### 1. A suspended maker cannot raise what an order costs (decision 8)

While the maker is restricted, a change is refused if any of these is true, compared with the agreement in force:

1. The **total** rises.
2. The **delivery fee** rises.
3. A product that stays costs more **by the piece**, even when the total stays the same or falls. This covers ready orders, preorders and custom orders. Example: two boxes at 18.00 become one box at 36.00. It also refuses splitting the same total another way over the products; otherwise the price could be moved to one product and the other removed later.
4. The **agreed size** falls and the product total is more than its share: old product total × new size ÷ old size, rounded down to the cent. Example: a cake for 8 at 20.00 that becomes a cake for 6 may cost at most 15.00. The delivery fee is not part of it.

Rules 3 and 4 are separate limits, and neither adds to the other: two cakes for 16 that become one cake for 8 may cost half, not a quarter. When the server finds the price from `deltaMinor`, the price it finds is judged the same way.

- **Why all of them.** Only a suspension by both founders restricts a maker (`identity/governance/targets.ts`). Its reason is free text and it has no scope, so no restriction can say that it permits a higher price. The text is not interpreted. **To allow some, a suspension needs a typed reason and a scope** (at least: fulfilment allowed, financial changes allowed). `mayRaiseOrderPrice` in `catalog/readiness.ts` is the one place that would read them.
- **Why the delivery fee too.** The maker pays no commission on delivery. Example: the cake goes from 20.00 to 19.00 and delivery from 5.00 to 6.06. The customer pays 26.20 as before, but the maker receives more. This part goes further than the brief's "raises the total".
- **Still possible:** a lower price or delivery fee, less food or one product less while the other prices stay or fall, a smaller size within its share, and a new allergen warning. P03-07 pays the difference back as before.

### 2. More of a product already in the order (decision 9)

It needs a maker who may sell, an open market, and a listing that is `active` or `paused`. Room or stock is still needed, and both must still approve.

- **More is counted by the piece, for each product.** It counts when the total stays the same or falls, and when there is less of another product. On `main`, one box more and one cake less was not checked at all, because the work was equal.
- **A larger agreed size (`portions`) is more of every product**, also at the same price, and also where no size was agreed before. The size belongs to the order, not to one product.
- **Another variant or a newer version is a new product.** As before, it must be on sale, so a pause refuses it too.
- **A stopped product does not block** less of it, or more of another product.

| Listing state | Who sets it today | More of it |
|---|---|---|
| `active` | the maker, by publishing | yes |
| `paused` | **nobody**; only the schema and tests have it | yes, as the maker's own pause |
| `restricted` | **nobody** | no: a safety, administrative or legal stop |
| `archived` | **nobody** | no: withdrawn for good, so it is not a pause |
| `draft`, `incomplete` | the maker's editing, before the first publication | no: never on sale |

**So the rule for a stopped product protects only once something sets `restricted`.** Today staff have no way to stop one product; they can only suspend the maker. Whoever builds the pause and the stop must keep `paused` for the maker's own pause.

### 3. When it is asked

At the proposal and again at the last approval, by the same function (`assertMaySell`), under the existing locks: order, stock, slots, listings, maker, market, and the clock last. A change of price alone now also locks the maker, at the same place in that order. A suspension or stop that is first, or already on its way, wins. An approval that is first stands.

A refusal records no vote and changes nothing. The original order stays binding and can be handed over. Extra work or stock is given back at its 2-hour limit, at the deadline, or when the order ends, as before. If the restriction is lifted before the deadline, the same approval works.

### 4. What each side sees

| | Maker | Customer |
|---|---|---|
| Maker restricted, higher price (any of the four rules) | `maker_restricted` | `change_not_available` |
| Maker restricted or market paused, more food or a new address | `maker_unavailable`, as before | `change_not_available` (was `maker_unavailable`) |
| More of a product already in the order, and it is stopped | `listing_stopped`, with `listingId` | `change_not_available` |
| A product, variant or version that is not in the order, and is off sale | `listing_unavailable`, with `listingId` | the same as the maker |
| A new address, and a product is off sale | `delivery_unavailable`, with `listingId` and reason | the same as the maker |

The last two are unchanged from P03-06. They are the same for a voluntary pause and a stop, so they do not tell which it is.

Where the customer gets `change_not_available`, the answer is the same, word for word: `{ "code": "change_not_available", "status": "confirmed" }`. A refusal sends no notification and changes nothing the customer can read.

**The words are neutral, but the conclusion is not fully hidden.** A paused market or a stopped product does not refuse a change of price alone. So a customer whose approval of only a higher price is refused with `change_not_available` can infer that the maker is restricted. They are not told why.

## For Abdulrahman Ibrahim to confirm

1. Every restriction refuses a higher price until a suspension has a typed reason and scope.
2. A higher delivery fee is refused too, even when the total stays the same or falls.
3. More food for the same or less money, and a larger agreed size, follow decision 9 like any other increase.
4. `archived` is not a voluntary pause.
5. The customer is told only that the change is not available, though they can sometimes infer a restriction (section 4).
6. **Ahmed's decision of 2026-12-25:** a restricted maker may not give less food for the same money. No product may cost more by the piece, and a smaller size may keep at most its share of the price (rules 3 and 4).

**A question, not decided here:** may a maker who is **not** restricted raise the price of a product that is stopped? Today they may, if the customer agrees. To decide together with the feature that stops a listing.

## Tests run

PostgreSQL 16, synthetic data and the fake payment provider, one database test file at a time, `@sah/*` linked to this worktree's own packages. From `apps/api`: `npx vitest run test/<file>.test.ts`.

**On the final code** (checksum the same before and after):

| File | Result |
|---|---|
| `plan03/change-restrictions` (new) | 63 passed |
| `plan03/amendments` | 88 passed |
| `plan03/settlement` (P03-07) | 146 passed |
| `plan03/quotes` | 51 passed |
| root `npm run typecheck` | exit 0 |

**On `305aca30`, before rules 3 and 4, and not run again:** `plan03/launch-fixes` 15, `plan03/upgrade` 25, `checkout` 146, `identity` 14, `catalog` 24 and `platform/governance/governance` 15 passed.

**Rules 3 and 4**
- **Failing first:** 17 failed and 46 passed, on `305aca30`. All 17 failed because the change was accepted.
- **Deliberate faults:** 10 one-line faults, one at a time: all caught. They cover: the rule off; unit price or size not asked; an equal price or exact share refused; a cent too much allowed; the share rounded up; delivery counted in the share; and the share taken by the piece as well.
- **Covered:** ready, preorder and custom; a price the server finds; a removed product; the cent on both sides of each limit; approval by either side last after a suspension; several changes one after another, with a stand-in for P03-08's activation; and reductions by a restricted maker, each paid back exactly by P03-07.
- **Expectations changed in `change-restrictions.test.ts`:** "the same total split over the products another way" moved from allowed to refused (rule 3). "Fewer portions" at 1.06 less for 6 instead of 8 was allowed and is now too little; the allowed case is 5.30 less (rule 4). `amendments.test.ts` did not change for this.

**The first part** (`305aca30`)

- **Failing first:** the new file on the old code: 29 failed, 12 passed. The 12 are for what must stay as it was, mostly what is still allowed. One failure was partly the test's own: its cancel call used an order that cannot be cancelled that way. That test, for queueing without a deadlock, therefore never showed a fault on the old code.
- **Deliberate faults:** 26 one-line faults, one at a time, each run against the cases meant for it. All were caught. They cover: total and delivery fee; a restriction that permits; each listing state allowed or refused; pieces and size not counted; less counted as more; either step not asking; maker or listing not locked; and the reason shown to the customer, or hidden from the maker.
- **Races** run on real connections: a suspension through the founders' own route against the last approval, in both orders, for a higher price and for more food; a suspension against a proposal; a product stop against both steps; and an approval, a listing edit, a suspension and a cancellation queued together.
- **With P03-07.** It was merged while this was being tested, so everything ran again on it, with its own `settlement` suite. The move had no conflicts. One new case changed: the smallest higher price is now 50 cents, because P03-07 refuses less (`increase_below_minimum`). "Failing first" and the deliberate faults ran on the earlier base `e519a9b7`; the product code of this ticket did not change after them.

**Changed in `amendments.test.ts`** (nothing else there was changed)

| Case | Before | Now | Why |
|---|---|---|---|
| "nor a higher price alone: a restricted maker may propose it and both may agree" | 201, then `settling` | the proposal gets `maker_restricted`; the last approval is refused, and works once the restriction is lifted | decision 8 |
| Equal-work swap, maker restricted; customer approves last | `maker_unavailable` | `change_not_available` | the customer is not told about the maker |
| Equal-work swap, market paused; customer approves last | `maker_unavailable` | `change_not_available` | the answers must not differ, or the difference tells |
| New address, maker restricted; customer approves last | `maker_unavailable` | `change_not_available` | as above |
| "nor more of a product already in the order after it is paused" | | only its title | a voluntary pause still allows it |

**Not run:** the full API suite (this PC has little memory; CI runs it) and `launch-fixes-2` and `-3`.

## Contract

No endpoint, field or schema changed. Two new error codes, both 409 and only for the maker, on `POST /v1/orders/:orderId/revisions` and `…/votes`:

```json
{ "error": { "code": "maker_restricted" } }
{ "error": { "code": "listing_stopped", "listingId": "00000000-0000-4000-8000-000000000601" } }
```

A customer whose approval would be the last gets, for the same reasons:

```json
{ "error": { "code": "change_not_available", "status": "confirmed" } }
```

`maker_restricted` already exists on other maker routes.

## Requests to other lanes

- **CX-3 (P03-07), a follow-up: a restriction between the last approval and the payment.** The approval is asked about the maker; the payment is not. A maker can be suspended in the 5 minutes that the customer has to pay, and the card is still charged. What should happen:
  - Ask the same questions again, under the maker's lock, when each extra payment is created (`advanceSettlement` and `payDifference` in `payments/revision-settlement.ts`) **and just before it is first sent** (`decideTopup`), because a suspension can come between the two. If the answer is no, end the change as `failed`, charge nothing, release the extras, and keep the original order.
  - Tell the customer only that the change ended. The maker may see the reason.
  - A payment that was already sent is not interrupted. Its result decides. **Whether money that arrives after a suspension is kept or returned is a question for the founders.**
  - A reduction still goes back to the customer. Lower prices are never blocked.
  - This needs the questions exported from `orders/amendments.ts`; they are private to it now.
- **P03-08** needs a rule for a maker who is restricted when it activates a settled change. Nothing decides that today.
- **Before P03-08 goes live, and before real payments,** the gap between the last approval and the charge must be closed.
- **Coordinator:** `docs/delivery/qa/p03-order-change-decisions-2026-12-24.md` still says "Not met" for decisions 8 and 9. Update it when this is merged.
- **CX-4:** texts in English and Arabic for `change_not_available`, `listing_stopped` and `maker_restricted`. The first must not mention the maker.
- **Whoever builds the pause and the stop of a listing** (R05.03): use `paused` only for the maker's own pause and `restricted` for every stop. Lock the listing row to change it, as `listings.ts` does. Then a stop also wins against an approval at the same moment.
- **Governance:** a typed reason and scope on a suspension, if some restrictions should permit a higher price.

## Known gaps

- **After the last approval nothing is asked again**, as described above.
- **The description is free text.** A restricted maker can still change the words of an order, for example "with 12 cupcakes", or "one layer" instead of two, at the same or a lower price, if the customer agrees. Only pieces and the agreed size are compared. The server cannot tell more food from less in words, and refusing every new description would also block less food.
- **A higher price for a product that is stopped, from a maker who is not restricted, is still possible.** This is the question for Abdulrahman above.
- **Steps can cost a restricted maker more than one change.** Two cakes for 16 become one cake, with the size left at 16, and the size is lowered to 8 in a later change: the later one must halve the price again. Changing both at once avoids it. The rule is never looser in steps.
- **A new address is refused while any product in the order is paused** (`delivery_unavailable`, reason `listing_not_found`), because the delivery check knows only products on sale. This is unchanged from P03-06.
- An older published version of a product can still be increased after the maker publishes a newer one, as in P03-06. Publishing is not a stop.
- A last approval refused for one of these reasons leaves the proposal open until its deadline.

## Next ticket can start (yes or no, and why)

Yes. P03-08 can start once this is reviewed, signed off and merged. P03-07 is already in. It must first settle the rule for a restricted maker at activation, and it must not go live before the gap above is closed.
