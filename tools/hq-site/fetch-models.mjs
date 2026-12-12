// Download the Microsoft Rocketbox people and animations used by the VR office (MIT licence).
//   node tools/hq-site/fetch-models.mjs            -> fills tools/hq-site/public/office3d/models/ (about 700 MB downloaded, ~40 MB kept)
//   node tools/hq-site/fetch-models.mjs --head=512 -> smaller face textures for slower headsets
// Only the files listed below are fetched, from one pinned commit. Textures arrive as 2048 px TGA
// and are shrunk to PNG here. Nothing downloaded is executed; the browser reads the FBX as data.
// models/ is git-ignored: run this once per machine.
import { mkdir, writeFile, access } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = 'microsoft/Microsoft-Rocketbox';
const SHA = '0943055db6ec570bcef9f2c8b41c9e5467c808f9';
const RAW = `https://raw.githubusercontent.com/${REPO}/${SHA}/`;
const OUT = fileURLToPath(new URL('./public/office3d/models/', import.meta.url));
const arg = (k, d) => Number(process.argv.find((a) => a.startsWith(`--${k}=`))?.split('=')[1] ?? d);
const SIZE = { head: arg('head', 1024), body: arg('body', 512), opacity: arg('opacity', 512) };

export const AVATARS = [
  ['Professions', 'Business_Female_01'], ['Professions', 'Business_Female_02'], ['Professions', 'Business_Female_03'], ['Professions', 'Business_Female_04'],
  ['Professions', 'Business_Male_01'], ['Professions', 'Business_Male_02'], ['Professions', 'Business_Male_03'], ['Professions', 'Business_Male_04'],
  ['Professions', 'Business_Male_05'], ['Professions', 'Business_Male_06'], ['Professions', 'Business_Male_07'],
  ['Adults', 'Female_Adult_02'], ['Adults', 'Female_Adult_10'], ['Adults', 'Female_Adult_11'],
  ['Adults', 'Male_Adult_03'], ['Adults', 'Male_Adult_04'], ['Adults', 'Male_Adult_05'],
];
// clip name -> file, per body set (m / f). "walk" comes from the root-motion folder; the page removes the forward drift.
export const CLIPS = {
  walk: ['all_animations_max_motextr_xy', 'walk_neutral_01'],
  idle: ['all_animations_max_motextr_static', 'idle_neutral_01'],
  desk: ['all_animations_max_motextr_static', 'sit_table_idle_neutral_01'],
  sit: ['all_animations_max_motextr_static', 'sit_chair_idle_neutral_01'],
  mug: ['all_animations_max_motextr_static', 'drink_idle'],
  talk: ['all_animations_max_motextr_static', 'gestic_talk_neutral_01'],
};

async function exists(p) { try { await access(p); return true; } catch { return false; } }
async function get(path) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const r = await fetch(RAW + path.split('/').map(encodeURIComponent).join('/'));
    if (r.ok) return Buffer.from(await r.arrayBuffer());
    if (attempt === 3 || r.status === 404) throw new Error(`${path}: HTTP ${r.status}`);
  }
}

