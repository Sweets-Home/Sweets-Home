# Sweets-Home
This will be a platform for connecting dessert lovers with its chefs

# Online Cook Portal | Implementation and expansion plan

**Founders' decision brief · 18 November 2026 · Working plan for approval**

Start with one order a founder can trace from a customer's phone to a maker's earnings. A customer finds a box of desserts, reserves the last unit, pays in test mode after the maker accepts, and gives the maker a pickup code. Both apps show the same result. Finance can explain the full charge, the maker's share and what would happen if the payment arrived twice. That is the first engineering milestone. Opening Maryland to paying customers is a separate decision.

## Read the plan by decision

| If you need to… | Open | What to look for |
|---|---|---|
| Decide what the product must do | [Requirements and backlog](requirements-and-backlog.md) | Page-by-page rules, customer and maker journeys, cash examples, release scope and acceptance evidence |
| Choose what the team will build | [Architecture and data](architecture-and-data.md) | Mobile and web clients, authoritative APIs, stock and payment transactions, Stripe alternatives and recovery |
| Decide which real users or transactions to admit | [Security and market readiness](security-and-market-readiness.md) | Maryland and UK decision records, data access, two-founder governance, store billing and safety coverage |
| Fund an iteration or open a market | [Delivery and expansion](delivery-and-expansion.md) | Phase budgets, staffing, unit economics, operating targets, pause authority and expansion gates |
| Assign work on Monday | [First 30 days](first-30-days.md) | Dependency-ordered tickets, owners, acceptance criteria and the first sandbox demo |

The requirement family `R15`, for example, corresponds to printed page 15 of the specification. Use the full requirement ID from the backlog on a ticket and on its test evidence. `P0` through `P6` identify delivery phases. An **Agreed** rule is a product commitment. **Proposed** values can be used as named test fixtures. **Validate before live** decisions control activation for the affected market or feature. **Later** items have a recorded trigger or dependency. Phase and decision status are independent.

## Baseline and conflicts resolved

