# HQ-7 · Rasid, the report-only monitor

## Done
- **Role file:** `.claude/agents/rasid-monitor.md` (Rasid, راصد, Operations Watch, model sonnet). Tools are Read, Grep, Glob, and read-only Sentry and Vercel connector tools. There is no shell, no web tool and no Write or Edit tool, so Rasid can't change anything or send data anywhere (in line with Nabil's tool-limit finding on #145). The running session gathers GitHub data with fixed read-only `gh` commands and passes it in. Rasid returns an `HQ REPORT` block that the running session posts, inside a fenced code block, on the pinned `hq:monitor` issue, @-mentioning the founders outside the block when the status is `alert`.
- **What it watches:** the live app (Sentry, Vercel), GitHub and CI, and the AI team and HQ board, including reminders for stale findings. Stripe test-mode payments are skipped by founder decision until Stripe is connected read-only.
- **Guide:** `docs/hq/monitoring.md` covers how to run it, what it checks, tool names on other accounts, and the optional schedule with its cost. No schedule was created.
- **Live data changed:**
  - Team config issue #144 gained the Operations Watch department (`ow`) and Rasid. The HQ site's config parser still reads it.
  - Labels `agent:rasid` and `hq:monitor` were created.
- **Repository:** the labels script and Atlas's team list now include Rasid.
- **Review fixes (Nabil, PR #153):**
  - M-1: the monitor issue is public, so reports carry only Rasid's own short descriptions, counts and links: no quoted log, error or issue text and no personal data. The posting session checks this before posting.
  - M-2: WebFetch removed; GitHub data comes from the running session's read-only `gh` commands (listed in `docs/hq/monitoring.md`).
  - M-3: `.github/hq/plan.cjs` refuses automatic starts for report-only roles (`rasid`) and comments why; new test in `tools/hq/plan.test.mjs`.
  - L-1: links only to `github.com/Sweets-Home`, `sentry.io` and `vercel.com`; no mentions in Rasid's text; the report is posted in a fenced block.

## Tests run
- The updated #144 body parses with the HQ site's `parseConfig`: readable, 17 members, Rasid in `ow`.
- `node --test tools/hq/plan.test.mjs`: the new report-only test failed first (1 of 9 failing), then 9/9 passed after the `plan.cjs` change.
- Not run: an actual Rasid run, which needs the Sentry and Vercel connectors and the pinned monitor issue.

## Contract
None.

## Requests to other lanes
None. The founders create the pinned "HQ monitor" issue (label `hq:monitor`) before the first run, or the first running session creates it.

## Known gaps
- Stripe isn't watched.
- The Sentry and Vercel tool names belong to one founder's account.
- GitHub data depends on the running session having `gh` signed in (read-only commands only).
- The 3D office has no Operations Watch room yet, so Rasid stands in Engineering there.

## Next ticket can start
Yes. #145 is merged; this PR now targets `main` (merge with Squash). The fixes were written by the Nabil reviewer session at the founder's request, so a different reviewer must accept them.
