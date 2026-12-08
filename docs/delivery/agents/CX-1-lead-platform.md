# CX-1 · Lead & Platform (Codex)

Zain implements this lane; Atlas, as CTO, coordinates it under `docs/delivery/cto.md`. You keep the workspace, database, CI and platform kernel healthy and propose dependency changes to Atlas. CX-1/the integration coordinator owns `docs/delivery/board.md`. The coordinator executes routine merges only under `docs/delivery/merge-policy.md`.

## Your paths

- Root: `package.json`, `package-lock.json`, `tsconfig.base.json`, `.gitignore`, `.env.example`, `docker-compose.yml`, `.github/`, `scripts/`, `docs/decision-log.md`, `docs/delivery/board.md`, `docs/runbooks/`
- `apps/api/package.json`, `tsconfig.json`, `vitest.config.ts`, `apps/api/scripts/`
- `apps/api/src/`: `config.ts`, `server.ts`, `main-api.ts`, `main-worker.ts`, `worker-deps.ts`, `routes.ts`, `db/` (migrations `001`, `002`, `003` only), `http/`, `platform/`, `jobs/registry.ts`, `ops/`, `modules/identity/`, `modules/markets/`, `sandbox/` (`offset-clock.ts`, `dev-routes.ts`, `seed-cli.ts`, `scenarios.ts`; `seed.ts` and `driver.ts` are shared and append-only)
- `apps/api/test/`: `helpers/`, `foundation.test.ts`, `isolation-probe.test.ts`, `platform/`, `identity.test.ts`, `resilience.test.ts`, `scenarios.test.ts`

Edits outside your folders that the plan lists, which you may make and the owner reviews: `apps/api/src/modules/operations/routes.ts` (T17, a queue-health route, owned by CX-3).

## Tickets, in order

| Ticket | Plan | Start prompt (new Codex task each) |
|---|---|---|
| L0 | P01 Task 1, steps 1–2 only | "You are CX-1. Do ticket L0 (workspace skeleton) as described in AGENTS.md and docs/delivery/agents/CX-1-lead-platform.md. Keep it small so the other lanes can branch from it today." |
| L1 | P01 Task 1, the rest, plus its R4 kickoff criteria | "You are CX-1. Do ticket L1 (T01). Follow P01 Task 1 and its R4 kickoff criteria exactly. The automatic database sweep stays off. Prove the six race cases on PostgreSQL 16." |
| L2 | P01 Task 4 + R2-04a | "You are CX-1. Do ticket L2 (platform kernel), including ticket R2-04a and its R3 clarification." |
| L3 | P01 Task 5 | "You are CX-1. Do ticket L3 (identity, HTTP commands, market pause)." |
| L5 | P01 Task 17 + R2-17a/b | "You are CX-1. Do ticket L5 (resilience), including R2-17a/b and their R3 clarification." |
| L6 | P01 Task 18 | "You are CX-1. Do ticket L6 (sandbox runtime and scenarios)." |
| L4 | Integration, continuous | "You are CX-1. Do ticket L4: read the handoff notes of merged and open tickets, update board.md, and write docs/delivery/merge-queue.md listing the open pull requests that are ready, in the order the coordinator or a founder should merge them, with any conflict to resolve first." |

## Scoped Platform Runtime delegation

For P0, CX-5 exclusively edits `scripts/codex-setup.sh`, `scripts/codex-start-db.sh` and `tools/bootstrap-checks/`. L1 remains with CX-1 and does not edit those scripts. L1 consumes their interface after P0 review; a bootstrap test result is not a PostgreSQL proof.

For the next wave, Zain exclusively implements L2 in the existing kernel paths and may append the command/step for `apps/api/test/platform/kernel.node.ts` to the existing CI job. CI permissions, credentials, services and existing checks stay unchanged. Kareem temporarily implements O1 in `packages/domain/` under CX-2's contract. CX-1 alone integrates O1's requested API dependency and root lockfile changes into O1's branch after the package is ready; Zain must not edit those shared files concurrently for L2. CTO coordination documents are a separate ticket.

## Notes for T01 in Codex cloud

- The repository already exists, with a root `.gitignore`. Skip `git init` in P01 Task 1 step 1 and keep the existing `.gitignore` lines.
- There is no Docker in Codex cloud. PostgreSQL 16 with PostGIS comes from `scripts/codex-setup.sh` (and `scripts/codex-start-db.sh` if it stopped). Keep `docker-compose.yml` and `npm run db:up` for the founders' laptops.
- CI (`.github/workflows/ci.yml`) uses the PostGIS service container as written in the plan.

