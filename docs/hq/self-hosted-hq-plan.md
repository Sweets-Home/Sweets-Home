# Plan: a self-hosted HQ that uses GitHub as its database

**Status:** proposal for the two founders to decide. Nothing in it is built.

## The decision in one paragraph

Move the HQ from a claude.ai page to a small website of our own. The site keeps no database: every task, report, department and skill lives in GitHub, in the `Sweets-Home/Sweets-Home` repository. When a founder sets a task to Ready with a runner on the HQ, the site updates the GitHub issue straight away. The existing workflow (`hq-auto.yml`) then starts Claude or Codex within about a minute, with no "sync the HQ" and no typing in either tool. Recommended host: **Cloudflare Pages plus one Cloudflare Worker, on the free plan**. Expected running cost **$0 a month**, plus an optional domain at about $10 a year.

## What changes for us

| Today (claude.ai HQ) | Self-hosted HQ |
|---|---|
| HQ edits reach GitHub only when someone runs "sync the HQ" | Edits go to GitHub immediately |
| Two copies of the tasks (HQ database and GitHub) that can drift apart | One copy: GitHub |
| The partner needs a Claude account to open it | Both founders sign in with their GitHub accounts; a Claude account isn't needed |
| Only a Claude session can write reports into it | Claude and Codex both report as issue comments, and the HQ shows them |
| Adding a person means sharing on claude.ai | Adding a person means adding them to the GitHub repository; the HQ lets them in automatically |

What stays the same: the office map, task board, sessions, learning and connect pages, departments, skills and resources, chains, the `@claude` and `hq-auto` workflows, the claim rules in `docs/hq/shared-tasks.md`, and every `AGENTS.md` rule (capacity, admission, human sign-off).

## How it works

```
Founder's browser ──► HQ site (Cloudflare Pages, static)
                          │  sign in with GitHub
                          ▼
                     HQ Worker (Cloudflare) ──► GitHub API, as the signed-in founder
                                                   │  labels, comments, issues
                                                   ▼
                                    hq-auto.yml / claude.yml (GitHub Actions)
                                         │                     │
                                    Claude run            "@codex" comment ──► Codex run
```

- **The site** is today's HQ page code, changed to read and write GitHub instead of the claude.ai database. It refreshes every 30–60 seconds, so both founders see each other's changes.
- **The Worker** is about 200 lines of code. It does three jobs:
  - handles "Sign in with GitHub";
  - keeps each founder's GitHub token in an encrypted, short-lived cookie, so the token never reaches page code;
  - passes the page's requests to GitHub, but only the few kinds of call the HQ needs, and only for this repository.
- **Runs start from your own actions.** The Worker changes labels as the signed-in founder, and GitHub starts workflows for changes made by people. Changes made by GitHub's own bot token would not start them. That's why the site acts with each founder's own sign-in.

## Where each kind of data lives

| HQ data | Where it lives on GitHub |
|---|---|
| Tasks, column, assignee, runner, priority, chains | Issues labelled `hq:task`, with labels as today, and an `After: #n` line in the description |
| Session reports | `HQ REPORT` comments on the task issues (Claude and Codex already write these) |
| Research findings | Issues labelled `hq:finding`, with accepted/rejected labels |
| People, departments, skills, resources, room layout | The JSON block in the pinned "HQ team config" issue (#144) |
| Connect page status | Read live: whether the workflows exist, the secrets are set, and when each tool last reported |

## Sign-in and access

- Founders create one **GitHub App** for the HQ. It's a short form on GitHub, and agents never see its keys.
- Only people with **write access to the repository** can sign in. Everyone else gets "no access". To add a person, give them write access on GitHub; to remove them, take it away.
- Each change is made as the signed-in person, so GitHub's history shows who moved what.
- The app's secret and the cookie key are typed into Cloudflare's secret settings by a founder, never put in the repository or a chat.

## Hosting options and costs

| Option | Monthly cost | Notes |
|---|---|---|
| **Cloudflare Pages + Worker (recommended)** | **$0** | The free plan allows 100,000 Worker requests a day, and static files don't count toward that. Two founders refreshing every 30 seconds use roughly 6,000 a day. Its main limit, 10 ms of computing per request, is fine because the Worker only forwards requests. I found no rule against business use, unlike Vercel's free plan, but confirm in Cloudflare's terms when signing up. |
| Vercel Pro | about $20 per member a month (check the current price) | Vercel's free Hobby plan is for personal, non-commercial use only, so a company HQ needs Pro. |
| Our own small server | about $5–10 a month | More to maintain (updates, uptime) for no gain at this size. |

Other costs, unchanged from today:
- Each automatic Claude run uses the founder's Claude plan plus GitHub Actions minutes.
- Each Codex run uses the partner's ChatGPT plan.
- The HQ site adds no Actions minutes.
- A custom domain such as `hq.example.com` is optional, at about $10 a year. The free `*.pages.dev` address works without it.

`AGENTS.md` forbids agents from buying services. Choosing a host and any paid plan is the founders' decision, and a founder creates the account.

## Build plan

| Phase | What | Rough effort | Done when |
|---|---|---|---|
| 1 | Worker: GitHub sign-in, access check, forwarding to GitHub | 1 session | A founder signs in, and a non-collaborator is refused |
| 2 | Port the HQ page to read and write GitHub (tasks, reports, team config) | 1–2 sessions | Moving a card changes the issue's labels on GitHub immediately, and the auto-start workflow fires |
| 3 | Findings, Connect page and departments on GitHub data, plus a one-time copy of today's HQ data | 1 session | Every page from the claude.ai HQ works on the new site |
| 4 | Tests and review: sign-in, access, forwarding, data mapping; independent security review by Nabil | 1 session | Tests pass, review accepted, PR merged with `needs-human-signoff` approval |

The code would live in a new folder, `tools/hq-site/`, deployed with Cloudflare's free GitHub integration, which builds it on merge to `main` without using Actions minutes. The claude.ai HQ can stay as a read-only view or be retired.

## Risks and limits

- **GitHub's rate limit** is 5,000 requests an hour per signed-in person. Refreshing every 30 seconds uses about 120 per open tab, which is well inside it.
- **Starting Codex** still depends on the one live test of the automated `@codex` comment. If it doesn't work, Codex tasks notify the partner instead.
- **Security:** the Worker can change the repository on a founder's behalf. Keep the list of allowed GitHub calls short, cookies encrypted and short-lived, and the Worker's code reviewed before it goes live.
- **Headset version:** the WebXR office from PR #143 can use the same Worker for sign-in and data later, so the 3D office and the HQ show the same tasks.

## Decisions for the founders

1. **Host:** Cloudflare free (recommended), Vercel Pro, or your own server.
2. **Address:** the free `*.pages.dev` address, or a custom domain.
3. **Old HQ:** keep the claude.ai HQ as a read-only view, or retire it after the move.
4. **Accounts:** who creates the GitHub App and the hosting account.
