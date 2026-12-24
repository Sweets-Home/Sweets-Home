# P03-FIX-2 · Two more fixes before launch

Lane CX-2. Built by a Claude session at Ahmed Salah's direction, on branch `cx2/P03-FIX-2-launch-fixes` from `origin/main` `df9e0884` (P03-FIX-1 is already in it). Reservation `kareem-p03-fix-2-my0c039v`. The author does not accept this work; it needs independent review.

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
- **Before a revision is taken** (the customer accepts new terms from one maker), the server looks at the same customer's other purchases, older or newer, that are still in progress by the rule above. If one of them already bought the same, or still may, the revision gets 409 `checkout_revision_not_available`, with `replacedBy` naming the purchase or revision that bought. "The same" means either of these:
  - **The same food from that maker**, in any basket. Ahmed Salah decided this on 2026-12-23, **for Abdulrahman Ibrahim to confirm**. That maker's part of the other purchase holds everything the revision holds: the same products, variants and slot, and at least that quantity. More of it, other items and other makers make no difference. If that maker refused its part there, the food was not bought and the old terms still work.
  - **The same basket** as the one the revision comes from, whichever of its makers sold.
- A fresh purchase of a different basket is still allowed, also straight after old terms were accepted.
- Together this closes four ways to buy the same food twice:
  - **H1, opened by the first version of this ticket:** two refusals of one basket, both then accepted.
  - **M1, already on `main`, fixed here:** a basket of A and B is refused; after 31 minutes the customer accepts A's new terms and then buys the whole basket afresh. The guard looked only at the age and makers of the first purchase.
  - **M2, already on `main`, fixed here:** a basket of A and B is refused; the customer buys A's part afresh and then accepts A's old terms. The check did not look at what the revision itself contained.
  - **A bigger basket, already on `main`, fixed here:** A's cake is refused; the customer buys the same cake from A together with something else and then accepts A's old terms.
- **One wish, one order.** A wholly refused purchase and everything the customer does from it (accepting new terms, `repeatOf`, buying the same basket afresh) is one wish, and only one of that becomes an order. To get a second one on purpose, the customer repeats the purchase that **went through**. Ahmed Salah decided the first of these cases on 2026-12-23; the coordinator applied his decisions to the remaining ones. **All of it is for Abdulrahman Ibrahim to confirm.**
  - `repeatOf` naming a wholly refused purchase now gets 409 `purchase_in_progress` when the same was already bought, or still may be, by the same "in progress" and 30-minute rule. That covers two repeats of one refused purchase, a fresh purchase and then a repeat, and new terms accepted and then a repeat. In each case also when both arrive together. With several makers, one maker's whole part being bought is enough.
  - The other way round, the refused purchase's new terms get 409 `checkout_revision_not_available` once a repeat of it was bought.
  - If the repeat was refused too, trying again works, by its terms, the older terms or another repeat, until one goes through.
  - Found while building this and blocked too: the same food bought in a **bigger basket**, and then a repeat of the refused smaller one.
  - A repeat of a purchase that went through, also in part, still makes a second order. If that repeat is refused, its new terms can be accepted, once. Whether a repeat of the same basket is deliberate depends only on whether the purchase it names went through itself, not on what was bought from its terms later.
  - **A repeat with another basket is deliberate only for the makers whose food the named purchase bought (M3, found by Nabil).** A and B are refused, A's terms are accepted, and the whole basket is sent again as a repeat of that acceptance: A is bought a second time on purpose, B for the first time. B's old terms are then refused, with `replacedBy` naming the repeat. The other way round, if B's terms were accepted first, the repeat gets 409 `purchase_in_progress` naming that acceptance. Also when both arrive together. If the repeat was refused too, B can be bought once, by either terms or by another repeat.
  - **If exactly that basket was bought since, a repeat of another purchase with it is refused (L4, found by Nabil)**, with 409 `purchase_in_progress` naming the purchase of that basket. The same if only the rest of it was bought since, by itself.
- **The server leaves nobody stuck** (the apps still have to offer it, see the request to CX-4). A 409 `purchase_in_progress` names a purchase that went through, and repeating **that one** with the same basket works at once, also when its order was declined or cancelled.
  - So that the customer is not sent from one purchase to the next, every such answer for one basket names the same purchase: the newest with exactly that basket (or what was bought from its terms), else the newest that bought food in it. If A's and B's terms were both accepted, that is the later of the two, and repeating it buys both again. That is on purpose, because the customer was told of it.
  - A fresh purchase that is held back by accepted terms is told the acceptance, not the refused purchase before it.
  - A purchase can be repeated with another basket if it bought one maker's whole part of that basket and the customer has tried exactly that basket before. Otherwise `checkout_repeat_mismatch` stays as it was.
