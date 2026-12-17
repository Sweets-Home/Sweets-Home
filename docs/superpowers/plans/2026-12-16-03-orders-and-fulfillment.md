# Plan 03 · Dated orders, custom work, delivery and messaging

P1 · 16 December 2026 · Proposed task breakdown for the [roadmap](2026-11-19-00-roadmap.md) after Plans 01 and 02. This is a delivery plan. Implementation and acceptance remain open.

Use the [product specification](../../../Online-Cook-Portal-Implementation-Specification-2.pdf) pp. 5, 8, 9 and 11–14, plus the roadmap page index for pp. 4 and 7. [Backlog](../../../requirements-and-backlog.md) IDs below distinguish agreed rules from proposals. [F01 and F02](../../../first-30-days.md) are the first vertical drills. Their original estimates of 3–5 days each cover the drills only. Plan 07 runs alongside this work for privacy, media, notifications and deployment. Plan 05 owns referral economics, tiers and scoring.

## Start from the integrated system

Baseline `0ee83faa` includes #219. Inspect these seams before adding code. Reuse a passing path and add the missing regression test where the requirement is already implemented.

- [Inventory](../../../apps/api/src/modules/inventory/) and [orders](../../../apps/api/src/modules/orders/) own existing stock, checkout intent, queue, offers, payment lifecycle and cancellation. Keep one order and independent outcome per maker. Extend the current preview and consent flow.
- [Fulfillment](../../../apps/api/src/modules/fulfillment/fulfillment.ts) already stores listing IDs, postal codes, flat fee, ETA and revision. Preserve existing configured makers and pickup orders. The startDelivery function already checks confirmation and successful payment, locks the order and records dispatchedAt. Preserve that behavior without introducing a second status transition. [Handoff](../../../apps/api/src/modules/handoff/) already handles pickup. Extend its one-completion guarantee.
- [Plan 04](../../delivery/qa/plan04-exit/RESULTS.md) supplies tax, partial refunds, credit, cases and ledger evidence. Reuse the same payment and remedy services, including card-first refunds for mixed payments. Existing delivery and cancellation drills cover only part of F02.

## Dispatch and test order

Use the IDs below with prefix **P03-**. Each row is a separate ticket and PR. Proposed owners and paths are subject to [lane ownership](../../delivery/agents/) and shared admission. Before assigning new paths, record their owner in the lane files. CX-1 allocates fresh migration numbers and coordinates shared registration. Keep route, job, seed and driver integration append-only. Split cross-lane changes at the contract and hand off examples. Serialize overlapping paths. No ticket author accepts their own work.

Land 01 first. Then 02, 04 and 09 can proceed independently where ownership permits. Run the service-level F01 after 08 and F02 after 14. Repeat both through clients in 20. Any dependent integration follow-up must land before the relevant drill. Draft contract examples alongside service work, then land 17 before 18 and 19. Keep policy-dependent features gated while independent work proceeds. For each row first make the last column fail, implement the smallest change, then rerun it and the affected suites. Use synthetic personas, controlled clocks, isolated PostgreSQL and fake payments. Obtain named rule 6 approval for changes involving money, permissions, destructive migrations or production configuration.

### F01 · Dated capacity, quotes and amendments

| ID and owner | Needs | Implementation and requirement | Proof required |
|---|---|---|---|
| 01 · CX-1 schema | T05, T08 | R05.02, R06.01, R11.01. Add dated slot and work-unit constraints, variant quantities, reservation ownership and expiry, immutable quote/revision and invoice links. Constrain each revision's settlement identity. | Upgrade a populated ready-order fixture without changing its stock, terms or invoice. Reject duplicate keys and negative availability. |
| 02 · CX-2 catalog and inventory | 01 | R05.02–03. Version options, price, ingredients, allergens, cross-contact and method eligibility. Configure daily/weekly hours, blackouts, dated shared capacity, per-item stock, lead time and cutoff in market time. Keep accepted versions. | Cookies, assorted boxes and cake options share one slot. Two database sessions race for the last work unit. One wins. A disabled chilled variant stays unavailable. Editing a listing never adds capacity. |
| 03 · CX-2 checkout and jobs | 02 | R06.01, R09.01, R09.03. Revalidate quantity, geography, quote and slot at option/address changes, submit and finalization. Lock item and slot together. Reuse the five-minute buffer and payment retry clock. Release on decline, expiry or unconfirmed cancellation. | At 4:59 no maker visibility. At 5:00 release once. Cover after-hours, cutoff, latest feasible preparation, DST, late worker and capture racing expiry. Physical stock changes on successful commit only. Show feasible alternatives. |
| 04 · CX-2 inquiries and communication | 01, T08 | R08.02, R09.01. Link occasion, portions, design, flavor, references, needed time, handoff and allergy notes to an inquiry. Track the 12-hour first maker reply. Scope messages and attachment references to participants and audited case access. | Inquiry and negotiation hold zero stock. Warn on customer contact sharing. Mask Arabic and Western phone digits and formatted email before delivery or notification. Preserve safe dates and order numbers. No maker penalty from a customer message. |
| 05 · CX-2 quotes | 03, 04 | R11.01. Maker publishes immutable scope, lines, options, expiry, deadline, disclosures, fees, tax, separate delivery and handoff. Buyer accepts the exact current version then uses shared checkout. | Expiry requires a fresh offer. An edit at the same total invalidates consent. Old quote and stale checkout cannot commit. One failed maker leaves the other's result intact. |
| 06 · CX-2 amendments | 05 | R11.01–02. Either side requests changes on the paid order. Only maker sets positive, zero or negative difference. Show before/after quantities, terms, allergens, fees and tax. Both explicitly approve the same version. Reserve extra capacity atomically. | Buyer price input refused. Race two amendments. Reject, edit or expire one without changing binding terms or releasing original stock. No staff substitution for consent. |
| 07 · CX-3 settlement | 06, Plan 04 | R11.02, R14.02. Bind payment operation to order and revision. Collect a top-up, record a zero change or refund a permitted reduction once. Keep unresolved amounts reserved and reconcile with the same operation. | Failed top-up, delayed refund, duplicate report, restart and two clients produce at most one financial effect. No new order, second referral or duplicate payable. |
| 08 · CX-2 invoices | 07 | R11.01–02. Under the proposed sandbox settlement rule, activate changed terms only after the required result is verified. Commit or release capacity once. Link original and revised invoices with actors, version, quantities, old/new totals, difference and payment references. | Retrieve both invoices after restart. Pending settlement still shows the binding agreement. Zero delta needs both approvals and no provider call. Replaying activation changes nothing. |

### F02 · Coverage, dispatch and handoff

