# W8-R3-PROBES — current checkout regression checks

## Done

- Promoted the three historical R3 TODOs to required Node tests against the current checkout exports. Preserved the 13 historical scenario bodies and their assertions, including the corrected mixed fixture. Updated the runner instructions to install both dependency sets and load TypeScript with the root `tsx` loader.
- Two independent transactional AsyncStorage adapters open the same buyer and market simultaneously with Web Locks disabled. They return one cart, write the initial record once and read the same cart through a third adapter. This probe uses a synthetic async storage backend in Node.
- An independent checkout view reads the shared cart, replaces brownies with cake and gets the next cart version. Both views receive their own correctly priced result. The typed fake backend records two commits and the expected offer references under different purchase IDs.
- Removing maker B invalidates both the duplicate and lookup-outage prompts. Neither stale action sends a checkout POST. A fresh review sends only maker A's offer after assent.
- The tested local runtime was materialized from main `bf8ae5bf53fe69d661586fd5130a22917cc30b8f`, tree `93cd52ac`. The scratch baseline excludes the unaccepted web recovery changes and verifies the current runtime and touched preimages against main.

## Tests run (commands and results)

- In `tools/plan-checks`, `npm ci` passed with the pinned legacy dependencies. `PLANS_DIR=/workspace/scratch/83dc72fb834f/probe-inputs node extract.cjs` used the exact two repository plan blobs. Before the changes, `node --import tsx --test scenarios.test.mts` reported 13 pass and 3 TODOs with reproduced assertion failures for different cart IDs, an incorrectly reused purchase and stale maker B offers. After replacing the three probes it reported 16 pass, 0 fail, 0 skipped and 0 TODO.
- `npm test -w @sah/contracts -w @sah/domain` passed 202 contract tests and 101 domain tests. `npm run typecheck -w @sah/contracts -w @sah/domain` passed both workspaces.
- `PLANS_DIR=/workspace/scratch/83dc72fb834f/probe-inputs node typecheck.cjs` passed with zero errors across 11 client and 4 server plan files. The same command with `SANITY=1` failed as expected with one planted type error in each program.
- `PLAYWRIGHT_MODULE=/opt/codex/runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs CHROMIUM_BIN=/tmp/chromium node packages/contracts/test/indexeddb.browser.mjs` passed separately. Two real Chromium tabs with Web Locks disabled shared one IndexedDB cart and made one checkout POST. The existing probe also passed card conflict, rollback, late clear, reload persistence, corrupt replay and cross-version conflict restoration checks.
- A byte comparison confirmed that the historical scenario bodies and assertions are unchanged. `git diff --check` passed.

## Contract

The tests consume the existing store, checkout controller, request and result types, shared digest and synthetic fixtures. There are no API or schema changes.

## Requests to other lanes

- Atlas, publish the three scoped postimages and obtain independent review of the exact current PR head and base with the required checks.

## Known gaps

The Node checkout scenarios use a typed fake backend and mock storage. The separate Chromium script uses IndexedDB and fixture responses. PostgreSQL, physical devices, Stripe and formal A01–A12 acceptance remain outside this handoff.

## Next ticket can start (yes or no, and why)

Yes, independent review can start once the candidate is published. Overall W8 acceptance still requires its separately recorded integration evidence.