- **Speed (H2, found by Nabil).** Up to `6022bd1c` the checks walked a customer's whole chain of refused repeats or revisions again for every purchase in it. One customer could make a request take many seconds and keep the database connections busy for everyone. Now the purchases in progress, what they revise or repeat, and the revisions of those are read once, in one query, and judged in one pass (`history` in `registration.ts`). A purchase revises or repeats at most one other, so whether two belong together is decided by where their links lead. The check of a **fresh** purchase had the same flaw and uses the same reading now.
- **A time limit.** No statement of a registration may take longer than 3 seconds, waiting for a lock included. If one does, the answer is 503 `checkout_busy`: nothing is registered, so nothing can be bought, and the same request can be sent again.
- One new lock per customer and market keeps such pairs apart when they arrive together. It is taken at registration, before the basket's own lock.
- Retrying the same request returns the same result, as before.

## Tests run

Local PostgreSQL 16 on this PC, synthetic data, `@sah/*` linked to this branch's own packages. The full API suite was not run; CI runs it. From `apps/api`: `npx vitest run test/<file>`.

Database files ran one at a time.

Results on the final code, `30254a3f`:

| File | Result | Time |
|---|---|---|
| `plan03/launch-fixes-2.test.ts` (new) | 160 passed | 345 s |
| `plan03/launch-fixes.test.ts` | 15 passed | 116 s |
| `plan03/quotes.test.ts` | 51 passed | 51 s |
| `plan03/preorder.test.ts` | 11 passed | 31 s |
| `plan03/preorder-review.test.ts` | 33 passed | 77 s |
| `plan03/amendments.test.ts` | 88 passed | 141 s |
| `contracts.test.ts` | 15 passed | 133 s |
| `checkout.test.ts` | 145 passed, **1 failed**, see below | 1,101 s |
| `npm run typecheck` (repository root, all workspaces) | exit 0 | |

**Not run again:** after `06281174` only `registration.ts` and `launch-fixes-2.test.ts` changed. These four do not touch that code, and passed there: `plan03/slots.test.ts` (16), `plan03/upgrade.test.ts` (25), `plan05/upgrade.test.ts` (17), `plan03/discovery.test.ts` (43).

**M3 and L4, red first:** `24 failed | 132 passed (156)`. In 20 of the 24 new cases the server sold or named the wrong thing. The other 4 failed on a mistake in the test itself, corrected. They cover A and B in both roles, both click orders, both requests together, repeats refused wholly and in part, orders open, declined and cancelled, and count orders per maker and charges. They include the gap Lina found: when two revisions of one purchase both bought, the 409 names the later one.

**Repeats, red first:** the new cases gave a second order for two repeats, for a fresh purchase and then a repeat, and for accepted terms and then a repeat, with one maker and with two, also when both arrived together.

**Random histories:** a temporary test sent random mixes of fresh purchases, acceptances and repeats, singly and in pairs at the same moment, for one and two makers. On `06281174`, in 331 histories with 3,480 requests, no maker sold twice, nobody was refused while nothing had been bought or was undecided, and repeating the named purchase worked every time. With the new check taken out, it found 21 double orders in 90 histories. It never repeated a purchase that had sold only a part, so it missed M3. A new one does, and after every 409 `purchase_in_progress` it also tries the repeat of the named purchase: in 200 histories with 1,000 requests, 230 tries all worked and no maker sold more than was asked for. (One line that chooses between two repeatable purchases to name was simplified after that; the test file covers it.) On `eaed8551` the same test found M3 twice in 35 histories. Neither is in the repository.

**H2, red first:** all four new cases failed. After 300 chained repeats one acceptance took 35 seconds in the test; after 300 chained revisions a fresh purchase took 63 seconds; another customer waited 11 seconds behind 30 copies; and there was no time limit. Measured with the fix, on this PC, with the API's real pool of 10 connections:

