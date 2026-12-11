// Jointed human figures with procedural animation: stand, walk, sit, type, hold a mug, talk.
// Each figure faces +z at rotation 0. Joints: hips, spine, neck/head, shoulders, elbows, hips, knees.
import * as THREE from './vendor/three.module.js';
import { RoundedBoxGeometry } from './vendor/addons/geometries/RoundedBoxGeometry.js';

export const HAIR_STYLES = ['short', 'buzz', 'side', 'long', 'bun', 'curly', 'bald'];
export const TOP_STYLES = ['tee', 'shirt', 'hoodie', 'blazer', 'sweater'];

const G = {}; // shared geometries
const geo = (key, make) => (G[key] ||= make());
const capsule = (r, len) => geo(`c${r}_${len}`, () => new THREE.CapsuleGeometry(r, len, 4, 12));
const sphere = (r, ws = 20, hs = 14) => geo(`s${r}_${ws}`, () => new THREE.SphereGeometry(r, ws, hs));
const rbox = (w, h, d, r = 0.02) => geo(`b${w}_${h}_${d}_${r}`, () => new RoundedBoxGeometry(w, h, d, 2, Math.min(r, w * 0.45, h * 0.45, d * 0.45)));

const MATS = new Map();
function mat(color, rough = 0.85, extra = {}) {
  const key = `${color}|${rough}|${JSON.stringify(extra)}`;
  if (!MATS.has(key)) MATS.set(key, new THREE.MeshStandardMaterial({ color, roughness: rough, ...extra }));
  return MATS.get(key);
}

function mesh(g, m, x = 0, y = 0, z = 0, parent) {
  const o = new THREE.Mesh(g, m);
  o.position.set(x, y, z);
  if (parent) parent.add(o);
  return o;
}

const SHADOW_TEX = (() => {
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(64, 64, 4, 64, 64, 62);
  g.addColorStop(0, 'rgba(0,0,0,0.45)'); g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g; ctx.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(c);
})();
const SHADOW_MAT = new THREE.MeshBasicMaterial({ map: SHADOW_TEX, transparent: true, depthWrite: false });

function addHair(head, style, hairMat) {
  const capTop = new THREE.SphereGeometry(0.114, 22, 12, 0, Math.PI * 2, 0, Math.PI * 0.42);
  const back = new THREE.SphereGeometry(0.11, 22, 14, Math.PI, Math.PI, Math.PI * 0.1, Math.PI * 0.52);
  if (style === 'bald') return;
  if (style === 'buzz') {
    const m = mesh(geo('buzz', () => new THREE.SphereGeometry(0.108, 22, 12, 0, Math.PI * 2, 0, Math.PI * 0.47)), hairMat, 0, 0.108, -0.004, head);
    m.scale.set(0.95, 1.12, 1.04);
    return;
  }
  if (style === 'curly') {
    const s = sphere(0.034, 10, 8);
    for (let i = 0; i < 26; i++) {
      const th = (i / 26) * Math.PI * 2 * 3.2, ph = 0.15 + (i / 26) * 1.15;
      const r = 0.108;
      const x = Math.sin(ph) * Math.cos(th) * r * 0.98, y = Math.cos(ph) * r * 1.12, z = Math.sin(ph) * Math.sin(th) * r;
      if (z > 0.05 && y < 0.07) continue; // keep the face clear
      mesh(s, hairMat, x, 0.105 + y, z - 0.008, head);
    }
    return;
  }
  const top = mesh(geo('capTop', () => capTop), hairMat, 0, 0.118, -0.008, head);
  top.scale.set(0.96, 1.12, 1.06);
  const b = mesh(geo('capBack', () => back), hairMat, 0, 0.105, -0.006, head);
  b.scale.set(0.98, 1.14, 1.04);
  if (style === 'side') {
    const fringe = mesh(rbox(0.12, 0.035, 0.05, 0.015), hairMat, 0.03, 0.2, 0.075, head);
    fringe.rotation.z = -0.25;
  }
  if (style === 'long') {
    mesh(rbox(0.2, 0.3, 0.07, 0.03), hairMat, 0, -0.03, -0.07, head);
    for (const x of [-0.098, 0.098]) mesh(rbox(0.035, 0.22, 0.08, 0.015), hairMat, x, 0.02, -0.01, head);
  }
  if (style === 'bun') mesh(sphere(0.052), hairMat, 0, 0.21, -0.07, head);
}

/**
 * @param look  { skin, hair, hairStyle, beard, top, topStyle, bottom, shoes, body: 'a'|'b', height }
 * @param badge 'ai' | 'founder'
 */
