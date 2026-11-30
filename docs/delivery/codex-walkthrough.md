# Starting the four Codex agents: step by step

For the founders. Codex runs in the browser at **chatgpt.com/codex**. Button names may differ slightly as Codex changes; the steps stay the same.

## Part 1 · One-time setup (about 15 minutes)

### 1. Connect GitHub

1. Open **chatgpt.com/codex** and sign in with the ChatGPT account that has Codex.
2. Choose **Connect GitHub**. GitHub asks where to install the **ChatGPT Codex Connector** app.
3. Choose the **Sweets-Home** organisation, then **Only select repositories → Sweets-Home**. An organisation owner can install the app; an eligible repository admin may also install it subject to GitHub's organisation policies, otherwise request owner approval.

### 2. Create the environment

In Codex: **Settings → Environments → Create environment**.

| Field | Value |
|---|---|
| Repository | `Sweets-Home/Sweets-Home` |
| Name | `sweets-home` |
| Container image | the default (universal) image |
| Node.js version (if offered) | 24 |
| Setup script | `bash scripts/codex-setup.sh` |
| Environment variables | `DATABASE_URL_TEST_ADMIN` = `postgres://sah:sah_local_only@localhost:5432/postgres` and `DATABASE_URL` = `postgres://sah:sah_local_only@localhost:5432/sah_dev` |
| Secrets | **none** (never add a Stripe key) |
| Agent internet access | **On**, limited to the **common dependencies** allow-list, so agents can install npm packages |

Save. If Codex offers to test the setup script, run it once: the log should end with `codex-setup: PostgreSQL 16 + PostGIS ready` and a Node `v24` line. If it fails, copy the log to Claude.

### 3. Protect `main` on GitHub

In the repository: **Settings → Branches → Add branch protection rule** (or a ruleset) for `main`:
- require a pull request before merging, with 1 approval;
- require status checks to pass (add the `ci` check once ticket L1 has created it);
- block force pushes.

### 4. Fill in the board header

In `docs/delivery/board.md`, fill in:
- the human engineering owner;
- the agent spend cap;
- who provides Stripe test access, and when.

You can edit it on GitHub directly (pencil icon → commit to `main` before protection is on, or through a pull request afterwards).

## Part 2 · Running a ticket (repeat for every ticket)

1. On chatgpt.com/codex, start a **new task**. Pick environment **sweets-home** and branch **main**.
2. Paste the ticket's one-line prompt from its lane file (`docs/delivery/agents/`), and press **Code** (not **Ask**).
3. Codex works for a while, then shows a summary, the changed files and the test output. Check three things:
   - it stayed in its lane's folders;
   - the tests it was asked to write exist and pass;
   - it added `docs/delivery/handoffs/<ticket>.md`.
4. Press **Create pull request**. The title must start with the ticket ID, for example `[L0]`.
5. The integration coordinator may merge routine work after independent QA accepts the exact current head/base and required checks/dependencies pass. See `docs/delivery/merge-policy.md`. A pull request requiring `needs-human-signoff` waits for the named engineering owner; GitHub protections are respected.
6. If Codex gets stuck or a fix fails twice, don't keep retrying. Read its handoff note, then ask Claude or your partner.

Each lane is one task at a time; its next ticket starts after required predecessors merge. CX-5 may work on explicitly separate paths without conflicting with CX-1. Atlas automatically assigns qualified agents and supported per-task model/reasoning under AGENTS.md: at most eight active engineering agents including coordination/review, subject to lower runtime limits, using only included weekly allowance and available resets. No extra purchases or paid fallback are authorized; planned lanes are not all running automatically.

## Part 3 · Day 1, in this order

| When | Start this Codex task | Prompt |
|---|---|---|
| First | **CX-1 · L0** | "You are CX-1. Do ticket L0 (workspace skeleton) as described in AGENTS.md and docs/delivery/agents/CX-1-lead-platform.md. Keep it small so the other lanes can branch from it today." |
| At the same time | **CX-3 · F0** (reading only) | "You are CX-3. Before ticket F1, read P01 Tasks 3, 10 and 11, AGENTS.md and docs/delivery/agents/CX-3-payments-finance.md, and write your questions and risks in docs/delivery/handoffs/F0-questions.md. Change nothing else." |
| After L0 is merged | **CX-1 · L1** (T01) | "You are CX-1. Do ticket L1 (T01). Follow P01 Task 1 and its R4 kickoff criteria exactly. The automatic database sweep stays off. Prove the six race cases on PostgreSQL 16." |
| After L0 is merged | **CX-2 · O1** | "You are CX-2. Do ticket O1 (money, allocation, pricing, roles, calendar) in packages/domain. Hand off the package's exports for CX-4." |
| After L0 is merged | **CX-4 · W2** | "You are CX-4. Do ticket W2 (EN/AR catalogs, formatting, bidi isolation)." |

**Day 2 and later:**
- after L1 and O1 are merged: **CX-3 · F1**;
- after O1 is merged: **CX-4 · W1** (contract and fixtures);
- then each lane continues down its own table in `docs/delivery/agents/`.

Claude (CL-1) works in the Claude desktop app at the same time and needs nothing from Codex until W1's fixtures are published.

## What to send Claude

- A failing setup-script log.
- A pull request you'd like checked before merging. Claude reviews server and web pull requests that touch stock, money or concurrency (ticket Q2).
- A handoff note with a question for another lane.
