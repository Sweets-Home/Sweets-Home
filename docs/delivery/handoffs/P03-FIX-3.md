# P03-FIX-3 · A refused repeat and its retry give one order, and an index on checkout

Lane CX-2. Built by a Claude session acting as Kareem, at Ahmed Salah's direction, on branch `cx2/P03-FIX-3-server-fixes` from `origin/main` `f8cd2acf` (P03-FIX-2). Reservation `kareem-p03-fix-3-my1iqvyj`. The author does not accept this work; it needs independent review.

**Label `needs-human-signoff`** (rule 6), for Abdulrahman Ibrahim: this decides when a customer can buy the same basket once more, and migration 038 locks a checkout table for a short time.

## Done

### 1. A refused repeat no longer stays open after a successful retry (`orders/registration.ts`)

Example: a customer buys a cake from maker A. They repeat it on purpose, but A's price changed, so that repeat is refused. They try again, and the second cake is ordered. An old screen still shows the refused repeat and accepts its new price. **Before: a third cake. Now: 409 `checkout_revision_not_available`, and `replacedBy` names the second order.**

The rule, from "one wish, one order":

- **One more order is one wish until it is bought.** A repeat of something that went through joins the refused repeat before it, if nothing has come of that yet. Only one of them becomes an order, whichever way: by either one's terms, by a repeat of the purchase, or by a repeat of the refused repeat.
- **Once something was bought, the next repeat is a new wish.** So a purchase can still be repeated on purpose, more than once. A repeat that is refused after another one went through can still be accepted, once.
- **The other click order.** The old terms are accepted first and the first purchase is then repeated again: 409 `purchase_in_progress`, naming what was bought from the terms. The same if the refused repeat was itself repeated. **To buy one more, the customer repeats the purchase that the answer names; that works at once.**
- It does not matter which purchase in the line the retry names. After two orders, a refusal names the newer one, so a retry often repeats that one.
- Buying the basket afresh after the refused repeat counts as the retry too. That is possible only when the first purchase was finished over 30 minutes ago.
- **With several makers** the rule holds for each maker's food. A and B are refused, the retry buys only A: A's old terms are refused, B's still work.
- The order in which the server took the purchases decides, not the clock. Two servers whose clocks differ by a second or two cannot turn it round for the same basket.

What Ahmed Salah's rule covers without a new question, **for Abdulrahman Ibrahim to confirm**: "accept the terms, then repeat the first purchase again" is refused once, as described above. On `main` it made a third order.

The history is still one query, judged in one pass, with the 3-second limit and 503 `checkout_busy`. The query reads one more column, the number of the purchase within its basket.

### 2. An index for the makers of a purchase (`038_checkout_children_session.sql`)

`checkout_children (session_id)`, for all rows. Before, looking up one purchase read the whole table, which grows with every purchase on the platform. The query plan in the test shows a scan of the whole table before, and the index after, for three reads: the one that shows a purchase, the one that decides whether it is finished, and the one in the history check.

- **What it locks.** While the index is built, purchases can be read, but none can be registered or decided. The migration waits at most 5 seconds for running purchases to finish. If they do not, it stops, changes nothing and can be run again. The 5 seconds limit the wait, not the building: on a large table building takes longer, and purchases wait for it. A registration that waits over 3 seconds answers 503 `checkout_busy`. There is no real data yet, so this will be quick.
- It works without migration 037 (P03-07) and after it; both were run. It uses nothing from 037, so the other order should work too, but that was not run.
- Servers from before it keep working beside it.

### 3. The untested condition is removed (`repeatInstead`)

`standing !== repeated.id` could not change an answer. It mattered only if the purchase named for a basket has another basket itself. That is always an accepted revision, and a revision sells exactly the items, amount, day and variant that its maker was asked for, only with new terms. So the other half of the condition is always true then. The code says so in a comment.

## Tests run

PostgreSQL 16, synthetic data and the fake payment provider, one database test file at a time, on the final product code (checksum checked before and after). Command, from `apps/api`: `npx vitest run test/<file>.test.ts`.

