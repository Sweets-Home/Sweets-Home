# Plan 05 · Maker economics and trust

P1 · 17 December 2026 · Planning only · Baseline `3f6df3582a69e0937871e87a667ea731f85ad281`

**Goal.** A maker can explain the commission on each sale, trace a later correction to the orders and policy that caused it, and understand which outcomes affect public trust. A buyer can follow a verified maker link, purchase across makers and review a completed seller order once. Staff can reproduce each decision as it was made.

## Authority and boundaries

Use the [original specification](../../../Online-Cook-Portal-Implementation-Specification-2.pdf) pp. 15–19 and 26, the [roadmap](2026-11-19-00-roadmap.md) Plan 05 and page index, the [backlog](../../../requirements-and-backlog.md) E7 and the [decision log](../../decision-log.md). This plan describes future work. Paths, schemas, wire examples and ticket assignments below are proposals. The approved product rules below govern planning. No implementation, payment activation or release is authorized.

- Start from [Plan 04](../../delivery/qa/plan04-exit/RESULTS.md). Retain its holds, role boundaries, disputes, tax, partial refunds, payout allocations and reconciliation. No live movement of money. Use isolated synthetic histories.
- [Plan 03](2026-12-16-03-orders-and-fulfillment.md) supplies storefronts, agreed window history, amendments and handoff exceptions as those features land. Use typed fixtures where unavailable. Keep the corresponding real integrations pending until verified. A revised invoice belongs to the original order.
- Page 18 affects commission eligibility. Accept dated entitlement facts from fixtures through a read-only interface. Plan 06 owns Premium enrollment, grants, renewal consent, subscription collections, cadence transitions and F9. Plan 07 owns production identity, privacy, deployment and external delivery. Customer referral rewards, paid placement, team accounts and behavioral personalization remain outside scope.

## Rules to preserve

| Requirement | Approved behavior | Tickets |
|---|---|---|
| R16.01 | Verified maker link or QR at genuinely new signup creates a durable acquiring pair. Subsequent entry channel cannot change it. | 03, 04, 17–19 |
| R16.02 | Basic marketplace 16%, 15%, 14%. Premium marketplace 16%, 14%, 12%. Acquiring pair 8% in year one, then Basic 10% or Premium 8%. Buyer service remains 6%. Referral orders count but never take marketplace tiers. | 02, 05–11 |
| R16.03 | Apply D1 and D2 for first valid attribution and the confirmed rate. | 03–07, 12 |
| R17.01 | Initial counts 0–2, 3–4, 5+. Count paid, genuinely completed seller orders once, applying the exclusions in 07. | 07–09 |
| R17.02 | Basic benefits next week. Premium benefits the whole qualifying week. Authorized threshold changes require scope, version, notice and agreement terms. | 02, 08–10, 12, 18 |
| R17.03 | Correct the original qualifying week using its historical policy and the actual beneficiary sales. Carry settled differences to the next applicable payout. | 09–12 |
| R17.04 | Apply D3 for time, precedence, moves and midweek policy changes. | 02, 05, 08 |
| R19.01 | One verified purchaser review per completed seller order, 1–5 stars and optional comments. Taste never triggers a remedy or performance change by itself. | 13, 16–19 |
| R19.02 | One decided eligible order per score. Proven partial fulfillment is partial success. Record reasons, exclusions and appeal corrections. Both plans have equal badge eligibility. | 14–16 |
| R19.03 | Numerical scoring, badge cutoffs, observation dates and unresolved fault categories follow D5. | 14–16, 20 |

### Founder decisions · 17 December 2026

Abdulrahman Ibrahim approved D1–D5 for Plan 05 sandbox and pilot planning. See DL-45–DL-49 in the [decision log](../../decision-log.md). This revision supersedes the original shared marketplace ladder in R16.02 and pp. 16–17 for **Basic only**. Each Basic tier reduces commission by one percentage point, each Premium tier by two. The thresholds are unchanged. Apply the best qualifying rate once, on discounted products only. No change to the buyer fee, referral rates, tax or delivery.

| Qualifying orders | Basic · following week | Premium · same week |
|---|---:|---:|
| 0–2 | 16% | 16% |
| 3–4 | 15% | 14% |
| 5+ | 14% | 12% |

**D1 · Acquisition.** The first valid maker link starts a 30-day attribution window. Later links cannot displace it within that window. The public link and QR remain valid until revoked or replaced. Verify eligibility again at signup. An existing login discards pending attribution. A genuinely new account gets one durable acquiring pair. Re-creation by the same verified identity earns no second acquisition. On merge keep the earliest verified attribution. Only an authorized correction with evidence and permanent audit history can change the record.

**D2 · Anniversary.** Start year one at the first paid, completed order with the acquiring maker. Use the original market timezone and one calendar year, mapping February 29 to February 28 in a non-leap year. Apply 8% to the first qualifying order and throughout year one. Thereafter apply Basic 10% or Premium 8%. Snapshot at confirmation. A later full refund preserves the anniversary except for established fraud or erroneous completion. Canceled or unfulfilled first orders never start it. Plan changes apply to future confirmations.

**D3 · Weekly policy.** Count verified completions from Monday 00:00 local to the next Monday, end exclusive. Resolve local area before region, country and global. A market move applies next week. Default threshold changes to next Monday. An exceptional immediate change applies prospectively to new confirmations. Preserve confirmed terms. Record the selected rule, location, effective time, author and notice. Recompute corrections under the historical policy.

**D4 · Plan benefits.** Basic earns next-week marketplace rates of 16%, 15%, 14% for 0–2, 3–4, 5+ qualifying orders. Premium earns 16%, 14%, 12% in the same week, including earlier eligible sales when activated even on the last day. Apply the lower eligible commission once on overlap. Keep the Premium volume benefit through Sunday on midweek expiry, then use Basic timing. Referral rates follow entitlement at confirmation. Grants receive the same active benefits. Premium continues during the three-day renewal grace period. Unpaid expiry returns to Basic. Preserve earned discounts and scheduled allocations. Apply changed payout cadence to future allocations only. Corrections follow the original benefit and plan history.

**D5 · Trust.** Score complete on-time fulfillment or an agreed replacement fulfilled correctly on time at 1, one proven missing item with the rest delivered at 0.75, multiple missing items with meaningful fulfillment or material maker-caused lateness with usable delivery at 0.50, and complete maker-attributable failure at 0. Apply one outcome per order. Exclude verified no-shows and customer-caused cancellations. Keep unresolved or mixed responsibility pending review. Use the latest agreed window and original measurement date for appeal corrections. Recommended requires an active unrestricted store, 20 decided eligible orders, 10 verified reviews, at least 95% success and 4.8/5 over rolling 90 days, equally for both plans. Recalculate on relevant events and daily. Show insufficient history separately. Submit within 14 days of completion, edit within 48 hours of submission and target moderation within 48 hours of reporting. Keep legitimate negative reviews. Removal requires a documented policy violation and audit history.

Version the approved schedules separately from configurable thresholds. Keep the original facts for historic corrections. If evidence is incomplete, route the affected decision to review and preserve unaffected amounts. Approval of this plan confers no collection, deployment or live-payment authority.

## Delivery order and conventions

