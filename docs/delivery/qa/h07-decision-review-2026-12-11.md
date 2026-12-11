# H07 decision-log review · 11 December 2026

Lane CL-1, contributed by Ahmed Salah. Shared admission `ahmed-h07-mxjecsbe`. This worksheet covers P01.05 and H07: founders record that they have seen every `docs/decision-log.md` row that is not yet **Agreed**, with a named owner and a date. It does not approve any value for live use. Values stay sandbox fixtures (spec p.26). `docs/decision-log.md` itself belongs to CX-1; the coordinator copies these results into it.

Source: `docs/decision-log.md` on main `fe5133d`, 44 rows: 4 Agreed, 40 to review.

## Owner assignment (decided by Ahmed Salah, 11 December 2026)

| Role in the log | Named owner |
|---|---|
| Product | Both founders: Ahmed Salah and Abdulrahman Ibrahim |
| FIN (Finance) | Both founders |
| OPS (Operations) | Both founders |
| Both founders | Both founders |
| Engineering, or Engineering / Atlas | Abdulrahman Ibrahim (already the named human engineering owner) |

A row with more than one role, such as Engineering + FIN, is owned by both founders. Abdulrahman Ibrahim still has to confirm this assignment.

## Decision on goodwill above $250 (25,000¢)

**Ahmed Salah, 11 December 2026: goodwill above $250 must match manual refunds and need an Owner plus a distinct Finance approver.** Today `goodwillApprovalSlots` stops at LEAD (or OWN) + FIN above $75. Only `manualRefundApprovalSlots` adds the `[[OWN],[FIN]]` tier above 25,000¢. DL-30 is owned by both founders, so Abdulrahman Ibrahim must co-sign. The code change belongs to the operations/domain lane and needs its own ticket, tests and named human sign-off. A06 stays PARTIAL until that ships.

## Rows to review

Write a date in the "seen" column once you have read the row. Leave the "Sandbox value" as it is; it is copied from the log.