| File | Result |
|---|---|
| `plan03/launch-fixes-3` (new) | 59 passed |
| `plan03/launch-fixes-2` (not edited) | 160 passed |
| `plan03/launch-fixes` | 15 passed |
| `plan03/quotes` | 51 passed |
| `plan03/preorder` | 11 passed |
| `plan03/preorder-review` | 33 passed |
| `plan03/amendments` | 88 passed |
| `checkout` | 146 passed; the "bounded 202" timing case did not miss |
| `contracts` | 15 passed |
| `plan03/upgrade` (not edited) | 25 passed |
| `plan05/upgrade` (not edited) | 17 passed |
| root `npm run typecheck` | exit 0 |

- After this list ran, one case was added to `launch-fixes-3` ("is the same wish for the maker who refused, however often…"). No product code changed. That file and the API type check (`npx tsc -p tsconfig.json --noEmit`, exit 0) were run again; the other files were not.
- **The new file on the old code** (`registration.ts` from `f8cd2acf`): 48 failed, all on an assertion, and 11 passed (cases for what must stay as it was, and the two for the migration, which was present).
- **Tests that came after the code.** The first version of the file was run before any product change. Some cases were added later, for faults that no test caught, so those were first seen to fail on a deliberate fault, not on `main`.
- **Deliberate faults:** 28 one-line faults in the new code. `launch-fixes-3` catches 27. The other one (dropping `generation &&`, "tried before not needed") is caught only by `launch-fixes-2`. The fault that removes the maker part of `triesAgain` was first caught by neither file; the case added last catches it.
- **Random histories** (a temporary test, not committed), final code, seed 41: with one maker, 93 histories and 357 answers, all equal to a separately written model. With two makers, 50 histories and 207 answers, never more sold than asked for, and all 8 tried repeats of a named purchase worked. On the old code the one-maker check finds the bug; the two-maker check does not, so it is weak evidence.
- **Migration 038 beside P03-07's 037:** 2 passed, with a temporary copy of that session's uncommitted file as it was on 24 December 2026. If 037 changes, run it again.
- **Not run:** the full API suite (this PC has little memory), 038 followed by 037, a large table, and two real API servers with different clocks.

## Contract

No endpoint, field or schema changed. Two existing answers of `POST /v1/checkouts` now also come in these cases:

```
accepting the terms of a repeat that was refused, after a later repeat was ordered
← 409 {"error":{"code":"checkout_revision_not_available","replacedBy":"<clientIntentId of the order that was made>",…}}

"repeatOf" the first purchase, after the terms of its refused repeat were accepted
← 409 {"error":{"code":"purchase_in_progress","purchase":{"clientIntentId":"<what was bought from the terms>",…},"differs":["price"]}}
```

## Requests to other lanes

- **Whoever runs the upgrade:** run migration 038 at a quiet moment. As with P03-FIX-2, **old and new API servers must not run at the same time**, because an old one still makes the third order.
- **CX-4:** nothing new. The request in the P03-FIX-2 handoff (offer a repeat of the purchase that a 409 names) now also covers the second case above, so it is still needed before launch.
- **P03-07:** nothing. No file is shared, and 038 needs nothing from 037.

## Known gaps

- **Refused only in part.** A and B are repeated, A sells and B refuses, and the whole basket is then repeated again: B's old terms still work. That repeat went through in part, so the customer asked for three of each and gets three of each. This is the rule from P03-FIX-2, unchanged.
- **Terms for a part, then the whole purchase again.** A and B were bought, a repeat of only A was refused and its terms accepted. Repeating the whole purchase still works, and buys A a third time. It is another basket, as with a fresh purchase of another basket.
- **Two terms accepted, then a refused repeat of the whole basket** (already on `main`, read and not changed). A's and B's terms were accepted one by one, the customer repeats the later one with the whole basket, and that is refused. Then only the terms of the maker of the named purchase work; the other's get 409. Repeating the named purchase again works. Nothing is sold twice.
- **Two devices that both repeat a purchase, and both go through**, still make two more orders. That is unchanged from P03-FIX-2.
- The order of two purchases of **different** baskets still goes by the clock.
- As before, a purchase counts for 30 minutes after it is finished, and for as long as its order is open.

## Next ticket can start (yes or no, and why)

Yes, once this is independently reviewed, signed off and merged. Nothing waits on it. Another ticket that adds a migration must use 039 or later.
