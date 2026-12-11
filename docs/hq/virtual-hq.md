# Sweets＠Home Virtual HQ

The Virtual HQ is a private Claude artifact that shows the team, the planning board, reports from real Claude Code sessions, research findings and what is connected.

- Dashboard: https://claude.ai/artifact/52ji8hPsNdifsqBErRSBv7
- Artifact slug (for database tools): `20a29e6e-ec4b-4075-bebf-9463663ab8b8`
- Page source: `docs/hq/virtual-hq.html` (republish with the claude-artifacts `publish_files` tool after editing)
- Team: one subagent per role in `.claude/agents/`

**Tasks live on GitHub.** The shared task list for both founders, Claude and Codex, is GitHub Issues labelled `hq:task` ([rules](shared-tasks.md)). The HQ board mirrors it: ask Claude to "sync the HQ" (the `hq-sync` skill), or run that on a schedule. Cards added or moved on the HQ are pushed to GitHub on the next sync.

**Automatic runs and chains.** A task that is Ready with runner Claude or Codex starts by itself on GitHub (`.github/workflows/hq-auto.yml`); a task with "Starts after #n" waits and starts when those close. There is no timer: nothing runs while idle, and an HQ edit starts work only after the next sync pushes it to GitHub. Skills and resources set on agents and departments reach both tools through the pinned "HQ team config" issue (#144). Details and costs: [shared-tasks.md](shared-tasks.md).

**Partner access.** The HQ page opens only for someone signed in to claude.ai; a free account is enough. The owner shares it from the page's Share menu on claude.ai, as Editor, with the partner's email. Without that, the partner uses the GitHub issues directly.

**Roles ≠ running sessions.** The office and the task board are planning tools. Moving a card or opening a profile starts nothing. A row appears on the Sessions page only when a real session reports. `AGENTS.md` still governs capacity, admission, paths, tests, QA and human sign-off.

## Assign work

1. Open the dashboard, click a person in the office, then **Assign task** to pick or create a task. It moves to Ready with that assignee.
2. Click **Copy assignment brief** and paste it into a Claude Code session in this repository. Or ask directly, for example: `Use the lina-qa agent to review PR 120 against its current head and base.`
3. The session runs the subagent named in the brief (`.claude/agents/<file>.md`), which reads `AGENTS.md`, its lane file and the board before it starts.

Independent work: QA (`lina-qa`) and security review (`nabil-security`) must run in a different session from the one that wrote the change.

## Report status (every session)

For a GitHub task, the report is an `HQ REPORT` comment on the issue (see [shared-tasks.md](shared-tasks.md)); the next sync copies it here. Codex runs always report this way. A Claude session may also write directly to the HQ as below.

When a session finishes, stops or gets blocked, it writes one report. A subagent ends its answer with this block, and the session that ran it writes the block to the HQ:

```
HQ REPORT
agent: <member id: atlas, rami, noor, maya, omar, kareem, zain, lina, nabil, salma, yara, hadi, reem or sami>
task: <ticket code, e.g. Q3-BR>
status: running | done | blocked | failed
session: <session or run id, if known>
summary: <one or two sentences: what changed and what is left>
outputs: <branch, PR, files>
evidence: <tests and checks run, with results>
```

Write it with the claude-artifacts MCP tool `db_write` (load it with ToolSearch `select:mcp__claude-artifacts__db_write` if deferred):

```json
{
  "slug": "20a29e6e-ec4b-4075-bebf-9463663ab8b8",
  "ops": [{
    "op": "set",
    "path": "reports/r-<ticket>-<yyyymmdd-hhmm>",
    "data": {
      "agent": "lina", "ticket": "Q3-BR", "status": "done",
      "session": "<id>", "at": "2026-12-10T14:05:00Z",
      "summary": "...", "outputs": "...", "evidence": "..."
    }
  }]
}
```

`at` is an ISO time in UTC. Use a new document id per report, or update the same id with `ifVersion` (from `db_get`) while a run is ongoing. Optionally also:

- move the task: `db_get` the task at `tasks/<id>`, then `set` it with the new `status` (`waiting`, `ready`, `progress`, `review`, `merged`, `verified`), passing `ifVersion`;
- link the session on the profile: `update` `members/<id>` with `{"session": "<id>"}`;
- add a research finding: `set` `findings/<id>` with `title`, `body`, `by`, `source`, `status: "proposed"`, `at`.

Never put keys, secrets, pickup codes or personal data in a report. Reports are visible to anyone who can open the artifact.

## Data model

| Collection | Fields |
|---|---|
| `members/<id>` | `skills`, `resources` (lists, added to the department's), `name`, `kind` (`agent` or `founder`), `dept` (`eng`, `pd`, `mo`, `rl`, `sc`, `fd`), `role_en`, `role_ar`, `desc`, `desc_ar`, `persona`, `agent` (file name without `.md`), `model`, `session`, `order` |
| `tasks/<id>` | `code`, `title`, `desc`, `priority` (`P0`–`P3`), `status`, `assignee` (member id), `runner` (`claude` or `codex`), `issue` (GitHub issue number), `after` (chain: issue numbers it waits for, as text like `#119, #120`), `dirty` (changed on the HQ since the last sync), `updatedAt` |
| `reports/<id>` | `agent`, `ticket`, `status`, `session`, `at`, `summary`, `outputs`, `evidence` |
| `findings/<id>` | `title`, `body`, `by`, `source`, `status` (`proposed`, `accepted`, `rejected`), `at` |
| `departments/<id>` | `en`, `ar`, `c` (room colour, `#rrggbb`), `x`, `y`, `w`, `h` (room on the office grid; new departments are placed automatically), `order`, `skills` (list), `resources` (list of `title | link or path`), `configDirty`. `fd` (founders) and `br` (break room) are special rooms |
| `meta/connect` | `runner`, `git`, `codex` (booleans shown on the Connect page), `lastSync` (ISO time of the last GitHub sync) |

People with no task in Ready, In progress or In review sit in the break room.

## Connect page

- **Always-on runner:** not set up. To add one, create a Claude desktop scheduled task or a cloud scheduled task (`/schedule`) whose prompt is: run as `atlas-cto`, read the board and HQ, assign the next ready task within capacity, and write an HQ report. Then mark it connected on the page.
- **Git, reviews and tests:** the repository is `Sweets-Home/Sweets-Home`. The `gh` CLI was not signed in on this PC when the HQ was set up; run `gh auth login`, and optionally install the Claude GitHub app for PR reviews, then mark it connected.
