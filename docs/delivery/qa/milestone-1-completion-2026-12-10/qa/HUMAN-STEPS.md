# Pending human and unavailable-device steps

**Pending until actually performed and reviewed.** New Samsung/browser results and founder contract do not waive these exits. The exact current-main requirement list is [FINAL-VERDICT.md](FINAL-VERDICT.md). Detailed invariant/fault procedures remain [H01–H09](../../milestone-1-2026-12-10/HUMAN-CHECKS.md); use source comparison in PROVENANCE.json before reusing any earlier evidence.

## Samsung TalkBack and second tester

Use a fresh marker-owned fake fixture and the exact reviewed app build; preserve the original sandbox, draft and device settings. Record tester/reviewer names, date, source, build banner, OS, original TalkBack/font/locale settings, and the run's synthetic order IDs. The current native fixture has stopped and its data is retained; do not silently reuse it as a new clean fixture.

1. With a sighted helper recording, enable TalkBack manually and record its original state. On Discover and a listing, navigate only by TalkBack gestures. Expected: declared allergens, cross-contact and none-declared are distinct spoken items; maker, price, stock and Add to basket are announced with useful labels and roles. Record an actual screen recording with spoken audio, focus order and tester notes; automation cannot attest the audio.
2. Have a second human tester complete a synthetic purchase and pickup using the screen reader alone. Read both-maker review totals/actions and the countdown's remaining and absolute time. Expected: focus reaches every action, the countdown does not announce every second, one order/capture and one earned payable after handoff. Record order/intent IDs, readback and redacted audio/video, tester name, errors and outcome. Do not mark row13 passed if no second tester performs it.
3. Repeat applicable screens in Arabic; enter an Arabic-digit pickup code including a leading zero from the owned synthetic order. Expected: correct direction, digits not reversed, intelligible announcements and code accepted once. Redact the actual code in published video/screenshots.
4. Save original font scale, temporarily test scale2.0 with human control, and restore the exact original value afterward. Expected: no clipped/unreachable controls on listing, basket, review, retry and handoff; record screenshots and focus behavior. Restore original TalkBack/locale/font/awake state and verify them. Do not clear/reinstall the existing app or wipe its draft to test recovery; use a separate profile/image.

## iPhone / VoiceOver

**BLOCKED: no iPhone available.** When an iPhone and tester are available, record model/iOS/build and run the applicable [26 device rows](../../../../qa/p1-device-checklist.md), including VoiceOver-only purchase, small-screen Arabic, maximum text, bank authentication, cancel/refund and recovery. Expected results are in each row and H03. Record attributed row results and redacted screen recording with spoken audio. Samsung/browser execution cannot close these rows.

## Independent second machine

**BLOCKED: only this PC is available.** A qualified engineer on a second machine must execute the exact H07b clean clone/setup/lock/install/typecheck/test procedure, with isolated marker-owned fixtures and no copied private .env/database. Expected all retained suites green. Record machine alias, OS/Node/PG versions, source/lock hash, exact commands/output/exits and the engineer's dated statement that they actually executed setup. Hosted CI alone is insufficient.

## Founder Stripe contract

**Executed, independent acceptance pending.** Founder supplied both PASS cases and exit0 for run17de7c15-2170-43bc-b979-d3e817137138 at approved7731044 (identical full tree to main55082e7d). [Safe artifact](stripe-contract-founder.txt). Preserve its journal privately; no new allocation/re-execution is needed for this completed check. No keys/configuration need to be shared.

## Both-founders portal financial demo and decisions

H04 remains **pending**, separate from the contract. Follow the exact [founder demo](../../../../runbooks/founder-demo.md) and H04 on a separately prepared approved Stripe TEST fixture. Preserve existing sandbox orders/stock and private configuration; do not reseed the shared sandbox. The founder supplies private TEST configuration; no agent handles keys. Expected: native20-dollar order observed on web,2120 capture/1680 payable earned once at pickup, second web order maker-canceled/refunded2120 once, actual fees/net, balanced money trail/reconciliation and TEST dashboard agreement. Record both founders' names/date/source, order/payment/refund/balance transaction/journal references, redacted native/web/dashboard evidence and meeting outcome. Include actual successful same-charge bank verification and definite-failure replacement-card forks. A fake-provider result or a prepared command does not pass this demo.

H07 decisions also remain pending: founders record which Proposed decision rows they have seen and the assigned owner/date, and Product/Finance resolves goodwill above25000 before that tier is marked verified. Existing named approvals remain valid; this is not a request to reapprove unchanged source.
