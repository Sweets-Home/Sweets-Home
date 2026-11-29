# Architecture and data

[Plan index](README.md) · [Requirements and examples](requirements-and-backlog.md) · [Security and market activation](security-and-market-readiness.md) · [Rollout and operations](delivery-and-expansion.md) · [First 30 days](first-30-days.md)

**Decision for the first build.** Ship the ready-stock pickup journey on the mobile app first. Give the web application and staff console access to the same accounts, seller orders, receipts and actions through one API. A database transaction records the verified payer outcome, the stock movement and the corresponding accounting entries together. Build and demonstrate this in P1. A sandbox integration and a technically valid charge give no evidence that the seller model is approved in Maryland. P2 needs a separate signed decision on the actual commercial, tax, banking and food-sale arrangement. References to pages below use the 28-page specification updated 18 November 2026.

## 1. Runtime and ownership

| Design choice | Recommended P1/P2 decision | Alternative, cost and reason to revisit |
| --- | --- | --- |
| Buyer and maker | Expo/React Native for iOS and Android, Next.js for the responsive site, public indexed pages and private staff console. Share TypeScript OpenAPI client, policy wording, translations, telemetry schema and fixture scenarios. Draw native and web screens independently. | A universal Expo frontend reduces presentation code and fits a very lean team. Choose it for the site only after validating public SEO, dense staff tables, accessible forms and subscription web checkout. Swift/Kotlin add two release and QA tracks. Consider when measured native accessibility/device limits block validated features. |
| API and jobs | One versioned Fastify modular application, one API process type and one background-worker process type. Use ordinary HTTPS and PostgreSQL transactions. A single repository can keep mobile, web, API and shared contracts in separate build targets. | Django plus a worker is credible if the founding team has stronger Python skills and needs a faster admin start. Its type contracts still need generation. Functions per endpoint reduce pilot idle spend but multiply transaction, timeout, deployment and identity boundaries. Avoid separate payment and inventory services at kickoff. |
| Hosting | Single US region. Managed container hosting for API, web and worker. Managed PostgreSQL with PostGIS, point-in-time recovery and standby before paid pilot. Private object storage for evidence, public approved catalog images served via CDN, managed identity via OpenID Connect, transactional email and device push. Limit application database access to private endpoints and service-specific credentials. | A single self-hosted VM lowers the invoice but gives founders patching, failover and recovery work. A fully managed backend-as-a-service can host PostgreSQL/auth/storage while preserving the API as sole transactional writer. Prove database export, override permissions, retention and restore before selecting a vendor. |
| Caching, jobs and search | CDN cache only public pages/assets, keyed by market and language. SQL full-text/trigram for discovery, B-tree facets, PostGIS coverage, Postgres outbox/due-job table with bounded leases. In-process public metadata cache has a short TTL. Edge request limits plus durable application limits for high-risk actions. | Add Redis for distributed short-lived throttles/cache when edge and SQL counters miss latency targets. Dedicated search, external queues, services or shards require the signals in §9. Each cache is rebuildable. |
| Ownership and exit | Team owns policy, pricing, routing, approvals, ledger and reconciliation. Providers own infrastructure operations or external payment facts within contract. Save data exports, contract tests, signed restore evidence and versions of webhook schemas. Provider adapters expose domain outcomes. | If identity fails, stop new sign-ins and sensitive actions. If routing fails, offer verified pickup or an already valid agreed quote. If funds status is unavailable, display verification in progress. Persist in-app notices when push/email fail. Rebuild read-only derived data from authoritative writes. |

