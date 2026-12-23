# P03-FIX-2 · Two more fixes before launch

Lane CX-2. Built by a Claude session at Ahmed Salah's direction, on branch `cx2/P03-FIX-2-launch-fixes` from `origin/main` `df9e0884` (P03-FIX-1 is already in it). Reservation `kareem-p03-fix-2-my07dmt6`. The author does not accept this work; it needs independent review.

**Label `needs-human-signoff`** (rule 6), for Abdulrahman Ibrahim: fix 2 decides when the same basket may be bought again, and migration 036 changes the rules on maker time slots.

## Done

### 1. An expired quote no longer blocks the maker's hours (`036_retired_slots.sql`, `inventory/slots.ts`, `inventory/discovery.ts`)

- When a maker saves hours that no longer include a slot, and only dead quotes name that slot, the slot is **retired**: it stays on record with its original time, and the time is free for other hours.
- A quote is dead when its inquiry has a newer quote version, or when its time has run out. A quote ends at its exact `expires_at`, as everywhere else. If in doubt (a quote with no newer version recorded), it still blocks.
- **Still blocks, as before:** a live quote, accepted or not; any slot hold or revision hold, also a released one; any order schedule; a window proposal; redelivery terms.
- A retired slot is never offered, held, quoted, sold, used for a change or brought back. Saving the old hours again makes a new slot.
- The database enforces this too. It refuses to retire a slot that is in use, refuses any change to a retired slot, and refuses any new row that names one, in all six tables that can. The check takes the row lock it needs by itself, so it also holds for a plain `UPDATE` that did not lock the slot first (review finding L2).
- Migration 036 rewrites no stored row and retires nothing by itself.
- `quotes.ts`, `checkout.ts`, `preorder.ts` and `intents.ts` needed no change. They read slots through `getSlot`, or read a slot that an order names, which cannot be retired.

### 2. A wholly refused purchase no longer blocks the next one (`orders/registration.ts`)

- A purchase is now judged **together with every revision made from it**. It is skipped only when all of that was refused: every maker in it, nothing pending or needing attention, and never an order. Payments belong to orders, so no order means no payment.
- Anything else blocks while something in it is still open, or for 30 minutes after the customer last submitted anything in it. One maker who took the order and one who refused still blocks.
- The guard also looks behind a refused purchase, so an older real purchase of the same basket still blocks.
- **Before a revision is taken** (the customer accepts new terms from one maker), the server looks at every other purchase, older or newer, of what the revision itself contains and of the basket it comes from. If one of them blocks by the rule above, the revision gets 409 `checkout_revision_not_available`, with `replacedBy` naming the purchase or revision that bought. Only the same customer's purchases are looked at.
- This closes three ways to buy the same food twice:
  - **H1, opened by the first version of this ticket:** two refusals of one basket, both then accepted.
  - **M1, already on `main`, fixed here:** a basket of A and B is refused; after 31 minutes the customer accepts A's new terms and then buys the whole basket afresh. The guard looked only at the age and makers of the first purchase.
  - **M2, already on `main`, fixed here:** a basket of A and B is refused; the customer buys A's part afresh and then accepts A's old terms. The check did not look at what the revision itself contained.
- A deliberate repeat (`repeatOf`) and what it repeats never hold each other up, nor do two repeats of one purchase. A repeat does count against purchases it is not linked to.
- One new lock per customer and market keeps such pairs apart when they arrive together. It is taken at registration, before the basket's own lock.
- Retrying the same request returns the same result, as before.

## Tests run

Local PostgreSQL 16 on this PC, synthetic data, `@sah/*` linked to this branch's own packages. The full API suite was not run; CI runs it. From `apps/api`: `npx vitest run test/<file>`.

Database files ran one at a time.

Results on the final product code, last changed in `00f1753b`:

| File | Result | Time |
|---|---|---|
| `plan03/launch-fixes-2.test.ts` (new) | 66 passed | 41 s |
| `plan03/slots.test.ts` | 16 passed | 14 s |
| `plan03/quotes.test.ts` | 51 passed | 22 s |
| `plan03/upgrade.test.ts` | 25 passed | 134 s |
| `plan03/preorder.test.ts` | 11 passed | 31 s |
| `plan03/preorder-review.test.ts` | 33 passed | 76 s |
| `plan03/amendments.test.ts` | 88 passed | 140 s |
| `npm run typecheck` (repository root, all workspaces) | exit 0 | |

**Not run again yet on the final code**, because the reviewer was using this PC. Results on the first version, `648c9abe`:

| File | Result | Time |
|---|---|---|
| `checkout.test.ts` | 146 passed | 1,091 s |
| `plan03/discovery.test.ts` | 43 passed | 141 s |
| `contracts.test.ts` | 15 passed | 146 s |

**M1 and M2, red first:** `8 failed | 37 passed` of the "buying again" cases, with two orders and two charges at maker A. The cases cover one and two makers for M1, a refusal and a refused revision for M2, both click orders and both requests together, and count orders and charges: one of each.

**H1, red first:** `8 failed | 17 passed` of the "buying again" cases. Two refusals of one basket, both then revised, gave two orders, with one maker and with two, and also when both requests arrived together. The tests now cover both click orders, one and two makers, and both at the same time, and count orders and charges: one of each. In the click order that was already blocked, `replacedBy` named the first refusal instead of the revision that bought; it now names the revision. A further case has the first refusal over 30 minutes old and the second only a few minutes.

**L2, red first:** a plain `UPDATE` retired a slot while another connection was adding a hold to it. It now waits, and is then refused.

`plan03/launch-fixes.test.ts` (P03-FIX-1) was not in the ticket's list and was not run. By mistake, two filtered runs (`launch-fixes-2` and `upgrade`) overlapped once during development; neither is a result above.

