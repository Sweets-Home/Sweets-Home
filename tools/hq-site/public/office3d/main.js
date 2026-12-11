// Sweets＠Home HQ · WebXR office prototype.
// Desktop: WASD + drag to look, click the floor to walk there, click a person to inspect.
// Headset: trigger to teleport or inspect, left stick to walk, right stick to snap-turn.
// Walls and furniture block movement. People and tasks come live from GitHub (live.js); the building is office.json.
import * as THREE from './vendor/three.module.js';
import { VRButton } from './vendor/addons/webxr/VRButton.js';
import { RoomEnvironment } from './vendor/addons/environments/RoomEnvironment.js';
import { STATUS_LABEL, isOpen, roomOf, tasksFor, validateData } from './logic.js';
import { buildWorld } from './world.js';
import { createPerson, HAIR_STYLES, TOP_STYLES } from './humans.js';
import { loadRocketbox } from './rocketbox.js';
import { loadLive } from './live.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SKIN = ['#f1c7a5', '#e8b896', '#d9a27c', '#c68e66', '#b97c56', '#8d5a3b', '#6f452c'];
const FONT = '"Segoe UI", system-ui, sans-serif';
const SETTINGS_KEY = 'hqvr.founder.v2';
const WALK = 1.5, RUN = 3.2, NPC_WALK = 1.1;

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
  const live = await loadLive(await loadJson('office.json'));
  office = live.office;
  taskExport = live.taskExport;
} catch (e) {
  if (e.signedOut) location.href = '/auth/login';
  else fatal(`Could not load the office from GitHub (${e.message}). Reload the page, or go back to the HQ.`);
}
const problems = office ? validateData(office, taskExport.tasks) : ['no data'];
if (office && problems.length) fatal(`The data files have problems: ${problems.join('; ')}`);
if (!problems.length) start();

function angleLerp(a, b, t) {
  let d = ((b - a + Math.PI) % (Math.PI * 2)) - Math.PI;
  if (d < -Math.PI) d += Math.PI * 2;
  return a + d * t;
}