| ID and owner | Needs | Implementation and requirement | Proof required |
|---|---|---|---|
| 09 · CX-2 coverage | 01, T02, T08 | R12.01, R12.04. Validate market, listing, address, selected ZIP and optional maker-set diameter around dispatch point. Use straight-line distance for coverage. Recheck the slot at checkout with 03. | No circle uses ZIPs alone. For a 10-mile diameter test 4.99, 5.00 and 5.01 miles under the inclusive fixture. Outside circle in selected ZIP offers pickup. Reject outside ZIP for delivery. Missing coordinates cannot establish circle eligibility. |
| 10 · CX-2 delivery terms | 09, 03 | R12.02, R12.03, R12.04. Suggest using road time/distance, load, size and space. Show final fee and window before consent. Custom delivery has its own line. Reprice address changes by agreement. Enable Start Delivery upon confirmation, independent of Ready. Stamp actual departure on server, notify ETA. | Single tray versus event at same address. Maker receives owed delivery with zero delivery commission. Early departure works. Early arrival preserves the agreed window. Duplicate departure is idempotent. Questionable evidence goes to support. |
| 11 · CX-2 rescheduling | 08, 10 | R11.03, R14.03. Store each maker proposal, original window, responses and first refusal. Offer free cancellation or negotiation immediately on first rejection. Acceptance updates the agreed handoff window and on-time basis. | Reject proposal one, accept proposal two, retrieve both. Stale responses cannot overwrite current terms. Test both free-cancellation end policies below. |
| 12 · CX-3 refund integration | 11, 07, Plan 04 | R14.01–03. Use the decision table below, authoritative locked event order and component tax reversals. Record trigger, amounts, provider status and journal links separately from fulfillment. | Race cancel against capture, dispatch, revised agreement and completion. Reconcile duplicate requests, mixed tender and failed refunds. Preserve owed amounts until settlement. |
| 13 · CX-2 handoff | 10, scoped proof storage | R13.01. Retain code and independent dual confirmation. Record method, actors and time. Recorded door-drop permission allows a single destination photo to complete. For ordinary fallback send arrival location, photo and timestamps to review. Pickup fallback uses support evidence. | Single confirmation stays pending. Unauthorized photo cannot complete. Authorized photo needs no extra GPS, code or tap. Duplicate evidence racing code produces one completion and payable. Unrelated maker cannot read proof. |
| 14 · CX-2 failed handoff | 11–13 | R13.02, R13.03, R06.02. Verify notice, contact attempt, correct site, readiness or arrival. Distinguish pending proof, refusal reason, no-show and completed handoff. Record material deadline, damage, wrong item or change of mind. Require both parties to agree a redelivery fee and window. | Apply clocks below. Late maker, wrong site or missing proof goes to review. Verified no-show can preserve payable but excludes volume and score. No automatic paid retry or return of prepared food to stock. Log disposition and reason. |

### Discovery, clients and acceptance

| ID and owner | Needs | Implementation and requirement | Proof required |
|---|---|---|---|
| 15 · CX-2 discovery | 02, 09 | R04.02, R07.01–02. Add maker-approved story and translations, share link/QR, area, cuisine, occasion, method, date, quantity, price and distance filters. Orderability precedes ranking. Distinguish declared, cross-contact and unknown. Scope optional saved or per-order allergy sharing to a chosen maker. | QR opens the right store without overwriting attribution. Unapproved copy stays private. A topping change repeats the warning and records acknowledgment. No sharing with another maker, advertising or unrelated support. Empty search offers feasible alternatives. |
| 16 · CX-1 notifications | 04, 05, 11, 12, 14 | R08.02, p. 8. Deduplicate in-app events by recipient and transition. Cover deadlines, quote, approval, expiry, payment status, ETA, refusal, evidence and refund. Hand off sanitized payloads to Plan 07. | Two worker deliveries create one alert. No hidden pre-release request, unmasked contact, proof URL or private allergy information in previews. |
| 17 · CX-4 contracts | 01–16 for final integration | Extend packages/contracts with versioned requests, response unions, fixtures and recovery lookups for the preceding flows. Separate delivery address from chat, binding from proposed terms and financial from fulfillment status. | Round-trip positive, zero and negative changes. Reject inconsistent totals, stale identities and wrong actor fields. Preserve existing ready-order fixtures. |
| 18 · CX-4 web | 17 by slice | Maker schedule, storefront, inbox, pricing, dispatch and proof. Buyer discovery, disclosures, checkout, cancellation, agreements, invoices and support. Preserve request identity after interruption. | English and Arabic desktop and narrow layouts. Keyboard-only critical path, accessible status, expired session and two-tab recovery. Compare both actors' invoices. |
| 19 · CL-1 mobile | 17 by slice | Implement the corresponding installed flows using published contracts. Recover pending commands on restart and expose evidence permission failures safely. | English and Arabic on installed Android. Test large text, app restart during settlement, offline evidence retry, denied camera access and role isolation. Keep human screen-reader and other device evidence separate. |
| 20 · Independent QA | 01–19 integrated | Run F01, F02, communication and discovery drills on the same application revision. Recheck affected [A01–A12](2026-11-19-00-roadmap.md) guarantees and document any separately gated provider or device coverage. | Attach build, role, timestamp, redacted screens, operation IDs, capacity movements, invoices, journal and provider references. Record expected, observed, PASS/FAIL/BLOCKED and gaps. Re-review changed head or base. |

## Cancellation and wait-time oracles

| Trigger | Customer | Accounting and fulfillment |
|---|---|---|
| Before confirmation | No final charge. Resolve in-flight capture by void or refund if necessary. | Release uncommitted holds once. No sale commission. |
| Confirmed customer cancellation before departure | Retain product and attributable service fee. Return paid delivery. Pickup delivery is zero. | Eligible product proceeds net of commission. No delivery payable. |
| Customer cancellation after departure | Retain product, service fee and delivery. | Same product proceeds plus full delivery. |
| Maker cancellation or eligible cancellation after refused replacement | Full refund including service fee, delivery and applicable tax. | Zero sale commission. Maker owes only actual unrecovered processing cost. |
| One canceled or confirmed missing item | Return item, allocated service fee and applicable tax. | Recompute commission on retained items. Platform bears normal processing cost. |
| Completed handoff or contested facts | Open support case. | Preserve proof and use Plan 04 authority and appeal rules. |

Reverse applicable tax on refunded components. Exclude canceled orders from tier counts. Track due, queued, processing, failed and settled refunds separately. Keep original invoices and preserve explicit stock disposition.

- Pickup requires ready and notice. For a 14:00 end, 14:29:59 is too early and 14:30 is the first eligible review time.
- Delivery waits ten minutes after the later of verified arrival and agreed start. For a 14:00 start, 13:50 arrival gives 14:10 and 14:07 arrival gives 14:17. Test one second before and at each boundary. Time alone cannot verify fault.

## Policy decisions to keep explicit

| Proposed area | Sandbox proof and release gate |
|---|---|
| R05.03, R09.03 | Exercise draft, incomplete, active, paused, archived and restricted states. Keep rush pricing optional and agreed. Compare two receiving-hours for manual preorder with earlier feasible preparation start. Validate quote expiry, exact hold duration and preapproved auto path after buffer. Obtain owner policy before enabling defaults. No superseded 12/24-hour cancellation grace. |
| R11.02 | Test extra reservations and settlement before activation. Obtain approval for reservation expiry and handling unknown financial outcomes before enabling the workflow. |
| R12.04 | Label inclusive boundary and synthetic handling bands as fixtures. Obtain signed edge, pricing and disputed-departure rules. No inherited dollar bands or platform mileage cap. |
| R14.03 | Demo retains the free right until delivery even after later agreement. Compare ending it at subsequent acceptance as a separate fixture. Founders select the live duration. |
| pp. 8, 13 | Approve media access, retention, link and masking policy and local failed-handoff storage/disposition before activation. Use private synthetic proof in tests. Keep unapproved conduct penalties disabled. |

