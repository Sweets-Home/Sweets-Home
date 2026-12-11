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

### Fixes after Nabil's review (CHANGES REQUIRED on f8d7407)
The rules live in `public/hq-lib.js`, with tests in `test/hqlib.test.mjs`. `app.js` now loads as a module.
- **M-A:** session reports count only when a repository owner, member or collaborator, or our automation (`github-actions[bot]`, `claude[bot]`), posted them on an `hq:task` issue. Each report shows who posted it.
- **M-B:** a missing or unreadable `hq:config` JSON block is never written over. The page warns, saving people or departments is refused, and the status shows "Not saved". Text before and after the block is kept on save.
- **M-C:** editing a description replaces only the "What to do" section, or the text before the first `---`, together with the `After:` line. Every other part of the issue is kept, and nothing is cut to 1,200 characters.
- **L-A:** skin and hair colours from the config must be `#rrggbb`.
- **L-B:** priority labels are limited to `P0`–`P3` before they become a CSS class.
- **L-C:** labels are read fresh from GitHub, then only the ones that change are added or removed. Labels the HQ doesn't manage, such as `needs-human-signoff`, are never removed. Open/closed state changes are sent only when the state actually changes.
- **Nit:** filling text into messages no longer expands `$` patterns from data.
- **Not changed (low, carried from #146):** L-D (self-host Google Fonts), and L-2 through L-6.

## Tests run
- `cd tools/hq-site; npm test` after the review fixes: 32 tests, 32 passed, 0 failed. The new rule tests failed first because the module was missing, then passed.
- Browser run of the fixes against a stand-in GitHub:
  - A forged `HQ REPORT` from a non-collaborator is hidden, and the real one shows "posted by".
  - Changing a task's runner sent only `POST labels ["run:claude"]`, and `needs-human-signoff` stayed.
  - Editing the description of a template issue kept "Done when" and the files section.
  - A department save kept the notes after the config block.
  - With a broken config, saving a new department made no write and showed the warning.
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

### Remaining low findings fixed (second round)
- **L-D:** the two fonts (Baloo Bhaijaan 2 and IBM Plex Sans Arabic, SIL OFL 1.1, licences included) are now served from `public/fonts/`. The CSP drops Google: `style-src 'self' 'unsafe-inline'` and `font-src 'self'`. In the browser all three font weights loaded, with no errors.
- **Merged from #146:**
  - **L-2:** sign-out also revokes the GitHub token.
  - **L-3:** a crash, or GitHub being unreachable, gives a plain 500 or 502 JSON answer that carries the security headers.
  - **L-4:** proxy answers are always `application/json; charset=utf-8`.
  - **L-5:** the 64 KB limit counts bytes.
  - **L-6:** `npm run deploy` does `npm ci`, runs the tests, then deploys.
- `npm test`: 39 tests, 39 passed, 0 failed.

### Nabil's third-round lows fixed
- **N-1:** findings manage their own `finding:` labels, so moving a finding between Accepted, Rejected and Proposed adds and removes the right label.
- **N-2:** backticks in team text are written as `\u0060` inside the JSON block, so text like ```` ```bash``` ```` can't break the config.
- **N-3:** a description edit reads the issue fresh from GitHub right before replacing that section, so a recent edit made on GitHub is kept.
- `npm test`: 41 tests, 41 passed. The N-1 and N-2 tests failed first, then passed. Browser checks against a stand-in GitHub:
  - Accept then reject leaves only `finding:rejected`.
  - A GitHub edit made after the page loaded survived a description edit on the HQ.
