# W8-A01-NAMES · Pending maker names on web checkout receipts

## Done

- The independent Q1/A01 browser check on main `44216a7f58bc8fbfe81a773ccdf01f521c2c1ee3` found a pending maker UUID in My orders and the receipt detail after signing in with empty browser state. The selected market's public discovery response contained the maker's display name.
- Both real-sandbox receipt views now use the current cart or the admitted order data they already have. If a pending maker still lacks a name, the view reads the selected market's public discovery through the provider's existing guest client. The receipt can render while this request is pending. The existing localized “Unidentified maker” label covers missing names and unavailable discovery.
- The private client continues to govern receipt access. Public discovery uses a credential-free GET, and its result is scoped to the receipt view's current client and market. A late response from a previous market, account or client is discarded. The fixture screens retain their existing label path.
- Epoch 2, `cx4/W8-A01-pending-maker-names-v2`, was developed on an isolated copy of the exact main commit and tree. All 530 baseline blobs and file modes matched the upstream manifest, including both PDFs.

## Tests run (commands and results)

| Command | Result |
|---|---|
| `npm run test -w @sah/web -- src/components/pending-maker-names.test.tsx` before the implementation | Expected failures, 15 failed and 5 passed. History and detail showed the pending maker UUID. Fallback and scope cases also failed, and private-denial guards passed. |
| `npm run test -w @sah/web` | 193 passed in 17 files. The 20 added tests exercise the real web provider against intercepted HTTP in jsdom, including same-market names, English and Arabic fallback, public 401/403 and network failure, foreign-market responses, stale replies, private 401/403/404 and zero checkout POSTs. |
| `npm run typecheck -w @sah/web` | Next route generation and TypeScript passed. |
| `npm run test -w @sah/contracts` | 213 passed in 11 files. |
| `node extract.cjs` and `node --import tsx --test scenarios.test.mts` in `tools/plan-checks` | Extraction passed and all 16 scenarios passed. |
| `NEXT_TELEMETRY_DISABLED=1 npm run build -w @sah/web` | Turbopack rejected the source snapshot's external read-only dependency symlinks at Next package resolution. |
| `NEXT_TELEMETRY_DISABLED=1 npm run build -w @sah/web -- --webpack` | Production compilation, TypeScript, 18 prerendered routes and build tracing passed with the existing dependencies. |
| `git diff --cached --check` | Passed for the four reserved paths. |

## Contract (endpoints, sample requests and responses, or none)

None. The existing public `GET /v1/discovery?marketId=…` supplies `listings[].maker.id` and `listings[].maker.publicName`. The existing private list and detail reads supply the checkout receipt.

## Requests to other lanes

Atlas publishes the four verified files for independent exact-head and current-base QA. QA should repeat the owned PostgreSQL 16/browser A01 check with fresh browser storage while the original receipt is processing, then verify the pending maker name, zero charge and no checkout resend in both views. Run the required hosted PostgreSQL CI before merge.

## Known gaps

The author-side checks use intercepted HTTP and synthetic fixtures. The required actual-head PostgreSQL CI and owned browser retest are pending. Broader Q1/A01 acceptance remains with independent QA.

## Next ticket can start (yes or no, and why)

Yes for independent review once Atlas publishes the exact source.
