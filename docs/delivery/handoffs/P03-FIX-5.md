# P03-FIX-5 · No extra payment when the maker is restricted after the last approval

Lane CX-3. Built by a Claude session acting as Maya, at Ahmed Salah's direction, on branch `cx3/P03-FIX-5-restricted-before-charge` from `c47047af`, the head of P03-FIX-4 (PR 280), then moved onto `main` `cb27d347` once that was merged, without conflicts. Reservation `maya-p03-fix-5-my2e2nv2`. The author does not accept this work; it needs independent review by QA (Lina) and security (Nabil).

**Label `needs-human-signoff`** (rule 6), for Abdulrahman Ibrahim: this decides when a customer is charged and when money goes back.

## Done

### 1. The questions of the last approval are asked again

A change that costs the customer more was checked at the last approval, and then never again. A maker suspended in the customer's 5 minutes to pay still had the extra payment charged. Now the same questions are asked when each extra payment is:

- **prepared** for the first time (`advanceSettlement`),
- **prepared again** because the customer tries again (`payDifference`),
- **first sent** to the bank (`decideTopup`), because a suspension can come between the two.

They are one function, `extraPaymentRefusal` in `orders/amendments.ts`. It calls `assertMaySell` from P03-FIX-4; no rule is copied. It covers a restricted maker, a stopped product, and a market that is closed for more food. What was allowed at the last approval stays allowed: more of a product its maker has only paused, and a higher price alone in a paused market.

One rule is a little wider than `assertMaySell`: a product that the change **adds** must not be stopped either. At the last approval another check covers that (`productOnSale`).

**Not asked again:** whether the maker still delivers to the address (`assertDelivered`), and the rest of `productOnSale` for an added product, such as its published version, its options and a voluntary pause. Both were asked at the last approval. So a change that was agreed is still charged if the maker narrows the delivery area in the customer's 5 minutes to pay.

**If the answer is no:** the change ends as `failed`, nothing is charged, and the extra stock or time is given back. The original order stays binding, can be handed over and is paid out. Another change is possible later. Both sides are told once (`order.change_failed`).

### 2. A payment that was already sent

It is not interrupted; its result decides. If the result is unknown, it is only looked up while the maker is restricted. This closes a second way to charge: a payment whose first request never reached the bank could be sent again, and so be charged for the first time, during the restriction.

**Money that arrives while the maker is restricted goes back to the customer in full, and the original order stays.** It uses P03-07's existing return. If the restriction was lifted before the money arrives, the change continues. **This awaits Abdulrahman Ibrahim's confirmation.** The question is asked under the maker's lock when the success is recorded.

If only the **market is paused** or the **product is stopped** when the money arrives, nothing changed: the money is kept and the change goes on. Ahmed Salah decided on 2026-12-25 to keep this (point 3 below).

### 3. What did not change

A reduction still goes back, also for a restricted maker. Makers who are not restricted see no difference. Nothing that has already settled is touched.

### 4. What each side sees

| Reason on `GET …/settlement` | Maker | Customer | The operation, which both can read |
|---|---|---|---|
| Maker restricted | `maker_restricted` | `change_not_available` | `change_not_available` |
| Market paused, more food | `maker_unavailable` | `change_not_available` | `change_not_available` |
| Product stopped | `listing_stopped` | `change_not_available` | `change_not_available` |

A customer who tries again gets the ordinary 409 `change_closed`. The notifications name no reason.

### 5. Locks

Order, payment, stock, slots, listings, maker, market, and the clock last. This is the order the last approval and checkout use. The time limit is judged after the wait for the maker. I read every place that locks a maker, listing or market row to change it: none of them then waits for an order or for stock. The suspension route locks the market (shared) and then the maker.

`payDifference` now returns its refusal instead of throwing it. A thrown error would undo the end of the change.

### 6. After the review (branch `cx3/P03-FIX-5-cleanup`)

Lina and Nabil accepted the merged code with notes. Three small points are done here:

- **The customer's card is checked before the maker is.** A card that is not theirs gets its usual 422 `payment_method_not_owned`, also during a restriction. Before, that try ended the change. It also no longer locks the stock, products and maker first. An expired time limit still answers first, with 410.
- **Two missing tests:** a stopped product and a paused market, just before a prepared payment is sent and when the customer tries again. The code was already right.
- **"Not asked again"** in section 1.

Tests on `1d733a74`: `plan03/settlement-restrictions` 48 and `plan03/settlement` 166 passed, and the root typecheck is clean. The card test failed on the old code (409 instead of 422). Four one-line faults are all caught: the two that Lina found uncaught, and the time limit judged only before or only after the locks. Reservation `maya-p03-fix-5c-my2o7gv2`. The change to `payDifference` needs Abdulrahman Ibrahim's approval.

Their other points: a change that stays open when a payment request never reached the bank is P03-FIX-7. A time limit on waiting for locks, and `revision.settle` and `revision.review` missing from `EXTERNAL_EFFECT_JOB_KINDS` (`platform/jobs.ts`), are for the platform lane.

## For Abdulrahman Ibrahim to confirm

1. **Money that arrives after the maker was restricted goes back to the customer, and the original order stays.** If the restriction was lifted by then, the change continues.
2. The change ends for good when the check says no. If the suspension is lifted later, the two sides must agree on a new change.

**Decided by Ahmed Salah, 2026-12-25 ("keep them as they are"), also for Abdulrahman Ibrahim to confirm**