Framework and database design references checked 18 Nov 2026. [Expo](https://docs.expo.dev/) · [Next.js](https://nextjs.org/docs/app) · [Fastify](https://fastify.dev/docs/latest/) · [PostgreSQL row locking](https://www.postgresql.org/docs/current/explicit-locking.html) · [PostGIS geography distance](https://postgis.net/docs/ST_DWithin.html)

### Launch deployment

```mermaid
flowchart TD
  Mobile["iOS and Android"] --> Edge["Edge / TLS"]
  Browser["Customer, maker and staff browsers"] --> Edge
  Edge --> Web["Next.js web and admin"]
  Edge --> API["Fastify API"]
  Web --> API
  API --> DB["Private PostgreSQL / PostGIS"]
  Worker["Job and reconciliation worker"] --> DB
  Worker --> PSP["Stripe, notifications and routing"]
  PSP -->|"verified payment events"| API
  API --> Media["Object store / signed access"]
```

Use separate test and live provider accounts or isolated modes, secrets, queues, databases and evidence buckets. In P1, all identities, taxes, support evidence and money fixtures are synthetic. P2 runs signed mobile builds and server revisions in the same market with version-compatible endpoints. A market switch stops *new* submissions and leaves in-flight, recovery and support routes available.

### Country deployment when warranted

```mermaid
flowchart TD
  Clients["Mobile / web"] --> Route["Market router"]
  Route --> US["US transactional deployment"]
  Route --> UK["UK transactional deployment"]
  US --> USData["US database, media and ledger"]
  UK --> UKData["UK database, media and ledger"]
  Policy["Signed versioned policy releases"] --> US
  Policy --> UK
  US --> Metrics["Approved aggregated operating metrics"]
  UK --> Metrics
```

This is a possible P5/P6 topology. A country can also run on the shared stack if provider and privacy agreements permit it and load remains inside the tested envelope. Pin the order's country, settlement merchant, currency, ledger, region and market at creation. Route recovery using that stored owner when a customer travels. Exact evidence and bank data remain within their approved boundary. A global identity link, cross-border support access, analytics exports or backup location each require an explicit approved basis. Restore locally first and change routing only after balances, event cursors and access controls agree.

## 2. Module contracts and authority

| Module / owning writes | Record of truth | Command/interface, consumers and boundary |
| --- | --- | --- |
| Identity, markets and guidance | Person/account, role/scope grant, market activation, kitchen, versioned guide/agreement acknowledgment | Resolve actor and effective scope at request time, double-check sensitive command at execution. Serve guide based on kitchen and selling area. Preserve versions, receipt and source authority. Maker declares eligibility. Safety holds and market switches can independently block sale. |
| Catalog, offer and inventory | Versioned listing/variants, capacity bucket, hold, stock movement, quote version | Publish validated versions. Return read-only availability. Own atomic reserve/convert/release. Revalidate price, geography, eligibility, quote expiry, cutoff and capacity at submission. A draft/inquiry does not reserve units. |
| Checkout and seller orders | Session, independent seller order, immutable item/term snapshot, maker acceptance, amendment and linked invoice | Coordinate commands within one local database transaction where invariants span modules. Own request, confirmation and cancellation event order, revision approvals and pricing snapshot. |
| Fulfillment and messaging | Agreed window, delivery geometry/version, dispatch, proof, no-show, scoped conversation, preferences, delivery receipts | Derive eligible methods at exact address. Only confirmed order permits dispatch. Resolve evidence ladder and updated windows. Mask contacts server-side before recipient delivery, media preview or notification. Route uncertain handoffs to support. |
| Payments and ledger | Payment attempt/PSP object, refund, dispute, journal and balanced postings, payable, allocation, bank payout, reconciliation exception | Map verified external facts into durable operations. Issue money calls only from an authorized executor. Allocate atomic, per-currency journals and customer-facing receipts. |
| Pricing, attribution, plans and reputation | New-signup attribution, rule version, weekly contributions, entitlement periods, funding consent, renewal invoice, rating and score facts | Resolve effective source/terms, dedupe count per original order, apply deterministic corrections, supply rate snapshots. Authorize subscription deduction through the common eligible-balance writer. |
| Support and governance | Assignment, evidence access, complaint, decision, individual approvals, appeal, scoped safety/finance hold, audit | Evaluate actor independence and thresholds against case aggregate at execution. Publish authorized immutable remedy. Separate staff approval, provider execution and settlement. |
| Communications and reporting | Outbox, provider inbox, notification intent/delivery, derived search and metrics | Consumers update projections by event/version. Notification or analytics failure cannot cancel a committed order. Redact IDs/locations outside purpose. |

## 3. Data model and invariants

### Ordering model

```mermaid
erDiagram
  MARKET ||--o{ SELLER_ORDER : routes
  MAKER ||--o{ LISTING_VERSION : publishes
  SESSION ||--o{ SELLER_ORDER : groups
  MAKER ||--o{ SELLER_ORDER : fulfills
  SELLER_ORDER ||--|{ ITEM_SNAPSHOT : prices
  LISTING_VERSION ||--o{ ITEM_SNAPSHOT : identifies
  SELLER_ORDER ||--o{ RESERVATION : holds
  CAPACITY_BUCKET ||--o{ RESERVATION : limits
  SELLER_ORDER ||--o{ AMENDMENT_VERSION : revises
  AMENDMENT_VERSION ||--o{ PARTY_APPROVAL : records
  SELLER_ORDER ||--o{ HANDOFF_EVENT : evidences
```

### Financial model

```mermaid
erDiagram
  SELLER_ORDER ||--o{ PAYMENT_ATTEMPT : attempts
  PAYMENT_ATTEMPT ||--o| CAPTURE : verifies
  CAPTURE ||--o{ REFUND : returns
  CAPTURE ||--o{ DISPUTE : contests
  JOURNAL ||--|{ POSTING : balances
  SELLER_ORDER ||--o{ PAYABLE : accrues
  PAYABLE ||--o{ PAYOUT_ALLOCATION : allocates
  PAYOUT ||--o{ PAYOUT_ALLOCATION : groups
  PLAN_PERIOD ||--o| RENEWAL_INVOICE : bills
  RENEWAL_INVOICE ||--o{ COLLECTION_ATTEMPT : settles
```

Each refund, subscription collection, transfer, payout movement and settlement adjustment references its journal by unique economic event. Cases can link many items, provider movements and related decisions through link records. An invoice has an optional parent invoice and unique sequence within its order. Customer authorizations for a leave-at-door handoff belong to the immutable order window/address version.

| Keys and indexes | Implementation intent |
| --- | --- |
| Ownership | UUID keys, immutable market ID and maker ID on transactional rows. Use composite foreign keys for scoped parents where appropriate. Index order history by customer and descending creation time, seller queue by maker/status/deadline and cases by market/assignee/status. One signup-attribution origin per verified new account, durable acquiring maker/customer pair. |
| Capacity and races | Keep physical stock by maker and SKU. For a preparation slot, key shared capacity by maker, kitchen or work center, and dated window. Each listing or variant maps to that pool with the work units it consumes. Optional item-specific caps can apply alongside the shared pool. Lock all affected stock and capacity buckets in stable ID order and commit together. Test two different products competing for the final unit of the same preparation slot. Only one can reserve it. Available = on-hand or slot limit less committed slot quantity and active holds as appropriate. For physical stock, successful conversion decrements on-hand and releases the held units in the same commit. Prevent negative residuals. One conversion or release per hold. Index held rows on deadline and status. |
| Payments | Unique command key per actor/verb/resource with body digest. Unique scoped provider object and event IDs include provider account and environment. One economic settlement per invoice/version, partial unique live payment/collection attempt where states permit. New attempts reference predecessor. Refund sum cannot exceed settled and still-refundable allocations. Support repeated legitimate partials with separate authorized remedy keys. |
| Balances | Ledger postings use integer minor units, currency, owner/account, journal reference and source IDs. Verify debit/credit sums per currency before commit. Unique basis/order/week/rate revision for corrective journals. Allocation uniqueness and balance locks enforce total applied ≤ available. Do not sum different currencies or entity balances. |
| Geography, schedule and scope | Address references include country, normalized postal code and locality. Keep the exact point in restricted storage. Service area refers to dispatch point plus diameter. PostGIS geography distance uses meters (miles × 1609.344 / 2 for radius). Composite ZIP/listing indexes and GiST on public service geometry. Store immutable IANA time zone, intended local date/time, resolved offset, UTC instant and policy version. Reject nonexistent local times with valid alternatives, explicitly disambiguate repeated times. Week/payout cutoffs follow the market calendar. Server comparisons use instants and one inclusive/exclusive boundary. |
| Policy, privacy and history | Use effective intervals [start,end), region hierarchy, plan and rule version, publisher and approvers. Disallow overlapping published versions at the same scope and priority. Persist chosen version on each business event. Simulate historical corrections from recorded facts. Keep short-lived signed media links, separate public catalog media from private proof, asset hash/owner/deletion date/hold marker, and an access log. Enforce retention choices before collection. |
| Internationalization | Persist locale-independent translation keys for statuses plus versioned policy text and language accepted. Serve the requested language with an explicit fallback. Currency metadata includes exponent and provider-specific presentment/payout exceptions. Use locale-aware formatting and bidirectional text isolation for postcodes, currency signs and reference codes. [Currency conventions](https://docs.stripe.com/currencies) |

Policy selection is proposed for review (spec pp. 16–19, 26) with this precedence order. Active market override → state → country → global. Save both selection date and affected order week. The original scope/date remains available when Finance replays a closed week. A full refund removes the original qualifying completion, recalculates original beneficiaries and issues a linked difference in the next eligible settlement. Retain the original journals. A partial monetary correction and a proven partial defect can have different effects on weekly counts and weighted scores. Preserve the original facts while an appeal is pending.

## 4. Commands, transactions and recovery

Public contract prefix `/v1`. A user authenticates with an access token for the registered client, with PKCE on mobile and an HTTP-only server session with CSRF checking on web. The server derives actor, active permissions and boundaries. Never accept caller-supplied price, role or operational status as authoritative. Write commands use an idempotency key. Replays return the same operation and result. Reusing the key with a changed body returns 409. Mutable revisions also use a version precondition. Response errors include a stable reason, safe localized message key, operation ID and next permitted action. A 202 always has a status URL. Domain event envelopes contain event ID, schema version, aggregate ID/version, time, market, causation and correlation IDs. Sensitive payloads travel by authorized reference.

| Representative operation | Actor and request | Result or recoverable conflict |
| --- | --- | --- |
| GET /v1/discovery and POST /v1/checkout-sessions | Guest receives public filtered listings. Signed-in buyer supplies selected listing versions, units, quote/window, address reference, method and nonce. | Independent seller-order results with reservations and server deadlines. One rejected seller does not undo another approved seller. If item/terms changed, return 409 or 422 with updated offer for explicit confirmation. |
| POST /v1/orders/{id}/accept or /cancel | Authorized maker after buffer or eligible buyer. Include expected version. | Local commit stores acceptance and payment intent operation, or cancel request. The queue remains hidden before deadline. If PSP state is in flight show verification and reconcile. Never confirm fulfillment from a button or client callback. |
| POST /v1/orders/{id}/payment-retry and GET /v1/operations/{id} | Paying buyer supplies a provider token through PSP UI. Retry only after definite failure while the five-minute window is open. | 202 while checking, confirmed result when committed, 409 if another attempt is processing, 410 for expired hold. A new device reads the same operation. |
| POST /v1/orders/{id}/amendments and POST /v1/amendments/{id}/versions/{n}/approvals | Customer submits requested specifications or maker submits priced revision. Only maker supplies delta. Both named parties explicitly approve identical digest/version. | 403 customer price edit, 409 on stale revision, 202 pending positive charge or negative refund. Protect additional capacity. A zero delta needs both approvals. Post immutable linked invoice and apply the accepted revision following verified settlement, subject to approved settlement policy. |
| POST /v1/orders/{id}/reschedules, /reschedules/{id}/response and POST /v1/orders/{id}/dispatch | Maker proposes or dispatches, named buyer accepts/rejects. | Persist every proposal. First rejected replacement qualifies customer for full free cancel and actual unrecovered maker processing cost. Exact duration after later mutual acceptance is a launch decision. Dispatch permitted immediately on accepted *and paid/confirmed* delivery order. Serialize against cancellation. |
| POST /v1/orders/{id}/handoffs and /evidence-uploads | Authorized party supplies code, own confirmation, safeguarded evidence or approved door-drop photo reference. | Check actor and method eligibility. Authorised door photo completes with one action. Fallback evidence opens review. Retry returns original handoff. Return 403 for unauthorized proof or 422 for wrong method. Use attempt limits, expiries and audit for codes. |
| POST /v1/cases/{id}/decisions, /appeals or /approvals | Scoped staff or entitled party supplies evidence references, amount, currency, policy and version. | Enforce human independence at execution. Give 409 if remedy total, scope, approval or active objection changed. Independent executor receives a stable operation key. Public status distinguishes decision, objection, money in transit and paid. |
| POST /v1/plan/renewal-preference and POST /v1/renewal-invoices/{id}/web-payment | Maker chooses route/consent on eligible offer. Website initiates invoice-bound payment. | Lock invoice and maker currency balance. Return latest state on replay. 409 while another route is unresolved. Provider-confirmed success closes all collection routes. |
| POST /v1/provider-events/{endpoint} | Verify raw-body signature, endpoint secret and expected provider account/environment. | Persist inbox item before returning success. Duplicate delivery acknowledges existing item. Unexpected/invalid authentication gets rejection. Fail durably if inbox write fails so delivery may retry. |

Use 401 for expired identity, 403 or scoped 404 for insufficient access, 429 plus backoff for rate-limited operations and 503 when a dependency prevents safe acceptance. Return time and prior operation IDs with recoverable business errors. Version fields on write models. Expand responses with compatible optional fields. Keep supported mobile version windows and prior schemas alive during store rollout. Exercise contract fixtures in both current and prior supported clients.

### Order and capacity sequence (spec pp. 8–11)

```mermaid
sequenceDiagram
  participant C as Buyer
  participant A as API and database
  participant W as Worker
  participant P as Payment provider
  C->>A: Submit seller order and reserve
  A-->>C: Five-minute free cancellation deadline
  W->>A: Release to maker or auto flow when due
  A->>W: Accepted order and payment operation
  W->>P: Full payment using stable key
  alt Verified success and held capacity
    P-->>A: Signed event
    A->>A: Convert hold and confirm once
  else Response or event delayed
    W->>P: Query same provider object
    W->>A: Apply verified outcome
  end
  P-->>A: Duplicate or older event
  A->>A: Deduplicate and preserve committed state
  C->>A: Reopen order from any device
```

1. Per seller, the API validates active geography, products/options/price and reservations under locks. Write held rows, immutable proposed terms, cancel/buffer deadline and outbox in the same transaction. A customer cancel before confirmation releases the hold and has no final charge. Do not invoke the financial provider inside a database transaction.
2. A due-job leases work, checks the current aggregate and the authoritative deadline, then records manual routing or approved automatic acceptance. Suppress all maker-visible events until the buffer expires. Ready manual response window is 30 minutes after release. The 12-hour custom inquiry response is independent of checkout. Apply the slot feasibility deadline.
3. Collect card details through provider components. P1 can collect a reusable-method authorization through an approved setup flow and initiate full payment at maker acceptance. Handle customer authentication if required. An alternative for eligible cards is disclosed, uncaptured authorization before a later capture. Demonstrate customer-visible hold, authorization expiry, cancellation and release and secure founder/provider approval before using it. A card authorization and an inventory reservation are different facts. No deposit or capture before acceptance. [Save a payment method](https://docs.stripe.com/payments/save-and-reuse) · [Authorization and capture](https://docs.stripe.com/payments/place-a-hold-on-a-payment-method)
4. Worker sends provider call using one stable operation key. After a crash between send and local update, retrieve/reconcile the same provider object. Webhook consumer verifies capture identity, account, environment, currency, amount, current order and revision. Lock the hold and payment attempt. If capacity still held and buyer has not canceled, atomically book/decrement once, create journal, confirm, issue receipt and enqueue notices. On definite failure set a **separate five-minute retry clock**. Release unchanged units/slots on retry failure/expiry. If capacity was released and is unavailable when a late capture arrives, return the full capture once. Propose full refund after release even if stock later reappears unless the buyer starts a new accepted order. Approve this treatment and the unresolved first-payment hold deadline before live.
5. At exact boundaries use an explicit test convention, proposed `now < expires_at` for eligibility, which the timeout command and API both evaluate while holding the same row. A canceled order with a payment already initiated enters verification and receives any owed void or refund. Where a provider success arrives out of order, retrieve the provider's current status and reconcile actual cash rather than dropping the evidence.

Job rows contain a due time, lease expiry, attempt budget, next retry, operation key and last classified error. Use a bounded claim (e.g. PostgreSQL SKIP LOCKED) then release the lock before network calls. Crash recovery reclaims expired leases. At-least-once consumers dedupe event ID and business operation. Send notification once per user/event/channel and record attempted and delivered separately. Use exponential backoff with jitter for transport failures, query unresolved money before resending, route exhausted work to a named dead-letter queue. An internal authorized operator replays the original operation after recording the reason. Compare external reports by event time with overlap windows to catch lag and backfills. [PostgreSQL locks](https://www.postgresql.org/docs/current/explicit-locking.html) · [Stripe webhook handling](https://docs.stripe.com/webhooks) · [Stripe idempotency](https://docs.stripe.com/api/idempotent_requests)

## 5. Independent state machines

| Lifecycle | Actor or event and guard | Advance, timeout or recovery |
| --- | --- | --- |
| Reservation | Buyer submission passes version and capacity checks. Create held stock/slot. Maker acceptance allows a payment operation. | Held → committed on verified success or released on timely cancellation, decline, expiry or verified final failure. First definite failure keeps hold until retry deadline. Unknown first result blocks another charge. Hold duration needs approval. Converted stock returns only through a separate authorized stock movement where appropriate. |
| Fulfillment | After buffer release, maker/automatic path accepts. PSP success plus local reservation conversion confirms. Optional ready status informs buyer. | Buyer-canceled, declined or expired before confirmation are terminal. After confirmation maker may dispatch a delivery immediately. From confirmed, ready or dispatched, evidence can produce verified handoff, pending proof, documented no-show or approved cancellation. A dispute remains separately open. |
| Payment attempt | Intent queued after acceptance, transmitted once. PSP may request buyer action, return success/definite failure, or give insufficient evidence. | Pending/action-required → succeeded/definite failure/unknown. Poll original object if unknown. Only verified terminal failure permits a new linked attempt. Store provider result even when resulting order must be refunded. Application-side verified status is authoritative for order processing. |
| Refund and recovery | Deterministic trigger or case approval/objection clearance creates due amount by original component. Lock remaining refundable allocations and related dispute. Independent executor sends provider request. | Due → queued → processing → settled, pending or failed. Unknown retains processing and is reconciled. Reattempt verified failed operation under controlled key. Link seller recovery separately after paid payout. Preserve claimed, approved, issued and provider-settled amounts. |
| Seller payable / transfer / bank payout | Verified fulfillment/eligible no-show/late cancellation, availability timer, provider funds and active holds feed the payable. Scheduler locks eligible allocations and balance. | Earned/pending ↔ scoped held, then available → scheduled → sent → paid or failed. Persist transfer-to-connected and payout-to-bank IDs separately. Unsent cancellation frees unspent amount. Failure after send requires original provider status and returned funds before requeue. A returned bank payout reverses the prior movement with a new journal. |
| Support and appeal | Buyer/agent opens case, owner investigates and submits a decision referencing exact facts. Notify maker if debit applies. Disputed sum is pending from timely objection until a review decision. | Open → investigating → decided → awaiting objection/appeal when applicable → authorized execution → verified/closed. Independent internal reviewer for appeal. Mark two-founder joint reconsideration distinctly if adopted. Reopen on material evidence or failed execution. Preserve objection time and original decision. |
| Renewal invoice | Scheduler opens one invoice per maker/period, funding route and consent. If full eligible balance covers due, collect once. | Due → paid or three-day grace with Premium active. During grace web route or eligible earnings can settle it. At deadline close unpaid period and revert to Basic. If provider evidence is pending, fence that invoice from new collection, verify whether it settled in time, and resolve entitlement consistently with recorded boundary. Canceled future renewal stops deductions for canceled periods. |

For handoff order, try order-specific code first, then independent confirmations by both parties. On delivery, location at arrival plus destination photo goes to review when ordinary checks fail. Prior buyer authorization for a door drop permits one photo action to finish without a second button, code or location proof. Validate a posted upload belongs to the order and is readable before marking the handoff complete. Pickup no-show requires an eligible ready notice and 30 minutes after the agreed window ends. Delivery no-show requires notification, evidence of arrival and reasonable contact plus 10 minutes after the later of arrival and agreed window start. Keep these no-show events out of counts and scoring despite their eligible proceeds (spec pp. 12–14).

## 6. Provider and accounting design

**Choose the charge structure in P0 for sandbox evaluation.** Each seller order gets its own payment attempt and charge, even when a checkout session contains several makers. Keep each entity domestic and use one currency per order. Obtain the platform profile, actual connected-account configuration, approved activity, liable party, capabilities, settlement geography, processor schedule and written flow diagram for live sign-off. The chosen API cannot establish the legal seller or eligibility of the food transaction.

| Stripe Connect design | Cash path and liability | Fit and validation question |
| --- | --- | --- |
| Direct charge | Charge lives on connected account. Refund/disputed principal debit the connected balance. Processing and dispute fee payer and residual loss exposure depend on account configuration. Platform can collect an application fee. | Closest candidate if seller-direct payment is required. Test onboarding, platform-paid processor economics, customer service fee/tax collection, refund exposure, maker balance reporting and supported payout schedule under the exact account configuration. |
| Destination charge | Platform takes each incoming payment and routes a share immediately to the connected account. Platform balance bears Stripe processing, refunds and chargebacks. Recovery may need an explicit transfer reversal. | Simple single-maker routing per payment. Earlier transfer reduces the platform's pre-transfer control over earnings, staged eligibility and subscription offsets. Test provider-authorized maker balance/payout controls if considered. |
| Separate charge and later transfer | Platform charge and subsequent maker transfer have separate records and timing. Platform balance bears fees, refunds and chargebacks. Each subsequent recovery must reference an allowed reversal or authorized settlement route. | **P1 sandbox candidate** because transfer amount/timing can reflect post-handoff eligibility and adjustments. Use source allocation per seller charge, documented availability, funded operations and bank reconciliation. Seek explicit approval for holding interval, fee deductions, bank schedule and seller relationship. Switch to a validated direct model or keep real charges disabled if these arrangements fail review. |

Provider behavior checked 18 Nov 2026. Stripe documents geography, capability and account-configuration constraints. Test the specific configuration for the US pilot and separately for UK expansion. [Connect charge types and payment liabilities](https://docs.stripe.com/connect/charges) · [Manual payout limitations](https://docs.stripe.com/connect/manual-payouts) · [Refunds and disputes](https://docs.stripe.com/connect/marketplace/tasks/refunds-disputes)

**Liquidity and accounting.** Finance owns a daily forecast by entity and currency of refunds, chargebacks, fees, outstanding transfers, tax payable and bank cash. Propose a company-funded operating buffer based on stressed adverse outflows over the provider settlement/availability lag. Approve the amount and replenishment trigger before payment activation. A separate book entry for maker or tax money conveys no bank segregation, insurance or escrow status. An imposed seller reserve needs a distinct contractual, regulatory and provider decision with amount, scope, notice, expiry and release. A transfer to a connected balance and an external bank payout are independently reconciled according to the provider's actual reports. A provider hold cannot be promised on a bank payout that has already settled.

### Arithmetic and reconciliation (spec pp. 14–15, 20–22, 28)

* Keep list price, allocated discount, net product basis, customer service fee, delivery, jurisdictional tax base/tax, signed maker commission rate and source. Buyer total = net products + 6% product service fee + delivery + tax. Maker payable = net retained products less applicable commission + retained delivery. Record actual processing expense separately. Eligible at-fault maker cancellation yields zero sale commission and an adjustment for actual unrecovered provider cost. With a full returned order, refund all owed customer components.
* Store integer minor units and rational percentages (basis points for current rates). For pilot rounding, round half up once per defined charge component to the approved currency scale, distribute fixed order discounts or a fee among eligible lines by their proportional bases, floor shares and award remaining units by fractional remainder, then ascending immutable line ID. For $0.05 across equal lines A/B/C allocate $0.02/$0.02/$0.01. For JPY 5 the result is 2/2/1 yen. For three-decimal base currency 0.005 yields 0.002/0.002/0.001. The currency examples exercise the engine. Domestic live markets support only validated currencies. Use jurisdiction/provider-required tax line precision as returned, store allocation from checkout, and on partial refunds reverse the attributable original allocation with final residual on last eligible unit. Never recompute taxes from today's rules.
* At capture of a $40 item + $8 delivery + $2.40 service fee, no tax for this fixture, debit processor clearing $50.40, credit maker pending payable $41.60 and credit platform product commission $6.40 + buyer service revenue $2.40. Provider fee $f posts debit processing expense $f, credit clearing $f on actual report. If $10 net product line subsequently qualifies for refund, decrease maker payable $8.40 (or create maker receivable if disbursed), reduce platform commission $1.60 and customer service revenue $0.60, credit refund obligation $10.60. Debit that obligation and credit clearing when the PSP confirms movement. Real tax has its own liability and reversal. Use accountant-approved chart and recognition timing before paid activation.
* An open dispute links unsettled principal to an affected charge/lines. On automatic dispute debit record clearing movement and exposure, preserve ownership under review, track evidence and provider deadline. An overlapping refund for the same economic amount goes for verification before any additional customer payment. An independent owed nonoverlapping amount may proceed. On resolution apply one net settlement and release excess encumbrance.
* Late full product refunds adjust original qualifying week and rate beneficiaries as specified. Any recoupment from maker payable after bank payout references a single recovery balance. A transfer reversal, subsequent offset and direct repayment each reduce that balance. It can never be collected twice or charged against another maker.

```mermaid
sequenceDiagram
  participant S as Policy or staff
  participant L as Orders and ledger
  participant E as Independent executor
  participant P as Provider
  S->>L: Record eligible remedy and scope
  L->>L: Lock allocations and apply approval and dispute rules
  L->>E: Issue once after all applicable checks
  E->>P: Refund with remedy key
  P-->>L: Refund state and balance reference
  L->>L: Post cash movement once, track seller recovery
  L->>P: Fetch balance transactions and payout results
  L->>L: Match amounts or open a reconciliation case
```

Reconcile each entity/currency in three layers. (1) Match order financial operations to provider charges, refunds, disputes, transfers and actual fees by object/account and currency. (2) Match opening balance + signed balance transactions = closing balance for pending and available buckets, separating available-date movement from cash. (3) Match connected-account and platform payouts to their own bank statement lines and the portal's selected payable allocations. Manual payout allocations are owned by the portal. Mark timing differences with owner, due date and observed status. Unexplained amount mismatches open a Finance case and stop affected releases. Keep unrelated audited payables moving when safe. Persist import batch/provenance and produce the same totals on a repeated export. [Balance report](https://docs.stripe.com/reports/balance) · [Payout reconciliation](https://docs.stripe.com/reports/payout-reconciliation) · [Payout cancellation eligibility](https://docs.stripe.com/api/payouts/cancel)

### Premium renewal posted against one invoice

Under consent, monthly collection can use one of two possible integrations. In a provider- and contract-approved **pre-transfer net settlement**, a full eligible maker payable covers the invoice in the portal's ledger and only remaining payable goes into the next transfer. If proceeds already sit with the connected account, evaluate Stripe Account Debits under its actual account type, negative-balance responsibility, currency, corridor, binding consent and fees. Confirm this particular subscription fee and balance source are supported. Website payment can use a linked customer payment flow. Disable automatic card dunning or any competing collection route for a period when the app controls the invoice, unless the same single-flight guarantee is demonstrable. Avoid charging external bank accounts to cover an earnings shortfall. [Connected-account debits](https://docs.stripe.com/connect/account-debits)

Lock the invoice, entitlement period, consent version and maker's spendable currency balance in a consistent order shared with payout allocation and expiry. For a $19.99 invoice and $12 available there is no partial deduction. Show $7.99 missing and the exact three-day deadline. A new eligible $8 permits a single $19.99 deduction and leaves $0.01 available. If a website payment already owns the in-flight collection, fence earnings. On verified web success the maker retains the $20 and the invoice closes. When an earnings operation is external, reserve the full eligible amount on the maker subledger and verify the external outcome before releasing that amount, switching route or retrying. Process a timely confirmed collection once even if its webhook arrives after the deadline. Payment initiation alone does not grant paid-period access beyond the grace cutoff. Exact switch timing and reactivation terms require owner sign-off. Disable mobile purchase prompts or links for storefronts where the proposed presentation has not been approved (spec p. 28).

## 7. Data protection and continuity by design

Store opaque PSP references and capability status. Keep card numbers and identity documents within approved provider-hosted collection where possible. Bind chat, location, allergy, invoice and proof reads to party/order/case with purpose and auditable expiry. Retain consent scopes separately for dietary information and operational handoff. Serve signed uploads to a quarantine prefix, verify declared type/size via server inspection, strip metadata and allow only the sanitized derivative. Support cases can reference restricted originals only under an explicit configured policy and access audit. Public product imagery needs a separate publish action. Read the control and retention matrix before enabling real data. [Security and market readiness](security-and-market-readiness.md)

A regional backup covers DB and object metadata/manifests, secret references, encryption key recovery, event cursor and ledger snapshots. Prove integrity by restoring to a separate environment and running journal and provider-delta comparisons before directing traffic. Restored workers start fenced. Query the PSP for side effects since the restore point and replay already transmitted operations with their original references. Signed webhooks can accumulate in an isolated durable ingress if available, otherwise record the downtime window and retrieve missing external facts. Never rely on a database backup to undo a real payment. Coordinate deletion requests and expiring backups with permitted legal holds.

## 8. Deployment and verification

Use declarative infrastructure (e.g. Terraform), reviewed migrations, immutable release images, signed mobile builds and separate scoped secrets in a managed secret vault. CI runs static analysis, contract and policy tests, migration/rollback-readability checks, dependency scanning, app accessibility and end-to-end purchase tests in sandbox. Stage schema additions → optional dual read/write or backfill → comparison → canary → switch reads → remove obsolete shape only after the supported old-client and restore windows. Rotate PSP webhook verification keys with overlap and an explicit end time. Only active endpoint secrets validate. Use cohort/market/order-type flags to canary new traffic or code paths. Freeze pricing and terms on accepted orders. Payout and external provider writes are never shadow-executed.

| Release evidence | Reproducible check | Pass condition |
| --- | --- | --- |
| Server money and limits | Exhaustive rate/limit boundary fixtures, 0/2/3-decimal allocations, aggregate related remedy, replay original closed week, same-person roles | Golden amounts and per-currency debits/credits match exactly. Every forbidden action fails at API and async executor. |
| Reserve and payment | 100 concurrent requests for one stock unit/slot, duplicate and shuffled verifications, crash after PSP send, canceled capture, late success, active unknown, retry across restart | At most one committed unit, no negative stock, no duplicate movement. Final charge/void/refund agrees with provider fixture. Pending screen recoverable on mobile and web. |
| Returns and payout | Fully and partially return orders before/after bank payout, overlap chargeback, send same batch twice, replay payout failure before and after returned balance, re-import closing report | One net remedy, one seller recovery, unreconciled delta zero in known fixtures. Mismatched data raises assigned exception and fences affected payout. |
| Renewal and on-device UX | Race website, earnings, expiry, cancellation and payout. Test expiry at exact instant. First-month offer vs grant. Native and web use same maker, latest invoice and receipt with English/Arabic RTL and screen reader | One funded invoice and entitlement interval. No partial debit. On unpaid expiry Basic resumes, paid-period discounts survive. Camera denial offers permitted handoff alternative and restores pending proof. |
| Operational rehearsal | Simulate payment timeout, missed event, lost job lease, one region outage and database restore using sandbox PSP. Validate agreed RPO/RTO and route for urgent support while intake paused. | Recovery report captures reconciliation baseline, no duplicate PSP command, notified owner, bank reconciliation and explicit management re-open decision. |

Use provider test environment for supported events. For rare races the PSP cannot deliberately produce, combine recorded sanitized event envelopes with a deterministic fake clock/adapter and then verify normal provider contracts in sandbox. Live rehearsal requires explicit controlled identities, orders, authorization and a reversal/accounting plan approved by Finance and Operations. SLI targets, alert routes, on-call owners, gate thresholds and budgets for P1–P6 are in [Delivery and expansion](delivery-and-expansion.md).

## 9. When to change the architecture

These engineering thresholds are proposals for measurement, independent of the geographic launch sequence. Baseline query plans, contention, provider latency, queue age, storage, unit cost and per-market distribution first. Compare the alternative against a realistic load replay before migration. The authoritative ledger has only one writer per owner/currency throughout.

| Evolution and trigger | Migration, evidence, cutover and recovery |
| --- | --- |
| API/worker horizontal growth. Busy-hour API response target or due-job lag missed in two sustained tests after fixing indexes. | Split worker pools by money, timers and notification priority, cap concurrency against DB connection budget, autoscale stateless processes. Canary one market or job partition. Compare duplicates, lock waits and p95/p99 to baseline. Drain old leases on rollback. Run prior image and recover expired leases. |
| Read replica, cache and dedicated search. Read pool remains saturated across representative peak windows after public caching/index work, or selected queries cannot meet Arabic/English relevance and latency acceptance. | Add replica with lag guard for browsing, retain primary for checkout. Populate versioned search index from snapshot + outbox cursor, replay delta, compare visibility, price freshness and bilingual results for sampled queries. Switch read alias by market. Roll back alias. Exact orderability remains a primary check. |
| External job broker or independently deployed service. A sustained backlog or provider failures threaten other domains after separate pools, and a named team can operate the extracted service. | Publish through transactional outbox to new broker, shadow consume into checksummed projections with external actions disabled, compare cursors and duplicates. Assign one consumer group as side-effect owner. Drain/route back with fencing epoch if incidents occur. Extract notifications/search first. Financial ownership requires successful replay and reconciliation at peak. |
| Table partitioning then sharding. Retention/maintenance or index pressure prevents agreed restore/query targets even after tuning. Consider shards only after measured single-writer write/IO/lock limit and proven need to isolate markets. | Partition append-only journals/events by legal entity/time under an intact uniqueness strategy. Backfill in resumable chunks with hashes, verify totals per account/date. Shadow-read, fence and drain affected market during final cutover, replay the delta and switch routing epoch. Retain read-only source, replay new-side events into validated rollback target before returning writes. |
| Country isolation/multi-region recovery. Local legal, contractual, operational or recovery objectives require it, or cross-ocean latency breaches validated local targets. | Provision isolated database, compliant storage/keys, PSP account and operations. Seed local public policy/catalog and authorized migrated data. Validate order/payment/refund continuity, jurisdictional controls and recovery drill. Start with a new local cohort. Existing live orders retain original owner and reconcile there. On failure pause new admissions to that region, resolve existing obligations locally, and revert only under an approved data/PSP boundary. |

The first architecture milestone is a mobile-initiated sandbox purchase whose receipt and pickup status are visible on web, with one inventory movement and one balanced maker payable after replay of the provider event. The next infrastructure decision is informed by that slice's operating measurements.