Ticket numbers identify work. One valid merge order is **01 → 02 → 03 → 04 → 05 → 06A → 07 → 06 → 08 → 09 → 10 → 11 → 12 → 13 → 14 → 15 → 16 → 17 → 18 → 19 → 20**. Start with 01. Then 02, 03, 05, 13 and 14 can progress where paths are disjoint. For each ticket follow the prerequisites on its card. Land 04 after 03, then 07 after 04 so its first-completion fact is available to 06. Run 08 alongside 06 after their respective prerequisites are satisfied. Complete the first financial drill through 12 and the trust drill through 16 before client acceptance. Stage client examples earlier as each interface stabilizes. Never merge two owners' overlapping paths concurrently. Every ID below has prefix **P05-**. Each ticket needs its own admission, branch, handoff and independent review against current head and base. The lane is a proposed owner. Confirm new paths in [lane records](../../delivery/agents/) before dispatch. CX-1 coordinates migration numbers and shared integration. Only CX-4 changes contracts. Keep route, job and sandbox registrations append-only. Apply [AGENTS.md](../../../AGENTS.md) rule 6 to money, permissions, destructive migrations and production settings. Use extra-high reasoning for those changes and concurrency. Use high for integrated client and QA work.

**Test first.** Each card names its future failing test, expected behavior and rerun command. Commands use repository root, installed dependencies and a separate test environment. API cases require fresh isolated PostGIS databases, fake provider, retained test databases and no sweep. Never seed or reset the shared sandbox. For races use separate connections with a barrier and verify committed results from a new session. Record the red result, smallest passing change, rerun, typecheck and diff check. No commands below are evidence of execution.

**Paths and data.** API paths on cards are relative to `apps/api/src/`. A path starting with `modules/` is under that root. Test and client paths start at repository root. Corresponding Records sections form the schema checklist for 01. New entities use UUID primary keys, typed foreign keys to existing persons, makers, markets and seller orders, explicit event time and recorded time, actor, reason and source version. Enforce matching owner, market and currency with composite references or transaction checks. Use integer minor units and basis points. Store instants in UTC plus the relevant IANA zone and resolved boundaries. Never use the current profile to reinterpret historical decisions.

**Commands and reads.** Prefix paths with `/v1`. Examples show relevant fields in abbreviated notation. M, C, O, P and V stand for synthetic maker, customer, seller order, policy and version identifiers. Preserve existing wrappers, including the public signup transaction. Use scoped server identity and strict request parsing. New authenticated commands use Idempotency-Key and expectedVersion where changing state. Replaying the same key and payload returns the original receipt. Changed payload conflicts. Use a business uniqueness key across different requests. Return 401 on lost authentication, 403 for forbidden action, non-disclosing 404 for unrelated objects, 409 for stale versions and 422 for invalid values on new endpoints. Preserve existing status mappings. On timeout, reopen the original resource under the same actor before retry. Readers must never trigger financial effects.

**Event discipline.** Capture events durably with business changes. Use existing transactional outbox, job leases, audit and notification helpers. Serialize order changes on the existing seller order lock. For aggregate work order locks deterministically by maker, market, currency, qualifying week and order ID. Avoid opposite lock order by projecting from committed events in a separate transaction. Recheck versions and authority after waits. Retry serialization failures with the original event key. Preserve newer facts on late delivery. Detect conflicting payloads for the same event ID. Pause the affected projection and reconcile gaps from authoritative history. Never call a provider inside a database transaction.

### P05-01 · Foundation and upgrade

**CX-1** · Requires Plan 04 integrated

**Files.** Create db/migrations/031_acquisition_policy.sql, 032_commission_history.sql and 033_reviews_trust.sql. Inspect 006_orders.sql and 007_ledger.sql. Reserve 027–030 for the Plan 03 proposals if still available. Allocate the actual next legal sequence just before integration. Never assume an unlanded migration exists.

**Records.** 031 owns 02–05, 032 owns 06–12 and 033 owns 13–16. Create parents before children. Use append-only events with rebuildable current projections. Index maker/time, seller_order_id, due boundaries and event replay. No cascade deletion of financial evidence.

**Interface.** Database only. An old receipt reads its stored commission with source history unknown. No inferred referral, prior qualification or public badge.

- [ ] Start in `apps/api/test/plan05/upgrade.test.ts`. Upgrade populated Basic orders, existing refunds and settled allocations without changing their amounts. Reject duplicate sources, illegal rates, invalid interval ends and cross-market references.
- [ ] Inventory constraints and confirm the column dictionary with each service owner. Test both empty and populated upgrades against the migration runner.
- [ ] Add only new tables and indexes. Preserve legacy reader behavior. Require 0–10000 bps, nonnegative retained bases and a strictly increasing version chain.
- [ ] Rollback an interrupted transaction and rerun. Disable new writers on failure. Preserve committed history and forward-repair incomplete projections. Reconcile totals and row identities before enabling reads.
- [ ] Record the result and remaining gaps in `docs/delivery/handoffs/P05-01.md`.

```powershell
npm --prefix apps/api test -- test/plan05/upgrade.test.ts
```

### P05-02 · Scoped threshold policies and notices

**CX-1** · Requires 01

**Files.** Create modules/markets/tier-policy.ts and modules/markets/tier-routes.ts. Extend modules/markets/routes.ts, platform/notifications.ts and platform/audit.ts. Register through routes.ts.

**Records.** tier_policies records scope type and canonical scope ID, count thresholds, effective instant, version, previous ID, zone, author, reason and agreement reference. Unique scope/version and scope/effective time. policy_notices unique policy/maker/channel. Preserve rate schedule separately from editable counts.

**Interface.** POST /ops/tier-policies {scope:"region",scopeId:G,thresholds:[4,7],effectiveAt:T,expectedVersion:2,reason:"pilot"} → {policyId:P,version:3}. GET /maker/tier-policy → {current:P,scheduled:[],noticeAt:T}.

- [ ] Start in `apps/api/test/plan05/policies.test.ts`. Thresholds must be increasing positive integers. Deny unscoped staff, stale simultaneous edits and grants revoked during a wait. Two deliveries of one event produce one notice per affected maker.
- [ ] Resolve market and current scoped authority under lock. Allow explicit changes globally, by country, region or local area. Never grant staff the ability to set fees through this endpoint.
- [ ] Publish immutable versions including effective time, affected hierarchy and author. Apply D3. Reject conflicting versions for the same scope and instant. Keep threshold controls separate from the plan-specific commission schedules.
- [ ] Record platform change rights in maker agreement text and version linkage. Deliver old and new counts, local effective time and scope to affected makers only. Retry notice failures without republishing policy.
- [ ] Record the result and remaining gaps in `docs/delivery/handoffs/P05-02.md`.

```powershell
npm --prefix apps/api test -- test/plan05/policies.test.ts
```

### P05-03 · Verified maker link and QR

**CX-1** · Requires 01

**Files.** Create modules/identity/referral-links.ts and modules/identity/referral-routes.ts. Register through routes.ts. Integrate the Plan 03 storefront when available.

**Records.** maker_links stores maker, issuance ID, token digest, issue and revocation times, status and key version. Unique digest. Append revocation events. Bind a 30-day opaque referral context to the signup session. Record provenance without storing raw secrets in logs.

**Interface.** POST /maker/referral-links {purpose:"storefront"} → {linkId:L,shareUrl:U}. POST /referrals/resolve {linkToken:X} → {contextId:H,makerId:M}. QR encodes the identical verified URL.