export function createPerson(look = {}, badge = 'ai') {
  const L = { skin: '#d9a27c', hair: '#2b1d14', hairStyle: 'short', beard: false, top: '#4a5fd0', topStyle: 'tee', bottom: '#2d3142', shoes: '#262626', body: 'a', height: 1, ...look };
  const narrow = L.body === 'b';
  const skin = mat(L.skin, 0.6), top = mat(L.top, 0.9), bottom = mat(L.bottom, 0.88), shoes = mat(L.shoes, 0.5), hair = mat(L.hair, 0.75);
  const sleeve = L.topStyle === 'tee' ? skin : top;

  const root = new THREE.Group();
  const body = new THREE.Group(); body.scale.setScalar(L.height); root.add(body);
  const shadow = new THREE.Mesh(geo('shadowPlane', () => new THREE.PlaneGeometry(0.9, 0.9)), SHADOW_MAT);
  shadow.rotation.x = -Math.PI / 2; shadow.position.y = 0.012; root.add(shadow);

  const hips = new THREE.Group(); hips.position.y = 0.94; body.add(hips);
  mesh(rbox(narrow ? 0.31 : 0.3, 0.17, 0.19, 0.06), bottom, 0, 0, 0, hips);

  const spine = new THREE.Group(); spine.position.y = 0.06; hips.add(spine);
  const torso = mesh(geo(`torso${narrow}`, () => new THREE.CylinderGeometry(narrow ? 0.15 : 0.17, narrow ? 0.145 : 0.145, 0.46, 20)), top, 0, 0.25, 0, spine);
  torso.scale.z = 0.62;
  const chest = mesh(sphere(0.18), top, 0, 0.44, 0, spine);
  chest.scale.set(narrow ? 1.0 : 1.18, 0.42, 0.62);
  if (L.topStyle === 'hoodie') {
    const hood = mesh(geo('hood', () => new THREE.TorusGeometry(0.1, 0.035, 8, 20)), top, 0, 0.52, -0.05, spine);
    hood.rotation.x = Math.PI / 2.3;
  }
  if (L.topStyle === 'blazer') {
    mesh(geo('shirtV', () => new THREE.PlaneGeometry(0.08, 0.16)), mat('#f4f4f2', 0.8), 0, 0.42, 0.112, spine);
  }
  if (L.topStyle === 'shirt') {
    for (const x of [-0.035, 0.035]) {
      const collar = mesh(rbox(0.07, 0.03, 0.02, 0.008), top, x, 0.5, 0.085, spine);
      collar.rotation.z = x > 0 ? -0.5 : 0.5;
    }
  }
  if (L.topStyle === 'sweater') {
    const neck = mesh(geo('sweaterNeck', () => new THREE.TorusGeometry(0.055, 0.016, 8, 18)), top, 0, 0.535, 0, spine);
    neck.rotation.x = Math.PI / 2;
  }
  // badge: glowing AI lanyard card, or a gold founder pin
  if (badge === 'ai') {
    const strap = mat('#1f2937', 0.7);
    for (const x of [-0.05, 0.05]) {
      const s = mesh(rbox(0.012, 0.2, 0.006, 0.003), strap, x * 0.7, 0.42, 0.105, spine);
      s.rotation.z = x > 0 ? 0.25 : -0.25;
    }
    mesh(rbox(0.055, 0.075, 0.008, 0.006), mat('#38d0ff', 0.3, { emissive: '#38d0ff', emissiveIntensity: 1.1 }), 0, 0.3, 0.103, spine);
  } else {
    const pin = mesh(geo('pin', () => new THREE.CylinderGeometry(0.018, 0.018, 0.008, 16)), mat('#e2b13c', 0.25, { metalness: 0.9, emissive: '#5a3f00', emissiveIntensity: 0.4 }), 0.075, 0.43, 0.108, spine);
    pin.rotation.x = Math.PI / 2;
  }

  const neck = mesh(geo('neck', () => new THREE.CylinderGeometry(0.045, 0.05, 0.1, 12)), skin, 0, 0.57, 0, spine);
  neck.userData.skin = true;
  const head = new THREE.Group(); head.position.y = 0.62; spine.add(head);
  const skull = mesh(sphere(0.105, 26, 18), skin, 0, 0.1, 0, head); skull.scale.set(0.92, 1.12, 1.0);
  const jaw = mesh(sphere(0.082), skin, 0, 0.045, 0.018, head); jaw.scale.set(0.88, 0.72, 0.92);
  const nose = mesh(geo('nose', () => new THREE.ConeGeometry(0.016, 0.04, 8)), skin, 0, 0.09, 0.105, head); nose.rotation.x = Math.PI / 2.4;
  for (const x of [-0.098, 0.098]) { const ear = mesh(sphere(0.024, 10, 8), skin, x, 0.095, -0.005, head); ear.scale.set(0.45, 1, 0.8); }
  const white = mat('#f5f3ef', 0.4), iris = mat('#2a1d16', 0.3);
  for (const x of [-0.036, 0.036]) {
    mesh(sphere(0.014, 10, 8), white, x, 0.112, 0.086, head);
    mesh(sphere(0.008, 8, 6), iris, x, 0.112, 0.098, head);
    const brow = mesh(rbox(0.035, 0.007, 0.008, 0.003), hair, x, 0.14, 0.097, head);
    brow.rotation.z = x > 0 ? -0.08 : 0.08;
  }
  mesh(rbox(0.036, 0.006, 0.006, 0.003), mat('#9b4f47', 0.6), 0, 0.048, 0.098, head);
  if (L.beard) { const beard = mesh(sphere(0.08), hair, 0, 0.035, 0.03, head); beard.scale.set(0.95, 0.6, 0.8); }
  addHair(head, L.hairStyle, hair);

  const sw = narrow ? 0.18 : 0.205;
  const arm = (side) => {
    const shoulder = new THREE.Group(); shoulder.position.set(side * sw, 0.45, 0); spine.add(shoulder);
    mesh(sphere(0.055, 12, 10), top, 0, 0, 0, shoulder);
    mesh(capsule(0.047, 0.2), L.topStyle === 'tee' ? top : top, 0, -0.14, 0, shoulder);
    if (L.topStyle === 'tee') mesh(capsule(0.042, 0.12), skin, 0, -0.2, 0, shoulder);
    const elbow = new THREE.Group(); elbow.position.y = -0.29; shoulder.add(elbow);
    mesh(capsule(0.04, 0.19), sleeve, 0, -0.125, 0, elbow);
    const hand = new THREE.Group(); hand.position.y = -0.27; elbow.add(hand);
    const palm = mesh(sphere(0.045, 12, 10), skin, 0, -0.01, 0, hand); palm.scale.set(0.75, 1.15, 0.48);
    return { shoulder, elbow, hand };
  };
  const leg = (side) => {
    const hip = new THREE.Group(); hip.position.set(side * 0.085, -0.04, 0); hips.add(hip);
    mesh(capsule(0.066, 0.32), bottom, 0, -0.2, 0, hip);
    const knee = new THREE.Group(); knee.position.y = -0.43; hip.add(knee);
    mesh(capsule(0.052, 0.32), bottom, 0, -0.2, 0, knee);
    const foot = new THREE.Group(); foot.position.y = -0.43; knee.add(foot);
    mesh(rbox(0.095, 0.07, 0.25, 0.03), shoes, 0, 0.0, 0.045, foot);
    return { hip, knee, foot };
  };
  const armL = arm(1), armR = arm(-1), legL = leg(1), legR = leg(-1);

  // mug held in the right hand in the 'mug' pose
  const mug = new THREE.Group();
  mesh(geo('mug', () => new THREE.CylinderGeometry(0.035, 0.032, 0.09, 16)), mat('#f2eee8', 0.4), 0, 0, 0, mug);
  mesh(geo('coffee', () => new THREE.CircleGeometry(0.031, 16)), mat('#4b2e1e', 0.3), 0, 0.044, 0, mug).rotation.x = -Math.PI / 2;
  mug.position.set(0, -0.05, 0.05); mug.rotation.x = 2.05; mug.visible = false; // upright when the arm is in the mug pose armR.hand.add(mug);

  // invisible hit cylinder for pointing and clicking
  const hit = new THREE.Mesh(geo('hit', () => new THREE.CylinderGeometry(0.4, 0.4, 1.9, 8)), new THREE.MeshBasicMaterial({ visible: false }));
  hit.position.y = 0.95; root.add(hit);

  const J = { hipsY: hips.position.y, spine: spine.rotation, head: head.rotation, sL: armL.shoulder.rotation, sR: armR.shoulder.rotation, eL: armL.elbow.rotation, eR: armR.elbow.rotation, hL: legL.hip.rotation, hR: legR.hip.rotation, kL: legL.knee.rotation, kR: legR.knee.rotation, fL: legL.foot.rotation, fR: legR.foot.rotation };
  const person = {
    root, hit, head, headParts: [head, neck], mug, look: L,
    pose: 'stand', speed: 0, phase: Math.random() * 6, t: Math.random() * 100,
    lookTimer: 0, lookTarget: 0,
    setPose(p) { this.pose = p; mug.visible = p === 'mug'; },
    /** Advance the animation. speed = current walking speed in m/s. */
    update(dt, speed = 0) {
      this.t += dt;
      const t = this.t;
      const k = 1 - Math.exp(-dt * 10);
      const tgt = { hipsY: 0.94, spine: 0, sLx: 0.04, sRx: 0.04, sLz: 0.06, sRz: -0.06, eL: -0.12, eR: -0.12, hL: 0, hR: 0, kL: 0, kR: 0, fL: 0, fR: 0, headY: 0, headX: 0 };
      const walking = speed > 0.05;
      if (walking) {
        this.phase += dt * speed * 4.6;
        const p = this.phase, a = Math.min(1, speed / 1.4);
        tgt.hL = -Math.sin(p) * 0.5 * a; tgt.hR = Math.sin(p) * 0.5 * a;
        tgt.kL = Math.max(0, Math.cos(p)) * 0.95 * a + 0.05; tgt.kR = Math.max(0, -Math.cos(p)) * 0.95 * a + 0.05;
        tgt.fL = -tgt.hL * 0.3 - tgt.kL * 0.25; tgt.fR = -tgt.hR * 0.3 - tgt.kR * 0.25;
        tgt.sLx = Math.sin(p) * 0.42 * a; tgt.sRx = -Math.sin(p) * 0.42 * a;
        tgt.eL = -0.25 - Math.max(0, -Math.sin(p)) * 0.3 * a; tgt.eR = -0.25 - Math.max(0, Math.sin(p)) * 0.3 * a;
        tgt.hipsY = 0.94 - 0.02 + Math.abs(Math.cos(p)) * 0.03 * a;
        tgt.spine = 0.04 * a;
      } else if (this.pose === 'sit' || this.pose === 'type') {
        tgt.hipsY = 0.5; tgt.hL = tgt.hR = -1.5; tgt.kL = tgt.kR = 1.45; tgt.fL = tgt.fR = 0.05;
        tgt.spine = this.pose === 'type' ? 0.08 : -0.06;
        if (this.pose === 'type') {
          tgt.sLx = tgt.sRx = -0.6; tgt.sLz = 0.12; tgt.sRz = -0.12;
          tgt.eL = -1.05 + Math.sin(t * 17) * 0.05; tgt.eR = -1.05 + Math.sin(t * 15 + 1.3) * 0.05;
        } else {
          tgt.sLx = tgt.sRx = -0.25; tgt.eL = tgt.eR = -0.9; tgt.sLz = 0.1; tgt.sRz = -0.1;
        }
      } else {
        // standing: breathing and small weight shifts
        tgt.spine = Math.sin(t * 1.4) * 0.012;
        tgt.hipsY = 0.94 + Math.sin(t * 1.4) * 0.004;
        if (this.pose === 'mug') { tgt.sRx = -0.35; tgt.eR = -1.7; tgt.sRz = -0.15; }
        if (this.pose === 'talk') {
          tgt.sLx = -0.35 + Math.sin(t * 2.1) * 0.15; tgt.eL = -1.1 + Math.sin(t * 2.7) * 0.2;
          tgt.sRx = -0.2 + Math.sin(t * 1.7 + 1) * 0.12; tgt.eR = -0.9 + Math.sin(t * 2.3) * 0.2;
        }
      }
      // look around now and then
      this.lookTimer -= dt;
      if (this.lookTimer <= 0) { this.lookTarget = (Math.random() - 0.5) * (this.pose === 'type' ? 0.5 : 0.9); this.lookTimer = 2 + Math.random() * 4; }
      tgt.headY = walking ? 0 : this.lookTarget;
      tgt.headX = this.pose === 'type' ? 0.12 : 0;

      hips.position.y += (tgt.hipsY - hips.position.y) * k;
      J.spine.x += (tgt.spine - J.spine.x) * k;
      J.head.y += (tgt.headY - J.head.y) * k * 0.4; J.head.x += (tgt.headX - J.head.x) * k;
      J.sL.x += (tgt.sLx - J.sL.x) * k; J.sR.x += (tgt.sRx - J.sR.x) * k;
      J.sL.z += (tgt.sLz - J.sL.z) * k; J.sR.z += (tgt.sRz - J.sR.z) * k;
      J.eL.x += (tgt.eL - J.eL.x) * k; J.eR.x += (tgt.eR - J.eR.x) * k;
      J.hL.x += (tgt.hL - J.hL.x) * k; J.hR.x += (tgt.hR - J.hR.x) * k;
      J.kL.x += (tgt.kL - J.kL.x) * k; J.kR.x += (tgt.kR - J.kR.x) * k;
      J.fL.x += (tgt.fL - J.fL.x) * k; J.fR.x += (tgt.fR - J.fR.x) * k;
    },
  };
  return person;
}
