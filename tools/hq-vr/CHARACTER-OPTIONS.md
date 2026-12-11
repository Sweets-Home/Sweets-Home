# Lifelike people for the VR office: options (researched 10 Dec 2026)

**Decision, 10 Dec 2026:** the founder chose Microsoft Rocketbox. It is now in use through `fetch-models.mjs` and `rocketbox.js`; see the README. The comparison below is kept for the record.

The prototype's people were built from shapes in code (`humans.js`). Lifelike people need ready-made rigged 3D characters. All four candidates are free of charge, but every one needs some setup work.

| Option | Looks | Licence | Formats and animation | Work and risk |
|---|---|---|---|---|
| **Microsoft Rocketbox** (recommended) | Most realistic: 115 professionally made people, adults in everyday and work clothes, with face blendshapes | MIT: company use, changes and redistribution allowed with the licence notice | FBX with textures. The full archive is over 5 GB, so pick about 16 people. No walk or sit clips confirmed in the base library | Convert to glTF (Blender, free) or test three.js's FBX loader. Add walk, sit and type clips (Rocketbox's MoveBox toolbox, or retargeted CC0 clips). Polygon count, and so Quest frame rate, not yet known |
| **Quaternius** (Universal Base Characters, Universal Animation Library) | Clean but stylised low-poly, not lifelike | CC0: no conditions | glTF; 45 free animations (120+ in the source edition) including walking and sitting | Fastest to add and light on a Quest, but it will not look real |
| **MakeHuman** | Realistic bodies and faces you design per person | Exports are CC0 when made with the official unmodified app's export. Community add-on assets have their own licences, and some need credit | FBX/glTF with a skeleton but no motion | Most manual work: build each person, then add animations from another source |
| **Adobe Mixamo** | Realistic-ish characters and a very large free animation library | Free with an Adobe account. Use inside projects is allowed, but **redistributing the raw files is not**, and a web page serves its model files to every visitor | FBX, auto-rigging | Needs a reading of Adobe's Mixamo Additional Terms before use. Probably acceptable only for a private local demo |

**Not available:** Ready Player Me, the usual web-avatar service, shut down its public creator and APIs on 31 January 2026 after Netflix bought it.

**Paid routes** (character creator software, avatar-from-photo services) are possible but were not priced. They would need founder approval under `AGENTS.md`.

## Recommended next step

Use **Rocketbox people with MIT-safe animation clips**:

1. A founder approves downloading about 16 Rocketbox avatars from `github.com/microsoft/Microsoft-Rocketbox` into `tools/hq-vr/models/`, with its MIT licence file.
2. Convert them to compressed `.glb` and check that a Quest stays smooth with 16 of them on screen. If it doesn't, use their lower-detail versions or fewer people in view.
3. Add walk, sit, type and idle clips. Rocketbox uses one shared skeleton, so one set of clips fits everyone. Then replace `createPerson()` with a loader. The collision, paths, seating and wandering code stays as it is.

Sources: [Microsoft Rocketbox repository](https://github.com/microsoft/Microsoft-Rocketbox) · [Rocketbox library paper](https://microsoft.com/en-us/research/?p=693264) · [HeadBox face blendshapes](https://www.microsoft.com/en-us/research/?p=843265) · [Quaternius Universal Animation Library](https://quaternius.com/packs/universalanimationlibrary.html) · [Quaternius Universal Base Characters](https://quaternius.com/packs/universalbasecharacters.html) · [MakeHuman: can I sell models](https://static.makehumancommunity.org/oldsite/faq/can_i_sell_models_created_with_makehuman.html) · [MakeHuman 2020 licence change](https://static.makehumancommunity.org/oldsite/faq/what_changed_regarding_the_license_in_2020.html) · [Mixamo licensing FAQ (Adobe community)](https://community.adobe.com/t5/mixamo-discussions/mixamo-faq-licensing-royalties-ownership-eula-and-tos/td-p/13234775) · [Ready Player Me shutdown (TechCrunch)](https://techcrunch.com/2025/12/19/netflix-acquires-gaming-avatar-maker-ready-player-me/)
