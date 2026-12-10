# FINAL VERDICT: BLOCKED

**The first engineering milestone for Plans01/02 is not complete.** Source under assessment: 19eea628ec2a384b3d2021899e956678d8db675c. This is the evidence author’s proposed disposition. A distinct qualified reviewer with no authorship of the fixes or accepted evidence must attach the independent exact-PR-head/current-base verdict as a GitHub COMMENT. No author self-acceptance or whole A01–A12 pass is claimed.

The matrix has 71 requirements:9 bounded PASS,53 PARTIAL,9 BLOCKED. Two Plan02 rows are non-exit/live-only follow-ups. **61 mandatory requirements remain unaccepted**. All twelve whole A-cases remain PARTIAL. Green CI, source integration, W6, scenario counts and the two P1 retests do not establish full case coverage.

Observed current support: clean hosted main CI; nine isolated scenarios including three 100-buyer races; unchanged W6 three real-browser/PG/fake journeys,2120/1680 pickup, two-maker1908-only capture and1590 refund once; keyboard persona/Discover; enabled-Web-Locks two-tab race. Strict pressure and actual no-Web-Locks proof are unavailable. No current native/iPhone/AT pass is fabricated.

Twenty known existing orders remain readable and stock stays 0/1/2; existing private configuration, app source, device font/awake/locale/draft and every prior reservation/hold are preserved. Isolated fixture databases/ports were used for destructive work. Stripe remains TEST on the existing app; fake fixtures do not replace actual Stripe financial proof.

Detailed expected/observed/build/evidence columns: [ACCEPTANCE-MATRIX.md](ACCEPTANCE-MATRIX.md). Human steps: [HUMAN-CHECKS.md](HUMAN-CHECKS.md). Reproduction/ownership: [GAPS.md](GAPS.md). Reuse/build mapping: [PROVENANCE.json](PROVENANCE.json).

## Every remaining mandatory requirement

- **M00 — PARTIAL**: Mobile-initiated sandbox purchase visible on web, one inventory movement and one balanced maker payable after provider replay. **Remaining:** H01/H03/H04/H09; mandatory definition remains open.

- **A01 — PARTIAL**: A lost reply, a restart, an expired sign-in, two tabs with their own previews or a second device never make a second order; the buyer can always find the original checkout, also while it is still `processing`, and sees each maker's outcome on mobile and web **Remaining:** H01: controlled native in-flight crash and pre/post-commit auth expiry; mobile/web simultaneous claim/repeat and pending-maker OPS forks; installed no-randomUUID image; outage UI; fresh current-main client equivalence.

- **A02 — PARTIAL**: A cancel before the dispatch decision costs nothing and sends nothing; a cancel after it ends in one full refund **Remaining:** H01/H05: actual mobile/web cancellation-requested convergence across both dispatch barriers and restart/provider-cancel forks.

- **A03 — PARTIAL**: The 5-minute retry deadline is judged by the time read after the locks, even if the expiry job is late or a result waited on a lock **Remaining:** H01: integrated mobile/web/maker cutoff, late success/refund and no-Retry views, with server timestamps and actual lock waiter traces for each specified fork.

- **A04 — PARTIAL**: Bank verification finishes on the same charge and never stretches the retry deadline; a replacement card is used only after the old attempt is safely over **Remaining:** H01/H04/H09: current-main native/web successful same-charge bank completion, safe replacement after definite failure, late/unknown/cancel states and account scope. Do not substitute old candidate observations for a whole current-main case.

- **A05 — PARTIAL**: Fees reported late or revised ($0.91, then $0.70, then $0.75) reach the maker exactly; a failed $12 refund stays reserved, leaving $9.20 **Remaining:** H05: buyer/maker/staff UI + matched journal/observation traces for both fee directions, A→B→A confirmation, 1200 reserved/920 remaining, resend and shared-allocator races.

