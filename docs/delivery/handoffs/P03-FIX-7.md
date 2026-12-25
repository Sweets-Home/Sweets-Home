# P03-FIX-7 · Close an extra payment that never reached the bank

Lane CX-3. A Claude session acting as Maya, at Ahmed Salah's direction, on branch `cx3/P03-FIX-7-stuck-payment` from `main` `1d733a74`. Reservation `maya-p03-fix-7-my2o7y00`.

**Status: design for agreement. No product code is changed.** The ticket will need the label `needs-human-signoff` (Abdulrahman Ibrahim) and independent review by Lina and Nabil.

## The defect

The worker saves "sent" and the request is lost before the bank sees it. If the same request may no longer be repeated, it is only looked up. The bank has nothing to show, and "not found" rightly ends nothing. So the change stays open for good.

### Confirmed by a test

`test/plan03/settlement-closing.test.ts` on unchanged `main` `1d733a74`, 2026-12-25: **4 tests, 4 failed**, all on the last check, "the change has ended and nothing is held". From `apps/api`: `node ../../../../../node_modules/vitest/vitest.mjs run test/plan03/settlement-closing.test.ts`.

In each case the request is marked as sent and never reaches the bank, the original order is handed over, every job about the payment finishes or gives up, and 72 more hours pass.

| Why the request may not be repeated | Result today |
|---|---|
| The maker is suspended until the 5 minutes are over | stuck |
| **No restriction**; no worker runs until the 5 minutes are over | stuck |
| **No restriction**; the bank cannot be reached until the 5 minutes are over | stuck |
| **No restriction**; the order is handed over at once | stuck |

*Stuck* is the same each time: change `settling`, payment `unknown`, the extra box still held, the maker's payout earned but held. The customer was not charged. The lookup job is `dead` and Finance was told once.

So a suspension is only one way in. A server or bank outage of 5 minutes, or a quick handover, is enough.

The run was probably at the same time as another session's test run on this PC (an error in my wait check). Each run has its own database, and the failures are differences in stored state, not timeouts.

## Design

### 1. What the bank can prove

| Question | Fake provider | Stripe test mode, from its documentation |
|---|---|---|
| Is there a payment for this attempt? | Yes, exactly | Yes, if one is found. The list has no search delay. Our scan stops after 2,000 payments and then says "uncertain" |
| Does "not found" prove that none will come? | In the fake only | **No.** The request may still be on its way |
| Can we ask by idempotency key without sending? | No such call | **No.** Repeating the request either returns the saved answer or **charges** |
| Can we make sure that the key can never charge? | Must be added to the fake | **Yes, for at least 24 hours after the key was first used**, see below |

