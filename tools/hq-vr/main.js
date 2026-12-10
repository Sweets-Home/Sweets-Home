// Sweets＠Home HQ · WebXR office prototype.
// Desktop: WASD + drag to look, click to inspect or jump. Headset: trigger to teleport or inspect,
// left stick to walk, right stick to snap-turn. Data is read-only from office.json and tasks.json.
import * as THREE from 'three';
import { VRButton } from 'three/addons/webxr/VRButton.js';
import {
  STATUS_LABEL, isOpen, officeOrigin, roomOf, roomRect, seatPositions, tasksFor, validateData,
} from './logic.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SKIN = ['#f1c7a5', '#d9a27c', '#b97c56', '#8d5a3b', '#e8b896', '#6f452c'];
const FONT = '"Segoe UI", system-ui, sans-serif';
const SETTINGS_KEY = 'hqvr.founder.v1';

function fatal(msg) {
  $('#fatalMsg').textContent = msg;
  $('#fatal').style.display = 'grid';
  $('#hud').style.display = 'none';
}

async function loadJson(url) {
  const r = await fetch(url, { cache: 'no-store' });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
}

let office, taskExport;
try {
  [office, taskExport] = await Promise.all([loadJson('office.json'), loadJson('tasks.json')]);
} catch (e) {
  fatal(`Could not read office.json or tasks.json (${e.message}). Serve this folder over http, for example "node tools/hq-vr/serve.mjs", instead of opening the file directly.`);
}
const problems = office ? validateData(office, taskExport.tasks) : ['no data'];
if (office && problems.length) fatal(`The data files have problems: ${problems.join('; ')}`);
if (!problems.length) start();