**Red first** (`launch-fixes-2`, before any product change): `29 failed | 1 passed (30)`. The failures were the missing column and migration, and 409 where a save or a sale should go through; one was a wrong request in the test itself. After the change 14 still failed. All 14 were mistakes in the tests (a wrong address, a wrong expected status, orders left open by the case before) and none needed a product change.

**Found by an existing test:** the first version treated a quote as replaced whenever its version was not the recorded current one, even when no newer version existed. `slots.test.ts` failed on this. The rule was tightened in the code and the migration; the test was not edited.

**Deliberate faults**, one at a time, each reverted:

First version: 47 in all. 45 were caught, 2 make no difference. Each group of cases also passes by itself with nothing broken, so a catch is caused by the fault.

- Hours, in the code (15): each place that must ignore a retired slot (5), the exact end of a quote, a replaced quote, a live quote, a quote with no newer version on record, a retired slot counted as a conflict, and each of the five kinds of row that keep a slot.
- Hours, in the database (19): the same five kinds of row, a live and a replaced quote, changing a retired slot, a retired slot with room, the two time rules (4 faults), and a new row naming a retired slot in each of the six tables.
- Buying again (13): refused purchases still blocking; a pending, partly accepted or unknown purchase counted as refused; orders and revisions not looked at; only the newest purchase looked at; the revision check removed, or not looking further back, or counting repeats or refused purchases; no lock per customer.
- **No difference (2):** without the unique start time, the overlap rule still refuses the same slots. Without the check for an order id on a refused maker, a database rule already forbids that row. Both checks were kept.
- The first round had flaws, corrected and run again: two catches came from a test that needed an order made by another test; five faults in the migration were not valid SQL; and three faults got through because a case was missing. Those cases were added (repeat then revision, a fresh purchase that was itself refused, a purchase with no maker on record).

After the review the rule was rewritten, and its faults were made again: 23 on the final code, all caught, plus 2 on the retirement guard (no lock, too weak a lock). They cover the judgement of a purchase with its revisions (9), the fresh purchase (1) and the check before a revision (13), including M1 and M2 themselves. Two of the 23 got through at first, because no case had an order that was still open after 30 minutes, or the second maker of a basket refused twice. Both cases were added.

**Existing tests edited**, both in `quotes.test.ts`, because the rules changed on purpose:

1. "needs repeatOf to buy the new price…" is now "buys the new price at once after a submit refused for the old one".
2. "still blocks other hours on a date that only an expired quote refers to" is now "lets the maker change the hours…". It also checks that the same change is refused while the quote is live, and that the old quote still shows its time.

New: `launch-fixes-2.test.ts` (66 cases) and two database cases in `upgrade.test.ts`.

## Contract

No endpoint, field or schema changed.

- `PUT /v1/maker/calendar` answers 200 where it answered 409 `calendar_conflicts_slot`, when only dead quotes were in the way.
- `POST /v1/checkouts` answers 201 where it answered 409 `purchase_in_progress`, when the earlier purchase was wholly refused.
- `POST /v1/checkouts` for a revision can answer the existing 409 `checkout_revision_not_available` in one more case, with one extra detail:

```
← 409 {"error":{"code":"checkout_revision_not_available","replacedBy":"<clientIntentId of the purchase or revision that bought it>",…}}
```

## Requests to other lanes

- **Whoever runs the upgrade. Old and new API servers must never run at the same time.** In this order:
  1. Pick a quiet moment and **stop every old API server**.
  2. Run migration 036. It locks the slot table and the tables that name slots for a short time. If it cannot get a lock within 5 seconds it stops and changes nothing; run it again.
  3. Start the new servers. They need the new column and fail without it.

  Why not side by side: a new server lets a refused basket be bought again, but an old one does not make the check before a revision and does not take the new lock. A customer whose requests reach both **can buy, and pay for, the same food twice**. The database does not stop that. An old server can also list a retired slot as an extra full slot, or answer 500 when it uses or changes one; there the database does prevent harm.

  Going back to old servers: stop all new ones first. Migration 036 can stay, and the column must stay once a slot has been retired. The risk of buying twice remains for customers who already hold two refusals of the same basket, because an old server accepts new terms on both.
- **Owner of `inventory/routes.ts`:** `PUT /maker/calendar` reads the clock before it waits for the calendar. Read it after. Today a quote that runs out during the wait gives one more 409, and trying again works; nothing unsafe can happen.
- **CX-4:** when `replacedBy` is present, the apps could open that purchase instead of showing a general message.

## Known gaps

- A slot that an order once used blocks its date for good, also after that order was cancelled. That is the rule in the ticket.
- A slot is retired only when the maker saves hours. Nothing cleans up in the background, and nothing needs to.
- **Two cases the rules do not decide, waiting for the founders** (both measured on this code):
  - **A bigger or different basket.** A alone is refused; the customer buys A and B together afresh; then accepts A's old terms. Now: accepted, two orders at A, as on `main`. The check compares whole contents, so a basket that only partly overlaps is not seen.
  - **A bought first.** The customer buys A, then orders A and B together, which is refused; then accepts A's new terms. Now: refused, although ordering A and B together afresh is accepted and buys A a second time.
- When a basket of A and B was refused twice, accepting one maker's terms from one refusal blocks the other refusal for both makers. The customer can still accept the second maker's terms from the first refusal.
- A refused try at new terms also restarts the 30 minutes, if something else in that purchase was bought.
- A deliberate repeat (`repeatOf`) followed by a revision of the first purchase is still allowed, as before, because the customer said they want it twice.

## Next ticket can start (yes or no, and why)

Yes, once this is independently reviewed, signed off and merged. Nothing waits on it. Another ticket that adds a migration must use 037 or later.