## Rehearsal and release

1. **F01.** Maker opens one dated slot shared by two products. Two buyers compete. Verify one reservation and release it. Send an inquiry, confirm no hold, accept a versioned quote and complete checkout after the buffer. Amend on separate fixtures for positive, zero and negative differences. Invalidate one stale approval, interrupt settlement and replay. Retrieve original and linked revised invoices. Confirm one order, one applicable delta and correct capacity.
2. **F02.** At 5.01 miles within the ZIP choose pickup. On eligible delivery orders exercise three separate branches. Reject a replacement and cancel for a full refund. Dispatch without Ready and submit an authorized photo twice for one completion. Arrive early without permission and verify the wait rule and evidence review. Reconcile customer, maker and platform amounts independently.
3. **Communication and discovery.** Open the approved store QR in both languages. Change a variant and acknowledge the changed disclosure. Send formatted contact details and a harmless date in separate messages. Check sender warning, recipient text, notifications and unrelated account isolation.
4. **Run validation.** From the repository root with existing dependencies, run `npm run typecheck` and `npm test` in the isolated test environment. For focused API work run `node ../../node_modules/vitest/vitest.mjs run test/checkout.test.ts test/handoff.test.ts` from apps/api and add each new suite to the invocation. Use the [Plan 04 replay](../../delivery/qa/plan04-exit/RESULTS.md) for affected financial paths with the candidate SHA. Keep prior orders, settings and private configuration intact.
5. **Close only on evidence.** Link each ticket and handoff, policy version, test result and remaining gate. Independent QA accepts the integrated sandbox build. Real provider tests, human accessibility checks and iPhone/VoiceOver require their own evidence when applicable. Record blocked checks explicitly. Production readiness remains with Plan 07.

## Implementation briefs

All steps below are future work. Paths, wire fields, error names and migrations are proposals against the baseline. No schema, endpoint, setting, worker or feature is being deployed by this document. Use the tables above for acceptance, including negative cases. Keep all proposal switches disabled outside approved fixtures.

**Reading the cards.** Paths are repository-relative. Under apps/api/src, an unqualified module path starts at modules/. CX-1 owns the additive schema in 01 for all later cards. The listed table names describe the matching part of that migration set. Reserve the next free numbers at integration if 027–030 are taken. Existing tables and routes remain compatible. For each new API module add its registration to apps/api/src/routes.ts and any worker to apps/api/src/jobs/registry.ts once, in the owning PR. Append synthetic fixtures only through the lane-approved sandbox helpers. Never edit old migrations. Shared domain exports require CX-2 and contract exports CX-4.

**Database conventions.** New entities have UUID primary keys, typed foreign keys, recorded actor, market and creation time. Use composite maker/market references where ownership spans tables. Use integer minor units in one order currency, nonnegative quantities and fees, signed deltas, positive versions, timestamptz instants and the market's IANA timezone for display and receiving hours. Store immutable snapshots and append-only decisions. Unique business keys guard against repeats with a new transport key. Lock the existing checkout/order aggregate first, then dependent revision, item and shared slot rows in stable ID order consistent with current checkout. Read the clock after acquiring locks. Retry serialization conflicts using the same command identity. Never call a provider while holding those locks.

**Wire conventions.** Examples show relevant fields only. Letter IDs stand for distinct synthetic UUIDs. D and B in checkout digests represent full lowercase 64-character hex digests. T is a server timestamp. Address A in coverage examples is the existing inline DeliveryAddress object {line1:"10 Test Avenue",city:"Example",region:"MD",postalCode:"20910"}. Code spans below use abbreviated field notation. Prefix routes with /v1, expand O to /orders/:orderId and I to /inquiries/:inquiryId. Keep existing authenticated command wrappers, response envelopes and checkout intent identity. Send Idempotency-Key on commands. Bind each key to principal, operation and payload. Repeated identical commands return the original receipt. Changed payload with the same key conflicts. Require expectedVersion on aggregate updates. Derive actor and price authority on the server. Validate strict bodies and return only role-scoped fields. Return 401 for expired identity, 403 for forbidden actions, non-disclosing 404 for unrelated objects, 409 for stale state and 422 for invalid input on proposed routes. Preserve existing error mappings where they differ. A 202, timeout or lost response requires a status read before replay. Reauthenticate the same account and reconcile the original key. Never retry a money command under a new identity to resolve uncertainty.

**Test convention.** Each card's command runs from the repository root in a future isolated test checkout with installed dependencies. Create the named test first. Observe the specified behavioral failure, implement the steps, rerun the command and retain the results. For server tests use the existing test harness and a fresh local PostGIS test database with fake provider and test retention. Never point the tests at the shared sandbox. Test contested transitions with two real database connections and a barrier, then reload persisted rows on a third connection. Each API ticket hands CX-4 a success, conflict, pending where applicable, and denied fixture. UI notes are acceptance inputs to 18 and 19. They do not grant backend owners UI paths.

### P03-01 · Schema and upgrade

**Files.** Create apps/api/src/db/migrations/027_dated.sql, 028_agreements.sql, 029_fulfillment_proof.sql and 030_communication.sql in dependency order. No public route or screen.

**Records.** 027 creates capacity, option and hold records from 02–03. 028 creates inquiry headers before quotes, agreements, settlement and invoices from 04–08. 029 creates coverage, windows, decisions, evidence and attempts from 09–14. 030 adds message, disclosure and profile records from 04 and 15. Reuse notifications. Index each parent/version and due work by status and deadline.

**Interface.** Database only. Existing ready-order reads must return the same projection before and after upgrade.

- [ ] Write failing cases in `apps/api/test/plan03/upgrade.test.ts`. Roll back a failed migration transaction. Disable new writes before reverting a reader. Preserve new history for a forward repair. Reject invalid end times, duplicate invoice versions, wrong-owner links and overcommitted capacity. Compare legacy reads before and after.
- [ ] Load an existing pickup order, stock movement, invoice projection and delivery setting.
- [ ] Apply migrations once through the existing runner.
- [ ] Leave historical orders without new optional associations readable.
- [ ] Require one current version per aggregate and prohibit cross-maker relationships.
- [ ] Rerun the focused suite and attach output to the handoff.

```powershell
npm --prefix apps/api test -- test/plan03/upgrade.test.ts
```

### P03-02 · Availability and dated variants

**Files.** Create catalog/options.ts and inventory/slots.ts. Extend inventory/discovery.ts and inventory/stock.ts.

