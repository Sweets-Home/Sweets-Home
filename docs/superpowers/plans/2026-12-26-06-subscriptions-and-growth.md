# Plan 06 · Premium plans and renewal funding

Planning draft · 26 December 2026 · baseline [c8f0c86b](https://github.com/Sweets-Home/Sweets-Home/commit/c8f0c86b8c9ab7db4833a460e18708d15409b616) after #291. **No implementation, policy approval, deployment or collection is authorized by this document.** All task paths, endpoints, examples and checks below describe future work. No test result is claimed.

A maker must be able to see what Premium costs, choose how to renew, and recognize the same invoice in the website, app and payout statement. If the maker cannot pay, the storefront and ordinary food orders keep working. A retry, payout run or plan change must never spend the same earnings twice.

## 1. Authority and boundaries

Read the [original specification](../../../Online-Cook-Portal-Implementation-Specification-2.pdf) pp. 18 and 28 together with pp. 2, 4, 6–8, 16–17, 19–20 and 23–26. Use the [architecture and data model](../../../architecture-and-data.md) for the renewal command paths, period state machine and balance reservation. Use the [market readiness register](../../../security-and-market-readiness.md) for evidence ownership. The [roadmap](2026-11-19-00-roadmap.md) and [implementation plans, p. 12](../../Online-Cook-Portal-Implementation-Plans.pdf) assign this work after Plans 04 and 05. F03 is the engineering task in [first 30 days](../../../first-30-days.md), dependent on T12. F9 is its financial example in the [requirements register](../../../requirements-and-backlog.md). Use the [decision log](../../decision-log.md), especially DL-08, DL-46 and DL-48, for later founder decisions. Preserve [Plan 04](2026-12-14-04-finance-and-governance.md) money controls and [Plan 05](2026-12-17-05-maker-economics-and-trust.md) commission history.

| Source | Binding behavior or boundary | Tickets |
| --- | --- | --- |
| R18.01 | Basic is free with storefront and standard tools. Premium is optional. USD 29.99 monthly and USD 19.99 introductory price. Configurable markets, dates, maker offers, grants and free months. Quote and record the terms actually accepted. | 01–06, 15–19 |
| R18.02 | Offer length, grants, cancellation and access timing are proposals except where later approved. Respect existing commission and cadence transition rules. | 02–06, 11–13, 20 |
| R28.01 | Month one follows the offer or grant. Later months allow authorized earnings, website payment or cancellation. Monthly collection in full only. Remaining earnings follow normal payout timing. | 04–10, 12, 15–18 |
| R28.02 | Three days from due time with Premium active. Show shortfall, deadline and website option where permitted. Basic fallback and no late sweep of the closed debt. | 07–11, 14–18 |
| R28.03 | Single invoice and collection state. Serialize both routes with payout, cancellation and expiry. Reconcile uncertainty first. Keep amount, time, consent and journal linkage. | 01, 04–12, 14–16, 19–20 |
| R28.04 | Explicit route and reactivation terms. Validate presentation per app, region and program before distribution. Food ordering remains independent. | 11, 16–20 |
| R16.02, R17.02, R19.02, R20.01–02 | Dated benefits, no double savings, equal badge eligibility, separate deductions and payout visibility. | 06, 08, 12–13, 15, 20 |
| F03, F9, [accounting rehearsal](../../../delivery-and-expansion.md) | Prove exact balances, both settlement orders, lost replies, expiry and safe payout under contention. | 07–12, 20 |

**Already settled.** Keep the 6% buyer fee. On marketplace products, Basic earns 16/15/14% for 0–2/3–4/5+ qualifying orders for the following week. Premium earns 16/14/12% for the same week, including eligible earlier sales even on a last-day activation. Use the lower eligible rate once. Keep the Premium volume benefit through Sunday on midweek expiry. Referral orders count toward volume but never take the marketplace discount. The acquiring pair pays 8% in year one, then Basic 10% or Premium 8% at confirmation. Preserve the anniversary, historical corrections, grants' active benefits, earned savings and scheduled allocations. Changed cadence applies prospectively. Do not infer paid ranking or a badge advantage.

**Outside this release.** Plan 03 owns amendments and fulfillment. Consume committed outcomes when available. OCR, receipt storage, advanced production planning and aggregate insights need separate readiness and privacy work. Expose only delivered benefits. Plan 07 owns production identity, external delivery, deployment and store submission. The earlier Plan 05 iPhone and camera deferrals are not permission to distribute subscription prompts. A paid pilot needs signed terms, reconciled shadow results and relevant approvals. No new provider, live billing, store purchase or automatic payout.

## 2. Decisions for Abdulrahman and Ahmed

All seven rows are **recommendations awaiting approval**. They are independent choices. Prices, three days, funding in full and the Plan 05 rules above are fixed. The examples below assume these recommendations only for illustration. Record each accepted choice, owner, scope, effective version and date in the decision log before enabling the affected behavior. Leave a disputed feature off. No implied consent from silence.

| ID | What remains open | Recommended starting rule and reason | Blocks |
| --- | --- | --- | --- |
| D1 | Offer length, reuse and stacking | First three paid months at $19.99, then $29.99. One introductory enrollment per maker, no reset after lapse. Grants do not consume discounted months. A targeted offer replaces, never stacks with, a general one. Show the full schedule to prevent surprise renewals. | 02–05, 11 |
| D2 | First payment, grants, access and cancellation | Website payment for paid month one. Activate immediately on verified payment or on a dated grant start. Free access ends on the displayed date unless the maker explicitly enrolls. Allow scheduling a choice during month one for month two onward. No choice means no automatic renewal. Cancel future renewal at any time, keep the paid term and stop unpaid grace collection on cancellation. No routine prorating. Preserve error refunds and applicable rights. | 04–06, 11 |
| D3 | Billing clock and unpaid website invoice | Anchor monthly to the original local date and time in the enrollment market. Clamp short months and restore the original day later. Use the first valid time after a skipped local time and the earlier occurrence of a repeated time. Use 72 elapsed hours for grace on an opted-in unpaid renewal, including website-only renewal. Display the exact local deadline and offset. This avoids month drift and inconsistent expiry. | 03, 07, 09–11 |
| D4 | Funding changes, consent and reactivation | Changes before due apply to the next invoice. During grace let the maker settle this same invoice online, or explicitly authorize earnings for this invoice. Keep future preferences separate. No automatic card fallback. Obtain fresh consent for changes outside the accepted price schedule, route or terms. After lapse start a new term at the displayed eligible price with fresh consent, no arrears or new introductory allowance. | 04, 08–11 |
| D5 | Deductible earnings and payout defaults | Use only the same maker's released, unallocated, eligible balance within one currency and payout scope after mandatory deductions. Never take held, scheduled or in-flight money. At an exact tie give an already due authorized renewal priority over a new reservation. Use Basic every two weeks and Premium weekly on the market calendar once approved. Predictable statements without changing payout safety. | 08, 12 |
| D6 | Who can issue offers, grants and corrections | Scoped Administrator drafts offers and grants. Require a distinct platform Owner to publish a monetary change or grant, with reason, expiry and audit. Finance investigates and uses existing approved remedies for collection errors. Support reads a minimized timeline. Nobody consents on behalf of a maker. | 02, 05, 15, 19 |
| D7 | Which subscription actions ship on each surface | Make web the initial management and payment surface. Show status and earned benefits in mobile where permitted. Keep enrollment, external calls to action and earnings consent hidden per platform and region until reviewed. This keeps food checkout available while distribution is assessed. | 17–20 |

**Specialist and launch decisions.** Finance must confirm subscription tax treatment, revenue timing, fees, refunds, eligibility priority and any deduction agreement. Reuse a signed market payout calendar only. Page 20's Wednesday example, first payout, minimum, exact cutoff and DL-10's 48 hours are not newly approved. Legal and distribution reviewers must approve consent, cancellation notices and each platform/region flow using then-current terms. If any are unresolved, use labeled isolated examples only. No founder vote by itself establishes store compliance.

## 3. Delivery contract

Use the [lane records](../../delivery/agents/), [admission protocol](../../delivery/dispatch-admission.md) and [merge policy](../../delivery/merge-policy.md). These are proposed owners. Before dispatch, assign any new folders and migration numbers in writing. One ticket per branch and PR, one owner per path. Split shared registration into its owning lane if paths conflict. Only CX-4 edits contracts. Keep shared registry, route and sandbox files append-only. No changes to the original plans or existing migrations. Require rule 6 approval on the exact implementation revision for money, permissions, destructive changes or production configuration, plus independent QA and protected checks.

All tasks are P1 prerequisites for this optional feature except P0 integrity work (01, 04–12, 14, 20). Use extra-high reasoning for money, authority, concurrency and migrations, high for integrated clients and evidence. A number in **After** means the corresponding P06 ticket. Work in numeric order is valid. Independent paths can progress together after prerequisites. First prove F9 in isolation through 12. Do not expose enrollment until the full chain is ready. Then verify benefit integration, jobs and reads through 15. Freeze the contract before client acceptance. Test the mobile experience alongside web. 20 closes the integrated candidate.

**Common test protocol.** Write the named failing test first. Capture the failure, make the smallest change, rerun it and adjacent regressions. Record exact commands and results, changed paths, API examples, known gaps, reviewer and next task in each handoff. New files below are suggestions, not existing tests. API paths start at `apps/api/src/`. Use a separate PostgreSQL 16/PostGIS database per destructive test, injected clocks and synthetic personas with a fake provider. Retain test databases. Never sweep, reseed shared data, read private configuration or send external notifications.

| Suite | Future focused command from repository root |
| --- | --- |
| A(name) | `npm test -w @sah/api -- test/plan06/<name>.test.ts` |
| C(name) | `npm test -w @sah/contracts -- plan06/<name>` |
| W(name) | `npm test -w @sah/web -- plan06/<name>` |
| M(name) | `npm test -w @sah/mobile -- plan06/<name>` |

Substitute the named file stem without brackets. Use repository harnesses and workspace test locations. Add a browser journey and installed-device evidence where requested. No claims of device, human or provider execution from unit tests.

**Data and time.** Use integer minor units, explicit currency, UUID references, effective and recorded instants, market zone, scope and version. Use half-open coverage intervals. Keep separate subscription, renewal preference, invoice, attempt, entitlement and payout states. Never treat a canceled renewal as immediate removal of a paid benefit. An unpaid grace period remains active until settlement, effective cancellation or expiry. At the deadline, a newly initiated collection loses. If an earlier attempt is unresolved, freeze further collection and reconcile the actual result and its effective time. No silent extension, retrospective debit or second invoice.

**Commands and concurrency.** Resolve actor and maker on the server. Recheck role, scope and consent inside the committing transaction after lock waits. Require a command key bound to actor, scope and canonical payload plus expected version. Repeat identical commands with their receipt, reject changed payloads and stale writes. Enforce invoice and posting uniqueness independently of caller keys. Preserve existing response wrappers. Use 401 for authentication, 403 for denied actions, non-disclosing 404 across makers, 409 for conflicts and 422 for invalid input. Reads never collect. Persist state, audit and outbox atomically. Serialize on the existing payout scope before locking affected plan, invoice and payable rows in stable order. Prove no reverse lock order with Plan 04/05. Never hold database locks over a provider call. Use a durable claim first and verify it again on response. Disable competing automatic card retries for the same period. Confirm provider support and authority over the actual balance source before any external integration. Uncertain attempts block another route until resolved.

## 4. Task cards

There are **21 tickets** in 20 numbered groups. P06-19A and P06-19B separate the staff UI and the shared server wiring. Each has its own admission and review.

### P06-01 · Add durable subscription records
**CX-1 · After integrated Plans 04 and 05 · A(upgrade)**

- Reserve the next migration in `db/migrations/`. Model versioned offers and grants, maker agreement and periods, consent and route history, invoices, attempts, payable allocations, journal links, event deduplication and exceptions. Use matching maker, market and currency references. Snapshot amounts and terms. Preserve corrections by adding records.
- Enforce one renewal per maker and coverage interval even across competing subscription IDs, one active collection claim per invoice, one successful settlement and one journal per settlement. Reject overlapping paid and grant coverage unless a reviewed transition closes the prior interval. Distinguish zero-value grant records from cash receipts.
- **Prove** a populated pre-upgrade copy and empty database upgrade identically. Interrupt and retry. Existing orders, balances, allocations, fixture entitlements and journals compare unchanged. Duplicate period, wrong-currency allocation and second settlement fail at the database boundary. Turning off the feature keeps history readable.

### P06-02 · Version the offer catalog and grant authority
**CX-1 · After 01 · D1, D6 · A(offers)**

- Under `modules/markets/` define price, currency, qualifying window, enrollment start/end, discounted period count, renewal schedule, scope, maker target and grant dates. Distinguish enrollment closing from the individual discount ending. Resolve maker before market before default. Reject equally specific conflicts and invalid dates.
- Separate draft, approval, publication and retirement. Check current authority twice, record reason and old/new versions, reject self-approval. Retiring an offer prevents new enrollment without rewriting an accepted schedule. No arbitrary entitlement overrides.
- **Prove** exact start and exclusive end, two markets, expired authority, concurrent publication and a targeted maker. A targeted offer never leaks or stacks. An existing quote remains traceable but must be refreshed if its payable terms changed.

### P06-03 · Quote and calendar calculation
**CX-1 · After 02 · D1, D3 · A(quote)**

- Under `modules/markets/` derive eligibility from enrollment and grant history. Return a versioned, expiring server quote with due now, tax and total, coverage, offer close, individual discount end, exact next amount/date, first full-price renewal, zone, cancellation and funding alternatives. Basic is always selectable.
- Persist the anchor day and local time separately from each computed due instant. Compute from the original anchor, never by adding 30 days. Snapshot the zone even after the maker moves. A changed or expired quote requires a fresh preview and explicit acceptance.
- **Prove** Jan 31 → Feb 28 → Mar 31 and leap-year Feb 29, a DST gap and repeat, and a last-minute enrollment. Under D1, a Jan 1 start bills 1999 in January, February and March and 2999 on April 1. Show February as the first renewal, not April.

### P06-04 · Record maker consent and funding choices
**CX-3 · After 03 · D2, D4 · A(consent)**

- Under `modules/payments/subscriptions/` record accepted quote, maker actor, locale, rendered agreement version, amount schedule, frequency, funding scope, effective time and revocation. Keep paid enrollment separate from recurring earnings consent. No preselected deductions. Website payment authorizes the stated invoice only.
- Allow maker-only command paths for choosing or revoking future funding, stopping renewal and authorizing one eligible invoice. Show the affected period before confirmation. Separate immediate revocation from future preferences. A changed price outside the accepted schedule requires new consent.
- **Prove** another maker, staff impersonation, stale quote and stale preference cannot authorize payment. A lost reply returns one receipt. A repeated key with a different route fails. Missing choice at paid term end produces no debt or unauthorized sweep.

### P06-05 · Enroll, grant and settle month one
**CX-3 · After 04 · D1, D2, D6 · A(enrollment)**

- Create a pending agreement and distinct initial invoice from the accepted quote. Prepare a website attempt through a fake-only payment interface with stable reference and amount. Use the shared settlement transaction for verified success. For a grant record zero due, issuer, approval, coverage and no deduction consent or payment attempt.
- Activate access only after final payment evidence or a valid grant start. A definitive failure leaves Basic available. Hold ambiguous results for 10. Do not enable the route until 10 and 11 are integrated. Schedule grant-ending notices and require paid opt-in at conversion.
- **Prove** one payment after double-click and replay, failed first payment, grant start/end, expired grant approval and paid conversion. Two concurrent enrollments produce one agreement. No free-to-paid conversion without consent and no fictitious zero-dollar provider charge.

### P06-06 · Supply effective plan history to Plan 05
**CX-2 · After 05 · D2 · A(entitlements)**

- Integrate with `modules/orders/plan-facts.ts` and migration 031's `entitlement_facts`. Emit dated Basic, Premium, grant, grace and fallback changes using the existing basic/premium values plus provenance. Revise an open-ended predecessor before adding its successor. Preserve earlier revisions and known-at replay.
- Keep one authoritative timeline for enrolled makers. Establish an explicit, evidenced Basic starting fact for a newly provisioned maker. Missing, conflicting or incomplete historical facts still require review. Never overwrite fixtures, assume a missing record means Basic or deny ordinary storefront use because a subscription screen is unavailable.
- **Prove** an order just before, at and after each boundary resolves once. Replaying a source event does not create a second interval. A late correction preserves the as-known decision and schedules a controlled recheck. Disabled billing leaves existing order behavior unchanged.

### P06-07 · Materialize one monthly renewal
**CX-3 · After 04–06 · D3, D4 · A(invoice)**

- In `modules/payments/subscriptions/` derive the next covered interval and amount from the accepted schedule. Persist due time, grace end, currency, applicable consent and version. Reuse the enrollment's first-invoice model. Do not issue renewals from a payout run or start grace from a delayed worker.
- Handle declined renewal, canceled renewal, expired grant and no choice separately. An opted-in website invoice remains payable without automatically charging a stored food card. A missed worker run reconstructs the original deadline and skips closed periods without collecting back months.
- **Prove** two workers, a restarted process and a shifted payout cadence create one invoice. Amounts at the last discount and first regular month are correct. No renewal arises before coverage starts or after cancellation.

### P06-08 · Collect the full invoice from eligible earnings
**CX-3 · After 07 · D5 · A(earnings)**

- Extend `modules/ledger/payouts/` eligibility under the existing payout scope lock. Compute documented spendable balances after refunds, holds, disputes, adjustments, recoveries and prior allocations. Exclude tax, buyer credit, pending handoffs, other makers, other currencies and committed payout amounts. Use stable oldest-eligible ordering within scope.
- Recheck consent, due interval, amount, prior claims and available funds. When short, take and reserve zero. If future earnings movement is external, reserve the entire amount and fence reuse until confirmed. A reservation alone is never a settled deduction. No external bank pull is allowed to cover a shortfall. When covered by verified internal value, link payable portions totaling the full invoice, a balanced journal and settlement, leaving the rest available. Never alter food order totals. Fence incompatible payout workers before enabling this path.
- **Prove** 1998, 1999 and 2000 cents produce respectively no deduction, exact deduction and one cent left. Run F9 below. Add a hold between preview and commit. Race a new refund and make any post-settlement reversal a separate auditable remedy.

### P06-09 · Run grace, reminders and fallback
**CX-3 · After 07–08 · D2, D3 · A(grace)**

- Start grace at due for an authorized underfunded renewal or unpaid opted-in web invoice. Show due, shortfall, route and exact deadline. Preserve Premium. Re-evaluate after committed earnings changes and on bounded catch-up checks. A website-only invoice must never become an earnings debit by itself.
- At expiry, serialize with collection. Close confirmed unpaid debt, remove pending collection work, emit Basic fallback and retain paid history. A pending external result goes to 10. Deduplicate notifications by invoice, reason and deadline. Suppress stale reminders after payment, cancellation or expiry.
- **Prove** one instant before, exactly at and after the deadline, including a daylight transition. Late funds and stale jobs cannot collect. Check grant end without opt-in, successful late-in-grace settlement, no duplicate reminder and no lost days added to the next monthly anchor.

### P06-10 · Pay the same invoice online and resolve ambiguity
**CX-3 · After 05, 07–09 · D4 · A(website)**

- Extend the fake provider port and callback processing in `modules/payments/`. Website claims the existing invoice before a provider operation. Match provider scope, reference, currency, amount and invoice. Keep subscription payments separate from food checkout, tips and maker transfers. Store sanitized references only. A late confirmation of an on-time payment restores continuous coverage through an auditable correction. Never release another attempt merely because a claim lease expired.
- A verified payment closes pending earnings work. Failed or abandoned UI alone cannot release an uncertain attempt. Reconcile using authoritative evidence before retry or switching. A confirmed failure can reopen only an eligible invoice. Quarantine duplicate external success, wrong amount and post-deadline anomalies for Finance. Never issue a second entitlement or silently absorb excess cash.
- **Prove** browser close after success, out-of-order events, duplicate callbacks, timeout before and after provider acceptance, conflicting evidence, canceled attempt and delayed success across expiry. Verify one invoice, one recognized settlement, one journal, one entitlement interval and traceable exceptions.

### P06-11 · Switch, cancel and reactivate
**CX-3 · After 09–10 · D1–D4 · A(transitions)**

- Expose a preview showing current coverage end, any active invoice, changed method, precise effective date and what still can settle. A switch affecting future months leaves a settled invoice unchanged. Revocation fences queued earnings attempts. An in-flight website claim remains under reconciliation until resolved.
- End a canceled paid plan at the displayed boundary. End a grant without opted-in conversion. For a canceled unpaid grace period, close the open obligation under D2 after resolving claims. On reactivation show current eligible terms and require a new acceptance and period. Retain prior invoices, cancellations and original discount history.
- **Prove** cancellation before due, concurrent deduction, post-settlement cancellation, website payment during grace, multiple route switches and reactivation after expiry. The transaction that commits first determines the receipt. Reopen from another client and confirm consistent effective times.

### P06-12 · Protect payout allocation and dispatch
**CX-3 · After 08–11 · D5 · A(payout-races)**

- Use `modules/ledger/payouts/inputs.ts`, `eligibility.ts`, `calendar.ts` and the existing execution and retry paths. Stamp cycle version at allocation. Apply plan changes only to future allocations. Revalidate a stale preview before batch commit and reconcile reserved or uncertain sends before releasing anything.
- Both paths must use the same available balance and lock order. Preserve batch, attempt and bank reference through retry. A payout return restores eligible value once only when verified. Never move an existing allocation to an earlier run. Preserve Finance's explicit sandbox start requirement.
- **Prove** both commit orders against schedule, dispatch, failure recovery, plan changes and holds on separate connections. One payable dollar cannot back both actions. Remaining earnings stay on the correct cycle. A held, sent or unresolved payout is never used as fresh balance.

### P06-13 · Rehearse Plan 05 commission transitions
**CX-3 · After 06, 11–12 · A(benefits)**

- Connect the real subscription events to `modules/ledger/tiers/` and existing commission snapshots. Re-evaluate affected weeks, selecting the best eligible rate once. Preserve qualifying referrals at their own rates, original snapshots, policy versions and historical adjustment links. Do not switch on dormant producers.
- **Prove** Thursday and last-day activation with three eligible marketplace sales and two referrals. A $100 eligible marketplace base originally at $16 ends at $12 with one $4 benefit. If Basic already yielded $14, only $2 more is due. No stacked $6 reduction.
- Exercise a midweek downgrade, year-two referral before and after fallback, unresolved payment and a full product refund after downgrade. In the five-to-four Premium example final commission is $14, a $2 correction from $12. Repeat Basic's $14 to $15 example. Require the existing correction, offset and recovery controls before any debit.

### P06-14 · Register workers and deliver notices safely
**CX-1 · After 09–13 · A(workers)**

- Append only to `jobs/registry.ts` and use the existing outbox, leases, platform notifications and worker capability checks. Plan due, eligibility change, grace deadline, grant end, reconciliation and entitlement projection jobs. Make each independently replayable. Fence unsupported or disabled workers before claiming attempts.
- Separate registration from production. Default scheduling and provider execution off. Define bounded catch-up pages, checkpoints, retry limits, warning ownership and manual investigation. Notify in English and Arabic for activation, next amount, shortfall and local deadline, route change, payment, cancellation and expiry. Store delivery attempts separately from settlement.
- **Prove** incompatible workers cannot claim, duplicate delivery does not collect, late alerts are suppressed, failed jobs do not starve other makers, crash after commit is recoverable and a restored database can be read without sending. Use local notification sinks only.

### P06-15 · Statements, reconciliation and staff investigation
**CX-3 · After 10–14 · D6 · A(reconciliation)**

- Add read models under `modules/ledger/statement.ts` and scoped operations modules. Maker sees plan, current period, renewal choice, amount, deadline, deduction line, balance remaining, next scheduled payout and timeline. Website receipts and payout statements share the invoice reference. A web payment never appears as money deducted from earnings.
- Finance matches invoice to attempt, consent, effective plan, journal, payable portions, provider evidence and payout allocation. Expose exceptions for unmatched success, expired uncertainty, stale consent and duplicates. Use authorized investigation and compensating entries rather than editing records. Support sees only permitted history. Audit actions without payment details.
- **Prove** totals reconcile to the cent by maker, market, currency and period across both funding routes. Rerunning reconciliation does not duplicate exceptions or erase explanations. Cross-maker requests disclose nothing. A role expiring during review cannot act. Verify separate food, subscription and tax totals.

### P06-16 · Freeze the shared API contract
**CX-4 · After 02–15 · C(subscriptions)**

- Own `packages/contracts`. Collect actual versioned examples from server handoffs. Define strict quote, terms, agreement, funding preference, invoice, collection, statement, notice and staff responses. Include explicit unknown, expired, disabled and reconciliation outcomes. Keep identifiers and scope validated, timestamps offset-aware and money integer-valued.
- Proposed interface under `/v1` for review. Maker reads subscription, quotes, individual invoices and statement. Commands accept a quote, select funding, start website payment, stop renewal and reactivate. Staff reads offers and exceptions, submits versions and approves independently. No generic route to mark paid or grant authority. Keep server handlers in owning modules and queue shared route registration for 19.
- **Prove** endpoint examples round-trip in both clients. Reject mismatched maker, invoice, total, currency, version and impossible state. Example F9 during grace has dueMinor 1999, eligibleMinor 900, shortfallMinor 1099, collectedMinor 0 and one deadline. A lost response requires reading that resource before another command.

### P06-17 · Mobile maker experience and store review matrix
**CL-1 · After 16 · D7 · M(subscription)**

- In `apps/mobile` add a localized maker plan summary, accessible benefit comparison, dated terms, renewal status and statement details. Render only permitted controls. Default unknown region or unsupported distribution to the approved conservative experience. Do not embed checkout, web prompts or earnings consent without explicit permission. Food ordering remains unaffected.
- For each Android and iOS market record app version, channel, platform program, review date, applicable policy link, reviewer and permitted status, price, external link, payment and deduction actions separately. Plan 07 must verify and sign this before distribution. Keep unreviewed actions hidden across navigation, notifications and link entry.
- **Prove** English and Arabic, large text, signed amounts, screen-reader focus and one announcement per outcome. Test backgrounding, offline reopen, expired sign-in and account switching. Verify the same invoice as web on an installed Android build. Record iOS and VoiceOver separately when available. A simulator or browser never proves installed acceptance.

### P06-18 · Web maker enrollment and self-service
**CX-4 · After 16 · D1–D5 · W(maker-subscription)**

- Under `apps/web/src/` show free Basic, targeted offer, price now, renewal schedule, offer expiry and paid-through date. Present explicit, separate choices for monthly earnings consent, website payment and stopping renewal. Provide a durable receipt and show the effective outcome before confirmation. No renewal box preselected.
- Display grant expiry, unpaid shortfall, exact deadline, payment pending, retry only when safe, canceled coverage and a fresh reactivation quote. Use the shared command identity across reloads. Do not trust a redirect as payment success. Keep urgent actions keyboard reachable in both languages.
- **Prove** a grant never silently charges. At 200% zoom and narrow width, compare terms at quote, confirmation, invoice and statement. Two tabs, lost reply, close during provider action, language change, sign-out and expired consent cannot duplicate a charge or reveal another maker's history.

### P06-19A · Staff screens
**CX-4 · After 16 · D6 · W(subscription-admin)**

- In `apps/web/src/` build role-limited offer draft, impact preview, independent approval, dated grant and investigation views. Show affected maker scope, prior version and effective dates. No staff impersonation, raw provider payload or unapproved money command. Use contract fixtures until registered.
- **Prove** another administrator cannot see a different market's offer. Check two open tabs, stale preview, denied self-approval and a reasoned rejection. A failed save retains the draft and a retry cannot publish twice. Repeat keyboard and amount checks in Arabic.

### P06-19B · Register and isolate the complete sandbox
**CX-1 · After 14–18 and 19A · D6, D7 · A(routes)**

- CX-1 appends route registrations in `routes.ts` and optional isolated scenario hooks under `sandbox/`. Require fake-provider and explicit sandbox flags, matching worker capability and approval state. Disabled reads explain unavailability safely. Do not register real billing or change shared settings. Give each owner a separate branch, PR and review.
- **Prove** direct requests enforce scope regardless of UI. Exercise revoked role, maker-specific offer, duplicate grant, concurrent approval and an exception without evidence. Test disabled, mixed-worker and restored modes, then the enabled isolated flow with actual API, clients and notification sink.

### P06-20 · Integrated acceptance and rollback rehearsal
**Independent QA · After 01–18, 19A and 19B · A(integrated), plus section 6**

- Pin base, head, source tree, migration set, fixture hashes, app builds and flag state. Rehearse upgrade, read-only restore and rollback by disabling new claims, draining or reconciling outstanding work and keeping paid access and history readable. Never drop financial evidence. Verify recovery after restart, duplicate jobs and manual investigation.
- Independently run F03/F9 and every drill below with raw evidence kept private and redacted summaries linked. Run focused suites, root `npm run typecheck`, `npm test`, web production build and `git diff --check`. Require passing hosted checks. Re-run affected [Plan 04 rehearsals](../../delivery/qa/plan04-final/F04.md) and [Plan 05 verification](../../delivery/qa/p05-close25h/FINAL-VERDICT.md) against the candidate. The prior offline checker alone cannot validate new code.
- **Exit** only after independent Finance and client review of the integrated candidate, accepted policy versions and protected merge. Record PASS, FAIL or BLOCKED for every requirement with an owner and precise next action on gaps. Missing evidence stays open until performed or explicitly deferred for a named scope. A sandbox pass never authorizes external collection, store release or full A01–A12 acceptance.

## 5. Interface checklist for the server and client handoff

The two renewal command paths follow the architecture register. Other paths are proposals. All share the `/v1` prefix. Align existing route conventions before locking C(subscriptions). Return the same invoice identity, money, state version and permitted actions on subsequent reads. No client supplies an authoritative price, actor or balance.

| Command or query | Input, output and acceptance rule |
| --- | --- |
| GET /maker/subscription | Read coverage, active benefits, renewal preference, upcoming rate and next payout date. Explain missing or unresolved state without starting a collection. |
| POST /maker/subscription/quotes | Offer selection and locale → quote reference, versioned terms and schedule, validity and billing anchor. No enrollment. |
| POST /maker/subscription/enrollments | Quote reference, terms version and explicit acceptance → pending first invoice or effective grant. Revalidate price, ownership and expiry. Reactivation uses this path with a new quote. |
| POST /plan/renewal-preference | Method, effective period, explicit consent version and optional invoice scope → changed preference receipt. Show which invoice is affected. |
| POST /maker/subscription/cancellations | Expected version and observed coverage → paid-through date, stop time and any reconciliation hold. Repeat returns the same outcome. |
| GET /maker/subscription/invoices/{id} | Return due, paid, eligible and shortfall separately, deadline, next step, settlement and statement references. Never expose bank details or another maker's data. |
| POST /renewal-invoices/{id}/web-payment | Invoice version and command key → current authorized attempt or already settled state. Replay returns the latest state alongside the original receipt. Return 409 while a different route is unresolved. Return no duplicate checkout after an unknown result. |
| POST /ops/subscription-offers and POST /ops/subscription-offers/{id}/decisions | Scoped proposal and distinct decision with reason and expected version. Treat grants as explicit dated, targeted proposals. |
| GET /ops/subscription-exceptions | Scoped cursor page with reason, evidence reference, age, status and next permitted action. Use separately authorized existing Finance workflows for remedies. |

## 6. Acceptance workbook

Use a controlled clock, independent sessions, restartable workers and synthetic two-maker fixtures. Reset only by creating a new isolated database. Freeze the approved scope, plan terms, market calendar and currency. For each race pause both connections at a barrier, release each side first in separate histories, repeat with concurrent release, then verify with a fresh reader and again after restart. Replaying identical events must not change the final balances.

| Drill | Setup and action | Required committed outcome |
| --- | --- | --- |
| E1 · Pricing | Basic, eligible, targeted, expired, grant and already-paid makers. Enroll at exact boundaries. Change an offer before acceptance. | Free remains free. Stale quote cannot charge. Initial and renewal amounts and dates match across surfaces. One immutable agreement. |
| E2 · F9 shortfall | Due $19.99. Maker A has $9 available and $25 held. Add unrelated tax and maker B balances. Release a further $13 within grace. | Initially $0 taken and $10.99 short. Premium active, exact deadline shown. Then $22 available funds one $19.99 deduction. $2.01 remains for normal payout. Held $25, tax and B unchanged. |
| E3 · Website first | Repeat E2 but settle online during grace before new earnings. Deliver the success twice and run earnings again. | Same invoice paid once, no deduction, $22 remains available after the $13 arrives. No second extension or late collection. |
| E4 · Earnings first | Fund earnings at due, then resume stale website checkout. Race provider claim versus earnings commit in both orders. | One winner. A stale command returns the paid or pending state. Separate unexpected external cash is quarantined and reconciled. |
| E5 · Grace boundary | With D3 due 1 March 2027 15:00 UTC, poll just before, at and after 4 March 15:00 UTC. Repeat across a DST change. | Deadline always comes from due time. Confirmed unpaid expiry returns Basic, with no retroactive debit. Unresolved payment remains fenced pending evidence. |
| E6 · Cancellation and switching | Cancel before due, in grace and during a provider timeout. Change future funding and revoke consent while a job waits. Reactivate after lapse. | No canceled-period deduction. Preserve paid coverage and prior benefits. In-flight outcomes reconcile once. Fresh quote, new period and no collection of closed arrears. |
| E7 · Payout race | Use $22 available with concurrent eligible payout, renewal, refund and hold changes. Repeat with a scheduled batch and an uncertain send. | No double use. If subscription precedes a new batch, at most $2.01 remains allocatable. If $22 is already reserved, $0 is available to renew. No second bank send. |
| E8 · Benefits | Activate Sunday, expire midweek, cross the referral anniversary, then refund a qualifying order after downgrade. | Match 13 and DL-46/48. Original and correction totals reproduce from dated facts. Same rating rules, no rewrite of completed receipts. |
| E9 · Permissions | Two makers, two markets, Administrator, Owner, Finance, Support and revoked staff. Repeat commands under a different actor. | No foreign receipt or actionable link. No self-approval, consent substitution, change after expiry or hidden privilege from a previous role. |
| E10 · Operations | Restart before and after a settlement commit. Repeat events, suppress external sends, disable workers, restore an isolated backup. | One balanced posting per actual collection, no unexplained balance, notifications deduplicated, exceptions visible, existing food jobs unaffected. |
| E11 · Experience | Compare installed and web status, AR/EN amounts and dates, accessible focus, screen-reader speech, interrupted sessions and both food checkout paths. | One shared state. No clipped critical controls or leaked data. No forbidden action per platform. Name untested combinations and retain manual evidence separately. |

**Evidence to attach.** For each result record requirement, ticket, expected and observed values, actor aliases, market, effective times and zone, consent and policy versions, synthetic invoice and journal aliases, before/after balance categories, attempt sequence, build, device, locale, reviewer and artifact. Redact account and provider details. Any mismatch, duplicate debit, unauthorized consent or unexplained residual blocks collection and requires a reproducible case. Keep the original F9 result separate from the architecture variant. In that second history $12 available leaves $7.99 short. A further $8 allows exactly $19.99 once, leaving $0.01. If website payment owns the claim first, fence the earnings and retain all $20 after verified web success. Deliver a final decision log, trace matrix, reconciliation export and disable/recovery runbook for independent review.
