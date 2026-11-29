# Implementation Plan: Review Edition

**For:** the founders, before execution starts. **Reading time:** about 20 minutes.
**What this is:** a plain-language version of the three plan files in this folder. It explains what each task builds, why, how it behaves, and what proves it works. It leaves out the code.
**What it is not:** the build instructions. Engineers and agents execute from the detailed files:
- [Roadmap](2026-11-19-00-roadmap.md): the seven plans, their order, and the page-by-page spec coverage
- [Plan 01: Server core](2026-11-19-01-server-core-ready-pickup.md): 18 tasks plus Task 15b
- [Plan 02: Mobile and web clients](2026-11-19-02-mobile-web-clients-slice.md): 10 tasks

If you change something here, the matching task in the detailed plan must change too. Section 7 lists what to approve.

### Changes after the external review (20 November 2026)

An external review found six gaps. All six are now fixed in the detailed plans and described below.

| # | Gap | What changed | Where |
|---|---|---|---|
| 1 | A tap after a lost reply could create a second order when stock allowed it | One purchase = one key, stored on the device per person until the answer arrives, and resent unchanged. Tested with 2 in stock, because a last-unit test hides the bug | Plan 02 Tasks 1, 5, 7; device checklist row 12 |
| 2 | A cancel between the maker's acceptance and the charge being sent left the order stuck, with the item held | If no charge is in flight, the order closes and the item is released at once. If a charge is in flight, it finishes from the verified result | Plan 01 Task 11 (DL-21) |
| 3 | A late expiry job could let a late payment confirm after the retry window; a retry could not change cards; a bank-verification request had no path | The server checks the window when it applies the payment result. Retry opens a card chooser. Bank verification is its own state, finished on the same charge | Plan 01 Tasks 11, 12, 16; Plan 02 Tasks 3, 5, 7, 10 (DL-07, DL-20) |
| 4 | A card fee reported after a maker cancellation was never charged to the maker; a failed refund had no way forward | The fee is recorded and charged to the maker whenever it appears. A failed refund stays owed until a Finance user re-sends it once, never above the captured amount | Plan 01 Tasks 11, 14 (DL-22, DL-23) |
| 5 | Approval levels used the single refund's amount; the stuck-jobs list leaked across markets | The approval level follows the total on the order ($12 then $5 → supervisor). Every inbox list is scoped to the staff member's market | Plan 01 Task 15 (DL-24) |
| 6 | The apps could only buy one item from one maker, so the multi-maker test couldn't be run from the screens | A basket holding several makers, plus a result screen with each maker's status, total and actual charge | Plan 02 Tasks 3, 5, 7, 9 |

### Changes after the second review of those fixes (20 November 2026)

The reviewer checked the six fixes and found the gaps below. All are now in the detailed plans.

| # | Gap | What changed | Where |
|---|---|---|---|
| 1 | The duplicate guard only worked on one device, and an expired sign-in (401) threw the purchase attempt away | Only a definite answer ends an attempt; 401, timeouts, rate limits and server errors keep it. Before sending a new basket, the app asks the server for the customer's identical requests from the last 30 minutes and warns: "You already sent this request at …", with "View it" or "Send a new request" | Plan 01 Tasks 2, 8; Plan 02 Tasks 1, 5, 7; checklist row 16 (DL-31) |
| 3 | Bank verification during a retry gave a fresh 5 minutes, stretching the retry window | Verification keeps the original retry deadline. If it arrives after that deadline, the order closes and any later success is refunded. Only a first payment gets its own 5 minutes | Plan 01 Task 12 (DL-26) |
| 4 | A failed $12 refund could be used again by another remedy; a card fee that went down after a maker cancel was never returned | A failed refund stays reserved until it is re-sent. Fee corrections go to the maker in both directions (charged $0.91, final $0.70 → $0.21 back) | Plan 01 Tasks 14, 15 (DL-27, DL-28) |
| 5 | The founders' own approval example could not be run: no owed refund and no goodwill credit existed | New Task 15b: the maker confirms a missing item and the refund runs at once with no approval; a goodwill credit is approved on the order's total ($12 owed + $5 goodwill = $17 → supervisor) | Plan 01 Task 15b (DL-29, DL-30) |
| 6 | Nothing proved that only $21.20 is charged when one maker accepts and the other declines | Both result screens now show "Total charged", and unit and browser tests check it | Plan 02 Tasks 3, 5, 7, 9 |
| — | Stripe test mode was optional for day 30; the maker's cancel button waited for Plan 03 | Stripe test mode is now required for the day-30 sign-off (DL-32). Makers get "Cancel this order" on phone and web now, with a stock choice and a confirmation. The day-30 script follows the founders' condition exactly | Plan 01 Tasks 16, 18; Plan 02 Tasks 6, 7, 9, 10 |

Item 2 from the second review needed no change.

### Changes to meet Codex's acceptance register A01–A12 (20 November 2026)

Codex's third package defines "done" as twelve acceptance cases, A01 to A12, each with exact fixtures. The roadmap now carries that register (section 6), and the detailed plans were changed where they fell short.