**Records.** Store maker_calendars with zone, weekday hours, dated overrides, blackout, lead and cutoff. Store listing_options keyed by listing_version_id and option key with price, disclosure version, eligibility, method and work units. capacity_slots has maker_id, resource, starts_at, ends_at, limit_units, held, committed and version. Unique maker/resource/start. Require end after start and held + committed ≤ limit. Prevent overlapping buckets from duplicating a shared resource.

**Interface.** PUT /maker/calendar {expectedVersion:2,blackouts:["2027-01-03"],zone:"America/New_York"} → {version:3}. GET /listings/:id/slots?date=2027-01-04 → {slots:[{id:S,available:1,version:3}]}.

- [ ] Write failing cases in `apps/api/test/plan03/slots.test.ts`. Race cake and box on one remaining unit, then replay the loser after release. Quote edits cannot raise limits. A nonexistent local time yields no option. Show Choose another time / اختر وقتًا آخر with eligible alternatives.
- [ ] Expand weekly rules into dated intervals.
- [ ] Apply closures before overrides, enforce variant flags and reject ambiguous local times without an offset.
- [ ] Compute feasible units from both remaining work and available item stock.
- [ ] Block edits below existing commitments.
- [ ] Rerun the focused suite and attach output to the handoff.

```powershell
npm --prefix apps/api test -- test/plan03/slots.test.ts
```

### P03-03 · Preorder admission and timers

**Files.** Extend orders/offers.ts, orders/registration.ts, orders/checkout.ts, orders/intents.ts and orders/lifecycle.ts, plus inventory/slots.ts. Create orders/preorder.ts. Extend packages/domain/src/fingerprint.ts to bind selection, disclosure, quote and slot versions to the shared digest. Preserve legacy digest bytes for ready orders without these fields.

**Records.** slot_holds links reservation, slot, units, state and expires_at. Unique reservation/slot. Group identical resources per maker before locking. Snapshot option, cutoff, policy version, receiving window and slot on each admitted order. Link item stock only when applicable.

**Interface.** POST /checkout/preview {marketId:M1,sellers:[{makerId:M,kind:"preorder",slotId:S,slotVersion:3,lines:[{listingVersionId:L,quantity:1}]}]} → {offers:[{offerId:F,digest:D}]}. POST /checkouts {marketId:M1,clientIntentId:C,basketDigest:B,offers:[{offerId:F,digest:D}],paymentMethodRef:P} → {status:"processing"}. GET /checkout-intents/:clientIntentId returns each maker outcome.

- [ ] Write failing cases in `apps/api/test/plan03/preorder.test.ts`. Test 4:59/5:00, ready manual 30 minutes, proposed preorder two receiving-hours across closure, stale slot during payment, delayed worker and crash after commit. Show Reserved / محجوز and the server deadline without announcing each tick.
- [ ] Preview without holds. Bind slot, fulfillment and option versions per seller. In registration compare actual accepted terms and surface material changes even with equal totals. Test same-price slot and allergen changes and two different makers.
- [ ] On submit lock, recalculate and reserve item and shared work in one transaction.
- [ ] Hide from maker for five minutes.
- [ ] Route once at release.
- [ ] For manual flow compute deadline from receiving intervals capped by latest preparation start.
- [ ] Reject infeasible requests.
- [ ] For automatic flow require configured authority.
- [ ] Commit once after verified payment.
- [ ] Reconcile late success via existing compensation.
- [ ] Rerun the focused suite and attach output to the handoff.

```powershell
npm --prefix apps/api test -- test/plan03/preorder.test.ts
```

### P03-04 · Inquiry and masked conversation

**Files.** Create orders/inquiries.ts and orders/messages.ts. Keep media references behind the Plan 07 private storage boundary.

**Records.** inquiries records customer, maker, occasion, portions, flavor, references, needed_at, handoff, notes, reply_due_at, first_reply_at and optional seller_order_id. order_threads has a unique inquiry link or seller_order_id, or both after conversion. Require at least one parent and matching maker/customer. thread_messages stores thread, sender, client_message_id, sanitized text and scoped media IDs. Unique sender/thread/client_message_id. Separate immutable audit entries for authorized support reads.

**Interface.** POST /inquiries {makerId:M,portions:12,occasion:"birthday"} → {id:I,held:0}. POST I/messages {clientMessageId:X,text:"a@example.invalid"} → {messageId:Y,masked:true}. GET I/messages returns sanitized history. GET and POST O/messages use the same contract for confirmed ready and preorder purchases without inquiries. Create a thread on first send under a unique order constraint. Reuse a converted quote thread. Verify order membership and preserve buffer visibility restrictions.

- [ ] Write failing cases in `apps/api/test/plan03/messages.test.ts`. Race first reply with 12-hour deadline. Replay a message after lost response. Check formatted numbers versus dates and order references. Other makers see no thread. Show Contact hidden / تم إخفاء بيانات التواصل. Keep addresses in fulfillment fields.
- [ ] Create inquiry with zero reservations.
- [ ] Normalize both digit systems and punctuation for detection.
- [ ] Mask phone/email spans before recipient storage, previews and notifications.
- [ ] Reject unapproved links and inaccessible uploads.
- [ ] Record first maker reply once and enqueue one deadline notice without assigning blame.
- [ ] Rerun the focused suite and attach output to the handoff.

```powershell
npm --prefix apps/api test -- test/plan03/messages.test.ts
```

### P03-05 · Immutable quote checkout

**Files.** Create orders/quotes.ts. Extend orders/offers.ts and orders/checkout.ts.

**Records.** quote_versions unique on inquiry_id/version stores scope, lines, portions, references, slot, deadline, allergy snapshot, product, fee, tax, delivery and expiry. quote_consents unique on quote_version_id/customer_id with terms digest and time. Tie one consumed version to its checkout intent.

**Interface.** POST I/quotes {priceMinor:2000,deliveryMinor:500,slotId:S} → {quoteId:Q,version:2,totalMinor:2620} with zero tax and 120 service fee. POST I/quotes/:quoteId/accept {expectedVersion:2} → {consentId:A}. Pass A as sellers[].quoteConsentId to preview. Use the quote's listing versions and options as lines. Verify the published maker, digest and customer match.

- [ ] Write failing cases in `apps/api/test/plan03/quotes.test.ts`. Invalidate consent after a same-total allergen or window edit. Test expiry at lock acquisition and two simultaneous checkout attempts. No stock hold in negotiation. Show Quote expired / انتهت صلاحية العرض and request a fresh version.
- [ ] Only the inquiry maker publishes.
- [ ] Show separate delivery and all changed terms.
- [ ] Verify customer consent against the latest digest at preview, submit and finalization.
- [ ] Require a new offer on expiry.
- [ ] Reuse 03 for the buffer.
- [ ] Keep proposed preapproved automatic routing gated.
- [ ] Rerun the focused suite and attach output to the handoff.

```powershell
npm --prefix apps/api test -- test/plan03/quotes.test.ts
```

### P03-06 · Amendment approvals

**Files.** Create orders/amendments.ts and extend orders/view.ts and inventory/slots.ts.

**Records.** order_revisions unique on order_id/version with base agreement, proposed snapshot, signed delta, deadline and state. revision_votes unique on revision_id/party, with actor and digest. revision_holds unique on revision_id/resource. Permit at most one settling revision per order.

