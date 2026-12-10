# HQ-5 · Self-hosted HQ, phase 2: the full HQ on GitHub data

## Done
- **Review finding M-1 fixed:** every response now carries a strict Content-Security-Policy (`script-src 'self'`, `frame-ancestors 'none'`, `object-src 'none'`, `base-uri 'none'`, `connect-src 'self'`), plus `nosniff`, `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer` (`withSecurityHeaders` in `src/worker.js`).
- **Allow list:** adds read-only `GET /repos/{repo}/issues/comments`, the repository comment feed used for session reports. Comments still can't be edited or deleted.
- **The full HQ** (office map, task board, sessions, learning, connect, departments, skills and resources) now runs on the site as `public/index.html` plus `public/app.js`, with no inline scripts. It reads and writes GitHub through the Worker:
  - tasks are `hq:task` issues (labels for column, agent, runner and priority; an `After: #n` line for chains);
  - findings are `hq:finding` issues (`finding:accepted` and `finding:rejected` labels);
  - people, departments, skills and resources are the JSON in the pinned `hq:config` issue (#144);
  - session reports are `HQ REPORT` and `HQ AUTO-START` comments;
  - the Connect page shows whether `hq-auto.yml` and `claude.yml` are present.
- **Edits are minimal:** a label-only change sends only labels. "Delete" closes the issue as not planned. A Ready task whose `After:` tasks are still open is saved as Waiting.
- **Data copied from the claude.ai HQ:** the full team and departments were written into #144, and the 3 findings became issues #147–#149. Finding labels were created.
- **Deployed:** https://sah-hq.sah-hq-site.workers.dev (version `7df993bf`).

## Tests run
- `cd tools/hq-site; npm test`: 23 tests, 23 passed, 0 failed, including new header tests for static pages, API, auth and redirects, and the comment-feed rule.
- **Local browser run against a stand-in GitHub** that recorded every write, checking reads and writes:
  - Reads: 16 people, tasks in the right columns, a chain line, reports, findings, the Connect cards.
  - Each write was the expected GitHub call, with `x-hq` set:
    - runner change sends `PATCH` labels only;
    - new chained task sends `POST` with the `After:` line;
    - accepting a finding changes its labels;
    - a department edit sends `PATCH` #144, keeping all 16 people;
    - a report becomes a `POST` comment;
    - delete closes the issue as not planned;
    - a Ready task with open dependencies is saved as `status:waiting`.
- **Live:** `/`, `/app.js` and `/auth/me` all return the security headers; `/auth/me` returns 401 when signed out.
- **Not run:** an automated end-to-end test with a real GitHub sign-in, which needs founder credentials. A founder signing in on the live site is the check.

## Contract
None.

## Requests to other lanes
- CX-1: add `npm test --prefix tools/hq-site` to `ci.yml`.
- Nabil: review the phase-2 changes (headers, the comment-feed rule, and `public/app.js` writes).

## Known gaps
- The page refreshes from GitHub every minute; there are no instant pushes between the two founders.
- At most 300 tasks and findings, and 100 recent comments, are read at a time.
- The claude.ai HQ artifact still exists but is no longer updated; retire it or leave it read-only (founder decision).

## Next ticket can start
Yes. Phase 3 can start: the remaining polish and retiring the claude.ai HQ. This branch is stacked on PR #146.
