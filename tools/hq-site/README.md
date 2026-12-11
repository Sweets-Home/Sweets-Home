# Self-hosted Sweets@Home HQ (phase 1)

A Cloudflare Worker that signs founders in with GitHub and forwards a short list of GitHub API calls for `Sweets-Home/Sweets-Home`, acting as the signed-in person. Phase 1 serves a small sign-in page. Phase 2 moves the HQ office and task board onto it. Plan and costs: `docs/hq/self-hosted-hq-plan.md`.

## What it allows

- **Who can sign in:** only GitHub users with write, maintain or admin access to the repository. Everyone else is refused.
- **What it can do on GitHub:** read and create issues, edit an issue (title, body, state, labels), read and add comments, add and remove labels, list labels, and list workflows. It can't merge, read files, touch secrets or delete issues (`src/allow.js`).
- **Protections:**
  - The founder's GitHub token is kept only inside an encrypted cookie, which page code can't read. Sessions last 8 hours.
  - Every change must come from the HQ page itself, checked by the page's origin plus an `x-hq` header.
  - Request bodies are capped at 64 KB.

## Tests

```powershell
cd tools/hq-site; npm test
```

Uses Node 24's built-in test runner and Web Crypto; nothing to install.

## One-time setup (founders only; agents never see these values)

1. **Cloudflare account.** Done: Free plan, connected.
2. **Deploy the Worker.** Deploy from a founder's PC with `npm run deploy` in `tools/hq-site`: it does a clean install from the lockfile, runs the tests, then `wrangler deploy`. The address is **`https://sah-hq.sah-hq-site.workers.dev`**. To deploy automatically on every merge instead, connect the repository in Workers & Pages → the `sah-hq` Worker → Settings → Builds, with root directory `tools/hq-site`.
3. **GitHub App.** In GitHub, go to Settings → Developer settings → GitHub Apps → New GitHub App (under the Sweets-Home organisation):
   - Homepage URL: the Worker address.
   - Callback URL: the Worker address followed by `/auth/callback`.
   - Turn on "Expire user authorization tokens"; leave the webhook off.
   - Repository permissions: Issues set to Read and write, Metadata set to Read, Actions set to Read. No other permissions.
   - Install it on only the `Sweets-Home` repository.
   - Generate a client secret.
4. **Worker settings.** In Cloudflare, under the Worker's Settings → Variables and Secrets:
   - Variables: `GITHUB_CLIENT_ID` (from the GitHub App) and `SITE_ORIGIN` (the Worker address, with no trailing slash).
   - Secrets: `GITHUB_CLIENT_SECRET`, and `SESSION_KEY`. Make the session key with this command and keep it private:
     ```powershell
     node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
     ```
   - `SITE_ORIGIN` is `https://sah-hq.sah-hq-site.workers.dev`. `wrangler.toml` sets `keep_vars = true`, so later deploys keep these dashboard values.
5. **Check it.** Open the address and sign in. It should say "Signed in as … N open HQ tasks on GitHub." A GitHub account without write access should be refused.

Cost: $0 on Cloudflare's Free plan, which allows 100,000 Worker requests a day and serves static files free. Changes the HQ makes are made as the signed-in founder, so GitHub still starts the `hq-auto` workflow from them.
