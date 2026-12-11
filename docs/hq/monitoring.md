# Rasid, the HQ monitor

Rasid (`.claude/agents/rasid-monitor.md`, department Operations Watch) checks the health of the live app, GitHub and CI, and the AI team, then reports. **Report-only:** it never fixes anything, opens tasks, starts runs, comments or changes settings. A founder or another agent acts on what it reports.

## Run it

In Claude Code in this repository, say:

> Use the rasid-monitor agent to check the HQ, then post its HQ REPORT on the pinned "HQ monitor" issue.

The session runs Rasid, then posts Rasid's `HQ REPORT` block as a comment on the open issue labelled `hq:monitor` (create it once, pinned, titled "HQ monitor"). When the report's status is `alert`, the comment @-mentions both founders, so GitHub notifies them by email and on the phone app. Monitor reports stay on that issue: the HQ Sessions page shows only reports posted on `hq:task` issues.

Rasid has no shell or file-writing tools, so it cannot change anything itself. The posting is done by the session that ran it.

## What it checks

| Area | Checks | Source |
|---|---|---|
| Live app | New or rising Sentry issues in the last 24 hours; failed Vercel deployments; runtime errors; the site not answering | Sentry and Vercel connectors (read-only tools) |
| GitHub and CI | Failing checks on `main` and on open PRs; PRs idle 3+ days; PRs labelled `needs-human-signoff` waiting for a founder; failed or long-running `hq-auto` and `claude` workflow runs | Public GitHub API (unauthenticated, 60 requests an hour) |
| AI team and HQ | `status:in-progress` tasks with no `HQ REPORT` for 24+ hours; `HQ AUTO-START` or `HQ CLAIM` with no later report; more running agents than the `AGENTS.md` limit; chains whose `After:` points at a missing or not-planned task; `hq:finding` issues still proposed after 7+ days (a reminder only) | GitHub issues and comments |
| Payments (Stripe test mode) | **Not watched yet.** Needs a founder to connect Stripe with a read-only restricted key; no agent handles keys | — |

## Tool access and other accounts

The Sentry and Vercel tool names in the role file come from one founder's Claude account connectors. Another founder's Claude account has different connector IDs; update the `tools:` line (or run Rasid from the account that has them). Without those connectors, Rasid reports that it could not read the live app instead of guessing.

## Scheduling later (not set up)

Nothing runs on a timer. If you want regular checks later, two options:

- **Claude desktop scheduled task** on a founder's PC (for example every morning). Runs only while that PC is on.
- **Cloud scheduled task** (`/schedule` in Claude Code). Runs with the PC off.

Cost: every check is a full Claude run on that founder's Claude plan, whether or not anything is wrong; a daily check is about 30 runs a month, an hourly one about 720. A run also counts toward the `AGENTS.md` agent limit while it works. Start with once a day.
