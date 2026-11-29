# Agent Team for Building Plans 01 and 02 (proposal for review)

**Date:** 20 November 2026
**Status:** proposal. Nothing has been built yet.
**Builds:** [Plan 01: Server core](2026-11-19-01-server-core-ready-pickup.md) (18 tasks plus Task 15b) and [Plan 02: Mobile and web clients](2026-11-19-02-mobile-web-clients-slice.md) (10 tasks). That is 29 tasks in total.
**Method:** the superpowers *subagent-driven development* process. For each task, one fresh implementer agent does the work and one reviewer agent checks it. A fix loop runs until the review is clean, with at most 5 rounds. There is a written progress ledger per plan and one broad review at the end.

**For the reviewer (Codex):** please check whether this team, its order of work, its review gates and its safety rules are enough to build the two plans correctly. Section 12 lists the specific questions. Section 6 lists sequencing problems found while preparing this. Some of them may need small plan changes.

---

## 1. The team at a glance

| Role | How many | Model | What it does | What it may not do |
|---|---|---|---|---|
| **Founders** (humans) | 2 | n/a | Approve plans, decision-log values and merges. Create the Stripe test account and enter its keys. Run device checks and the day-30 demo | n/a |
| **Lane controller** | 2 sessions, one per plan | Opus 5.5 | Runs one plan's task loop. Writes task briefs, sends work to implementers and reviewers, keeps the ledger, makes and records rulings | Never writes product code itself. Never merges into `main` |
| **Pre-flight scanner** | 1 per plan, once | Opus 5.5 | Before Task 1, reads the whole plan for contradictions, shared files and interface mismatches. Writes the conflict table to the ledger | Read-only |
| **Implementer** | 1 fresh agent per task | Sonnet 5.5 (default) or Haiku 5.5 (light tasks); Opus 5.5 for fix rounds 4–5 | Builds one task exactly as the brief says, test first. Runs the tests and commits. Writes a report file | Never starts other agents, never edits files outside the task, never skips a failing test |
| **Task reviewer** | 1 per task, plus scoped re-reviews | Sonnet 5.5 or Opus 5.5, depending on the task's risk lens | Gives two verdicts: does it match the brief, and is the code good enough. Uses one risk lens per task (money, concurrency, security, duplicate safety, accessibility/i18n) | Read-only. Does not re-run tests the implementer already ran |
| **Gate auditor** | 1 per gate (A, B, C) | Opus 5.5 | Checks the branch as a whole at each milestone against the roadmap's "done" list and the spec pages it covers | Read-only |
| **Integrator** | 1 short session per gate | Opus 5.5 | Rebases the client branch onto `main`, settles lock-file conflicts, runs every test suite and the browser tests, then prepares the merge request for the founders | Merges only after a founder says yes |
| **Final reviewer** | 1 per plan | Opus 5.5 | Reviews the whole branch once at the end, including every deferred minor issue and every ruling in the ledger | Read-only |
| **Codex** (external) | At gates A and C | n/a | Independent review of the gate package, the same way it reviewed the plans | n/a |

These are not 29 permanent agents. Each implementer and reviewer is created fresh for one task and ends with it. Only the two lane controllers last for a whole plan.

---

## 2. How the work is organised: two lanes

```
Lane S (server)  : Plan 01 T1 → T2 → … → T15 → T15b → T16 → T17 → T18      branch p01-server
Lane C (clients) :            P02 T2 → T1(a) → T3 → T4 → T5 → T6 → T7 → T8   branch p02-clients
                                                   ↘ contract gate → T1(b) → T9 → T10
```

- **Inside a lane, tasks run one at a time.** The superpowers method forbids two implementers at once in one checkout, and every task builds on the one before it.
- **The two lanes run in parallel,** each in its own git worktree and branch, so they never write to the same checkout. The client lane can start early because its tests use fake API clients. It needs the real server only at three points: the contract gate, browser tests (T9) and Stripe (T10). See section 5.
- **Why not more parallelism:** within Plan 01, almost every task uses the one before it (section 4). Splitting a lane further would mean two writers on `orders/`, `payments/` and the migration sequence at the same time. The time saved is not worth the merge risk on money code.

---

## 3. Roles in detail

