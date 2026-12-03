# W8-A07-RECOVERY · Return to the basket after a checkout result

## Done

- Reproduced F-A07-03 with the web basket, receipt page, shared checkout controller and a transactional fixture store. **Continue browsing** went to discovery, then reopening **Basket** redirected to the same fully rejected receipt or earlier receipt bound to a different card.
- **Continue browsing** now records which tracked, non-processing receipt the buyer left. The web layout keeps that choice across route changes for the current buyer, API client, backend and market. The choice also matches the exact receipt and its cart ID, version and generation.
- The basket still runs the shared recovery flow on entry. If it returns the same receipt the buyer left, the basket stays open and offers **Recover earlier request**. That action runs recovery again, so a newer pending attempt still takes priority. Basket edits require a fresh review.
- The existing **Send again** action still advances one generation and opens a fresh review. A checkout POST requires **Place request**. The existing **Send a new request** and original-card revision rules still govern the corresponding receipt actions.

## Tests run

Validation used Node 24.22.3 and the web and shared package blobs from `main` at `4b627951a0a203c122463dfd3a77e9f7b4f64412`. The following main revision, `8e708e0b1fd39d7d794435308a50141810b3d55d`, changed seven Q3-A07B documentation and helper files outside this source scope.

| Command or check | Result |
| --- | --- |
| `npm run test -w @sah/web -- src/components/purchase.test.tsx` before the fix | Two failures. Both routes pushed the same receipt ID again after the buyer reopened the basket. |
| `npm run test -w @sah/web` | 172 passed across 16 files, including all 169 retained tests. The new cases cover a fully rejected result, an earlier-card result, and an ambiguous revision persisted by another tab. |
| `npm run test -w @sah/contracts` | 202 passed across 11 files. |
| `npm run typecheck -w @sah/web` and `NEXT_TELEMETRY_DISABLED=1 npm run build -w @sah/web` | Passed. Next.js compiled, typechecked and generated all 18 static pages. |
| `node extract.cjs` and `node --import tsx --test scenarios.test.mts` from `tools/plan-checks` | 16 passed using the exact Plan 01 and Plan 02 source. |
| `PLAYWRIGHT_MODULE="$CODEX_PRIMARY_RUNTIME_NODE_MODULES/playwright/index.mjs" CHROMIUM_BIN=/tmp/chromium node packages/contracts/test/indexeddb.browser.mjs` | Passed with two Chromium tabs and Web Locks disabled. Covered one checkout POST, card conflict, rollback, late clear, reload persistence, corrupt replay and cross-version conflict recovery. |
| Local fixture Next.js and Chromium smoke | A synthetic two-maker 409 led to both rejected rows. The buyer continued browsing, reopened the basket, explicitly recovered the same receipt, then removed one maker and reviewed the remaining one. One initial checkout POST and no new checkout POST from browsing, recovery or review. No page errors. |

## Contract

Uses the existing checkout and receipt APIs and the shared checkout controller. Navigation preference is in memory and separate from cart, pending attempt and receipt storage. An acknowledged, matching completed order still uses the controller's exact-version cart clearing. Processing receipts retain their existing polling path.

## Requests to other lanes

Independent QA should verify the exact PR head against current main and repeat the localized web steps in F-A07-03 as part of the existing A07 evidence work.

## Known gaps

A full page reload or change of buyer context starts a new layout, so a durable receipt can surface once again. Local checks used fixture data and a synthetic rejection. The real sandbox rehearsal and formal A07 acceptance still require independent evidence.

## Next ticket can start

Yes. This source is ready for independent review. A07, device and provider acceptance remain separate gates.
