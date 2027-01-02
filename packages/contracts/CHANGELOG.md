# Contracts changelog

## Unreleased · P06-16A subscription offer rejection

- The staff catalog now sends the selected `role`, `marketId` and `makerId` on every read. The proposed GET encodes an absent ID as the literal `null`. Existing recovery identifiers remain valid.
- Staff clients can present `reject` to an eligible, distinct Owner on a pending offer. A rejected revision has no approver or actions. Superseded rows keep their history without controls. The reason belongs only in the command. Use `ownerCatalog`, `rejectedCatalog` and `rejection` for the two states and receipt.
- After a lost rejection, read the same catalog with the original revision in its history before explicitly resending the original command and key. Web and mobile fixtures exercise both paid and maker-specific grant decisions. English and Arabic labels are available for the action, reason, result and refresh instruction.

## Unreleased · P06-12AF Finance desk holds

- Finance rejects a standalone preview or batch if any linked desk hold on a retained credit or mandatory processor cost is still open. Every release must be visible by the preview or recorded by reservation for a batch.
- A separate later risk signal can still pause an unsent batch without changing a completed payment. Open holds on unrelated waiting credits remain valid.

## Unreleased · P06-12AC-C standalone retained earnings

- Maker and Finance statements accept `standalone: true` on a signed `customer_late_cancel_retained` credit when no earned sale funds that preview or batch. The original canceled line stays reversed, unallocated and at zero. Older responses and payouts with earned sales keep their existing format.
- Web and mobile readers reconcile each marked credit with all its price changes and deduct signed processor costs once. Zero and negative balances show zero available. An adjustment-only batch needs a marked retained credit, a positive net after offsets and exact source amounts.
- Both readers verify exact preview times and the calendar for standalone batches while that version is available. Ambiguous or missing local times fail validation. A new standalone preview cannot reuse a reserved date. A later cycle change preserves earlier reservations.
- On statements with standalone earnings, both readers check every visible batch against the preview and the upcoming cycle. A reservation can precede a later run. For a sent, failed or paid batch, the run itself must fall no later than the preview expiry and strictly before any upcoming cycle takes effect.
- Both clients check each visible cycle against its first cutoff. Schedule timestamps may include extra trailing zeros but cannot lose precision when read as milliseconds.
- Finance checks hold and release times on statements with standalone earnings. Every linked hold on a credit or mandatory cost must predate cutoff. A recorded release must take effect by reservation. Future review deadlines remain valid.
- The sandbox server must verify eligibility before emitting the marker. Scheduling, replay, dispatch and payment authority are unchanged.

## Unreleased · P06-12AB cancellation amounts on payout statements

- Maker and Finance statements accept `includedInPreview` on positive `customer_late_cancel_retained` and negative `unrecovered_processor_cost` entries. Older entries without the flag stay readable as history.
- A canceled order shows zero due. Its retained amount and agreed price changes travel together with a separate earned sale. On a full refund the changes and their reversal remain outside the payout. A verified fee reduces the preview once, with zero available while there is a shortfall.
- Maker and Finance can see why a positive credit waits while another sale remains payable. Only the unallocated retained credit may show `deferredReason` as `held` or `after_cutoff`. Its price changes wait with it, including discounts. Mandatory fees still apply.
- Finance scheduling and replay use the same request and receipt as before. Web and mobile can read the new entries through the shared clients.

## Unreleased · P06-16 subscription contract