- **A06 — PARTIAL**: Approval follows the order's current total of remedies at the exact thresholds, is re-checked at decision time, cannot be dodged by splitting, needs distinct people and stays in its market **Remaining:** H05/H07: actual staff/buyer/maker views, all exact cash thresholds, dual-role rejection, current terms and outside-market nondisclosure; Product/Finance disposition for goodwill above 25000 remains unrecorded.

- **A07 — PARTIAL**: A two-maker basket from real screens: stable server prices per maker, fresh consent for any changed term even at the same total, with the actual change shown (allergen added, old and new price, old and new pickup), separate outcomes, only the accepting maker charged, a revised offer on the original card, consent bound to the cart version and card on screen **Remaining:** H02/H03/H09: phone-initiated current-main basket, combined 3710 fixture, all changed price/allergen/cross-contact/pickup forks, original-card revisions and concurrent revision consent; same-total alone is insufficient.

- **A08 — PARTIAL**: Real Stripe test mode: phone order seen on web, $21.20 charged, $16.80 earned; second order maker-canceled and refunded once; traced on the money-trail view and matched to Stripe balance transactions **Remaining:** H04: both founders execute complete actual Stripe TEST $20 phone + $20 web maker-cancel demo, 2120/1680, one full refund, signed replay and actual balance-transaction reconciliation. Do not repeat completed Task16a solely for this audit.

- **A09 — PARTIAL**: The last tray goes to one of 100 buyers, three times; nothing shows before 5:00; the 30-minute reply deadline holds **Remaining:** G01/H03: resolve strict pressure instrumentation without weakening assertion; preserve historical 300-reference evidence as historical. Current-main exact release/reply/timing and bilingual/device comparison still need integrated evidence.

- **A10 — PARTIAL**: Pickup completes once, by code or by both people, with one earned payable **Remaining:** H03/H05: second tester completes purchase/pickup with screen reader alone; current native digit/lock/unlock/support-review/two-party/code race views; iPhone/VoiceOver.

- **A11 — PARTIAL**: A worker that lost its lease cannot act on the job, even later in its batch; the normal fenced worker builds no real adapter and makes zero provider calls **Remaining:** G02/H06: accepted current standalone genuine-charge/refund/event restore artifact, both normal entrypoints and external probe/control totals, frontend readback and founder rehearsal. Unfixed Windows import/stop limitations are not waived.

- **A12 — PARTIAL**: Reconciliation for one market and currency by local business day (23- and 25-hour DST days), every Stripe observation stored once, late reports picked up by re-running the day, unattributed money kept in a restricted queue **Remaining:** H05: current staff UI on 23/25-hour DST days, late reports and later-day import/re-run, FIN ownership/explanation, attribution restrictions and buyer nondisclosure.

- **E02 — PARTIAL**: Two buyers race for the last tray. One commits, the other sees the sold-out message, and stock never goes negative (three independent runs of 100 concurrent attempts). **Remaining:** G01 and A09 client/pressure gaps.

- **E03 — PARTIAL**: At +4:59 the maker queue is empty and a customer cancellation is free. At +5:00 the request appears. **Remaining:** H01/H03: current physical boundary views and both clients.

- **E05 — PARTIAL**: Pickup completes only with the correct code or two independent confirmations. A repeated submission leaves the payable unchanged. **Remaining:** H03: independent human AT purchase and current native other-party/race views.

- **E07 — PARTIAL**: A restored backup reproduces the same control totals, and a fenced worker sends nothing. **Remaining:** G02/H06; full control-total/outbound/founder proof still pending.

- **E08 — PARTIAL**: The same order opened on mobile and on web shows the same server state in English and Arabic. **Remaining:** H03/H09: same current-main order in native and web both locales.

- **E09 — PARTIAL**: A purchase whose reply was lost, resent with a listing that has 2 in stock, creates exactly one order. **Remaining:** H01/H09: native controlled in-flight fault with 2 in stock.

- **E10 — PARTIAL**: A customer who cancels after the maker accepts, but before the charge is sent, is released at once and never charged. **Remaining:** H01: current both sides of dispatch and cancellation state convergence.

