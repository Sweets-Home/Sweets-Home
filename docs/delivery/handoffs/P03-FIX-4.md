# P03-FIX-4 · What a restricted maker or a stopped product still allows on an order

Lane CX-2. Built by a Claude session acting as Kareem, at Ahmed Salah's direction, on branch `cx2/P03-FIX-4-change-restrictions` from `origin/main` `e519a9b7`, then moved onto `4c341077` when P03-07 (#278) was merged. Reservation `kareem-p03-fix-4`. The author does not accept this work; it needs independent review by QA (Lina) and security (Nabil).

**Label `needs-human-signoff`** (rule 6), for Abdulrahman Ibrahim: this decides who may raise the price of a paid order.

It applies his decisions 8 and 9 of 2026-12-24. They replace points 8 and 9 in the P03-06 handoff.

## Done

### 1. A suspended maker cannot raise what an order costs (decision 8)

While the maker is restricted, a change is refused if the **total rises** or the **delivery fee rises**.

- **Why all of them.** Only a suspension by both founders restricts a maker (`identity/governance/targets.ts`). Its reason is free text and it has no scope, so no restriction can say that it permits a higher price. The text is not interpreted. **To allow some, a suspension needs a typed reason and a scope** (at least: fulfilment allowed, financial changes allowed). `mayRaiseOrderPrice` in `catalog/readiness.ts` is the one place that would read them.
- **Why the delivery fee too.** The maker pays no commission on delivery. Example: the cake goes from 20.00 to 19.00 and delivery from 5.00 to 6.06. The customer pays 26.20 as before, but the maker receives more. This part goes further than the brief's "raises the total".
- **Still possible:** a lower price or delivery fee, less food, one product less, the same total split over the products another way, and a new allergen warning.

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
| Maker restricted, higher price | `maker_restricted` | `change_not_available` |
| Maker restricted or market paused, more food or a new address | `maker_unavailable`, as before | `change_not_available` (was `maker_unavailable`) |
| Product stopped | `listing_stopped`, with `listingId` | `change_not_available` |

The customer's answer is the same, word for word, in all these cases: `{ "code": "change_not_available", "status": "confirmed" }`. A refusal sends no notification and changes nothing the customer can read.

## For Abdulrahman Ibrahim to confirm

1. Every restriction refuses a higher price until a suspension has a typed reason and scope.
2. A higher delivery fee is refused too, even when the total stays the same or falls.
3. More food for the same or less money, and a larger agreed size, follow decision 9 like any other increase.
4. `archived` is not a voluntary pause.
5. The customer is told only that the change is not available.

## Tests run

PostgreSQL 16, synthetic data and the fake payment provider, one database test file at a time, `@sah/*` linked to this worktree's own packages. All on the final code (checksum the same before and after). From `apps/api`: `npx vitest run test/<file>.test.ts`.

| File | Result |
|---|---|
| `plan03/change-restrictions` (new) | 41 passed |
| `plan03/amendments` | 88 passed |
| `plan03/settlement` (P03-07) | 146 passed |
| `plan03/quotes` | 51 passed |
| `plan03/launch-fixes` | 15 passed |
| `plan03/upgrade` | 25 passed |
| `checkout` | 146 passed |
| `identity` | 14 passed |
| `catalog` | 24 passed |
| `platform/governance/governance` | 15 passed |
| root `npm run typecheck` | exit 0 |

- **Failing first:** the new file on the old code: 29 failed, 12 passed. The 12 are for what must stay as it was, mostly what is still allowed. One failure was partly the test's own: its cancel call used an order that cannot be cancelled that way. That test, for queueing without a deadlock, therefore never showed a fault on the old code.
- **Deliberate faults:** 26 one-line faults, one at a time, each run against the cases meant for it. All were caught. They cover: total and delivery fee; a restriction that permits; each listing state allowed or refused; pieces and size not counted; less counted as more; either step not asking; maker or listing not locked; and the reason shown to the customer, or hidden from the maker.
- **Races** run on real connections: a suspension through the founders' own route against the last approval, in both orders, for a higher price and for more food; a suspension against a proposal; a product stop against both steps; and an approval, a listing edit, a suspension and a cancellation queued together.
- **With P03-07.** It was merged while this was being tested, so everything in the table ran again on it, with its own `settlement` suite. The move had no conflicts. One new case changed: the smallest higher price is now 50 cents, because P03-07 refuses less (`increase_below_minimum`). "Failing first" and the deliberate faults ran on the earlier base `e519a9b7`; the product code of this ticket did not change after them.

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
  - Before each extra payment is created (`advanceSettlement` and `payDifference` in `payments/revision-settlement.ts`), ask the same questions again under the maker's lock. If the answer is no, end the change as `failed`, charge nothing, release the extras, and keep the original order.
  - Tell the customer only that the change ended. The maker may see the reason.
  - A payment that was already sent is not interrupted. Its result decides. **Whether money that arrives after a suspension is kept or returned is a question for the founders.**
  - A reduction still goes back to the customer. Lower prices are never blocked.
  - This needs the questions exported from `orders/amendments.ts`; they are private to it now.
- **P03-08:** nothing new. It activates what was settled.
- **Coordinator:** `docs/delivery/qa/p03-order-change-decisions-2026-12-24.md` still says "Not met" for decisions 8 and 9. Update it when this is merged.
- **CX-4:** texts in English and Arabic for `change_not_available`, `listing_stopped` and `maker_restricted`. The first must not mention the maker.
- **Whoever builds the pause and the stop of a listing** (R05.03): use `paused` only for the maker's own pause and `restricted` for every stop. Lock the listing row to change it, as `listings.ts` does. Then a stop also wins against an approval at the same moment.
- **Governance:** a typed reason and scope on a suspension, if some restrictions should permit a higher price.

## Known gaps

- **After the last approval nothing is asked again**, as described above.
- **The description is free text.** A restricted maker can still change the words of an order, for example "with 12 cupcakes", at the same or a lower price, if the customer agrees. The server cannot tell more food from less in words, and refusing every new description would also block less food.
- **A higher price for a product that is stopped, from a maker who is not restricted, is still possible.** Decision 9 is about more of a product and decision 8 about the maker. Neither names this case.
- **A new address is refused while any product in the order is paused** (`delivery_unavailable`, reason `listing_not_found`), because the delivery check knows only products on sale. This is unchanged from P03-06.
- An older published version of a product can still be increased after the maker publishes a newer one, as in P03-06. Publishing is not a stop.
- A last approval refused for one of these reasons leaves the proposal open until its deadline.

## Next ticket can start (yes or no, and why)

Yes. P03-08 can start once this is reviewed, signed off and merged. P03-07 is already in.