- `Subscriptions`, `subscriptionFixtures` and `createApiClient(options).subscriptions` expose the proposed sandbox reads and commands to web and mobile. The existing client and `ApiError` exports remain compatible.
- Maker examples cover Basic, dated grants, paid and reactivated terms, current and future consent, review, website claims, earnings deductions and scheduled net payouts. Staff examples separate scoped proposals, Owner decisions, Finance investigation and minimized Support history.
- A lost command requires a fresh read of its resource and the original key and payload. Reuse the optional `subscriptionRecovery` store across client instances. Apps must retain the original request separately and serialize cross-tab commands. No subscription route or billing is enabled.
- Web and mobile can preview and confirm a permitted cancellation or revocation after matching invoice and summary reads, even when a lost website payment remains pending past the deadline. Keep both commands for separate receipt recovery. The summary and statement can show Basic with no active period or renewal while the original claim is still pending.
- During disputed grace, the maker can still cancel or revoke when the server permits it. Web and mobile show the reconciliation hold and keep collection disabled.
- Payment responses include `originalAttempt` when a newer attempt has replaced the failed website attempt referenced by `receipt`. Show the current balance and payment state from `invoice`. Replaying the original key cannot replace a settlement observed on the recovery read.
- Invoice detail and website payment replies reject older revisions and changes to a known settlement, including delayed reads and repeated receipts. Reuse the complete `subscriptionRecovery` store after reopening. It retains the highest revision and settlement fingerprint separately for each maker and invoice.

## Unreleased · P03-FIX-8 agreed price changes on payout pages

- Payout statements accept the maker's share of an agreed price change (`order_change`), with either sign and `includedInPreview`. The adjustment belongs to a sale in the statement and is never zero.
- Finance can schedule a payout that contains a price change or a weekly bonus. A payout with only a weekly bonus had no schedule button before.

## Unreleased · P03-FIX-6 agreed price changes in economics

- An order in `MakerEconomics` and the `EconomicsTrace` may have `priceChange`: the agreed price changes that are settled and posted, and the revised product and commission. The original figures keep their place and value. An order without such a change has no `priceChange` and its shape is unchanged.
- `outcome` is `activated`, or `price_only` for an agreed discount that is owed although the new terms never applied. The revised figures are null when the sale has no commission record. Only the Finance trace shows a `journalId`.
- `correctedCommissionMinor` may be above the original only up to the commission that recorded price changes explain. An unexplained increase is still refused.
- In `EconomicsTrace` each `activated` change is one price step between two invoices, in order. A price step that no change explains is accepted only with `requiresReview`.
- `Statement` is unchanged. The server adds an optional `revised` object to a maker statement line, which the schema drops until a client shows it.

## Unreleased · P04-RCLIENT guarded refunds, payouts and mixed credit

- Existing `caseAction` accepts `execute` with the expected version and reason. The guarded Finance projection accepts `awaiting_execution`. An executed maker debit keeps its original ruling and links one refund obligation. A settled debit has no pending amount. Consumers with exhaustive event labels must add `execute`.
- The client checks objection deadlines, the latest review votes and the requested Finance money-trail order. A canceled payable may retain a safeguard at zero proceeds. An unsupported reversal cost requires Finance review before a new run. Historical batches retain their recorded net.
- Order refunds retain optional `cardMinor` and `creditMinor` alongside the gross amount. Finance refunds retain optional `creditMinor` and `obligationMinor` alongside the processor amount. Card-only wire shapes stay unchanged.
- New authenticated calls are `creditBalance`, `orderCredit`, `reserveCredit`, `releaseCredit` and `ops.applyCredit`. USD mixed reservations require a positive card portion. Order credit shows restoration separately from cash.
- Added `makerPayouts`, `ops.payouts`, `ops.setPayoutCycle`, `ops.holdPayout`, `ops.payoutSafeguard` and `ops.releasePayout`. Maker and Finance reads use separate schemas. Both require explicit maker and market IDs. Neither supplies a bank arrival date without evidence.
- Synthetic examples are available from `fixtureCaseExecution()`, `fixturePayoutDesk()` and `fixtureMixedCredit()`. The client confers no server authority or provider activation.

## Unreleased · P04-CLIENT cases, governance and missing items

- Case details now check the latest decision after withdrawals, including any disclosed debit or remedy reference. An objection must return an active review. Joint votes can stay under review. Founder history checks the outcome against the action and phase, and evaluates a later current setting against its own proposal.

