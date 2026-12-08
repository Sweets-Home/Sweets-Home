# CL-1 · Mobile & independent QA (Claude)

Claude runs this lane in the Claude desktop app. It has two jobs that never review each other: building the Expo app, and QA of the four Codex lanes.

## CTO4 native Work assignment

The founder requested active workers using only the included ChatGPT allowance. Atlas assigns Lina a native Work session for Q1, limited to `docs/delivery/qa/expectations.md` and `docs/delivery/handoffs/Q1.md`, using the actual specification and binding acceptance register. This does not claim a Claude process, execute a mobile app, or pass A01-A12. Another independent reviewer accepts Lina's Q1 changes; she never accepts her own work. Existing mobile ownership and all other acceptance gates remain unchanged.

## CTO5 native mobile assignment

W1 gate G2 and W2 are integrated. Atlas assigns Noor the M1 Expo shell in a native Work session under the same Plan 02 Task 4 contract, exclusively `apps/mobile/` and `docs/delivery/handoffs/M1.md`. This uses the actual available included executor; it does not claim a Claude process or device test. Rami's concurrent W3 assignment owns shared contracts, so Noor only consumes their currently integrated exports and never edits that package. Root manifests/locks and `docs/decision-log.md` DL-25 remain Atlas's exclusive integration work. Request those changes in the M1 handoff. Noor declares mobile package-local dependencies, verifies a supported stable Expo SDK from current official guidance and generated package metadata, and records exact selected versions for Atlas. Independent QA remains separate. Synthetic persona access is sandbox-only; no production auth or keys are enabled. Arabic remains draft pending bilingual approval before live use. Device execution and acceptance stay pending until actually observed.

## CTO5 M1 review and device hold

The first native M1 source and one bounded repair have been submitted and cleanly surrendered. Draft PR #22 remains M1, not a completed device gate. Noor's repair uses Expo fetch directly and non-overlapping periodic polling; a separate Nabil session checks current source, lock, bundle and CI. The earlier broad Claude lane label does not claim a Claude executor. Actual device startup and TalkBack/VoiceOver are unavailable here; M2/M3 do not start from source tests, an export or green CI alone. Atlas preserves the draft and root-lock ownership; all A01–A12 remain unverified.

## Your paths

- `apps/mobile/`
- `docs/delivery/qa/` (expectations, evidence, defects)
- `tools/plan-checks/` (the plan checks; after W8, remove the `todo` mark from the three R3 probes and confirm they pass)
- `docs/qa/p1-device-checklist.md`, `docs/runbooks/founder-demo.md` (together with CX-4)

You read `packages/contracts` and never edit it. A contract change you need goes to CX-4 as a request in your handoff note.

## Mobile tickets

| Ticket | Plan | Works against |
|---|---|---|
| M1 | P02 Task 4: Expo shell, providers, persona sign-in, build and market banner | Contract fixtures (gate G2) |
| M2 | P02 Task 5 plus the mobile parts of R3-A1–A5 and R4-A6/A7 | Fixtures, then the real API after O4 and O5 |
| M3 | P02 Task 6: maker queue, accept and decline, pickup code, statement | Fixtures, then the API after O5, O6 and F2 |
| M4 | P02 Task 10 (mobile): Stripe test mode | After F5; publishable test key entered by a founder |

## QA tickets

| Ticket | What | Output |
|---|---|---|
| Q1 | Write the expected outcome of every A01–A12 case from the spec and roadmap, before the code exists: the fixture, the steps, and what must be observed (money, stock, statuses) | `docs/delivery/qa/expectations.md` |
| Q2 | Review each server or web PR that touches stock, money, concurrency or permissions against its plan task and the binding R2/R3/R4 tables. File each defect to the owning lane | Review comments; `docs/delivery/qa/defects.md` |
| Q3 | On the integrated build: run the plan's tests on PostgreSQL 16, the day-12 and day-30 rehearsals and the device checklist (founders run the device rows). Record build, environment, commands and observed results per case | `docs/delivery/qa/evidence/<case>.md` |

A case is marked passed only in `docs/delivery/qa/evidence/`, and only with integrated-build evidence.

## CTO15 M2-PERSIST compatibility repair and shared-lock integration

Historical prelaunch scope, now completed as recorded below: after REC2 operational acceptance, Atlas prepared normal M2-PERSIST epoch2 on canonical cl1/M2-persistent-checkout for a fresh qualified Mobile/Platform owner. Prior epoch1 source04decfb/PR74heada36ac06e was positively submitted and closed; it granted no new write authority. Fresh admission and binding preceded all new edits.

Explicit shared-file delegation, matching CX1 and CL1: apps/mobile/; package-lock.json for the existing Expo58-compatible AsyncStorage2.2.0 dependency and its strictly required lock records only; docs/delivery/handoffs/M2-PERSIST.md. CX1 grants this bounded root-lock exception under AGENTS rule3 and does not write the lock concurrently. No root package.json, overrides, CI, API, contracts, other delivery/QA documents, policy or provider changes.

