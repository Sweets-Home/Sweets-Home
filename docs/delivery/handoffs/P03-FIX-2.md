# P03-FIX-2 · Two more fixes before launch

Lane CX-2. Built by a Claude session at Ahmed Salah's direction, on branch `cx2/P03-FIX-2-launch-fixes` from `origin/main` `df9e0884` (P03-FIX-1 is already in it). Reservation `kareem-p03-fix-2-my07dmt6`. The author does not accept this work; it needs independent review.

**Label `needs-human-signoff`** (rule 6), for Abdulrahman Ibrahim: fix 2 decides when the same basket may be bought again, and migration 036 changes the rules on maker time slots.

## Done

### 1. An expired quote no longer blocks the maker's hours (`036_retired_slots.sql`, `inventory/slots.ts`, `inventory/discovery.ts`)

- When a maker saves hours that no longer include a slot, and only dead quotes name that slot, the slot is **retired**: it stays on record with its original time, and the time is free for other hours.
- A quote is dead when its inquiry has a newer quote version, or when its time has run out. A quote ends at its exact `expires_at`, as everywhere else. If in doubt (a quote with no newer version recorded), it still blocks.
- **Still blocks, as before:** a live quote, accepted or not; any slot hold or revision hold, also a released one; any order schedule; a window proposal; redelivery terms.
- A retired slot is never offered, held, quoted, sold, used for a change or brought back. Saving the old hours again makes a new slot.
- The database enforces this too. It refuses to retire a slot that is in use, refuses any change to a retired slot, and refuses any new row that names one, in all six tables that can.
- Migration 036 rewrites no stored row and retires nothing by itself.
- `quotes.ts`, `checkout.ts`, `preorder.ts` and `intents.ts` needed no change. They read slots through `getSlot`, or read a slot that an order names, which cannot be retired.

### 2. A wholly refused purchase no longer blocks the next one (`orders/registration.ts`)

- An earlier purchase is skipped only when **every** maker in it was refused, and nothing in it is pending, needs attention or ever had an order. Every revision made from it must be wholly refused too. Payments belong to orders, so no order means no payment.
- Anything else still blocks. One maker who took the order and one who refused still blocks.
- The guard also looks behind a refused purchase, so an older real purchase of the same basket still blocks.
- **A second way to buy twice, closed here.** Once a refused purchase stops blocking, a customer could buy the basket again on one device and then press "accept the new terms" for the refused one on another. That revision now gets 409 `checkout_revision_not_available`, with `replacedBy` naming the purchase that took its place. It also holds for part of a basket and for a revision of a revision.
- One new lock per customer and market keeps such a pair apart when both arrive together. It is taken at registration, before the basket's own lock.
- Retrying the same request, `repeatOf`, revisions and generations otherwise behave as before.

## Tests run

Local PostgreSQL 16 on this PC, synthetic data, `@sah/*` linked to this branch's own packages. The full API suite was not run; CI runs it. From `apps/api`: `npx vitest run test/<file>`.

Database files ran one at a time. Product code is last changed in `648c9abe`; every result below is on that code.

| File | Result | Time |
|---|---|---|
| `plan03/launch-fixes-2.test.ts` (new) | 32 passed | 29 s |
| `plan03/slots.test.ts` | 16 passed | 16 s |
| `plan03/quotes.test.ts` | 51 passed | 22 s |
| `plan03/upgrade.test.ts` | 24 passed | 61 s |
| `plan03/preorder.test.ts` | 11 passed | 15 s |
| `plan03/preorder-review.test.ts` | 33 passed | 33 s |
| `plan03/amendments.test.ts` | 88 passed | 51 s |
| `plan03/discovery.test.ts` | 43 passed | 141 s |
| `checkout.test.ts` | 146 passed | 1,091 s |
| `contracts.test.ts` | 15 passed | 146 s |
| `npm run typecheck` (repository root, all workspaces) | exit 0 | |

`plan03/launch-fixes.test.ts` (P03-FIX-1) was not in the ticket's list and was not run. By mistake, two filtered runs (`launch-fixes-2` and `upgrade`) overlapped once during development; neither is a result above.

**Red first** (`launch-fixes-2`, before any product change): `29 failed | 1 passed (30)`. The failures were the missing column and migration, and 409 where a save or a sale should go through; one was a wrong request in the test itself. After the change 14 still failed. All 14 were mistakes in the tests (a wrong address, a wrong expected status, orders left open by the case before) and none needed a product change.