**Interface.** POST O/changes {note:"12 portions"} → {changeId:H}. POST O/revisions {changeId:H,deltaMinor:300} → {revisionId:R,version:2}. POST O/revisions/:id/votes {expectedVersion:2,decision:"approve"} → {state:"awaiting_other"}.

- [ ] Write failing cases in `apps/api/test/plan03/amendments.test.ts`. Race final approval with edit, expiry and cancellation. Preserve old terms and release only unneeded extra holds. Never release pending financial holds on a timeout. Show Current / الحالي and Proposed / المقترح side by side.
- [ ] Either party requests scope.
- [ ] Reject price keys from customers.
- [ ] Maker proposes the difference.
- [ ] Recompute affected components and reserve only positive extra units.
- [ ] Both actors explicitly approve identical terms.
- [ ] On edit invalidate votes and re-evaluate extra holds.
- [ ] Keep original commitments until activation.
- [ ] Rerun the focused suite and attach output to the handoff.

```powershell
npm --prefix apps/api test -- test/plan03/amendments.test.ts
```

### P03-07 · Financial difference

**Files.** Create payments/revision-settlement.ts and payments/revision-jobs.ts. Reuse payments/refunds.ts, payments/tender/ and the existing fenced job registry.

**Records.** revision_settlements unique on revision_id and operation_key records currency, signed amount, state, attempt/refund links and provider evidence. Unique provider reference scoped by provider account. Store verified ledger effects under one business identity.

**Interface.** GET O/revisions/:id/settlement → {operationId:K,state:"pending",deltaMinor:300}. POST O/revisions/:id/payment {expectedVersion:2,paymentMethodRef:P} → {operationId:K,state:"processing"}. No client supplied settlement status.

- [ ] Write failing cases in `apps/api/test/plan03/settlement.test.ts`. Test +300, 0 and −300 cents, insufficient refundable balance, delayed authentication, lost response and duplicate event. Failed or unknown settlement leaves original agreement visible. Show Payment pending / الدفع قيد الانتظار. Escalate unknown outcomes to Finance.
- [ ] After both votes, lock order, validate remaining refundable components and reserve one operation.
- [ ] Enqueue after durable intent in the same transaction.
- [ ] Positive requires authorized additional payment, zero records a no-charge receipt, negative uses capped Plan 04 reversals.
- [ ] Worker rechecks authority and reconciles uncertain reports before retry.
- [ ] Keep extra payment separate from original capture.
- [ ] Rerun the focused suite and attach output to the handoff.

```powershell
npm --prefix apps/api test -- test/plan03/settlement.test.ts
```

### P03-08 · Binding agreement and invoices

**Files.** Create orders/invoices.ts and extend orders/amendments.ts and orders/view.ts.

**Records.** order_invoices unique on order_id/version and revision_id when present. Store previous_invoice_id, original snapshot reference, accepted lines, actors, old/new amounts, delta, currency, fee/tax breakdown and settlement links. Keep original immutable.

**Interface.** GET O/invoices → {versions:[1,2],active:2}. GET O/invoices/2 → {previous:1,oldMinor:2620,deltaMinor:300,totalMinor:2920,operationId:K}.

- [ ] Write failing cases in `apps/api/test/plan03/invoices.test.ts`. Restart between provider confirmation and activation. Reprocess the same event and obtain one invoice and one capacity adjustment. Check buyer and maker projections omit private funding fields where required. Show Original invoice / الفاتورة الأصلية and Revised invoice / الفاتورة المعدّلة.
- [ ] At confirmation preserve invoice one.
- [ ] On verified settlement lock and compare base version, swap active terms, finalize extra capacity and append revised invoice atomically.
- [ ] Release surplus according to disposition policy.
- [ ] A competing cancellation records its trigger under the order lock. Block new deltas, preserve the binding invoice and both sets of holds, and reconcile any in-flight delta before releasing stock or computing the remaining refund. If cancellation won before activation, compensate a captured top-up once and count any settled reduction against the refund. If activation won, apply policy to the linked revised invoice. Record operation and journal references even for an unapplied revision. Test both event orders and a duplicate late success.
- [ ] Rerun the focused suite and attach output to the handoff.

```powershell
npm --prefix apps/api test -- test/plan03/invoices.test.ts
```

### P03-09 · Delivery geography

**Files.** Extend fulfillment/fulfillment.ts. Create fulfillment/coverage.ts. Preserve existing GET /makers/:makerId/fulfillment and PUT /maker/fulfillment.

**Records.** delivery_zones unique on maker_id/revision references the existing ZIP policy and stores optional private dispatch point, positive diameter and boundary policy. Require a valid point when a circle exists. Keep dispatch coordinates out of public projections.

**Interface.** POST /fulfillment/options {makerId:M,address:A,listingId:L} → {delivery:false,pickup:true,reason:"outside_circle",zoneVersion:4}.

- [ ] Write failing cases in `apps/api/test/plan03/coverage.test.ts`. Test the three distance fixtures above, denied ZIP, missing geocode and stale zone revision. A route service outage cannot broaden coverage. Show Pickup available / الاستلام متاح without exposing the private center.
- [ ] Validate normalized address and market before ZIP.
- [ ] No circle means ZIP only.
- [ ] With a circle compare full precision straight-line distance to half the diameter.
- [ ] Return only eligible methods and reason.
- [ ] Re-evaluate on address change.
- [ ] Add slot checks through 10 when 03 lands.
- [ ] Rerun the focused suite and attach output to the handoff.

```powershell
npm --prefix apps/api test -- test/plan03/coverage.test.ts
```

### P03-10 · Delivery price and departure

**Files.** Create fulfillment/pricing.ts. Extend orders/delivery.ts, orders/offers.ts and orders/routes.ts. Keep Start Delivery on its existing command.

**Records.** delivery_terms unique on order_id/version stores scoped address snapshot, immutable address digest, road time and distance, handling category, accepted fee, ETA window and policy version. delivery_departures unique on order_id/attempt with server time and actor. Preserve existing dispatch markers as the authoritative transition.

**Interface.** POST /checkout/preview {marketId:M1,sellers:[{makerId:M,fulfillment:{method:"delivery",address:A},zoneVersion:4,lines:[{listingVersionId:L,quantity:1}]}]} → {offers:[{deliveryMinor:800,windowId:W}]}. POST O/start-delivery {expectedVersion:5} → {status:"confirmed",dispatchedAt:T,version:6}. Use the actual departure timestamp to distinguish departure from confirmation.

- [ ] Write failing cases in `apps/api/test/plan03/departure.test.ts`. Compare tray and event fixtures at one address. Missing routing inputs require manual quote. Race cancellation and departure in both orders. Replay departure without moving time or double-paying. Show Start delivery / بدء التوصيل and early ETA alongside agreed time.
- [ ] Calculate a suggestion only with approved inputs.
- [ ] Distinguish coverage distance from road estimate.
- [ ] Require customer acceptance of final price and window.
- [ ] Reject stale address digest.
- [ ] At actual departure lock confirmed delivery, compare version, record once and queue ETA.
- [ ] Ready remains optional.
- [ ] Rerun the focused suite and attach output to the handoff.