| Case | What was missing | What changed | Where |
|---|---|---|---|
| A01 | A buyer who reinstalled the app or switched device could not find a checkout still in progress; replay depended on the same key | Every checkout is a stored buyer intent the buyer can list and open from any device. A resend of the same intent returns the original result under any key; a different basket under it is refused. After a lost reply the app looks the intent up before resending | Plan 01 Task 8; Plan 02 Tasks 1, 5, 7 (DL-31, DL-34) |
| A07 | The app sent its own expected total; a price change was only an error | The server prices each maker first (no stock held). If a price differs, or changes before admission, the buyer sees old and new side by side and accepts explicitly; the other maker is untouched | Plan 01 Task 8; Plan 02 Tasks 3, 5, 7 (DL-33) |
| A03 | Deadlines were judged by the time a request started, not when it got the lock | Every deadline check reads the clock after the locks. A new test holds the order lock across the deadline | Plan 01 Tasks 8, 9, 11, 12 |
| A11 | A worker whose lease expired could still finish a job; the restore fence only skipped job types | Each job claim gets a token, and only its holder can finish, fail or renew it. The restore drill uses a provider that refuses every call, including webhook reads, and counts the attempts | Plan 01 Tasks 4, 17 |
| A12 | Reconciliation used raw UTC times and no Stripe transaction IDs | Finance picks a market-local business day; the server turns it into the exact UTC window (23 or 25 hours on DST days), imports Stripe balance transactions once by ID with a 2-hour overlap, and reopens a case when the amount changes | Plan 01 Tasks 2, 14; Plan 02 Task 8 (DL-35, DL-36) |
| A05, A06 | Only one fee correction step and no split-request test | Fee $0.91 → $0.70 → $0.75 reaches the maker exactly; a second $12 award is refused while $9.20 remains; two $10 requests at once still need a supervisor | Plan 01 Tasks 14, 15 |
| — | Arabic-digit pickup codes | Codes typed as ٠٤٨٢٩١ are accepted as 048291 on both clients | Plan 02 Tasks 2, 6, 7 |

### Codex's kickoff decision (R4, 29 November 2026)

Codex approved starting: T01 and the week-one mobile and web work now, checkout once Plan 01 Tasks 1–7 are ready. The next review is of the first working build and its test results. Codex attached three conditions, now in the tickets:

| Area | What Codex found | What changed | Where |
|---|---|---|---|
| Test-database cleanup | The clean-up could delete a database whose ownership marker it could not read, which is exactly what a database still being set up by another run looks like. Browser tests also prepared a database before checking it was theirs | Each run's database carries a secret owner token, and nothing is deleted or reset without it. The automatic clean-up is switched off; it only lists, and deletes only on positive proof. Browser tests check ownership first. Switching the automatic clean-up back on needs proofs on PostgreSQL and sign-off | Plan 01 Task 1; Plan 02 Task 9 |
| Phone and web at the same moment | Each device made its own purchase ID, so both could place the same basket | The server now recognises the same basket from the same buyer as one purchase for 30 minutes and gives both devices the same result. A different card, allergen or pickup asks for fresh consent. "Send a new request" still allows a deliberate second order (DL-41) | Checkout ticket R4-A6 |
| A stuck maker after 30 minutes | The message has to be per maker | The buyer sees each maker's status and charge, for example "Maker A's order is confirmed. You were charged $21.20. We're checking Maker B's order. No charge for B." Staff retry under the normal checks; an expired offer comes back to the buyer to accept (DL-40) | Checkout ticket R4-A7 |

### Codex's R3 engineering review (29 November 2026)

Codex said: assign T01 now with two database fixes; start the week-one mobile and web work on corrected examples; attach five scoped amendments to the checkout ticket, agreed by the server and both app teams, before building checkout. No further full planning round is needed. All of this is now in the plans; nothing has been built or run yet.

| Area | What Codex found | What changed | Where |
|---|---|---|---|
| T01 test databases | The scenario runner and browser tests still used an older clean-up that refused the new database names | One clean-up for everything, which first proves the database is this run's own. Failed starts and killed runs clean up too. The two-runs-at-once proof now waits for real signals instead of fixed pauses | Plan 01 Tasks 1, 18; Plan 02 Task 9 |
| Shared example data | The mixed example said peanut was added to a Ghorayeba box, but the new offer showed a brownie tray at the wrong total | Fixed, with a test that checks seller, item, change and sums together | Plan 02 Task 1 |
| Day-12 demo | It mixed two checks into one order | Two orders: cancel at 4:59 and see the tray free again; then a fresh order reaches the maker at 5:00 | Plan 02 Task 9 |
| Two tabs, first visit | Two tabs opened at the same moment could start two purchases; a cake tab could get a brownie result | One shared basket per buyer, created in one step, and the purchase is tied to that basket's exact version (DL-41) | Checkout amendment A1 |
| Old confirmations | After removing a maker, "Send anyway" could still send both makers | Every confirmation belongs to the basket and card on screen; any change asks again. A Review step shows each maker's items, allergens, pickup place and card before one Place request tap (DL-43) | Amendment A2 |
| Rejections | Only the first reason was shown | Every maker's reason and new terms are shown; "Send again" is the buyer's choice | Amendment A3 |
| "Still being placed" | That reply could still wait for a free database connection | The server answers from a receipt saved with the request, limits background work, and after 30 minutes of trying hands a stuck checkout to staff with nothing charged (DL-40) | Amendment A4 |
| Duplicate check | Very large baskets made the lookup key too long | A fixed 64-character fingerprint | Amendment A5 |
| Later tickets | Some instructions needed correcting (for example, Stripe looks a payment up by its own ID) | Clarifications added to the tickets | Plan 01 Tasks 4, 11, 12, 14, 15, 17 |

New or changed decisions: DL-40 (reply time and stuck checkouts), DL-41 (one purchase per basket version) and DL-43 (consent to the terms on screen).

### Codex's R2 engineering review (26 November 2026)

Codex said: start the foundation task T01 now; revise the checkout task (Plan 01 Task 8) and its client contract before building it; ticket the later money and restore findings. All three are done in the plans. Nothing has been built or run yet; the full table, with what was checked and what still needs testing on the integrated build, is in `2026-11-29-codex-review-request-3.md`.

