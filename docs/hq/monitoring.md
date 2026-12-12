# Rasid, the HQ monitor

Rasid (`.claude/agents/rasid-monitor.md`, department Operations Watch) checks the health of the live app, GitHub and CI, and the AI team, then reports. **Report-only:** it never fixes anything, opens tasks, starts runs, comments or changes settings. A founder or another agent acts on what it reports.

## Run it

In Claude Code in this repository, say:

> Gather the GitHub data for Rasid with the read-only commands in docs/hq/monitoring.md, use the rasid-monitor agent to check the HQ, then post its HQ REPORT on the pinned "HQ monitor" issue.

The session:

1. Gathers GitHub data with these read-only commands and passes their output to Rasid in its prompt (Rasid has no shell or web tool):
   ```
   gh pr list -R Sweets-Home/Sweets-Home --state open --json number,title,labels,updatedAt,statusCheckRollup,url
   gh run list -R Sweets-Home/Sweets-Home --limit 30 --json workflowName,status,conclusion,createdAt,url
   gh run list -R Sweets-Home/Sweets-Home --branch main --limit 5 --json workflowName,conclusion,url
   gh issue list -R Sweets-Home/Sweets-Home --label hq:task --state open --json number,title,labels,updatedAt,url
   gh issue list -R Sweets-Home/Sweets-Home --label hq:finding --state open --json number,labels,createdAt,url
   ```
   For `status:in-progress` tasks, also `gh issue view <n> -R Sweets-Home/Sweets-Home --json comments` to see whether an `HQ REPORT` followed the claim.
2. Runs Rasid as a subagent.
3. Posts Rasid's `HQ REPORT` block **inside a fenced code block** as a comment on the open issue labelled `hq:monitor` (create it once, pinned, titled "HQ monitor"), so nothing in it renders as a link or mention. When the status is `alert`, the session adds a line outside the block that @-mentions both founders, so GitHub notifies them by email and on the phone app.

Monitor reports stay on that issue: the HQ Sessions page shows only reports posted on `hq:task` issues.

**The repository is public, so the monitor issue is public.** Reports therefore carry only short descriptions in Rasid's own words, counts and links: never quoted log lines, error messages, stack traces or issue text, and never personal data. Details stay behind the Sentry and Vercel links, which need a login. Before posting, the session checks the block for anything copied from a log or any address other than `github.com/Sweets-Home`, `sentry.io` and `vercel.com`, and removes it.

Rasid has no shell, web or file-writing tools, so it cannot change anything or send data anywhere itself. The posting is done by the session that ran it. **Run Rasid only as a subagent.** An `hq:task` issue labelled `agent:rasid` is never started automatically (`.github/hq/plan.cjs` refuses it and says why), because an automatic run is a full session with write access.

## What it checks

| Area | Checks | Source |
|---|---|---|
| Live app | New or rising Sentry issues in the last 24 hours; failed Vercel deployments; runtime errors; the site not answering | Sentry and Vercel connectors (read-only tools) |
| GitHub and CI | Failing checks on `main` and on open PRs; PRs idle 3+ days; PRs labelled `needs-human-signoff` waiting for a founder; failed or long-running `hq-auto` and `claude` workflow runs | `gh` output gathered by the running session (step 1 above) |
| AI team and HQ | `status:in-progress` tasks with no `HQ REPORT` for 24+ hours; `HQ AUTO-START` or `HQ CLAIM` with no later report; more running agents than the `AGENTS.md` limit; chains whose `After:` points at a missing or not-planned task; `hq:finding` issues still proposed after 7+ days (a reminder only) | GitHub issues and comments, from the same `gh` output |
| Payments (Stripe test mode) | **Not watched yet.** Needs a founder to connect Stripe with a read-only restricted key; no agent handles keys | — |

## Tool access and other accounts

The Sentry and Vercel tool names in the role file come from one founder's Claude account connectors. Another founder's Claude account has different connector IDs; update the `tools:` line (or run Rasid from the account that has them). Without those connectors, Rasid reports that it could not read the live app instead of guessing.

## Scheduling later (not set up)

Nothing runs on a timer. If you want regular checks later, two options:

- **Claude desktop scheduled task** on a founder's PC (for example every morning). Runs only while that PC is on.
- **Cloud scheduled task** (`/schedule` in Claude Code). Runs with the PC off.

Cost: every check is a full Claude run on that founder's Claude plan, whether or not anything is wrong; a daily check is about 30 runs a month, an hourly one about 720. A run also counts toward the `AGENTS.md` agent limit while it works. Start with once a day.