- **E11 — PARTIAL**: A two-maker basket submitted from the phone shows each maker's outcome and charge separately, and the total charged counts only the maker who accepted ($21.20, not $37.10). A declined payment can be retried with a different card, and a bank check is finished on the same charge, within the original retry deadline. **Remaining:** H01/H02/H09: actual phone submit, new-card retry and successful same-charge bank proof on integrated current build.

- **E12 — PARTIAL**: The same basket sent again from another device within 30 minutes shows a warning first. An expired sign-in during submit keeps the same purchase attempt. **Remaining:** H01: pre/post-commit native expiry, claim/repeat and same purchase IDs.

- **E13 — PARTIAL**: A maker-confirmed missing item is refunded at once with no approval. A $5 goodwill credit after a $12 owed refund needs a supervisor, because the order total is $17. A failed refund stays reserved until it is re-sent, and card-fee corrections reach the maker in both directions. **Remaining:** H05/H07: all A05/A06 forks and appropriate decision record.

- **E14 — BLOCKED**: **Day-30 sign-off, in Stripe test mode:** a $20 order placed on the phone is visible on web with $21.20 charged and $16.80 owed to the maker. A second order placed on web is canceled by the maker from the maker's own screen before handoff and refunded $21.20 once. Both reconcile with Stripe test mode. **Remaining:** H04 mandatory founder execution and actual reconciliation, not fake W6.

- **P01.01 — PARTIAL**: `npm test` is green from a clean checkout on a second machine (T01 "another engineer repeats setup"). **Remaining:** H07b: mandatory independent engineer clean setup/test on a second machine with dated attestation; current CI does not replace that execution.

- **P01.03 — BLOCKED**: Each of A01–A12 has its evidence attached (test output, drill files, Stripe IDs, screen recordings) and is marked pass by a person who checked it. Plan 02 supplies A07, A08 and the client parts of A01–A04. **Remaining:** All A01–A12 mandatory evidence must be completed and independently accepted.

- **P01.04 — PARTIAL**: `evidence/runs/*-restore-drill.json` shows `pass: true`, no differences and no provider calls by the fenced worker. **Remaining:** G02/H06; preserve failed Windows record, do not invent pass.

- **P01.05 — PARTIAL**: `docs/decision-log.md` lists every proposed value used. Founders have seen it and assigned an owner to each `Proposed` row. **Remaining:** H07: record seen/owner for every Proposed row, without requesting already-supplied unchanged source approvals again.

- **P01.07 — PARTIAL**: Stripe test-mode contract tests pass against the founders' own Stripe test account (`evidence/runs/*-stripe-contract.txt`). This is required before the day-30 demo, not optional. **Remaining:** H08: distinct real-network integrated-adapter contract artifact before H04 day-30 demo. Current suite is offline; preserve completed Task16a proof separately.

- **P02.03 — PARTIAL**: The lost-reply test passes: with 2 in stock, a resent purchase creates exactly one order (contracts and API tests, plus device checklist row 12). **Remaining:** H01/H09 current native lost reply/airplane/in-flight case.

- **P02.04 — BLOCKED**: `docs/qa/p1-device-checklist.md` has a completed row set for at least one iPhone and one Android, including the screen-reader purchase (row 13). **Remaining:** H03: full applicable iPhone and Android row sets, row13, exact device/build/tester.

- **P02.05 — PARTIAL**: Stripe test mode is working end to end on mobile and web (Task 10) with the founders' own Stripe test account. Required for day 30, not optional. **Remaining:** H04/H09 actual current native/web end-to-end.

- **P02.06 — BLOCKED**: Both founders ran `docs/runbooks/founder-demo.md` from a clean seed. Day 30 passed in Stripe test mode: the $20 phone order shows $21.20 charged and $16.80 owed on web; the web order canceled by the maker before handoff was refunded $21.20 once; reconciliation and the Stripe dashboard agree on both. The result is recorded in the decision meeting notes. **Remaining:** H04/H07; both founders must actually perform and record results.