| ID | Setting | Sandbox value | Status | Role in log | Named owner | Seen: Ahmed Salah | Seen: Abdulrahman Ibrahim |
|---|---|---|---|---|---|---|---|
| DL-04 | Payment retries allowed | 1 | Proposed | Product + FIN | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-05 | Hold while first payment result is unknown | Held until reconciled; reconcile job 20 attempts then payment-review inbox | Open | Product + FIN | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-06 | Deadline boundary | eligible iff `now < deadline`, under row lock | Proposed | Engineering | Abdulrahman Ibrahim | 2026-12-11 | |
| DL-07 | Off-session `requires_action` (bank asks the customer to verify) | own state `action_required`: the hold continues inside a 5-minute window; the customer completes verification in the app on the same charge, with no new charge; a failed verification becomes a definite failure (and opens the normal retry, where a different card can be chosen) | Proposed | Engineering + FIN | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-09 | Rounding and allocation | half-up per component; largest remainder, tie by ascending line ID | Proposed | FIN | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-10 | Payable eligibility after verified handoff | 48 h | Proposed | FIN | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-11 | Pickup code | 6 digits, HMAC-derived; 5 wrong attempts lock 15 min | Proposed | Engineering + OPS | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-12 | Maker-cancel unrecovered processor cost | original processing fee on the charge, confirmed by reconciliation | Validate before live | FIN | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-13 | Manual refund approval slots | proposer may fill one slot; a higher role may fill a lower slot; all approvers distinct people; worker executes | Proposed | Both founders | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-14 | Sandbox manual refund funding | platform-funded until Plan 04 adds maker-debit objection window | Proposed | FIN | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-15 | Customer cancellation after confirmation | disabled (409) in this slice; Plan 03 implements the p.14 matrix | Proposed staging | Product | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-16 | Seed staff grants | bootstrapped without grantor; sandbox only | Sandbox only | Engineering | Abdulrahman Ibrahim | 2026-12-11 | |
| DL-17 | Explained reconciliation exception on re-run | stays explained; `last_seen_run_id` updated | Proposed | FIN | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-18 | Charge structure | one platform charge per seller order; later transfer (Plan 04) | Validate before live | FIN + Engineering | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-19 | Provider API response as evidence | authenticated server-to-server create/retrieve response counts as a direct provider status check | Proposed | Engineering + FIN | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-20 | Success after the retry window | the window is decided when the payment result is applied, not by the expiry job: a success that lands at or after the deadline releases the hold and is refunded in full | Proposed | Product + FIN | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-21 | Customer cancels after acceptance, before the charge is sent | closes the order and releases the hold at once; if a charge was already sent, it becomes "cancellation requested" and finishes from the verified result | Proposed | Product | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-22 | Refund that fails at the provider | the customer stays owed in the ledger; a FIN user re-sends after the failure is verified, under a new key; total refunds can never exceed the captured amount | Proposed | FIN | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-23 | Card fee reported after a maker cancellation | recorded against the same payment when it appears and charged to the maker at that moment | Proposed | FIN | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-24 | Aggregate approval amount | until support cases exist (Plan 04), all related remedies on the order (owed refunds, manual refunds, goodwill credit) are totalled to choose the approval tier | Proposed | Both founders | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-25 | Client framework versions | Integrated web W4: Next.js 16.4.6, React and React DOM 19.3.0, TypeScript 6.0.3, Vitest 4.1.12. The separate M1 draft candidate uses Expo SDK 58 (`expo` 58.1.0), React Native 0.88.1 and the same React 19.3.0; it is not integrated/device accepted. Keep app-scoped dependencies and one React; no root override | W4 integrated PR24 after independent QA/CI; M1 refreshed review/device hold | Engineering / Atlas | Abdulrahman Ibrahim | 2026-12-11 | |
| DL-26 | Bank verification during a retry | never extends the original retry deadline; if it arrives after the deadline, the order closes and any later success is refunded. Only a first payment (no retry window yet) gets its own 5 minutes | Proposed | Product + FIN | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-27 | Failed refund still owed | keeps its amount reserved against the order until re-sent, so no other remedy can use it | Proposed | FIN | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-28 | Processor-fee corrections on a maker-canceled order | passed to the maker in both directions (charged more if the fee rose, refunded if it fell) | Proposed | FIN | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-29 | Owed refund for a missing item (thin slice of Plan 04) | when the maker confirms a whole line missing, that line plus its service-fee share is refunded at once with no discretionary approval, and commission is removed for that line | Proposed | Product + FIN | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-30 | Goodwill credit (thin slice of Plan 04) | platform-funded store credit; SUP ≤ $15, LEAD ≤ $75, LEAD + distinct FIN above, judged on the order total of related remedies; redemption arrives in Plan 04 | Proposed | Both founders | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-31 | Same basket sent from another device | every checkout is a stored buyer intent the signed-in buyer can list from any device (`GET /v1/checkout-intents`). Before sending a new basket the app asks the server for an identical basket from the last 30 minutes in one lookup (`GET /v1/checkout-intents/recent`). If that lookup fails the app says so and offers Try again or Send anyway (only for a purchase with nothing pending). It warns; it never blocks a deliberate new order | Proposed | Product | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-32 | Payment provider for the day-30 demo | Stripe **test mode** is required (not optional); the fake provider stays for automated tests. A founder creates the test account; live keys are refused | Proposed | Both founders | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-33 | How long a previewed price can be accepted | 15 minutes; after that, or if the maker changed the listing, the buyer gets a fresh offer to accept | Proposed | Product | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-34 | Admitting a multi-maker basket | Codex ruling, adopted: the intent is stored first as `processing` with one child per maker (stable key), then each maker is admitted in its own transaction; a crash leaves a resumable `processing` checkout the buyer can see on any device, and the `checkout.admit` job finishes it | Proposed | Engineering | Abdulrahman Ibrahim | 2026-12-11 | |
| DL-35 | Reconciliation business day | the market's local calendar day as a half-open UTC interval (23 or 25 hours across DST), with provider reports re-imported 2 hours either side and matched by provider transaction ID | Proposed | FIN | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-36 | Explained reconciliation differences | keyed by movement, kind, expected and observed amounts: the exact replay stays explained, a changed amount opens a new exception and the earlier explanation is kept | Proposed | FIN | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-37 | Reconciliation scope | a run covers one market and its currency; only a platform-wide FIN imports provider reports from the shared account; a movement with no order stays in a restricted queue until ownership is established | Proposed | FIN | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-38 | Consent to a basket | one deliberate tap after the server's final terms for each maker are shown; any change of price, allergens, pickup or item details needs fresh consent for that maker, even at the same total | Proposed | Product | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-39 | Changed approval tier | the tier is re-checked against the order's current total when a decision is made; if it changed, the new terms are stored and earlier approvals no longer count | Proposed | Both founders | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-40 | Checkout reply time and background admission | R3/R4: the 2 s target runs from the durable registration commit to the response; after it the stored processing receipt (with any rejection already known at registration) is sent without another database connection. At most 4 admissions run at once per process. Recovery retries with backoff (30 s, doubling, at most 5 min) for 30 min; then each maker still pending becomes `needs_attention` on its own, owned by OPS, with no hold and no charge for that maker, while the checkout's other makers keep their outcomes. OPS "Admit now" re-runs the normal checks: an expired (15 min) or changed offer becomes a fresh offer for the buyer. A lock wait over 10 s is left to recovery. Each maker's 5-minute buffer starts at its own stock hold; the 30-minute maker reply window starts at release | Proposed | Engineering + OPS | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-41 | One purchase per basket, across tabs and devices | R3/R4: tabs of one browser share the cart through IndexedDB and derive one purchase ID from buyer, market, cart, cart version and generation. Across devices the server claims the purchase: one active claim per buyer, market and basket digest (active while a maker is pending, or for 30 minutes). A second submission of the same basket with the same card and terms gets the first purchase's outcome; a different card, allergen, pickup or price needs fresh consent. A new generation starts only when the buyer chooses "Send a new request", or "Send again" after a checkout where every maker was rejected. Two devices accepting the same revised offer make one successor | Proposed | Product + Engineering | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-42 | How Finance finds late Stripe records before live use | sandbox: re-run the local day (accepted by Codex, R2); before live: a named Finance routine that lists provider records with no match, including ones that never opened an exception | Open | FIN | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-43 | Consent to the terms on screen | R3: a confirmation is valid only for the cart version, card and server offers it was shown with. Review shows each maker's items, server totals, allergens and possible cross-contact, pickup place and the card; one Place request tap then sends exactly those. Any edit or card change asks again | Proposed | Product | Ahmed Salah and Abdulrahman Ibrahim | 2026-12-11 | |
| DL-44 | Shared client validation dependency and durable decode budget | W3 candidate pins direct Zod 4.6.7 rather than the old Zod 3 example to remediate GHSA-mrhx-c7xc-m3w5. Preserve existing wire fields, fixtures and compatible exports; never route through the affected legacy `/v3` entry. Durable local decode checks nested records and person/draft/intent binding before replay, with a 2 Mi text-unit, 100,000-node and depth-24 technical budget. These are storage resource protections, not new checkout/business limits | Integrated W3 PR20 after separate QA/CI | Engineering / Atlas | Abdulrahman Ibrahim | 2026-12-11 | |

## Still open after this worksheet

- Ahmed Salah read all 40 rows on 11 December 2026; his column is filled in. Abdulrahman Ibrahim fills in his column.
- Abdulrahman Ibrahim confirms the owner assignment and co-signs the goodwill decision.
- CX-1 copies the owners and dates into `docs/decision-log.md` without deleting any row, then a separate reviewer accepts P01.05.