- [ ] Start in `apps/api/test/plan05/links.test.ts`. Reject forged, expired, revoked and wrong-maker contexts. A scan alone changes neither acquisition nor the rate clock. Direct visits to a public store remain possible after an invalid link.
- [ ] Issue a server-verifiable public link only for the authorized maker. Resolve eligibility and validity using server time. Keep token material out of analytics, screenshots and redirects.
- [ ] Carry the context through guest browsing and the signup return path. Prevent one browser account from inheriting another account’s context. Revalidate on consumption.
- [ ] Test A then B within 30 days and verify A wins. After expiry a fresh valid referral can start a new window. Recheck revocation at signup. Keep public QR lifetime independent from the signup context.
- [ ] Record the result and remaining gaps in `docs/delivery/handoffs/P05-03.md`.

```powershell
npm --prefix apps/api test -- test/plan05/links.test.ts
```

### P05-04 · Acquisition at signup

**CX-1** · Requires 03

**Files.** Extend modules/identity/accounts.ts and modules/identity/referral-links.ts. Create modules/identity/acquisition.ts. Keep the current login path separate.

**Records.** customer_acquisitions unique customer with acquiring maker, signup reference, verified link ID and creation instant. acquisition_events append evidence, prior version, actor and reason. Preserve the original even after authorized correction. A separate first qualifying order reference is populated by 07.

**Interface.** POST /auth/signup adds optional {referralContextId:H} to existing fields. Existing session response remains valid. An internal source read for (C,M) returns {source:"acquired",acquisitionId:A}. Never disclose another customer’s history.

- [ ] Start in `apps/api/test/plan05/signup.test.ts`. Race competing links for the same identity. The earliest valid claim by server-recorded order wins. At most one acquisition survives. Login, later clicks, a first purchase by an existing customer and account recovery never attach a new maker.
- [ ] Within the existing signup transaction establish that the platform identity is genuinely new. Lock and revalidate the context before committing the pair. Roll back together on signup failure.
- [ ] On a lost response recover the account using existing authentication. Never replay attribution on login. Resolve a repeat purchase by the same pair across search, favorites, direct entry and history.
- [ ] Discard pending claims on existing login. Refuse a second acquisition for a re-created verified identity. Preserve the earliest verified pair on merge. Escalate disputed identities for authorized evidence-backed correction and retain immutable audit history.
- [ ] Record the result and remaining gaps in `docs/delivery/handoffs/P05-04.md`.

```powershell
npm --prefix apps/api test -- test/plan05/signup.test.ts
```

### P05-05 · Commission calculator and plan facts

**CX-2** · Requires 01

**Files.** Create packages/domain/src/maker-rates.ts. Extend packages/domain/src/index.ts and reuse packages/domain/src/pricing.ts. Create modules/orders/plan-facts.ts.

**Records.** entitlement_facts unique upstream event with maker, effective interval, Basic or Premium, source and revision. Use approved synthetic fixtures only. Distinguish explicit Basic from a missing or conflicting plan fact. Prices and subscription invoices stay in Plan 06.

**Interface.** Internal rateFor({pair:true,year:2,plan:"basic",productMinor:4000}) → {source:"acquired",bps:1000,commissionMinor:400}. A marketplace input uses its eligible marketplace bps.

- [ ] Start in `apps/api/test/plan05/rates.test.ts`. Test 800, 1000, 1200, 1400, 1500, 1600 bps, identical buyer totals and mixed maker sources. Test one instant before, at and after anniversary, a leap-day fixture and absent plan data.
- [ ] Calculate commission on discounted products using the existing integer rounding helper. Keep delivery, tax, customer service and processing separate. Never multiply the referral and tier discounts.
- [ ] Resolve D2 from the acquiring pair’s qualifying history. Use the original market zone. Test February 29 → February 28 and a later full refund that removes volume but leaves the anniversary unchanged. Retain the exact selected instant and fact version.
- [ ] Expose a read-only dated entitlement adapter. A gap or contradiction requires review before a financial decision. Support explicit synthetic transitions without adding billing, plan selection or automatic downgrade.
- [ ] Record the result and remaining gaps in `docs/delivery/handoffs/P05-05.md`.

```powershell
npm --prefix apps/api test -- test/plan05/rates.test.ts
```

### P05-06 · Confirmation snapshot and capture split

**CX-3** · Requires 02, 04, 05, 06A and 07

**Files.** Create modules/payments/commission-snapshot.ts. Extend modules/payments/attempts.ts. Check modules/ledger/postings.ts and modules/ledger/payables.ts. Require the CX-2 order writer described below before activation. CX-3 consumes its typed result.

**Required predecessor P05-06A · CX-2.** After 05, deliver a separate guarded writer in modules/orders/repo.ts with the estimate label in modules/orders/offers.ts. The general UPDATABLE allowlist excludes commission and payable. Keep that restriction. Add a dedicated compare-and-set for a locked, still unconfirmed order, invoked in the confirmation transaction only. Store the original estimate, update commission_bps, commission_minor and maker_payable_minor together and align item_snapshots commission allocations before posting. Reject a second value after confirmation. Verify the existing payable constraint and the legacy partial-refund allocator. First fail a prohibited second write and a stale-order test, implement the guarded writer and run `npm --prefix apps/api test -- test/plan05/confirmation-writer.test.ts`. Record the result in its own handoff. No public command.

**Records.** commission_snapshots unique seller_order_id stores acquisition ID if eligible, source, first-order reference if available, entitlement ID, policy ID, applied bps, basis, original commission, currency, decision time and allocated line amounts. Preserve accepted terms and distinguish the preview estimate from the captured split.

**Interface.** Internal resolveConfirmedSplit(O) → {source:"acquired",plan:"basic",bps:800,basisMinor:4000,commissionMinor:320,makerMinor:4480}. Buyer payment remains 5040 in the no-tax fixture.

- [ ] Start in `apps/api/test/plan05/capture.test.ts`. Replay success after a worker restart. One snapshot, capture journal and payable. A failed or returned capture earns none. Test mixed credit/card, maker cancellation, same buyer across two makers and an amendment on the original order.
- [ ] Trace the fixed 1600 bps in offers.ts and the seller_orders payable check. Keep the buyer’s signed offer intact. Ensure the estimate is clearly labeled. In the sandbox settlement fixture, recognize marketplace at the initial 16% and acquired orders at their D2 rate. Show earned marketplace adjustments separately. Bind the authoritative maker split at the D2 fixture point with no second charge.
- [ ] Before capture submission verify required facts exist. In the verified confirmation transaction persist the locked split and line allocations consistently with order totals, then pass the same result to capture posting and pending payable creation. Verify the line sum, order total and journal agree on the same transaction.
- [ ] Do not mutate historic snapshots to award later benefits. If facts become unavailable after external success, preserve the original payment identity and evidence in financial review. Reconcile the original capture before proceeding. Never discard it or retry as a new charge.
- [ ] Record the result and remaining gaps in `docs/delivery/handoffs/P05-06.md`.

```powershell
npm --prefix apps/api test -- test/plan05/capture.test.ts
```

### P05-07 · Qualifying-order history and anniversary

**CX-3** · Requires 01, 04

**Files.** Create modules/ledger/tiers/qualification.ts and modules/ledger/tiers/events.ts. Consume authoritative payment, handoff, refund and case events through the existing outbox. Append worker registration in jobs/registry.ts.