**Found by an existing test:** the first version treated a quote as replaced whenever its version was not the recorded current one, even when no newer version existed. `slots.test.ts` failed on this. The rule was tightened in the code and the migration; the test was not edited.

**Deliberate faults**, one at a time, each reverted:

47 in all. 45 were caught, 2 make no difference. Each group of cases also passes by itself with nothing broken, so a catch is caused by the fault.

- Hours, in the code (15): each place that must ignore a retired slot (5), the exact end of a quote, a replaced quote, a live quote, a quote with no newer version on record, a retired slot counted as a conflict, and each of the five kinds of row that keep a slot.
- Hours, in the database (19): the same five kinds of row, a live and a replaced quote, changing a retired slot, a retired slot with room, the two time rules (4 faults), and a new row naming a retired slot in each of the six tables.
- Buying again (13): refused purchases still blocking; a pending, partly accepted or unknown purchase counted as refused; orders and revisions not looked at; only the newest purchase looked at; the revision check removed, or not looking further back, or counting repeats or refused purchases; no lock per customer.
- **No difference (2):** without the unique start time, the overlap rule still refuses the same slots. Without the check for an order id on a refused maker, a database rule already forbids that row. Both checks were kept.
- The first round had flaws, corrected and run again: two catches came from a test that needed an order made by another test; five faults in the migration were not valid SQL; and three faults got through because a case was missing. Those cases were added (repeat then revision, a fresh purchase that was itself refused, a purchase with no maker on record).

**Existing tests edited**, both in `quotes.test.ts`, because the rules changed on purpose:

1. "needs repeatOf to buy the new price…" is now "buys the new price at once after a submit refused for the old one".
2. "still blocks other hours on a date that only an expired quote refers to" is now "lets the maker change the hours…". It also checks that the same change is refused while the quote is live, and that the old quote still shows its time.

New: `launch-fixes-2.test.ts` (32 cases; the last two were added after the code and seen failing under deliberate faults) and one database case in `upgrade.test.ts`.

## Contract

No endpoint, field or schema changed.

- `PUT /v1/maker/calendar` answers 200 where it answered 409 `calendar_conflicts_slot`, when only dead quotes were in the way.
- `POST /v1/checkouts` answers 201 where it answered 409 `purchase_in_progress`, when the earlier purchase was wholly refused.
- `POST /v1/checkouts` for a revision can answer the existing 409 `checkout_revision_not_available` in one more case, with one extra detail:

```
← 409 {"error":{"code":"checkout_revision_not_available","replacedBy":"<clientIntentId of the newer purchase>",…}}
```

## Requests to other lanes

- **Whoever runs the upgrade**, in this order:
  1. Pick a quiet moment. Migration 036 locks the slot table and the tables that name slots for a short time. If it cannot get a lock within 5 seconds it stops and changes nothing; run it again.
  2. Run migration 036 **before** starting any new server. New servers need the new column and fail without it. Old servers keep working after it.
  3. Replace all old servers soon after. Once a new server has retired a slot, an old one can still list it as an extra full slot, or answer 500 when it tries to use or change it. The database stops any harm.
  4. Going back to old servers is possible with 036 in place, with the same limits. Do not remove the column once a slot has been retired.
- **Owner of `inventory/routes.ts`:** `PUT /maker/calendar` reads the clock before it waits for the calendar. Read it after. Today a quote that runs out during the wait gives one more 409, and trying again works; nothing unsafe can happen.
- **CX-4:** when `replacedBy` is present, the apps could open that purchase instead of showing a general message.

## Known gaps

- A slot that an order once used blocks its date for good, also after that order was cancelled. That is the rule in the ticket.
- A slot is retired only when the maker saves hours. Nothing cleans up in the background, and nothing needs to.
- A revision is refused if the basket was bought afresh and that purchase is still open or under 30 minutes old, however long ago the refused one was. In the case where the fresh purchase came more than 30 minutes after the refused one, the old code allowed the revision. This is the safe direction.
- A deliberate repeat (`repeatOf`) followed by a revision of the first purchase is still allowed, as before, because the customer said they want it twice.

## Next ticket can start (yes or no, and why)

Yes, once this is independently reviewed, signed off and merged. Nothing waits on it. Another ticket that adds a migration must use 037 or later.