| Refused chain | Accepting terms | A fresh purchase | A repeat | 30 copies together | Another customer's order list meanwhile |
|---|---|---|---|---|---|
| none | 0.02 s | 0.02 s | 0.02 s | 0.4 s | 0.1 s |
| 300 repeats | 0.04 s | 0.03 s | 0.03 to 0.05 s | 0.4 s | 0.07 s |
| 300 revisions | 0.04 s | 0.03 s | 0.03 to 0.04 s | 0.4 s | 0.09 s |
| 2,100 repeats | 0.10 s | 0.09 to 0.13 s | 0.10 to 0.12 s | 0.5 s | 0.2 s |
| 2,100 revisions | 0.10 to 0.12 s | 0.10 s | 0.10 s | 0.5 s | 0.2 s |

Every one of the 30 copies got the same single order. None got the 503 here, but that depends on the machine: in Lina's run on a chain of 2,000 revisions, 4 of the 30 did, without harm. The tests allow 5 seconds, so a slow machine does not fail them.

The table is from `06281174`. The check maker by maker made no measurable difference: measured one after the other on a slower day, the old and the new code took 0.38 to 0.50 s and 0.40 to 0.53 s with a chain of 2,100, and both 0.09 to 0.16 s with 300.

**Same answers after the H2 rewrite:** before the rule for repeats was added, a temporary test compared the old and the new checks on random histories, with chains, mixed results, orders and equal times: 3,082 questions, 2,470 of them answered with "blocked", and no difference.

**The one failure: a tight time limit in `checkout.test.ts`.** "answers a busy maker with a bounded 202…" must finish in under 2,500 ms. In the last full run it took exactly 2,500. The other 145 passed. It is not caused by this ticket: run by itself afterwards, in turns, it missed the limit in 3 of 6 runs here (up to 2,640 ms) and in 4 of 6 with the `registration.ts` of the base (up to 2,606 ms). This PC was slower that day; Lina measured 2 in 24 here and 3 in 24 on the base. It may fail now and then in CI. The test was not changed.

**The same food in another basket, red first:** the old terms were taken and gave a second order in all of these: another maker added, an extra item added, more of it, both requests at once, an undecided maker, and a purchase made by accepting new terms. The tests count orders and charges and also cover: the maker refusing inside the bigger basket, only the other maker accepted, over 30 minutes and still open, another customer, less of it, one of two items, another day, another variant, and a deliberate repeat of a bigger basket.

**Repeat of a refused purchase, red first:** `11 failed | 52 passed`. Ten showed the second order that the decision forbids, with one maker and with two. One was a wrong expectation in a new test, corrected. The cases cover both click orders, both requests at once in either order, a repeat that was refused too, and count orders and charges.

**M1 and M2, red first:** `8 failed | 37 passed` of the "buying again" cases, with two orders and two charges at maker A. The cases cover one and two makers for M1, a refusal and a refused revision for M2, both click orders and both requests together, and count orders and charges: one of each.

**H1, red first:** `8 failed | 17 passed` of the "buying again" cases. Two refusals of one basket, both then revised, gave two orders, with one maker and with two, and also when both requests arrived together. The tests now cover both click orders, one and two makers, and both at the same time, and count orders and charges: one of each. In the click order that was already blocked, `replacedBy` named the first refusal instead of the revision that bought; it now names the revision. A further case has the first refusal over 30 minutes old and the second only a few minutes.

**L2, red first:** a plain `UPDATE` retired a slot while another connection was adding a hold to it. It now waits, and is then refused.

By mistake, two filtered runs (`launch-fixes-2` and `upgrade`) overlapped once during development; neither is a result above.

**Red first** (`launch-fixes-2`, before any product change): `29 failed | 1 passed (30)`. The failures were the missing column and migration, and 409 where a save or a sale should go through; one was a wrong request in the test itself. After the change 14 still failed. All 14 were mistakes in the tests (a wrong address, a wrong expected status, orders left open by the case before) and none needed a product change.

**Found by an existing test:** the first version treated a quote as replaced whenever its version was not the recorded current one, even when no newer version existed. `slots.test.ts` failed on this. The rule was tightened in the code and the migration; the test was not edited.

**Deliberate faults**, one at a time, each reverted:

First version: 47 in all. 45 were caught, 2 make no difference. Each group of cases also passes by itself with nothing broken, so a catch is caused by the fault.

