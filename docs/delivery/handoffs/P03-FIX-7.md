# P03-FIX-7 · Close an extra payment that never reached the bank

Lane CX-3. Built by a Claude session acting as Maya, at Ahmed Salah's direction, on branch `cx3/P03-FIX-7-stuck-payment`. Reservations `maya-p03-fix-7-my2o7y00` (design), `maya-p03-fix-7-my2onovy` (part A) and `maya-p03-fix-7-my2p25mk` (with `revision-settlement.ts`). It stands on the P03-FIX-5 clean-up commit, which is part of the same pull request. The author does not accept this work; it needs independent review by QA (Lina) and security (Nabil), together with the P03-FIX-5 clean-up.

**Label `needs-human-signoff`** (rule 6), for Abdulrahman Ibrahim: this decides when a payment counts as failed, which frees stock and a payout.

> **Before real payments, these must be finished.**
> 1. **Part B** (its own later ticket): the Finance command for what the server cannot close.
> 2. **A founder runs part A once in Stripe test mode** before Stripe is used for order changes. The adapter is tested only with recorded answers. Steps are under "Release steps".
> 3. **The two later tickets** under "Before real payments, for later tickets".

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

## Done (part A)

Once an extra payment may **never** be sent again (its 5 minutes are over, or the order ended or left) and a lookup finds nothing, the worker uses the same key at the bank for a payment that cannot charge: same amount, currency, customer and references, **not confirmed and without a card**. It cancels that payment and reads it back. If the bank reports it as `canceled`, the original can no longer charge under that key, and the change ends on the existing path for a cancelled payment.

| Rule | How |
|---|---|
| Only our own payment is proof | `blockCharge` accepts an answer only with our marker, amount, currency, customer and all references, no card, no charge and nothing received. After that it must be read back as `canceled` |
| Everything else closes nothing | Other parameters, 409, 429, failed validation, a saved error 500, no answer: look it up again, else stay `unknown` |
| An interrupted block is finished | The lookup finds it by its references and cancels it. A repeated request gets the saved answer, which is recognised as ours |
| 23 hours | Counted from `dispatched_at`, less 10 minutes, and read from the clock right before the request, after the lookup |
| Never while it may still be sent | It needs the time limit or the order to be over. A suspension alone is not enough |
| An order's own payment | Never blocked (`mayBlockKey` needs a settlement) |
| Money that still arrives | The attempt keeps no number of the blocking payment, so a real payment with another number is accepted, returned in full once, and Finance is told once (`paid_after_closing`) |
| Which number blocked it | In the audit record `order.change_payment_blocked`, saved together with the close. Between creating and cancelling it, the number is durable **only at the bank**, with our attempt and key in its references; the next run finds it by those |
| Both a block and a real payment | The lookup chooses the real one |
| The bank's messages about the block | Recognised by the key and the mark. After the close they change nothing: no exception and no second notice |
| A longer outage | After Finance is told at 15 minutes, the review job looks again every hour, at most 20 tries and never past the limit above |

### What the bank can prove

| Question | Fake provider | Stripe test mode, from its documentation |
|---|---|---|
| Is there a payment for this attempt? | Yes, exactly | Yes, if one is found. The list has no search delay. Our scan stops after 2,000 payments and then says "uncertain" |
| Does "not found" prove that none will come? | In the fake only | **No.** The request may still be on its way |
| Can we ask by idempotency key without sending? | No such call | **No.** Repeating the request either returns the saved answer or **charges** |
| Can we make sure that the key can never charge? | Yes, added to the fake | **Yes, for at least 24 hours after the key was first used**, see below |

Sources, read 2026-12-25: [idempotent requests](https://docs.stripe.com/api/idempotent_requests), [low-level errors](https://docs.stripe.com/error-low-level), [cancel a PaymentIntent](https://docs.stripe.com/api/payment_intents/cancel), [list](https://docs.stripe.com/api/payment_intents/list).

## Tests run

2026-12-25, one database file at a time. From `apps/api`, with `DATABASE_URL_TEST_ADMIN` from `.env.example`: `node ../../../../../node_modules/vitest/vitest.mjs run test/<file>.test.ts`.

**On `main` `efa05d2c`, with the final code:**

| Test | Result |
|---|---|
| `plan03/settlement-closing` | 19 passed |
| `payments/fake-provider` and `payments/stripe-provider` | 134 passed |
| `npm run typecheck` in the root | clean |

**The same code before the move from `1d733a74`** (the move brought only documents and one platform test):

| Test | Passed |
|---|---|
| `plan03/settlement`, `plan03/settlement-restrictions` | 166, 48 |
| `checkout`, `payments-confirm`, `payments-recovery` | 146, 27, 26 |
| `payments/retry`, `payments/refund-retention`, `payments/revision-basis`, `platform/payment-factory` | 4, 10, 11, 3 |
| `payments/tender/tender`, `payments/payouts/batches`, `payments/bank/matching` | 14, 28, 12 |
| `payments/recovery/dispatch`, `payments/recovery/recovery` | 6, 9 |
| `payments/stripe-routes`, `payments/stripe-contract` | 18, 35 |
| `node --import tsx --test test/platform/resilience.node.ts` | 6 |

The full suite was not run here; CI runs it.

**18 one-line faults, all caught:**

- Worker: no 10-minute margin; the clock read before the lookup; the key blocked while the payment may still be sent; also allowed for an order's own payment (caught by the rule's own test); an open block not cancelled; no hourly look.
- Settlement: a block handled as a normal payment; an uncancelled block closes the change; a block message acts again after the close; a block compared with the real payment's number; no alert after the close.
- Stripe adapter: the block is confirmed; its card, charge, amount or references are not checked; the block is chosen before the real payment.
- Fake provider: the key is not used up.

