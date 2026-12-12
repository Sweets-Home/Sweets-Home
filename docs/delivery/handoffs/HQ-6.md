# HQ-6 · 3D office on the self-hosted HQ

## Done
- **The 3D office is on the site.** The walkable office from PR #143 (`tools/hq-vr`, at that PR's head) now runs at `/office3d/`, linked from the HQ sidebar ("Walk the 3D office"), with a link back to the dashboard.
- **Live data.** It loads people and tasks from GitHub instead of sample files (`public/office3d/live.js`):
  - Tasks come from `hq:task` issues, using the same column rules as the board.
  - People come from the pinned `hq:config` issue. Everyone keeps their 3D look and Rocketbox body from `office.json`; anyone new gets a default body.
  - If you're signed out, the page sends you to sign in.
- **No outside scripts.** three.js 0.170.0 (MIT) and the 9 add-on files the office uses are now on the site under `public/office3d/vendor/`. The import map, which loaded them from the jsDelivr CDN, is gone, because the site's security rules allow no outside scripts. The bare `three` imports were rewritten to relative paths.
- **Security header change.** The CSP's `img-src` now allows `blob:`, which the model loader uses for textures.
- **Lifelike people** (Microsoft Rocketbox, MIT, 87 MB) are served from `public/office3d/models/`, with `LICENSE-Rocketbox.md`. They're kept out of git; `node tools/hq-site/fetch-models.mjs` downloads them into place.
- **Deployed:** https://sah-hq.sah-hq-site.workers.dev/office3d/ (version `5100af9f`).

## Tests run
- `cd tools/hq-site; npm test`: 26 tests, 26 passed. 3 are new tests for the data mapping. They were written after the code and passed on the first run.
- **Local browser run with the real security headers** against a stand-in GitHub:
  - The office and a lifelike person rendered, with no new console errors.
  - It requested the team config and the `hq:task` issues.
- **Live check:** the page, scripts, three.js, the models manifest and the licence all return 200 with the security headers.
- **Not run:**
  - a signed-in check on the live site;
  - a real headset session;
  - a frame-rate test on a Quest.

## Contract
None.

## Requests to other lanes
- **Nabil:** review `public/office3d/live.js` and the vendored libraries.
- **Whoever owns PR #143:** that PR can now close, or stay as the local-only prototype.

## Known gaps
- The 3D office loads data once per visit. Reload it to see changes.
- Departments with no 3D room (custom ones) are placed in the Engineering room for now.
- The page and the models are public static files. The team and task data still need sign-in.

## Next ticket can start
Yes.