- Hours, in the code (15): each place that must ignore a retired slot (5), the exact end of a quote, a replaced quote, a live quote, a quote with no newer version on record, a retired slot counted as a conflict, and each of the five kinds of row that keep a slot.
- Hours, in the database (19): the same five kinds of row, a live and a replaced quote, changing a retired slot, a retired slot with room, the two time rules (4 faults), and a new row naming a retired slot in each of the six tables.
- Buying again (13): refused purchases still blocking; a pending, partly accepted or unknown purchase counted as refused; orders and revisions not looked at; only the newest purchase looked at; the revision check removed, or not looking further back, or counting repeats or refused purchases; no lock per customer.
- **No difference (2):** without the unique start time, the overlap rule still refuses the same slots. Without the check for an order id on a refused maker, a database rule already forbids that row. Both checks were kept.
- The first round had flaws, corrected and run again: two catches came from a test that needed an order made by another test; five faults in the migration were not valid SQL; and three faults got through because a case was missing. Those cases were added (repeat then revision, a fresh purchase that was itself refused, a purchase with no maker on record).

For H2, the rule for repeats, and M3 and L4 the checks were written anew, so their faults were made anew too: 74. 73 are caught and 1 makes no difference.

- What one purchase counts as (12), including open orders, undecided purchases and other customers.
- A purchase judged with its revisions (5) and the fresh purchase (5).
- One wish (15), including Lina's case: A and B ordered, only A sells, it is repeated on purpose, and B's terms from the first purchase can still be accepted.
- A repeat with another basket, judged maker by maker (7), and which repeats are checked or allowed at all (8).
- Which purchase the 409 names, and that this one can be repeated (9); the later of two revisions (1).
- The check before a revision, and its lock (2); the comparison of food (9); the answer when time runs out (1).
- Those that got through at first are caught by cases added for them. In the last round there were four. Three showed two missing cases: the rest is still open while what is repeated was finished long ago, and only the same part was bought since. The fourth showed a condition that was not needed; it was taken out.
- **No difference (1):** reading all the customer's purchases instead of those in progress. It is only slower.
- 56 of these were run on the code with M3 and L4. The other 18 (what one purchase counts as, its revisions, the time limit) change lines that M3 and L4 did not touch, and were run before.

Earlier, on migration 036 (3): no lock timeout, and the retirement guard with no lock or too weak a lock. All caught, and the migration has not changed since.

**Existing tests edited.** Two in `quotes.test.ts`, because the rules changed on purpose, and two that migration 036 broke (found by Lina; I had not run them):

1. "needs repeatOf to buy the new price…" is now "buys the new price at once after a submit refused for the old one".
2. "still blocks other hours on a date that only an expired quote refers to" is now "lets the maker change the hours…". It also checks that the same change is refused while the quote is live, and that the old quote still shows its time.
3. `plan03/launch-fixes.test.ts`, "are cleaned without a trigger in the way…": it ran 035 and everything after it, and 036 adds triggers. It now runs 035 alone and still proves that 035 changes no trigger. That 035 is applied by the migration runner is still checked by the case before it.
4. `plan05/upgrade.test.ts`, "keeps completed, refunded and settled orders…": it now expects exactly one more change to the old tables, the new empty `retired_at` column on `capacity_slots`, stated the same way as P03-03's change. Every other column and row must still be the same. **This is the test of Abdulrahman Ibrahim's side**, so please look at this edit.

New: `launch-fixes-2.test.ts` (160 cases) and two database cases in `upgrade.test.ts`.

## Contract

No endpoint, field or schema changed.

- `PUT /v1/maker/calendar` answers 200 where it answered 409 `calendar_conflicts_slot`, when only dead quotes were in the way.
- `POST /v1/checkouts` answers 201 where it answered 409 `purchase_in_progress`, when the earlier purchase was wholly refused.
- `POST /v1/checkouts` for a revision can answer the existing 409 `checkout_revision_not_available` when the customer already bought the same, with one extra detail:

```
← 409 {"error":{"code":"checkout_revision_not_available","replacedBy":"<clientIntentId of the purchase or revision that bought it>",…}}
```

- `POST /v1/checkouts` with `repeatOf` naming a wholly refused purchase, or one of another basket, can answer the existing 409 `purchase_in_progress`, with `purchase` and `differs` as in the contract. `purchase` is what went through and can be repeated. It can have another basket than the request.
- The same 409 for a fresh purchase names the acceptance instead of the refused purchase when only the acceptance bought.
- `POST /v1/checkouts` can answer the new 503 `checkout_busy`. Nothing was registered; send the same request, with the same `clientIntentId`, again.

