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