- Customer and maker order history gains case summaries and separate event views. The staff inbox uses the market-scoped case list. Finance can read proposal terms without the support audit history. Use `caseDetails(caseId, audience)` with the expected customer, maker, finance or staff projection.
- Founder reviews and votes use the current governance terms hash. Maker suspension notices, responses and appeals use a separate schema and canonical maker paths. No client method assigns itself a role.
- Maker missing-item commands accept the original whole-line form and an explicit quantity with a stable event ID. Partial receipts include allocated tax and commission. A receipt records an obligation. Read settlement separately.
- These new writes require an explicit `{ idempotencyKey }` retained across retries. Existing methods and their key behavior are unchanged. Synthetic examples are available from `fixtureCase()`, `fixtureGovernance()` and `fixtureMissingItem()`.

## Unreleased · P04-RUNCLIENT Finance payout commands

- `ops.schedulePayoutRun(target, call)` expects a scheduled receipt. `ops.startPayoutRun(target, call)` expects the initial queued attempt. Neither is evidence of payment. Each operation requires its own explicit idempotency key. Retain the same key, actor and target when recovering that operation.
- Only `makerId`, `runDate` and the selected action go to the server. The client checks the returned scope, USD amount and timing against the reviewed target. For a previously scheduled run, pass `{ ...scheduledReceipt, timezone }` to start and verify its batch ID and schedule time too. A receipt mismatch can follow a committed operation. Reconcile the original command before further action.

## Unreleased · W8-A07-PICKUP first-review pickup comparison

- New pickup basket lines save the listing's public pickup locality as optional `CartLine.pickupLocality`. Both client stores preserve it through edits and reload. An older line without a snapshot still shows the current server pickup place.
- Web and mobile checkout reviews compare known basket localities with the current server offer before assent, even when listing versions and prices match. Each distinct previous locality is shown once per maker when it differs. Revisions use the changes from the original receipt and its card.

## Unreleased · W1-F7 real finance and sandbox gates

- `ops.paymentReview(marketId, { view: 'finance' })` requests the server's explicit Finance view for authorized OWN/FIN/LEAD staff. Calls without options retain the default OPS-only route. This adds no grant or server permission and does not execute approvals or refunds.
- The remaining real API contract gates now cover fresh account history with separate maker outcomes/capture, scoped operations/timeline/money trail and actual reconciliation after a settled refund, and operator-only clock/job controls. These checks do not mark A01–A12 accepted or supply Stripe/device evidence.

## Unreleased · W8-C4 cancellation status

- The order presenter shows cancellation requested while a captured payment has a return outstanding. Once settled refunds cover the capture, the canceled order says the payment was refunded in full. Captured cancellations without an outstanding return indication acknowledge the charge. Unpaid cancellations keep their existing reason details.

## Unreleased · W8-C3 local sandbox web binding

- Added `ownedMaker()` for the existing authenticated `GET /v1/makers/me` endpoint. The `OwnedMaker` schema publishes only the maker, person and market IDs for web capability and navigation.
- Custom transports can pass a typed `ApiError` through the HTTP client and validate the response after its body arrives. Ordinary fetch failures still surface as `network_error`. Checkout, billing, statement and fixture wire shapes are unchanged.

## Unreleased · W8-C2 checkout recovery

- Payment review can include the typed `checkoutAttention` section alongside the Finance sections. Each entry identifies one uncharged maker portion, with the canonical purchase, child ID, market, and time. Earlier inboxes can omit the section.
- Added `ops.admitCheckoutAttention(marketId, childId, { idempotencyKey })` and `ops.rejectCheckoutAttention(marketId, childId, reason, { idempotencyKey })`. Responses bind to the requested child. An admit request can resolve as rejected when the original offer expired or its terms changed. The UI retains an explicit attempt's key and body for retry.

## Unreleased · W8-C1 cross-version checkout claims

- Purchase views can include the optional 64-character lowercase hexadecimal `basketContentsDigest`. It represents the same maker, listing and quantities across listing versions. The cross-version allergen fixture pairs an earlier purchase with the current reviewed offer.
- The web and mobile basket flows save the expected logical digest from reviewed offers alongside the pending request. The POST body, idempotency key and version-based `basketDigest` keep their current format. Existing stored attempts without the new field keep their exact-version claim checks.
- A typed `purchase_in_progress` conflict can show a different version of the same basket after matching the reviewed contents and validating the earlier purchase. Fresh consent still controls deliberate repeats. Successful receipts, claimed successes, revision binding and other checkout errors keep their existing identity checks.