The provider tests were written before the code, but their first run was with the code in place. The faults show that they fail without it.

## Contract

None. No endpoint, response or text changes. The provider port has one new method, `blockCharge`, and a payment snapshot has an optional `block` mark.

## Release steps

1. **Stop all old servers and workers before this version starts.** An old process does not know the mark of a blocking payment and could save its number on the attempt. Then the change stays open, or a later real payment is not returned automatically.
2. **A founder runs it once in Stripe test mode**, before Stripe is used for order changes. Not run; no agent handles keys. Check that:
   1. an unconfirmed payment under a new key is created, cancelled, and shows no charge;
   2. the original request under that key is then refused as "different parameters", and charges nothing;
   3. the other way round, the unconfirmed request is refused after a real test charge under the same key;
   4. when the block is cancelled and the block request is then repeated, Stripe returns the old saved answer (not cancelled), and our code still reads the payment back as `canceled`.

## Before real payments, for later tickets

- `reconcilePayment` gives up after 2,000 payments. Limit the list by creation time around `dispatched_at`.
- `revision.settle` and `revision.review` call the bank but are missing from `EXTERNAL_EFFECT_JOB_KINDS` in `platform/jobs.ts`.

## Part B, a later ticket that must be finished before real payments

What is left: the bank could not be reached for almost 23 hours; the original arrived but Stripe shows no payment (for example a saved error 500); payments that were stuck before this release and are too old to block; an account that no longer matches.

### Design (not built)

- **Find it:** the existing alert, and a new list `stuckChangePayments` in the Finance payment review, with order, amount, time sent and whether it can be closed.
- **Step 1, Finance:** `POST /v1/ops/change-payments/:attemptId/closings` with the date and time of the check at the bank, a reference (Stripe request or support case number; no card or personal data) and a reason.
- **Step 2, a different person, Finance or Owner:** `POST /v1/ops/change-payments/closings/:id/decisions`, approve or reject, bound to a hash of exactly what step 1 recorded. The permissions of both are checked again when it takes effect, as in the existing approvals.
- **Then a job** looks at the bank one last time. A payment that is found is applied as usual and the request ends without effect. If the bank cannot be reached, it waits. If the bank answers and there is nothing, the attempt ends as `closed_by_finance` and the change ends through the existing `fail`.
- **Refused:** within 24 hours of sending; when the payment may still be sent; when the bank has given us a payment number (then the bank can answer); when it is already finished; for the customer or maker of that order.
- **Never a charge:** the job can only look up. "Nothing found" must come from a complete list since the moment of sending, so the lookup gets a third answer, `not_found`. By itself that answer closes nothing.
- **Replays:** idempotency keys as in every staff command, one open request per payment, one decision per person. Everything is in the audit log.
- **Why not the existing `approval_requests` table:** it is for refunds and credit on completed orders, and its amounts count towards the refund limits. The signing, permission and replay code is reused; the record gets a small table of its own.

### Decisions for part B

1. **Who may close the rest?** (Abdulrahman) *Recommended: two people, Finance and then another Finance person or an Owner.* A wrong closing costs the customer nothing, since late money goes back, but it frees a payout.
2. **How long must Finance wait?** (Abdulrahman) *Recommended: 24 hours from sending*, because until then Stripe can still accept the original request under its key.

## Decisions at the sign-off, for Abdulrahman Ibrahim

1. **May the server close it by itself?** Example: an order of 19.08 and an agreed extra box for 19.08 more. The request is lost and the maker is suspended for 5 minutes. *Recommended: yes.* The change ends right after the time limit, the box can be sold again and the payout is not delayed. This is not closing on "not found": the bank confirms a cancelled payment, which fits DL-51 ("a confirmed failure"). The other choice is that Finance does every case by hand after a day.

2. **The card is checked before the maker** (`payDifference`, from the clean-up commit `403d4280`). When a customer tries the extra payment again with a card that is not theirs, they get the usual error 422 and the change stays open. Before, if the maker was restricted at that moment, the change ended. With a valid card nothing changes: a restricted maker still ends the change and nothing is charged. *Recommended: yes.* See `P03-FIX-5.md`.

## Known gaps

- **Accepted remaining risk:** after Stripe has forgotten the key (24 hours or more), a very late original request could still charge. The money is then returned in full and Finance is told.
- If two payments of the same change arrive after the close, both are returned but only one alert is sent.

- An order's **first** payment has the same kind of lookup (DL-05 is open). It is outside this ticket.
- If the bank saves an error 500 as the answer to our cancellation, each repeat returns that error. The payment then stays open for Finance (part B).
- Only the fake provider is used today.

## Requests to other lanes

None for part A. Part B will need two Finance commands and a list from CX-4.

## Next ticket can start (yes or no, and why)

No. Part A needs the reviews and the sign-off first; part B builds on it.
