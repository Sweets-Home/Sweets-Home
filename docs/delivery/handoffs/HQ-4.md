# HQ-4 · Self-hosted HQ, phase 1: GitHub sign-in and API proxy

## Done
- New folder `tools/hq-site/`: a Cloudflare Worker (`src/worker.js`) with GitHub sign-in (`/auth/login`, `/auth/callback`, `/auth/me`, `/auth/logout`) and a forwarding proxy (`/api/*`) that acts as the signed-in founder.
- Access: only GitHub users with write, maintain or admin permission on `Sweets-Home/Sweets-Home` can sign in.
- Allow list (`src/allow.js`): issue read/create/edit, comments, labels, workflow listing, for this repository only. No merges, file contents, secrets or deletions.
- Sessions: AES-GCM sealed cookie (`src/session.js`), HttpOnly, Secure, 8 hours. The GitHub token is never readable by page code.
- Writes need the site's own origin plus an `x-hq` header. Request bodies are capped at 64 KB. The Worker refuses to run if a setting is missing.
- A minimal sign-in page (`public/index.html`), Cloudflare config (`wrangler.toml`) and founder setup steps (`README.md`).
- Plan reference: `docs/hq/self-hosted-hq-plan.md` (on PR #145).

## Tests run
- `cd tools/hq-site; npm test` (runs `node --test test/*.test.mjs`): 18 tests, 18 passed, 0 failed.
- Mutation check: making the allow list accept everything and skipping the sign-in state check made 3 tests fail. Both were restored, and all 18 pass again.
- Not run: a real deploy on Cloudflare or a real GitHub sign-in, because both need the founders' accounts and secrets. CI doesn't run these tests yet; `ci.yml` belongs to CX-1.

## Contract
None. This doesn't use `packages/contracts`.

## Requests to other lanes
- CX-1: optionally add `npm test --prefix tools/hq-site` to `ci.yml`.
- Nabil (security): independent review of `src/worker.js`, `src/allow.js` and `src/session.js` before it goes live.

## Known gaps
- Phase 2 (moving the HQ office and task board onto GitHub data) isn't started.
- No rate limiting of its own. GitHub's per-user limit of 5,000 requests an hour applies.
- Requires the founders to create the Cloudflare account and the GitHub App, and to set the secrets.

## Next ticket can start
Yes. Phase 2 can start once this is reviewed. Deploying needs the founders' setup steps in `tools/hq-site/README.md`.
