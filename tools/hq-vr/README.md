# Sweets＠Home HQ in VR (throwaway prototype)

This is a walk-through version of the Virtual HQ office that runs in a headset browser (Meta Quest Browser first) and in a desktop browser. It answers one question: can a founder walk around the company as their own character and inspect what each agent is doing? It is **not** a product feature, it is not on the delivery board, and it changes nothing in the app.

A claude.ai artifact cannot enter immersive VR because it runs in a sandboxed frame, so this is a separate plain web page.

## Run it

You need Node 24, which the repository already uses. There is nothing to install.

First, once per machine, download the lifelike people. This fetches about 700 MB from Microsoft's Rocketbox repository on GitHub (MIT licence, pinned to one commit) and keeps about 90 MB in `tools/hq-vr/models/`, which git ignores:

```powershell
node tools/hq-vr/fetch-models.mjs
```

Then start the page:

```powershell
node tools/hq-vr/serve.mjs
```

Open <http://localhost:8080/> in a desktop browser. The office appears at once; the people appear after about 10 seconds on a desktop, and faster on later visits because the browser caches the models. Without the download, the page falls back to the code-built figures.

| Desktop | Headset (Quest controllers) |
|---|---|
| `W A S D` or arrows: walk (`Shift` to run) | Trigger at the floor: teleport there (free floor only) |
| Drag: look around · `Q`/`E`: turn | Left stick: walk · right stick: snap-turn 30° |
| Click the floor: walk there around walls | Trigger at a person: card with role and tasks |
| Click a person: role and tasks | Trigger at the sky: close the card |
| `1`–`7` or the room buttons: go to a room | Pinch with hand tracking works like the trigger (not tested) |
| `V`: first or third person · `Esc`: close · **Hide**: fold the help card | |

Run the logic checks with:

```powershell
node --test tools/hq-vr/logic.test.mjs tools/hq-vr/nav.test.mjs
```

## Open it on a headset

WebXR only starts on a secure page (`https://` or `localhost`), so a plain `http://192.168.x.x` address shows the office but greys out **Enter VR**. Each option below costs nothing:

1. **USB cable (recommended for the first try).** Turn on developer mode on the Quest (this needs a free Meta developer account) and connect it to this PC. Then run `adb reverse tcp:8080 tcp:8080`. `adb` comes with the Android platform tools that the mobile build already uses. In Quest Browser, open `http://localhost:8080/` and press **Enter VR**.
2. **Same Wi-Fi.** Run `node tools/hq-vr/serve.mjs --lan`, which prints the PC's network address. In Quest Browser, open `chrome://flags`, find *Insecure origins treated as secure*, add that address, and restart the browser. Anyone on the same Wi-Fi can open the page while the server runs, so use this only on a home network.
3. **Local HTTPS.** Create a certificate for the PC with a tool such as mkcert and install it on the headset. This takes more setup and is not scripted here.

A hosted address the founders choose is the alternative. It is a hosting decision (see below), because the page shows the team roster and internal task titles.

## What works

- **A real office layout.** The building has outside walls with windows and a city view, a ceiling with light panels, a reception area with the company logo, and polished concrete corridors. The seven rooms come from `office.json` and keep the HQ dashboard's layout grid. Most rooms have glass walls with a frosted band, aluminium frames and open sliding doors; Security & Compliance has solid walls. Each room has a sign above its door in English and Arabic.
- **Furnished like a startup.** Desk pods with dual monitors showing code, dashboards and designs, and office chairs. Also whiteboards, a wall TV with the live task board, server racks, bookshelves, filing cabinets and plants. The founders' office has two executive desks and a meeting table. The break room has a kitchen (sink, coffee machine, fridge), a lounge with sofas and a TV, a dining table with pendant lights, and a water cooler. The building and furniture are built in code; only the people come from downloaded files.
- **Lifelike people.** Everyone is a professionally made, motion-captured person from Microsoft's Rocketbox library: 17 people, 11 in business clothes and 6 in everyday clothes, including a woman in a hijab and abaya. Each team member's character is the `avatar` field in `office.json`. They walk with a real walk cycle along their route, sit and work at desks, sit on the sofa and chairs, drink at the kitchen counter, and gesture while chatting. AI agents wear a glowing blue ID card and have a faint blue ring at their feet; founders wear a gold pin. If the models are not downloaded, the code-built figures from `humans.js` stand in.
- **Seating rules match the dashboard.** An agent with a task in Ready, In progress or In review types at their own desk. Everyone else is in the break room, and every 12–37 seconds one of them gets up and walks to another free spot, around furniture and through doors.
- **Walls and furniture are solid.** You cannot walk through walls, desks, sofas, counters or plants; you slide along them instead. Clicking the floor makes you walk there along a route through the doors. The third-person camera moves in front of a wall instead of looking through it. In the headset, the stick is blocked the same way and teleport only lands on free floor. Walking through a wall in real life with a room-scale headset cannot be stopped by the page.
- **Founder avatar.** In **My avatar** you choose which founder you are, your name tag and your character from the 17 people. With the code-built fallback you choose body shape, clothes, skin tone, hairstyle and beard instead. These settings are kept in this browser's `localStorage` only. The other founder sits at their own desk, marked "not connected".
- **Inspect.** Click or point at anyone to see their role in English and Arabic, department, model, agent file, description and assigned tasks, open work first. In the headset the card floats in front of you.
- **Read-only tasks.** Tasks come from `tasks.json`, a hand export of the HQ `tasks` collection. To refresh it, replace the file and reload. The page writes nothing anywhere.