**Records.** qualification_events unique producer/event ID records order, source revision, completed time, original scope, retained product and reason. qualification_current unique seller order. acquisition_milestones unique acquisition/version with qualifying order, anchor, disputed state and decision reference.

**Interface.** Internal classify(O) → {counts:true,retainedProductMinor:3000,reason:"partial_product_retained",completedAt:T}. Record a separate result for each seller in a checkout.

- [ ] Start in `apps/api/test/plan05/qualification.test.ts`. Include genuine friends and family, marketplace and referral. Exclude canceled, unfulfilled, verified no-show, record-only, proven fake and proven artificial split. Verify paid with no completion and completion without payment both fail.
- [ ] Project committed order facts. Keep count on pending dispute, delivery-only refund or partial product refund leaving value. Remove on executed full product refund or qualifying reversal. Neither a suspicion nor an open case proves fabrication.
- [ ] Lock the acquisition for concurrent qualifying completions. Under D2 choose the earliest eligible verified completion using stable event ordering. A canceled first order never starts the clock. Reconcile late arrivals and retain the anniversary on a later full refund unless fraud or erroneous completion is established.
- [ ] Emit the before/after eligibility difference once. A correction retains its original week. Keep an amendment and its underlying order on the same identity. Test out-of-order completion and refund against an ordered replay.
- [ ] Record the result and remaining gaps in `docs/delivery/handoffs/P05-07.md`.

```powershell
npm --prefix apps/api test -- test/plan05/qualification.test.ts
```

### P05-08 · Local calendar and weekly counts

**CX-3** · Requires 02, 07

**Files.** Create modules/ledger/tiers/weeks.ts and modules/ledger/tiers/close.ts. Reuse modules/ledger/payouts/calendar.ts only for compatible timezone helpers. Register a fenced close job in jobs/registry.ts.

**Records.** maker_weeks keyed by maker, market, currency, local start and version stores UTC bounds, zone, effective threshold reference, count, earned bps and close watermark. week_members unique qualifying week version/order with eligibility event reference. Preserve prior versions.

**Interface.** Internal summarize(M,W) → {marketplace:3,acquired:2,count:5,basicBps:1400,premiumBps:1200,policyId:P}. Counts 0, 1, 2, 3, 4, 5, 6 map to Basic 1600, 1600, 1600, 1500, 1500, 1400, 1400 and Premium 1600, 1600, 1600, 1400, 1400, 1200, 1200 bps. Preserve both candidates and the selected benefit.

- [ ] Start in `apps/api/test/plan05/weeks.test.ts`. Assign completion exactly at cutoff to the new week. Test spring and fall DST weeks of 167 and 169 hours, UTC control, market move, country and local conflict, and a policy becoming effective midweek.
- [ ] Build each boundary from local calendar dates. Keep week identity distinct from payout cadence. Store the D3 policy selection and location history. Test next-Monday activation and a prospective immediate exception. Use the historical market until the next week on moves.
- [ ] Lock a week, process eligible committed events through the watermark, persist the membership proof and close version once. Distinguish current projection from earned final result.
- [ ] Race two close workers and a late qualifying event. Fence stale workers. Reopen through a new calculation version only. Replaying identical facts creates no financial difference.
- [ ] Record the result and remaining gaps in `docs/delivery/handoffs/P05-08.md`.

```powershell
npm --prefix apps/api test -- test/plan05/weeks.test.ts
```

### P05-09 · Allocate Basic and Premium benefits

**CX-3** · Requires 05, 06, 08

**Files.** Create modules/ledger/tiers/benefits.ts and modules/ledger/tiers/beneficiaries.ts. Keep payout scheduling independent.

**Records.** tier_benefits links qualifying week version to benefit interval, entitlement evidence and effective policy. benefit_applications links actual marketplace order and retained basis to one selected benefit per calculation revision. Unique order/application version with prior application reference.

**Interface.** Internal allocate(M,W) → {qualifyingWeek:W,benefitWeek:W1,bps:1400,source:"basic"}. Premium uses W for both. Store a reason for each excluded candidate.

- [ ] Start in `apps/api/test/plan05/benefits.test.ts`. With three marketplace sales and two referrals, Basic earns 14% on eligible next-week marketplace sales. Premium joining even on the final day earns 12% on earlier eligible marketplace sales that week. Both referrals keep their own rates.
- [ ] Generate candidates from actual eligible sales and historical entitlement. Re-evaluate earlier marketplace sales when the threshold is crossed. Leave referral commission unchanged regardless of marketplace volume.
- [ ] Select the lowest eligible rate once. With a 15% Basic carry-over and Premium candidates of 16%, 14% and 12%, expect 15%, 14% and 12% respectively. If 14% ties 14%, post one benefit and retain both eligibility references. Re-evaluate both on correction.
- [ ] Cover activation Thursday and final day, expiry, lapse, downgrade and a later correction affecting a previously settled beneficiary. Replay identical entitlement events without duplicate savings.
- [ ] Record the result and remaining gaps in `docs/delivery/handoffs/P05-09.md`.

```powershell
npm --prefix apps/api test -- test/plan05/benefits.test.ts
```

### P05-10 · Historical recomputation and correction math

**CX-3** · Requires 09

**Files.** Create modules/ledger/tiers/recompute.ts. Inspect modules/operations/partial-refunds/allocation.ts and reuse modules/ledger/journals.ts read models. Keep correction planning separate from posting.

**Records.** tier_recalculations unique historical week, trigger event and input version. correction_lines unique calculation/beneficiary reference original and replacement rule IDs, retained basis, old and target commission, prior adjustments, signed difference and reason.

**Interface.** Internal reprice(W,trigger) → {plan:"basic",beforeCount:5,afterCount:4,retainedMarketplaceMinor:10000,deltaCommissionMinor:100,makerDeltaMinor:-100}. The Premium case returns 200 and −200 respectively. These examples assume no better overlapping benefit.

- [ ] Start in `apps/api/test/plan05/recompute.test.ts`. Verify 5→4, 4→5, partial product refund, full reversal and no-op replay. Simulate a newer policy and a maker move before recomputation. Use the old policy and actual beneficiaries.
- [ ] Use this same calculation for the initial benefit with zero prior tier adjustments. Post the earned difference through 11 once. For corrections take the historical qualifying week, amend membership and recompute its earned rate. Follow beneficiary links into the correct Basic or Premium interval. Do not recalculate unrelated weeks or current market rates.
- [ ] For each beneficiary compute rounded target commission on retained discounted products less commission already recognized after refunds and prior adjustments. Sum the individual differences. A partial refund changes that sale’s basis without removing its count when value remains.
- [ ] Reversing an ineligible beneficiary unwinds prior savings on that basis once. Ignore referral rates in the tier adjustment. Compare the resulting order-level amounts and cent allocations to an independent calculation before publishing a posting request.
- [ ] Record the result and remaining gaps in `docs/delivery/handoffs/P05-10.md`.

```powershell
npm --prefix apps/api test -- test/plan05/recompute.test.ts
```

### P05-11 · Balanced postings and payout handoff

**CX-3** · Requires 10

**Files.** Create modules/ledger/tiers/post.ts. Extend modules/ledger/payouts/eligibility.ts, modules/ledger/payouts/batch.ts and modules/ledger/desk/statement.ts. Reuse modules/ledger/journals.ts.

