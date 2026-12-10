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
| `W A S D` or arrows: walk (`Shift` to run) | Trigger at the floor: teleport there |
| Drag: look around · `Q`/`E`: turn | Left stick: walk · right stick: snap-turn 30° |
| Click the floor: jump there | Trigger at a person: card with role and tasks |
| Click a person: role and tasks | Trigger at the sky: close the card |
| `1`–`7` or the room buttons: go to a room | Pinch with hand tracking works like the trigger (not tested) |
| `V`: first or third person · `Esc`: close | |

Run the logic checks with:

```powershell
node --test tools/hq-vr/logic.test.mjs
```

## Open it on a headset

WebXR only starts on a secure page (`https://` or `localhost`), so a plain `http://192.168.x.x` address shows the office but greys out **Enter VR**. Each option below costs nothing:

1. **USB cable (recommended for the first try).** Turn on developer mode on the Quest (this needs a free Meta developer account) and connect it to this PC. Then run `adb reverse tcp:8080 tcp:8080`. `adb` comes with the Android platform tools that the mobile build already uses. In Quest Browser, open `http://localhost:8080/` and press **Enter VR**.
2. **Same Wi-Fi.** Run `node tools/hq-vr/serve.mjs --lan`, which prints the PC's network address. In Quest Browser, open `chrome://flags`, find *Insecure origins treated as secure*, add that address, and restart the browser. Anyone on the same Wi-Fi can open the page while the server runs, so use this only on a home network.
3. **Local HTTPS.** Create a certificate for the PC with a tool such as mkcert and install it on the headset. This takes more setup and is not scripted here.

A hosted address the founders choose is the alternative. It is a hosting decision (see below), because the page shows the team roster and internal task titles.

## What works

- **Office.** The office has the same seven rooms and layout grid as the HQ dashboard: Engineering, Security & Compliance, Product & Design, Marketing & Ops, Research & Learning, Founders and Break room. The rooms and people come from `office.json`, which mirrors the HQ `members` collection (fields in `docs/hq/virtual-hq.md`).
- **Seating rules match the dashboard.** Founders stand in the Founders room. An agent with a task in Ready, In progress or In review sits at a desk in their department. Everyone else waits in the break room.
- **Founder avatar.** The founder is a human figure with legs, hair, skin tone and a gold founder badge. The AI agents are floating robots with a visor and antenna in their department colour. In **My avatar** you choose which founder you are, the name tag, the shirt and hair colour and the skin tone. These settings are kept in this browser's `localStorage` and nowhere else. The other founder stands in the Founders room as a static figure marked "not connected".
- **Inspect.** On desktop a side card shows the person's role in English and Arabic, department, model, agent file, description and every assigned task, with open work first. In the headset the same content appears as a card floating in front of you.
- **Read-only tasks.** Tasks come from `tasks.json`, a hand export of the HQ `tasks` collection made on 10 Dec 2026. To refresh it, replace the file and reload. The page writes nothing anywhere.
- **Moving.** Teleport, smooth walking, snap turn and room jumps.

**Checked:** on 10 Dec 2026 the page loaded in the desktop browser with no console messages. Room jumps, WASD walking, click-to-jump, inspect, avatar settings and the headset card image were checked, and `logic.test.mjs` passed 5 of 5. **Not checked:** an actual VR session on a headset and hand tracking. No headset was available, so the first Quest run is the real test of the VR controls.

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
| Polish | Keep the camera out of walls, show controller models, add an Arabic interface toggle, and copy three.js into the folder instead of loading it from the jsDelivr CDN (version 0.170.0, pinned in `index.html`). | None. |

## Files

| File | Purpose |
|---|---|
| `index.html` | Page, desktop overlay and avatar settings form |
| `main.js` | Three.js scene, avatars, desktop and headset controls, inspect card |
| `logic.js` | Pure rules for seating, room layout, task order and data checks (tested) |
| `logic.test.mjs` | `node --test` checks for `logic.js` and the two data files |
| `office.json` | Rooms and members (mirror of HQ `members`) |
| `tasks.json` | Read-only task export (mirror of HQ `tasks`) |
| `serve.mjs` | Dependency-free static server, `--lan` and `--port=` options |
| `package.json` | Marks the folder as ES modules; not a workspace, no dependencies |

The data is synthetic roles and planning titles only. It holds no keys, personal data or real founder names.