| Area | What Codex found | What changed | Where |
|---|---|---|---|
| T01 test database | Every test run shared one database and emptied it, so two agents testing at once could wipe each other's data | Each test run creates its own database, checks it is really its own before emptying it, and deletes it at the end. A script runs two test runs at once to prove it | Plan 01 Task 1 |
| One owner for shared server settings | Browser access settings and the server clock were edited from the client plan | Both now belong to the server plan; the client plan only uses them | Plan 01 Tasks 1, 8; Plan 02 Tasks 1, 7 |
| Busy maker at Submit | The app could wait on a spinner while the server queued for the last tray | The server waits at most 2 seconds, then answers "still being placed" and finishes in the background (DL-40) | Plan 01 Task 8 |
| Changes while waiting | An offer could expire, an allergen be added or the market pause while the server waited | The server decides only after it holds every lock, so it sees those changes. Each maker's 5 minutes start when its item is actually held | Plan 01 Task 8 |
| What changed | The apps only said "allergens changed" | Both apps now say exactly what: "Brownie tray now lists: peanut", old and new price, old and new pickup place | Plan 01 Task 8; Plan 02 Tasks 3, 5, 7 |
| Two browser tabs | Two tabs could make two different purchases | The purchase ID comes from the basket itself, so both tabs send the same purchase and only one order is made. Buying the same basket again needs "Send a new request" (DL-41) | Plan 02 Tasks 1, 5, 7 |
| Duplicate warning | It looked at only 100 checkouts and a failed check counted as "no duplicate" | One server check covers the full 30 minutes. If it fails, the app says so and offers Try again or Send anyway | Plan 01 Task 8; Plan 02 Tasks 1, 3, 5, 7 |
| Mobile history | Mixed checkouts were hidden on mobile | Mobile shows every checkout with each maker's outcome, like the web | Plan 02 Task 5 |
| Revised offer | Accepting a new price could switch to another card | It keeps the card of the original purchase | Plan 01 Task 8; Plan 02 Tasks 5, 7 |
| Later money and restore findings | Bank step after a cancel, late retries, refund cap under load, fee corrections, approval revisions, reconciliation identity, restore fencing | 23 tickets (24 assignments, counting the web half of R2-14g), each with an owner and a test to write first, at the top of Plan 01 Tasks 4, 11, 12, 14, 15, 15b, 17 and Plan 02 Task 8 | Those tasks |

New decisions for you: DL-40 (reply time), DL-41 (one purchase per basket) and DL-42 (how Finance finds late Stripe records before going live: still open).

### Codex's implementation review (20 November 2026)

Codex reviewed the detailed plans as code and found real defects. All of its rulings are now in the plans.

| Area | What Codex found | What changed | Where |
|---|---|---|---|
| A01 checkout | The checkout was invisible to other devices until fully saved; history showed only orders | The intent is saved first as "processing", then each maker is admitted on its own; a crash is finished by a background job. Both apps list recent checkouts, including ones still being placed or not placed, and page back through them. Two browser tabs cannot start two purchases | Plan 01 Task 8; Plan 02 Tasks 1, 5, 7 (DL-34) |
| A07 pricing | A random line ID could move a rounding cent between quotes; a change of allergens at the same price was shown as a price change | Line IDs are the listing IDs, so the same basket always gets the same quote. Offers include allergens and pickup; any change needs fresh consent and both apps say what changed | Plan 01 Task 8; Plan 02 Tasks 3, 5, 7 (DL-38) |
| A09 last unit | Item rows pointed at the stock row before it was locked | Stock is locked first, then the time is read, then the order is written; a database conflict is retried under the same purchase | Plan 01 Task 8 |
| A02 cancel | A "processing" mark could come before the charge was really sent | One dispatch decision under the order lock: a cancel before it means zero provider calls, after it the charge counts as in flight and is refunded once | Plan 01 Tasks 8, 11 |
| A04 bank step | The bank step could be offered from a stale screen | It is re-checked after the lock and refused once the order is canceled or the window has ended | Plan 01 Task 12 |
| A05 money | A revised Stripe fee under the same transaction was ignored; the missing-item refund skipped the refund cap | Every distinct Stripe observation is stored once; every cash refund goes through one cap | Plan 01 Tasks 11, 14, 15b |
| A06 approvals | The tier was fixed when proposed | It is re-checked when decided; a changed tier stores new terms that need fresh approval | Plan 01 Tasks 15, 15b (DL-39) |
| A11 workers | A batch could outlive a lease; the normal fenced worker still built the real payment adapter | Each job confirms its lease before running; the fenced worker never builds a real adapter | Plan 01 Tasks 4, 17 |
| A12 scope | Reconciliation mixed markets and currencies | One market and its currency per run; only platform Finance imports; unattributed money stays in a restricted queue | Plan 01 Task 14; Plan 02 Task 8 (DL-37) |
| A08 evidence | Founders could not trace the entries themselves | A "money trail" view per order shows the charge, refund, Stripe transactions and reconciliation runs | Plan 01 Task 14; Plan 02 Task 8 |

---

## 1. The plan at a glance

### The goal of the first two plans

One sandbox order that a founder can follow from a customer's phone to the maker's earnings:

> A customer finds a brownie tray, reserves the last one, waits through the five-minute free-cancel window, and the maker accepts. A test card is charged, the customer shows a pickup code, the maker enters it, and the maker's statement shows $16.80 earned from a $21.20 charge. Mobile and web show the same thing, in English and Arabic. Finance can explain every cent and prove that a duplicate payment message changed nothing.

This is the "first engineering milestone" from the README. It does **not** open Maryland to real customers. That needs Plan 07 plus the signed legal, tax, payment and staffing approvals (gate G12).

### The seven plans

| # | Plan | What it delivers | Status |
|---|---|---|---|
| 01 | Server core | The backend for one ready-stock pickup order, end to end in test mode | Written in full |
| 02 | Mobile and web clients | The customer and maker app, the web app and the staff console for that order | Written in full |
| 03 | Order types and delivery | Dated preorders, custom quotes, price amendments, delivery areas and fees, dispatch, order chat, the full cancellation table | Scoped, written after 02 |
| 04 | Finance and governance | Tax, partial refunds, support cases, maker objections and appeals, safety and payout holds, real payouts to makers | Scoped, written after 01 |
| 05 | Maker economics and trust | Referral pricing, weekly commission tiers, reviews, Success Rate, the Recommended badge | Scoped, written after 04 |
| 06 | Premium subscription | Monthly invoice, earnings or website payment, three-day grace, return to Basic | Scoped, written after 04 and 05 |
| 07 | Live readiness | Real sign-in, privacy and deletion, photo and evidence storage, email/push, hosting, monitoring, load tests, app-store review | Scoped, must finish before G12 |