**Records.** Link each nonzero correction to one journals economic key, its balanced postings, one maker_adjustments.adjustment_key and the eventual payout item. Preserve original journal, payable and paid batch. Unique correction line and application key. Index unallocated adjustments by scope.

**Interface.** Internal apply(line) → {journalId:J,adjustmentId:A,plan:"premium",makerDeltaMinor:-200,state:"awaiting_next_payout"}. Existing GET /maker/payouts must distinguish scheduled, held, paid and unconfirmed bank arrival.

- [ ] Start in `apps/api/test/plan05/postings.test.ts`. Test before allocation, frozen batch, paid, failed, negative balance, independent holds and duplicate workers. A 200-cent increase in platform commission reduces the maker by exactly 200 cents. No separate provider call.
- [ ] Lock the correction and compare its input version. Post the difference once. For increased commission debit maker payable and credit commission revenue within authorized limits. Reverse the direction for a maker credit. Skip zero. Roll back both records if either insert fails.
- [ ] Add a distinct journal-backed tier path in both eligibility.ts and the pre-send validation in batch.ts. Today these checks expect the original payable in the same batch and a settled missing-item debit. Preserve those checks for that path. For tiers re-read and lock the correction, original sale, journal, holds and allocation status even when the original payable belongs to an earlier paid batch. Include the old order in the validation lock set without adding its payable to the new send. Reject an unbacked or modified adjustment and any allocation to another batch. At pre-send require the exact sealed allocation in this batch. For an open amount, apply once before allocation. For a settled sale attach only the difference to a future eligible payout even if the sale is absent from that batch. Keep it visible if no eligible batch exists.
- [ ] Do not bypass hold, availability, currency, market, recourse or Finance authorization. If a debit exceeds permitted offsets or the prior send is uncertain, retain for Finance review. Verify no double debit through recovery and payout paths. Keep unrelated makers eligible.
- [ ] Record the result and remaining gaps in `docs/delivery/handoffs/P05-11.md`.

```powershell
npm --prefix apps/api test -- test/plan05/postings.test.ts
```

### P05-12 · Statements, investigation and reconstruction

**CX-3** · Requires 11

**Files.** Extend modules/ledger/statement.ts, modules/ledger/routes.ts and modules/reconciliation/money-trail.ts. Create modules/ledger/tiers/trace.ts and modules/ledger/tiers/review.ts.

**Records.** Read snapshots, week membership, beneficiaries, journals and allocations by stable IDs. economics_reviews unique issue/reference/version holds reason, assigned scope, status, evidence pointer, action and decision time. Append audit history. Never expose customer identities in public projections.

**Interface.** GET /maker/economics?week=W → {qualified:4,thresholds:[3,5],plan:"basic",earnedBps:1500,benefitWeek:W1,policyId:P,adjustments:[-100]}. GET /ops/economics/orders/:id returns the authorized evidence chain. POST /ops/economics/reviews/:id/recheck {expectedVersion:V,reason:"source corrected"} queues replay only.

- [ ] Start in `apps/api/test/plan05/trace.test.ts`. Compare entries on the maker statement, Finance view and journal totals. Reject maker B and out-of-market staff. Expire a grant between opening the screen and requesting replay. Test a missing journal and a duplicate recheck.
- [ ] Return original and corrected commission, source category, plan, retained basis, week boundaries, thresholds, current progress, next benefit, policy author reference and notice time according to role. Preserve initial price and invoice views.
- [ ] Trace corrections to the affected orders, provider references and next payout. Recompute a closed statement without current plan settings. Restrict identity evidence and record staff reads.
- [ ] Route ambiguous source, disputed allocation and unreconciled totals to scoped review. Recheck authoritative facts only. Provide no direct rate override, payment dispatch or bank-arrival action. Maintain a stable paginated read after restart.
- [ ] Record the result and remaining gaps in `docs/delivery/handoffs/P05-12.md`.

```powershell
npm --prefix apps/api test -- test/plan05/trace.test.ts
```

### P05-13 · Verified buyer reviews and moderation

**CX-3** · Requires 01

**Files.** Create modules/operations/reviews/service.ts, moderation.ts and routes.ts in that directory. Use existing scoped authority and audit services. Append routes.ts registration.

**Records.** verified_reviews unique seller_order_id with purchaser, maker, stars constrained to integers 1–5, optional taste, packaging and experience comments, state and submitted time. review_versions and moderation_events append prior version, reason, actor and time. Keep public text separate from restricted history.

**Interface.** POST /orders/:id/review {stars:4,packaging:"Box intact"} → {reviewId:R,verified:true,version:1}. GET /orders/:id/review returns the purchaser's receipt and status even when hidden, without restricted moderation notes. GET /makers/:id/reviews returns approved public projections. POST /ops/reviews/:id/moderate {expectedVersion:1,action:"hide",reasonCode:K} → {version:2}.

- [ ] Start in `apps/api/test/plan05/reviews.test.ts`. Two devices submit simultaneously. One review persists. Reject a nonbuyer, maker impersonation, uncompleted order, duplicate different payload, star 0, star 6 and fractional stars. Low taste leaves money and fulfillment unchanged.
- [ ] Lock the seller order and verify the authenticated purchaser and completion. Validate bounded plain text with safe rendering and privacy checks. Reject client-supplied verification or maker identity. Include a verified marker derived from the order.
- [ ] Accept the buyer’s review within 14 days of completion. Allow edits within 48 hours of the original submission. Keep versions under the same review ID. Target moderation within 48 hours of reporting. Preserve legitimate criticism. Require a documented violation and authorized audit entry for removal. Rebuild aggregates from one permitted version per order.
- [ ] Test hidden text cannot leak through lists, caches or notifications. An unrelated staff user cannot view private history. A moderation change refreshes rating eligibility only. Never create a refund or score penalty from a comment.
- [ ] Record the result and remaining gaps in `docs/delivery/handoffs/P05-13.md`.

```powershell
npm --prefix apps/api test -- test/plan05/reviews.test.ts
```

### P05-14 · Weighted Cook Success Rate and appeals

**CX-3** · Requires 01

**Files.** Create modules/operations/trust/outcomes.ts and score.ts in that directory. Read modules/operations/cases/decisions.ts and workflow.ts. Consume agreed-window and verified handoff history behind a versioned adapter.

**Records.** fulfillment_decisions unique order/version stores source event, evidence references, last agreed window, clock basis, responsibility, outcome, eligibility, points in integer units of 1/10000, rule version and superseded decision. At most one effective decision per seller order.

**Interface.** Internal score(M,asOf) → {eligible:20,pointUnits:197500,successBps:9875,excluded:{unresolved:1}}. Empty input → {eligible:0,successBps:null,reason:"insufficient_history"}.

- [ ] Start in `apps/api/test/plan05/score.test.ts`. Verify 19 full and one partial yield 98.75%. Exclude unresolved cases, buyer-caused cancellations and verified no-shows. A genuine proven missing item with the rest delivered counts once as partial. A one-star taste opinion never changes points.
- [ ] Use the latest mutually accepted window at fulfillment. Retain original deadline and refusal history. A refused reschedule counts against the maker only with evidence the original agreement could not be met. Unknown attribution goes to review.
- [ ] Apply D5 once per eligible order. Use 10000, 7500, 5000 or 0 point units. Test multiple missing items, usable late delivery and an on-time agreed replacement. Escalate mixed fault for review. Never combine several deductions on one order.
- [ ] Append the successful appeal as a superseding decision. Replace the prior contribution once, including denominator changes. Replay duplicate and out-of-order decisions. Keep the original measurement date. An appeal cannot move an expired outcome back into the rolling window. Expose numerator, denominator, exclusions and effective reason.
- [ ] Record the result and remaining gaps in `docs/delivery/handoffs/P05-14.md`.

