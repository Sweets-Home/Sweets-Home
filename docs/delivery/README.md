# Delivery lanes and the current Work team

The delivery blueprint has five Codex lanes (CX-1 to CX-5) and the separately managed Claude mobile/acceptance lane (CL-1). The founder authorizes a maximum of eight active engineering agents including Atlas and independent reviewers, subject to lower runtime limits, using only the existing included ChatGPT weekly allowance and available resets. No extra purchases or paid fallback are authorized. Capacity is not a claim that every lane is active. Each implementation task owns a lane: a set of plan tasks and the folders those tasks write to. Agents never edit each other's folders. They meet in three places only: `main` (through pull requests), the client contract package (owned by CX-4), and the handoff notes in `docs/delivery/handoffs/`.

Atlas is the CTO and automatically owns intake, P0-P3 priorities, development sequencing, qualified-agent assignment and per-task model/reasoning selection under [AGENTS.md](../../AGENTS.md) and [the CTO charter](cto.md). The eight-agent ceiling replaces the earlier four-worker capacity. Scoped assignments may temporarily cross lanes only when the CTO records exclusive paths in both lane files; the lane's ownership contract still applies. A task being assigned, a session ending, independent QA accepting a PR and integrated product acceptance are distinct events.

**Independence:**
- No Codex lane waits for Claude.
- Claude's lane, mobile, reads only the contract published by CX-4. Until the real API exists, it builds against that contract's example fixtures.

## The lanes

| Lane | Tool | Owns | Plan tasks |
|---|---|---|---|
| **CX-1 Lead & Platform** | Codex | Workspace, CI, database, kernel, identity, resilience, sandbox runtime; the board and merge order | Plan 01 Tasks 1, 4, 5, 17, 18 |
| **CX-2 Orders** | Codex | Domain rules, makers and listings, stock, checkout, maker queue, pickup handoff | Plan 01 Tasks 2, 6, 7, 8, 9, 13 |
| **CX-3 Payments & Finance** | Codex | Payment provider and fake, ledger, payments, failures and retries, Stripe test mode, reconciliation, operations and approvals | Plan 01 Tasks 3, 10, 11, 12, 14, 15, 15b, 16 |
| **CX-4 Web & client contract** | Codex | Shared contract, EN/AR catalogs, presenter and basket, web app, staff console, browser tests, web Stripe | Plan 02 Tasks 1, 2, 3, 7, 8, 9, 10 (web) |
| **CX-5 Platform Runtime** | Codex / Work | Scoped sandbox setup scripts and bootstrap checks; no overlapping L1 API/CI edits | P0; later tasks assigned explicitly |
| **CL-1 Mobile & QA** | Claude | Expo app; independent QA of the server and web lanes; A01–A12 evidence | Plan 02 Tasks 4, 5, 6, 10 (mobile); acceptance register |

QA rule: an agent never QA-signs its own work. Lina may independently accept a routine PR for merge, with its exact head/base and evidence; that does not execute Claude or pass A01–A12. Formal integrated acceptance remains in CL-1's documented lane. CX-4 reviews CL-1's mobile pull requests, and the founders run the mobile device checklist.

## One-time setup (founders)

1. **Create a private GitHub repository** (for example `cook-portal`) and give Codex access to it in Codex settings. Claude can make the first commit with the spec, plans and these files on your go-ahead. You push it, signing in to GitHub yourself.
2. **Create one Codex environment** for the repository:
   - setup script: `bash scripts/codex-setup.sh`;
   - Node.js 24;
   - environment variables: `DATABASE_URL_TEST_ADMIN=postgres://sah:sah_local_only@localhost:5432/postgres` and `DATABASE_URL=postgres://sah:sah_local_only@localhost:5432/sah_dev`.

   Do not add any Stripe key to Codex.
3. **Fill in the board header** in `board.md`:
   - the named human engineering owner;
   - keep the recorded included-only budget and eight-agent engineering ceiling consistent with AGENTS.md; planned lanes are not a concurrency promise;
   - who provides Stripe test access, and when.
4. **Protect `main`** in GitHub:
   - pull requests only;
   - CI must pass;
   - one approval;
   - for PRs labelled `needs-human-signoff`, that approval must come from the human engineering owner.

## How a day runs

1. **Start a ticket.** Atlas accepts a concrete ticket, checks dependencies and capacity, and assigns an eligible developer a fresh bounded task using its lane prompt. Founders can still start a task directly. For example: *"You are CX-2. Do ticket O3 as described in AGENTS.md and docs/delivery/agents/CX-2-orders.md."* Each Codex task ends in one pull request.
2. **Integrate.** The integration coordinator may merge routine PRs after independent QA accepts their exact current head and base, required checks pass, and dependencies are merged. Use `docs/delivery/merge-policy.md` and a SHA-guarded merge. Human-signoff changes retain their separate approval. Only CX-1/the integration coordinator updates `board.md`; everyone else reports through their PR and handoff note.
3. **Review.** CL-1 reviews the server and web pull requests that touch stock, money or concurrency, and records QA evidence in `docs/delivery/qa/`.
4. **Decide.** Founders read the handoff notes (and the HQ), answer requests, and give human sign-off where required.

## Gates

| Gate | When | What opens |
|---|---|---|
| G0 | Day 1, first hours | The coordinator or a founder merges the independently accepted workspace skeleton (root `package.json`, workspaces, `tsconfig.base.json`). Every lane can branch from it |
| G1 | Day 1–2 | T01 merged: API package, database helpers and CI. Server lanes start their first database tickets |
| G2 | Day 2–3 | CX-4 publishes the contract v0 with fixtures. Mobile and web build screens against them |
| G3 | When Plan 01 Tasks 1–7 are merged | Checkout (O4) can start, with the R3 and R4 amendments |
| G4 | Day 12 | Founder demo: two buyers and the last tray; cancel at 4:59; a fresh order at 5:00 |
| G5 | Day 30 | Founder financial demo in Stripe test mode; QA evidence for A01–A12 |

## Files

| File | What it is |
|---|---|
| `docs/delivery/codex-walkthrough.md` | Step by step: connecting Codex, the environment, running a ticket, day 1 |
| `AGENTS.md` (repo root) | The rules every agent follows |
| `docs/delivery/cto.md` | Atlas CTO charter, technical acceptance, dispatch and execution limits |
| `docs/delivery/merge-policy.md` | Standing QA-gated merge delegation and its enforcement limits |
| `docs/delivery/board.md` | Every ticket, its owner, dependencies and status |
| `docs/delivery/agents/*.md` | One file per lane: owned paths, tickets in order, start prompts |
| `docs/delivery/handoffs/` | One note per ticket, written by its agent |
| `docs/delivery/qa/` | QA expectations and evidence per acceptance case (CL-1) |
| `scripts/codex-setup.sh`, `scripts/codex-start-db.sh` | Codex environment: PostgreSQL 16 with PostGIS |
