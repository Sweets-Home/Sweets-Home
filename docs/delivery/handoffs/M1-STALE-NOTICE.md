# M1-STALE-NOTICE

## Done

A tab retaining its original checkout review already reused the saved original receipt without another checkout POST, but displayed no explicit earlier-request message. ResultPage now also displays the existing localized `result.earlier_request` status notice for a tracked `own` outcome with `alreadySent: true`. Existing `earlier` behavior remains; fresh first submissions and `claimed` outcomes keep their existing presentation. No checkout, acknowledgement, repeat, card, storage, payment, contract or translation semantics changed.

Source candidate: `0a78afa03ad69786ed692b75003e9a9337df534a`, based on current main `11f46be570f2fcf77d5401664f914b9b05f71faa`. The subsequent evidence commit changes only this handoff and the new QA directory. The separate refund polling fix is PR #142; it is not included here.

Shared admission: `m1-stale-notice-fix-01a25dc5-20261210`, fresh owner token, reserved `8b26226d5d15be4055a1b47e864c64179f7ddfef`, launching `8a713115d937bac041818d2e5ab99fa93c5c827a`, bound `b3da80bf729bf0fedf2dee7a797165cd8c2ec3a4`. Foreground session `foreground:01a25dc5-d9b4-7ef3-9ff6-63ff35977834:/root:M1-STALE-NOTICE`; inherited model/effort runtime confirmation unavailable, requested reasoning xhigh for checkout identity/replay risks. Author/reviewer work uses the founder-approved serial eighth-slot exception, with all seven prior reservations and uncertain holds unchanged. This is one CX-4 presentation ticket with four immutable exclusive paths, not a second coordinator.

## Tests run (commands and results)

- `npm test --workspace @sah/web -- src/components/stale-notice.test.tsx` before the fix: exit1, 2 failed/4 passed. Both EN/AR stale-original notice assertions failed after one total POST, matching receipt, unchanged basket and own/alreadySent were established. [Execution excerpt](../qa/m1-stale-notice-fix-2026-12-10/red.txt).
- `npm test --workspace @sah/web -- src/components/stale-notice.test.tsx src/components/tracked-receipt.test.tsx src/components/claimed-repeat.test.tsx src/components/receipt-refresh.test.tsx src/components/checkout-navigation.test.tsx`: exit0, 50/50 across5 suites. [Output](../qa/m1-stale-notice-fix-2026-12-10/green.txt).
- `npm test --workspace @sah/web`: exit0, 247/247 across19 suites. [Output](../qa/m1-stale-notice-fix-2026-12-10/full-web.txt).
- `npm run typecheck --workspace @sah/web`: exit0; route types generated and no TypeScript diagnostics. [Output](../qa/m1-stale-notice-fix-2026-12-10/typecheck.txt).
- `npm run build --workspace @sah/web`: exit0, optimized Next16.4.6 production build. [Output](../qa/m1-stale-notice-fix-2026-12-10/build.txt).
- `node --import tsx docs/delivery/qa/m1-stale-notice-fix-2026-12-10/browser-stale-original.mts` with the four documented local browser-path variables: exit0, Chromium159 with Web Locks and Firefox118 genuinely without Web Locks both PASS. The original stale draft resolves to the same receipt with the notice, one total POST/zero extra, two original previews, one held order, stock2/held1/available1, zero payment attempts. [Results and exact references](../qa/m1-stale-notice-fix-2026-12-10/browser-stale-original/2026-12-10T11-06-54-770Z/results.json).
- `git diff --check`: exit0. Independent current-head/current-base review and required CI remain integration gates; their live PR records are authoritative.

## Contract (endpoints, sample requests and responses, or none)

None. Existing GET/POST contracts are unchanged. The component consumes existing `CheckoutOutcome.disposition` and `alreadySent`, and reuses existing EN/AR copy.

## Requests to other lanes

The integration coordinator should integrate independently accepted current revisions, refreshing review if main or PR head changes. Merge/source completion does not close D22 or the milestone; QA must accept the integrated build. No shared/root files, old holds, another lane's source, private configuration or existing sandbox orders/stock were changed.

## Known gaps

These are candidate web/component regressions, not native Samsung or full A01–A12 acceptance. Browser screenshots contain only synthetic fake-provider data; no personal data, credentials, tokens or payment secrets are visible. The existing isolated harness created and retained two fresh marker-owned databases, not the shared sandbox. A transient favicon JSON/500 error appears in Firefox's retained Next development log; the tested checkout requests and all original assertions passed. No assertion, environment security guard or previous failed artifact was weakened or overwritten. Historical acceptance matrices and manifests remain unchanged. Broader device/acceptance testing is deferred until source integration as requested; iPhone/VoiceOver, new TalkBack checks and unavailable human resources remain pending.

## Next ticket can start (yes or no, and why)

Yes: independent review may start after the author positively submits/surrenders its slot and the reviewer obtains fresh admission. Broader integrated Samsung/acceptance retesting follows integration of the fixes, preserving all prior holds and sandbox data.