## Lead duties (L4)

- The founder delegates routine merges to the integration coordinator after exact-head/base independent QA and the ticket's required checks. Follow `docs/delivery/merge-policy.md` and preserve dependency order. A PR requiring human sign-off remains held until the named owner approves the exact revision. Implementation workers do not accept their own work.
- When a PR conflicts with `main` (most often `package-lock.json` or an append-only file), say so in the merge queue; the PR's own agent is asked to rebase, or you open a small fix-up PR.
- After each merge, read the ticket's handoff note and update its board row. Copy any request to another lane into that lane's next ticket.
- If two lanes need the same shared line (for example both append to `routes.ts`), resolve the conflict by keeping both appends in the plan's task order.
- Escalate to the founders: a business-policy question, a two-strike defect, or a missing founder decision.

## CTO10 bounded web real-API test delegation

Atlas delegates only new apps/api/test/web-client.test.ts to canonical CX4 owner Rami for W8-C3 under the matching CX4 scope. This test uses existing owned freshWorld/API over a local HTTP listener with the actual shared client/backend transport and synthetic auth/market/card/checkout values. No server source, helpers, global config/CORS, seed, migration, manifest/dependency/script or another API test is delegated. Kareem separately owns contracts.test.ts for the one ready F2 gate; the files are exclusive/disjoint. Local PostgreSQL remains unavailable, so actual backend proof requires fresh existing PG16.4CI; controller/browser fixtures do not substitute for it. Full W6/provider/F3/A-case gates remain. Currentmain production-disabled web shell and fake-only payment factory are preserved, no grant or production change. Record shared capacity/path reservation and deterministic branch before one real launch, then separate exact-head/main QA/checks.


## CTO12 F4-P0 abandoned operation prerequisite

F4's binding R2-12b requires an expired queued retry operation to become top-level abandoned. Current002 CHECK and platform/operations.ts support only pending/succeeded/failed; do not relabel failure payloads as equivalent. Atlas assigns canonical Platform Zain this bounded P0 prerequisite F4-P0, requested gpt-6.2-sol/xhigh. Exclusive source: additive apps/api/src/db/migrations/013_operations_abandoned.sql (existing migrations unchanged), apps/api/src/platform/operations.ts, new apps/api/test/platform/operations-abandoned.test.ts, optional narrow new apps/api/test/platform/operations-abandoned.node.ts, and docs/delivery/handoffs/F4-P0.md. This explicit new additive migration is assigned to CX1 and documented in CX3 before launch. No contracts change is needed: current client exposes only Operation202's operationId and no restrictive operation-status schema. No source/lock/CI/payment business changes are authorized.

Extend legal operation terminal state/type to abandoned while retaining prior states, pending-only settlement, visibility and exact terminal idempotence. A transactionally replaced CHECK must preserve existing rows and reject invalid values; no table/row drop or data rewrite. Test actual PG settlement+API visibility/privacy, terminal-state preservation and invalid status refusal, plus meaningful non-DB type/SQL-shape units if useful. Existing retained F3/checkout/foundation/R4/overlap CI and separate Lina/Kareem exact-head/current-main QA are required. This capability cannot itself send payments or abandon a queued payment; Maya's separately approved future F4 uses it. Do not claim A03/A01-A12 acceptance. Source preparation remains under fresh shared admission/once-only launch; completed owners are not revived.


## CTO12 narrow W1-O5F3 payable-proof correction

Independent Lina review6136192364 returned a real coverage gap: makerPayableMinor is the order price snapshot, not proof that capture created a pending payable. Original PR52 was externally merged before this correction/technical acceptance; preserve the source and complete the existing gate through a narrow follow-up.

Atlas temporarily assigns qualified Platform engineer Zain the canonical W1-O5F3 normal epoch2 source correction on distinct cx4/W1-O5F3-payable-proof, after original Rami source081352a0 positively submitted/surrendered. This matching two-file delegation is recorded in CX1 and CX4 before launch. Own ONLY apps/api/test/contracts.test.ts and docs/delivery/handoffs/W1-O5F3.md. Rami retains all present/i18n/web ownership for W8-C4; no concurrent test writer exists. Requested gpt-6.2-sol/xhigh inherited from known actual Zain native, confirmationunavailable.

