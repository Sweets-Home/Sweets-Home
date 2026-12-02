# W2-AR · Arabic transactional copy review

## Done

Prepared the [draft Arabic review pack](../qa/arabic-copy-review.md) on main `a014ec25c8e1bf119eab9a5eedf3b6a559b64d05`. It covers 255 catalog keys across consent, money, cancellation, refund, verification, pickup, allergen declarations and staff evidence, with web-local copy called out separately. It contains 33 specific Arabic candidates, each preserving the current key and interpolation placeholders.

The report distinguishes the maker-side refund imperative, maker/request subject errors, and possible-contact disclosure wording from cross-language or consumer problems. The latter include unresolved payment rendered as uncharged, gross versus net charge labels, the shared retry/bank status detail and state-specific route errors that fall back to a generic message. It separates an owed cash refund from planned discretionary goodwill credit. Scope was limited to the two report files under W2-AR's canonical admission.

The first correction addresses [independent review 6145458685](https://github.com/Sweets-Home/Sweets-Home/pull/63#pullrequestreview-6145458685). The maker-declared-none message is for an explicitly present empty array. Discovery and offer checks handle missing or incomplete disclosures. The tab and device alternatives are advisory under binding Plan 02 R3-A1/R4-A6, with the existing labels and ownership/recovery behavior retained. The report also records the unresolved expired-retry case in the order panel for separate CX-4 follow-up.

## Tests run

- `npm test -w @sah/i18n -- --no-cache` passed 30 tests. `npm run typecheck -w @sah/i18n` passed.
- Read-only catalog comparison checked both locale key sets and placeholder multisets, all explicitly reviewed catalog and web-local candidates, and completeness of the scoped key inventory. The report quotes the current source entries as imported.
- `git diff --cached --check` passed for the two documentation files. PostgreSQL, provider calls, browser, Expo device and screen-reader runs were outside this source review.

## Contract

No contract change. The existing typed catalog, web-local dictionary and `AR_REVIEW_STATUS = 'draft_pending_bilingual_review'` remain in place. Source commits and exact blob hashes for reviewed consumers and policy are in the report.

## Requests to other lanes

- An independent reviewer should check the corrected report on the exact publication head and current base, with fresh required CI. The prior revision's checks are historical. The named bilingual reviewer and Product/Finance owner should record the decisions listed in the report.
- CX-4 should separately scope any confirmed consumer fix or approved catalog change. CL-1 and the owner should capture the EN/AR web/phone, TalkBack and VoiceOver evidence as the relevant screens become available. Review actual listing declarations with the maker and guidance owner when needed.

## Known gaps

Bilingual approval and rendered device, Bidi and assistive-technology evidence are outstanding. The report does not activate Arabic or establish browser, native or A01–A12 acceptance. Missing-item refund and goodwill terminology is provisional for F7 and has no dedicated catalog or UI at the audited revision.

## Next ticket can start

Yes for independent report QA and the named bilingual review. Scope any copy or application change after the source findings and wording decisions are reviewed. Live Arabic use remains gated by D13.