**Why Plans 03–07 are not written in detail yet:** their tasks build on code that Plans 01–02 create. Writing them now would mean guessing at file names and interfaces, and those guesses go stale as soon as building starts. Each one is written when the plan it depends on is done.

### How it maps to the first 30 days

| Days | Lean team (2 engineers) | Visible result |
|---|---|---|
| 1–5 | Both engineers on Plan 01 Tasks 1–5 (setup, money rules, kernel, sign-in) | A founder can sign in as a test persona and pause the test market |
| 6–12 | Engineer A: Plan 01 Tasks 6–9. Engineer B starts Plan 02 once Task 9 lands | **Day-12 demo:** two phones race for the last tray, and the maker can't see the request until 5:00 |
| 13–26 | A: Plan 01 Tasks 10–17. B: Plan 02 Tasks 4–8 | A confirmed test charge, a failed payment with its own retry window, and a verified pickup |
| 27–30 | Both: Plan 01 Task 18 and Plan 02 Tasks 9–10 | **Day-30 demo, in Stripe test mode:** a $20 phone order seen on web with $21.20 charged and $16.80 owed; a web order canceled by the maker before pickup and refunded $21.20 once; both reconciled with Stripe. Plus the restore drill and evidence files |

If the work runs long, the plan says to date the unfinished evidence and extend P1. A late demo never becomes permission to take real orders.

---

## 2. Choices the plans assume: please confirm or change

### Technology

| Choice | Why | Cost of changing it later |
|---|---|---|
| One TypeScript codebase for API, worker, mobile and web (npm workspaces) | Shared money rules, contracts and translations. Matches README D07 | High once Plan 01 is underway |
| Fastify API plus a background worker, same code | The architecture doc's recommendation. Simple to run and test | Medium |
| PostgreSQL 16 with PostGIS, run in Docker locally | Stock and money changes need strict database transactions | High |
| Expo (React Native) for mobile, Next.js for web | README D07. Mobile first, web on the same API | Medium |
| Stripe in **test mode only**. The code refuses live keys | README D12. No real money until G12 | n/a |
| A built-in fake payment provider for automated tests and rehearsals | Lets us rehearse failures Stripe can't trigger on demand (lost responses, late successes). The day-30 sign-off itself runs in Stripe test mode | n/a |
| Sandbox sign-in by choosing a test persona | Real sign-in is a Plan 07 job. The header contract stays the same | Low |

**Machine setup note:** this computer has Node 24 and git but no Docker. Task 1 starts by installing Docker Desktop.

### Business rules used as test values

The plan creates `docs/decision-log.md` with 24 entries. Each entry is marked **Agreed** (fixed by the spec), **Proposed** (a test value awaiting your decision) or **Open**. The ones that most need a founder decision:

| Setting | Value used in the sandbox | Who decides |
|---|---|---|
| Payment retries after a definite failure | 1 retry | Product + Finance |
| How long stock stays held while a payment result is unknown | Until reconciled; flagged for staff review after about 20 checks | Product + Finance |
| Exact deadline rule | An action counts only if it happens *before* the deadline (4:59.999 yes, 5:00.000 no) | Engineering |
| Bank asks the customer to verify the payment | Its own "Confirm with your bank" state. The item stays held for 5 minutes and the customer finishes on the same charge (no second charge). A failed check becomes a normal retry where they can pick another card | Engineering + Finance |
| Payment success arriving after the retry window | Decided when the result is applied, not by a timer job. It is refunded in full and the item is released | Product + Finance |
| Customer cancels after acceptance, before the charge is sent | Closes at once, with the item released and nothing charged | Product |
| Refund that fails at the provider | Stays owed and stays reserved, so no other remedy can use that money. A Finance user re-sends it once per failure, never above the captured amount | Finance |
| Card fee reported after a maker cancels | Charged to the maker when it appears. Later corrections go either way: more if the fee rose, money back if it fell | Finance |
| Approval amount for manual refunds and goodwill | Total of all related remedies on the same order (owed refunds, manual refunds, goodwill), until support cases exist (Plan 04) | Both founders |
| Bank verification during a retry | Keeps the original retry deadline. Too late means the order closes and any later success is refunded | Product + Finance |
| Missing item confirmed by the maker | That line and its service-fee share are refunded at once, with no approval; its commission is removed | Product + Finance |
| Goodwill credit | Platform-funded store credit: agent up to $15, supervisor up to $75, then supervisor plus a separate Finance reviewer. Spending it arrives in Plan 04 | Both founders |
| Same basket sent from another device | Every checkout is saved on the server and the buyer can find it from any device. The app warns if an identical basket was sent in the last 30 minutes; it never blocks a deliberate second order | Product |
| Payment provider for the day-30 demo | Stripe test mode, required. A founder creates the test account | Both founders |
| How long a previewed price can be accepted | 15 minutes, then the buyer gets a fresh offer | Product |
| Admitting a multi-maker basket | Saved first as "processing", then each maker admitted on its own; a background job finishes anything left | Engineering |
| Checkout reply time | At most 2 seconds, then "still being placed" while the rest finishes in the background (DL-40) | Engineering |
| One purchase per basket | Every tab and retry sends the same purchase; buying the same basket again needs "Send a new request" (DL-41) | Product + Engineering |
| Late Stripe records before live use | Sandbox: re-run the day. Before live: a Finance routine still to be defined (DL-42) | Finance |
| Reconciliation scope | One market and currency per run; only platform Finance imports from the shared Stripe account | Finance |
| Consent to a basket | One tap after the final terms are shown; any change of price, allergens or pickup needs fresh consent | Product |
| Changed approval tier | Re-checked at decision time; new terms need fresh approval | Both founders |
| Reconciliation business day | The market's local calendar day (23 or 25 hours across DST), matched by Stripe transaction ID | Finance |
| Explained reconciliation differences | Stay explained only for the same amount; a changed amount opens a new case | Finance |
| Rounding | Round half up; leftover cents go to the line with the largest remainder | Finance |
| Earnings become payable | 48 hours after verified pickup | Finance |
| Pickup code | 6 digits; 5 wrong tries lock it for 15 minutes | Engineering + Ops |
| Maker cancels a paid order | Customer refunded in full; maker pays only the actual card fee | Finance (check against Stripe) |
| Manual refund approvals | Spec thresholds ($15 / $75 / $250); a higher role may approve a lower tier; approvers must be different people | Both founders |
| Customer cancels **after** confirmation | Switched off in this slice; Plan 03 adds the full p.14 table | Product |
| How charges are structured | One platform charge per maker order; transfers to makers come in Plan 04 | Finance + Engineering (validate before live) |

