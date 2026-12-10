# Sweets＠Home HQ in VR (throwaway prototype)

This is a walk-through version of the Virtual HQ office that runs in a headset browser (Meta Quest Browser first) and in a desktop browser. It answers one question: can a founder walk around the company as their own character and inspect what each agent is doing? It is **not** a product feature, it is not on the delivery board, and it changes nothing in the app.

A claude.ai artifact cannot enter immersive VR because it runs in a sandboxed frame, so this is a separate plain web page.

## Run it

You need Node 24, which the repository already uses. There is nothing to install.

```powershell
node tools/hq-vr/serve.mjs
```

Open <http://localhost:8080/> in a desktop browser.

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
- **Furnished like a startup.** Desk pods with dual monitors showing code, dashboards and designs, and office chairs. Also whiteboards, a wall TV with the live task board, server racks, bookshelves, filing cabinets and plants. The founders' office has two executive desks and a meeting table. The break room has a kitchen (sink, coffee machine, fridge), a lounge with sofas and a TV, a dining table with pendant lights, and a water cooler. Everything is built in code; no 3D files or images are downloaded.
- **People with bodies that move.** Everyone is a jointed human figure with a face, hairstyle, clothes and skin tone, set per person in the `look` field of `office.json`. Legs and arms swing when they walk; they sit and type at desks, hold a mug at the kitchen counter, and gesture while chatting. AI agents wear a glowing blue ID lanyard; founders wear a gold pin.
- **Seating rules match the dashboard.** An agent with a task in Ready, In progress or In review types at their own desk. Everyone else is in the break room, and every 12–37 seconds one of them gets up and walks to another free spot, around furniture and through doors.
- **Walls and furniture are solid.** You cannot walk through walls, desks, sofas, counters or plants; you slide along them instead. Clicking the floor makes you walk there along a route through the doors. The third-person camera moves in front of a wall instead of looking through it. In the headset, the stick is blocked the same way and teleport only lands on free floor. Walking through a wall in real life with a room-scale headset cannot be stopped by the page.
- **Founder avatar.** In **My avatar** you choose which founder you are, the name tag, body shape, clothes and their colour, skin tone, hairstyle, hair colour and beard. These settings are kept in this browser's `localStorage` only. The other founder sits at their own desk, marked "not connected".
- **Inspect.** Click or point at anyone to see their role in English and Arabic, department, model, agent file, description and assigned tasks, open work first. In the headset the card floats in front of you.
- **Read-only tasks.** Tasks come from `tasks.json`, a hand export of the HQ `tasks` collection. To refresh it, replace the file and reload. The page writes nothing anywhere.

**Checked on 10 Dec 2026 in the desktop browser:** no console messages; walls and desks stop walking; click-to-walk routes passed only through free floor and went through the doors; idle agents walked between spots with moving legs; agents sit and type at desks; room jumps, the inspect card and the help-card toggle work. `nav.test.mjs` and `logic.test.mjs` pass. **Not checked:** an actual VR session on a headset, hand tracking, and frame rate on a Quest. The office draws about 60 merged meshes plus the people, which should suit a Quest 2 or 3, but that is untested.

**About "real humans".** The people are made from shapes in code, so they look like tidy 3D characters, not photo-realistic people. Lifelike people need professionally made rigged character files (glTF) from a third-party library or a paid service. Adding them means choosing a source with a licence that allows company use, downloading the files into this folder, and loading them in place of `humans.js`. That needs a founder decision on the source and any cost.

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
| **Lifelike people** | Swap the code-built figures for rigged glTF characters with walk, sit and type animations. The researched options are in `CHARACTER-OPTIONS.md` (recommended: Microsoft Rocketbox, MIT licence). | Free libraries with permissive licences exist, as do paid character services. Pick a source and check its licence for company use before anything is downloaded. |
| Polish | Controller models, an Arabic interface toggle, people stepping aside for each other, and copying three.js into the folder instead of loading it from the jsDelivr CDN (version 0.170.0, pinned in `index.html`). | None. |

## Files

| File | Purpose |
|---|---|
| `index.html` | Page, desktop overlay and avatar settings form |
| `main.js` | Scene, lighting, people's behaviour, desktop and headset controls, inspect card |
| `world.js` | The building, rooms, doors and furniture; fills the walking grid and lists seats and break-room spots |
| `humans.js` | Jointed human figures and their walk, sit, type, mug and talk animations |
| `textures.js` | Floor, screen, whiteboard, logo, sign and skyline textures drawn in code |
| `nav.js` | Walking grid: collision, sliding along walls and A* routes through doors (tested) |
| `logic.js` | Pure rules for seating, room layout, desk pods, task order and data checks (tested) |
| `logic.test.mjs`, `nav.test.mjs` | `node --test` checks for the rules, the walking grid and the two data files |
| `office.json` | Rooms and members (mirror of HQ `members`) |
| `tasks.json` | Read-only task export (mirror of HQ `tasks`) |
| `serve.mjs` | Dependency-free static server, `--lan` and `--port=` options |
| `package.json` | Marks the folder as ES modules; not a workspace, no dependencies |

The data is synthetic roles and planning titles only. It holds no keys, personal data or real founder names.