**Checked on 10 Dec 2026 in the desktop browser:** no console messages once loaded; walls and desks stop walking; click-to-walk routes passed only through free floor and went through the doors; Rocketbox people walk with their walk cycle, sit on chairs and the sofa with their hips on the seat, and work at desks; the character picker swaps your body; room jumps, the inspect card and the help-card toggle work. `nav.test.mjs` and `logic.test.mjs` pass. **Not checked:** an actual VR session on a headset, hand tracking, and frame rate or load time on a Quest. Each person is about 20,000 triangles, so 17 of them plus the office is a fair load for a Quest 2. If it stutters, the next step is lower-detail faces (`--head=512`) or fewer people drawn at full detail.

**Licence for the people.** The Rocketbox avatars and animations are © Microsoft under the MIT licence, which allows company use, changes and redistribution as long as the licence notice stays with them. `fetch-models.mjs` saves it as `models/LICENSE-Rocketbox.md`. If the page is hosted with the models, include that file. The choice between sources is recorded in `CHARACTER-OPTIONS.md`.

## Not built yet: next steps and the decisions they need

None of these is approved work. Each one needs a founder decision first, and anything that costs money needs founder approval under `AGENTS.md`. Prices change, so check each provider's current pricing page before deciding.

| Next step | What it takes | Hosting and cost decision for the founders |
|---|---|---|
| **Host it at a fixed address** | Any static HTTPS host (the page is four files and a CDN import), with a sign-in in front of it because it shows internal task titles. | Free options exist, but each has a catch. Cloudflare Pages with Cloudflare Access (Zero Trust) has a free tier for small teams. GitHub Pages is public on free plans, and private-repository Pages need a paid GitHub plan. Vercel's free Hobby plan is for non-commercial use only. Or keep it local (options 1 and 2 above) at no cost. |
| **Live tasks instead of `tasks.json`** | Have the `hq-sync` step also write `tasks.json`, or let the page read GitHub issues labelled `hq:task` with a founder's own fine-grained read-only token. The token would be entered when the page opens, held in memory only, and never put in the repo. | No cost. The decision is whether task data may leave GitHub for the chosen host. |
| **GitHub write-back** (move a card, comment, assign from VR) | GitHub API calls with a founder-entered token that has write scope, plus a confirmation step in VR. | No cost. It grants write permission, so it needs Nabil's security review and human sign-off (AGENTS.md rule 6). |
| **Multiplayer presence** (both founders see each other move) | A small realtime relay (WebSocket) that passes positions and avatar settings, about 10 updates a second per person. | Self-hosted on a founder PC is free but works on the same network only. A hosted relay (Cloudflare Workers with Durable Objects, a small VM, or a managed realtime service) has free or low tiers with limits. Pick one before building. |
| **Voice** | Founder-to-founder voice over WebRTC, plus a TURN relay for networks that block direct calls. Voice *commands* to agents would need speech-to-text. Browser speech recognition is not reliable in Quest Browser, so this likely means a paid speech API. | TURN bandwidth and any speech API are paid at scale. Decide whether voice is needed at all. |
| **More human employees** | Each person gets a sign-in, an access level (view, assign or approve) and their own linked agent. `office.json` gains `kind: "employee"` and an access field. This needs a real identity provider rather than the name-tag picker. | An identity provider is needed (Cloudflare Access, GitHub sign-in or similar; free tiers exist for small teams). Access levels are permission changes, so they need human sign-off. Real people's data means a privacy review before anyone is added. |
| **Faster loading on a headset** | Convert the animation files to compact JSON once and let the people at the far end of the office use lower detail. | No cost. |
| Polish | Controller models, an Arabic interface toggle, people stepping aside for each other, and copying three.js into the folder instead of loading it from the jsDelivr CDN (version 0.170.0, pinned in `index.html`). | None. |

## Files

| File | Purpose |
|---|---|
| `index.html` | Page, desktop overlay and avatar settings form |
| `main.js` | Scene, lighting, people's behaviour, desktop and headset controls, inspect card |
| `world.js` | The building, rooms, doors and furniture; fills the walking grid and lists seats and break-room spots |
| `rocketbox.js` | Loads the Rocketbox people and animations, cleans the clips, seats hips on chairs and plays walk, desk, sit, drink and talk |
| `fetch-models.mjs` | Downloads the chosen people and clips from Rocketbox at a pinned commit and shrinks their textures to PNG (no dependencies) |
| `humans.js` | Code-built fallback figures, used when `models/` is missing |
| `textures.js` | Floor, screen, whiteboard, logo, sign and skyline textures drawn in code |
| `nav.js` | Walking grid: collision, sliding along walls and A* routes through doors (tested) |
| `logic.js` | Pure rules for seating, room layout, desk pods, task order and data checks (tested) |
| `logic.test.mjs`, `nav.test.mjs` | `node --test` checks for the rules, the walking grid and the two data files |
| `office.json` | Rooms and members (mirror of HQ `members`) |
| `tasks.json` | Read-only task export (mirror of HQ `tasks`) |
| `serve.mjs` | Dependency-free static server, `--lan` and `--port=` options |
| `package.json` | Marks the folder as ES modules; not a workspace, no dependencies |
| `.gitignore` | Keeps the downloaded `models/` folder out of git |

The data is synthetic roles and planning titles only. It holds no keys, personal data or real founder names.
