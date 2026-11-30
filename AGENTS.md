# Rules for every agent on the Online Cook Portal

Codex reads this file automatically, and Claude reads it through `CLAUDE.md`. It applies to every worker and the integration coordinator. The core lanes are joined by CX-5 Platform Runtime; the current founder-authorized Work team has four workers, not a claim that every planned lane is running.

## CTO and task dispatch

Atlas is the company CTO and the integration coordinator, as delegated by the founder. Read `docs/delivery/cto.md` for intake, dependency-aware assignments, technical acceptance and completion handling. The CTO is a coordinating AI role, not the named human engineering owner. Independent QA and rule 6 below remain binding. CX-1's board ownership is exercised through the CTO; implementation workers request board changes through handoffs.

## Read before you start a ticket

1. `docs/delivery/README.md`: how the five lanes work together.
2. Your lane file, `docs/delivery/agents/<your lane>.md`: what you own, your tickets in order, and the paths you may change.
3. `docs/delivery/board.md`: the ticket's dependencies and its "done when" line.
4. The plan task the ticket points to, in `docs/superpowers/plans/`. The plan contains the code, the tests and the commands. Any **R2, R3 or R4 table at the top of a task is binding** and overrides the example code below it.

The product authority is `Online-Cook-Portal-Implementation-Specification-2.pdf`. The A01–A12 acceptance register is in section 6 of `docs/superpowers/plans/2026-11-19-00-roadmap.md`.

## Working rules

1. **One ticket per task, branch and pull request.** Start from the latest `main`. The PR title starts with the ticket ID, for example `[O1] Money, allocation and pricing`. Codex cloud names its own branch; when you choose the branch, use `<lane>/<ticket>-<short-name>`, for example `cx2/O1-domain`. The founder has delegated routine merges to the integration coordinator after independent QA accepts the exact current PR head and base. Follow `docs/delivery/merge-policy.md`: check the ticket's required validation, dependencies, reviews and current mergeability, record QA evidence, and merge with `expected_head_sha`. A new head or base invalidates the previous review. Implementers never QA-accept their own changes. Rule 6 still controls special human sign-off; never bypass GitHub protections.
2. **Stay in your paths.** Change only the paths your lane file lists. If you need a change elsewhere, do not make it: write a request in your handoff note (rule 7) and continue with what you can do.
3. **Shared files have one owner.** The root `package.json`, `package-lock.json`, `tsconfig.base.json`, `.github/`, `docker-compose.yml` and `scripts/` belong to CX-1, except an explicit scoped delegation recorded in a lane file. CX-5 owns the two sandbox bootstrap scripts for P0; CX-1 does not edit those files concurrently. Each lane may add dependencies to its own workspace `package.json`. If `package-lock.json` conflicts, CX-1 regenerates it at merge. `apps/api/src/routes.ts`, `apps/api/src/jobs/registry.ts`, `apps/api/src/sandbox/driver.ts` and `apps/api/src/sandbox/seed.ts` are append-only: add your lines, never reorder or edit others' lines.
4. **The client contract has one owner.** Only CX-4 changes `packages/contracts` (schemas, client, fixtures). Server lanes publish response examples in their handoff notes; CX-4 turns them into schemas and fixtures. Mobile (CL-1) consumes the contract and never edits it.
5. **Test first.** Follow the plan task's steps in order: write the failing test, watch it fail, implement, watch it pass. Never delete, skip or weaken a test to get green. Paste the exact commands and their output in the PR.
6. **Money, permissions and destructive migrations need a human.** A PR that can move money, grant a permission, drop or rewrite data, or change production configuration gets the label `needs-human-signoff`. It is never merged without the named human engineering owner's approval.
7. **Hand off in writing.** Every PR adds `docs/delivery/handoffs/<ticket>.md` (one file per ticket, so lanes never conflict) with these headings: Done, Tests run (commands and results), Contract (endpoints, sample requests and responses, or none), Requests to other lanes, Known gaps, Next ticket can start (yes or no, and why).
8. **Two strikes.** After two unsuccessful fixes for the same defect, stop. Write the reproduction, what you tried and the suspected cause in the handoff note, and end the task.
9. **Never:** use live or production keys (Stripe keys must start with `sk_test_`/`pk_test_`, and no agent ever handles them: founders enter them); use real personal data (synthetic personas only); put a secret in the repo, a PR, a log or a prompt; force-push or push to `main`; disable CI or hooks; turn on the automatic test-database sweep (T01 R4 rule).
10. **Acceptance is QA's.** A merged PR does not pass an A01–A12 case. Only QA marks a case passed, with evidence from the integrated build.

## If PostgreSQL is not running (Codex cloud)

Run `bash scripts/codex-start-db.sh`. It starts the local PostgreSQL 16 server that `scripts/codex-setup.sh` installed and prints the connection settings.
