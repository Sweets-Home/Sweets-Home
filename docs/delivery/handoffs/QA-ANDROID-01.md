# QA-ANDROID-01 · Maker identities on recovered native receipts

## Done

P1: the receipt previously got maker names exclusively from the current basket. It now reads the receipt's own order records and accepts each name only when order ID, checkout session and maker ID match. Names remain scoped to those receipt identities and are discarded on unmount/superseded reads or immediate API scope invalidation. Successful rows remain available if another name lookup fails; a localized Refresh action retries the reads. Existing totals and actions are unchanged.

From main `5a84def4b0c147d49f61c6c7489a82bec4ac05f9`. The affected production file has the same preimage in the original QA build `418124b3`. No contract/configuration/credential changes. Existing local `apps/mobile/app.json` and `package.json` remain untouched.

Founder authorized serial eighth-slot implementation and independent review, preserving all seven existing reservations/uncertain holds. Reservation `fix-android-01-01a25dc5-20261209-scope2` follows an explicit no-source surrender to correct the reserved test path; no old reservation was overwritten. Requested xhigh for identity/stale-response safety; actual inherited runtime model/reasoning unavailable. Separate source reviewer is required.

## Tests run (commands and results)

- New `receipt-maker-names.test.tsx` first ran against the original source: **7 failed**, including reproduced Unknown maker in EN/AR and zero order-name reads. Two test assertion details were then corrected (partial text uses regex, Arabic uses existing translations); no product assertions removed.
- `node node_modules/jest/bin/jest.js --config apps/mobile/package.json --runInBand apps/mobile/__tests__/receipt-maker-names.test.tsx`: **7 passed**, including EN/AR two-maker identities/actions, wrong order/session/maker rejection, failure/retry and stale buyer reply isolation.
- Full retained mobile suite initially reproduced one existing date-dependent fixture failure. Its first journey used today's real date while the later journeys moved through December 7–9; a later basket therefore looked like an earlier duplicate. The first journey now uses December 6 and all existing assertions remain intact. This also reproduced on payment PR136 CI before any receipt source change.
- `node node_modules/jest/bin/jest.js --config apps/mobile/package.json --runInBand`: **209 passed / 20 suites**. Final scope-guard addition then reran all 7 targeted cases successfully.
- `node node_modules/typescript/bin/tsc -p apps/mobile/tsconfig.json --noEmit`: **PASS**.
- `git diff --check`: **PASS**.
- Existing installed dependencies were reused, with worktree-local `@sah` junctions pointing at this worktree's current contracts/domain/i18n. The first run accidentally resolved original-workspace contracts and showed unrelated fulfillment/type failures; those observations are superseded after correcting module resolution, not hidden as product fixes. No dependency install, manifest/lock changes or purchase.

## Contract

No changes. Uses authenticated `client.order(sellerOrderId)` and validates `id`, `sessionId`, `maker.id` before consuming `maker.publicName`. Failed/foreign replies cannot supply a name. Public names are transient component state, not persisted in the basket/receipt.

## Requests to other lanes

Independent exact-head/current-base source review; actual Android normal-history/deep-link EN/AR reruns with the original basket absent/unrelated. These remain pending until executed separately. Required current CI must pass. The payment PR will depend on this deterministic fixture-clock repair for its retained mobile CI.

## Known gaps

Not merged; no native/browser/A01–A12 case is passed by component tests. Unplaced rejected/pending makers without an order still use the existing current-cart names/fallback; this defect concerns placed receipt orders with existing readable records. Name-read failures show a generic localized error plus retry and retain charge outcomes. Full screen-reader/iPhone/bilingual approval remains unexecuted.

## Next ticket can start

Yes, after this source owner submits/surrenders. QA-PAYMENT-02 needs a fresh serial admission to update its older contradictory retry-deadline assertion and obtain retained CI. Separate independent review follows both source closeouts; all prior seven reservations remain counted.