3. Money that arrives while only the market is paused or the product is stopped is kept, and the change goes on.
4. An open bank step (3DS) is not cancelled when the maker is suspended. The customer can finish it, is charged, and gets the money back.

5. **A rule for P03-08, not built here** (Ahmed Salah, 2026-12-25). P03-08 asks once more, under the maker's lock, just before it makes a paid change the agreement. If the maker is restricted, the extra payment goes back in full and the original order stays. Once the change is the agreement, a later suspension does not undo it.

   Why it is needed: the maker is restricted **after** the extra payment has settled. Today the restriction changes nothing: the money waits in `liability:revision_unapplied` and the change stays `settling`, because P03-08 does not exist yet. When the order is handed over or cancelled, P03-07 returns the extra payment in full. Without the rule, P03-08 would give the money to a maker who was suspended a moment earlier.

## Tests run

PostgreSQL 16, synthetic data and the fake payment provider, one database test file at a time, `@sah/*` linked to this worktree's own packages.

**On the final product code** (checksums the same before and after the runs). From `apps/api`: `npx vitest run test/<file>.test.ts`.

| File | Result |
|---|---|
| `plan03/settlement-restrictions` (new) | 45 passed, twice in a row |
| `plan03/settlement` | 166 passed (146 before, and 20 new random walks) |
| `plan03/change-restrictions` | 65 passed (2 new) |
| `plan03/amendments` | 88 passed |
| `maker-cancel-recon` | 6 passed |
| `payments-confirm` | 27 passed |
| `payments-recovery` | 26 passed |
| `payments/tender/tender` | 14 passed |
| `payments/payouts/batches` | 28 passed |
| `payments/bank/matching` | 12 passed |
| root `npm run typecheck` | exit 0 |

- **Failing first:** the new file on the old code: 27 failed, 14 passed. The 14 are for what must stay as it was. Four tests were added after the code; the faults below prove them.
- **Deliberate faults:** 19 one-line faults, one at a time, each run against the cases meant for it. All are caught. At first two were not: the clock read before the wait when a payment is sent, and stock not locked first. One test was corrected and one added for them. The faults cover: each of the three questions; the refusal undone by a thrown error; an unknown payment sent again; money kept, or returned too often; each side's reason; the clock in four places; a stopped new product; and the locks.
- **One failure on the way, in a test.** A run of the new file ended with a dead `payment.reconcile` job. A race test had marked a payment as sent without calling the bank, so nothing could ever be found, and the job gave up after its 20 tries as designed. That test now sends through the real worker.
- **Races on real connections:** a suspension through the founders' own route, in both orders, against the first send, the customer's new try and the success; and before the first charge is prepared. A product stop against the first charge. A worker, a listing edit, a checkout, a suspension, a second settlement and a cancellation queued behind the maker, the listing and the stock: no deadlock, counted by PostgreSQL.
- **Random walks:** the 40 of P03-07 are unchanged. 20 more also suspend the maker and lift it again at random moments. They check the bank's records and the ledger at the end, and that no charge starts during a suspension.
- **The small missing case** from Lina's review: a restricted maker who raises the price of only the second product is refused, for more in all and for the same total.

**Not run:** the full API suite and unrelated suites. This PC has little memory; CI runs them. These results are on `c47047af`. **After the move onto `cb27d347`:** `plan03/settlement-restrictions` 45 and `payments/tender/tender` 14 passed, and the root typecheck is clean. The others were not run again there: no file of this ticket differs between the two bases, and CI runs them all.

## Contract

No endpoint or field changed. For CX-4:

- `GET /v1/orders/:orderId/revisions/:revisionId/settlement`: new values of `reason` when `failed`. Customer: `change_not_available`. Maker: `maker_restricted`, `maker_unavailable`, `listing_stopped`.
- The operation's `result.code` can be `change_not_available`.
- `POST …/payment` can answer the existing 409 `change_closed` for these reasons too, and the change has then ended:

```json
{ "error": { "code": "change_closed", "messageKey": "errors.change_closed" } }
```

## Requests to other lanes

- **P03-08:** build the rule in point 5 above. A change without a price difference also settles without asking about the maker, even when it adds food; P03-08 is where it takes effect, so it must ask for those too.
- **CX-4:** a text in English and Arabic for the reason `change_not_available` that does not mention the maker. After a return the customer also sees `returned: true`.
- **Coordinator:** the gap named in the P03-FIX-4 and P03-07 handoffs is closed by this ticket once it is merged.

## Known gaps

- **After a decline the customer is still invited to pay again while the maker is restricted.** Their try is refused and ends the change, and nothing is charged. Until then the change stays open for at most the 5 minutes.
- **A few milliseconds remain** between the decision to send and the request to the bank. No lock is held while the bank is called. A suspension in that moment counts as "already sent", and the money goes back.
- **The customer can sometimes infer the cause.** The words are neutral, but a higher price alone is stopped only by a restricted maker or by the order or payment itself. This is the same as in P03-FIX-4.
- An unknown payment that the bank never finds keeps the change open and goes to Finance, as in P03-07.
- Nothing in the product sets a listing to `restricted` yet. The tests set it directly.
- Only the fake provider was used.

## Next ticket can start (yes or no, and why)

Yes for tickets that do not build on this. P03-08 can start after review, sign-off and merge, and it must build the rule in point 5. PR 280 is merged and this is on top of it.
