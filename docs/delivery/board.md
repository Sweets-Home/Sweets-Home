# Delivery board

**Single writer:** Atlas (CTO/integration coordinator, exercising CX-1 board ownership). Other agents report through their pull request and `docs/delivery/handoffs/<ticket>.md`.
**Statuses:** Backlog, Ready, In progress, In review, Integrated, Verified. A ticket becomes Verified only when QA has recorded evidence for it on the integrated build.

| Founder decision | Value |
|---|---|
| Human engineering owner (signs off money, permissions, destructive migrations) | *to fill* |
| Agent spend cap and concurrency | Spend cap: *to fill*. Current authorized team: 4 ChatGPT Work workers (Zain, Maya, Lina, Kareem); the core lanes and added CX-5 remain separately scoped |
| Stripe test-mode access: who and when | *to fill*: week 1 or 2 |
| Repository | `Sweets-Home/Sweets-Home` (private; GitHub connector access verified for this kickoff) |
| CTO and development dispatch | Atlas; task intake, technical sequencing and next eligible assignment under `docs/delivery/cto.md`; independent QA remains separate |
| Routine merge delegation | Coordinator may merge after independent exact-head/base QA and required checks; see `docs/delivery/merge-policy.md`. Special human sign-off remains separate |

Plan references: **P01** is `docs/superpowers/plans/2026-11-19-01-server-core-ready-pickup.md`, **P02** is `docs/superpowers/plans/2026-11-19-02-mobile-web-clients-slice.md`. "+" lists the binding R2/R3/R4 tickets inside that task.

## CTO dispatch wave

| Employee | Assignment | Scope and release condition |
|---|---|---|
| Atlas | CTO1 coordination setup; then continuous CTO duties | Intake, dependency/capacity checks, technical acceptance and integration; independent QA still decides its own verdict |
| Zain | L2 platform kernel | Assigned; real session `/root/sweets_platform` resumed. Existing CX-1 kernel paths; no shared manifest changes during this wave |
| Kareem | O1 domain primitives, temporary CX-2 assignment | Assigned next; `packages/domain/` and O1 handoff only. Exclusive scope recorded in CX-2/CX-5; CX-1 integrates dependency/lockfile requests |
| Lina | Independent PR review | CTO1, then implementation PRs as available; never reviews her own implementation |
| Maya | F1 after O1 integrates | Waiting for dependency, not reported as an active implementation session |

The next wave is bounded by the existing four-worker capacity; Atlas coordinates through the active task or a configured GitHub event automation. W2 remains ready but has no worker assigned. Session liveness must be reported from observations in the HQ; assignment rows do not prove a process is running. After a completion, Atlas reviews/queues the result and gives the freed developer the highest-priority eligible work within its recorded scope. A failed, cancelled or blocked task is not treated as integrated.

## CX-1 Lead & Platform (Codex)

| Ticket | Plan | Depends on | Done when | Status |
|---|---|---|---|---|
| L0 Workspace skeleton (gate G0) | P01 T1 steps 1–2 | — | Root `package.json` with workspaces, `tsconfig.base.json`, `.env.example` merged (`.gitignore` already exists: keep its extra lines); every lane can branch | Integrated |
| L1 T01 database and CI (gate G1) | P01 T1 + R4 kickoff criteria | L0 | 7 foundation tests and `test:overlap` pass on PostgreSQL 16; the six R4 race proofs pass; the automatic sweep stays off | Integrated |
| L2 Platform kernel | P01 T4 + R2-04a | L1 | Plan's kernel tests pass, including the lease-ownership test | In progress |
| L3 Identity, HTTP commands, market pause | P01 T5 | L2 | Plan's identity and command tests pass; CORS owned here | Backlog |
| M0 QA merge delegation and Platform split | Founder decision | L0 | Exact-revision merge policy, fourth-worker scope and dependency corrections independently reviewed | Integrated |
| L4 Integration (continuous) | — | L0 | `main` green; PRs merged in dependency order; board updated daily | Ongoing |
| L5 Resilience | P01 T17 + R2-17a/b | O5, F4 | Restore drill through both entrypoints makes zero external calls | Backlog |
| L6 Sandbox runtime and scenarios | P01 T18 | O6, F7 | `npm run scenarios` writes the evidence file; day-12 demo runs from the sandbox | Backlog |

## CX-2 Orders (Codex)

| Ticket | Plan | Depends on | Done when | Status |
|---|---|---|---|---|
| O1 Money, allocation, pricing, roles, calendar | P01 T2 | L0 | Domain tests pass ($20 → $21.20 / $16.80; DST days 23 h and 25 h) | In progress |
| O2 Maker onboarding and listings | P01 T6 | L3 | Plan's onboarding and listing tests pass | Backlog |
| O3 Stock, reservations, discovery | P01 T7 | O2 | Last-tray reservation tests pass | Backlog |
| O4 Checkout (gate G3) | P01 T8 + R2, R3-A1/A3/A4/A5, R4-A6/A7 | L1–L3, O1–O3, F1 | All Task 8 tests and every amendment test pass on PostgreSQL 16; lock tests repeated 20 times; contract examples handed to CX-4 | Backlog |
| O5 Maker queue, accept, decline, expiry | P01 T9 | O4 | Plan's queue tests pass | Backlog |
| O6 Pickup handoff | P01 T13 | O5, F3 | Plan's handoff tests pass | Backlog |

