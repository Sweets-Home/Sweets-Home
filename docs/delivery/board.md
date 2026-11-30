# Delivery board

**Single writer:** CX-1. Other agents report through their pull request and `docs/delivery/handoffs/<ticket>.md`.
**Statuses:** Backlog, Ready, In progress, In review, Integrated, Verified. A ticket becomes Verified only when QA has recorded evidence for it on the integrated build.

| Founder decision | Value |
|---|---|
| Human engineering owner (signs off money, permissions, destructive migrations) | *to fill* |
| Agent spend cap and concurrency | Spend cap: *to fill*. Current authorized team: 4 ChatGPT Work workers (Zain, Maya, Lina, Kareem); the core lanes and added CX-5 remain separately scoped |
| Stripe test-mode access: who and when | *to fill*: week 1 or 2 |
| Repository | `Sweets-Home/Sweets-Home` (private; GitHub connector access verified for this kickoff) |
| Routine merge delegation | Coordinator may merge after independent exact-head/base QA and required checks; see `docs/delivery/merge-policy.md`. Special human sign-off remains separate |

Plan references: **P01** is `docs/superpowers/plans/2026-11-19-01-server-core-ready-pickup.md`, **P02** is `docs/superpowers/plans/2026-11-19-02-mobile-web-clients-slice.md`. "+" lists the binding R2/R3/R4 tickets inside that task.

## CX-1 Lead & Platform (Codex)

| Ticket | Plan | Depends on | Done when | Status |
|---|---|---|---|---|
| L0 Workspace skeleton (gate G0) | P01 T1 steps 1–2 | — | Root `package.json` with workspaces, `tsconfig.base.json`, `.env.example` merged (`.gitignore` already exists: keep its extra lines); every lane can branch | Integrated |
| L1 T01 database and CI (gate G1) | P01 T1 + R4 kickoff criteria | L0 | 7 foundation tests and `test:overlap` pass on PostgreSQL 16; the six R4 race proofs pass; the automatic sweep stays off | In progress |
| L2 Platform kernel | P01 T4 + R2-04a | L1 | Plan's kernel tests pass, including the lease-ownership test | Backlog |
| L3 Identity, HTTP commands, market pause | P01 T5 | L2 | Plan's identity and command tests pass; CORS owned here | Backlog |
| M0 QA merge delegation and Platform split | Founder decision | L0 | Exact-revision merge policy, fourth-worker scope and dependency corrections independently reviewed | In review |
| L4 Integration (continuous) | — | L0 | `main` green; PRs merged in dependency order; board updated daily | Ongoing |
| L5 Resilience | P01 T17 + R2-17a/b | O5, F4 | Restore drill through both entrypoints makes zero external calls | Backlog |
| L6 Sandbox runtime and scenarios | P01 T18 | O6, F7 | `npm run scenarios` writes the evidence file; day-12 demo runs from the sandbox | Backlog |

## CX-2 Orders (Codex)

| Ticket | Plan | Depends on | Done when | Status |
|---|---|---|---|---|
| O1 Money, allocation, pricing, roles, calendar | P01 T2 | L0 | Domain tests pass ($20 → $21.20 / $16.80; DST days 23 h and 25 h) | Ready |
| O2 Maker onboarding and listings | P01 T6 | L3 | Plan's onboarding and listing tests pass | Backlog |
| O3 Stock, reservations, discovery | P01 T7 | O2 | Last-tray reservation tests pass | Backlog |
| O4 Checkout (gate G3) | P01 T8 + R2, R3-A1/A3/A4/A5, R4-A6/A7 | L1–L3, O1–O3, F1 | All Task 8 tests and every amendment test pass on PostgreSQL 16; lock tests repeated 20 times; contract examples handed to CX-4 | Backlog |
| O5 Maker queue, accept, decline, expiry | P01 T9 | O4 | Plan's queue tests pass | Backlog |
| O6 Pickup handoff | P01 T13 | O5, F3 | Plan's handoff tests pass | Backlog |

## CX-3 Payments & Finance (Codex)

| Ticket | Plan | Depends on | Done when | Status |
|---|---|---|---|---|
| F1 Provider port and deterministic fake | P01 T3 + R2-14b | L1, O1 | Fake-provider tests pass, fee and net coherent | Ready after L1 and O1 |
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
| P0 Root-safe sandbox bootstrap | Founder-authorized Platform split | L0 for integration; mocked shell checks are independent | Root/non-root execution, version/privilege/port checks and failure paths pass; real runtime availability reported separately | In progress |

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

## Day 1 start (all five in parallel)

| Agent | First ticket | Can start |
|---|---|---|
| CX-1 | L0, then L1 | Immediately |
| CX-2 | O1 (domain package only) | As soon as L0 is merged |
| CX-3 | F1 | After L1 and O1; until then, review P01 T3, T10 and T11 and list questions in a handoff note |
| CX-4 | W2 (catalogs), then W1 after O1 | As soon as L0 is merged |
| CL-1 | Q1 (QA expectations), then M1 once W1's fixtures are published | Immediately |

## Current coordination evidence

- L0 PR #1 merged at `bdca4b86fcb8e991c08a2b1d8b783cbff8f547ee` after independent exact-head QA; G0 is open. No A01–A12 case is thereby verified.
- Zain is implementing L1. This executor is Debian 13 without sudo or PostgreSQL; local R4/database proofs remain blocked, not passed. Required CI/service evidence must close G1.
- Kareem's P0 bootstrap patch is in repair after independent QA reproduced two failure-path defects. Mocked checks do not provision or prove the missing real runtime.
- F0 PR #2 records F1's O1 dependency and F2's O4 dependency, now reflected above. Money implementation still waits for its real dependencies.
- M0 records the founder's current QA-gated merge delegation and fourth-worker authorization; it does not alter GitHub account permissions or claim server-enforced protection.
