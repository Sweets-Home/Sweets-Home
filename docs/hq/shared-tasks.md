# Shared task list for Claude and Codex

Both founders and both AI tools use one task list: **GitHub Issues labelled `hq:task`** in `Sweets-Home/Sweets-Home`. The HQ dashboard mirrors it (see `docs/hq/virtual-hq.md`). These rules apply to every run, Claude or Codex, started from either founder's account. `AGENTS.md` still governs capacity, admission, exclusive paths, tests, QA and human sign-off.

## Labels

| Meaning | Label |
|---|---|
| On the HQ board | `hq:task` |
| Column | `status:waiting`, `status:ready`, `status:in-progress`, `status:in-review`, then closed with `status:merged` or `status:verified` |
| Role | exactly one `agent:<id>`: atlas, rami, noor, maya, omar, kareem, zain, lina, nabil, salma, yara, hadi, reem, sami |
| Tool | `run:claude` or `run:codex` |
| Priority | `priority:P0` … `priority:P3` |

A role's instructions are in `.claude/agents/<file>.md` (for example `agent:lina` → `.claude/agents/lina-qa.md`). Claude loads them as subagents. **Codex: read that file and act as that role** for the whole task.

## Add a task

- GitHub web or phone app: New issue → **HQ task** template, then add the labels.
- Claude or Codex: "create an HQ task: …". The agent opens the issue with the labels above.
- HQ dashboard: add a card. The next HQ sync creates the issue.

## Start a run

| Who | How |
|---|---|
| Claude, from the Claude app | "Work on GitHub task #12." |
| Claude, from GitHub (either founder) | Comment `@claude work on this task` on the issue. Needs the one-time setup in `.github/workflows/claude.yml`. |
| Codex (either founder's Codex) | In Codex, choose the repository and say "Work on GitHub task #12." |

Several tasks can run in parallel from both sides. They never share a task or files because of the claim rule below and the exclusive paths in each lane file. The total number of running agents, Claude and Codex together, stays within the limit in `AGENTS.md`, counted in the shared admission record (`docs/delivery/dispatch-admission.md`).

## Claim before any work

1. Read the issue, its labels and comments. Continue only if it has `status:ready` (or a founder told this run to take it). If another run's `HQ CLAIM` has no later `HQ RELEASE`, stop.
2. For engineering work, obtain the shared admission slot required by `AGENTS.md`. If capacity is full, leave the task `status:ready` and stop.
3. Comment:
   ```
   HQ CLAIM
   agent: <id>
   runner: claude | codex
   session: <session or run id>
   branch: <branch you will use>
   ```
   and change `status:ready` to `status:in-progress`.
4. Re-read the comments. If an earlier `HQ CLAIM` from another run exists without an `HQ RELEASE`, the earlier claim wins: comment `HQ RELEASE` with the reason, release your admission slot and stop.

If your tool cannot comment on or label issues (for example a Codex cloud task without GitHub write access), the founder who starts the run does step 3 by hand on GitHub, and the run puts its `HQ REPORT` in the pull request body.

## While working

- One task, one branch, one pull request. The PR body contains `Closes #<issue>` and the `HQ REPORT` block.
- Stay inside the role's paths. Test first. Hand-off note per `AGENTS.md` rule 7.
- The run that wrote a change never reviews it. Review and QA runs (`agent:lina`, `agent:nabil`) are separate tasks or separate runs.

## Report and release

When you finish, stop or get blocked, comment:

```
HQ REPORT
agent: <id>
task: <issue number or ticket code>
status: running | done | blocked | failed
session: <session or run id>
summary: <what changed and what is left>
outputs: <branch, PR, files>
evidence: <tests and checks run, with results>
```

Then set the label: `status:in-review` when a PR is open, `status:waiting` if blocked (say on what), or back to `status:ready` with an `HQ RELEASE` comment if you stopped without results. Release your admission slot as `AGENTS.md` describes. Only independent QA sets `status:verified`.

Never put keys, tokens, secrets, pickup codes or personal data in an issue, comment or PR.