The source of product authority is the **28-page Implementation Specification**, updated 18 November. The assignment refers to an older 27-page version. Printed page 28 controls renewal funding. The HTML demo and the earlier authority matrix provide scenarios and examples for testing. [Implementation Specification](https://chatgpt.com/library?file_id=libfile_fde3_f-014f19a2b70c81919ab597d87f9475f1_1faf6cc4d02081918ed1d12860d7a005&account_id=personal) · [Interactive demo](https://chatgpt.com/library?file_id=libfile_fde3_f-4bb534f9ed1c81918f75b54328d08649_1faf6cc4d02081918ed1d12860d7a005&account_id=personal) · [Earlier authority matrix](https://chatgpt.com/library?file_id=libfile_fde3_f-c1df4884f46081918b35f4c2c5d50d05_1faf6cc4d02081918ed1d12860d7a005&account_id=personal)

| Decision | Rule the team builds against | Evidence |
|---|---|---|
| D01 · Mobile and web | Build the mobile application first, with customer and maker web access and web administration on the same accounts, service, prices and permissions. Budget for both clients. Store approval gates public distribution. | pp. 1, 2, 25, 28 |
| D02 · Subscription renewal | After month one, the maker can authorize collection from eligible earnings, pay on the website, or turn off renewal. On an earnings shortfall keep Premium active for three days from the due time, show the shortfall, and collect the full invoice once if funds become sufficient. Website payment settles the same invoice. At unpaid expiry return to Basic and close collection for that period. The monthly clock runs independently of payouts. | pp. 18, 20, 25, 26, 28 |
| D03 · Confirmation and payment | Five minutes before exposing the request to a maker. In the manual path cancellation remains free until confirmation. Maker approval triggers full payment. Confirmation requires verified payment and committed capacity. A second five-minute window follows a definite payment failure. Earlier post-confirmation custom grace and preorder free-cancel proposals were superseded. | pp. 6, 9–11, 14 |
| D04 · Dispatch and delivery | A confirmed delivery order can be dispatched when the maker leaves, including early. The maker selects ZIPs and an optional circle **diameter**. An eligible address inside a selected ZIP but outside the circle can use pickup. A maker-authorized price/ETA is shown to the customer before payment. | pp. 12–14 |
| D05 · Source pricing | Only signup of a new platform account via a maker link creates the acquisition relationship. Preserve that maker–customer pair on return orders. Other makers charge normal marketplace commission. Count genuine qualifying referral orders toward the tier, and apply the tier rate to marketplace sales. | pp. 15–18 |
| D06 · Seller guidance and appeals | Deliver official guidance and record the maker's acknowledgment for the relevant jurisdictions. The platform still owns its market, safety and financial duties. Grant and review actions by named people inside the system. Both founders' earlier involvement requires the documented reconsideration path if adopted. | pp. 3–5, 21–23 |

## What exists today

| Inspected workspace path | Usable starting material |
|---|---|
| `output/cook-portal/Online-Cook-Portal-Implementation-Specification.pdf` and `cook-portal-work/implementation-spec/spec.txt` | Current product specification and editable source. Page numbers throughout this package refer to the PDF. |
| `output/cook-portal/Online-Cook-Portal-Demo.html`, `cook-portal-work/model.js`, `ui.js`, `demo.css`, `shell.html`, `build_demo.py` under the same work directory | Local scenario simulator, screen labels and model fixtures. Examples such as a fixed delivery fee cap must be reconciled with the current rules before reuse. |
| `cook-portal-work/qa/test_demo_vm.cjs` and `test_demo.cjs` in that directory | The existing in-memory suite passed during planning. It exercised 83 presets and eight simulated screen renders. This evidence covers the demo's behavior. Production API, database contention, native device, provider and restore tests are still to be implemented. |
| `output/pdf/online_cook_portal_authority_and_support_en.pdf` | Prior permission examples. Use pp. 21–23 of the implementation specification for current approval limits, actual-person independence and founder review. |

The supplied workspace contains prototypes and report tooling. Inspection found no application Git checkout, deployable marketplace backend, database migrations, production CI/CD configuration or infrastructure definition. The proposed stack and tickets therefore estimate a new application foundation. No live launch date has been set.

## Decisions for kickoff

| ID | Working decision and rationale | Accountable owner / next evidence |
|---|---|---|
| D07 | One TypeScript backend with explicit modules, a background worker and managed PostgreSQL/PostGIS. Use Expo/React Native for mobile and Next.js for web/admin. Start in one US hosting region. Atomic updates to units, reservations and money are more important at this stage than independent service deployments. | Engineering lead. Demonstrate two clients recovering the same order after a worker restart. |
| D08 | Six makers, three listings each, ZIPs **21236 and 21128**, four weeks of closed observation. Treat these as planning inputs. Confirm kitchen and destination jurisdictions, seller participation and orderable hours. | Operations founder. Produce a cohort roster, catalog and dated availability for both ZIPs. |
| D09 | Propose ready stock and pickup as the initial paid cohort. Add maker delivery once pricing, coverage, proof, support and operating-model checks pass. Stage dated preorders and custom amendments behind their own tests. This is a proposed release sequence requiring founder approval. The capability rules remain in the backlog. | Both founders. Sign the feature-by-feature activation sheet. |
| D10 | US first and UK next. Design for local currency, language, timezone, sources, authority and fees now. Every order has one currency and one maker. A new country has a separate domestic pilot. | Product and operations founder. Sign a market configuration with effective date and change history. |
| D11 | Model a lean team of two engineers plus two operating founders, or four engineers plus the founders and specialist support. Founders hold named in-system authority. Engineering capacity does not confer a refund, payout or investigation role. | Founders. Assign accountable people, weekly capacity, duty coverage and an initial spending envelope. |
| D12 | Use Stripe test mode for the first end-to-end slice. Test a separate charge per maker order. Select live charge owner, transfer route, dispute debits, consent and payout terms only after provider and market validation. | Finance founder and engineering lead. Sign a flow-of-funds diagram and reconcile a complete test settlement. |
| D13 | Proposed initial languages are English and Arabic. Build for RTL and accessibility from the first screen. Have makers review generated or translated listing content, and have bilingual reviewers approve transactional, legal and safety copy. | Product founder. Review the same receipt, timer and case in both languages on phone and web. |

**Commercial scope matters in a limited pilot.** Before inviting a maker, show the exact rates, referral eligibility, benefits and payout schedule that will apply. If the cohort is promised referral attribution or weekly discounts, activate the corresponding calculation, correction and statement flows first. If those flows cannot operate, seek founder approval for explicit pilot terms before enrollment. Delay the paid Premium offer until collection, grace, downgrade, entitlement replay and app-store presentation pass. Avoid enrolling anyone on terms the system cannot honor. See pp. 15–20 and 28.

## Critical path to first money

| Step | Dependency and exit evidence |
|---|---|
| 1 · Establish the test market | Named founder roles, seeded maker, versioned official guide acknowledgment, region, listing and one available unit. Customer and maker share backend identity and scoped access. |
| 2 · Commit an order safely | Snapshot amount and terms, reserve stock, wait through the submission buffer, record maker acceptance, verify the payment outcome and commit stock exactly once. The customer can reopen the same order on web. |
| 3 · Prove what happened to the money | Complete pickup by code, show the maker's payable, issue a linked receipt, replay duplicate events and reconcile a provider test balance. Demonstrate a failed sibling order in the same basket. |
| 4 · Exercise operations | Work a complaint, simulate a late capture/refund, a payout failure and a safety pause. Have the other founder review where required. Restore a backup and reproduce the ledger. |
| 5 · Authorize a limited live pilot | Resolve the Maryland direct-sale and payment model, item/fee tax treatment, platform and maker terms, data and safety arrangements, payment onboarding, refunds, bank settlement and staffed coverage. Approve each enabled route. |

Mobile/web design, the sandbox account, official-guide collection, jurisdiction and tax questions, the legal review of terms and maker availability can proceed in parallel. Provider uncertainty changes the adapter and launch decision. It need not hold up the stock model, receipts, two-client experience or synthetic ledger tests.

## Phase map

| Phase | Founders receive | Decision to advance |
|---|---|---|
| P0 · Feasibility | Agreed scope, two-client plan, risk owners and provider/jurisdiction questions | Fund the test slice and name the two operating founders. |
| P1 · Sandbox alpha | Working ready-stock purchase, protected inventory, verified handoff and reconcilable payable in test mode | Independent live-readiness approvals plus rehearsal for every enabled route. |
| P2 · Closed Maryland pilot | Orders and real settlements from a small, approved cohort in the two assumed ZIPs | Review at least four weeks. Extend if samples or repeat-purchase follow-up are immature. |
| P3 · Local public launch | Repeatable maker onboarding, dependable fulfillment, affordable support and positive contribution in the existing service area | Approve adjacent-area capacity and economics before opening the next area. |
| P4 · Additional US areas | A repeatable same-state launch and a separately reviewed new-state launch | Confirm domestic controls and country readiness before the UK cohort. |
| P5 · UK local pilot | Localized domestic orders, GBP, verified operating model, refunds and local support | Expand locally only on UK cohort evidence. |
| P6 · Further countries | Ranked candidate markets with a funded domestic pilot, local owner and usable pause/restart plan | Decide country by country. |

**Proposed first expansion gate.** Opening the pilot area to the public requires at least 100 completed pilot orders across the two ZIPs, enough buyers with 30 days of follow-up to evaluate repeat use, and the operational and financial gates in the delivery plan. A four-week pilot can finish taking cohort orders before the repeat cohort matures. Extend observation in that case. A good volume result cannot compensate for a money discrepancy or an unresolved safety or access issue. [Gate definitions and denominators](delivery-and-expansion.md)

## Where the founders' decisions are still needed

| Timing | Decision / evidence | What can continue |
|---|---|---|
| Kickoff | Assign team and owners, agree sandbox slice, proposed architecture, P2 feature scope and budget. Select representative mobile devices and nominate reviewers for English and Arabic. | Engineering can use named fixtures and mock services while commercial review proceeds. |
| Before accepting personal information from the cohort | Actual data map and lawful handling of addresses, allergy choices and evidence, contracts with providers, role access, retention, deletion and incident ownership. | Synthetic users and addresses in isolated environments. |
| Before the first paid food order | Maryland written assessment of the seller/platform and fulfillment model, relevant local rules, tax responsibility for lines/fees/delivery, operational coverage, reconciliation and provider configuration. Establish safe outcomes if a capture arrives after release or one founder is unavailable. | Sandbox payments, adverse-event rehearsals and maker draft workflows. |
| Before activating an optional workflow | Unknown-payment hold and retry limits, end of free cancellation after rejected reschedule, sourcing and timing of delivery quotes, referral anniversary and competing links, midweek thresholds, overlapping benefits and payout transitions, review and credit policies. Decide for the specific enabled feature. | Build policy versions, test alternative choices and keep a flag per market and feature. |
| Before collecting for Premium | Confirm each store/market subscription presentation and collection route. Define when a funding change takes effect and new terms for a later reactivation. Check deductions against the permitted provider arrangement. | Model a single monthly invoice, full-only collection, grace, Basic fallback and concurrency in test mode. |
| Before broader expansion | Validate candidate-country food model, payment rails, tax, privacy, localization, staffing and rollback. Split infrastructure only if a measured bottleneck or residency requirement justifies it. | Grow locally inside approved capacity and investigate the next area. |

## Experience benchmarks

Use a timed acceptance exercise on both clients. A customer with two maker orders should locate each order, identify who has to act next and open help for the correct item. A maker delivering personally should be able to communicate an updated ETA without implying continuous courier tracking. Uber Eats and DoorDash publish consumer guidance for finding order progress and order-specific help. These patterns informed the exercise. [Uber Eats order status](https://help.uber.com/ubereats/restaurants/article/check-the-status-of-my-order?nodeId=4148ea8b-c9d8-409d-b7bf-b2fcb019a498) · [DoorDash order tracking](https://help.doordash.com/en-us/consumers/article/customer-where-is-my-order?ctry=US)

For public APIs and expanding markets, X's documented per-user and per-application limits offer an operational reference. Apply scoped budgets to high-traffic discovery or messaging routes, explain when clients should retry, and protect financial reconciliation from public traffic spikes. Choose limits from our observed traffic. [X API rate limits](https://docs.x.com/x-api/fundamentals/rate-limits)

## Founder readout

The first milestone is a test order that both founders can follow from a phone to the maker's statement. In the proposed first-month schedule, day 12 demonstrates two buyers competing for the last tray. By day 30 the team aims to show the complete purchase and reconciliation. A $20 pickup with zero fixture tax should produce a $21.20 customer charge and a $16.80 maker payable at the standard marketplace rate.

At kickoff, choose staffing, sandbox stack, initial cohort scope and budget. Before the first paid order, verify the Maryland business and tax model, Stripe responsibilities, data handling, operational coverage and recovery. The first expansion decision is whether to open the two pilot ZIPs to the public after reviewing their actual fulfillment, repeat purchase, support load and contribution. Each subsequent geography gets its own readiness decision.