// ---- TGA (types 2 and 10, 24/32 bit) -> RGBA ----
function decodeTga(buf) {
  const idLen = buf[0], type = buf[2], w = buf.readUInt16LE(12), h = buf.readUInt16LE(14), bpp = buf[16], desc = buf[17];
  if (![2, 10].includes(type) || ![24, 32].includes(bpp)) throw new Error(`unsupported TGA type ${type}/${bpp}`);
  const bytes = bpp / 8, px = new Uint8Array(w * h * 4);
  let p = 18 + idLen, i = 0;
  const put = (o) => { px[i] = buf[o + 2]; px[i + 1] = buf[o + 1]; px[i + 2] = buf[o]; px[i + 3] = bytes === 4 ? buf[o + 3] : 255; i += 4; };
  if (type === 2) { for (let n = 0; n < w * h; n++, p += bytes) put(p); } else {
    while (i < px.length) {
      const head = buf[p++], count = (head & 0x7f) + 1;
      if (head & 0x80) { for (let k = 0; k < count; k++) put(p); p += bytes; } else { for (let k = 0; k < count; k++, p += bytes) put(p); }
    }
  }
  if (!(desc & 0x20)) { // bottom-left origin: flip so row 0 is the top
    const row = w * 4, tmp = new Uint8Array(row);
    for (let y = 0; y < h / 2; y++) { const a = y * row, b = (h - 1 - y) * row; tmp.set(px.subarray(a, a + row)); px.copyWithin(a, b, b + row); px.set(tmp, b); }
  }
  return { w, h, px };
}
function shrink(img, max) {
  let { w, h, px } = img;
  while (w > max || h > max) { // 2×2 box filter per halving
    const nw = w >> 1, nh = h >> 1, out = new Uint8Array(nw * nh * 4);
    for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) for (let c = 0; c < 4; c++) {
      const s = (dy, dx) => px[((y * 2 + dy) * w + x * 2 + dx) * 4 + c];
      out[(y * nw + x) * 4 + c] = (s(0, 0) + s(0, 1) + s(1, 0) + s(1, 1) + 2) >> 2;
    }
    w = nw; h = nh; px = out;
  }
  return { w, h, px };
}
const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
function crc32(b) { let c = -1; for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function encodePng({ w, h, px }, alpha) {
  const ch = alpha ? 4 : 3, row = w * ch;
  const raw = Buffer.alloc((row + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (row + 1)] = 1; // Sub filter
    for (let x = 0; x < w; x++) for (let c = 0; c < ch; c++) {
      const v = px[(y * w + x) * 4 + c], left = x ? px[(y * w + x - 1) * 4 + c] : 0;
      raw[y * (row + 1) + 1 + x * ch + c] = (v - left) & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = alpha ? 6 : 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

async function pool(items, n, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: n }, async () => { while (queue.length) await fn(queue.shift()); }));
}

async function main() {
  await mkdir(join(OUT, 'anims'), { recursive: true });
  const treeRes = await fetch(`https://api.github.com/repos/${REPO}/git/trees/${SHA}?recursive=1`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'hq-vr-fetch' } });
  if (!treeRes.ok) throw new Error(`GitHub tree listing: HTTP ${treeRes.status}`);
  const files = (await treeRes.json()).tree.filter((e) => e.type === 'blob').map((e) => e.path);
  await writeFile(join(OUT, 'LICENSE-Rocketbox.md'), await get('LICENSE.md'));

  const jobs = [];
  for (const [group, id] of AVATARS) {
    const base = `Assets/Avatars/${group}/${id}/`;
    jobs.push({ kind: 'fbx', src: `${base}Export/${id}.fbx`, dst: join(OUT, id, `${id}.fbx`) });
    for (const f of files.filter((p) => p.startsWith(`${base}Textures/`) && /_(body|head|opacity)_color\.tga$/i.test(p))) {
      const name = f.split('/').pop();
      const part = name.match(/_(body|head|opacity)_color/i)[1].toLowerCase();
      jobs.push({ kind: 'tex', part, src: f, dst: join(OUT, id, name.replace(/\.tga$/i, '.png')) });
    }
  }
  for (const [clip, [folder, stem]] of Object.entries(CLIPS)) for (const g of ['m', 'f']) {
    jobs.push({ kind: 'fbx', src: `Assets/Animations/${folder}/${g}_${stem}.max.fbx`, dst: join(OUT, 'anims', `${g}_${clip}.fbx`) });
  }
  let done = 0;
  await pool(jobs, 4, async (j) => {
    if (await exists(j.dst)) { done++; return; }
    await mkdir(join(j.dst, '..'), { recursive: true });
    const buf = await get(j.src);
    if (j.kind === 'fbx') await writeFile(j.dst, buf);
    else await writeFile(j.dst, encodePng(shrink(decodeTga(buf), SIZE[j.part]), j.part === 'opacity'));
    done++;
    console.log(`[${done}/${jobs.length}] ${j.src.split('/').slice(-2).join('/')}`);
  });
  await writeFile(join(OUT, 'manifest.json'), JSON.stringify({ source: `https://github.com/${REPO}/tree/${SHA}`, licence: 'MIT (see LICENSE-Rocketbox.md)', avatars: AVATARS.map(([, id]) => id), clips: Object.keys(CLIPS) }, null, 2));
  console.log(`Done: ${jobs.length} files in ${OUT}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main().catch((e) => { console.error(e.message); process.exit(1); });
