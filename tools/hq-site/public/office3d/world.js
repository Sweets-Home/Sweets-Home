// The office building: shell with windows, glass meeting rooms with doors, desk pods, kitchen,
// lounge, reception, plants and lights. Builds the walking grid (walls and furniture block it)
// and returns the seats and break-room spots that people use.
import * as THREE from './vendor/three.module.js';
import { RoundedBoxGeometry } from './vendor/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from './vendor/addons/utils/BufferGeometryUtils.js';
import { NavGrid, footprint } from './nav.js';
import { deskLayout, officeOrigin, roomRect, STATUS_LABEL } from './logic.js';
import * as T from './textures.js';

const std = (color, roughness = 0.8, extra = {}) => new THREE.MeshStandardMaterial({ color, roughness, ...extra });

export function buildWorld(office, tasks) {
  const unit = office.unit;
  const origin = officeOrigin(office);
  const depts = office.departments;
  const rects = Object.fromEntries(depts.map((d) => [d.id, roomRect(d.room, unit, origin)]));
  const B = { margin: 2, lobby: 6, height: 3, ...(office.building || {}) };
  const H = B.height;
  const bounds = { x0: origin.x - B.margin, x1: origin.x + origin.width + B.margin, z0: origin.z - B.margin, z1: origin.z + origin.depth + B.margin + B.lobby };
  const bw = bounds.x1 - bounds.x0, bd = bounds.z1 - bounds.z0;
  const bcx = (bounds.x0 + bounds.x1) / 2;
  const nav = new NavGrid(bounds, 0.2, 0.28);
  const wallBoxes = [];
  const statics = new THREE.Group(); // merged by material at the end
  const extras = new THREE.Group(); // kept separate (floors for pointing, outside backdrop)
  const floors = [];
  const spots = [];
  const desks = {};
  const founderDesks = {};

  // ---------- materials ----------
  const M = {
    wall: std('#f2efea', 0.95), baseboard: std('#6f6a64', 0.7), ceiling: std('#f7f6f3', 1),
    panel: new THREE.MeshBasicMaterial({ color: '#fffaf0', toneMapped: false }),
    glass: std('#d6e9ee', 0.05, { transparent: true, opacity: 0.16, depthWrite: false, metalness: 0.1 }),
    window: std('#cfe6f2', 0.05, { transparent: true, opacity: 0.1, depthWrite: false }),
    frosted: std('#ffffff', 0.4, { transparent: true, opacity: 0.6, depthWrite: false }),
    alu: std('#b4b9be', 0.35, { metalness: 0.8 }), darkMetal: std('#2b2e33', 0.45, { metalness: 0.6 }),
    deskTop: std('#eeeae3', 0.5), oak: std('#c49a6c', 0.6), walnut: std('#6b4a33', 0.55), black: std('#18191c', 0.45),
    plasticW: std('#e9e8e4', 0.5), plasticG: std('#8f949a', 0.5), fabric: std('#2f343c', 0.95), leather: std('#1f1d1c', 0.45),
    sofaGrey: std('#6b7780', 0.95), sofaRust: std('#a5624a', 0.95), sofaGreen: std('#4f6b58', 0.95), cushion: std('#d9c7a5', 0.95),
    leaf: std('#3d7a3a', 0.8, { flatShading: true }), leaf2: std('#5a9a45', 0.8, { flatShading: true }), leaf3: std('#2f5f33', 0.8, { flatShading: true }),
    pot: std('#e7e1d7', 0.6), potDark: std('#3b3632', 0.7), terracotta: std('#b8673f', 0.85), soil: std('#3b2a1e', 1), trunk: std('#6b4a33', 0.9),
    counter: std('#f6f4f0', 0.25), cabinet: std('#3c4a56', 0.6), steel: std('#c8ccd0', 0.3, { metalness: 0.9 }), tile: std('#e9eef0', 0.3),
    ledG: new THREE.MeshBasicMaterial({ color: '#44ff88', toneMapped: false }), ledB: new THREE.MeshBasicMaterial({ color: '#4ab6ff', toneMapped: false }),
    lampGlow: new THREE.MeshBasicMaterial({ color: '#ffe8b8', toneMapped: false }), water: std('#7fc4ec', 0.1, { transparent: true, opacity: 0.6 }),
    shadow: new THREE.MeshBasicMaterial({ map: T.shadowTex(), transparent: true, depthWrite: false, opacity: 0.8 }),
  };
  const books = ['#7b2d26', '#2d4f7b', '#c9a227', '#2f6b4f', '#5b3b6b', '#d8d2c4', '#2a2a2a'].map((c) => std(c, 0.8));
  const screenMats = new Map();
  const screenMat = (kind, seed) => {
    const key = `${kind}${seed % 3}`;
    if (!screenMats.has(key)) screenMats.set(key, new THREE.MeshBasicMaterial({ map: T.screen(kind, seed % 3 + 1), toneMapped: false }));
    return screenMats.get(key);
  };
  const texMat = (tex, rough = 0.6) => std('#ffffff', rough, { map: tex });

  // ---------- primitives (parent, size, material, position, rotation) ----------
  function add(p, g, m, x, y, z, ry = 0, rx = 0, rz = 0) {
    const o = new THREE.Mesh(g, m);
    o.position.set(x, y, z); o.rotation.set(rx, ry, rz);
    p.add(o); return o;
  }
  const box = (p, w, h, d, m, x, y, z, ry, rx, rz) => add(p, new THREE.BoxGeometry(w, h, d), m, x, y, z, ry, rx, rz);
  const rbox = (p, w, h, d, r, m, x, y, z, ry, rx, rz) => add(p, new RoundedBoxGeometry(w, h, d, 2, Math.min(r, w * 0.45, h * 0.45, d * 0.45)), m, x, y, z, ry, rx, rz);
  const cyl = (p, rt, rb, h, m, x, y, z, seg = 20) => add(p, new THREE.CylinderGeometry(rt, rb, h, seg), m, x, y, z);
  const plane = (p, w, h, m, x, y, z, ry = 0, rx = 0) => add(p, new THREE.PlaneGeometry(w, h), m, x, y, z, ry, rx);
  const shadow = (p, w, d, x = 0, z = 0) => plane(p, w, d, M.shadow, x, 0.008, z, 0, -Math.PI / 2);
  /** Build a piece in local space (front = +z) and place it at (x, z) turned by ry. */
  function place(x, z, ry, build, collide = null) {
    const g = new THREE.Group(); g.position.set(x, 0, z); g.rotation.y = ry;
    build(g); statics.add(g);
    if (collide) nav.addBox(footprint(x, z, collide[0], collide[1], ry));
    return g;
  }
  const block = (x0, z0, x1, z1, isWall = false) => {
    const b = { x0: Math.min(x0, x1), z0: Math.min(z0, z1), x1: Math.max(x0, x1), z1: Math.max(z0, z1) };
    nav.addBox(b); if (isWall) wallBoxes.push(b);
  };

  // ---------- furniture ----------
  function desk(g, w = 1.4, d = 0.75, top = M.deskTop) {
    rbox(g, w, 0.03, d, 0.008, top, 0, 0.735, 0);
    for (const x of [-(w / 2 - 0.05), w / 2 - 0.05]) {
      for (const z of [-(d / 2 - 0.06), d / 2 - 0.06]) box(g, 0.045, 0.72, 0.045, M.darkMetal, x, 0.36, z);
      box(g, 0.045, 0.03, d - 0.12, M.darkMetal, x, 0.7, 0);
    }
    box(g, w - 0.12, 0.32, 0.015, M.plasticG, 0, 0.5, -d / 2 + 0.05);
    shadow(g, w + 0.4, d + 0.4);
  }
  function monitor(g, x, z, ry, m) {
    const s = new THREE.Group(); s.position.set(x, 0.75, z); s.rotation.y = ry; g.add(s);
    rbox(s, 0.22, 0.014, 0.16, 0.006, M.black, 0, 0.007, 0);
    box(s, 0.035, 0.3, 0.025, M.black, 0, 0.16, -0.03);
    rbox(s, 0.57, 0.345, 0.024, 0.008, M.black, 0, 0.33, 0);
    plane(s, 0.545, 0.315, m, 0, 0.335, 0.0125);
  }
  function workstation(g, kinds, seed) {
    desk(g);
    monitor(g, -0.29, -0.2, 0.12, screenMat(kinds[0], seed));
    monitor(g, 0.29, -0.2, -0.12, screenMat(kinds[1] || kinds[0], seed + 1));
    rbox(g, 0.42, 0.018, 0.13, 0.006, M.plasticG, 0, 0.76, 0.12);
    rbox(g, 0.06, 0.025, 0.1, 0.012, M.black, 0.32, 0.762, 0.13);
    cyl(g, 0.04, 0.036, 0.1, M.plasticW, -0.5, 0.8, 0.08, 14);
    if (seed % 3 === 0) plant(g, -0.55, -0.22, 0.35, 'bush');
    if (seed % 3 === 1) box(g, 0.16, 0.012, 0.22, books[seed % books.length], 0.5, 0.757, -0.05, 0.3);
  }
  function chair(g, m = M.fabric, exec = false) {
    for (let i = 0; i < 5; i++) {
      const a = (i / 5) * Math.PI * 2;
      box(g, 0.3, 0.03, 0.04, M.darkMetal, Math.sin(a) * 0.15, 0.06, Math.cos(a) * 0.15, a + Math.PI / 2);
      add(g, new THREE.SphereGeometry(0.025, 8, 6), M.black, Math.sin(a) * 0.29, 0.025, Math.cos(a) * 0.29);
    }
    cyl(g, 0.025, 0.025, 0.32, M.alu, 0, 0.24, 0, 10);
    rbox(g, 0.5, 0.08, 0.48, 0.035, m, 0, 0.44, 0);
    rbox(g, 0.46, exec ? 0.7 : 0.5, 0.07, 0.03, m, 0, exec ? 0.9 : 0.8, -0.23, 0, -0.08);
    for (const x of [-0.27, 0.27]) { box(g, 0.04, 0.2, 0.04, M.darkMetal, x, 0.55, -0.02); rbox(g, 0.06, 0.03, 0.25, 0.012, M.black, x, 0.66, 0.0); }
  }
  function plant(g, x, z, s = 1, kind = 'bush') {
    const potM = kind === 'tree' ? M.potDark : kind === 'tall' ? M.terracotta : M.pot;
    cyl(g, 0.17 * s, 0.13 * s, 0.34 * s, potM, x, 0.17 * s, z, 18);
    cyl(g, 0.16 * s, 0.16 * s, 0.01, M.soil, x, 0.335 * s, z, 18);
    const leafs = [M.leaf, M.leaf2, M.leaf3];
    if (kind === 'tree') {
      cyl(g, 0.025, 0.035, 1.1, M.trunk, x, 0.85, z, 8);
      for (let i = 0; i < 9; i++) {
        const a = i * 2.4, r = 0.18 + (i % 3) * 0.08;
        add(g, new THREE.IcosahedronGeometry(0.22, 1), leafs[i % 3], x + Math.cos(a) * r, 1.35 + (i % 4) * 0.13, z + Math.sin(a) * r);
      }
    } else if (kind === 'tall') {
      for (let i = 0; i < 9; i++) {
        const a = i * 0.7;
        box(g, 0.07 * s, (0.6 + (i % 3) * 0.2) * s, 0.012, leafs[i % 3], x + Math.cos(a) * 0.05 * s, (0.6 + (i % 3) * 0.1) * s, z + Math.sin(a) * 0.05 * s, a, Math.cos(a) * 0.18, Math.sin(a) * 0.18);
      }
    } else {
      for (let i = 0; i < 7; i++) {
        const a = i * 2.1, r = (0.07 + (i % 2) * 0.06) * s;
        const leaf = add(g, new THREE.IcosahedronGeometry(0.15 * s, 1), leafs[i % 3], x + Math.cos(a) * r, (0.45 + (i % 3) * 0.1) * s, z + Math.sin(a) * r);
        leaf.scale.y = 0.8;
      }
    }
    shadow(g, 0.7 * s, 0.7 * s, x, z);
  }
  function sofa(g, w, m) {
    rbox(g, w, 0.22, 0.88, 0.04, m, 0, 0.2, 0);
    const n = Math.max(1, Math.round(w / 0.75));
    const cw = (w - 0.36) / n;
    for (let i = 0; i < n; i++) {
      rbox(g, cw - 0.02, 0.14, 0.62, 0.05, m, -((w - 0.36) / 2) + cw * (i + 0.5), 0.37, 0.07);
      rbox(g, cw - 0.04, 0.38, 0.16, 0.06, m, -((w - 0.36) / 2) + cw * (i + 0.5), 0.62, -0.27, 0, -0.12);
    }
    rbox(g, w, 0.42, 0.18, 0.05, m, 0, 0.5, -0.36);
    for (const x of [-(w / 2 - 0.09), w / 2 - 0.09]) rbox(g, 0.18, 0.56, 0.88, 0.05, m, x, 0.33, 0);
    for (const x of [-(w / 2 - 0.1), w / 2 - 0.1]) for (const z of [-0.36, 0.36]) cyl(g, 0.02, 0.015, 0.1, M.walnut, x, 0.05, z, 8);
    rbox(g, 0.36, 0.34, 0.12, 0.05, M.cushion, -(w / 2 - 0.36), 0.58, -0.17, 0.25, -0.2);
    shadow(g, w + 0.4, 1.3);
  }
  function coffeeTable(g, w, d) {
    rbox(g, w, 0.04, d, 0.015, M.oak, 0, 0.4, 0);
    for (const x of [-(w / 2 - 0.06), w / 2 - 0.06]) for (const z of [-(d / 2 - 0.06), d / 2 - 0.06]) cyl(g, 0.018, 0.018, 0.38, M.darkMetal, x, 0.19, z, 8);
    box(g, 0.22, 0.02, 0.28, books[1], -0.1, 0.43, 0, 0.3);
    cyl(g, 0.11, 0.08, 0.06, M.plasticW, 0.18, 0.45, 0.05, 16);
    shadow(g, w + 0.3, d + 0.3);
  }
  function bookshelf(g, w = 1.2, h = 2.0, seed = 1) {
    const r = T.rng(seed);
    for (const x of [-w / 2, w / 2]) box(g, 0.03, h, 0.34, M.walnut, x, h / 2, 0);
    const shelves = Math.round(h / 0.38);
    for (let i = 0; i <= shelves; i++) box(g, w, 0.025, 0.34, M.walnut, 0, i * (h / shelves) + 0.012, 0);
    box(g, w, h, 0.01, M.walnut, 0, h / 2, -0.165);
    for (let i = 0; i < shelves; i++) {
      let x = -w / 2 + 0.04;
      const y0 = i * (h / shelves) + 0.025;
      while (x < w / 2 - 0.1) {
        const bw = 0.025 + r() * 0.035, bh = 0.18 + r() * 0.1;
        if (r() < 0.12) { x += 0.08; continue; }
        box(g, bw, bh, 0.22 + r() * 0.05, books[Math.floor(r() * books.length)], x + bw / 2, y0 + bh / 2, 0.02, 0, 0, r() < 0.08 ? 0.15 : 0);
        x += bw + 0.003;
      }
    }
    shadow(g, w + 0.3, 0.6);
  }
  const wallBoard = (g, w, h, mat, y = 1.5) => {
    box(g, w + 0.05, h + 0.05, 0.025, M.alu, 0, y, 0.012);
    plane(g, w, h, mat, 0, y, 0.026);
  };
  const tv = (g, w, mat, y = 1.55) => {
    rbox(g, w, w * 0.5625, 0.045, 0.01, M.black, 0, y, 0.025);
    plane(g, w - 0.03, w * 0.5625 - 0.03, mat, 0, y, 0.049);
  };
  function kitchen(g, len) {
    box(g, len, 0.84, 0.6, M.cabinet, 0, 0.44, 0);
    box(g, len, 0.1, 0.55, M.black, 0, 0.05, -0.02);
    for (let x = -len / 2 + 0.6; x < len / 2; x += 0.6) box(g, 0.006, 0.8, 0.005, M.black, x, 0.46, 0.301);
    for (let x = -len / 2 + 0.3; x < len / 2; x += 0.6) box(g, 0.16, 0.012, 0.02, M.steel, x, 0.78, 0.31);
    box(g, len + 0.02, 0.04, 0.63, M.counter, 0, 0.88, 0.005);
    box(g, len, 0.6, 0.01, M.tile, 0, 1.2, -0.3);
    box(g, len, 0.72, 0.36, M.plasticW, 0, 1.88, -0.12);
    for (let x = -len / 2 + 0.6; x < len / 2; x += 0.6) box(g, 0.006, 0.7, 0.005, M.plasticG, x, 1.88, 0.061);
    // sink and tap
    box(g, 0.55, 0.02, 0.4, M.steel, -len / 2 + 1.1, 0.9, 0.02);
    cyl(g, 0.015, 0.015, 0.3, M.steel, -len / 2 + 1.1, 1.05, -0.2, 8);
    box(g, 0.02, 0.02, 0.18, M.steel, -len / 2 + 1.1, 1.19, -0.12);
    // coffee machine, kettle, fruit bowl, mugs
    rbox(g, 0.32, 0.42, 0.36, 0.03, M.black, len / 2 - 0.7, 1.11, -0.05);
    box(g, 0.2, 0.08, 0.04, M.steel, len / 2 - 0.7, 1.15, 0.14);
    cyl(g, 0.08, 0.09, 0.22, M.steel, len / 2 - 1.2, 1.01, -0.05, 16);
    cyl(g, 0.16, 0.1, 0.08, M.oak, -len / 2 + 2.0, 0.94, 0.05, 20);
    for (let i = 0; i < 5; i++) add(g, new THREE.SphereGeometry(0.04, 10, 8), std(['#e94b3c', '#f2c94c', '#6fbf4b'][i % 3], 0.6), -len / 2 + 1.95 + (i % 3) * 0.05, 0.99 + Math.floor(i / 3) * 0.04, 0.03 + (i % 2) * 0.04);
    for (let i = 0; i < 4; i++) cyl(g, 0.04, 0.036, 0.1, M.plasticW, len / 2 - 0.3 - i * 0.1, 0.95, 0.15, 12);
    shadow(g, len + 0.3, 1.0);
  }
  function fridge(g) {
    rbox(g, 0.78, 1.95, 0.72, 0.02, M.steel, 0, 0.975, 0);
    box(g, 0.76, 0.006, 0.01, M.darkMetal, 0, 1.3, 0.362);
    for (const y of [0.9, 1.65]) box(g, 0.02, 0.35, 0.03, M.darkMetal, 0.33, y, 0.375);
  }
  function stool(g) {
    cyl(g, 0.17, 0.17, 0.05, M.leather, 0, 0.72, 0, 18);
    cyl(g, 0.02, 0.02, 0.7, M.alu, 0, 0.36, 0, 8);
    add(g, new THREE.TorusGeometry(0.13, 0.012, 6, 18), M.alu, 0, 0.28, 0, 0, Math.PI / 2);
    cyl(g, 0.18, 0.2, 0.02, M.alu, 0, 0.01, 0, 18);
  }
  function simpleChair(g, m = M.oak) {
    rbox(g, 0.44, 0.04, 0.42, 0.01, m, 0, 0.45, 0);
    rbox(g, 0.42, 0.32, 0.03, 0.01, m, 0, 0.72, -0.2, 0, -0.1);
    for (const x of [-0.19, 0.19]) for (const z of [-0.18, 0.18]) cyl(g, 0.016, 0.014, 0.45, M.darkMetal, x, 0.225, z, 8);
  }
  function roundTable(g, r = 0.6) {
    cyl(g, r, r, 0.04, M.oak, 0, 0.74, 0, 32);
    cyl(g, 0.04, 0.04, 0.72, M.darkMetal, 0, 0.36, 0, 10);
    cyl(g, 0.28, 0.3, 0.03, M.darkMetal, 0, 0.015, 0, 24);
    shadow(g, r * 2.6, r * 2.6);
  }
  function serverRack(g) {
    box(g, 0.6, 2.0, 0.95, M.black, 0, 1.0, 0);
    for (let i = 0; i < 16; i++) {
      box(g, 0.54, 0.08, 0.01, M.darkMetal, 0, 0.2 + i * 0.105, 0.48);
      box(g, 0.012, 0.012, 0.012, i % 3 ? M.ledG : M.ledB, -0.22, 0.2 + i * 0.105, 0.488);
      box(g, 0.012, 0.012, 0.012, M.ledG, -0.19, 0.2 + i * 0.105, 0.488);
    }
  }
  function filing(g) {
    box(g, 0.46, 1.32, 0.62, M.plasticG, 0, 0.66, 0);
    for (let i = 0; i < 4; i++) { box(g, 0.44, 0.005, 0.01, M.darkMetal, 0, 0.33 * (i + 1), 0.312); box(g, 0.14, 0.02, 0.025, M.steel, 0, 0.33 * i + 0.25, 0.32); }
  }
  function printer(g) {
    rbox(g, 0.58, 0.42, 0.5, 0.03, M.plasticW, 0, 0.55, 0);
    box(g, 0.6, 0.34, 0.52, M.plasticG, 0, 0.17, 0);
    box(g, 0.4, 0.02, 0.25, M.black, 0, 0.77, 0.05);
    box(g, 0.08, 0.02, 0.01, M.ledG, 0.2, 0.68, 0.252);
  }
  function waterCooler(g) {
    box(g, 0.32, 1.0, 0.32, M.plasticW, 0, 0.5, 0);
    cyl(g, 0.13, 0.13, 0.4, M.water, 0, 1.22, 0, 18);
    box(g, 0.05, 0.04, 0.03, M.ledB, 0, 0.85, 0.17);
  }
  function floorLamp(g) {
    cyl(g, 0.14, 0.16, 0.02, M.darkMetal, 0, 0.01, 0, 18);
    cyl(g, 0.012, 0.012, 1.5, M.darkMetal, 0, 0.75, 0, 8);
    cyl(g, 0.12, 0.2, 0.25, M.cushion, 0, 1.55, 0, 20);
    cyl(g, 0.1, 0.1, 0.01, M.lampGlow, 0, 1.43, 0, 16);
  }
  function pendant(g, x, z, y = 2.05) {
    cyl(g, 0.004, 0.004, H - y, M.black, x, (H + y) / 2, z, 4);
    cyl(g, 0.06, 0.2, 0.2, M.black, x, y, z, 20);
    cyl(g, 0.18, 0.18, 0.005, M.lampGlow, x, y - 0.1, z, 20);
  }
  function artFrame(g, w, h, seed, y = 1.55) {
    box(g, w + 0.06, h + 0.06, 0.03, M.black, 0, y, 0.015);
    plane(g, w, h, texMat(T.art(seed), 0.7), 0, y, 0.031);
  }
  function bin(g) { cyl(g, 0.16, 0.14, 0.4, M.darkMetal, 0, 0.2, 0, 16); }

  // ---------- floors ----------
  const concreteTex = T.concrete(3, [bw / 4, bd / 4]);
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(bw, bd), std('#ffffff', 0.35, { map: concreteTex }));
  ground.rotation.x = -Math.PI / 2; ground.position.set(bcx, 0, (bounds.z0 + bounds.z1) / 2);
  extras.add(ground); floors.push(ground);
  for (const d of depts) {
    const r = rects[d.id];
    const isWood = d.floor === 'wood';
    const tex = isWood ? T.wood(T.hash(d.id), [r.w / 3, r.d / 3]) : T.carpet(d.carpet || '#6f7378', T.hash(d.id), [r.w / 2, r.d / 2]);
    const f = new THREE.Mesh(new THREE.PlaneGeometry(r.w, r.d), std('#ffffff', isWood ? 0.45 : 0.95, { map: tex, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 }));
    f.rotation.x = -Math.PI / 2; f.position.set(r.cx, 0.002, r.cz);
    extras.add(f); floors.push(f);
  }

  // ---------- ceiling and lights ----------
  plane(statics, bw, bd, M.ceiling, bcx, H, (bounds.z0 + bounds.z1) / 2, 0, Math.PI / 2);
  for (let x = bounds.x0 + 1.4; x < bounds.x1 - 0.5; x += 2.4) for (let z = bounds.z0 + 1.4; z < bounds.z1 - 0.5; z += 2.4) box(statics, 0.6, 0.02, 1.2, M.panel, x, H - 0.012, z);

  // ---------- exterior shell ----------
  const T_EXT = 0.25;
  function exteriorSide(x0, z0, x1, z1, windows, entrance = null) {
    const alongX = Math.abs(z1 - z0) < 1e-6;
    const len = alongX ? x1 - x0 : z1 - z0;
    const cxw = (x0 + x1) / 2, czw = (z0 + z1) / 2;
    const seg = (a, b, kind) => { // a..b along the side
      const l = b - a; if (l <= 0.01) return;
      const mid = a + l / 2;
      const px = alongX ? mid : cxw, pz = alongX ? czw : mid;
      const sx = alongX ? l : T_EXT, sz = alongX ? T_EXT : l;
      const sxg = alongX ? l : 0.03, szg = alongX ? 0.03 : l;
      if (kind === 'solid') box(statics, sx, H, sz, M.wall, px, H / 2, pz);
      else {
        box(statics, sx, 0.8, sz, M.wall, px, 0.4, pz);
        box(statics, sx, H - 2.6, sz, M.wall, px, (H + 2.6) / 2, pz);
        box(statics, alongX ? l : 0.32, 0.04, alongX ? 0.32 : l, M.plasticW, px, 0.82, pz);
        box(statics, sxg, kind === 'door' ? 2.2 : 1.8, szg, kind === 'door' ? M.glass : M.window, px, kind === 'door' ? 1.1 : 1.7, pz);
        const step = kind === 'door' ? l / 2 : 1.5;
        for (let t = a; t <= b + 1e-6; t += step) box(statics, alongX ? 0.06 : 0.1, kind === 'door' ? 2.6 : 1.8, alongX ? 0.1 : 0.06, M.darkMetal, alongX ? t : cxw, kind === 'door' ? 1.3 : 1.7, alongX ? czw : t);
      }
    };
    const start = alongX ? x0 : z0;
    if (entrance) { seg(start, entrance[0], windows ? 'win' : 'solid'); seg(entrance[0], entrance[1], 'door'); seg(entrance[1], start + len, windows ? 'win' : 'solid'); } else seg(start, start + len, windows ? 'win' : 'solid');
    block(x0 - (alongX ? 0 : T_EXT / 2), z0 - (alongX ? T_EXT / 2 : 0), x1 + (alongX ? 0 : T_EXT / 2), z1 + (alongX ? T_EXT / 2 : 0), true);
  }
  exteriorSide(bounds.x0, bounds.z0, bounds.x1, bounds.z0, true);
  exteriorSide(bounds.x0, bounds.z0, bounds.x0, bounds.z1, true);
  exteriorSide(bounds.x1, bounds.z0, bounds.x1, bounds.z1, true);
  exteriorSide(bounds.x0, bounds.z1, bounds.x1, bounds.z1, true, [bcx - 1.4, bcx + 1.4]);

  // ---------- room walls with glass and doors ----------
  const DOOR = 1.4, TW = 0.1;
  for (const d of depts) {
    const r = rects[d.id];
    const solid = d.walls === 'solid';
    const doors = d.doors || [{ side: 's', at: 0.5 }];
    const sides = { n: [r.x0, r.z0, r.x1, r.z0], s: [r.x0, r.z1, r.x1, r.z1], w: [r.x0, r.z0, r.x0, r.z1], e: [r.x1, r.z0, r.x1, r.z1] };
    for (const [side, [x0, z0, x1, z1]] of Object.entries(sides)) {
      const alongX = side === 'n' || side === 's';
      const a0 = alongX ? x0 : z0, a1 = alongX ? x1 : z1;
      const fixed = alongX ? z0 : x0;
      const gaps = doors.filter((dr) => dr.side === side).map((dr) => { const c = a0 + (a1 - a0) * dr.at; return [c - DOOR / 2, c + DOOR / 2]; });
      const at = (t, y, w, h, dep, m) => (alongX ? box(statics, w, h, dep, m, t, y, fixed) : box(statics, dep, h, w, m, fixed, y, t));
      const pieces = [];
      let cur = a0;
      for (const [g0, g1] of gaps) { pieces.push([cur, g0]); cur = g1; }
      pieces.push([cur, a1]);
      for (const [p0, p1] of pieces) {
        const l = p1 - p0; if (l < 0.02) continue;
        const mid = (p0 + p1) / 2;
        if (solid) {
          at(mid, H / 2, l, H, TW + 0.04, M.wall);
          at(mid, 0.04, l, 0.08, TW + 0.06, M.baseboard);
        } else {
          at(mid, H / 2, l, H - 0.08, 0.02, M.glass);
          at(mid, 1.25, l, 0.32, 0.024, M.frosted);
          at(mid, 0.03, l, 0.06, 0.08, M.alu);
          at(mid, H - 0.03, l, 0.06, 0.08, M.alu);
          const n = Math.max(1, Math.round(l / 1.2));
          for (let i = 0; i <= n; i++) at(p0 + (l * i) / n, H / 2, 0.05, H, 0.08, M.alu);
        }
        if (alongX) block(p0, fixed - TW / 2, p1, fixed + TW / 2, true); else block(fixed - TW / 2, p0, fixed + TW / 2, p1, true);
      }
      for (const [g0, g1] of gaps) {
        const c = (g0 + g1) / 2;
        at(g0, 1.1, 0.06, 2.2, 0.14, M.darkMetal); at(g1, 1.1, 0.06, 2.2, 0.14, M.darkMetal);
        at(c, 2.23, DOOR + 0.06, 0.06, 0.14, M.darkMetal);
        at(c, (H + 2.26) / 2, DOOR, H - 2.26, solid ? TW + 0.04 : 0.02, solid ? M.wall : M.glass);
        // open sliding door leaf parked beside the opening, just inside the room
        const inward = side === 'n' || side === 'w' ? 1 : -1;
        const leafT = g1 + DOOR / 2 - 0.05;
        if (alongX) {
          box(statics, DOOR - 0.04, 2.15, 0.02, solid ? M.walnut : M.glass, leafT, 1.09, fixed + inward * 0.09);
          box(statics, DOOR - 0.04, 0.04, 0.04, M.darkMetal, leafT, 2.17, fixed + inward * 0.09);
          box(statics, 0.03, 0.4, 0.03, M.steel, leafT - DOOR / 2 + 0.1, 1.05, fixed + inward * 0.11);
        } else {
          box(statics, 0.02, 2.15, DOOR - 0.04, solid ? M.walnut : M.glass, fixed + inward * 0.09, 1.09, leafT);
          box(statics, 0.04, 0.04, DOOR - 0.04, M.darkMetal, fixed + inward * 0.09, 2.17, leafT);
          box(statics, 0.03, 0.4, 0.03, M.steel, fixed + inward * 0.11, 1.05, leafT - DOOR / 2 + 0.1);
        }
        // name sign above the door, on the corridor side
        const out = -inward;
        const signMat = texMat(T.roomSign(d.en, d.ar, d.color), 0.5);
        if (alongX) plane(statics, 0.9, 0.225, signMat, c, 2.55, fixed + out * 0.08, out > 0 ? 0 : Math.PI);
        else plane(statics, 0.9, 0.225, signMat, fixed + out * 0.08, 2.55, c, out > 0 ? Math.PI / 2 : -Math.PI / 2);
      }
    }
  }

  // ---------- desks for every agent in their department ----------
  const kindsFor = { eng: ['code', 'terminal'], sc: ['terminal', 'doc'], pd: ['design', 'doc'], mo: ['dash', 'doc'], rl: ['doc', 'code'] };
  for (const d of depts) {
    if (!kindsFor[d.id]) continue;
    const members = office.members.filter((m) => m.kind === 'agent' && m.dept === d.id).sort((a, b) => (a.order ?? 99) - (b.order ?? 99));
    const seats = deskLayout(rects[d.id], Math.max(2, members.length), { offsetZ: d.id === 'eng' ? 0.4 : 0.7 });
    seats.forEach((s, i) => {
      const seed = T.hash(members[i]?.id || `${d.id}${i}`);
      place(s.deskX, s.deskZ, s.ry + Math.PI, (g) => workstation(g, kindsFor[d.id], seed), [1.4, 0.75]);
      place(s.x, s.z, s.ry, (g) => chair(g));
      if (members[i]) desks[members[i].id] = { ...s, room: d.id };
    });
  }

  // ---------- room by room ----------
  const r = rects;
  // Engineering
  if (r.eng) {
    const e = r.eng;
    place(e.cx - 3, e.z0 + 0.06, 0, (g) => wallBoard(g, 2.6, 1.2, texMat(T.whiteboard('arch', 4), 0.35)));
    place(e.cx + 2.6, e.z0 + 0.06, 0, (g) => tv(g, 1.6, new THREE.MeshBasicMaterial({ map: T.screen('dash', 9), toneMapped: false })));
    place(e.x1 - 0.55, e.z0 + 0.75, -Math.PI / 2, serverRack, [0.95, 0.6]);
    place(e.x1 - 0.55, e.z0 + 1.75, -Math.PI / 2, serverRack, [0.95, 0.6]);
    place(e.x0 + 0.25, e.cz - 0.6, Math.PI / 2, (g) => bookshelf(g, 1.4, 2.0, 11), [1.4, 0.36]);
    place(e.x0 + 0.5, e.z1 - 0.5, 0, (g) => plant(g, 0, 0, 1.6, 'tall'), [0.5, 0.5]);
    place(e.x1 - 0.5, e.z1 - 0.5, 0, (g) => plant(g, 0, 0, 1, 'tree'), [0.5, 0.5]);
    place(e.x1 - 0.45, e.cz + 1.6, -Math.PI / 2, printer, [0.6, 0.55]);
  }
  // Security & Compliance
  if (r.sc) {
    const s = r.sc;
    for (let i = 0; i < 3; i++) place(s.x1 - 0.38, s.z0 + 0.8 + i * 0.5, -Math.PI / 2, filing, [0.46, 0.62]);
    place(s.cx, s.z0 + 0.08, 0, (g) => tv(g, 1.4, new THREE.MeshBasicMaterial({ map: T.screen('terminal', 5), toneMapped: false })));
    place(s.x0 + 0.5, s.z1 - 0.5, 0, (g) => plant(g, 0, 0, 1.3, 'tall'), [0.5, 0.5]);
    place(s.x0 + 0.06, s.cz - 1.2, Math.PI / 2, (g) => wallBoard(g, 1.6, 1.0, texMat(T.whiteboard('arch', 8), 0.35)));
  }
  // Product & Design
  if (r.pd) {
    const p = r.pd;
    place(p.x0 + 0.06, p.cz - 0.2, Math.PI / 2, (g) => wallBoard(g, 2.6, 1.25, texMat(T.whiteboard('kanban', 6), 0.35)));
    for (let i = 0; i < 3; i++) place(p.x1 - 0.04, p.cz - 1.6 + i * 1.2, -Math.PI / 2, (g) => artFrame(g, 0.6, 0.8, 30 + i));
    place(p.cx + 2.3, p.z0 + 1.4, 0, (g) => { rbox(g, 1.3, 0.04, 0.6, 0.015, M.oak, 0, 1.04, 0); cyl(g, 0.05, 0.05, 1.0, M.darkMetal, 0, 0.5, 0, 10); cyl(g, 0.3, 0.32, 0.03, M.darkMetal, 0, 0.015, 0, 20); box(g, 0.42, 0.003, 0.3, texMat(T.screen('design', 2), 0.6), -0.2, 1.065, 0); shadow(g, 1.6, 0.9); }, [1.3, 0.6]);
    place(p.cx + 1.85, p.z0 + 2.05, 0, stool, [0.36, 0.36]);
    place(p.cx + 2.75, p.z0 + 2.05, 0, stool, [0.36, 0.36]);
    place(p.x0 + 0.5, p.z0 + 0.5, 0, (g) => plant(g, 0, 0, 1.2, 'bush'), [0.45, 0.45]);
    place(p.x1 - 0.5, p.z1 - 0.5, 0, (g) => plant(g, 0, 0, 1, 'tree'), [0.5, 0.5]);
  }
  // Marketing & Ops
  if (r.mo) {
    const m = r.mo;
    place(m.x0 + 0.06, m.cz - 1.6, Math.PI / 2, (g) => wallBoard(g, 1.8, 1.15, texMat(T.mapBoard(), 0.5)));
    place(m.x1 - 0.22, m.cz - 1.6, -Math.PI / 2, (g) => bookshelf(g, 1.2, 1.2, 17), [1.2, 0.36]);
    place(m.x0 + 0.45, m.z1 - 0.45, 0, (g) => plant(g, 0, 0, 1.4, 'tall'), [0.45, 0.45]);
    place(m.x1 - 0.45, m.z1 - 0.45, 0, bin, [0.35, 0.35]);
  }
  // Research & Learning
  if (r.rl) {
    const l = r.rl;
    for (const z of [l.cz - 2.2, l.cz - 0.9]) { place(l.x0 + 0.22, z, Math.PI / 2, (g) => bookshelf(g, 1.2, 2.0, T.hash(`rlw${z}`)), [1.2, 0.36]); place(l.x1 - 0.22, z, -Math.PI / 2, (g) => bookshelf(g, 1.2, 2.0, T.hash(`rle${z}`)), [1.2, 0.36]); }
    place(l.x1 - 0.8, l.z1 - 0.8, -Math.PI * 0.75, (g) => sofa(g, 0.95, M.sofaGreen), [0.95, 0.88]);
    place(l.x1 - 0.35, l.z1 - 1.6, 0, floorLamp, [0.3, 0.3]);
    place(l.x0 + 0.45, l.z1 - 0.45, 0, (g) => plant(g, 0, 0, 1.1, 'bush'), [0.45, 0.45]);
  }
  // Founders office
  let spawn = { x: 0, z: 0 };
  if (r.fd) {
    const f = r.fd;
    const ids = office.members.filter((m) => m.kind === 'founder').sort((a, b) => a.order - b.order).map((m) => m.id);
    [f.x0 + 2.0, f.x0 + 4.3].forEach((x, i) => {
      const dz = f.z0 + 1.9;
      place(x, dz, Math.PI, (g) => {
        desk(g, 1.8, 0.85, M.walnut);
        monitor(g, -0.3, -0.24, 0.1, screenMat('dash', 7 + i));
        monitor(g, 0.3, -0.24, -0.1, screenMat('doc', 3 + i));
        rbox(g, 0.42, 0.018, 0.13, 0.006, M.plasticG, 0, 0.76, 0.12);
        rbox(g, 0.32, 0.015, 0.22, 0.01, M.alu, 0.55, 0.76, 0.05, -0.3);
        cyl(g, 0.04, 0.036, 0.1, M.plasticW, -0.6, 0.8, 0.1, 14);
      }, [1.8, 0.85]);
      const seat = { x, z: dz - 0.425 - 0.47, ry: 0, room: 'fd' };
      place(seat.x, seat.z, 0, (g) => chair(g, M.leather, true));
      if (ids[i]) founderDesks[ids[i]] = seat;
    });
    place(f.x0 + 2.8, f.z0 + 0.06, 0, (g) => { box(g, 2.45, 1.03, 0.02, M.alu, 0, 1.6, 0.01); plane(g, 2.4, 0.98, texMat(T.helpBoard(), 0.6), 0, 1.6, 0.022); });
    const mx = f.x1 - 1.6, mz = f.z1 - 2.0;
    place(mx, mz, 0, (g) => { roundTable(g, 0.65); plane(g, 2.8, 2.8, texMat(T.carpet('#a89a85', 5, [1, 1]), 0.95), 0, 0.006, 0, 0, -Math.PI / 2); }, [1.3, 1.3]);
    for (let i = 0; i < 4; i++) { const a = (i / 4) * Math.PI * 2 + Math.PI / 4; place(mx + Math.sin(a) * 0.95, mz + Math.cos(a) * 0.95, a + Math.PI, (g) => simpleChair(g, M.walnut)); }
    place(f.x1 - 0.06, mz, -Math.PI / 2, (g) => tv(g, 1.5, new THREE.MeshBasicMaterial({ map: T.boardTv(tasks, STATUS_LABEL), toneMapped: false })));
    place(f.x0 + 0.22, f.z1 - 1.4, Math.PI / 2, (g) => bookshelf(g, 1.4, 1.6, 23), [1.4, 0.36]);
    place(f.x0 + 0.45, f.z0 + 0.45, 0, (g) => plant(g, 0, 0, 1.4, 'tall'), [0.45, 0.45]);
    place(f.x1 - 0.5, f.z0 + 0.5, 0, (g) => plant(g, 0, 0, 1, 'tree'), [0.5, 0.5]);
    spawn = { x: f.x0 + 3.2, z: f.z0 + 3.3 };
  }
  // Break room: kitchen, lounge, dining, chat corner
  if (r.br) {
    const b = r.br;
    const kLen = b.d - 2.4;
    const kx = b.x1 - 0.32, kz = b.z0 + 0.6 + kLen / 2;
    place(kx, kz, -Math.PI / 2, (g) => kitchen(g, kLen), [kLen, 0.64]);
    place(b.x1 - 0.4, b.z1 - 1.05, -Math.PI / 2, fridge, [0.78, 0.72]);
    for (let i = 0; i < 3; i++) spots.push({ x: kx - 0.32 - 0.5, z: b.z0 + 1.4 + i * 1.5, ry: Math.PI / 2, pose: 'mug' });
    // lounge facing a TV on the west wall
    place(b.x0 + 0.06, b.cz, Math.PI / 2, (g) => tv(g, 1.8, new THREE.MeshBasicMaterial({ map: T.boardTv(tasks, STATUS_LABEL), toneMapped: false }), 1.4));
    const sx = b.x0 + 3.5;
    place(sx, b.cz, -Math.PI / 2, (g) => sofa(g, 2.3, M.sofaGrey), [2.3, 0.88]);
    for (const dz of [-0.72, 0, 0.72]) spots.push({ x: sx - 0.06, z: b.cz + dz, ry: -Math.PI / 2, pose: 'sit', approach: { x: sx - 0.85, z: b.cz + dz } });
    place(b.x0 + 1.9, b.cz, 0, (g) => { coffeeTable(g, 0.7, 1.2); plane(g, 3.0, 3.6, texMat(T.carpet('#8a7f70', 9, [1.5, 1.8]), 0.95), 0.3, 0.006, 0, 0, -Math.PI / 2); }, [0.7, 1.2]);
    for (const [dz, ry] of [[-1.6, 0], [1.6, Math.PI]]) {
      place(b.x0 + 1.9, b.cz + dz, ry, (g) => sofa(g, 0.95, M.sofaRust), [0.95, 0.88]);
      spots.push({ x: b.x0 + 1.9, z: b.cz + dz + (ry === 0 ? 0.06 : -0.06), ry, pose: "sit", approach: { x: b.x0 + 2.8, z: b.cz + dz } });
    }
    // dining table
    const tx = b.cx + 1.4, tz = b.cz + 0.3;
    place(tx, tz, 0, (g) => { rbox(g, 1.6, 0.04, 0.9, 0.015, M.oak, 0, 0.74, 0); for (const x of [-0.72, 0.72]) for (const z of [-0.36, 0.36]) cyl(g, 0.025, 0.02, 0.72, M.darkMetal, x, 0.36, z, 8); shadow(g, 2.0, 1.3); pendant(g, -0.4, 0); pendant(g, 0.4, 0); }, [1.6, 0.9]);
    for (const x of [-0.4, 0.4]) for (const [dz, ry] of [[-0.68, 0], [0.68, Math.PI]]) {
      place(tx + x, tz + dz, ry, (g) => simpleChair(g));
      spots.push({ x: tx + x, z: tz + dz + (ry === 0 ? -0.05 : 0.05), ry, pose: 'sit', approach: { x: tx + x, z: tz + dz * 1.9 } });
    }
    place(b.x0 + 0.4, b.z0 + 0.4, 0, waterCooler, [0.34, 0.34]);
    spots.push({ x: b.x0 + 1.4, z: b.z0 + 1.2, ry: Math.PI / 2, pose: 'talk' });
    spots.push({ x: b.x0 + 2.3, z: b.z0 + 1.2, ry: -Math.PI / 2, pose: 'talk' });
    place(b.x0 + 0.45, b.z1 - 0.45, 0, (g) => plant(g, 0, 0, 1, 'tree'), [0.5, 0.5]);
    place(b.cx - 0.9, b.z0 + 0.45, 0, (g) => plant(g, 0, 0, 1.3, 'bush'), [0.45, 0.45]);
    place(b.cx - 0.9, b.z1 - 0.45, 0, bin, [0.35, 0.35]);
  }
  // Reception and lobby
  {
    const lz0 = origin.z + origin.depth + B.margin;
    place(bcx, lz0 + 0.9, 0, (g) => { box(g, 5, H, 0.3, std('#2b211c', 0.8), 0, H / 2, 0); plane(g, 4.2, 1.575, new THREE.MeshBasicMaterial({ map: T.logo(), toneMapped: false }), 0, 1.75, 0.152); }, [5, 0.3]);
    wallBoxes.push(footprint(bcx, lz0 + 0.9, 5, 0.3));
    place(bcx, lz0 + 2.6, 0, (g) => { rbox(g, 3.0, 1.05, 0.7, 0.06, M.oak, 0, 0.525, 0); rbox(g, 3.1, 0.04, 0.5, 0.02, M.counter, 0, 1.07, 0.15); box(g, 3.0, 0.04, 0.01, M.lampGlow, 0, 0.2, 0.352); monitor(g, -0.6, -0.15, Math.PI, screenMat('doc', 4)); plant(g, 1.2, -0.1, 0.4, 'bush'); shadow(g, 3.4, 1.1); }, [3.0, 0.7]);
    const wx = bounds.x0 + 4.2, wz = lz0 + 3.0;
    place(wx, wz - 1.3, 0, (g) => sofa(g, 2.0, M.sofaGreen), [2.0, 0.88]);
    place(wx, wz + 1.3, Math.PI, (g) => sofa(g, 2.0, M.sofaGreen), [2.0, 0.88]);
    place(wx, wz, 0, (g) => { coffeeTable(g, 1.1, 0.6); plane(g, 3.2, 3.6, texMat(T.carpet('#7d8b86', 13, [1.6, 1.8]), 0.95), 0, 0.006, 0, 0, -Math.PI / 2); }, [1.1, 0.6]);
    for (const x of [bounds.x0 + 0.6, bounds.x1 - 0.6]) for (const z of [lz0 + 0.6, bounds.z1 - 0.6]) place(x, z, 0, (g) => plant(g, 0, 0, 1.2, 'tree'), [0.5, 0.5]);
    place(bcx - 2.2, bounds.z1 - 0.6, 0, (g) => plant(g, 0, 0, 1.5, 'tall'), [0.5, 0.5]);
    place(bcx + 2.2, bounds.z1 - 0.6, 0, (g) => plant(g, 0, 0, 1.5, 'tall'), [0.5, 0.5]);
    for (let i = 0; i < 3; i++) place(bounds.x1 - 3.4 + i * 1.0, lz0 + 0.06, 0, (g) => artFrame(g, 0.7, 0.9, 50 + i));
  }
  // Corridor details
  place(bounds.x0 + 0.5, bounds.z0 + 0.5, 0, (g) => plant(g, 0, 0, 1.3, 'tree'), [0.5, 0.5]);
  place(bounds.x1 - 0.5, bounds.z0 + 0.5, 0, (g) => plant(g, 0, 0, 1.3, 'tree'), [0.5, 0.5]);
  if (r.eng && r.sc) place((r.eng.x1 + r.sc.x0) / 2, r.eng.z0 + 0.5, 0, (g) => plant(g, 0, 0, 1.5, 'tall'), [0.45, 0.45]);

  // ---------- outside: ground and skyline ----------
  const outside = new THREE.Mesh(new THREE.PlaneGeometry(300, 300), std('#9aa68a', 1));
  outside.rotation.x = -Math.PI / 2; outside.position.y = -0.02; extras.add(outside);
  const sky = new THREE.Mesh(new THREE.CylinderGeometry(80, 80, 40, 48, 1, true), new THREE.MeshBasicMaterial({ map: T.skyline(), side: THREE.BackSide, toneMapped: false, fog: false }));
  sky.position.y = 14; extras.add(sky);

  const merged = mergeByMaterial(statics);
  return { merged, extras, floors, nav, wallBoxes, rects, bounds, desks, founderDesks, spots, spawn, height: H, origin };
}

/** Merge every static mesh that shares a material into one, so the office draws in few calls. */
function mergeByMaterial(root) {
  root.updateMatrixWorld(true);
  const buckets = new Map();
  root.traverse((o) => {
    if (!o.isMesh) return;
    let b = buckets.get(o.material);
    if (!b) { b = []; buckets.set(o.material, b); }
    const g = o.geometry.index ? o.geometry.toNonIndexed() : o.geometry.clone();
    for (const name of Object.keys(g.attributes)) if (!['position', 'normal', 'uv'].includes(name)) g.deleteAttribute(name);
    if (!g.attributes.normal) g.computeVertexNormals();
    if (!g.attributes.uv) g.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(g.attributes.position.count * 2), 2));
    g.clearGroups();
    g.applyMatrix4(o.matrixWorld);
    b.push(g);
    o.geometry.dispose();
  });
  const out = new THREE.Group();
  for (const [m, geos] of buckets) {
    const mesh = new THREE.Mesh(mergeGeometries(geos, false), m);
    if (m.transparent) mesh.renderOrder = 2;
    out.add(mesh);
    for (const g of geos) g.dispose();
  }
  return out;
}