## CX-3 Payments & Finance (Codex)

| Ticket | Plan | Depends on | Done when | Status |
|---|---|---|---|---|
| F0 Payment preparation | P01 T3, T10, T11 preflight | — | Dependencies and provider questions recorded; independent exact-revision review and risk classification complete | In review |
| F1 Provider port and deterministic fake | P01 T3 + R2-14b | L1, O1 | Fake-provider tests pass, fee and net coherent | Ready after O1 |
| F2 Ledger, payables, statement | P01 T10 | L2, O1, O4 | Ledger tests pass, journals balanced and append-only | Backlog |
| F3 Payment send and verified events | P01 T11 + R2-11a–e | O5, F2 | $21.20 charged once; restart and late-event tests pass | Backlog |
| F4 Failures, retry window, unknown results | P01 T12 + R2-12a–c | F3 | Retry, bank-action and deadline tests pass | Backlog |
| F5 Stripe test proof, then adapter | P01 T16 (16a first) | F1; founders' test access | 16a: a founder runs the provided command with the test key and attaches redacted evidence (charge, refund, signed event). T16 tests pass. No agent sees a key | Backlog |
| F6 Maker-cancel refund, reconciliation | P01 T14 + R2-14a–g | F4 | Reconciliation tests pass, including 91¢ → 70¢ → 91¢ posting 21¢ once | Backlog |
| F7 Operations, approvals, remedies | P01 T15, T15b + R2-15a–e | F6 | Approval and remedy tests pass; human sign-off | Backlog |

## CX-4 Web & client contract (Codex)

| Ticket | Plan | Depends on | Done when | Status |
|---|---|---|---|---|
| W1 Contract v0 and fixtures (gate G2) | P02 T1 (schemas, client, ids, fixtures; checkout-once per the R3/R4 amendment tables) | L0, O1 | Contract tests pass; fixtures parse and pass the consistency test; published to the other lanes in the handoff note | Ready after O1 |
| W2 EN/AR catalogs, formatting, bidi | P02 T2 | L0 | Catalog tests pass, both languages complete | Ready |
| W3 Presenter, countdown, basket, checkout flow | P02 T3 | W1, W2 | Presenter and basket tests pass | Backlog |
| W4 Web customer and maker pages | P02 T7 | W3 (fixtures), later L3 for the real API | Web tests pass against fixtures, then against the API | Backlog |
| W5 Staff console | P02 T8 + R2-14g (client) | W4, F6 for the live data | Console tests pass | Backlog |
| W6 Browser E2E, accessibility, demo runbook | P02 T9 | W4, O5, F3 | Three browser journeys pass with their own run database | Backlog |
| W7 Web Stripe test mode | P02 T10 (web) | W4, F5 | Web payment collection tests pass in test mode | Backlog |
| W8 Checkout client amendments | P02 T1, T3, T5, T7 R3-A1–A5, R4-A6/A7 (shared and web parts) | W3, O4 | Every client amendment test passes; CL-1 confirms the three R3 `todo` probes in `tools/plan-checks/` now pass | Backlog |

## CX-5 Platform Runtime (Codex / Work)

| Ticket | Plan | Depends on | Done when | Status |
|---|---|---|---|---|
| P0 Root-safe sandbox bootstrap | Founder-authorized Platform split | L0 for integration; mocked shell checks are independent | Root/non-root execution, version/privilege/port checks and failure paths pass; real runtime availability reported separately | Integrated |

## CL-1 Mobile & QA (Claude)

| Ticket | Plan | Depends on | Done when | Status |
|---|---|---|---|---|
| M1 Expo shell: providers, persona sign-in, banners | P02 T4 | L0, W1 (fixtures) | Shell tests pass; app starts on a device against fixtures | Ready after W1 |
| M2 Mobile customer journey | P02 T5 + R3/R4 mobile parts | M1, W3 | Customer tests pass against fixtures, then against the API | Backlog |
| M3 Mobile maker journey | P02 T6 | M1, W3 | Maker tests pass | Backlog |
| M4 Mobile Stripe test mode | P02 T10 (mobile) | M2, F5 | Mobile payment tests pass in test mode | Backlog |
| Q1 QA expectations for A01–A12 | Roadmap §6 | — | `docs/delivery/qa/expectations.md`: one executable check per case, written from the spec before the code exists | Ready |
| Q2 Independent review (continuous) | — | each PR | Review notes on PRs touching stock, money or concurrency; defects filed to the owning lane | Ongoing |
| Q3 Day-12 and day-30 rehearsals; device checklist | P02 T9 | O5, M2, M3, W4 | Evidence recorded for each case in `docs/delivery/qa/` | Backlog |