- **P02.07 — PARTIAL**: A cross-device duplicate is caught: the same basket sent from phone then web within 30 minutes shows the warning (device checklist row 16). **Remaining:** H01 current native/web same basket warning and explicit repeat.

- **P02.08 — BLOCKED**: The client parts of the roadmap's A01–A12 register have evidence on the integrated build: A01 (lost reply, 401 and recovery on another device), A02–A04 (pending and verification screens), A07 (two makers, price change), A08 (Stripe test mode on both clients). Each is marked pass by a person who checked it. **Remaining:** H01–H06/H09, all client forks and independent acceptance.

- **D01 — PARTIAL**: Persona sign-in; banner shows API build and "Maryland pilot (sandbox)" on mobile and web **Remaining:** H03/H09; iPhone/native current build banner and sign-in.

- **D02 — PARTIAL**: Discover shows available, sold-out and paused states; guest sees no exact pickup address **Remaining:** Current physical paused/sold-out and guest address nondisclosure views on all target devices.

- **D03 — PARTIAL**: Declared allergens, possible cross-contact and "none declared" read as separate items with VoiceOver and TalkBack **Remaining:** H03: separate declared/cross-contact/none-declared on both readers.

- **D04 — PARTIAL**: Submit; countdown shows remaining time **and** an absolute time; the screen reader does not re-read every second **Remaining:** H03: absolute+remaining time and no per-second reader interruption.

- **D05 — PARTIAL**: **From the phone**, put items from two makers in one basket and submit once. One maker accepts, the other declines. The result screen shows, per maker, what was confirmed, what was declined, and the amount charged ("Not charged yet" until that maker accepts) **Remaining:** H02/H09: current phone submits two makers, A accept/B decline, amounts/actions.

- **D06 — PARTIAL**: Close the app while "Payment being verified"; open web; then reopen mobile. All three show the same state **Remaining:** H01: close only while payment unknown, same ID/status on all three views.

- **D07 — PARTIAL**: Arabic on a small phone: totals, deadlines and the pickup code stay legible, focusable and correctly announced; codes are not reversed **Remaining:** H03: small phone RTL totals/deadlines/codes and actual focus/announcements.

- **D08 — BLOCKED**: Text size at maximum (iOS Larger Text / Android font scale 2.0): no clipped buttons; all actions reachable **Remaining:** H03/H09: Android 2.0/iOS Larger Text, all controls reachable, restore original settings.

- **D09 — PARTIAL**: Keyboard only on web: every action reachable in a logical order with a visible focus indicator **Remaining:** H03: every remaining action, logical cycle/visible focus and no mouse.

- **D10 — PARTIAL**: Status is never shown by color alone (each tone has a text title) **Remaining:** H03: inventory/payment/error/handoff/refund titles without relying on color.

- **D11 — PARTIAL**: Wrong pickup code shows attempts left; after five, the lock message appears **Remaining:** H03/H09: current native immediate lock message, disabled action and unlock time.

- **D12 — PARTIAL**: On a listing with 2 in stock, switch on airplane mode right after tapping Submit, then reconnect and tap Submit again; also force-close the app mid-submit and reopen the basket. Each time exactly one order exists **Remaining:** H01: exact two-stock phone network-off and controlled in-flight close/reopen, one order each.

- **D13 — BLOCKED**: A second tester completes the full purchase and pickup with a screen reader alone **Remaining:** H03 mandatory independent human tester; cannot be passed by axe or automation.

- **D14 — PARTIAL**: After a declined payment, Retry lets the customer choose a different card **Remaining:** H01/H04/H09 current native and web deliberate different card after definite failure.

- **D15 — PARTIAL**: With the Stripe test card that always asks for authentication (`4000 0027 6000 3184`), "Confirm with bank" completes on the same charge with no second charge. Failing the check offers a retry with another card **Remaining:** H04/H09 successful same-charge bank action and safe replacement on current integrated clients.

