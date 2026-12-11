# HQ-7 · Rasid, the report-only monitor

## Done
- **Role file:** `.claude/agents/rasid-monitor.md` (Rasid, راصد, Operations Watch, model sonnet). Tools are Read, Grep, Glob, WebFetch, and read-only Sentry and Vercel connector tools. There is no shell and no Write or Edit tool, so Rasid can't change anything (in line with Nabil's tool-limit finding on #145). It returns an `HQ REPORT` block that the running session posts on the pinned `hq:monitor` issue, @-mentioning the founders when the status is `alert`.
- **What it watches:** the live app (Sentry, Vercel), GitHub and CI, and the AI team and HQ board, including reminders for stale findings. Stripe test-mode payments are skipped by founder decision until Stripe is connected read-only.
- **Guide:** `docs/hq/monitoring.md` covers how to run it, what it checks, tool names on other accounts, and the optional schedule with its cost. No schedule was created.
- **Live data changed:**
  - Team config issue #144 gained the Operations Watch department (`ow`) and Rasid. The HQ site's config parser still reads it.
  - Labels `agent:rasid` and `hq:monitor` were created.
- **Repository:** the labels script and Atlas's team list now include Rasid.

## Tests run
- The updated #144 body parses with the HQ site's `parseConfig`: readable, 17 members, Rasid in `ow`.
- Not run: an actual Rasid run, which needs the Sentry and Vercel connectors and the pinned monitor issue.

## Contract
None.

## Requests to other lanes
None. The founders create the pinned "HQ monitor" issue (label `hq:monitor`) before the first run, or the first running session creates it.

## Known gaps
- Stripe isn't watched.
- The Sentry and Vercel tool names belong to one founder's account.
- GitHub reads are unauthenticated: public data only, 60 requests an hour.
- The 3D office has no Operations Watch room yet, so Rasid stands in Engineering there.

## Next ticket can start
Yes. Stacked on PR #145 (branch `worktree-virtual-hq`).