Sources, read 2026-12-25: [idempotent requests](https://docs.stripe.com/api/idempotent_requests), [low-level errors](https://docs.stripe.com/error-low-level), [cancel a PaymentIntent](https://docs.stripe.com/api/payment_intents/cancel), [list](https://docs.stripe.com/api/payment_intents/list).

### 2. Part A: the server closes it by itself ("block the key")

Once the payment may **never** be sent again (the 5 minutes are over, or the order ended or left), and a lookup finds nothing, the worker uses the same key for a payment that cannot charge: the same amount and references, but **not confirmed** (`confirm: false`), and cancels it at once. A PaymentIntent that is not confirmed takes no money.

| Stripe's answer | Meaning | What we do |
|---|---|---|
| A new, unconfirmed payment, then `canceled` | The original never ran. The key is used up, so a late original is refused as "different parameters" | Existing path for a cancelled payment: attempt failed, change `failed`, extras and payout free |
| "Same key, different parameters" | The original **did** arrive | Look it up again; close nothing |
| "Key in use", no answer, or anything else | Not known | Close nothing; try again later |

- It never runs during a suspension while the 5 minutes are open, because a lifted suspension may still send the payment.
- It runs only within 23 hours of sending (the existing `createReplayWindowMs`), because Stripe may forget the key after 24.
- The 15-minute review job then keeps trying once an hour, for at most 20 tries and never past the 23 hours. Today everything stops after about 15 minutes, so a longer bank outage would need a person. Finance is still told once, after 15 minutes.
- **Limit of the proof:** this rests on Stripe's documentation. The adapter tests use recorded answers and no keys. A founder should run it once in Stripe test mode before Stripe is used for order changes.

### 3. Part B: the Finance command, for the rest

What is left: the bank could not be reached for 23 hours; the original arrived but Stripe shows no payment (for example a saved error 500); payments that are already stuck on the day of release; an account that no longer matches.

- **Find it:** the existing alert, and a new list `stuckChangePayments` in the Finance payment review, with order, amount, time sent and whether it can be closed.
- **Step 1, Finance:** `POST /v1/ops/change-payments/:attemptId/closings` with the date and time of the check at the bank, a reference (Stripe request or support case number; no card or personal data) and a reason.
- **Step 2, a different person, Finance or Owner:** `POST /v1/ops/change-payments/closings/:id/decisions`, approve or reject, bound to a hash of exactly what step 1 recorded. The permissions of both are checked again when it takes effect, as in the existing approvals.
- **Then a job** looks at the bank one last time. A payment that is found is applied as usual and the request ends without effect. If the bank cannot be reached, it waits. If the bank answers and there is nothing, the attempt ends as `closed_by_finance` and the change ends through the existing `fail`.
- **Refused:** within 24 hours of sending; when the payment may still be sent; when the bank has given us a payment number (then the bank can answer); when it is already finished; for the customer or maker of that order.
- **Never a charge:** the job can only look up. "Nothing found" must come from a complete list since the moment of sending, so the lookup gets a third answer, `not_found`. By itself that answer closes nothing.
- **Replays:** idempotency keys as in every staff command, one open request per payment, one decision per person. Everything is in the audit log.
- **Why not the existing `approval_requests` table:** it is for refunds and credit on completed orders, and its amounts count towards the refund limits. The signing, permission and replay code is reused; the record gets a small table of its own.

### 4. The bank reports success after closing

The existing path already does this: the whole amount goes back once, to the same card, the change stays ended and the customer is told. New: Finance is told (`paid_after_closing`). After part A this should be impossible; after part B it can happen.

### 5. Races

Every step locks the order, then the payment, and reads the clock last.

| Together with closing | Result |
|---|---|
| A late success | First success: applied or returned as today, closing does nothing. First closing: returned in full |
| The customer tries again | Refused as today, `attempt_in_progress` before and `change_closed` after |
| The suspension is lifted | Within the 5 minutes the payment is sent as today, and closing is not allowed yet. After them nothing changes |
| The 5 minutes end | One clock reading decides between sending and closing |
| An old worker sends after the key was blocked | The bank refuses it |
| The maker cancels | The order's own refund is separate. Closing then only frees the extras |
| Two Finance people, or two approvals | One request and one result; the other gets 409 |

### 6. What each side sees

- **Customer:** "Change not applied", reason `payment_window_ended`, or the existing reason if the order ended. Nothing about Finance, the bank or a suspension.
- **Maker:** the existing neutral `payment_not_completed`. The payout is free under its normal rules.
- Both get the existing message `order.change_failed` once. No new texts for the apps.

### 7. Files

- **Part A:** `payments/provider.ts`, `fake-provider.ts`, `stripe-provider.ts`, `attempts.ts`, `revision-settlement.ts`, `revision-jobs.ts`, `ops/fenced-provider.ts`, and the test doubles of the provider in `test/checkout.test.ts` and `test/platform/resilience.node.ts`. No migration.
- **Part B:** a new `payments/revision-closing.ts`, one line each in `routes.ts` and `jobs/registry.ts`, `operations/inbox.ts`, `operations/jobs-admin.ts` (so that a failed closing job shows in its market), and migration **039** (one new append-only table; no old table changes).
- Tests: `test/plan03/settlement-closing.test.ts`, the fake and Stripe provider tests.

## Decisions needed

Example for all: an order of 19.08 and an agreed extra box for 19.08 more. The request is lost, and the maker is suspended for 5 minutes.

1. **May the server close it by itself with part A?** (Abdulrahman) *Recommended: yes.* The change ends a few minutes after the time limit, the box can be sold again and the payout is not delayed. The other choice is that Finance does every case by hand after a day. This is not closing on "not found": the bank confirms a cancelled payment, which fits DL-51 ("a confirmed failure").
2. **Who may close the rest?** (Abdulrahman) *Recommended: two people, Finance and then another Finance person or an Owner.* Example: Ahmed, or whoever has the Finance role, records what Stripe says; the other founder approves. For comparison, sending a failed refund again needs one Finance person, and a refund above 75.00 needs two. A wrong closing costs the customer nothing, since late money goes back, but it frees a payout.
3. **How long must Finance wait?** (Abdulrahman) *Recommended: 24 hours from sending*, because until then Stripe can still accept the original request under its key.
4. **Build both parts now?** (Ahmed) *Recommended: yes, as two commits in one ticket.* Part A alone solves the usual case, but payments that are already stuck, or a day-long outage, would still have no way out.

## Known gaps

- An order's **first** payment has the same kind of lookup (DL-05 is open). I did not test it; it is outside this ticket.
- Only the fake provider is used today.

## Requests to other lanes

None yet. If part B is agreed, CX-4 will need the two Finance commands and the list.

## Next ticket can start (yes or no, and why)

No. This design needs agreement first.