```powershell
npm --prefix apps/api test -- test/plan05/score.test.ts
```

### P05-15 · Recommended eligibility and time-based refresh

**CX-3** · Requires 13, 14

**Files.** Create modules/operations/trust/badge.ts, refresh.ts and routes.ts in that directory. Consume restriction changes from modules/identity/governance/records.ts. Register a fenced refresh job.

**Records.** trust_policies immutable version, thresholds, sample minima, observation interval, valid-from and author. trust_snapshots unique maker, market, policy, as-of boundary and input version. Store sums, counts, restriction basis, decision reasons, computed time and next expiry. Separate public and maker views.

**Interface.** GET /maker/trust → {eligibleOrders:20,verifiedReviews:10,successBps:9500,ratingSum:48,recommended:true,reasons:[]}. GET /makers/:id/trust returns permitted summary only.

- [ ] Start in `apps/api/test/plan05/badge.test.ts`. Exactly 19/20 points and 48/50 stars from ten reviews pass the pilot. Repeat with 19 orders, nine reviews, 47/50 stars, one unit below 95%, inactive store, restriction and empty history. Basic and Premium give identical results.
- [ ] Compute review average from the eligible verified review cohort separately from fulfillment outcomes. Compare exact integer products before rounding. For pilot cutoffs require points ≥ 9500 × orders and 10 × star sum ≥ 48 × reviews. Do not round 4.79 up to qualify.
- [ ] Apply D5 observation interval and record its exact bounds. Refresh on completion, appeal, moderation, rule change, restriction and daily age-out even without new orders. Reject stale jobs by input revision.
- [ ] Recheck current store eligibility on read. Hide stale or restricted badges immediately. Explain short sample, low result and restriction separately. Test refund and dispute effects independently of tier eligibility.
- [ ] Record the result and remaining gaps in `docs/delivery/handoffs/P05-15.md`.

```powershell
npm --prefix apps/api test -- test/plan05/badge.test.ts
```

### P05-16 · Availability-first discovery and identity privacy

**CX-2** · Requires 15

**Files.** Extend modules/inventory/discovery.ts and modules/inventory/routes.ts. Create modules/catalog/public-trust.ts. Coordinate with Plan 03 availability and store links.

**Records.** Read public trust snapshots only. No new source of eligibility. If caching, key by scope, availability inputs, trust revision and locale. Invalidate on restriction, stock, slot or policy change.

**Interface.** GET /discovery with existing filters adds {recommended:true,verifiedReviewCount:10} to an eligible result. A cold or unavailable projection gives no badge. Existing listings and filter behavior remain compatible.

- [ ] Start in `apps/api/test/plan05/discovery.test.ts`. A sold-out, outside-area, closed or restricted Recommended maker cannot outrank an eligible relevant maker. Test a qualifying result beyond the original SQL limit, equal-score ties and a badge expiring between page requests.
- [ ] Apply availability, region, time, method and product relevance before the badge signal and before limiting results. Preserve eligible alternatives separately. Use stable tie breaking by existing sort keys and ID.
- [ ] Use the badge only among suitable candidates. Never rank by Premium, referral identity or hidden case data. Keep paid placement and behavioral scoring out of the query.
- [ ] Verify public output contains no buyer reference, raw reason, private evidence or staff notes. If trust is unavailable, preserve normal discovery. If availability is unknown, do not claim orderability.
- [ ] Record the result and remaining gaps in `docs/delivery/handoffs/P05-16.md`.

```powershell
npm --prefix apps/api test -- test/plan05/discovery.test.ts
```

### P05-17 · Typed clients, fixtures and compatibility

**CX-4** · Requires 12, 15, 16

**Files.** Create packages/contracts/src/economics.ts, trust.ts and plan05-fixtures.ts there. Extend packages/contracts/src/client.ts, schemas.ts and index.ts.

**Records.** No new database writes. Define discriminated responses for original vs adjusted money, pending vs final benefits, unrated vs low rating, private vs public evidence and eligible vs insufficient sample. Bind receipts to actor, maker, order, currency and revision.

**Interface.** Client submitReview(O,{stars:5},key) → verified receipt. getMakerEconomics(W) → qualifying and benefit windows. getMakerTrust() → decision with counts. Include legacy statement fixtures, 409 conflicts, denied reads, missing projections and unknown command outcome.

- [ ] Start in `packages/contracts/test/plan05.test.ts`. Reject contradictory totals, negative counts, stars out of range, unknown states, cross-order responses and staff-only fields in public data. Preserve old ready-order receipts and signed checkout inputs.
- [ ] Collect each service’s success, denial, stale, pending and recovery samples. Validate exact units and nullable metrics. Treat absent fields on old responses as unavailable. Never manufacture 0% from a missing sample.
- [ ] Preserve idempotency across navigation and session recovery. Consume the owner-scoped review lookup by order to resolve a lost receipt. A mismatched response may follow a committed command. Refresh before resubmission.
- [ ] Map stable reason codes to UI copy keys. Keep financial calculations server-side. Run both consumer typechecks and test that private data does not enter public cache or notification models.
- [ ] Record the result and remaining gaps in `docs/delivery/handoffs/P05-17.md`.

```powershell
npm --prefix packages/contracts test -- test/plan05.test.ts
```

### P05-18 · Bilingual web and staff controls

**CX-4** · Requires 17

**Files.** Under apps/web/src/app/[locale]/ extend page.tsx, sign-in/page.tsx, orders/[id]/page.tsx, maker/page.tsx, maker/statement/page.tsx and ops/page.tsx. Create r/[token]/page.tsx and apps/web/src/components/plan05/ with Share.tsx, Economics.tsx, Reviews.tsx, Trust.tsx, Policy.tsx and copy.ts.

**Records.** Use 17. Hold only the opaque context in a scoped signup flow. Remove link material from the visible route after exchange. Never cache staff evidence on public pages. No raw credentials, contact details or tokens in test recordings.

**Interface.** Use the screen matrix below. On a threshold change preview affected scope, old and new counts and local effective time. Require explicit confirmation. A stale version returns the latest policy for review.

- [ ] Start in `apps/web/src/components/plan05/flows.test.tsx`. Test maker A/B isolation, existing and new buyer signup, denied admin, expiring grant, safe comment rendering, preserved 401 recovery and two-tab review submit. Check 390px, 1200px, keyboard, screen-reader status and 200% zoom in both directions.
- [ ] Implement the safe share route, storefront review list, order review form, maker dashboard and statement drill-down. Display selection reason, pending amounts and affected weeks separately.
- [ ] Show staff controls only with topic and scope authority. Provide scoped moderation and replay with a reason. Restore focus on errors. A lost reply shows a status lookup instead of a new command.
- [ ] Use a real browser and isolated API after component tests. Record English and Arabic screenshots of zero sample, exact boundary, policy change, duplicate review and signed correction. Distinguish human checks from automation.
- [ ] Record the result and remaining gaps in `docs/delivery/handoffs/P05-18.md`.