## 0.0.0 · 2026-11-30

- Published typed response schemas and the shared HTTP client for sign-in, discovery, listings, customer orders, maker queue and statements, and staff operations. Client writes include an idempotency key.
- Published the checkout preview, result and history shapes for the web basket and mobile customer journey. Purchase IDs bind the buyer, market, cart ID, version and generation. A revision also binds the parent intent, maker and accepted offer digest.
- Checkout submits include the canonical `basketDigest`. Recent-intent lookup uses `?digest=` and returns views with `basketDigest`. Prepublication examples using `draftId`, a string-only revision, `basketFingerprint` or `?fingerprint=` need the amended contract.
- Checkout result fixtures include a mixed result with maker B's updated allergen, a processing receipt with a known rejection, a cross-device conflict, and an admitted maker's charge alongside another maker's recovery. The recovery fixture also supplies fresh terms after an offer expires.
- Web and mobile result screens use the active receipt's `lookup`, preserve `claimedBy`, and display each admitted maker's `chargedMinor`. A `needs_attention` portion has zero charge. A deliberate repeat creates a new generation and sends `repeatOf` when linked to an earlier purchase.

- Checkout recovery validates and binds conflict details before caching them. Malformed responses preserve the original error for the caller and leave the draft retryable. Saved attempts snapshot revision terms and offer references so a resend uses the same request body and key.
- Receipt polling checks `checkoutReceipt(lookup, clientIntentId)` against the expected intent route before fetching. Terminal recovery requires an identified maker and no pending makers. Recovery fixtures preserve the registration rejection through attention and the fresh-offer response.

- Bind checkout results, rejections and follow-up receipts to the purchase and its observable material. A same-intent recovery lookup that confirms another basket or card records an `intent_body_changed` conflict for customer result screens.
- Keep an admitted maker's order and charge visible when a separate offer for that maker was rejected during registration. A later revision can still select a fresh offer for its own maker.

- After a lost checkout reply, the basket's recovery flow can poll the original intent when the first processing lookup omits its polling path. Explicit invalid paths still fail before a request is sent.

## Unreleased · W3 shared checkout flow

- Added basket grouping, display estimates, preview requests and concrete offer-change descriptions for the web and mobile baskets.
- Added a shared order presenter, absolute countdown deadlines and labels based on successful payment attempts and settled refunds.
- Added checkout review and placement bound to the cart identity and version, payment method and reviewed offers. Duplicate and outage choices require their own explicit actions. Recovered and claimed purchases carry separate dispositions.
- Added functional checkout history updates and per-maker presentation of actual charges, rejection details and recovery.
- Added a process-serialized AsyncStorage adapter at `@sah/contracts` and a browser-only transactional IndexedDB adapter at `@sah/contracts/indexeddb`. The in-memory fixture adapter detaches reads and writes from caller-owned objects.

- Send again on a fully rejected basket links the earlier purchase and asks for fresh review. A remounted view can re-open verified conflicts with current terms. The controller issues immutable per-maker outcomes and preserves completed OPS recovery in history.
- Added fail-closed durable checkout validation before replays on web and native. Contracts now use direct Zod 4.6.7 to address [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5).

- Validate saved checkout keys against the command length and header rules before recovery. Invalid keys remain in storage and trigger no authentication request or replay.


## Unreleased · W5 staff money trail

- Typed the R2-14g `journals`, `makerPayable` and `adjustments` projections for the web operations console. Older responses can omit each field. Explicit empty arrays and a null payable retain their meaning. The console reads the amended field names.
- Added the documented money-trail market ID and provider transaction currency as optional fields. The timeline can carry an optional market ID for identity checks when supplied. Published `fixtureMoneyTrail()` with a synthetic canceled order, charge, refund, provider transactions, journal entries, reversed payable and fee adjustment.
- Reconciliation replies require offset-bearing ISO instants for both window boundaries and a nonnegative matched count. The console displays those exact boundaries.
