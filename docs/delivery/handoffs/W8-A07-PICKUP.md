# W8-A07-PICKUP · Compare pickup places on the first review

## Done

- A07 step 2 and Plan 02 R3-A2 cover a maker moving pickup after the buyer adds a listing and before the buyer first reviews it. The shared basket now saves the public locality from the listing and compares it with that maker's server offer. The difference appears in review even at the same price and listing version.
- Adding more units keeps the locality already recorded for that line. Removing and re-adding the listing records the newly displayed locality. When a maker's lines have multiple previous localities, review shows each distinct difference in a stable order. An equivalent server-provided comparison appears once.
- Web identifies the maker in the change notice. Mobile already uses the shared basket and checkout controller, the AsyncStorage adapter, and the shared change renderer. Both display the current server offer and require explicit assent. Revisions display the original receipt's differences and use its original card.

## Tests run

Node 24.22.3. The scoped source preimages were verified against main `5c16db5e47137e0544f29ef017d65626e2fb6f93`, including the pending-revision recovery test integrated in PR 97.

| Command | Result |
|---|---|
| `npm run test -w @sah/contracts -- test/checkout-flow.test.ts -t 'compares the saved pickup locality'` before the fix | Failed on the expected comparison. The review showed Nottingham, MD and returned an empty change list. |
| `npm run test -w @sah/web -- src/components/purchase.test.tsx -t 'shows the old and new public pickup locality'` before the fix | Failed because the review omitted the Perry Hall, MD to Nottingham, MD sentence. |
| `npm run test -w @sah/contracts` | 213 passed, including all 202 retained tests. Covers two makers and same-price pickup changes, re-add and legacy behavior, concurrent cart and card guards, server comparison deduplication, AsyncStorage persistence and corrupt data, and exact digest, claim and revision binding. |
| `npm run test -w @sah/web` | 173 passed, including all 172 retained tests. The review names the moved maker, displays both localities and the current server prices, and creates no pending attempt or checkout POST before assent. |
| `npm run typecheck -w @sah/contracts` and `npm run typecheck -w @sah/web` | Both passed. |
| `npm run build -w @sah/web` | Passed. |
| `node extract.cjs` and `node --import tsx --test scenarios.test.mts` in `tools/plan-checks` | All 16 passed using the exact Plan 01 and Plan 02 files. |
| `CHROMIUM_BIN=/tmp/chromium PLAYWRIGHT_MODULE=<installed Playwright> node packages/contracts/test/indexeddb.browser.mjs` | Passed in two Chromium tabs with Web Locks disabled. Both tabs saw the same saved locality after a quantity edit and reload. Review showed both places without a pending attempt. A malformed write rolled back. The existing one-POST, card-conflict, late-clear and claim-reload assertions also passed. |
| Local Next.js development server and Chromium fixture smoke | Passed. Added both listings through the discovery screens and reloaded the basket. An intercepted fixture preview moved only Maker A from Perry Hall, MD to Nottingham, MD at the same price. The review showed both places and both server totals. No checkout POST or page error occurred. |

## Contract

`CartLine.pickupLocality` is optional client metadata and is a nonblank string when present. The IndexedDB and AsyncStorage readers still accept the original record format with the field absent. Malformed values fail closed as `checkout_storage_invalid` before preview or replay. Only the public locality from `PublicListing.maker.locality` is saved.

The existing preview sends listing versions and quantities. Review uses the current offer's totals, digest and pickup. The checkout POST continues to send the reviewed offer references and the existing purchase bindings. The comparator contributes only to the existing `CheckoutPrompt.differences` field using the existing `pickup` change shape.

## Requests to other lanes

Independent QA should check the exact PR head and current main, run actual repository CI, and repeat the first-review pickup-move fork in A07 and device row 26 on the integrated web and mobile builds. Capture the scoped old and new values, the unaffected second maker, and the absence of a hold or payment before assent. The existing EN and AR device and accessibility evidence requirements apply.

## Known gaps

Legacy lines without a saved locality can show only the current offer's location. Review has no reliable previous location for those lines. Local verification used synthetic fixtures and real browser storage. PostgreSQL CI and live sandbox, native device and formal A07 evidence are pending.

## Next ticket can start

Yes. The scoped implementation is ready for independent source review and CI. A07 evidence still requires the integrated QA run.