---

## 3. Plan 01: Server core, task by task

Each task follows the same rhythm: write a test that fails, write the code, watch the test pass, commit. "Proven by" lists what the tests check.

### Task 1: Workspace, database and CI
- **Builds:** the repository structure, a local PostgreSQL in Docker (a dev database and a test database), a migration runner, a health endpoint, a CI pipeline, and the decision log.
- **Behaves:** the config loader refuses to start with a live Stripe key.
- **Proven by:** health returns the build and environment, migrations run once and only once, and a live key is rejected.

### Task 2: Money and pricing rules
- **Builds:** a small shared library of pure money functions that the server and both apps use.
- **Behaves:** all money is whole cents. Service fee is 6% and commission 16%, both on the discounted product value. Delivery and tax are kept separate. Leftover cents go to the line with the largest remainder.
- **Proven by:** the spec's own examples: $20 → $21.20 / $16.80 / $4.40; $40 + $8 delivery → $50.40 / $41.60 / $8.80; the referral 8% and 10% rows; the $3.33 coupon split $2.08 / $1.25; and the $0.05, yen and three-decimal-currency splits.

### Task 3: Payment provider adapter and test double
- **Builds:** one interface for "the payment provider" plus a fake one that behaves like Stripe on demand.
- **Behaves:** the same request key always returns the same charge. The fake can simulate a decline, a slow "processing" result, a lost response after the charge went through, and a connection failure. It also signs webhook messages, keeps fees and can be told to report a one-cent difference.
- **Why it matters:** the hardest money bugs (double charges, lost confirmations) are rare in real life. The fake lets us reproduce them on every test run.

### Task 4: Platform kernel
- **Builds:** the building blocks every later task uses:
  - duplicate-safe writes: every action carries a one-time key, so a repeated tap returns the first result
  - an audit trail that cannot be edited
  - an event log
  - a durable job queue for timers and payment work
  - in-app notifications that are sent once
- **Behaves:** if a worker crashes while holding a job, another worker picks it up after a short lease. Each claim carries its own token, so the old worker can no longer finish or overwrite the job once it has been reclaimed (A11). A job that keeps failing goes to a "dead" list for staff instead of retrying forever.
- **Proven by:** a replayed command runs once, a changed request with the same key is rejected, a crashed job is reclaimed, and audit rows refuse edits.

### Task 5: Identity, roles and market pause
- **Builds:** test-persona sign-in, the seven staff roles (OWN, ADM, OPS, SUP, LEAD, COMP, FIN) scoped to a market or the whole platform, role grants and revocations, and the market pause and resume switch.
- **Behaves:** nobody can grant themselves a role, and an expired or revoked grant stops working immediately. Pausing a market stops *new* checkouts only; existing orders keep working.
- **Seeds:** two founders, a support agent, two makers and two buyers (one Arabic-speaking), plus a Maryland pilot market and a London market that isn't launched yet. All synthetic.
- **Proven by:** a role change keeps the same person, self-grants are rejected, a grant stops at its expiry, and pause works only for people with the right grant in that market and is audited.

### Task 6: Maker onboarding and listings
- **Builds:** a maker draft that can be saved and resumed, the official guidance acknowledgment, maker activation checks, and versioned listings.
- **Behaves:**
  - The maker sees exactly which step is missing: guidance, payment onboarding, or pickup details.
  - The acknowledgment records which guide versions, which agreement text, who, when and where.
  - A new guide or a change of locality makes the maker acknowledge again.
  - A listing can't be published until its required fields are complete, including an explicit allergen declaration. A missing field never means "allergen-free".
  - Every edit creates a new version. Orders keep the version they were placed against.
- **Seeds:** Maryland Department of Health and COMAR guidance entries, and two active makers with brownie tray (1 in stock), maamoul box (5) and ghorayeba box (3).

### Task 7: Stock and discovery
- **Builds:** on-hand, held and available stock counts, reservations, and guest discovery.
- **Behaves:** reserving locks the stock row, so the last unit goes to exactly one buyer. Releasing and committing each happen once. A canceled confirmed order's stock never returns to sale automatically: the maker chooses "return to stock" or "waste". Discovery lists orderable items first and never exposes the pickup address.
- **Proven by:** 50 buyers at the same instant produce one hold; double release and double commit are harmless; and a privacy marker in the seeded pickup notes never appears in public results.