```powershell
npm --prefix apps/api test -- test/plan03/departure.test.ts
```

### P03-11 · Replacement windows

**Files.** Create orders/reschedule.ts. Extend orders/view.ts, orders/lifecycle.ts, orders/maker-cancel.ts and orders/delivery.ts. Expose a single cancellation trigger snapshot with actor, version, confirmed, departure and refusal times, accepted components and settlement references. Leave existing effects unchanged until 12 replaces the affected path atomically.

**Records.** window_proposals unique on order_id/sequence stores old and proposed start/end, expiry and maker. window_responses unique on proposal_id stores customer decision and timestamp. Persist first_refusal_at, rule version and current window reference on the agreement projection.

**Interface.** POST O/windows {expectedVersion:6,start:"2027-01-04T19:00:00Z",end:"2027-01-04T20:00:00Z"} → {proposalId:W}. POST O/windows/:id/respond {expectedVersion:7,decision:"reject"} → {freeCancel:true}. GET O/windows returns ordered history.

- [ ] Write failing cases in `apps/api/test/plan03/windows.test.ts`. Race accept and reject. Replay refusal after later acceptance. A stale scheduled job checks the current window before acting. Show Cancel for free / إلغاء مجاني and Keep negotiating / متابعة التفاوض. Preserve the selected rule after market changes.
- [ ] Allow maker proposal after confirmation.
- [ ] Present old and new window without changing the original ETA basis.
- [ ] Lock on response.
- [ ] Rejection opens the free-cancel right and preserves history.
- [ ] On acceptance lock old and proposed capacity in stable order. Recheck current cutoff, feasibility, item stock and shared work. Atomically transfer only the changed commitment, swap the window and replace future timers. If another order won the last slot, return 409 and keep the original window, capacity and first refusal intact.
- [ ] Route price changes through 06–08.
- [ ] Rerun the focused suite and attach output to the handoff.

```powershell
npm --prefix apps/api test -- test/plan03/windows.test.ts
```

### P03-12 · Cancellation and refund reconciliation

**Files.** Create payments/cancellation-effects.ts. Reuse the existing order cancel and maker-cancel commands via their current service boundary. Before dispatch, reserve explicit CX-2 integration of the new service in orders/lifecycle.ts, orders/maker-cancel.ts and orders/delivery.ts through a separately owned follow-up if required. Never post both legacy and new effects for a trigger. CX-2 owns any order adapter in 11 and publishes the trigger snapshot first.

**Records.** cancel_decisions unique on order_id/trigger_event_id stores applicable agreement, dispatch and refusal references, locked decision time, versioned policy and component amounts. Link existing refund reservations, ledger entries and cases. Cap by remaining captured amount per component across all remedies.

**Interface.** POST O/cancel {expectedVersion:8} → {refundDueMinor:2920,state:"queued"} via subsequent GET O. Omit any trusted client amount or dispatch time. Completed handoff → 409 with support action.

- [ ] Write failing cases in `apps/api/test/plan03/cancellation.test.ts`. Test confirmed delivery with product 2000, fee 120, delivery 800 and zero tax. Refund 800 before departure, 0 afterward, 2920 for eligible free cancellation on separate fixtures. Repeat with tax, mixed tender and partial prior refund. Show Refund due / استرداد مستحق until provider evidence.
- [ ] Apply the cancellation table in this plan using server history.
- [ ] Revalidate free right inside the lock.
- [ ] Separate due, queued, processing, failed and settled.
- [ ] Route disputed evidence to support.
- [ ] Record only actual unrecovered processor costs.
- [ ] Keep failed amounts reserved and retry the same operation.
- [ ] Rerun the focused suite and attach output to the handoff.

```powershell
npm --prefix apps/api test -- test/plan03/cancellation.test.ts
```

### P03-13 · Door-drop permission and proof

**Files.** Create handoff/proof.ts. Extend handoff/routes.ts and handoff/handoff.ts. Use a private synthetic media adapter until Plan 07 approval.

**Records.** door_permissions records order, customer, destination version, grant and revocation times. handoff_proofs unique on order_id/attempt/media_id records uploader, purpose, timestamp, scoped media reference and optional location. Reuse handoffs as the only completion record.

**Interface.** POST O/door-permission {expectedVersion:5,allow:true,destinationVersion:2} → {permissionId:G}. POST O/handoffs/photo {expectedVersion:7,mediaId:B,permissionId:G} → {state:"completed",method:"door_photo"}.

- [ ] Write failing cases in `apps/api/test/plan03/proof.test.ts`. Test revoked permission during upload, replaced address, unreadable attachment and replay racing code. Unrelated viewers receive no proof. Pending photo cannot issue payable. Show Under review / قيد المراجعة separately from Delivered / تم التوصيل.
- [ ] At confirmation create handoff_attempts sequence one exactly once, including pickup. Backfill a missing attempt lazily on first use under the order lock for confirmed legacy orders. Only 14 creates later attempts.
- [ ] Obtain explicit customer permission tied to destination.
- [ ] Verify private media ownership and permission again under the order lock.
- [ ] On authorized door photo complete once without separate location.
- [ ] Otherwise accept ordinary delivery proof only for review with site and timestamp.
- [ ] Retain existing code, party confirmation and reviewer routes.
- [ ] Rerun the focused suite and attach output to the handoff.

```powershell
npm --prefix apps/api test -- test/plan03/proof.test.ts
```

### P03-14 · Wait clocks, refusal and redelivery

**Files.** Create handoff/attempts.ts and handoff/wait-jobs.ts. Extend handoff/routes.ts and inventory/stock.ts for disposition.

**Records.** handoff_attempts unique on order_id/sequence stores agreed window version, arrival, notice, contact, site, reason, eligibility time and result. attempt_events append distinct evidence IDs. redelivery_votes unique on attempt_id/terms_version/party. Reference stock movement reason and case. The first attempt belongs to 13. For later attempts append a sequence only after both votes and any required financial confirmation. Do not reuse prior departure or door permission.

**Interface.** POST O/attempts/:id/events {kind:"arrival",proofId:B} → {state:"awaiting_verification"}. GET O/attempts → {eligibleAt:"2027-01-04T19:10:00Z",reviewRequired:true}. POST O/attempts/:id/redelivery-votes {termsVersion:2,decision:"approve"} → {state:"awaiting_other"}.

- [ ] Write failing cases in `apps/api/test/plan03/attempts.test.ts`. Check both boundaries to the second, stale timers, wrong location, absent notice and concurrent confirmations. Verify no automatic charge, no second payable and no tier credit. Show Waiting for confirmation / بانتظار التأكيد. Keep failed and verified no-show distinct.
- [ ] Compute eligibility from the wait-time oracles.
- [ ] Persist the timer and verify current window, contact and proof again when it fires.
- [ ] Timer opens review only.
- [ ] Authorized review records outcome.
- [ ] Route material lateness, wrong item and damage to cases.
- [ ] New fee uses amendment consent before another attempt.
- [ ] Rerun the focused suite and attach output to the handoff.

