// Lifelike people from the Microsoft Rocketbox library (MIT), downloaded by fetch-models.mjs.
// Returns figures with the same interface as humans.js: root, hit, headParts, setPose(), update().
import * as THREE from './vendor/three.module.js';
import { FBXLoader } from './vendor/addons/loaders/FBXLoader.js';
import * as SkeletonUtils from './vendor/addons/utils/SkeletonUtils.js';

const POSE_CLIP = { stand: 'idle', walk: 'walk', type: 'desk', sit: 'sit', mug: 'mug', talk: 'talk' };
const SEATED = new Set(['desk', 'sit']);
const SEAT_BACK = -0.06; // hips this far behind the seat point, in metres
const BLANK = (() => { const c = document.createElement('canvas'); c.width = c.height = 1; return c.toDataURL(); })();
const CM = 0.01;

/** Load the manifest, every listed person and both animation sets. Resolves to null when models are not downloaded. */
export async function loadRocketbox(base = 'models/') {
  let manifest;
  try {
    const r = await fetch(`${base}manifest.json`, { cache: 'no-store' });
    if (!r.ok) return null;
    manifest = await r.json();
  } catch { return null; }

  // TGA references inside the FBX point at the PNGs fetch-models.mjs wrote; normal and specular maps are skipped.
  const manager = new THREE.LoadingManager();
  manager.setURLModifier((u) => (/\.tga$/i.test(u) ? (/_(body|head|opacity)_color\.tga$/i.test(u) ? u.replace(/\.tga$/i, '.png') : BLANK) : u));
  manager.addHandler(/\.tga$/i, new THREE.TextureLoader(manager));
  const loader = new FBXLoader(manager);

  const sets = {};
  await Promise.all(['m', 'f'].map(async (g) => {
    sets[g] = {};
    await Promise.all(manifest.clips.map(async (name) => {
      const obj = await loader.loadAsync(`${base}anims/${g}_${name}.fbx`);
      sets[g][name] = cleanClip(obj.animations[0], name);
    }));
  }));

  const templates = new Map();
  await Promise.all(manifest.avatars.map(async (id) => {
    const obj = await loader.loadAsync(`${base}${id}/${id}.fbx`);
    for (const o of [...obj.children]) if (o.isLight) obj.remove(o); // each file carries its own scene light
    obj.traverse((o) => {
      if (!o.isMesh) return;
      o.frustumCulled = false; // bind-pose bounds are wrong once people sit
      const list = (Array.isArray(o.material) ? o.material : [o.material]).map((m) => {
        const isHair = /opacity/i.test(m.name);
        if (m.map) m.map.colorSpace = THREE.SRGBColorSpace;
        return new THREE.MeshStandardMaterial({
          name: m.name, map: m.map, roughness: /head/i.test(m.name) ? 0.55 : 0.82, metalness: 0,
          alphaTest: isHair ? 0.4 : 0, side: isHair ? THREE.DoubleSide : THREE.FrontSide,
        });
      });
      o.material = Array.isArray(o.material) ? list : list[0];
    });
    templates.set(id, obj);
  }));

  const pretty = (id) => id.replace(/_/g, ' ').replace(/(\d+)$/, '$1');
  return {
    avatars: manifest.avatars.map((id) => ({ id, label: pretty(id) })),
    has: (id) => templates.has(id),
    /** A new figure for avatar `id`. badge: 'ai' adds a glowing ID card and a floor ring; own: true gives private materials. */
    make(id, { badge = 'ai', own = false } = {}) {
      const tpl = templates.get(id) || templates.values().next().value;
      const set = sets[/female/i.test(id) ? 'f' : 'm'];
      return makePerson(tpl, set, badge, own);
    },
  };
}

/** Keep bone rotations and the hip position; remove scale, per-bone offsets and the walk's forward drift. */
function cleanClip(clip, name) {
  const tracks = [];
  let speed = 0, hipX = 0, hipZ = 0;
  for (const t of clip.tracks) {
    if (!t.name.startsWith('Bip01') || t.name.startsWith('Bip01_Footsteps') || t.name.endsWith('.scale')) continue; // skeleton only
    if (t.name.endsWith('.position') && t.name !== 'Bip01.position') continue;
    if (t.name === 'Bip01.position') {
      const v = t.values, n = v.length / 3, T = t.times[t.times.length - 1] - t.times[0] || 1;
      for (let i = 0; i < n; i++) { hipX += v[i * 3] / n; hipZ += v[i * 3 + 2] / n; } // where the hips sit relative to the feet origin
      for (const axis of [0, 2]) { // x and z are the floor plane
        const a = v[axis], b = v[(n - 1) * 3 + axis];
        if (name === 'walk' && axis === 2) speed = ((b - a) / T) * CM;
        for (let i = 0; i < n; i++) v[i * 3 + axis] -= a + (b - a) * ((t.times[i] - t.times[0]) / T);
      }
    }
    tracks.push(t);
  }
  const c = new THREE.AnimationClip(name, clip.duration, tracks);
  c.userData = { speed: speed || 1, hipX: hipX * CM, hipZ: hipZ * CM };
  return c;
}