```powershell
npm --prefix apps/web test -- src/components/plan05/flows.test.tsx
```

### P05-19 · Installed mobile journeys

**CL-1** · Requires 17

**Files.** Extend apps/mobile/app/+native-intent.tsx, login.tsx, signup.tsx, discover.tsx, listing/[id].tsx, orders/[id].tsx and maker/statement.tsx under apps/mobile/app/. Add apps/mobile/src/screens/plan05/Share.tsx, Review.tsx, Trust.tsx and Economics.tsx. Extend apps/mobile/src/copy.ts.

**Records.** Consume the published contract. Keep pending review keys scoped to environment, actor and seller order. Clear private views on logout. Never store raw tokens, staff data or uncontrolled incoming URLs in persisted navigation history.

**Interface.** Verified link → safe store → signup context. Existing user → original pairing. Maker statement → GET /maker/economics and /maker/trust. Completed buyer order → review → receipt read after restart.

- [ ] Start in `apps/mobile/__tests__/plan05.test.tsx`. Test cold and warm link open, forged route, canceled signup, account switch, lost reply and process restart. A duplicate review never appears. Cover large text, Arabic mixed-direction values, offline state and accessible actions.
- [ ] Validate approved host and route before resolving. Preserve the intended destination across login. Generate the QR from the same approved share link as web. Leave production association and signing to Plan 07.
- [ ] Display marketplace and acquired rates per seller. Keep scoring separate from customer rating. Display unavailable, provisional and corrected amounts distinctly. Recover pending submissions on the same account.
- [ ] After Jest use an installed build against an isolated API. Preserve the existing device, app data and settings. Separate Android, iOS and human accessibility evidence. Never substitute a browser result for installed execution.
- [ ] Record the result and remaining gaps in `docs/delivery/handoffs/P05-19.md`.

```powershell
npm --prefix apps/mobile test -- --runTestsByPath __tests__/plan05.test.tsx
```

### P05-20 · Independent integrated acceptance

**Independent QA** · Requires 01–19 on one candidate

**Files.** Create docs/delivery/qa/plan05/RESULTS.md, economics.json, trust.json, reproduction.md and rehearse.ps1 in that directory. Retain only sanitized synthetic evidence. Record exact commits and policy IDs.

**Records.** No application schema. The future runner must assert isolated databases, synthetic users, fake provider, retained test state and no real sends. Record original and corrected journal IDs, order aliases, historical decisions, checksums of fixtures and versioned policies.

**Interface.** Proposed runner takes -Base, -Mode isolated and -Scenario all. Output per case includes build, mode, role, locale, expected, observed, status, artifacts and remaining gap. A missing provider or device yields BLOCKED for that row.

- [ ] First feed the future verifier a duplicate adjustment, a missing notice, a crossed maker ID and a rounded-up badge. Each must fail. An empty sample and unavailable client must never be reported as passing.
- [ ] Execute the drills below twice on the same retained operation IDs, then on a second isolated fixture set. Compare balances, unique rows, statement renderings and score membership. Capture driver, environment, clocks and event ordering.
- [ ] Re-run affected A01–A12 cases with emphasis on A01, A05–A08 and A10–A12. Preserve earlier evidence only with an explicit unchanged-path comparison. Produce a trace from every backlog ID to the tested scenario and artifact.
- [ ] Obtain independent acceptance of each exact head/base and final build. Separate sandbox results from unapproved live decisions. Publish unresolved monetary differences, blockers and named owners. No genuine payout or Premium charge is part of acceptance.
- [ ] Record the result and remaining gaps in `docs/delivery/handoffs/P05-20.md`.

```powershell
pwsh -NoProfile -File docs/delivery/qa/plan05/rehearse.ps1 -Base (git rev-parse HEAD) -Mode isolated -Scenario all
```

## Screen acceptance matrix

Use market-local dates with time zone, ISO currency and locale-aware minor-unit formatting. Isolate signs, percentages, timestamps and identifiers in right-to-left layouts. Preserve logical reading and keyboard order when mirroring. Expose full labels for charts, numeric context and a text history. Announce saved, failed and pending results once. Keep review drafts on a recoverable error for the same signed-in actor only.

| Entry and actor | English / Arabic | Behavior to verify |
|---|---|---|
| Maker share on web and phone | Share my store / مشاركة متجري | Copy or scan the verified link. Preview the intended store before leaving the app. Invalid link returns to safe discovery without promising a discount. |
| Buyer landing and signup | Create account / إنشاء حساب · Sign in / تسجيل الدخول | Show store identity. Offer ordinary login. Never promise the buyer a lower service fee. Preserve context through one signup and clear it on account change. |
| Buyer completed order | Review this order / قيّم هذا الطلب · Verified purchase / شراء موثّق | Select 1–5 stars with accessible labels and optional comments. Show the saved review after a lost reply. An issue report remains a separate action. |
| Store and search | Recommended / موصى به · No reviews yet / لا توجد تقييمات بعد | Distinguish verified review count from fulfillment history. Announce the badge as text. Show relevant available alternatives if the maker is unavailable. |
| Maker statement | Commission / العمولة · Weekly progress / التقدم الأسبوعي | Show source category, plan, original rate, best applicable rate, current count, units to next tier, qualifying dates, benefit dates and whether provisional. At the highest tier show that it has been reached. |
| Maker correction detail | Adjustment / تسوية · Next payout / الدفعة القادمة | Show the signed maker difference, original sale, triggering week, policy version, reason and pending or allocated state. A pending debit is never styled as received money. |
| Maker trust | Cook Success Rate / نسبة نجاح الطاهي · Insufficient history / سجل غير كافٍ | Explain counted and excluded outcomes, time bounds, weighted points, rating sample and unmet criteria. Keep no sample distinct from an actual 0%. |
| Web policy administrator | Change thresholds / تغيير الحدود · Effective from / يسري اعتبارًا من | Preview before and after counts, area, notice recipients and local effective time. On conflict reload the current version and require renewed confirmation. |
| Web moderator and Finance | Review history / سجل المراجعة · Recheck / إعادة التحقق | Enforce distinct scopes. Moderation needs a reason. Finance can trace a discrepancy without exposing private review history. A staff grant expiring on an open page disables the action. |

## Reproducible acceptance drills

All values below are expected results for future synthetic runs. The original financial examples use USD before tax and processing costs except where explicitly stated. Keep the rate used for the original sale separate from subsequent entries. Use independent histories for cases with incompatible starting conditions.

### E1 · Attribution and checkout

1. Issue A's link. Compare the QR and direct route. Register new C through it. Register D directly and have D open A's link. Also test an existing acquired customer opening B's link.
2. For C order from A and B together. Verify two independently priced seller orders. A uses the acquiring rate and B uses marketplace. A later search for A keeps the acquisition. D pays the same buyer fee and both D orders carry marketplace commission. Replay signup and checkout across web and installed app. Check no duplicate pair or charge. Test first valid link A followed by B before expiry, A at day 29, an expired context after 30 days, a fresh scan from a still-valid QR, revocation and re-creation.
3. Cancel an initial C/A order before a qualifying completion in a separate history. Confirm the D2 clock is unset. Complete one qualifying order and capture the starting reference. Cross the anniversary with Basic and Premium fixtures. Retry the completion event after switching plans. Keep the original order's facts.
4. Reproduce the following splits with $40 discounted product, $8 delivery, $2.40 buyer fee and no tax. For the four tier rows compare the final allocation after any earned adjustment. Each maker amount plus platform gross must equal the same buyer charge.

