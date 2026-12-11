# HQ-VR handoff: WebXR prototype of the virtual office

Founder-requested prototype, not a delivery-board ticket. Everything is in `tools/hq-vr/`; no product code, contract, migration or shared file is changed.

## Done

- A walk-through 3D office for a headset browser (Meta Quest first) and desktop browsers. It is plain WebXR with Three.js 0.170.0 from a pinned CDN and has no build step.
- The seven HQ rooms are furnished like a real office: glass rooms with doors, desk pods with dual monitors, a kitchen, a lounge, reception, plants and a city view.
- Lifelike people come from the Microsoft Rocketbox library (MIT), with motion-captured walk, desk, sit, drink and talk clips. `fetch-models.mjs` downloads them at a pinned commit and shrinks the textures, and git ignores `models/`. If the models are missing, the page falls back to the code-built figures in `humans.js`.
- Walls and furniture block movement. Clicking the floor walks you along an A* route through the doors, and idle agents wander the break room.
- Founder avatar with a character picker (settings in `localStorage` only). Pointing at a person shows their role and tasks from a read-only `tasks.json` export.
- README covers headset access and the next steps, each with its hosting and cost decision for the founders. `CHARACTER-OPTIONS.md` records the choice of character source.

## Tests run

```
node --test tools/hq-vr/logic.test.mjs tools/hq-vr/nav.test.mjs
ℹ pass 12
ℹ fail 0
```

In the desktop browser on 10 Dec 2026, the console was clean once loaded. Walls and desks stopped walking, click-to-walk routes stayed on free floor and went through doors, seated people had their hips on the seat, and the character picker and inspect card worked.

**Not run:** a real VR session on a headset, hand tracking, and Quest load time and frame rate.

## Contract

None. The page reads only its own `office.json` and `tasks.json` and writes nothing.

## Requests to other lanes

None.

## Known gaps

- Not tested on a headset.
- About 10 s for people to appear on a desktop. A Quest may be slower: the animation files are large, and each person is about 20,000 triangles.
- No multiplayer presence, voice, GitHub write-back or human employee accounts. These are listed in the README with their hosting and cost decisions.

## Next ticket can start

Yes. Nothing depends on this prototype. The next step is a founder trying it on a Quest, then deciding hosting.