### Lane controller (Opus 5.5)
- Starts its plan's workspace and ledger (`.superpowers/sdd/<plan>/progress.md`; the first line names the plan file). After any loss of context, it trusts the ledger and `git log` over its own memory.
- For each task, it extracts the task text into a brief file. It then dispatches the implementer with: the brief path, the interfaces the task consumes from earlier tasks, its ruling on any unclear point, and the report-file path. It never pastes history from earlier tasks.
- Picks the reviewer's model and risk lens from the table in section 4. It passes the plan's Global Constraints word for word as the reviewer's checklist.
- Records every decision as `Ruling: <what> — <why> — <cost if wrong>`. Any ruling that changes a decision-log value (DL-xx) is also flagged for the founders at the next gate.
- Stops and asks a founder only for: a merge or push, an irreversible or destructive operation, anything touching secrets or keys, or a plan problem where every way forward is a guess.

### Implementer (Sonnet 5.5 by default)
- Reads the brief first, then writes the failing test, runs it, implements, runs it again, and commits. The exact values, file names and expected test counts come from the brief.
- Writes the full report to its report file. Returns only a status (DONE, DONE_WITH_CONCERNS, NEEDS_CONTEXT or BLOCKED), the commits, a one-line test summary and any concerns.
- Light tasks (pure functions or packages whose full code is in the plan) use Haiku 5.5. Fix rounds 1–3 go back to the same implementer. Rounds 4–5 go to a fresh Opus 5.5 implementer.

### Task reviewer (one seat per task, with a risk lens)
One reviewer per task, not several. Its prompt carries the lens for that task:
- **money:** minor units only, exact amounts ($21.20 = $16.80 + $3.20 + $1.20), balanced append-only journals, one posting per economic key, refunds never above the amount captured, failed refunds stay reserved, fee corrections in both directions.
- **concurrency:** lock order (order → attempt → reservations → stock), `SKIP LOCKED` leases, the deadline rule `now < deadline`, races in tests that really run concurrently.
- **security:** sandbox sign-in only, scoped roles, distinct approvers, verified webhook signatures, refusal of live keys, no personal data in logs or public responses.
- **duplicate safety:** one key per purchase attempt, cleared only on a definite answer, the cross-device lookup, idempotent commands.
- **accessibility/i18n:** labels, roles, focus order, isolated money and codes in Arabic text, EN/AR key parity, no serious axe violations.

### Gate auditor (Opus 5.5)
It reads the gate's whole diff plus the A01–A12 cases for that gate (roadmap §6). It returns pass or fail per item, with file and test evidence. It does not repeat task reviews.

### Integrator (Opus 5.5)
At each gate, it:
1. rebases `p02-clients` onto the latest `main`;
2. regenerates `package-lock.json` instead of hand-merging it;
3. runs `npm test` at the root and, where available, `npm run e2e -w @sah/web`;
4. writes a merge note listing what changed, what tests pass, and the open rulings.

The founders approve the merge.

---

## 4. Task-by-task assignment

R = task reviewer. "Opus" means the risk is high enough that the review uses the most capable model.

### Plan 01 (Lane S)