## Dispatch readiness (planned lanes)

The four authorized Work workers are capacity, not a claim that every planned lane is running. The CTO dispatch wave above records the current assignments; readiness of other lanes does not launch them.

| Lane | Next ticket | Current dependency state |
|---|---|---|
| CX-1 | L2 Platform kernel | Assigned to Zain; L1/G1 is integrated with real PostgreSQL 16 evidence |
| CX-2 | O1 domain package | Assigned to Kareem under the explicit temporary CX-2/CX-5 split; L0/G0 is integrated |
| CX-3 | F1 provider port and fake | Waits for O1; L1 is integrated. F0 PR #2 remains in review |
| CX-4 | W2 catalogs, then W1 contract | W2 is ready after L0; W1 still waits for O1 |
| CX-5 | O1 temporary CX-2 assignment | P0 is integrated; Kareem owns only the recorded O1 paths for this wave |
| CL-1 | Q1 expectations, then M1 after W1 | Separately managed lane; no Claude session or product acceptance pass is claimed |

## Current coordination evidence

Historical L1 integration snapshot: default branch `main` at `a8ac8f4f5bed0071e5d4feeae135c395160a7139`. The CTO1 source and initial L2/O1 dispatch base are the later `dc161cdcba55a327e96be086fceaefb336a67db1` (L4 integrated). [Post-merge main CI](https://github.com/Sweets-Home/Sweets-Home/actions/runs/46338968203) is completed/success. The merged tree `d05d3e0382903eced590d3b1cec022e80a42e4da` matches the independently accepted L1 head `557da6a0e193af801b377ab82608dc95a56dc9ac`.

| Integrated ticket | Pull request | Merge SHA | Evidence scope |
|---|---|---|---|
| L0 | [#1](https://github.com/Sweets-Home/Sweets-Home/pull/1) | `bdca4b86fcb8e991c08a2b1d8b783cbff8f547ee` | Workspace/configuration checks and independent exact-head review; G0 open |
| M0 | [#3](https://github.com/Sweets-Home/Sweets-Home/pull/3) | `af8076d759611c9f2511850ec562aa7f7e200d0d` | QA-gated routine merge delegation, fourth-worker scope and dependency corrections |
| P0 | [#4](https://github.com/Sweets-Home/Sweets-Home/pull/4) | `729aec866e912d0a9622174e82ab6234ac5ee925` | Root/non-root bootstrap control-flow repairs; 15 dependency-free regression checks pass |
| L1 | [#5](https://github.com/Sweets-Home/Sweets-Home/pull/5) | `a8ac8f4f5bed0071e5d4feeae135c395160a7139` | Real PostgreSQL 16.4/PostGIS foundation, R4 and overlap proofs; G1 open |

- [Independent L1 acceptance](https://github.com/Sweets-Home/Sweets-Home/pull/5#pullrequestreview-6106109131) records the exact head/base and [actual CI job](https://github.com/Sweets-Home/Sweets-Home/actions/runs/46338582919/job/141584588342): 6 foundation tests + 1 isolation probe, 8 R4 cases covering all six required proofs, two separate overlap processes preserving their fixtures, 15 non-DB checks, 15 P0 bootstrap checks and typecheck all passed. Both push and pull-request CI runs for that head completed/success.
- The local executor still lacks sudo/PostgreSQL. That local runtime gap remains distinct from the now-observed real PostgreSQL 16.4 CI proof. P0 is integrated, and L1 is no longer an untested implementation draft. Earlier handoff limitations describe their preparation-time snapshot; this record supplies the current integration outcome.
- F0 [PR #2](https://github.com/Sweets-Home/Sweets-Home/pull/2) remains open at `cd9df3d5d8f5e140489b241048721034ae938f99`. Independent exact-revision review and classification under the [current merge policy](merge-policy.md) are pending. Its current `needs-human-signoff` label is not waived here, and this record supplies no named human approval. F1 still depends on O1; F2 still depends on O4 in addition to L2/O1.
- Atlas is now CTO. L2 and O1 are assigned in the current wave; W2 remains ready and unassigned. The authorized roster remains Zain, Maya, Lina and Kareem. GitHub event automation `Atlas CTO task dispatch` was created and returned enabled=true. Execution is bounded by observed active sessions and that configured automation; there is no continuously resident agent runner. See the CTO charter for trigger and runtime limits.
- Automatic database sweeping remains **OFF**. Explicit R4 test proofs do not authorize enabling automatic cleanup. Product A01–A12 acceptance cases remain **unverified**; the four completed tickets above are **Integrated**, not **Verified**.

See [merge queue](merge-queue.md) and [L4 handoff](handoffs/L4.md) for review gates and the evidence snapshot.