### Task 8: Checkout and the five-minute buffer
- **Builds:** checkout across several makers, per-order price snapshots, the buffer timer and free cancellation.
- **Behaves:**
  - The server recalculates every price. The app sends only the total it expects, and a mismatch comes back with the server's total.
  - Each maker's order succeeds or fails on its own.
  - The maker can't see the order at all during the first five minutes. At 5:00 it moves to the maker's queue with a 30-minute reply window.
  - Cancelling is free until confirmation. Cancelling while a payment is in flight becomes "cancellation requested".
  - Checkout has two steps. First the server prices each maker's part of the basket and returns an offer per maker; nothing is held and no timer starts. Then the app sends the accepted offers as one "buyer intent" with its own ID. If a maker changed the price, or 15 minutes passed, that maker comes back with a fresh offer to accept; the other makers go ahead (A07).
  - The same intent sent again, from a lost reply, two tabs, a new sign-in or another device, returns the original result and never a second order. The buyer can list all their checkouts from any device (A01).
  - The server answers within about 2 seconds. If a maker is still being placed (for example while buyers race for the last tray), the app shows "still being placed" and updates by itself (DL-40).
  - The server makes each maker's decision only after it holds that maker's stock, listing and market, so a price, allergen or pause that changed in the meantime is never missed. Each maker's 5-minute window starts when its item is actually held.
- **Proven by:** the 4:59 / 5:00 boundary, a price change, a stale listing version, a paused market, the last-tray race, and a cancel racing the buffer release.

### Task 9: Maker queue, accept and decline
- **Builds:** the maker's request queue, accept, decline and the reply-deadline expiry.
- **Behaves:** accepting starts a full payment as a background "operation" that both apps can watch. Declining or missing the deadline releases the stock and charges nothing.
- **Proven by:** the reply deadline boundary, other makers getting "not found", and a two-maker basket where one accepts and one declines.

### Task 10: Ledger and maker statement
- **Builds:** double-entry accounting journals, the maker payable, and the maker statement.
- **Behaves:** every journal must balance or the database rejects it, and journals can never be edited. Each money event posts once, by its unique key. The payable is created at payment, becomes earned at verified pickup, and starts the 48-hour clock.
- **Proven by:** the exact $21.20 = $16.80 + $3.20 + $1.20 split, the card fee posted separately, unbalanced entries rejected, and a statement visible only to its own maker.

### Task 11: Payment and confirmation
- **Builds:** sending the charge, a signed webhook inbox, and order confirmation.
- **Behaves:**
  - The charge is sent outside any database transaction, with a fixed key, so a resend after a crash can't double-charge.
  - Webhooks are signature-checked, stored, then processed. On every event the server re-reads the payment's current state from the provider, so duplicate or out-of-order events are harmless.
  - The order is confirmed only when the payment succeeded **and** the stock was still held.
  - If the stock was already released, or the retry window has ended (checked at this moment, not by a timer job), the late payment is refunded in full.
  - A customer cancel after the maker accepts but before the charge is sent closes the order at once and releases the item. Only a charge actually in flight becomes "cancellation requested".
  - A card fee the provider reports later is recorded against the same payment when it appears.
- **Proven by:** a cancel in that gap releasing the item with no charge ever sent; plus 10 duplicate and 10 distinct events produce one charge, one stock commit and one receipt; forged, foreign-account and live-mode events are rejected; and recovery after a worker crash between charging and recording works.

### Task 12: Failures, retries and late payments
- **Builds:** the five-minute retry window, unknown-result handling, and the late-success refund.
- **Behaves:**
  - A definite failure keeps the item held for five minutes. This clock is separate from the checkout buffer.
  - One retry is allowed. A second failure, or the window ending, releases the item.
  - An unknown result shows "Payment being verified" and blocks any new charge until the original attempt is resolved.
  - A retry can use a different card.
  - If the bank asks the customer to verify, the order shows "Confirm with your bank". On a first payment the window is 5 minutes. During a retry it keeps the retry's original deadline, and a verification that arrives after it closes the order. The customer finishes on the same charge, so no second charge is created. If the check fails, it becomes a normal retry.
- **Proven by:** bank verification passing with one charge; verification failing, then a retry with a new card; a late success refunded even when the expiry job is stuck; plus a retry that succeeds, a window that expires, a retry that fails, the exact boundary, and a lost connection that resolves to one charge. Also a cancel during payment that leads to a full refund, and a late success after another buyer took the item, refunded exactly once.

### Task 13: Pickup handoff
- **Builds:** the pickup code, the two-party confirmation fallback, and support review.
- **Behaves:**
  - The code is derived from the order rather than stored, and only the customer can see it.
  - Five wrong tries lock it for 15 minutes.
  - If there's no code, both sides must confirm separately; one side alone stays pending.
  - If that fails too, support can complete the handoff with a note, but not if they are a party to the order.
  - A repeated submission never earns the maker twice.

### Task 14: Maker cancellation and reconciliation
- **Builds:** maker cancellation with a refund, and a comparison of our records against the provider's.
- **Behaves:** a maker cancel refunds the customer in full and reverses commission and service fee. The maker is charged only the actual card fee, shown as an adjustment on the statement. Reconciliation compares every charge and refund, including fees. Each difference becomes an exception owned by a Finance person. It stays open across re-runs until Finance explains it, and any correction is a new journal, never an edit.
- **Also:** if the card fee is only reported after the cancellation, it is charged to the maker when it appears. If it is later corrected, the difference goes to the maker in either direction ($0.91 charged, final fee $0.70 → $0.21 back). A refund the provider fails stays owed to the customer, and a Finance user re-sends it once, under a new key and never above the captured amount.
- **Proven by:** the full $21.20 refund sent once, the maker owing exactly $0.91 (also when the fee arrives late), a downward fee correction returned to the maker, a failed refund re-sent once and then settled, and a one-cent difference that stays open until explained.

### Task 15: Operations console (API)
- **Builds:** the order timeline, the payment-review inbox, refund approvals, and replay of a stuck job.
- **Behaves:**
  - The timeline shows every event for an order without private details.
  - The inbox lists stuck payments, failed refunds, dead jobs, handoff reviews, pending approvals and reconciliation exceptions.
  - Approvals follow the spec's $15 / $75 / $250 tiers, applied to the **total** of related remedies on the same order. A $12 refund followed by $5 needs a supervisor, because the total is $17. A refund that failed and has not been re-sent still counts as owed, so its amount cannot be refunded a second time. **One person never fills two approval slots**, even with two roles. If no second eligible person is available, the request stays pending.
  - Every inbox list is limited to the staff member's market. Items that can't be tied to an order are shown only to platform-wide Owner/Finance.
  - Approval is tied to the exact terms, so a changed amount needs new approval. The worker, not a person, sends the money.