function start() {
  const tasks = taskExport.tasks;
  const unit = office.unit;
  const depts = office.departments;
  const dept = (id) => depts.find((d) => d.id === id) || depts[0];
  const roomIds = depts.map((d) => d.id);
  const origin = officeOrigin(office);
  const rects = Object.fromEntries(depts.map((d) => [d.id, roomRect(d.room, unit, origin)]));
  const founders = office.members.filter((m) => m.kind === 'founder');

  // ---------- settings ----------
  const defaults = { who: founders[0]?.id ?? 'founder-1', label: '', shirt: '#5a3828', skin: SKIN[1], hair: '#2b1d14' };
  let settings = { ...defaults };
  try { settings = { ...defaults, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') }; } catch { /* keep defaults */ }
  if (!founders.some((f) => f.id === settings.who)) settings.who = defaults.who;
  const me = () => founders.find((f) => f.id === settings.who);
  const myLabel = () => settings.label.trim() || me()?.name || 'Founder';

  // ---------- renderer, scene, rig ----------
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.xr.enabled = true;
  renderer.xr.setReferenceSpaceType('local-floor');
  document.body.appendChild(renderer.domElement);
  const vrButton = VRButton.createButton(renderer);
  document.body.appendChild(vrButton);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#efe6da');
  scene.fog = new THREE.Fog('#efe6da', 30, 70);
  scene.add(new THREE.HemisphereLight('#fffaf2', '#b9a58f', 2.2));
  const sun = new THREE.DirectionalLight('#ffffff', 1.4);
  sun.position.set(8, 20, 10);
  scene.add(sun);

  const camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.05, 120);
  const rig = new THREE.Group(); // moving the rig moves the founder (desktop and headset)
  rig.add(camera);
  scene.add(rig);
  let pitch = -0.1;
  let thirdPerson = true;

  const mix = (hex, t) => new THREE.Color(hex).lerp(new THREE.Color('#ffffff'), t);
  const std = (color, extra = {}) => new THREE.MeshStandardMaterial({ color, roughness: 0.8, ...extra });

  // ---------- text on canvas ----------
  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, w, h, r); else ctx.rect(x, y, w, h);
  }
  function nameTag(name, sub, color) {
    const c = document.createElement('canvas');
    c.width = 512; c.height = 150;
    const ctx = c.getContext('2d');
    ctx.fillStyle = 'rgba(251,247,241,0.94)';
    roundRect(ctx, 4, 4, 504, 142, 26); ctx.fill();
    ctx.fillStyle = color; roundRect(ctx, 4, 4, 20, 142, 10); ctx.fill();
    ctx.fillStyle = '#2a211b'; ctx.font = `600 58px ${FONT}`; ctx.textBaseline = 'middle';
    ctx.fillText(name, 44, 52, 450);
    ctx.fillStyle = '#6d625a'; ctx.font = `32px ${FONT}`;
    ctx.fillText(sub, 44, 112, 450);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthWrite: false }));
    s.scale.set(1.15, 0.34, 1);
    return s;
  }
  function roomSign(d) {
    const c = document.createElement('canvas');
    c.width = 1024; c.height = 220;
    const ctx = c.getContext('2d');
    ctx.fillStyle = d.color; roundRect(ctx, 0, 0, 1024, 220, 40); ctx.fill();
    ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = `600 92px ${FONT}`; ctx.fillText(d.en, 512, 82, 980);
    ctx.font = `60px ${FONT}`; ctx.direction = 'rtl'; ctx.fillText(d.ar, 512, 168, 980);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex }));
    s.scale.set(4.2, 0.9, 1);
    return s;
  }

  // ---------- building ----------
  const floors = []; // teleport targets
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(origin.width + 10, origin.depth + 10), std('#ddd3c4'));
  ground.rotation.x = -Math.PI / 2;
  scene.add(ground); floors.push(ground);

  const WALL_H = 1.0, DOOR = 1.8, T = 0.1;
  function wall(x0, z0, x1, z1, mat) {
    const len = Math.hypot(x1 - x0, z1 - z0), seg = (len - DOOR) / 2;
    const alongX = Math.abs(z1 - z0) < 1e-6;
    for (const k of [0, 1]) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(alongX ? seg : T, WALL_H, alongX ? T : seg), mat);
      const f = k === 0 ? seg / 2 / len : 1 - seg / 2 / len;
      m.position.set(x0 + (x1 - x0) * f, WALL_H / 2, z0 + (z1 - z0) * f);
      scene.add(m);
    }
  }
  for (const d of depts) {
    const r = rects[d.id];
    const floor = new THREE.Mesh(new THREE.BoxGeometry(r.w, 0.04, r.d), std(mix(d.color, 0.72)));
    floor.position.set(r.cx, 0.02, r.cz);
    scene.add(floor); floors.push(floor);
    const wm = std(mix(d.color, 0.25));
    wall(r.x0, r.z0, r.x1, r.z0, wm); wall(r.x0, r.z1, r.x1, r.z1, wm);
    wall(r.x0, r.z0, r.x0, r.z1, wm); wall(r.x1, r.z0, r.x1, r.z1, wm);
    const sign = roomSign(d);
    sign.position.set(r.cx, 3.1, r.cz - r.d / 2 + 0.4);
    scene.add(sign);
  }

  // Break room furniture
  {
    const r = rects.br;
    const sofa = std('#9c8f7f');
    for (const dz of [-1, 1]) {
      const s = new THREE.Mesh(new THREE.BoxGeometry(2.6, 0.45, 0.8), sofa);
      s.position.set(r.x0 + 1.8, 0.23, r.cz + dz * 2.2); scene.add(s);
    }
    const table = new THREE.Mesh(new THREE.CylinderGeometry(0.6, 0.6, 0.05, 32), std('#e9e1d5'));
    table.position.set(r.x0 + 1.8, 0.45, r.cz); scene.add(table);
    const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.45), std('#6d625a'));
    leg.position.set(r.x0 + 1.8, 0.22, r.cz); scene.add(leg);
  }

  // Help board in the Founders room (visible in the headset, where the HTML overlay is not)
  {
    const r = rects.fd;
    const c = document.createElement('canvas'); c.width = 1024; c.height = 420;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fbf7f1'; roundRect(ctx, 0, 0, 1024, 420, 30); ctx.fill();
    ctx.fillStyle = '#2a211b'; ctx.font = `600 54px ${FONT}`; ctx.fillText('In the headset', 40, 80);
    ctx.font = `40px ${FONT}`; ctx.fillStyle = '#4a3f37';
    ['Trigger at the floor: teleport there', 'Trigger at a person: role and tasks', 'Trigger at the sky: close the card',
      'Left stick: walk · Right stick: turn'].forEach((l, i) => ctx.fillText(l, 40, 160 + i * 64));
    const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace;
    const board = new THREE.Mesh(new THREE.PlaneGeometry(2.4, 0.98), new THREE.MeshBasicMaterial({ map: tex }));
    board.position.set(r.x0 + 1.6, 1.6, r.z0 + 0.12);
    scene.add(board);
  }

  // ---------- people ----------
  function buildAgent(m) {
    const color = dept(m.dept).color;
    const g = new THREE.Group();
    const pad = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.36, 0.06, 24), std('#3a3f4b'));
    pad.position.y = 0.03; g.add(pad);
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.36, 0.025, 8, 40),
      new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.6 }));
    ring.rotation.x = -Math.PI / 2; ring.position.y = 0.08; g.add(ring);
    const bot = new THREE.Group(); g.add(bot);
    const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.22, 0.45, 6, 16), std(color, { roughness: 0.45, metalness: 0.15 }));
    body.position.y = 0.78; bot.add(body);
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.2, 24, 16), std('#e9ecf2', { roughness: 0.35, metalness: 0.3 }));
    head.position.y = 1.4; bot.add(head);
    const glow = new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 1.3 });
    const visor = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.08, 0.06), glow);
    visor.position.set(0, 1.42, 0.17); bot.add(visor);
    const antenna = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, 0.16), std('#9aa1ad'));
    antenna.position.y = 1.66; bot.add(antenna);
    const tip = new THREE.Mesh(new THREE.SphereGeometry(0.035, 12, 8), glow);
    tip.position.y = 1.76; bot.add(tip);
    const tag = nameTag(m.name, `AI · ${m.role_en}`, color);
    tag.position.y = 2.1; g.add(tag);
    return { group: g, bot, ring };
  }

  function buildHuman({ shirt, skin, hair, label, sub }) {
    const g = new THREE.Group();
    const pants = std('#2d3142');
    for (const x of [-0.1, 0.1]) {
      const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.07, 0.82, 12), pants);
      leg.position.set(x, 0.41, 0); g.add(leg);
    }
    const shirtMat = std(shirt);
    const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.2, 0.36, 6, 16), shirtMat);
    torso.scale.set(1.15, 1, 0.8); torso.position.y = 1.14; g.add(torso);
    const skinMat = std(skin);
    for (const x of [-0.29, 0.29]) {
      const arm = new THREE.Mesh(new THREE.CapsuleGeometry(0.055, 0.46, 4, 10), shirtMat);
      arm.position.set(x, 1.1, 0); g.add(arm);
      const hand = new THREE.Mesh(new THREE.SphereGeometry(0.06, 12, 8), skinMat);
      hand.position.set(x, 0.8, 0); g.add(hand);
    }
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.15, 24, 16), skinMat);
    head.position.y = 1.6; g.add(head);
    const hairM = new THREE.Mesh(new THREE.SphereGeometry(0.16, 24, 16, 0, Math.PI * 2, 0, Math.PI * 0.55), std(hair));
    hairM.position.set(0, 1.62, -0.015); g.add(hairM);
    const badge = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 0.012, 20),
      new THREE.MeshStandardMaterial({ color: '#e2b13c', emissive: '#e2b13c', emissiveIntensity: 0.5, metalness: 0.6 }));
    badge.rotation.x = Math.PI / 2; badge.position.set(0.1, 1.3, 0.17); g.add(badge);
    const tag = nameTag(label, sub, shirt);
    tag.position.y = 2.05; g.add(tag);
    return { group: g, headParts: [head, hairM], tag };
  }

  function buildDesk() {
    const g = new THREE.Group();
    const wood = std('#c8ab88'), dark = std('#4b4038');
    const top = new THREE.Mesh(new THREE.BoxGeometry(1.15, 0.05, 0.55), wood);
    top.position.y = 0.74; g.add(top);
    for (const x of [-0.53, 0.53]) {
      const side = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.72, 0.5), wood);
      side.position.set(x, 0.36, 0); g.add(side);
    }
    const screen = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.3, 0.03), dark);
    screen.position.set(0, 0.98, 0.12); g.add(screen);
    const glow = new THREE.Mesh(new THREE.PlaneGeometry(0.46, 0.26), new THREE.MeshBasicMaterial({ color: '#cfe0ff' }));
    glow.position.set(0, 0.98, 0.1); glow.rotation.y = Math.PI; g.add(glow); // screen faces the agent
    return g;
  }

  const people = new THREE.Group();
  scene.add(people);
  let entries = []; // { member, group, ring?, bot?, hit }
  let hitMeshes = [];
  const hitMat = new THREE.MeshBasicMaterial({ visible: false });

  function buildPeople() {
    people.clear();
    entries = []; hitMeshes = [];
    const byRoom = {};
    for (const m of [...office.members].sort((a, b) => (a.order ?? 99) - (b.order ?? 99))) {
      if (m.id === settings.who) continue; // that founder is you
      (byRoom[roomOf(m, tasks, roomIds)] ||= []).push(m);
    }
    for (const [roomId, list] of Object.entries(byRoom)) {
      let area = rects[roomId];
      // Founders room: the other founder stands in the east half; you arrive in the west half.
      if (roomId === 'fd') area = { ...area, x0: area.cx, w: area.w / 2, cx: (area.cx + area.x1) / 2 };
      const seats = seatPositions(area, list.length, roomId === 'br' ? 1.6 : 1.9);
      list.forEach((m, i) => {
        const { x, z } = seats[i];
        let e;
        if (m.kind === 'founder') {
          const h = buildHuman({ shirt: '#5a3828', skin: SKIN[2], hair: '#2b1d14', label: m.name, sub: 'Founder · not connected' });
          e = { member: m, group: h.group };
        } else {
          e = { member: m, ...buildAgent(m) };
        }
        e.group.position.set(x, 0, z);
        e.phase = i * 0.7;
        if (roomId !== 'br' && roomId !== 'fd') {
          const desk = buildDesk();
          desk.position.set(x, 0, z + 0.62);
          people.add(desk);
        }
        const hit = new THREE.Mesh(new THREE.CylinderGeometry(0.45, 0.45, 2.0, 8), hitMat);
        hit.position.y = 1.0; hit.userData.entry = e;
        e.group.add(hit); hitMeshes.push(hit);
        people.add(e.group); entries.push(e);
      });
    }
  }

  // ---------- my avatar ----------
  let myAvatar = null;
  function buildMyAvatar() {
    if (myAvatar) rig.remove(myAvatar.group);
    myAvatar = buildHuman({ shirt: settings.shirt, skin: settings.skin, hair: settings.hair, label: myLabel(), sub: `You · ${me()?.role_en ?? 'Founder'}` });
    myAvatar.group.rotation.y = Math.PI; // face where the camera looks (-z)
    rig.add(myAvatar.group);
    applyView();
  }

  function applyView() {
    const inXR = renderer.xr.isPresenting;
    if (myAvatar) {
      myAvatar.group.visible = inXR || thirdPerson;
      for (const p of myAvatar.headParts) p.visible = !inXR;
      myAvatar.tag.visible = !inXR;
    }
    if (!inXR) {
      camera.position.set(0, thirdPerson ? 2.35 : 1.6, thirdPerson ? 3.2 : 0);
      camera.rotation.set(pitch - (thirdPerson ? 0.22 : 0), 0, 0, 'YXZ');
    }
    $('#toggleView').textContent = thirdPerson ? 'First person' : 'Third person';
  }

  // ---------- inspect card ----------
  const PANEL_W = 1024, PANEL_H = 700;
  const panelCanvas = document.createElement('canvas');
  panelCanvas.width = PANEL_W; panelCanvas.height = PANEL_H;
  const panelTex = new THREE.CanvasTexture(panelCanvas);
  panelTex.colorSpace = THREE.SRGBColorSpace;
  const panel3d = new THREE.Mesh(new THREE.PlaneGeometry(1.2, 1.2 * PANEL_H / PANEL_W),
    new THREE.MeshBasicMaterial({ map: panelTex, transparent: true }));
  panel3d.visible = false;
  scene.add(panel3d);
  let inspected = null;

  function describe(m) {
    const d = dept(m.dept);
    return {
      name: m.name, role: m.role_en, roleAr: m.role_ar, desc: m.desc, color: d.color,
      line: m.kind === 'founder'
        ? `Founder · ${d.en}`
        : `AI agent · ${d.en} · model ${m.model || 'inherit'} · .claude/agents/${m.agent}.md`,
      where: dept(roomOf(m, tasks, roomIds)).en,
      tasks: tasksFor(tasks, m.id),
    };
  }

  function wrapLines(ctx, text, maxW, maxLines) {
    const words = String(text || '').split(/\s+/);
    const lines = []; let line = '';
    for (const w of words) {
      const next = line ? `${line} ${w}` : w;
      if (ctx.measureText(next).width > maxW && line) { lines.push(line); line = w; } else line = next;
    }
    if (line) lines.push(line);
    if (lines.length > maxLines) { lines.length = maxLines; lines[maxLines - 1] += ' …'; }
    return lines;
  }

  function drawPanel(info) {
    const ctx = panelCanvas.getContext('2d');
    ctx.clearRect(0, 0, PANEL_W, PANEL_H);
    ctx.fillStyle = 'rgba(251,247,241,0.97)'; roundRect(ctx, 0, 0, PANEL_W, PANEL_H, 36); ctx.fill();
    ctx.fillStyle = info.color; roundRect(ctx, 0, 0, PANEL_W, 18, 9); ctx.fill();
    ctx.textBaseline = 'alphabetic'; ctx.direction = 'ltr'; ctx.textAlign = 'left';
    ctx.fillStyle = '#2a211b'; ctx.font = `600 64px ${FONT}`; ctx.fillText(info.name, 44, 96);
    ctx.font = `38px ${FONT}`; ctx.fillText(info.role, 44, 148, 940);
    ctx.fillStyle = '#6d625a'; ctx.font = `30px ${FONT}`; ctx.fillText(info.line, 44, 192, 940);
    ctx.save(); ctx.direction = 'rtl'; ctx.textAlign = 'right'; ctx.font = `32px ${FONT}`;
    ctx.fillText(info.roleAr || '', PANEL_W - 44, 96, 520); ctx.restore();
    ctx.fillStyle = '#4a3f37'; ctx.font = `30px ${FONT}`;
    wrapLines(ctx, info.desc, 936, 2).forEach((l, i) => ctx.fillText(l, 44, 246 + i * 40));
    ctx.fillStyle = '#2a211b'; ctx.font = `600 34px ${FONT}`;
    ctx.fillText(`Tasks (${info.tasks.filter(isOpen).length} open) · in ${info.where}`, 44, 348);
    const shown = info.tasks.slice(0, 6);
    if (!shown.length) { ctx.font = `30px ${FONT}`; ctx.fillStyle = '#6d625a'; ctx.fillText('No tasks assigned.', 44, 400); }
    shown.forEach((t, i) => {
      const y = 400 + i * 50;
      const label = STATUS_LABEL[t.status] || t.status;
      ctx.font = `26px ${FONT}`;
      const pw = ctx.measureText(label).width + 28;
      ctx.fillStyle = isOpen(t) ? '#dbe6ff' : '#efe6da'; roundRect(ctx, 44, y - 30, pw, 40, 20); ctx.fill();
      ctx.fillStyle = '#2a211b'; ctx.fillText(label, 58, y - 2);
      ctx.font = `600 28px ${FONT}`; ctx.fillStyle = t.priority === 'P0' ? '#b3261e' : '#2a211b';
      ctx.fillText(`${t.priority} ${t.code}`, 60 + pw, y - 2);
      const codeW = ctx.measureText(`${t.priority} ${t.code}`).width;
      ctx.font = `28px ${FONT}`; ctx.fillStyle = '#2a211b';
      ctx.fillText(t.title, 76 + pw + codeW, y - 2, PANEL_W - 120 - pw - codeW);
    });
    if (info.tasks.length > 6) { ctx.fillStyle = '#6d625a'; ctx.font = `26px ${FONT}`; ctx.fillText(`+ ${info.tasks.length - 6} more`, 44, 690 - 26); }
    ctx.fillStyle = '#8a7e74'; ctx.font = `24px ${FONT}`;
    ctx.fillText(`Read-only · tasks.json exported ${taskExport.exportedAt || 'unknown'}`, 44, PANEL_H - 22);
    panelTex.needsUpdate = true;
  }

  function renderHtmlPanel(info) {
    const items = info.tasks.map((t) => `<li><span class="pill${isOpen(t) ? ' open' : ''}">${esc(STATUS_LABEL[t.status] || t.status)}</span><span class="pill${t.priority === 'P0' ? ' p0' : ''}">${esc(t.priority)}</span><strong>${esc(t.code)}</strong> ${esc(t.title)}</li>`).join('');
    $('#panel').innerHTML = `<button class="close" type="button" aria-label="Close details">Close</button>
      <h2><span class="swatch" style="background:${esc(info.color)}"></span>${esc(info.name)}</h2>
      <p class="role">${esc(info.role)}</p><p class="ar" dir="rtl" lang="ar">${esc(info.roleAr)}</p>
      <p class="meta">${esc(info.line)}</p><p>${esc(info.desc)}</p>
      <strong>Tasks (${info.tasks.filter(isOpen).length} open) · in ${esc(info.where)}</strong>
      <ul>${items || '<li>No tasks assigned.</li>'}</ul>
      <p class="meta">Read-only. Tasks from tasks.json, exported ${esc(taskExport.exportedAt || 'unknown')}.</p>`;
    $('#panel').style.display = 'block';
    $('#panel .close').addEventListener('click', closeInspect);
  }

  const camWorld = new THREE.Vector3(), camDir = new THREE.Vector3();
  function inspect(entry) {
    inspected = entry;
    const info = describe(entry.member);
    if (renderer.xr.isPresenting) {
      drawPanel(info);
      camera.getWorldPosition(camWorld); camera.getWorldDirection(camDir);
      camDir.y = 0; camDir.normalize();
      panel3d.position.copy(camWorld).addScaledVector(camDir, 1.15);
      panel3d.position.y = camWorld.y - 0.1;
      panel3d.lookAt(camWorld.x, panel3d.position.y, camWorld.z);
      panel3d.visible = true;
    } else {
      renderHtmlPanel(info);
    }
  }
  function closeInspect() {
    inspected = null;
    panel3d.visible = false;
    $('#panel').style.display = 'none';
  }

  // ---------- movement ----------
  const bounds = { x0: origin.x - 3, x1: origin.x + origin.width + 3, z0: origin.z - 3, z1: origin.z + origin.depth + 3 };
  const clampRig = () => {
    rig.position.x = THREE.MathUtils.clamp(rig.position.x, bounds.x0, bounds.x1);
    rig.position.z = THREE.MathUtils.clamp(rig.position.z, bounds.z0, bounds.z1);
  };
  /** Put the founder at (x, z). In the headset the head lands there; on desktop the avatar does. */
  function teleportTo(x, z, yaw) {
    if (yaw !== undefined && !renderer.xr.isPresenting) rig.rotation.y = yaw;
    if (renderer.xr.isPresenting) {
      camera.getWorldPosition(camWorld);
      rig.position.x += x - camWorld.x;
      rig.position.z += z - camWorld.z;
    } else {
      rig.position.set(x, 0, z);
    }
    clampRig();
  }
  function goToRoom(id) {
    const r = rects[id];
    if (id === 'fd') teleportTo(r.x0 + r.w * 0.3, r.z1 - 0.8, 0);
    else teleportTo(r.cx, r.z1 + (id === 'br' ? -1.2 : 1.0), 0);
  }
  /** Turn around the head so the view does not swing sideways in room-scale VR. */
  function snapTurn(angle) {
    const before = new THREE.Vector3(); camera.getWorldPosition(before);
    rig.rotation.y += angle; rig.updateMatrixWorld(true);
    const after = new THREE.Vector3(); camera.getWorldPosition(after);
    rig.position.x += before.x - after.x; rig.position.z += before.z - after.z;
  }

  // Desktop input
  const keys = new Set();
  window.addEventListener('keydown', (e) => {
    if (e.target.closest && e.target.closest('input, select, textarea')) return;
    keys.add(e.code);
    if (e.code === 'KeyV') { thirdPerson = !thirdPerson; applyView(); }
    if (e.code === 'Escape') { closeInspect(); $('#settings').style.display = 'none'; }
    const n = Number(e.key);
    if (n >= 1 && n <= depts.length) goToRoom(depts[n - 1].id);
  });
  window.addEventListener('keyup', (e) => keys.delete(e.code));
  window.addEventListener('blur', () => keys.clear());

  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  let drag = null;
  let hovered = null;
  const canvas = renderer.domElement;
  function pick(clientX, clientY) {
    ndc.set((clientX / window.innerWidth) * 2 - 1, -(clientY / window.innerHeight) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    return raycaster.intersectObjects([...hitMeshes, ...floors], false)[0] || null;
  }
  canvas.addEventListener('pointerdown', (e) => {
    drag = { x: e.clientX, y: e.clientY, moved: 0 };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (drag) {
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      drag.moved += Math.abs(dx) + Math.abs(dy);
      drag.x = e.clientX; drag.y = e.clientY;
      rig.rotation.y -= dx * 0.005;
      pitch = THREE.MathUtils.clamp(pitch - dy * 0.004, -1.1, 0.9);
      applyView();
      return;
    }
    const hit = pick(e.clientX, e.clientY);
    setHover(hit?.object.userData.entry || null);
    canvas.style.cursor = hit ? 'pointer' : 'default';
  });
  canvas.addEventListener('pointerup', (e) => {
    const wasClick = drag && drag.moved < 6;
    drag = null;
    if (!wasClick) return;
    const hit = pick(e.clientX, e.clientY);
    if (!hit) return;
    if (hit.object.userData.entry) inspect(hit.object.userData.entry);
    else { teleportTo(hit.point.x, hit.point.z); }
  });

  function setHover(entry) {
    if (hovered === entry) return;
    hovered = entry;
    const hint = $('#hint');
    if (entry && !renderer.xr.isPresenting) {
      hint.textContent = `${entry.member.name} · ${entry.member.role_en} · click for tasks`;
      hint.style.display = 'block';
    } else hint.style.display = 'none';
  }

  // ---------- headset controllers ----------
  const controllers = [];
  const rayGeom = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -1)]);
  for (let i = 0; i < 2; i++) {
    const c = renderer.xr.getController(i);
    const line = new THREE.Line(rayGeom, new THREE.LineBasicMaterial({ color: '#ffffff' }));
    line.scale.z = 6; c.add(line);
    const nub = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.03, 0.1), std('#3a3f4b'));
    c.add(nub);
    const marker = new THREE.Mesh(new THREE.RingGeometry(0.22, 0.3, 32), new THREE.MeshBasicMaterial({ color: '#7b4e33', side: THREE.DoubleSide }));
    marker.rotation.x = -Math.PI / 2; marker.visible = false; scene.add(marker);
    c.userData = { line, marker, entry: null, point: null };
    c.addEventListener('selectend', () => {
      const u = c.userData;
      if (u.entry) inspect(u.entry);
      else if (u.point) { closeInspect(); teleportTo(u.point.x, u.point.z); }
      else closeInspect();
    });
    rig.add(c);
    controllers.push(c);
  }
  const tmpMat = new THREE.Matrix4();
  function updateController(c) {
    const u = c.userData;
    tmpMat.identity().extractRotation(c.matrixWorld);
    raycaster.ray.origin.setFromMatrixPosition(c.matrixWorld);
    raycaster.ray.direction.set(0, 0, -1).applyMatrix4(tmpMat);
    raycaster.far = 40;
    const hit = raycaster.intersectObjects([...hitMeshes, ...floors], false)[0];
    raycaster.far = Infinity;
    u.entry = hit?.object.userData.entry || null;
    u.point = !u.entry && hit ? hit.point.clone() : null;
    u.line.scale.z = hit ? hit.distance : 6;
    u.line.material.color.set(u.entry ? '#e2b13c' : u.point ? '#ffffff' : '#9a8f86');
    u.marker.visible = !!u.point;
    if (u.point) u.marker.position.set(u.point.x, 0.05, u.point.z);
    return u.entry;
  }

  let snapLatched = false;
  const fwd = new THREE.Vector3(), right = new THREE.Vector3();
  function xrSticks(dt) {
    const session = renderer.xr.getSession();
    if (!session) return;
    for (const src of session.inputSources) {
      const gp = src.gamepad;
      if (!gp || gp.axes.length < 4) continue;
      const ax = gp.axes[2], ay = gp.axes[3];
      if (src.handedness === 'right') {
        if (!snapLatched && Math.abs(ax) > 0.7) { snapTurn(-Math.sign(ax) * Math.PI / 6); snapLatched = true; }
        if (Math.abs(ax) < 0.3) snapLatched = false;
      } else if (Math.hypot(ax, ay) > 0.2) {
        camera.getWorldDirection(fwd); fwd.y = 0; fwd.normalize();
        right.set(-fwd.z, 0, fwd.x);
        rig.position.addScaledVector(fwd, -ay * 2.2 * dt).addScaledVector(right, ax * 2.2 * dt);
        clampRig();
      }
    }
  }

  renderer.xr.addEventListener('sessionstart', () => {
    $('#panel').style.display = 'none'; $('#settings').style.display = 'none'; $('#hint').style.display = 'none';
    rig.position.y = 0;
    applyView();
    if (inspected) inspect(inspected);
  });
  renderer.xr.addEventListener('sessionend', () => {
    panel3d.visible = false;
    for (const c of controllers) c.userData.marker.visible = false;
    applyView();
  });

  // ---------- settings panel ----------
  const form = $('#settings');
  $('#sWho').innerHTML = founders.map((f) => `<option value="${esc(f.id)}">${esc(f.name)} · ${esc(f.role_en)}</option>`).join('');
  let pendingSkin = settings.skin;
  function fillForm() {
    $('#sWho').value = settings.who; $('#sLabel').value = settings.label; $('#sLabel').placeholder = me()?.name || 'Founder';
    $('#sShirt').value = settings.shirt; $('#sHair').value = settings.hair;
    pendingSkin = settings.skin;
    $('#skins').innerHTML = SKIN.map((s, i) => `<button type="button" data-skin="${s}" aria-label="Skin tone ${i + 1}" aria-pressed="${s === pendingSkin}" style="background:${s}"></button>`).join('');
  }
  $('#skins').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-skin]'); if (!b) return;
    pendingSkin = b.dataset.skin;
    for (const x of $('#skins').children) x.setAttribute('aria-pressed', String(x.dataset.skin === pendingSkin));
  });
  $('#openSettings').addEventListener('click', () => { fillForm(); form.style.display = 'block'; $('#sWho').focus(); });
  $('#closeSettings').addEventListener('click', () => { form.style.display = 'none'; });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    settings = { who: $('#sWho').value, label: $('#sLabel').value.slice(0, 24), shirt: $('#sShirt').value, skin: pendingSkin, hair: $('#sHair').value };
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* private mode: keep for this visit */ }
    closeInspect();
    buildPeople();
    buildMyAvatar();
    form.style.display = 'none';
  });
  $('#toggleView').addEventListener('click', () => { thirdPerson = !thirdPerson; applyView(); });
  $('#rooms').innerHTML = depts.map((d, i) => `<button type="button" data-room="${d.id}" aria-keyshortcuts="${i + 1}"><span class="swatch" style="background:${d.color}"></span>${esc(d.en)}</button>`).join('');
  $('#rooms').addEventListener('click', (e) => { const b = e.target.closest('button[data-room]'); if (b) goToRoom(b.dataset.room); });

  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight; camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });

  // ---------- loop ----------
  buildPeople();
  buildMyAvatar();
  goToRoom('fd');
  const clock = new THREE.Clock();
  const v = new THREE.Vector3();
  renderer.setAnimationLoop(() => {
    const dt = Math.min(clock.getDelta(), 0.1), t = clock.elapsedTime;
    if (renderer.xr.isPresenting) {
      xrSticks(dt);
      let aimed = null;
      for (const c of controllers) aimed = updateController(c) || aimed;
      hovered = aimed;
      // body follows the headset's floor position, head hidden
      v.copy(camera.position); myAvatar.group.position.set(v.x, 0, v.z);
      const e = new THREE.Euler().setFromQuaternion(camera.quaternion, 'YXZ');
      myAvatar.group.rotation.y = e.y + Math.PI;
      myAvatar.group.translateZ(-0.15); // keep the body just behind the eyes
    } else {
      const speed = (keys.has('ShiftLeft') || keys.has('ShiftRight') ? 6 : 3) * dt;
      if (keys.has('KeyQ')) rig.rotation.y += 1.6 * dt;
      if (keys.has('KeyE')) rig.rotation.y -= 1.6 * dt;
      const f = (keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0) - (keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0);
      const s = (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0) - (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0);
      if (f || s) {
        const yaw = rig.rotation.y;
        rig.position.x += (-Math.sin(yaw) * f + Math.cos(yaw) * s) * speed;
        rig.position.z += (-Math.cos(yaw) * f - Math.sin(yaw) * s) * speed;
        clampRig();
      }
      myAvatar.group.position.set(0, 0, 0);
      myAvatar.group.rotation.y = Math.PI;
    }
    for (const e of entries) {
      if (e.bot) e.bot.position.y = 0.04 * Math.sin(t * 2 + e.phase);
      if (e.ring) {
        const on = e === hovered || e === inspected;
        e.ring.material.emissiveIntensity = on ? 1.6 + 0.4 * Math.sin(t * 6) : 0.6;
        e.ring.scale.setScalar(on ? 1.25 : 1);
      }
    }
    renderer.render(scene, camera);
  });

  // Small hook for automated checks; read-only.
  window.__hqvr = { entries: () => entries.map((e) => e.member.id), inspect: (id) => inspect(entries.find((e) => e.member.id === id)), goToRoom, rig, renderer,
    /** The headset card for a member, as an image, so it can be checked without a headset. */
    vrCard: (id) => { drawPanel(describe(office.members.find((m) => m.id === id))); return panelCanvas.toDataURL(); } };
}
