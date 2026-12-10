// Procedural canvas textures: floors, screens, boards, logo and the city outside. No image downloads.
import * as THREE from './vendor/three.module.js';

export function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function hash(str) {
  let h = 2166136261;
  for (const c of String(str)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

const FONT = '"Segoe UI", system-ui, sans-serif';
function make(w, h, draw, { repeat = null } = {}) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  draw(c.getContext('2d'), w, h);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  if (repeat) { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(repeat[0], repeat[1]); }
  return t;
}
const shade = (hex, f) => {
  const c = new THREE.Color(hex);
  c.offsetHSL(0, 0, f);
  return `#${c.getHexString()}`;
};
function rr(ctx, x, y, w, h, r) { ctx.beginPath(); if (ctx.roundRect) ctx.roundRect(x, y, w, h, r); else ctx.rect(x, y, w, h); }

/** Carpet tiles, 4 tiles (2 m) per texture. */
export function carpet(color, seed, repeat) {
  return make(256, 256, (ctx, w, h) => {
    const r = rng(seed);
    for (let ty = 0; ty < 4; ty++) for (let tx = 0; tx < 4; tx++) {
      ctx.fillStyle = shade(color, (r() - 0.5) * 0.03);
      ctx.fillRect(tx * 64, ty * 64, 64, 64);
      // pile direction alternates per tile, like real quarter-turned carpet tiles
      ctx.strokeStyle = shade(color, 0.025); ctx.globalAlpha = 0.35; ctx.lineWidth = 1;
      for (let i = 0; i < 64; i += 4) {
        ctx.beginPath();
        if ((tx + ty) % 2) { ctx.moveTo(tx * 64 + i, ty * 64); ctx.lineTo(tx * 64 + i, ty * 64 + 64); } else { ctx.moveTo(tx * 64, ty * 64 + i); ctx.lineTo(tx * 64 + 64, ty * 64 + i); }
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }
    for (let i = 0; i < 9000; i++) {
      ctx.fillStyle = r() < 0.5 ? shade(color, -0.06) : shade(color, 0.05);
      ctx.globalAlpha = 0.5; ctx.fillRect(r() * w, r() * h, 1, 1);
    }
    ctx.globalAlpha = 1;
  }, { repeat });
}

/** Oak plank floor. */
export function wood(seed, repeat, base = '#b98a5e') {
  return make(512, 512, (ctx, w, h) => {
    const r = rng(seed);
    const pw = 64;
    for (let x = 0; x < w; x += pw) {
      let y = -r() * 300;
      while (y < h) {
        const len = 180 + r() * 220;
        ctx.fillStyle = shade(base, (r() - 0.5) * 0.09);
        ctx.fillRect(x, y, pw, len);
        ctx.globalAlpha = 0.18;
        for (let g = 0; g < 9; g++) {
          ctx.strokeStyle = r() < 0.5 ? shade(base, -0.14) : shade(base, 0.08);
          ctx.beginPath(); const gx = x + 4 + r() * (pw - 8);
          ctx.moveTo(gx, y); ctx.bezierCurveTo(gx + 6, y + len * 0.3, gx - 6, y + len * 0.7, gx + r() * 4, y + len); ctx.stroke();
        }
        ctx.globalAlpha = 0.5; ctx.fillStyle = shade(base, -0.2); ctx.fillRect(x, y, pw, 2);
        ctx.globalAlpha = 1;
        y += len;
      }
      ctx.fillStyle = shade(base, -0.2); ctx.globalAlpha = 0.5; ctx.fillRect(x, 0, 2, h); ctx.globalAlpha = 1;
    }
  }, { repeat });
}

/** Polished concrete. */
export function concrete(seed, repeat) {
  return make(512, 512, (ctx, w, h) => {
    const r = rng(seed);
    ctx.fillStyle = '#cfcac3'; ctx.fillRect(0, 0, w, h);
    for (let i = 0; i < 60; i++) {
      const x = r() * w, y = r() * h, rad = 30 + r() * 120;
      const g = ctx.createRadialGradient(x, y, 0, x, y, rad);
      const c = r() < 0.5 ? 'rgba(255,255,255,0.10)' : 'rgba(90,80,70,0.07)';
      g.addColorStop(0, c); g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g; ctx.fillRect(x - rad, y - rad, rad * 2, rad * 2);
    }
    for (let i = 0; i < 6000; i++) { ctx.fillStyle = r() < 0.5 ? 'rgba(80,70,60,0.18)' : 'rgba(255,255,255,0.2)'; ctx.fillRect(r() * w, r() * h, 1, 1); }
    ctx.strokeStyle = 'rgba(80,70,60,0.18)'; ctx.lineWidth = 1.5; // saw-cut joints every 2 m
    ctx.strokeRect(0, 0, w, h);
  }, { repeat });
}

/** Monitor content: code, dashboard, design, docs or terminal. */
export function screen(kind, seed) {
  return make(256, 160, (ctx, w, h) => {
    const r = rng(seed);
    if (kind === 'code' || kind === 'terminal') {
      ctx.fillStyle = kind === 'code' ? '#1e1f29' : '#0c0f0c'; ctx.fillRect(0, 0, w, h);
      if (kind === 'code') { ctx.fillStyle = '#272935'; ctx.fillRect(0, 0, 46, h); ctx.fillStyle = '#2f3241'; ctx.fillRect(0, 0, w, 12); }
      const cols = kind === 'code' ? ['#ff79c6', '#8be9fd', '#50fa7b', '#f1fa8c', '#bd93f9', '#f8f8f2', '#6272a4'] : ['#39ff6a', '#b8ffcb'];
      for (let y = 18; y < h - 4; y += 7) {
        let x = (kind === 'code' ? 52 : 6) + Math.floor(r() * 4) * 8;
        const parts = 1 + Math.floor(r() * 4);
        for (let p = 0; p < parts && x < w - 10; p++) {
          const len = 8 + r() * 40;
          ctx.fillStyle = cols[Math.floor(r() * cols.length)]; ctx.globalAlpha = 0.85;
          ctx.fillRect(x, y, Math.min(len, w - 6 - x), 3); x += len + 5;
        }
      }
      ctx.globalAlpha = 1;
    } else if (kind === 'dash') {
      ctx.fillStyle = '#f5f6f8'; ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#283044'; ctx.fillRect(0, 0, w, 14);
      for (let i = 0; i < 3; i++) { ctx.fillStyle = '#fff'; rr(ctx, 8 + i * 82, 20, 76, 30, 4); ctx.fill(); ctx.fillStyle = ['#4a5fd0', '#14806f', '#c9821a'][i]; ctx.fillRect(14 + i * 82, 38, 30 + r() * 30, 6); }
      ctx.fillStyle = '#fff'; rr(ctx, 8, 56, 240, 96, 4); ctx.fill();
      ctx.strokeStyle = '#4a5fd0'; ctx.lineWidth = 2; ctx.beginPath();
      for (let x = 0; x <= 220; x += 10) { const y = 130 - 40 * r() - x * 0.15; if (x) ctx.lineTo(18 + x, y); else ctx.moveTo(18, y); }
      ctx.stroke();
      for (let x = 0; x < 11; x++) { ctx.fillStyle = 'rgba(20,128,111,0.5)'; const bh = 10 + r() * 30; ctx.fillRect(20 + x * 21, 146 - bh, 12, bh); }
    } else if (kind === 'design') {
      ctx.fillStyle = '#2c2c2c'; ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#1e1e1e'; ctx.fillRect(0, 0, 40, h); ctx.fillRect(w - 50, 0, 50, h);
      for (let i = 0; i < 3; i++) {
        const x = 52 + i * 52;
        ctx.fillStyle = '#fbf7f1'; rr(ctx, x, 22, 44, 86, 6); ctx.fill();
        ctx.fillStyle = ['#c2185b', '#7b4e33', '#e2b13c'][i]; ctx.fillRect(x + 4, 30, 36, 22);
        ctx.fillStyle = '#ccc'; for (let l = 0; l < 4; l++) ctx.fillRect(x + 4, 58 + l * 9, 20 + r() * 16, 4);
      }
    } else {
      ctx.fillStyle = '#e9edf2'; ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#fff'; ctx.fillRect(40, 8, 176, h - 8);
      ctx.fillStyle = '#2a211b'; ctx.fillRect(52, 20, 90, 6);
      for (let y = 36; y < h - 6; y += 8) { ctx.fillStyle = '#9aa1ad'; ctx.fillRect(52, y, 60 + r() * 92, 3); }
    }
  });
}

/** Whiteboard with marker sketches and sticky notes. */
export function whiteboard(kind, seed) {
  return make(512, 256, (ctx, w, h) => {
    const r = rng(seed);
    ctx.fillStyle = '#fbfbf9'; ctx.fillRect(0, 0, w, h);
    ctx.lineWidth = 3; ctx.lineCap = 'round';
    const marker = ['#1d4ed8', '#111827', '#b91c1c', '#15803d'];
    if (kind === 'kanban') {
      ['TODO', 'DOING', 'REVIEW', 'DONE'].forEach((t, i) => {
        ctx.fillStyle = '#111827'; ctx.font = `bold 18px ${FONT}`; ctx.fillText(t, 20 + i * 124, 28);
        ctx.strokeStyle = '#9ca3af'; ctx.beginPath(); ctx.moveTo(10 + i * 124, 8); ctx.lineTo(10 + i * 124, h - 10); ctx.stroke();
        const n = 2 + Math.floor(r() * 3);
        for (let s = 0; s < n; s++) {
          ctx.fillStyle = ['#fde68a', '#fbcfe8', '#bfdbfe', '#bbf7d0'][Math.floor(r() * 4)];
          ctx.save(); ctx.translate(26 + i * 124 + r() * 30, 44 + s * 50); ctx.rotate((r() - 0.5) * 0.12);
          ctx.fillRect(0, 0, 62, 42); ctx.fillStyle = 'rgba(0,0,0,0.45)';
          for (let l = 0; l < 3; l++) ctx.fillRect(6, 9 + l * 10, 28 + r() * 22, 3);
          ctx.restore();
        }
      });
    } else {
      for (let b = 0; b < 6; b++) {
        ctx.strokeStyle = marker[Math.floor(r() * marker.length)];
        const x = 30 + (b % 3) * 160, y = 40 + Math.floor(b / 3) * 110;
        ctx.strokeRect(x, y, 100, 50);
        ctx.beginPath(); ctx.moveTo(x + 14, y + 20); ctx.lineTo(x + 60 + r() * 20, y + 20); ctx.moveTo(x + 14, y + 34); ctx.lineTo(x + 40 + r() * 30, y + 34); ctx.stroke();
        if (b % 3 < 2) { ctx.beginPath(); ctx.moveTo(x + 102, y + 25); ctx.lineTo(x + 156, y + 25); ctx.lineTo(x + 148, y + 19); ctx.moveTo(x + 156, y + 25); ctx.lineTo(x + 148, y + 31); ctx.stroke(); }
      }
      for (let s = 0; s < 4; s++) { ctx.fillStyle = ['#fde68a', '#fbcfe8', '#bfdbfe'][s % 3]; ctx.fillRect(w - 80 + (s % 2) * 36, 150 + Math.floor(s / 2) * 40, 32, 32); }
    }
  });
}

/** Company logo wall. */
export function logo() {
  return make(1024, 384, (ctx, w, h) => {
    ctx.fillStyle = '#2b211c'; ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#f7efe4'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = `600 120px ${FONT}`; ctx.fillText('Sweets＠Home', w / 2, h / 2 - 20);
    ctx.fillStyle = '#e2b13c'; ctx.font = `44px ${FONT}`; ctx.fillText('home-made desserts, near you', w / 2, h / 2 + 90);
  });
}

/** Sign for a room door. */
export function roomSign(en, ar, color) {
  return make(512, 128, (ctx, w, h) => {
    ctx.fillStyle = '#26221f'; rr(ctx, 0, 0, w, h, 14); ctx.fill();
    ctx.fillStyle = color; ctx.fillRect(18, 22, 10, h - 44);
    ctx.fillStyle = '#fff'; ctx.textBaseline = 'middle';
    ctx.font = `600 44px ${FONT}`; ctx.fillText(en, 46, 48, w - 70);
    ctx.font = `30px ${FONT}`; ctx.fillStyle = '#d6d0c8'; ctx.direction = 'rtl'; ctx.textAlign = 'right'; ctx.fillText(ar, w - 24, 98, w - 70);
  });
}

/** Sky and skyline painted inside a big cylinder around the building. */
export function skyline() {
  return make(2048, 512, (ctx, w, h) => {
    const g = ctx.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, '#7fb2e5'); g.addColorStop(0.6, '#cfe3f2'); g.addColorStop(1, '#eef2f2');
    ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
    const r = rng(7);
    for (const [layer, col, maxH] of [[0, '#a9b8c6', 220], [1, '#8796a6', 170], [2, '#6c7886', 120]]) {
      let x = 0;
      while (x < w) {
        const bw = 30 + r() * 90, bh = 40 + r() * maxH;
        ctx.fillStyle = col; ctx.fillRect(x, h - 80 - bh + layer * 30, bw, bh + 80);
        if (layer === 2) {
          ctx.fillStyle = 'rgba(255,240,200,0.35)';
          for (let wy = h - 70 - bh + layer * 30; wy < h - 30; wy += 12) for (let wx = x + 5; wx < x + bw - 6; wx += 10) if (r() < 0.4) ctx.fillRect(wx, wy, 5, 6);
        }
        x += bw + r() * 12;
      }
    }
    ctx.fillStyle = '#5f7a55'; ctx.fillRect(0, h - 30, w, 30);
  });
}

/** TV showing the HQ task board counts. */
export function boardTv(tasks, statusLabel) {
  return make(512, 288, (ctx, w, h) => {
    ctx.fillStyle = '#14171c'; ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#e2b13c'; ctx.font = `600 22px ${FONT}`; ctx.fillText('Sweets＠Home · task board', 18, 32);
    const cols = ['waiting', 'ready', 'progress', 'review', 'merged'];
    cols.forEach((s, i) => {
      const x = 14 + i * 99;
      const list = tasks.filter((t) => t.status === s);
      ctx.fillStyle = '#1f242c'; rr(ctx, x, 48, 92, 226, 8); ctx.fill();
      ctx.fillStyle = '#9aa4b2'; ctx.font = `13px ${FONT}`; ctx.fillText(statusLabel[s], x + 8, 66);
      ctx.fillStyle = '#fff'; ctx.font = `600 30px ${FONT}`; ctx.fillText(String(list.length), x + 8, 100);
      list.slice(0, 5).forEach((t, j) => {
        ctx.fillStyle = t.priority === 'P0' ? '#7f1d1d' : '#2b3340'; rr(ctx, x + 6, 112 + j * 31, 80, 26, 5); ctx.fill();
        ctx.fillStyle = '#e5e7eb'; ctx.font = `12px ${FONT}`; ctx.fillText(t.code, x + 11, 129 + j * 31, 70);
      });
    });
  });
}

/** Map of the pilot area with two pins. */
export function mapBoard() {
  return make(512, 320, (ctx, w, h) => {
    const r = rng(21);
    ctx.fillStyle = '#eef0e6'; ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#cfe3c4'; for (let i = 0; i < 6; i++) { ctx.beginPath(); ctx.ellipse(r() * w, r() * h, 30 + r() * 50, 20 + r() * 30, r(), 0, 7); ctx.fill(); }
    ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 6;
    for (let i = 0; i < 9; i++) { ctx.beginPath(); ctx.moveTo(r() * w, 0); ctx.lineTo(r() * w, h); ctx.stroke(); ctx.beginPath(); ctx.moveTo(0, r() * h); ctx.lineTo(w, r() * h); ctx.stroke(); }
    for (const [x, y, t] of [[170, 140, '21236'], [340, 200, '21128']]) {
      ctx.fillStyle = '#c2185b'; ctx.beginPath(); ctx.arc(x, y, 12, 0, 7); ctx.fill();
      ctx.fillStyle = '#2a211b'; ctx.font = `600 20px ${FONT}`; ctx.fillText(t, x + 16, y + 6);
    }
  });
}

/** Abstract art print for a frame. */
export function art(seed) {
  return make(256, 320, (ctx, w, h) => {
    const r = rng(seed);
    ctx.fillStyle = '#f4efe6'; ctx.fillRect(0, 0, w, h);
    const pal = ['#c2185b', '#e2b13c', '#14806f', '#4a5fd0', '#7b4e33', '#2a211b'];
    for (let i = 0; i < 6; i++) {
      ctx.fillStyle = pal[Math.floor(r() * pal.length)]; ctx.globalAlpha = 0.85;
      if (r() < 0.5) { ctx.beginPath(); ctx.arc(r() * w, r() * h, 20 + r() * 70, 0, 7); ctx.fill(); } else ctx.fillRect(r() * w * 0.7, r() * h * 0.7, 30 + r() * 120, 20 + r() * 90);
    }
    ctx.globalAlpha = 1;
  });
}

/** Help board for people in the headset. */
export function helpBoard() {
  return make(1024, 420, (ctx) => {
    ctx.fillStyle = '#fbf7f1'; rr(ctx, 0, 0, 1024, 420, 24); ctx.fill();
    ctx.fillStyle = '#2a211b'; ctx.font = `600 54px ${FONT}`; ctx.fillText('In the headset', 40, 80);
    ctx.font = `40px ${FONT}`; ctx.fillStyle = '#4a3f37';
    ['Trigger at the floor: teleport there', 'Trigger at a person: role and tasks', 'Trigger at the sky: close the card', 'Left stick: walk · Right stick: turn']
      .forEach((l, i) => ctx.fillText(l, 40, 160 + i * 64));
  });
}

export function shadowTex() {
  return make(128, 128, (ctx) => {
    const g = ctx.createRadialGradient(64, 64, 6, 64, 64, 63);
    g.addColorStop(0, 'rgba(0,0,0,0.5)'); g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g; ctx.fillRect(0, 0, 128, 128);
  });
}