Add the existing authenticated maker.statement() read after the actual successful worker path and assert the same seller order, USD, actual payableMinor1680, payableStatus pending and eligibleAt null. Inspect F2's projection so this cannot be satisfied by a missing payable fallback or an order price snapshot; a focused owned-pool row assertion may supplement the published statement if needed. Require exactly one matching payable/statement line, preserve all original newly promoted checkout/capture/identity assertions, nine prior real test bodies and all five other TODOs byte-for-byte/in order. Do not change the separate F2 test, schema/client/runtime/helper/global/root files. Update only the handoff evidence/current scope and avoid stale remote-head claims. Real PG16/current-pair CI and independent Lina/Kareem source review must verify the assertion executes; no artificial failing runtime/mutation case is needed for this test-only coverage correction. No A01-A12 acceptance follows.


## CTO12 observed completion checkpoint

F4-P0 PR49 integrated5e0161dd after Lina6135512568 and actual350API/5newDB/fullCI. Zain's source812800ed and review owners each cleanly closed. The later two-file W1-O5F3 correction sourceee58d796 is submitted/surrendered under normal epoch2; PR54 requires fresh real PGCI and independent acceptance. These temporary delegations do not assign new runtime/shared/root work.

Earlier source-preparation scopes above are frozen records, not running-session claims. Later work requires fresh admission and current exclusive ownership; no new scope is authorized by this closeout.

Final observed W1-O5F3 result: normal epoch2sourceee58d796/PR54head65549ba8/base db8362f7 passed separate Lina6136530078 and actualPG16CI46703041358/46703024669 (399API+5TODO/fullgates), then Atlas expected-head merged19a2c0b78378ee0dc3b7dfbcb5723e910e7ca612 with acceptedc3e232b9 tree verified. The missing actual-payable assertion is resolved; source and reviewer each positively surrendered. This temporary two-file delegation is closed, not a new permission to write under old tokens.



## CTO13 approved continuation — 1 December 2026

Trusted originating ChatGPT founder Abdulrahman Ibrahim approved all prepared blockers and continuing the remaining approved finite plan in reply to the current status: "I approve everything. Continue working and whenever you stuck on my approval, just mail me, okay? Go ahead and finish all the tasks that is still need to". F4 unchanged a3aab75119aa39531f9afaeb23b10f5143ed729c approval attestation7333489102 and corrected O6 unchanged b573e96c350ec6de6fcdcc85fb3de79aa21ca04c attestation7333490860 resolve their historical postmerge decision gates; neither attestation rewrites historical merge provenance. F5 code and remaining finite fake/test plan implementation and QA-gated integration are authorized. Actual provider evidence/device evidence are facts still to obtain, not supplied by approval. Future materially new business/special-risk decisions need a concrete owner-only email; do not request unchanged approvals again. Keep real payments/production activation/automatic sweep OFF and included-only spend constraints.

Distinct active coordinator atlas-cto13-mx5jhsnc on ops/CTO13-approved-plan-continuation. Exact shared state is liveness authority; three original unknown holds stay counted under effective seven. Source owners must verify their freshly reserved token/branch/session and never revive an old matching session label.

Zain receives P0/P1 L5, Plan01 Task17/R2-17a/b/R3: restore fencing chosen before constructing a provider in BOTH entrypoints, control totals, queue health and an isolated restore drill. Exclusive paths: apps/api/src/ops/control-totals.ts, queue-health.ts and fenced-provider.ts; apps/api/src/config.ts, worker-deps.ts, main-api.ts, main-worker.ts and server.ts; apps/api/src/platform/jobs.ts only for restore-fenced job admission/filtering, without changing economic identity, handlers, retries or shared job registry; apps/api/scripts/restore-drill.ts; apps/api/package.json for the drill script only; apps/api/src/modules/operations/routes.ts for the queue-health route only (CX3 delegation); apps/api/test/resilience.test.ts and platform/resilience.node.ts; docs/delivery/handoffs/L5.md. The literal RESTORE_FENCE setting must be shared by both entrypoints and must require no credentials; count outbound calls outside the adapter before provider module load, including restored pending charge/refund/event work. Restore into a unique owned fresh database without dropping an unrelated database; automatic sweeping stays OFF. Do not edit root manifests/lock/CI, Finance/F6 modules or other helpers without a written request and new scoped admission. Separate exact-current independent Finance/QA, realPG16CI and meaningful nonDB checks required. Task17 final founder drill may remain explicitly dependent on L6 seed; do not fabricate a pass. Requested gpt-6.2-sol/xhigh for fencing/provider-risk and concurrency; confirmation unavailable.



## CTO14 DEP1 dependency remediation delegation (historical assignment; closed)