- **Note:** manual refunds here are platform-funded. Refunds charged to the maker, with the 24-hour objection window, come in Plan 04.

### Task 15b: Owed refund for a missing item, and goodwill credit
- **Why now:** the founders' approval example (p.21) needs both remedy types to exist. This is a thin slice of Plan 04.
- **Builds:** a maker action "this item was missing" on a picked-up order, and a staff request for a goodwill credit.
- **Behaves:**
  - When the maker confirms a whole line was missing, the refund is owed by policy, so it runs at once with no approval. The customer gets that line plus its service-fee share back, the commission on it is removed, and the maker's statement shows the adjustment. Confirming twice does nothing more.
  - A goodwill credit is platform-funded store credit, never cash. Its approval level follows the order's total of all remedies: on its own, $5 is agent level; after a $12 owed refund, the $17 total needs a supervisor.
- **Proven by:** an owed refund with no approval, refunded once; the $12 + $5 example needing a supervisor while the owed refund was never blocked; and a lone $5 credit approved at agent level.

### Task 16: Stripe test-mode adapter
- **Builds:** the real Stripe version of the provider interface.
- **Behaves:** test keys only. Each charge uses a fixed idempotency key, the actual card fee is captured, card declines map to "failed", network errors map to "unknown", and webhook events are mapped onto the right payment.
- **Proven by:** offline tests always run. The live test-mode contract tests are **required before day 30**, run against the founders' own Stripe test account, and saved as evidence.

### Task 17: Resilience drills
- **A11:** the restored copy uses a payment adapter that refuses every call, including the payment-status reads webhook processing makes, and counts each attempt. The drill passes only with zero calls.
- **Builds:** a webhook-processing crash test, "control totals", a restore drill script, and a queue health view.
- **Behaves:** the control totals are a fingerprint of the database: order counts, stock, charges, payables, refunds and ledger sums. The restore drill copies the database, compares the fingerprints, and runs the worker in a fenced mode that cannot call the payment provider.
- **Output:** a dated evidence file that shows pass or fail.

### Task 18: Demo runtime and founder scenarios
- **A01–A12:** the evidence file lists every case with the scenario checks behind it and the other evidence still needed. Every case stays "pending" until a person checks that evidence on the integrated build.
- **Builds:** a demo clock you can fast-forward (so you can show 4:59 and 5:00 without waiting), the seed command, a runbook, and the founder scenario runner.
- **Scenarios:** S1, the $20 order with 10 duplicate events; S2, the last-tray race run three times with 100 buyers each; S3, the 4:59 / 5:00 boundary; S4, failure, retry and a refunded late success; S5, the pickup code; S6, maker cancellation; S7, the one-cent reconciliation break. The runner writes a dated evidence file for the decision meeting.

---

## 4. Plan 02: Mobile and web clients, task by task

The principle: **the apps never decide anything about money or order state.** They show what the server says and re-fetch after every action. Native and web screens are drawn separately, but they share the same rules for what to show.

### Task 1: Shared contracts and API client
A single description of every server response, used by both apps, plus one API client that adds the duplicate-protection key to every write. A server test proves the real API matches these descriptions. The order response gains "server now", so countdowns follow the server clock even when a phone's clock is wrong.

**Duplicate-safe checkout:** a purchase is one buyer intent with one key, saved on the device before it is sent and kept until the server gives a definite answer. After a lost reply, a restart or an expired sign-in, the app first asks the server whether that intent arrived, and resends the same request only if it did not. A test with 2 in stock proves a lost reply ends in exactly one order. Because a key on the phone cannot protect the web app, both apps also look through the buyer's recent checkouts before sending a new basket.

### Task 2: English and Arabic
Both language catalogs, with a test that fails if any English key is missing in Arabic. Money and time formatting, and protection so codes and prices don't flip in right-to-left text. The Arabic is marked **draft pending bilingual review**.

### Task 3: One set of display rules for order status, plus the basket
One function decides, from the server's order data: the status title, the explanation, the tone (waiting, action, success or problem), which countdown to show, and which buttons. Both apps use it. That's why mobile and web always agree. It covers "Payment being verified", "Payment failed" with the retry countdown, "Confirm with your bank" and "Cancellation requested". A second rule gives each order's charge label: "Not charged yet", "Charged $X", "Refunded $X" or "Not charged". The shared basket groups items by maker, so each maker becomes its own order.

### Task 4: Mobile app shell
Test-persona sign-in, a sandbox banner showing the API build and market (the T01 "same build on both clients" check), and right-to-left layout that switches without restarting the app.

### Task 5: Mobile customer journey
- **Discover:** sold-out and "ordering paused" states.
- **Listing:** declared allergens, possible cross-contact and "none declared" shown as separate lines, and an "Add to basket" button.
- **Basket:** items from several makers, with each maker's total, the cancellation terms and a test card (succeeds or declines). Submitting first asks the server for each maker's price; if it differs from what the basket showed, the buyer sees both and taps "Accept new price" before anything is sent. If the same basket was sent in the last 30 minutes, from this phone or the web, it warns first. After a lost reply it says "We're checking your request" and the next tap finishes that same request.
- **Result screen:** one row per maker showing confirmed, declined or waiting, its total, and what it has actually charged, plus the basket's total charged (only accepting makers count).
- **Order screen:** a countdown with the absolute time next to it, cancel and retry buttons (retry lets the customer pick another card), "Confirm with bank" when needed, the pickup code, and the receipt with any refunds.
- The order refreshes every few seconds and when the app comes back to the foreground. Screen readers hear status changes once, not every second.