```powershell
npm --prefix apps/api test -- test/plan03/attempts.test.ts
```

### P03-15 · Discovery, store and allergy consent

**Files.** Extend inventory/discovery.ts. Create catalog/storefront.ts and catalog/allergy-sharing.ts.

**Records.** store_copy keyed by maker, locale and version records exact approved content, approver and timestamp. allergy_preferences is private to the customer. allergy_shares ties order or inquiry, customer, maker, preference version, consent and revocation. disclosure_reads unique on actor, selection and terms digest.

**Interface.** GET /stores/:makerId?locale=ar → {copyVersion:3,approved:true}. POST /maker/store/approve {locale:"ar",expectedVersion:3} → {published:3}. POST /allergy-shares {inquiryId:I,makerId:M,preferenceVersion:2} → {shareId:B}.

- [ ] Write failing cases in `apps/api/test/plan03/discovery.test.ts`. Switch topping from declared absence to unknown. Repeat the alert and require acknowledgement. Verify revoked access, unrelated roles and unapproved translation. Show Contains / يحتوي على, Possible cross-contact / احتمال التلامس العرضي and Unknown / غير معروف distinctly.
- [ ] Publish only maker-approved localized versions.
- [ ] QR resolves canonical store URL without overriding attribution.
- [ ] Filter eligible dates, quantity and methods before ranking.
- [ ] Keep guest filters local.
- [ ] Require explicit opt-in for saved preferences and independent scoped sharing.
- [ ] Invalidate acknowledgement after changed disclosure.
- [ ] Rerun the focused suite and attach output to the handoff.

```powershell
npm --prefix apps/api test -- test/plan03/discovery.test.ts
```

### P03-16 · Notifications and recovery

**Files.** Extend apps/api/src/platform/notifications.ts and outbox.ts in that directory. Create apps/api/src/platform/order-alerts.ts. Producers in prior cards supply durable transition events.

**Records.** Reuse notifications and outbox. Derive a stable event key from aggregate, transition version, recipient and milestone. Deduplicate per recipient and channel. Store only role-safe message identifiers and navigation references.

**Interface.** Internal event {orderId:O,version:9,kind:"window_rejected"} → {recipientId:M,eventKey:"O/9/window_rejected/M",channel:"in_app"}. No new external write endpoint.

- [ ] Write failing cases in `apps/api/test/plan03/alerts.test.ts`. Crash after enqueue, replay twice and advance the window before a reminder. Suppress stale or unauthorized notices. Confirm no raw allergy, proof, contact, address or payment data in previews. Show Order updated / تم تحديث الطلب. No customer status leaks across accounts.
- [ ] Map submission, post-buffer release, reply deadlines, quote, consent, settlement, ETA, refusal, handoff and refund events. Preserve existing event keys such as delivery.started per order on legacy transitions. Do not deliver both an old and a new notification for the same departure.
- [ ] Publish atomically with state.
- [ ] Read current authorization on navigation.
- [ ] Use localized templates and in-app delivery.
- [ ] External channels remain gated by Plan 07.
- [ ] Rerun the focused suite and attach output to the handoff.

```powershell
npm --prefix apps/api test -- test/plan03/alerts.test.ts
```

### P03-17 · Client contracts and recovery

**Files.** Create packages/contracts/src/plan03.ts and plan03-fixtures.ts alongside it. Extend client.ts, schemas.ts, index.ts, checkout-binding.ts and checkout-storage-validation.ts in the same directory.

**Records.** No migration. Preserve ready-order discriminators, existing seller array, intent ID and versioned storage. Add strict dated, quote, amendment, proof, attempt and invoice variants with separate public, buyer, maker and support projections. Represent absent data explicitly.

**Interface.** GET /operations/:operationId for operations that supply operationUrl, otherwise use the owning aggregate read. Example {kind:"revision",revisionId:R,state:"processing",operationId:K} → pending view with refresh. Never infer success from an unknown discriminator.

- [ ] Write failing cases in `packages/contracts/test/plan03.test.ts`. Reject bad currency sums, negative unsigned values, mismatched order, stale terms, private fields and role confusion. Timeout after successful mutation retrieves the existing receipt. A 401 keeps the original identity. Map every error to localized action text and preserve accessibility labels.
- [ ] Collect sanitized service examples.
- [ ] Parse both legacy and new fixtures.
- [ ] Extend client methods with cancellation signals, idempotency key and status lookup.
- [ ] Tie consent to actor, seller, offer, slot, option, disclosure and terms digest.
- [ ] Partition persisted pending actions by environment and actor.
- [ ] A corrupted record requires a server lookup.
- [ ] Rerun the focused suite and attach output to the handoff.

```powershell
npm --prefix packages/contracts test -- test/plan03.test.ts
```

### P03-18 · Web views and accessibility

**Files.** Under apps/web/src/app/[locale]/ extend page.tsx, listings/[id]/page.tsx, basket/page.tsx, orders/[id]/page.tsx, maker/page.tsx and ops/page.tsx. Create stores/[id]/page.tsx and inquiries/[id]/page.tsx. Create apps/web/src/components/plan03/ with Schedule.tsx, Thread.tsx, Agreement.tsx, Delivery.tsx and copy.ts.

**Records.** Use 17 for every read and write. Store filters in safe query fields only. No medical details, contact text or proof in URLs or shared caches. Key recoverable state to signed-in account. Clear visible private content when switching actors.

**Interface.** Example route /ar/orders/O → GET O plus GET O/invoices. An eligible refusal exposes the free-cancel action. Submitting sends the displayed version, then reads the order and financial status separately.

- [ ] Write failing cases in `apps/web/src/components/plan03/flows.test.tsx`. Exercise keyboard tab order, Escape and focus return, 390px and 1200px, 200% zoom, both directions, reload and two tabs. Test denied evidence and delayed reversal. Record screenshots of English and Arabic invoice, pending and conflict states. Mask synthetic private fields.
- [ ] Build the screen paths below.
- [ ] Load the current version before showing actions.
- [ ] Disable duplicate submit while pending.
- [ ] On conflict focus the changed terms, on payment delay show status and refresh, on validation error focus the first invalid field.
- [ ] Keep locked prices read-only.
- [ ] Staff may review evidence only with scoped authority.
- [ ] Rerun the focused suite and attach output to the handoff.

```powershell
npm --prefix apps/web test -- src/components/plan03/flows.test.tsx
```

### P03-19 · Installed mobile flows

**Files.** Under apps/mobile/app/ extend discover.tsx, listing/[id].tsx, basket.tsx, orders/[id].tsx, maker/queue.tsx, maker/fulfillment.tsx and maker/orders/[id].tsx. Create stores/[id].tsx and inquiries/[id].tsx. Add apps/mobile/src/screens/plan03/ with Calendar.tsx, Conversation.tsx, Revision.tsx and Proof.tsx. Extend apps/mobile/src/copy.ts and checkout-storage.ts.