- **D16 — PARTIAL**: Submit a basket on the phone, then the same basket on web within 30 minutes: web warns "You already sent this request at …" and offers "View it" or "Send a new request". Sign-in expiry during Submit keeps the same attempt after signing in again **Remaining:** H01 current both directions and before/after-commit auth loss retaining same attempt.

- **D17 — PARTIAL**: On the maker's phone and on web, a confirmed order shows "Cancel this order"; it asks for a stock choice and a confirmation, then the customer sees one refund of the full total and the maker's statement shows the card fee **Remaining:** H04/H09 current maker phone + web; fee statement; actual $20 demo uses 2120.

- **D18 — PARTIAL**: A maker changes a price after the buyer opened the basket: Submit shows the old and new price side by side and sends nothing until "Accept new price"; the other maker's order is unaffected **Remaining:** H02/H09 current old/new values and no A admission before assent; B independent.

- **D19 — PARTIAL**: In Arabic, the maker types the pickup code with Arabic digits (٠–٩), including a code that starts with ٠; it is accepted. Reinstall the app (or clear the browser), sign in again and find the earlier checkout under My orders **Remaining:** H03/H09 current installed app Arabic/Western digits and reinstall/empty-storage history in separate safe test profile.

- **D20 — PARTIAL**: Open the basket in two browser tabs and tap Submit in both at once: one checkout and one order per maker appear. Turn off the network right after Submit, clear the browser's data, sign in on the phone and find the checkout under My orders, even while it says "Still being placed" **Remaining:** H01 separate test profile only; do not clear existing user app data.

- **D21 — PARTIAL**: A maker adds peanut (same price) after the buyer opened the basket: both apps show "Brownie tray now lists: peanut." and nothing is sent until the buyer accepts **Remaining:** H02/H09 current both real screens with explicit fresh allergen assent, no stale send.

- **D22 — PARTIAL**: Two web tabs, each with its own preview, stock for two: press Submit in both, once with Web Locks and once in a browser without them. One seller order per maker. Tab B, opened earlier, shows "already sent" when used again. Only "Send a new request" makes a second order **Remaining:** H01 exact two-unit and stale-tab/repeat follow-up; runtime property removal alone is not a browser without Web Locks.

- **D23 — BLOCKED**: The installed mobile build (not Expo Go) on a device or emulator image where `crypto.randomUUID` is missing: a checkout completes and the purchase ID in the request is a valid UUID **Remaining:** H09 use a separate supported test image/build, record missing feature and valid submitted UUID; not a browser test.

- **D24 — PARTIAL**: Turn the network off only for the duplicate lookup (proxy rule): the app says "We couldn't check for an earlier request" and sends nothing until Try again or Send anyway **Remaining:** H01 block only recent lookup on isolated test backend; no automatic POST until explicit action.

- **D25 — PARTIAL**: R3: open the shop in two fresh tabs of a new browser profile with Web Locks disabled (a browser flag or an older browser), add the same tray in both and place it: one cart, one order. Remove a maker while a duplicate or outage prompt is shown: the prompt disappears and only the remaining maker is sent after a new review **Remaining:** H01/H02/H09 actual feature absence, one cart/order, current native prompt dismissal and fresh consent.

- **D26 — PARTIAL**: R3: before the first review, the maker moves pickup to another town at the same price: the review shows the new town before the buyer taps Place request **Remaining:** H02/H09 current native first review actual new locality and explicit changed terms; no assumption from total.

## Separate non-P1 items

Named bilingual Arabic approval remains pending for live use; source correctly remains draft. Plan03/04 authoring is a subsequent step and was not added as a P1 blocker.

## Closure rule

Do not mark this milestone complete, change whole A-cases to PASS, or merge a completion claim until all mandatory rows have exact-build evidence accepted by a separate qualified reviewer. Human procedures stay pending until performed. Refresh provenance and affected evidence/review after a source or PR base change. This documentation-only evidence PR does not authorize implementation changes, roles, live payments, sweeping or production activation.