### Task 6: Mobile maker journey
The request queue with accept and decline, pickup-code entry that shows how many attempts are left, and the earnings statement: products, commission, what the maker receives, why it's earned, when it's payable, and the payment reference. On a confirmed order before pickup, the maker can tap "Cancel this order", choose whether the item goes back into stock, and confirm. The customer is refunded the full amount once and the card fee shows on the maker's statement.

### Task 7: Web app
English and Arabic web addresses, with the page direction set correctly, plus the customer and maker pages, built on the same shared rules: basket with the same-request warning, result page with the total charged, card chooser on retry, bank verification, and the maker's cancel-before-pickup. The API is opened to the web app's address (CORS) for the sandbox.

### Task 8: Staff console
Pause and resume a market (a reason is required), the payment-review inbox, running reconciliation for a chosen market-local business day (the screen shows the exact UTC window, 23 or 25 hours on DST days), and an order's timeline. Staff without the right role see a clear message.

### Task 9: Cross-client proof and demos
An automated browser test: a buyer orders through the API, the web page shows "Request submitted" with the countdown, the demo clock jumps to 5:00, the maker accepts, and the page shows "Confirmed" with the code. The same page in Arabic is right-to-left, and an automated accessibility scan finds no serious problems. A second browser test fills a two-maker basket through the screens. One maker accepts and one declines, and the result page shows "Charged" for one, "Not charged" for the other, and a total charged for the accepting maker only. A third places an order on web, has the maker cancel it from the maker's own web screen before pickup, and checks for exactly one full refund. This task also adds a 17-row manual device checklist (VoiceOver, TalkBack, large text, small phones, keyboard-only web, airplane mode and force-close during submit, card change, bank verification, the cross-device warning, maker cancel) and the demo scripts. The day-30 script follows the founders' condition: a $20 phone order seen on web with $21.20 charged and $16.80 owed, a web order canceled by the maker before pickup and refunded $21.20 once, and both reconciled with Stripe test mode.

### Task 10: Stripe card entry
When the API uses Stripe, mobile shows Stripe's card sheet and web shows Stripe's card form, test keys only. The card just added is the one used for checkout or the retry. For bank verification, the app re-confirms the same payment with the bank while the customer is present. Stripe reports this case as a decline with "authentication required", and the plan treats it as verification, not a failure. It is **required for the day-30 demo**, because the founders' sign-off must reconcile with Stripe test mode. Mobile needs a "development build", not the Expo Go app.

---

## 5. Deliberately not in Plans 01–02

| Left out | Where it goes |
|---|---|
| Preorders, custom cakes, quotes and price changes, delivery, chat with masked phone numbers | Plan 03 |
| Customer cancellation after confirmation, partial-quantity refunds, customer-reported cases, spending store credit, tax | Plans 03 and 04 (Task 15b covers only a whole missing line and granting a credit) |
| Support cases, objections, appeals, safety holds, actual payouts to makers | Plan 04 |
| Referral rates, weekly tiers (14% / 12%), reviews, Recommended | Plan 05 |
| Premium subscription | Plan 06 |
| Real sign-in, push and email, photo uploads, data retention and deletion, hosting, monitoring | Plan 07 |
| Team accounts, recipes and inventory tools, loyalty, paid placement, gifting, insurance, platform delivery | Not planned. The spec marks these as Later. |

In this slice every order uses the 16% marketplace rate.

---

## 6. Risks and open questions

1. **Maryland legal model.** Nothing in these plans settles whether the platform can intermediate cottage-food sales the way it's designed (MD1–MD3 in the readiness doc). The build runs in sandbox until that is resolved.
2. **Stripe structure.** "One platform charge, transfer to the maker later" is the sandbox choice. If counsel or Stripe require direct charges on the maker's account, the payment adapter and Plan 04 change. Plans 01–02 stay valid.
3. **Fees on refunds.** We assume Stripe keeps the card fee when we refund, so the maker bears it on a maker cancel. Reconciliation will confirm the real behavior.
4. **Unknown payments holding stock.** The spec leaves open how long to hold an item while a payment result is unknown. The sandbox holds until reconciled and then flags staff. You need to pick a time limit.
5. **Arabic copy.** It needs a named bilingual reviewer before any real customer sees it.
6. **Framework versions.** Expo and Next.js are installed at their latest versions at kickoff. If they need different React versions, the plan keeps them separate per app rather than forcing one.
7. **Effort.** The detailed plans are larger than the 25–41 engineer-day estimate in the first-30-days doc, because they include all the failure-path tests, and the second review added Task 15b, maker cancel in the apps and a required Stripe setup. Expect the lean team to need the upper end. Plan 02 Task 10 can no longer slip past day 30, so Task 8 (staff console beyond reconciliation) is the one to move into week 5 if needed.
8. **Stripe account.** Day 30 now depends on a founder creating the Stripe test account and handing over the test keys by about day 20. Without them, the day-30 sign-off can only be rehearsed.

---

## 7. What to approve before execution starts

- [ ] **Scope:** Plans 01 and 02 as the first build, and Plans 03–07 written later in the order shown.
- [ ] **Technology** (section 2), including installing Docker Desktop.
- [ ] **Proposed values** (section 2 table): accept them as sandbox test values, or give different numbers now.
- [ ] **Team split:** who is Engineer A (server) and who is Engineer B (apps), and whether the funded-team option applies.
- [ ] **Owners:** a named owner for each open decision-log row (Finance, Product, Engineering).
- [ ] **Arabic reviewer:** who it is, even if they review later.
- [ ] **Stripe:** which founder creates the Stripe **test-mode** account, and by when (required for the day-30 sign-off; target about day 20).
- [ ] **New remedy rules** (DL-26 to DL-32): accept them as sandbox values, or change them.
- [ ] **Execution style:** one helper agent per task with review between tasks, or step-by-step in one session with checkpoints.