**Records.** Use 17 and the installed app's scoped recovery store. Keep opaque upload references separate from payment identity. Store no raw photo, precise location or contact data in retry records. Recheck current role and permission upon resume.

**Interface.** Maker order detail → GET O/attempts → POST O/handoffs/photo → refresh GET O. If upload outcome is unknown, retrieve completion first. Offer review when permission is missing. Never infer completion from a local photo.

- [ ] Write failing cases in `apps/mobile/__tests__/plan03.test.tsx`. Run Jest then independently test installed builds. Exercise font scaling, right-to-left back navigation, interruption during approval and upload, and consent invalidation on another device. Confirm no duplicated photo, order or delta. Record native build and restore temporary routes and device settings.
- [ ] Implement the same buyer and maker paths as web.
- [ ] Restore pending revision or checkout before enabling another action.
- [ ] Handle offline, denied camera, revoked permission and expired session with a safe return to the same order.
- [ ] Require explicit retry after an upload failure and check existing completion first.
- [ ] Rerun the focused suite and attach output to the handoff.

```powershell
npm --prefix apps/mobile test -- --runTestsByPath __tests__/plan03.test.tsx
```

### P03-20 · Independent integrated exit

**Files.** Create docs/delivery/qa/plan03/RESULTS.md, F01.md, F02.md and evidence-index.json in that directory. Proposed future QA runner docs/delivery/qa/plan03/rehearse.ps1 requires separate approval of its scope and isolated fixture inspection.

**Records.** No application migration. Each run records head, tree, environment, device, locale, policy version, fixture identity and retained synthetic order references. Keep raw private media out of the repository. Separate browser, service, installed device and human results.

**Interface.** Example evidence entry {case:"F02-photo-replay",surface:"installed-android",locale:"ar",expectedCompletions:1,observedCompletions:null,status:"BLOCKED"}. Replace only with observed results.

- [ ] Validate the runner against a known failing synthetic receipt first. Fail on second settlement, stale binding, unauthorized evidence, silent deadline extension or wrong language action. Mark missing devices, unavailable provider or pending human observation BLOCKED for that check. Review fixes against the new head and identify evidence that still applies.
- [ ] Verify exact merged source and schema.
- [ ] Execute both drills and the discovery path below.
- [ ] Capture before/after stock, hold, sale, invoice, processor and journal projections.
- [ ] Reconcile order totals with deltas and remaining remedies.
- [ ] Check stale worker and lost-reply behavior with retained test data.
- [ ] Compare each result to the parent table.
- [ ] Run the future rehearsal after reviewing its isolation checks and attach output to the handoff.

```powershell
pwsh -NoProfile -File docs/delivery/qa/plan03/rehearse.ps1 -Base (git rev-parse HEAD) -Mode isolated
```

## Integration checkpoints

1. **Before 01 merges**, confirm column types and constraints from each Records section with the owning service. Create tables in foreign-key order. Add any circular references only after both parents exist. Require non-null parent keys unless explicitly optional, positive quantities, valid nonempty time ranges and a currency match for each financial link. Test exact equality of historical ready-order reads. Use a sample upgrade from migration 026 in addition to an empty database. Do not deploy partially migrated writers.
2. **At 03** check dated terms, **at 05** add quote terms and **at 10** add delivery pricing. At each stage compare the buyer preview and maker receipt. Preserve the current strict sellers array and offer digest shape. Two equal-price versions with different allergen, slot or delivery terms must give different consent hashes. Remove customer-only fields from maker fixtures. Verify legacy ready pickup still yields an unchanged digest.
3. **At 07** verify service-level settlement and compensation with synthetic cancellation triggers. **At 08** add invoice replay. **At 12** run the entire integrated sequence below after wiring the order adapter, including free cancellation after refusal. Reconcile in minor units. For a settled 2620 order, test independent +300, zero and −300 revisions yielding 2920, 2620 and 2320 respectively. With a lost reply, reload both invoice versions and the same provider operation. Race a full free cancellation against each result. The sum of final refunds and retained customer value must equal captured value, including top-ups and restored credit accounted for separately. Check each journal balances per currency. A failed or unknown refund remains reserved. Never count an authorization as a capture.
4. **At 13** cover initial proof. **At 14** repeat for a replacement attempt and verify old proof cannot cross attempts. In each run exercise the private fixture adapter with one authorized media reference, one belonging to another party, one revoked and one expired. Verify role, order, media purpose, upload completion and retention state before accepting or serving evidence. Use synthetic references until Plan 07 provides approved storage. No public media URLs or private location data in notifications.
5. **Before 20 closes**, preserve one result per requirement, role, platform and locale. For each blocked test give the operator, precise remaining action, expected result and evidence location. Keep open proposals separately identified. Recheck the full checkout, payment retry, consent, provider reconciliation and inventory invariants on the integrated build.

## Screen acceptance by role

Use server-supplied instants in the market timezone with an explicit date and offset when ambiguous. Format currency by locale from minor units. Mirror navigation and reading order in Arabic. Isolate IDs, currency and time ranges so signs and numbers stay legible. Keep action names stable for assistive technology. Announce state transitions once. No per-second countdown announcements. Provide text equivalents for images and errors. Never make color the only indication of change.

| Actor and entry | English / Arabic controls | Required result and recovery |
|---|---|---|
| Maker schedule | Add slot / إضافة فترة · Blackout / إغلاق مؤقت | Preview remaining units and conflicts before saving. Stale edits reload the calendar without increasing capacity. |
| Buyer store | Choose a date / اختر تاريخًا · Share with this maker / مشاركة مع هذا البائع | Present eligible pickup and delivery alternatives. Default sharing off. Reconfirm changed allergy information. |
| Inquiry participants | Send inquiry / إرسال استفسار · Send quote / إرسال عرض سعر | Show reply deadline separately from quote expiry. Show masking warning before delivery. Failed attachment can be retried without posting twice. |
| Buyer checkout | Review terms / مراجعة الشروط · Place request / إرسال الطلب | Display products, options, discounts, 6% service fee, delivery, applicable tax, total, charge timing and cancellation terms per maker. Show processing independently per seller. |
| Both parties | Approve revision / الموافقة على التعديل · Reject / رفض | Highlight old and new lines and signed difference even if total unchanged. Confirm exact version. Keep binding invoice available beside pending revision. |
| Maker and buyer | Propose new time / اقتراح موعد جديد · Accept time / قبول الموعد | Show refusal consequences before response. State the free-cancel right and refund amount when applicable. Never overwrite old proposals. |
| Maker departure | Start delivery / بدء التوصيل · Report arrival / تسجيل الوصول | Confirm actual departure. Show agreed and estimated times separately. No early no-show timer. |
| Handoff participants | Allow door drop / السماح بالترك عند الباب · Submit photo / إرسال الصورة | Display permission and destination version. Show pending review or confirmed completion from server. Revoke permission before upload and check fallback. |
| Buyer and support | Request review / طلب مراجعة · Refund pending / الاسترداد قيد الانتظار | Explain next owner, remedy and outstanding amount. Staff evidence reads are scoped and audited. No extra checkout after a lost response. |
