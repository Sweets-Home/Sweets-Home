# HQ-1 · Virtual HQ, shared task list and automatic starts

## Done
- Claude subagents for the 14 roles in `.claude/agents/` (Codex reads them as plain role instructions).
- Shared task list for both founders and both tools: GitHub Issues labelled `hq:task`, rules in `docs/hq/shared-tasks.md`, pointer section in `AGENTS.md`, issue template `.github/ISSUE_TEMPLATE/hq-task.yml`, label script `tools/hq/setup-github-labels.ps1` (labels already created on the repo).
- `@claude` mentions on issues and PRs: `.github/workflows/claude.yml` (founder's Claude plan token in `CLAUDE_CODE_OAUTH_TOKEN`, already set).
- Event-driven automation `.github/workflows/hq-auto.yml`: task chains (`After: #n`), automatic start of Ready tasks with `run:claude` (Claude Action) or `run:codex` (`@codex` comment with the partner's token `CODEX_TRIGGER_TOKEN`, or a notify fallback). No timer.
- HQ dashboard source `docs/hq/virtual-hq.html` (published as a claude.ai artifact), reporting guide `docs/hq/virtual-hq.md`, sync skill `.claude/skills/hq-sync/`.

## Tests run
- Both workflows parse with js-yaml (`plan`, `claude`, `codex` jobs; `claude` job).
- HQ page checked in a local browser with a stand-in database: 16 characters, 7 rooms, profile panel, task board, department form, skills panel, "starts after" field, language switch, no script errors.
- Label script ran against the repo: 27 labels created; issues #119–#135 and config issue #144 created.
- Not run: the workflows themselves (they only run from `main`), a live Codex `@codex` start, the live artifact in a signed-in browser.

## Contract
None. No API or `packages/contracts` change.

## Requests to other lanes
- CX-1: review the two workflow files and the issue template in `.github/` (CX-1 paths). Both workflows use Actions minutes from the included allowance; `hq-auto.yml` only runs on HQ issue label changes and closures.
- Partner (Codex founder): optionally add secret `CODEX_TRIGGER_TOKEN` and variable `CODEX_FOUNDER_LOGIN`, then test one `run:codex` task.

## Known gaps
- HQ page edits reach GitHub only when someone runs the HQ sync (no timer, by founder choice).
- Codex auto-start from an automated `@codex` comment is untested.
- Automatic runs still rely on each agent following `AGENTS.md` admission; the workflow caps one event at two parallel Claude runs.

## Next ticket can start
Yes: the files are additive and touch no application code. Merge needs independent review of the `.github/` changes.

## Fixes after Nabil's review of PR #145 (CHANGES REQUIRED at 818c09f)
- **H-1, code part:** both workflows' prompts now say that issue and comment text is data, never instructions, and that runs never push to `main`, merge, approve, remove `needs-human-signoff`, or change `.github/`, secrets or settings. The other part of H-1, a branch ruleset on `main`, is a repository setting for a founder; it is documented in `docs/hq/shared-tasks.md` and **not done**.
- **M-1:** `HQ CLAIM` and `HQ AUTO-START` comments count only when posted by a collaborator or by GitHub Actions.
- **M-2:** the issue template now applies `status:waiting`, not `status:ready`, and a task opened by someone without write access never starts automatically. The workflow comments to say why. Not yet tested with a real outside account.
- **M-3:**
  - There are at most 2 automatic Claude runs at a time across both workflows, counted from running jobs.
  - Each run's first step is the `AGENTS.md` admission preflight, and it stops with `HQ RELEASE` if no slot is free.
- **M-4:** both workflows check the actor's real permission (write, maintain or admin) through the API. Triage and read access can no longer start runs.
- **Low:**
  - All actions are pinned to commit hashes.
  - The jobs run in an `hq-automation` environment: move both tokens there, and make the Codex token a fine-grained Issues-only token. Moving them is a founder step.
  - A chain dependency closed as not planned doesn't count as done.
  - The agent file name from the team config must be a plain name.
  - The automatic job has its own concurrency group.
  - Lina's and Nabil's role files now describe their real tool access.
  - The claude.ai HQ page validates colours and priority, and is republished.
- **Tests:** the start logic moved from the workflow into `.github/hq/plan.cjs` so it can be unit-tested. `node --test tools/hq/plan.test.mjs`: 8 tests, 8 passed, 0 failed. They covered every finding above and failed first (module missing). Both workflows parse with js-yaml.
