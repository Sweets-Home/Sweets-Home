# Q3-A01 · Private HTTP transport for the A01 and A07 helpers

## Done

- Noor completed the QA-only source work for Q3-A01 epoch 4 on `cl1/Q3-A01-private-loopback-transport`. Reservation and token `noor-q3a01-e4-a6c7eb48` were bound to `/root/noor_cto19_private_http` before work started. The reservation requested `gpt-6.2-sol/xhigh`. Runtime confirmation is unavailable.
- The code commit is `5c7e96725bc3989132ee1e8bef68c4afb6bba9cd`. Its local validation parent `bdf075644b08341826c911402b555b6f9fdde1a3` contains 309 blob-verified files from actual `main` `fb3460a6b085c60ac83f2092d80fdbc24fe3502a`, upstream tree `d1cf3a9daab0d668de6c76492bd8ed8acf55b7fa`. The validation snapshot is partial and includes all 11 PR #99 postimages. Publish the ten submitted postimages against the full upstream tree.
- Ported the five exact epoch 3 postimages from `f86c51246cdccdf60048bda1013c89a43aa5fdbf`, compared against PR #98 draft head `a622719e40b62166cdf2acb2f0f22b3c0e7b8a4b` before further edits. Its database identity and child IPC corrections passed independent review. The parent HTTP finding remains recorded on that draft. The A07 starting helper and tests matched the integrated PR #96 blobs.
- After two prior bounded corrections, independent Lina `/root/lina_cto19_pickupdesign` accepted the reassessed design on frozen coordination commit `2fed4c2083c1f39f6413a95a49743ed5d584b865` before epoch 4 admission. Coordination commit `83dd923` records the binding refinements. The final source requires its own exact-head and current-base review.
- Both helpers now use a private Node HTTP agent with an empty proxy configuration for each request. The connection uses literal IPv4 `127.0.0.1` and the configured port. A07's accepted bare `localhost` spelling maps to IPv4 without a lookup. A listener bound only to IPv6 is unreachable through the helper. Explicit port 80 still works.
- A01 routes both owned-child boot health checks, persona and clock probes, typed clients and raw mutations through the private adapter. It requires the same child before and after awaits, closes the transport on child loss or shutdown, and opens a fresh transport per boot. The distinct fake config, effective database/seed-marker proof, and original-intent and 2.5-second inline assertions are retained.
- A07 routes personas, sign-in, fake-clock proof, typed clients and raw commands through the private adapter. Tests pass the fake transport directly to the command runner. Fully terminal receipts perform no clock advance, job drain or maker decision.

Changed paths:

- `docs/qa/a01-live-recovery.mts`
- `docs/qa/a07-live-checkout.mts`
- `docs/qa/loopback-http.mts`
- `docs/delivery/qa/a01-driver.test.mts`
- `docs/delivery/qa/a07-helper.test.mts`
- `docs/delivery/qa/loopback-http.test.mts`
- `docs/delivery/qa/evidence/A01.md`
- `docs/delivery/qa/a01-recoverable-2026-12-03.md`
- `docs/delivery/handoffs/Q3-A01.md`
- `docs/delivery/handoffs/Q3-A01-TRANSPORT.md`

## Tests run (commands and results)

Node `v24.22.3` with the existing dependencies.

- Before the transport change, `node --import tsx --test docs/delivery/qa/a01-driver.test.mts docs/delivery/qa/a07-helper.test.mts` passed all 40 existing regressions. With the two prior transports, `node --import tsx --test docs/delivery/qa/loopback-http.test.mts` failed 8/8 socket boundary probes. A01's fake child runtime delegated to the old global fetch, and A07 ran its actual CLI. Both tried synthetic proxy `192.0.2.8:3128` under environment opt-in, CLI opt-in, lowercase proxy variables and dynamic global proxy configuration. Those recorders threw before any native connect.
- `node --import tsx --test docs/delivery/qa/a01-driver.test.mts docs/delivery/qa/a07-helper.test.mts docs/delivery/qa/loopback-http.test.mts` passed **57/57**. This includes the prior 17 A01 and 23 A07 regressions, A01 stale-boot protection, eight socket-path cases and eight HTTP adapter cases. The socket cases exercise actual startup, typed auth and first raw mutation paths, replay earlier fake HTTP replies in memory, and check the exact request sequence and sole configured IPv4 target. The separate HTTP tests connect only to their own ephemeral IPv4 listeners and check method, origin-form path/query, headers, body, responses and errors, pre-abort, active abort, release on close, redirects, oversize and truncated replies, and the wall-clock deadline over delayed chunks.
- From `packages/contracts`, `node ../../node_modules/vitest/vitest.mjs run` passed **213/213** across 11 files.
- `node node_modules/typescript/bin/tsc --noEmit --module ESNext --moduleResolution bundler --target ES2023 --strict --esModuleInterop --skipLibCheck --allowImportingTsExtensions docs/qa/a01-live-recovery.mts docs/qa/a07-live-checkout.mts docs/qa/loopback-http.mts docs/delivery/qa/a01-driver.test.mts docs/delivery/qa/a07-helper.test.mts docs/delivery/qa/loopback-http.test.mts` exited 0. `node --check` on those six files and `git diff --check` exited 0.

## Contract

The existing API shapes carry through the QA adapter. It accepts the helpers' GET, POST and PUT calls, JSON bodies, accepted headers and an abort signal. It refuses Request objects, unsupported options, caller-supplied Host and off-origin URLs. It preserves 201 and 202 bodies and typed 401, 404 and 409 envelopes. There is a 1 MiB cumulative response-body limit and a 5-second whole-request deadline. A redirect is refused before exposing Location or issuing another request. A pre-aborted request does not dial, and each request releases its socket and private agent. The transport never retries a POST.

## Requests to other lanes

- Atlas to publish the ten exact postimages while preserving the complete current upstream tree. Independent QA and required CI are pending on the actual PR head and current base.
- After source acceptance, a separate CX-1 task can run the driver against the existing isolated PostgreSQL 16 CI service with a uniquely seeded fake run, `KEEP_TEST_DB=1`, a bounded timeout and no drop or sweep. A01/A07 live and device checks still need their own evidence.

## Known gaps

- PostgreSQL 16 is unavailable on this executor. The helpers were exercised with in-memory HTTP and owned HTTP fixtures, with no real API/database, provider, payment or device run.
- A01 and A07 remain **Not passed**. The 14/14 A01 run is the contributor's historical observation from the original driver. Controlled in-flight force-close timing remains Partial.
- No root CI or application paths were changed. The PR #97 navigation and PR #99 pickup comparison paths remain outside this source diff.

## Next ticket can start (yes or no, and why)

**Yes.** Other eligible work can proceed through shared admission. This submission still needs separate source review, required CI and integrated acceptance evidence.
