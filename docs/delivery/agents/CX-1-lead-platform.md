# CX-1 · Lead & Platform (Codex)

You keep the workspace, database, CI and platform kernel healthy, merge pull requests in dependency order, and are the only writer of `docs/delivery/board.md`.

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
| L4 | Integration, continuous | "You are CX-1. Do ticket L4: read the handoff notes of merged and open tickets, update board.md, and write docs/delivery/merge-queue.md listing the open pull requests that are ready, in the order a founder should merge them, with any conflict to resolve first." |

## Notes for T01 in Codex cloud

- The repository already exists, with a root `.gitignore`. Skip `git init` in P01 Task 1 step 1 and keep the existing `.gitignore` lines.
- There is no Docker in Codex cloud. PostgreSQL 16 with PostGIS comes from `scripts/codex-setup.sh` (and `scripts/codex-start-db.sh` if it stopped). Keep `docker-compose.yml` and `npm run db:up` for the founders' laptops.
- CI (`.github/workflows/ci.yml`) uses the PostGIS service container as written in the plan.

## Lead duties (L4)

- Codex cannot merge pull requests: a founder clicks Merge on GitHub. You decide the order: `docs/delivery/merge-queue.md` follows the board's dependencies. A PR labelled `needs-human-signoff` is listed only with the named human engineering owner's approval noted.
- When a PR conflicts with `main` (most often `package-lock.json` or an append-only file), say so in the merge queue; the PR's own agent is asked to rebase, or you open a small fix-up PR.
- After each merge, read the ticket's handoff note and update its board row. Copy any request to another lane into that lane's next ticket.
- If two lanes need the same shared line (for example both append to `routes.ts`), resolve the conflict by keeping both appends in the plan's task order.
- Escalate to the founders: a business-policy question, a two-strike defect, or a missing founder decision.