async function start() {
  const tasks = taskExport.tasks;
  const depts = office.departments;
  const dept = (id) => depts.find((d) => d.id === id) || depts[0];
  const roomIds = depts.map((d) => d.id);
  const founders = office.members.filter((m) => m.kind === 'founder');

  // ---------- settings ----------
  const lookOf = (id) => office.members.find((m) => m.id === id)?.look || {};
  const defaultsFor = (who) => ({ who, label: '', avatar: office.members.find((m) => m.id === who)?.avatar, top: '#5a3828', topStyle: 'blazer', skin: SKIN[3], hair: '#1d1612', hairStyle: 'short', beard: false, body: 'a', ...lookOf(who) });
  let settings = defaultsFor(founders[0]?.id ?? 'founder-1');
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
    if (saved && founders.some((f) => f.id === saved.who)) settings = { ...defaultsFor(saved.who), ...saved };
  } catch { /* keep defaults */ }
  const me = () => founders.find((f) => f.id === settings.who);
  const myLabel = () => settings.label.trim() || me()?.name || 'Founder';

  // ---------- renderer, scene, lighting ----------
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.xr.enabled = true;
  renderer.xr.setReferenceSpaceType('local-floor');
  document.body.appendChild(renderer.domElement);
  document.body.appendChild(VRButton.createButton(renderer));

  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#cfe3f2');
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.add(new THREE.HemisphereLight('#ffffff', '#b8a894', 1.0));
  const sun = new THREE.DirectionalLight('#fff4e0', 1.1);
  sun.position.set(10, 20, 8);
  scene.add(sun);

  const world = buildWorld(office, tasks);
  let rb = null; // filled once the Rocketbox people finish loading
  /** Lifelike Rocketbox figure when the models are downloaded, otherwise the code-built one. */
  const figure = (avatar, look, badge, own = false) => (rb && avatar ? rb.make(avatar, { badge, own }) : createPerson(look, badge));
  scene.add(world.merged, world.extras);
  const nav = world.nav;

  const camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.05, 250);
  const rig = new THREE.Group(); // the founder's position on the floor; the camera rides on it
  rig.add(camera);
  scene.add(rig);
  let pitch = -0.08;
  let thirdPerson = true;

  // ---------- name tags ----------
  function nameTag(name, sub, color) {
    const c = document.createElement('canvas'); c.width = 512; c.height = 150;
    const ctx = c.getContext('2d');
    ctx.fillStyle = 'rgba(251,247,241,0.92)';
    ctx.beginPath(); if (ctx.roundRect) ctx.roundRect(4, 4, 504, 142, 26); else ctx.rect(4, 4, 504, 142); ctx.fill();
    ctx.fillStyle = color; ctx.fillRect(4, 30, 14, 90);
    ctx.fillStyle = '#2a211b'; ctx.font = `600 58px ${FONT}`; ctx.textBaseline = 'middle'; ctx.fillText(name, 40, 52, 450);
    ctx.fillStyle = '#6d625a'; ctx.font = `32px ${FONT}`; ctx.fillText(sub, 40, 112, 450);
    const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace;
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthWrite: false, toneMapped: false }));
    s.scale.set(0.8, 0.235, 1);
    return s;
  }

  // ---------- people ----------
  const people = new THREE.Group();
  scene.add(people);
  let entries = [];
  let hitMeshes = [];
  const spotTaken = new Map(); // spot index -> entry

  function placeAt(e, x, z, ry) { e.person.root.position.set(x, 0, z); e.person.root.rotation.y = ry; }
  function seatAtSpot(e, i) {
    const s = world.spots[i];
    e.spot = i; spotTaken.set(i, e);
    placeAt(e, s.x, s.z, s.ry);
    e.person.setPose(s.pose);
  }

  function buildPeople() {
    people.clear(); entries = []; hitMeshes = []; spotTaken.clear();
    const sorted = [...office.members].sort((a, b) => (a.order ?? 99) - (b.order ?? 99));
    let nextSpot = 0;
    for (const m of sorted) {
      if (m.id === settings.who) continue; // that founder is you
      const person = figure(m.avatar, m.look, m.kind === 'founder' ? 'founder' : 'ai');
      const d = dept(m.dept);
      const tag = nameTag(m.name, m.kind === 'founder' ? 'Founder · not connected' : `AI · ${m.role_en}`, d.color);
      tag.position.y = 2.0 * (m.look?.height || 1); tag.visible = false;
      person.root.add(tag);
      const e = { member: m, person, tag, state: 'still', path: null, spot: null, slide: null, timer: 6 + Math.random() * 18, phase: Math.random() };
      person.hit.userData.entry = e;
      const room = roomOf(m, tasks, roomIds);
      const seat = m.kind === 'founder' ? world.founderDesks[m.id] : world.desks[m.id];
      if (room !== 'br' && seat) {
        placeAt(e, seat.x, seat.z, seat.ry);
        person.setPose('type');
        e.role = 'desk';
      } else {
        // idle: hang out in the break room, wander between spots
        while (nextSpot < world.spots.length && spotTaken.has(nextSpot)) nextSpot++;
        if (nextSpot < world.spots.length) seatAtSpot(e, nextSpot++);
        else { const r = world.rects.br; const p = nav.nearestFree(r.cx, r.cz) || { x: r.cx, z: r.cz }; placeAt(e, p.x, p.z, 0); }
        e.role = 'idle';
      }
      people.add(person.root); entries.push(e); hitMeshes.push(person.hit);
    }
  }

  /** Send an idle person to another free spot, walking around walls and furniture. */
  function wander(e) {
    const free = world.spots.map((_, i) => i).filter((i) => !spotTaken.has(i));
    if (!free.length) return;
    const i = free[Math.floor(Math.random() * free.length)];
    const target = world.spots[i];
    const here = e.spot != null ? (world.spots[e.spot].approach || world.spots[e.spot]) : e.person.root.position;
    const goal = target.approach || target;
    const path = nav.findPath(here.x, here.z, goal.x, goal.z);
    if (!path) return;
    if (e.spot != null) spotTaken.delete(e.spot);
    spotTaken.set(i, e); e.spot = i;
    e.person.setPose('stand');
    const pos = e.person.root.position;
    // stand up and step out first, then walk the path, then sit or stand at the spot
    e.slide = { from: { x: pos.x, z: pos.z }, to: { x: here.x, z: here.z }, t: 0, dur: here === pos ? 0.01 : 0.7 };
    e.path = path; e.state = 'leaving';
  }

  function updatePerson(e, dt) {
    const p = e.person, pos = p.root.position;
    let speed = 0;
    if (e.state === 'leaving' || e.state === 'arriving') {
      const s = e.slide; s.t = Math.min(1, s.t + dt / s.dur);
      const k = s.t * s.t * (3 - 2 * s.t);
      pos.x = s.from.x + (s.to.x - s.from.x) * k; pos.z = s.from.z + (s.to.z - s.from.z) * k;
      if (e.state === 'arriving') p.root.rotation.y = angleLerp(p.root.rotation.y, world.spots[e.spot].ry, Math.min(1, dt * 6));
      if (s.t >= 1) {
        if (e.state === 'leaving') e.state = 'walking';
        else { e.state = 'still'; p.setPose(world.spots[e.spot].pose); }
      }
    } else if (e.state === 'walking') {
      const wp = e.path[0];
      const dx = wp.x - pos.x, dz = wp.z - pos.z, dist = Math.hypot(dx, dz);
      const step = NPC_WALK * dt;
      if (dist <= step) {
        pos.x = wp.x; pos.z = wp.z; e.path.shift();
        if (!e.path.length) {
          const s = world.spots[e.spot];
          e.slide = { from: { x: pos.x, z: pos.z }, to: { x: s.x, z: s.z }, t: 0, dur: s.approach ? 0.7 : 0.4 };
          e.state = 'arriving';
        }
      } else {
        pos.x += (dx / dist) * step; pos.z += (dz / dist) * step;
        p.root.rotation.y = angleLerp(p.root.rotation.y, Math.atan2(dx, dz), Math.min(1, dt * 8));
      }
      speed = NPC_WALK;
    } else if (e.role === 'idle') {
      e.timer -= dt;
      if (e.timer <= 0) { e.timer = 12 + Math.random() * 25; wander(e); }
    }
    p.update(dt, speed);
  }

  // ---------- my avatar ----------
  let myPerson = null, myTag = null;
  function buildMe() {
    if (myPerson) rig.remove(myPerson.root);
    const look = { skin: settings.skin, hair: settings.hair, hairStyle: settings.hairStyle, beard: settings.beard, top: settings.top, topStyle: settings.topStyle, bottom: settings.bottom || '#2d3142', body: settings.body, height: settings.height || 1 };
    myPerson = figure(settings.avatar, look, 'founder', true);
    myTag = nameTag(myLabel(), `You · ${me()?.role_en ?? 'Founder'}`, settings.top);
    myTag.position.y = 2.0; myPerson.root.add(myTag);
    myPerson.root.rotation.y = Math.PI;
    rig.add(myPerson.root);
    applyView();
  }
  let camDist = 2.6;
  function applyView() {
    const inXR = renderer.xr.isPresenting;
    if (myPerson) {
      myPerson.root.visible = inXR || thirdPerson;
      for (const part of myPerson.headParts) part.visible = !inXR;
      myTag.visible = false;
    }
    $('#toggleView').textContent = thirdPerson ? 'First person' : 'Third person';
  }
  /** Desktop camera: first person at eye height, or behind the avatar pulled in front of any wall. */
  const wallHit = (x, z) => world.wallBoxes.some((b) => x > b.x0 - 0.15 && x < b.x1 + 0.15 && z > b.z0 - 0.15 && z < b.z1 + 0.15);
  function updateDesktopCamera(dt) {
    if (!thirdPerson) {
      camera.position.set(0, 1.62, 0);
      camera.rotation.set(pitch, 0, 0, 'YXZ');
      return;
    }
    const yaw = rig.rotation.y, want = 2.3;
    let d = want;
    for (let i = 1; i <= 14; i++) {
      const t = (want * i) / 14;
      if (wallHit(rig.position.x + Math.sin(yaw) * t, rig.position.z + Math.cos(yaw) * t)) { d = Math.max(0.35, t - 0.25); break; }
    }
    camDist += (d - camDist) * Math.min(1, dt * (d < camDist ? 20 : 4));
    camera.position.set(0, 1.55 + camDist * 0.2, camDist);
    camera.rotation.set(pitch - 0.16, 0, 0, 'YXZ');
    const close = camDist < 0.7;
    for (const part of myPerson.headParts) part.visible = !close;
    myTag.visible = false; // you know who you are; the tag shows to others when multiplayer exists
  }

  // ---------- inspect card ----------
  const PANEL_W = 1024, PANEL_H = 700;
  const panelCanvas = document.createElement('canvas'); panelCanvas.width = PANEL_W; panelCanvas.height = PANEL_H;
  const panelTex = new THREE.CanvasTexture(panelCanvas); panelTex.colorSpace = THREE.SRGBColorSpace;
  const panel3d = new THREE.Mesh(new THREE.PlaneGeometry(1.2, 1.2 * PANEL_H / PANEL_W), new THREE.MeshBasicMaterial({ map: panelTex, transparent: true, toneMapped: false }));
  panel3d.visible = false; scene.add(panel3d);
  let inspected = null;

  function describe(m) {
    const d = dept(m.dept);
    return {
      name: m.name, role: m.role_en, roleAr: m.role_ar, desc: m.desc, color: d.color,
      line: m.kind === 'founder' ? `Founder · ${d.en}` : `AI agent · ${d.en} · model ${m.model || 'inherit'} · .claude/agents/${m.agent}.md`,
      where: dept(roomOf(m, tasks, roomIds)).en,
      tasks: tasksFor(tasks, m.id),
    };
  }
  function rr(ctx, x, y, w, h, r) { ctx.beginPath(); if (ctx.roundRect) ctx.roundRect(x, y, w, h, r); else ctx.rect(x, y, w, h); }
  function wrapLines(ctx, text, maxW, maxLines) {
    const words = String(text || '').split(/\s+/); const lines = []; let line = '';
    for (const w of words) { const next = line ? `${line} ${w}` : w; if (ctx.measureText(next).width > maxW && line) { lines.push(line); line = w; } else line = next; }
    if (line) lines.push(line);
    if (lines.length > maxLines) { lines.length = maxLines; lines[maxLines - 1] += ' …'; }
    return lines;
  }
  function drawPanel(info) {
    const ctx = panelCanvas.getContext('2d');
    ctx.clearRect(0, 0, PANEL_W, PANEL_H);
    ctx.fillStyle = 'rgba(251,247,241,0.97)'; rr(ctx, 0, 0, PANEL_W, PANEL_H, 36); ctx.fill();
    ctx.fillStyle = info.color; rr(ctx, 0, 0, PANEL_W, 18, 9); ctx.fill();
    ctx.textBaseline = 'alphabetic'; ctx.direction = 'ltr'; ctx.textAlign = 'left';
    ctx.fillStyle = '#2a211b'; ctx.font = `600 64px ${FONT}`; ctx.fillText(info.name, 44, 96);
    ctx.font = `38px ${FONT}`; ctx.fillText(info.role, 44, 148, 940);
    ctx.fillStyle = '#6d625a'; ctx.font = `30px ${FONT}`; ctx.fillText(info.line, 44, 192, 940);
    ctx.save(); ctx.direction = 'rtl'; ctx.textAlign = 'right'; ctx.font = `32px ${FONT}`; ctx.fillText(info.roleAr || '', PANEL_W - 44, 96, 520); ctx.restore();
    ctx.fillStyle = '#4a3f37'; ctx.font = `30px ${FONT}`;
    wrapLines(ctx, info.desc, 936, 2).forEach((l, i) => ctx.fillText(l, 44, 246 + i * 40));
    ctx.fillStyle = '#2a211b'; ctx.font = `600 34px ${FONT}`;
    ctx.fillText(`Tasks (${info.tasks.filter(isOpen).length} open) · in ${info.where}`, 44, 348);
    const shown = info.tasks.slice(0, 6);
    if (!shown.length) { ctx.font = `30px ${FONT}`; ctx.fillStyle = '#6d625a'; ctx.fillText('No tasks assigned.', 44, 400); }
    shown.forEach((t, i) => {
      const y = 400 + i * 50, label = STATUS_LABEL[t.status] || t.status;
      ctx.font = `26px ${FONT}`; const pw = ctx.measureText(label).width + 28;
      ctx.fillStyle = isOpen(t) ? '#dbe6ff' : '#efe6da'; rr(ctx, 44, y - 30, pw, 40, 20); ctx.fill();
      ctx.fillStyle = '#2a211b'; ctx.fillText(label, 58, y - 2);
      ctx.font = `600 28px ${FONT}`; ctx.fillStyle = t.priority === 'P0' ? '#b3261e' : '#2a211b';
      ctx.fillText(`${t.priority} ${t.code}`, 60 + pw, y - 2);
      const codeW = ctx.measureText(`${t.priority} ${t.code}`).width;
      ctx.font = `28px ${FONT}`; ctx.fillStyle = '#2a211b';
      ctx.fillText(t.title, 76 + pw + codeW, y - 2, PANEL_W - 120 - pw - codeW);
    });
    if (info.tasks.length > 6) { ctx.fillStyle = '#6d625a'; ctx.font = `26px ${FONT}`; ctx.fillText(`+ ${info.tasks.length - 6} more`, 44, 664); }
    ctx.fillStyle = '#8a7e74'; ctx.font = `24px ${FONT}`;
    ctx.fillText(`Live from GitHub · loaded ${new Date(taskExport.exportedAt).toLocaleTimeString()}`, 44, PANEL_H - 22);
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
      <p class="meta">Live from GitHub, loaded ${esc(new Date(taskExport.exportedAt).toLocaleTimeString())}. Edit tasks on the HQ board.</p>`;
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
    } else renderHtmlPanel(info);
  }
  function closeInspect() { inspected = null; panel3d.visible = false; $('#panel').style.display = 'none'; }

  // ---------- moving the founder ----------
  let myPath = null;
  const pathMarker = new THREE.Mesh(new THREE.RingGeometry(0.18, 0.26, 32), new THREE.MeshBasicMaterial({ color: '#e2b13c', side: THREE.DoubleSide, toneMapped: false }));
  pathMarker.rotation.x = -Math.PI / 2; pathMarker.visible = false; scene.add(pathMarker);

  function teleportTo(x, z, yaw) {
    const p = nav.isFree(x, z) ? { x, z } : nav.nearestFree(x, z, 1.5);
    if (!p) return false;
    myPath = null; pathMarker.visible = false;
    if (renderer.xr.isPresenting) {
      camera.getWorldPosition(camWorld);
      rig.position.x += p.x - camWorld.x; rig.position.z += p.z - camWorld.z;
    } else {
      rig.position.set(p.x, 0, p.z);
      if (yaw !== undefined) { rig.rotation.y = yaw; if (myPerson) myPerson.root.userData.face = Math.PI; }
    }
    return true;
  }
  function walkTo(x, z) {
    const path = nav.findPath(rig.position.x, rig.position.z, x, z);
    if (!path) return;
    myPath = path;
    const end = path[path.length - 1];
    pathMarker.position.set(end.x, 0.02, end.z); pathMarker.visible = true;
  }
  function goToRoom(id) {
    const d = dept(id), r = world.rects[id];
    const door = (d.doors || [{ side: 's', at: 0.5 }])[0];
    const along = (door.side === 'n' || door.side === 's') ? r.x0 + r.w * door.at : r.z0 + r.d * door.at;
    const spot = { n: [along, r.z0 + 1.0, Math.PI], s: [along, r.z1 - 1.0, 0], w: [r.x0 + 1.0, along, -Math.PI / 2], e: [r.x1 - 1.0, along, Math.PI / 2] }[door.side];
    teleportTo(spot[0], spot[1], spot[2]);
  }
  /** Turn around the head so the view does not swing sideways in room-scale VR. */
  function snapTurn(angle) {
    const before = new THREE.Vector3(); camera.getWorldPosition(before);
    rig.rotation.y += angle; rig.updateMatrixWorld(true);
    const after = new THREE.Vector3(); camera.getWorldPosition(after);
    rig.position.x += before.x - after.x; rig.position.z += before.z - after.z;
  }

  // ---------- desktop input ----------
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
  let drag = null, hovered = null;
  const canvas = renderer.domElement;
  function pick(clientX, clientY) {
    ndc.set((clientX / window.innerWidth) * 2 - 1, -(clientY / window.innerHeight) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    return raycaster.intersectObjects([...hitMeshes, ...world.floors], false)[0] || null;
  }
  canvas.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY, moved: 0 }; canvas.setPointerCapture(e.pointerId); });
  canvas.addEventListener('pointermove', (e) => {
    if (drag) {
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      drag.moved += Math.abs(dx) + Math.abs(dy); drag.x = e.clientX; drag.y = e.clientY;
      rig.rotation.y -= dx * 0.005;
      pitch = THREE.MathUtils.clamp(pitch - dy * 0.004, -1.1, 0.8);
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
    else walkTo(hit.point.x, hit.point.z);
  });
  function setHover(entry) {
    if (hovered === entry) return;
    hovered = entry;
    const hint = $('#hint');
    if (entry && !renderer.xr.isPresenting) { hint.textContent = `${entry.member.name} · ${entry.member.role_en} · click for tasks`; hint.style.display = 'block'; } else hint.style.display = 'none';
  }

  // ---------- headset controllers ----------
  const controllers = [];
  const rayGeom = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -1)]);
  for (let i = 0; i < 2; i++) {
    const c = renderer.xr.getController(i);
    const line = new THREE.Line(rayGeom, new THREE.LineBasicMaterial({ color: '#ffffff' }));
    line.scale.z = 6; c.add(line);
    c.add(new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.03, 0.1), new THREE.MeshStandardMaterial({ color: '#3a3f4b' })));
    const marker = new THREE.Mesh(new THREE.RingGeometry(0.22, 0.3, 32), new THREE.MeshBasicMaterial({ color: '#e2b13c', side: THREE.DoubleSide, toneMapped: false }));
    marker.rotation.x = -Math.PI / 2; marker.visible = false; scene.add(marker);
    c.userData = { line, marker, entry: null, point: null };
    c.addEventListener('selectend', () => {
      const u = c.userData;
      if (u.entry) inspect(u.entry);
      else if (u.point) { closeInspect(); teleportTo(u.point.x, u.point.z); }
      else closeInspect();
    });
    rig.add(c); controllers.push(c);
  }
  const tmpMat = new THREE.Matrix4();
  function updateController(c) {
    const u = c.userData;
    tmpMat.identity().extractRotation(c.matrixWorld);
    raycaster.ray.origin.setFromMatrixPosition(c.matrixWorld);
    raycaster.ray.direction.set(0, 0, -1).applyMatrix4(tmpMat);
    raycaster.far = 40;
    const hit = raycaster.intersectObjects([...hitMeshes, ...world.floors], false)[0];
    raycaster.far = Infinity;
    u.entry = hit?.object.userData.entry || null;
    const p = !u.entry && hit ? (nav.isFree(hit.point.x, hit.point.z) ? hit.point : nav.nearestFree(hit.point.x, hit.point.z, 0.6)) : null;
    u.point = p ? { x: p.x, z: p.z } : null;
    u.line.scale.z = hit ? hit.distance : 6;
    u.line.material.color.set(u.entry ? '#e2b13c' : u.point ? '#ffffff' : '#c0392b');
    u.marker.visible = !!u.point;
    if (u.point) u.marker.position.set(u.point.x, 0.03, u.point.z);
    return u.entry;
  }
  let snapLatched = false;
  const fwd = new THREE.Vector3();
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
        const dx = (fwd.x * -ay + -fwd.z * ax) * WALK * dt, dz = (fwd.z * -ay + fwd.x * ax) * WALK * dt;
        camera.getWorldPosition(camWorld);
        const p = nav.move(camWorld.x, camWorld.z, dx, dz); // walls and furniture stop the stick
        rig.position.x += p.x - camWorld.x; rig.position.z += p.z - camWorld.z;
      }
    }
  }
  renderer.xr.addEventListener('sessionstart', () => {
    $('#panel').style.display = 'none'; $('#settings').style.display = 'none'; $('#hint').style.display = 'none';
    myPath = null; pathMarker.visible = false;
    camera.position.set(0, 0, 0); camera.rotation.set(0, 0, 0);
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
  $('#sHairStyle').innerHTML = HAIR_STYLES.map((s) => `<option value="${s}">${s}</option>`).join('');
  $('#sTopStyle').innerHTML = TOP_STYLES.map((s) => `<option value="${s}">${s}</option>`).join('');
  let pendingSkin = settings.skin;
  function fillForm() {
    $('#sWho').value = settings.who; $('#sLabel').value = settings.label; $('#sLabel').placeholder = me()?.name || 'Founder';
    $('#sShirt').value = settings.top; $('#sHair').value = settings.hair;
    $('#avatarField').style.display = rb ? '' : 'none'; $('#lookFields').style.display = rb ? 'none' : '';
    if (rb) { $('#sAvatar').innerHTML = rb.avatars.map((a) => `<option value="${a.id}">${esc(a.label)}</option>`).join(''); $('#sAvatar').value = settings.avatar || rb.avatars[0].id; }
    $('#sBody').value = settings.body; $('#sHairStyle').value = settings.hairStyle; $('#sTopStyle').value = settings.topStyle; $('#sBeard').checked = !!settings.beard;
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
    settings = { ...settings, avatar: rb ? $('#sAvatar').value : settings.avatar, who: $('#sWho').value, label: $('#sLabel').value.slice(0, 24), top: $('#sShirt').value, skin: pendingSkin, hair: $('#sHair').value, body: $('#sBody').value, hairStyle: $('#sHairStyle').value, topStyle: $('#sTopStyle').value, beard: $('#sBeard').checked };
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* private mode: keep for this visit */ }
    closeInspect(); buildPeople(); buildMe();
    form.style.display = 'none';
  });
  $('#hudToggle').addEventListener('click', () => {
    const body = $('#hudBody'), open = body.style.display === 'none';
    body.style.display = open ? '' : 'none';
    $('#hudToggle').textContent = open ? 'Hide' : 'Help';
    $('#hudToggle').setAttribute('aria-expanded', String(open));
  });
  $('#toggleView').addEventListener('click', () => { thirdPerson = !thirdPerson; applyView(); });
  $('#rooms').innerHTML = depts.map((d, i) => `<button type="button" data-room="${d.id}" aria-keyshortcuts="${i + 1}"><span class="swatch" style="background:${d.color}"></span>${esc(d.en)}</button>`).join('');
  $('#rooms').addEventListener('click', (e) => { const b = e.target.closest('button[data-room]'); if (b) goToRoom(b.dataset.room); });
  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight; camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });

  // ---------- loop ----------
  teleportTo(world.spawn.x, world.spawn.z, 0);
  camera.position.set(0, 1.9, 2.3);
  // show the office straight away; people appear when their models have loaded
  $('#hint').textContent = 'Loading people…'; $('#hint').style.display = 'block';
  loadRocketbox().catch((e) => { console.warn('Rocketbox people not loaded:', e.message); return null; }).then((loaded) => {
    rb = loaded;
    $('#hint').style.display = 'none';
    buildPeople(); buildMe();
  });
  const clock = new THREE.Clock();
  const lastHead = new THREE.Vector3();
  let mySpeed = 0;
  renderer.setAnimationLoop(() => {
    const dt = Math.min(clock.getDelta(), 0.1);
    if (!myPerson) { renderer.render(scene, camera); return; }
    let moved = 0, faceAngle = null;
    if (renderer.xr.isPresenting) {
      xrSticks(dt);
      let aimed = null;
      for (const c of controllers) aimed = updateController(c) || aimed;
      hovered = aimed;
      // the body stands under the headset, head hidden; legs walk when the head moves
      const r = myPerson.root;
      r.position.set(camera.position.x, 0, camera.position.z);
      const eul = new THREE.Euler().setFromQuaternion(camera.quaternion, 'YXZ');
      r.rotation.y = eul.y + Math.PI;
      r.translateZ(-0.15);
      camera.getWorldPosition(camWorld);
      moved = Math.hypot(camWorld.x - lastHead.x, camWorld.z - lastHead.z);
      lastHead.copy(camWorld);
      if (moved > 0.5) moved = 0; // a teleport, not a step
    } else {
      const fast = keys.has('ShiftLeft') || keys.has('ShiftRight');
      if (keys.has('KeyQ')) rig.rotation.y += 1.6 * dt;
      if (keys.has('KeyE')) rig.rotation.y -= 1.6 * dt;
      const f = (keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0) - (keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0);
      const s = (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0) - (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0);
      const yaw = rig.rotation.y;
      let dx = 0, dz = 0;
      if (f || s) {
        myPath = null; pathMarker.visible = false;
        const len = Math.hypot(f, s), sp = (fast ? RUN : WALK) * dt / len;
        dx = (-Math.sin(yaw) * f + Math.cos(yaw) * s) * sp;
        dz = (-Math.cos(yaw) * f - Math.sin(yaw) * s) * sp;
      } else if (myPath) {
        const wp = myPath[0];
        const ddx = wp.x - rig.position.x, ddz = wp.z - rig.position.z, dist = Math.hypot(ddx, ddz);
        const step = (fast ? RUN : WALK) * dt;
        if (dist <= step) { dx = ddx; dz = ddz; myPath.shift(); if (!myPath.length) { myPath = null; pathMarker.visible = false; } } else { dx = (ddx / dist) * step; dz = (ddz / dist) * step; }
      }
      if (dx || dz) {
        const p = nav.move(rig.position.x, rig.position.z, dx, dz);
        moved = Math.hypot(p.x - rig.position.x, p.z - rig.position.z);
        if (moved > 1e-4) faceAngle = Math.atan2(p.x - rig.position.x, p.z - rig.position.z);
        rig.position.x = p.x; rig.position.z = p.z;
        if (moved < 1e-4 && myPath) { myPath = null; pathMarker.visible = false; }
      }
      myPerson.root.position.set(0, 0, 0);
      const target = faceAngle == null ? (myPerson.root.userData.face ?? Math.PI) : faceAngle - rig.rotation.y;
      myPerson.root.userData.face = target;
      myPerson.root.rotation.y = angleLerp(myPerson.root.rotation.y, target, Math.min(1, dt * 10));
      updateDesktopCamera(dt);
    }
    mySpeed += ((dt > 0 ? moved / dt : 0) - mySpeed) * Math.min(1, dt * 8);
    myPerson.update(dt, mySpeed);

    camera.getWorldPosition(camWorld);
    for (const e of entries) {
      updatePerson(e, dt);
      const pos = e.person.root.position;
      e.tag.visible = e === hovered || e === inspected || Math.hypot(pos.x - camWorld.x, pos.z - camWorld.z) < 5;
    }
    renderer.render(scene, camera);
  });

  // Small read-only hook for automated checks.
  window.__hqvr = {
    entries: () => entries.map((e) => ({ id: e.member.id, x: +e.person.root.position.x.toFixed(2), z: +e.person.root.position.z.toFixed(2), state: e.state, pose: e.person.pose })),
    me: () => ({ x: +rig.position.x.toFixed(2), z: +rig.position.z.toFixed(2), free: nav.isFree(rig.position.x, rig.position.z) }),
    inspect: (id) => inspect(entries.find((e) => e.member.id === id)), goToRoom, walkTo, rig, renderer, nav,
    wanderAll: () => entries.filter((e) => e.role === 'idle').forEach((e) => wander(e)),
    vrCard: (id) => { drawPanel(describe(office.members.find((m) => m.id === id))); return panelCanvas.toDataURL(); },
  };
}