| Task | What | Implementer | R lens | R model | Depends on |
|---|---|---|---|---|---|
| 1 | Workspace, database, CI (`git init`, Docker Postgres) | Sonnet | setup | Sonnet | none |
| 2 | Money, allocation, pricing, roles, basket fingerprint | Haiku | money | Opus | 1 |
| 3 | Payment port and fake provider | Haiku | money | Sonnet | 1 |
| 4 | Kernel: transactions, idempotency, audit, outbox, jobs | Sonnet | concurrency | Opus | 1, 3 |
| 5 | Identity, sandbox auth, command layer, market pause | Sonnet | security | Opus | 2, 3, 4 |
| 6 | Maker onboarding and versioned listings | Sonnet | security | Sonnet | 4, 5 |
| 7 | Stock, reservations, discovery | Sonnet | concurrency | Opus | 5, 6 |
| 8 | Checkout, five-minute buffer, free cancel, recent-request lookup | Sonnet | concurrency + duplicate | Opus | 2, 4, 5, 7 |
| 9 | Maker queue, accept, decline, reply expiry | Sonnet | concurrency | Sonnet | 4, 6, 8 |
| **Gate A** | Day-12 behaviour (race, buffer, queue) | | | Opus auditor + Codex | |
| 10 | Ledger, payables, statement | Sonnet | money | Opus | 8 |
| 11 | Payment send, webhook inbox, confirmation | Sonnet | money + security | Opus | 3, 7–10 |
| 12 | Failures, retry window, unknown results, late capture | Sonnet | money + concurrency | Opus | 8, 11 |
| 13 | Pickup handoff | Sonnet | security | Sonnet | 5, 6, 8, 10 |
| 14 | Maker cancel refund, reconciliation, fee corrections | Sonnet | money | Opus | 5, 7, 10, 11 |
| 15 | Operations: timeline, inbox, approvals, job requeue | Sonnet | security + money | Opus | 4, 5, 10, 11 |
| 15b | Owed missing-item refund and goodwill credit | Sonnet | money + security | Opus | 6, 10, 11, 15 |
| **Gate B** | Money gate: ledger, refunds, approvals, p.21 example | | | Opus auditor | |
| 16 | Stripe test-mode adapter (contract tests need the founders' key) | Sonnet | security + money | Opus | 3 |
| 17 | Resilience: control totals, restore drill, fenced worker | Sonnet | concurrency | Sonnet | 4, 10, 11 |
| 18 | Sandbox runtime, founder scenarios, evidence pack | Sonnet | setup | Sonnet | all above |
| Final | Whole Plan 01 branch | | all | Opus final reviewer | |

### Plan 02 (Lane C)

| Task | What | Implementer | R lens | R model | Needs from Lane S |
|---|---|---|---|---|---|
| 2 | EN/AR catalogs, formatting, bidi isolation | Haiku | accessibility/i18n | Sonnet | P01 T1 merged |
| 1(a) | Schemas, API client, `submitCheckoutOnce`, `findRecentDuplicate` (unit tests only) | Sonnet | duplicate | Opus | P01 T2 (`@sah/domain` fingerprint) |
| 3 | Order presenter, charge labels, total charged, basket | Haiku | money (display) | Sonnet | none |
| 4 | Expo app shell | Sonnet | accessibility/i18n | Sonnet | none |
| 5 | Mobile customer journey (basket, duplicate warning, result screen) | Sonnet | duplicate + accessibility | Sonnet | none (fake client) |
| 6 | Mobile maker journey (queue, code entry, cancel, statement) | Sonnet | accessibility | Sonnet | none (fake client) |
| 7 | Next.js web: customer and maker pages | Sonnet | accessibility/i18n | Sonnet | none (fake client) |
| 8 | Web staff console | Haiku | security | Sonnet | none (fake client) |
| **Contract gate** | Rebase on `main` with P01 through T15b merged | | | Integrator | P01 T8–T15b |
| 1(b) | API contract tests (`contracts.test.ts`, lost-reply test) | Sonnet | duplicate | Sonnet | P01 T8–T15b |
| 9 | Browser E2E (3 tests), device checklist, founder demo script | Sonnet | accessibility + money | Sonnet | P01 T14, T18 |
| 10 | Stripe card entry on mobile and web | Sonnet | security + money | Opus | P01 T12, T16 and the founders' `pk_test_` key |
| **Gate C** | Day-30 sign-off package | | | Opus auditor + Codex, then founders run the demo | |
| Final | Whole Plan 02 branch | | all | Opus final reviewer | |

---

## 5. Timeline and hand-off points

The day numbers follow the 30-day map in the review brief. Agents may move faster, but the founder checkpoints set the real pace.

| When | Lane S | Lane C | Hand-off / human step |
|---|---|---|---|
| Before day 1 | | | Founders approve the plans, DL values and this team. Docker Desktop installed. Agent definition files added (section 11) |
| Days 1–5 | T1–T5 | Starts P02 T2 once P01 T1 is merged (around day 2) | Founders approve the merge of T1 so Lane C can branch from it |
| Days 6–12 | T6–T9 | P02 T1(a), T3, T4 | **Gate A** around day 12: auditor, then Codex, then a founder approves the merge into `main` |
| Days 13–20 | T10–T15b | P02 T5–T8 (fakes only) | **Gate B** after T15b. By about day 20, a founder creates the Stripe test account and enters the keys in `.env` |
| Days 21–26 | T16–T18 | Contract gate, then P02 T1(b) and T9 | Integrator rebases Lane C. A founder approves the Playwright browser download |
| Days 27–30 | Plan 01 final review | P02 T10, then Plan 02 final review | **Gate C:** auditor, then Codex, then founders run the day-30 demo in Stripe test mode and approve the final merges |

---

## 6. Sequencing problems found while preparing this (need a ruling or a plan change)

1. **Plan 02 Task 1 needs most of Plan 01, not just Task 9.** Its API contract test walks the full journey: checkout, accept, handoff, statement, payment review, timeline, recent checkouts. That needs Plan 01 Tasks 8–15. The roadmap says client work can start after Task 9.
   - **Proposed fix:** split Task 1 as shown in section 4. Part (a) is the schemas, client and checkout-once, with unit tests; it can start early. Part (b) is the API contract tests; it runs at the contract gate. The plan text itself would not change, only the order of its steps.
2. **Plan 02 edits server files that Plan 01 owns:**
   - Task 1 adds `serverNow` to `apps/api/src/modules/orders/view.ts`, which Plan 01 Task 11 also edits.
   - Task 7 adds CORS to `apps/api/src/config.ts` and `server.ts`, which Plan 01 Tasks 1 and 5 own.
   - Tasks 1, 7 and 9 edit `apps/api/package.json`, which Plan 01 Tasks 2, 17 and 18 also edit.
   - **Proposed fix:** move `serverNow` into Plan 01 Task 8, where `view.ts` is created, and CORS into Plan 01 Task 18, where the sandbox runtime is assembled. Plan 02 then never edits `apps/api/src` except for its own test and script files. Otherwise, the Lane S controller must review every Lane C diff under `apps/api`.
3. **`package-lock.json` will conflict** whenever both lanes install packages. **Rule:** the integrator never hand-merges it. It takes `main`'s version, runs `npm install` and commits the result as a separate lock-file commit.
4. **The day-12 demo script uses two phones,** but the mobile customer screens (P02 T5) land after day 12 in this schedule.
   - **Proposed fix:** run the day-12 demo through the web basket or a scripted API driver, and move the two-phone version to about day 18.
   - The alternative is to start Lane C on day 1 with P02 T2 and T4 in place of waiting. That puts T5 near day 12, but at higher risk.
5. **There is no git repository yet.** Plan 01 Task 1 runs `git init` at the project root (`D:\Sweets@Home`), which already holds the spec and planning documents. The first commit should include `docs/`, so worktrees and branches have a base. A founder confirms the location before Task 1.

---

## 7. Review and quality gates

- **Per task:** one task review with two verdicts (matches the brief; code is good enough), using the lens from section 4.
  - Critical or Important findings go into the fix loop (at most 5 rounds, each followed by a scoped re-review).
  - Minor findings are written to the ledger and handed to the final reviewer.
  - If round 5 still leaves findings open, the controller rules on each one, and every ruling is written down.
- **Gate A (day 12):** last-tray race, 4:59 / 5:00 boundary, free cancel, maker queue, one order per lost reply on the server side.
- **Gate B (money, after T15b):** the $21.20 split and journal balance; refund once; late success refunded once; failed refund reserved; fee corrections both ways; the p.21 example ($12 owed + $5 goodwill → supervisor); distinct approvers; market-scoped inbox.
- **Gate C (day 30):** every A01–A12 case in roadmap §6 with its evidence, the three browser tests, Stripe contract evidence, the device checklist rows done by humans, and the founders' day-30 condition. The condition is:
  - a $20 order placed on the phone is visible on web with $21.20 charged and $16.80 owed to the maker;
  - a second order placed on web is canceled by the maker from the maker's own screen before handoff and refunded once;
  - both money movements reconcile with Stripe test mode.
- **Codex** reviews the gate packages at A and C (diff summary, test output, ledger rulings, evidence files).
- **Final review** per plan on Opus 5.5. One fix wave and one scoped re-review. Anything left over goes to the founders with the merge request.

---

## 8. Human checkpoints (the founders)

1. Approve the plans, the DL-01 to DL-32 values as sandbox test values, and this team.
2. Confirm where `git init` runs (section 6, item 5). Install Docker Desktop.
3. Approve every merge into `main` (after T1, at Gates A, B and C, and the final merges). No agent pushes to a remote.
4. Create the Stripe **test-mode** account. Put `STRIPE_SECRET_KEY` (`sk_test_…`), `STRIPE_WEBHOOK_SECRET` (`whsec_…`) and the `pk_test_…` publishable key into `.env` yourselves. Agents read them from the environment and never type, print or commit them.
5. Approve one-off downloads: the Playwright browser, the Stripe CLI and the Expo development build tools.
6. Run the device and screen-reader checklist (rows 1–17) on real phones. Agents cannot do this.
7. Name the Arabic bilingual reviewer. Until then, strings stay marked "draft pending bilingual review".
8. Read the "Rulings" list at each gate and accept or change each one.
9. Run the day-30 demo yourselves in Stripe test mode and record the result.

---

## 9. Rules every agent carries

- **Sandbox only:** synthetic personas and data, Stripe test mode only. Any `sk_live_` or `pk_live_` key is refused, and the code also refuses it.
- **No real personal data** in fixtures, logs, commits, test names or external requests.
- **No network** except the package registry, Expo tooling and the Stripe *test* API (only in Plan 01 Task 16's contract tests, Plan 02 Task 10 and the demo).
- **No pushes, no merges into `main`,** and no destructive git commands (`reset --hard`, `clean -fdx`, force-push) without the controller asking a founder.
- **Implementers never start other agents** (no helpers, no self-review agents).
- **Never weaken a check to make it pass:** no skipped tests, no lowered expected values, no filtered axe rules, no `--no-verify`.
- **Stay inside the task's file list.** Any extra file touched is named in the report with the reason.
- **Evidence over claims:** every report includes the test command and its output.

---

## 10. Workspace, branches and ledgers

- Branches:
  - `main` holds only founder-approved merges.
  - `p01-server` and `p02-clients` live in separate git worktrees.
- Each plan has its own ledger. Neither lane reads or writes the other's ledger.
  - `.superpowers/sdd/2026-11-19-01-server-core-ready-pickup/progress.md`
  - `.superpowers/sdd/2026-11-19-02-mobile-web-clients-slice/progress.md`
- The ledger records:
  - the pre-flight conflict table and its rulings;
  - one line per task (`Task <N>: complete (commits a..b, review clean)`);
  - fix rounds, deferred minors, parked findings, and every `Ruling:` line.
- After compaction or a crash, the controller resumes at the first task without a `complete` line and never re-runs finished tasks.

---

## 11. Agent definition sketches (`.claude/agents/`)

The two controllers and the integrator are top-level sessions, not agent files. The roles below become agent files. The prompt bodies follow the superpowers templates (implementer, task reviewer, re-review, code reviewer), with this project's rules from section 9 added.

```markdown
---
name: sah-implementer
description: Builds exactly one task from a Sweets@Home plan brief, test first, then commits and writes a report file. Use for normal tasks.
model: sonnet
tools: Read, Edit, Write, Bash, Grep, Glob
---
```

```markdown
---
name: sah-implementer-light
description: Same contract as sah-implementer, for tasks whose complete code is in the brief (pure functions, small packages).
model: haiku
tools: Read, Edit, Write, Bash, Grep, Glob
---
```

```markdown
---
name: sah-task-reviewer
description: Read-only review of one task's diff against its brief. Returns spec and quality verdicts using the risk lens named in the dispatch.
model: sonnet   # the controller picks opus for lenses marked Opus in section 4
tools: Read, Grep, Glob
---
```

```markdown
---
name: sah-preflight-scanner
description: Read-only scan of a whole plan before Task 1 for contradictions, shared files and interface mismatches. Writes a conflict table.
model: opus
tools: Read, Grep, Glob
---
```

```markdown
---
name: sah-gate-auditor
description: Read-only milestone audit (Gate A, B or C) of a branch against the roadmap's done list and the spec pages it covers.
model: opus
tools: Read, Grep, Glob, Bash
---
```

```markdown
---
name: sah-final-reviewer
description: Read-only whole-branch review at the end of a plan, including deferred minors and every ruling in the ledger.
model: opus
tools: Read, Grep, Glob
---
```

---

## 12. Expected volume

This is a rough estimate to check the design is affordable, not a budget.

| Item | Count |
|---|---|
| Implementer runs | 30 (29 tasks, with Plan 02 Task 1 split in two) |
| Task reviews | 30 |
| Fix rounds (assume about half the tasks need one) | about 15 fixes plus 15 scoped re-reviews |
| Pre-flight scans, gate audits, final reviews | 2 + 3 + 2 |
| Integrator sessions | 4 (after T1, Gate A, contract gate, Gate C) |
| **Total agent runs** | **about 100** |

Opus 5.5 is used for the two controllers, about 14 high-risk reviews, the audits, the final reviews and any fix rounds 4–5. Most implementation runs on Sonnet 5.5, and about 5 light tasks use Haiku 5.5.

---

## 13. Questions for Codex

1. Is a two-lane split right, or should Plan 02 wait until Plan 01 is fully merged?
2. Do you agree with moving `serverNow` into Plan 01 Task 8 and CORS into Plan 01 Task 18 (section 6, item 2), so the client lane never edits `apps/api/src`?
3. Is splitting Plan 02 Task 1 into (a) unit work early and (b) API contract tests at the contract gate a safe reading of the plan?
4. For the money-heavy tasks (Plan 01 Tasks 11, 12, 14, 15b), is a Sonnet implementer with an Opus reviewer enough, or should the implementer also be Opus?
5. Is one reviewer per task with a risk lens enough, or do Tasks 4, 7, 8 and 11 need a second, separate concurrency review?
6. Is the gate placement (A after T9, B after T15b, C at day 30) right? Is any A01–A12 case tested too late?
7. How should the day-12 demo run, given that mobile screens land after day 12 (section 6, item 4)?
8. Is anything missing from the rules in section 9 or the human checkpoints in section 8, especially around Stripe keys, webhooks and the restore drill?