Refresh against latest main and preserve all partner PR73/77 code and tests: stable remember callbacks, quantity controls, setQuantity, startNewRequest/repeatOf and guarded result recovery. Combine native persistent storage and backend namespace fencing with those methods; never overlay the old basket.tsx wholesale. Preserve pending-before-send, one original request, fail-closed persistence/corrupt records, no bearer-token persistence and buyer/market/backend isolation. No force-push: publish a non-force descendant with current main preserved. Keep all previous tests and add only meaningful integration coverage for partner behavior through persistence if needed.

Completed delegation outcome: the matching published scope received independent pair-only acceptance6162118068 before fresh normal epoch2 source3d8e71d082ca04643ae8fa1d1cf47815da8a434f. Separate current-pair QA6162163048 and both required hosted checks preceded PR74 integrationd371abd4fe9d20b0f4de7ae5d0d6a3f9286d0b95; accepted treecfaebb0263ba79b20f2e9daf3d9b284023fc0db1 matched. The source and reviewer positively surrendered. This one-task root-lock exception is complete and grants no future edits, token reuse or ongoing root-lock writer. Root shared-file ownership remains CX1; any later exception needs a new matching recorded scope and admission. The later mobile repeat guard has no dependency/lock scope.

Require the full current mobile suite, types, lock-record diff and audit, actual current CI, plus a separate exact-head/current-main reviewer. Physical force-close/reopen, new-control TalkBack, iOS/VoiceOver and formal A-cases need actual evidence; source tests do not waive them. Q3-A10's active docs/delivery/qa/ and docs/qa/ ownership is untouched. This delegates only the approved finite persistence repair and shared-lock integration, not live Stripe or new business policy.

## DEP2 · Founder-authorized Claude dependency remediation

Founder Abdulrahman Ibrahim explicitly instructed Atlas in the trusted conversation: "atlas, give access to claude to do this", referring to the reported CI npm-audit blocker GHSA-c6wh-w8c3-cv3g through the Jest/glob dependency graph. Atlas records this one-ticket delegation under AGENTS.md rule 3. This is project path authorization for the existing Claude desktop CL-1 lane, not a GitHub collaborator invitation or a claim that Claude has started.

- Ticket: DEP2; priority P0 because the reported audit failure prevents required CI from reaching tests.
- Implementer: Claude desktop, CL-1 (the existing contributor lane). Requested reasoning: high for dependency compatibility; actual model, reasoning and session remain unavailable until the external executor reports them.
- Exclusive implementation paths: root `package.json`, root `package-lock.json`, and `docs/delivery/handoffs/DEP2.md` only. CX-1 and other lanes must not write those two root files concurrently while DEP2 owns them through shared admission.
- Start from fresh current `main` on `cl1/DEP2-jest-glob-audit`, after reserving a new implementer slot and verifying exclusive paths in the exact shared state. The released Q3-A11 token/session is not reused. This delegation does not reserve a Claude execution slot or launch a process.
- The originating founder instruction already supplies this bounded authorization. Read the matching DEP2 section in both lane files. The published delegation commit may be read directly if main does not yet contain it; integration of documentation must not be a circular prerequisite for fixing the audit gate that prevents that integration.
- First reproduce with a clean locked install and capture `npm audit --json`, `npm audit --audit-level=moderate` and `npm explain glob`, including failing revision, Node/npm versions, advisory ranges, resolved package versions and workspace provenance. Current inspected main `c8258d71` ALREADY has `"glob@>=9.0.0 <=14.0.5": "14.0.6"` and a minimatch override from DEP1. Do not blindly duplicate it or assume the quoted failure is from current main. Check PR106's older dependency graph and distinguish an obsolete branch from a new advisory or lock resolution defect.
- Use the smallest compatible patched resolution and regenerate the lockfile. Preserve the existing direct Expo/React/React Native/Jest versions and unrelated overrides/lock records wherever possible. No `npm audit fix --force`, unrelated major upgrade, audit threshold change, ignored advisory, disabled test, workflow edit or deleted gate. A necessary workspace-manifest/CI/application change outside these three paths is checkpointed for a new explicit scope, not silently included.
- Done: a fresh `npm ci` succeeds; the unchanged moderate audit command passes and the specific advisory is absent from the resolved graph; retained workspace tests, typechecks, web build and existing PostgreSQL16/overlap/helper gates pass in current CI. Report any unrelated findings accurately. Preserve all tests and independent acceptance requirements.
- Independent reviewer: a separate qualified Platform/Security/QA agent, not the Claude implementer. Atlas coordinates review of the exact PR head and current base and merges only after required checks pass. Claude cannot self-accept or merge DEP2 under this delegation.
- Open a dedicated `[DEP2]` PR with the rule-7 handoff (Done; Tests run; Contract; Requests to other lanes; Known gaps; Next ticket can start). If current main already resolves the advisory, report that evidence and refresh the affected PR against accepted main instead of inventing a dependency change.
- PR106 remains separate and unmerged until its own fresh required checks and independent review pass after the dependency repair or base refresh. Its Windows restore findings and formal A11 status are unchanged by an audit fix.
- This exception expires when DEP2 is integrated or explicitly closed. Root ownership then returns solely to CX-1. It grants no broader repository policy, application permissions, payments, credentials, production, spending or sweeping authority; included-only budget and the lower shared capacity limit remain in effect.