const SHADOW_MAT = (() => {
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(64, 64, 4, 64, 64, 62);
  g.addColorStop(0, 'rgba(0,0,0,0.45)'); g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g; ctx.fillRect(0, 0, 128, 128);
  return new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(c), transparent: true, depthWrite: false });
})();

function makePerson(tpl, clips, badge, own) {
  const root = new THREE.Group();
  const body = SkeletonUtils.clone(tpl);
  body.scale.setScalar(CM);
  root.add(body);
  let headMats = [];
  body.traverse((o) => {
    if (!o.isMesh) return;
    if (own) o.material = (Array.isArray(o.material) ? o.material : [o.material]).map((m) => m.clone());
    for (const m of Array.isArray(o.material) ? o.material : [o.material]) if (/head|opacity/i.test(m.name)) headMats.push(m);
  });
  const shadow = new THREE.Mesh(new THREE.PlaneGeometry(0.9, 0.9), SHADOW_MAT);
  shadow.rotation.x = -Math.PI / 2; shadow.position.y = 0.012; root.add(shadow);

  // attach props in the bind pose so they follow the bones without guessing bone axes
  body.updateMatrixWorld(true);
  const bone = (n) => body.getObjectByName(n);
  const worldOf = (o) => o.getWorldPosition(new THREE.Vector3());
  if (badge === 'ai') {
    const chest = bone('Bip01_Spine2');
    if (chest) {
      const card = new THREE.Mesh(new THREE.BoxGeometry(0.055, 0.075, 0.006), new THREE.MeshStandardMaterial({ color: '#38d0ff', emissive: '#38d0ff', emissiveIntensity: 1.1 }));
      const p = worldOf(chest); card.position.set(p.x, p.y - 0.06, p.z + 0.14);
      root.add(card); chest.attach(card);
    }
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.33, 0.36, 48), new THREE.MeshBasicMaterial({ color: '#38d0ff', transparent: true, opacity: 0.35, side: THREE.DoubleSide, depthWrite: false }));
    ring.rotation.x = -Math.PI / 2; ring.position.y = 0.014; root.add(ring);
  } else {
    const chest = bone('Bip01_Spine2');
    if (chest) {
      const pin = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.008, 16), new THREE.MeshStandardMaterial({ color: '#e2b13c', metalness: 0.9, roughness: 0.25, emissive: '#5a3f00', emissiveIntensity: 0.4 }));
      pin.rotation.x = Math.PI / 2;
      const p = worldOf(chest); pin.position.set(p.x + 0.08, p.y + 0.02, p.z + 0.13);
      root.add(pin); chest.attach(pin);
    }
  }
  const hand = bone('Bip01_R_Hand');
  const mug = new THREE.Group();
  mug.add(new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.032, 0.09, 16), new THREE.MeshStandardMaterial({ color: '#f2eee8', roughness: 0.4 })));
  if (hand) { const p = worldOf(hand); mug.position.set(p.x - 0.07, p.y, p.z + 0.03); root.add(mug); hand.attach(mug); }
  mug.visible = false;

  const hit = new THREE.Mesh(new THREE.CylinderGeometry(0.4, 0.4, 1.9, 8), new THREE.MeshBasicMaterial({ visible: false }));
  hit.position.y = 0.95; root.add(hit);

  const mixer = new THREE.AnimationMixer(body);
  const actions = {};
  for (const [name, clip] of Object.entries(clips)) {
    const a = mixer.clipAction(clip);
    a.time = Math.random() * clip.duration; // people do not move in step
    actions[name] = a;
  }
  let current = null;
  const target = new THREE.Vector2(); // body offset that puts seated hips on the seat
  const play = (name, fade = 0.35) => {
    const next = actions[name] || actions.idle;
    if (next === current) return;
    next.reset(); next.time = Math.random() * next.getClip().duration; next.enabled = true;
    next.setEffectiveWeight(1); next.play();
    if (current) current.crossFadeTo(next, fade, false);
    current = next;
    const u = next.getClip().userData, seated = SEATED.has(next.getClip().name);
    target.set(seated ? -u.hipX : 0, seated ? SEAT_BACK - u.hipZ : 0);
  };
  play('idle', 0);

  const headParts = [{ set visible(v) { for (const m of headMats) m.visible = v; } }];
  return {
    root, hit, headParts, mug, pose: 'stand',
    setPose(p) { this.pose = p; mug.visible = p === 'mug'; if (!this.walking) play(POSE_CLIP[p] || 'idle'); },
    walking: false,
    update(dt, speed = 0) {
      const walking = speed > 0.05;
      if (walking !== this.walking) { this.walking = walking; play(walking ? 'walk' : POSE_CLIP[this.pose] || 'idle', 0.25); }
      if (walking && actions.walk) actions.walk.timeScale = THREE.MathUtils.clamp(speed / actions.walk.getClip().userData.speed, 0.5, 2.6);
      mixer.update(dt);
      const k = Math.min(1, dt * 4);
      body.position.x += (target.x - body.position.x) * k;
      body.position.z += (target.y - body.position.z) * k;
    },
  };
}