| Source | Rate | Commission | Buyer charge | Maker payable | Platform gross |
|---|---:|---:|---:|---:|---:|
| Standard marketplace | 16% | $6.40 | $50.40 | $41.60 | $8.80 |
| Basic first tier | 15% | $6.00 | $50.40 | $42.00 | $8.40 |
| Basic second tier | 14% | $5.60 | $50.40 | $42.40 | $8.00 |
| Premium first tier | 14% | $5.60 | $50.40 | $42.40 | $8.00 |
| Premium second tier | 12% | $4.80 | $50.40 | $43.20 | $7.20 |
| Acquired first year or later Premium | 8% | $3.20 | $50.40 | $44.80 | $5.60 |
| Acquired later Basic | 10% | $4.00 | $50.40 | $44.00 | $6.40 |

### E2 · Weekly benefit and policy history

1. In one market create three completed marketplace orders and two genuine referrals. Include one friend or relative. Five qualify. Check the referral rate stays independent. In alternate histories add a verified no-show, a proven fabricated order, a record-only entry and a proven artificial split. Each adds zero.
2. As Basic check eligible marketplace sales in the following week. Repeat with Premium activating Thursday and then on the final day. Earlier marketplace sales in that week receive the earned adjustment. Replaying the activation cannot add a second discount.
3. Use an America/New_York fixture for the weeks starting 2 March 2026 and 26 October 2026. Verify 167 and 169 hours respectively. Put completions one millisecond before and exactly at the closing boundary. Check the two orders land in different weeks. Repeat in UTC.
4. Publish a regional change from 3/5 to 4/7 with an area override. Check effective scope, notices and agreement version. Verify default activation next Monday. In an immediate exception confirm orders on both sides of the change. Group by their historical policy versions. At five orders the original schedule earns Basic 14% or Premium 12%. New terms earn Basic 15% or Premium 14%.
5. Move the maker midweek and verify the old market applies through Sunday. Simulate a free grant, lapse, three-day grace and unpaid expiry. Preserve this week’s Premium volume benefit through Sunday. Apply Basic referral pricing at the next post-expiry confirmation after year one. Preserve scheduled payouts and update only future allocations.

### E3 · Corrections, refunds and payout integrity

1. In separate histories remove one qualifying referral by executed full product refund from a five-order week. For Premium use four genuine referrals and a $100 marketplace beneficiary in the same week. For Basic use five qualifying sales and a single $100 marketplace beneficiary in the following week. With no overlap and the original thresholds, Premium changes from 12% to 14%, increasing commission from $12 to $14 and reducing the maker by $2. Basic changes from 14% to 15%, increasing commission from $14 to $15 and reducing the maker by $1. Record both historical policy IDs and beneficiary orders.
2. Replay the refund and the closing job concurrently. Check one adjustment, one balanced journal and one eventual allocation. Reverse the disqualification with independently verified evidence in a separate fixture and verify a compensating +$1 Basic or +$2 Premium maker entry, preserving both prior records. A pending dispute alone never removes volume.
3. At the standard rate remove $10 product from the $40 example. Refund $10.60 before tax. Commission goes from $6.40 to $4.80. Buyer net $39.80 equals maker $33.20 and platform $6.60. One qualifying order remains. Repeat the [Plan 04 F2 tax example](../../delivery/qa/plan04-exit/RESULTS.md) with $11.20 returned and $1.80 tax left. A delivery-only refund changes no product commission or count.
4. Test a sale initially at 16% with an earned Premium 12% rate. On $40 the maker credit is $1.60. After a $10 product refund the base commission on $30 is $4.80 and the target is $3.60. The remaining credit is $1.20. Adjust the previous credit down by $0.40 once if the original-rate refund was already posted. Reverse the operation order and compare final balances. For Basic at 14%, the $0.80 credit becomes $0.60 on $30 retained, a −$0.20 maker adjustment.
5. Exercise the backlog F10 discount fixture. $25 and $15 less $3.33 allocate discounts of $2.08 and $1.25 under the proposed rounding rule. $36.67 net yields $2.20 buyer fee and $5.87 at 16%. Reconcile cents per order. Never multiply a rounded aggregate average by the number of orders.
6. Stop the worker after durable posting but before acknowledgment. Restart, reconcile the same key, simulate a paid batch and a new hold. Assert no automatic bank send, no second settlement, no offset against an unrelated market, no change to provider fees and no unauthorized debt collection. Finance owns unresolved amounts.

### E4 · Reviews, outcomes and the badge

1. Have the purchaser rate one completed on-time order one star for taste. Attempt a second review and a different buyer's review. Only one verified review survives. Check the on-time success point, ledger and tier count remain unchanged. Review a moderated and reinstated comment through the authorized history. Verify acceptance at day 13 and rejection at day 15, an edit at 47 hours and refusal at 49 hours. Measure moderation turnaround from report time.
2. Use 19 complete successes and one proven partial at 0.75. Expect 19.75/20 = 98.75%. Add unresolved, buyer-caused and verified no-show cases. The denominator stays 20. Resolve the partial by a successful appeal. A full-success replacement yields 20/20 once. Repeat with a correction that removes an order from eligibility.
3. Compare maker failure after an evidenced missed original window, a refusal without evidence and a mutually accepted new window met on time. Check the reason and governing dates. Where Plan 03 is absent record fixture coverage separately. Verify one 0.50 contribution for multiple missing items or usable late fulfillment, 1 for an agreed replacement delivered correctly on time and pending review for mixed responsibility.
4. For a distinct threshold cohort take 19 full successes and one maker failure, plus eight five-star and two four-star reviews. Expect 95% and 4.8. Evaluate identical Basic and Premium stores. Then vary one condition at a time. Test 19 orders, nine reviews, one lower star, a restriction, a stale snapshot, natural expiry and no history. At 0/20 show a measured zero. At 0/0 show insufficient history.
5. Verify recommendations can improve ordering only among relevant, available results. Compare public, maker and unrelated staff reads after account changes. Record the reason behind any eligibility change without leaking the underlying private evidence.

## Exit record and ownership

Run each focused command above after its files exist. At integration use `npm run typecheck`, `npm test` and `git diff --check` from the root in an isolated checkout. Repeat the [financial rehearsal](../../delivery/qa/plan04-final/F04.md) at the candidate SHA. Compare baseline and candidate F1, F2, F7 and F8. Cover a changed offer, two sellers, lost reply, payment retry, cancellation, retained stock and receipt privacy. Never claim Stripe, physical device or human testing from a local fixture.

For each requirement record expected and actual values, actor and scope, scenario, policy IDs, build and tree, locale, device, timestamp, evidence link, independent reviewer and PASS, FAIL or BLOCKED. Include reproduction and owner for failures. For blocked evidence specify the action, expected outcome and artifact still needed. Preserve synthetic references for diagnosis. Keep signing secrets, raw tokens, private contacts and unredacted media out of evidence.

Sandbox completion requires an independent verdict on the integrated source and all mandatory evidence, with protected checks and required human approvals. A contract-only fixture proves its own behavior. Missing Plan 03 producer integration, unresolved live rules or Plan 06 subscription transitions must be reported separately. No plan completion or live activation is asserted here.