## Requests to other lanes

- **Whoever runs the upgrade. Old and new API servers must never run at the same time.** In this order:
  1. Pick a quiet moment and **stop every old API server**.
  2. Run migration 036. It locks the slot table and the tables that name slots for a short time. It waits at most 5 seconds **for each lock**, not in total: Lina measured 7.3 seconds for one run. If any lock does not come in time, it stops and changes nothing; run it again.
  3. Start the new servers. They need the new column and fail without it.

  Why not side by side: a new server lets a refused basket be bought again, but an old one does not make the check before a revision and does not take the new lock. A customer whose requests reach both **can buy, and pay for, the same food twice**. The database does not stop that. An old server can also list a retired slot as an extra full slot, or answer 500 when it uses or changes one; there the database does prevent harm.

  Going back to old servers: stop all new ones first. Migration 036 can stay, and the column must stay once a slot has been retired. The risk of buying twice remains for customers who already hold two refusals of the same basket, because an old server accepts new terms on both.
- **Owner of `inventory/routes.ts`:** `PUT /maker/calendar` reads the clock before it waits for the calendar. Read it after. Today a quote that runs out during the wait gives one more 409, and trying again works; nothing unsafe can happen.
- **Owner of the checkout tables (a follow-up, already on `main`):** `checkout_children` has no index that finds the makers of a purchase by `session_id` alone. The one that exists leaves out rows without a maker, so `intentView` and others read the whole table each time. This grows with every purchase on the platform. An index on `checkout_children (session_id)` would fix it. The new check avoids the problem.
- **CX-4, a dead end to fix before launch,** in `matchesClaim` in `packages/contracts/src/checkout-binding.ts` (read, not run). On a 409 `purchase_in_progress` the apps offer "send a new request" only when the named purchase has the same basket as the cart. Otherwise they show only the general message. **The app should offer a repeat of the named purchase**; the server accepts it at once. This makes the apps worse to use than on `main`, where the refused purchase was named and the button worked.
  - The common case: A and B refused, A's terms accepted, and then the whole basket sent again.
  - The worst case: the same, and A's order was then declined or cancelled. The customer holds nothing and sees only the general message.
  - Also when the named purchase is a bigger basket, and when it is an acceptance of the same basket whose terms have changed again. By reading, a fresh purchase already hits the last one on `main`.
  - Until it is fixed the customer can accept B's terms, change the basket, or wait. The wait ends 30 minutes after the last submission, or when the maker answers if that is later. Lina confirmed that buying works after 31 minutes with an accepted order.
- **CX-4:** when `replacedBy` is present, the apps could open that purchase instead of showing a general message. And 503 `checkout_busy` needs a text that says to try again; it must keep the same `clientIntentId`.

## Known gaps

- A slot that an order once used blocks its date for good, also after that order was cancelled. That is the rule in the ticket.
- A slot is retired only when the maker saves hours. Nothing cleans up in the background, and nothing needs to.
- **Only a part of the same food does not block** (decided 2026-12-23): fewer of the same cake, or one of two items. The old terms are then accepted and the overlapping part is bought twice. The same holds for a repeat.
- **A dated order for another day or slot is other food**, as everywhere in checkout. A cake for Tuesday does not block the old terms for the same cake on Wednesday.
- **A bought first** (decided 2026-12-23: stays blocked). The customer buys A, then orders A and B together, which is refused; A's new terms are then refused too. Ordering A and B together afresh is accepted and buys A a second time.
- What a purchase bought is judged by what was ordered, not by later changes to the order.
- When a basket of A and B was refused twice, accepting one maker's terms from one refusal blocks the other refusal for both makers. The customer can still accept the second maker's terms from the first refusal.
- A refused try at new terms also restarts the 30 minutes, if something else in that purchase was bought.
- **A purchase that went through can be repeated more than once.** Each `repeatOf` naming it is taken as a wish for one more, so two devices that both choose "send again" make two more orders. Only the same request sent twice is recognised. With another basket the second one is stopped, because that basket was then bought already.

## Next ticket can start (yes or no, and why)

Yes, once this is independently reviewed, signed off and merged. Nothing waits on it. Another ticket that adds a migration must use 037 or later.
