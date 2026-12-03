# W8-A01-NAMES · Maker names on web checkout receipts

## Done

- Independent Chromium and PostgreSQL QA on PR #103 at `70a5f7b68ea5f3bff6671a902c54a6e182ee233b` found that the receipt detail still showed Maker A’s internal ID while Maker B was pending. After the original receipt completed, the detail showed both internal IDs, including Maker B whose name had appeared during processing. My orders showed both names after completion. [Independent review](https://github.com/Sweets-Home/Sweets-Home/pull/103#pullrequestreview-6170038338)
- Both real-sandbox views now resolve every receipt row's maker name from the current cart or the scoped order data they already have, then from the selected market's public discovery through the existing guest client. The same lookup serves pending, admitted, rejected and needs-attention rows. The existing localized “Unidentified maker” label covers absent names, unknown makers and unavailable discovery.
- Private receipt access continues through the authenticated client. Public discovery uses a credential-free GET. Results remain scoped to the current client and market, so a late response from a previous market, account or client is discarded. Fixture receipt rendering retains its existing labels.
- Epoch 3 uses the existing canonical `cx4/W8-A01-pending-maker-names-v2` branch. The isolated source starts at main `44216a7f58bc8fbfe81a773ccdf01f521c2c1ee3` and explicitly imports the four postimages from the closed epoch 2 source `5b2c38f5f5e81649aafd17fd31ec8238fc5d44ea`. The imported tree `71f10e8b796e7589025365a2e35b18d8f1e9e65b` matches the prior remote candidate, including the guest discovery exposure in `api.tsx`.

## Tests run (commands and results)

| Command | Result |
|---|---|
| `npm run test -w @sah/web -- src/components/pending-maker-names.test.tsx` against imported epoch 2 code | Five new regressions failed on maker labels and the original 20 tests passed. The detail transition reached two submitted rows, then lost Maker B's friendly label. |
| `npm run test -w @sah/web -- src/components/pending-maker-names.test.tsx` after the correction | 25 passed. Covers fresh complete receipts in both views, a detail poll through the same receipt's completion, and rejected and needs-attention rows with known, unlisted and null makers. The tests also retain guest transport, fallback, stale scope, private denial and zero checkout POST coverage. |
| `npm run test -w @sah/web` | 198 passed in 17 files. |
| `npm run typecheck -w @sah/web` | Next route generation and TypeScript passed. |
| `npm run test -w @sah/contracts` | 213 passed in 11 files. |
| `node extract.cjs` and `node --import tsx --test scenarios.test.mts` in `tools/plan-checks` | Extraction passed and all 16 scenarios passed. |
| `NEXT_TELEMETRY_DISABLED=1 npm run build -w @sah/web` | Turbopack rejected the source snapshot's external read-only dependency symlinks at Next package resolution. |
| `NEXT_TELEMETRY_DISABLED=1 npm run build -w @sah/web -- --webpack` | Production compilation, TypeScript, 18 prerendered routes and build tracing passed with the existing dependencies. |
| `git diff --cached --check` | Passed for the four reserved paths. |

## Contract (endpoints, sample requests and responses, or none)

None. The existing public `GET /v1/discovery?marketId=…` supplies `listings[].maker.id` and `listings[].maker.publicName`. The existing private list and detail reads supply the checkout receipt.

## Requests to other lanes

Atlas publishes the four verified files on PR #103 for independent review of the updated head and current base. Repeat the owned PostgreSQL 16 and Chromium A01 check with fresh browser storage. Verify both makers' names in My orders and receipt detail while the original receipt is processing and after one worker drain completes it. Recheck guest discovery isolation, foreign receipt denial, zero charges and no additional checkout POST. Run the required hosted PostgreSQL CI before merge.

## Known gaps

The author-side regression checks use intercepted HTTP and synthetic fixtures. Hosted PostgreSQL CI and the independent owned browser retest are pending for the corrected source. Integrated A01 and A07 acceptance remains with independent QA.

## Next ticket can start (yes or no, and why)

Yes for independent review once Atlas publishes the exact source.