Atlas delegates P0 DEP1 to qualified Kareem under CX1/CX5 before launch: exclusively root package.json, package-lock.json, .github/workflows/ci.yml (add a moderate-level dependency-audit gate while retaining every current check), and docs/delivery/handoffs/DEP1.md. The current CTO14 coordinator owns documentation only and does not concurrently own/write these application/config files. Preserve Expo58/React19.3/RN0.88/Jest30 direct versions and application behavior; use compatible patched transitive glob/minimatch resolution with limited documented overrides if upstream ranges require it. Preserve legacy glob7/minimatch3 users unless separately justified. No force/downgrade, audit omission, ignored severity or disabled checks. Required: current audit20moderate baseline, clean install, audit0, mobile22/SDK checks, all relevant workspace tests/type/build and actual PostgreSQLCI; independent current-head/base QA. Requested gpt-6.2-sol/high, runtime-confirmed unavailable. No paid usage, extra services, keys, payments or production changes.



## CTO14 L5 first bounded repair (historical assignment; closed)

Initial L5source672ea4c4/PR57head9080c88a/base3f4f1571 received independent QA and Finance CHANGES REQUIRED6144351845: actualPGCI402pass/2fail/5TODO. Both reviewer scopes cleanly surrendered. A new normal epoch2 Zain source on the same nonrevoked canonical branch retains its exact prior15 paths, after prior submitted source closeout; no CI/root scope is added. Correct the new recovery test to require exactly one capture and one processing_fee journal for its order (two total) while retaining event attempts, single capture/payable and replay invariants. Preserve the actual archive/restore+pendingcharge/refund/event+bothentrypoint test. Use validated PostgreSQL16 clients, optionally controlled archive streaming through the existing uniquely identified/mapped PostGIS16 service container when the GHA runner lacks host16clients; verify unique source-database/container/port/tool version, pass credentials only privately via environment and never create another service. No testskip, weakened fence, arbitrary container fallback, new production configuration, external provider call or CI-file edit. Current exact PGCI and fresh separate QA/Finance remain mandatory; two-strike rule applies.


## CTO14 F7 operations, approval revisions and remedies

F6 PR58 is independently accepted and merged1c9309248e6127cc27377a4ee7e0005d06c20c4e; O6/F3/F4/L5 are integrated. Canonical Finance Maya may receive P1 F7, Plan01 Tasks15 and15b with binding R2-15a-e and R3, from this actual main after fresh shared admission. Requested gpt-6.2-sol/xhigh for money, distinct-person authority, concurrency and material terms revisions; actual inherited/runtime-confirmed settings are recorded separately. Founder Abdulrahman explicitly authorizes this unchanged finite Plan01 Task15/15b synthetic/test-only scope in the current trusted conversation. Retain needs-human-signoff, named-human authorization, independent exact-current-head/base QA and required CI; record the existing approval precisely without asserting manual inspection of a future diff. Material deviations or new unresolved business/special-risk decisions require their own concrete named-human decision. No live/provider/production/keys/sweep authority follows.

Exclusive scope: additive011_approvals.sql and012_remedies.sql; modules/operations/ (preserve and compose existing checkout-recovery/payment-review); packages/domain/src/authority.ts, its append export in index.ts and test/authority.test.ts; apps/api/test/operations.test.ts, approvals.test.ts and remedies.test.ts; insertion-only apps/api/src/routes.ts, jobs/registry.ts and sandbox/driver.ts; docs/delivery/handoffs/F7.md. The binding Task15 R2 acceptance tests explicitly delegate the new approvals.test.ts to CX3. No other migrations, payments/refund allocator, ledger/handoff/fence/identity/contracts/root manifests/config or retained tests are delegated. A proven outside-path need is checkpointed before reassignment.

Done criteria: revision-scoped person AND slot uniqueness, append-only revision/signature history, every material amount/payee/funding change refreshes terms even in the same tier, exact stored409 replay/new decision key, two distinct approvers and separate worker execution, market404 before disclosure including after waits and replay, shared requestRefund reservation for all cash remedies under current F3 lock order, no remaining-capture oversubscription, missing-line/fee-share adjustment once, optional platform-funded goodwill kept separate. Compose the canonical O4 payment-review and preserve L5 queue health/default-deny restore fence. Test first, meaningful authority/replay/lock/grant-expiry/rollback/concurrent allocator regressions and realPG16 retained CI; independent Orders and Platform/security exact-current head/base review. No A01-A12 acceptance inferred from merge.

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
