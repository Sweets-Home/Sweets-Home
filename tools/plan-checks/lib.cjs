// Shared helpers for the plan checks. Paths are relative: by default the plans are in the folder above this one and the
// earlier revision used for "changed block" detection is in ./baseline. Override with PLANS_DIR and BASELINE_DIR.
const fs = require('fs');
const path = require('path');

// In the repository the plans live in docs/superpowers/plans; in a review zip they sit in the folder above.
const inRepo = path.join(__dirname, '..', '..', 'docs', 'superpowers', 'plans');
const PLANS_DIR = path.resolve(process.env.PLANS_DIR ?? (fs.existsSync(inRepo) ? inRepo : path.join(__dirname, '..')));
const BASELINE_DIR = path.resolve(process.env.BASELINE_DIR ?? path.join(__dirname, 'baseline'));
const FILES = {
  plan01: '2026-11-19-01-server-core-ready-pickup.md',
  plan02: '2026-11-19-02-mobile-web-clients-slice.md',
  roadmap: '2026-11-19-00-roadmap.md',
  brief: '2026-11-19-review-brief.md',
};
const readPlan = (key) => fs.readFileSync(path.join(PLANS_DIR, FILES[key]), 'utf8').replace(/\r\n/g, '\n');

/** The code block that follows a line such as "`packages/contracts/src/ids.ts`:". */
function block(text, header) {
  const i = text.indexOf(header + '\n```');
  if (i < 0) throw new Error('no block after ' + header);
  const start = text.indexOf('\n', text.indexOf('```', i)) + 1;
  return text.slice(start, text.indexOf('\n```', start));
}

function blocks(text) {
  const out = []; const re = /^```(\w*)[^\n]*\n([\s\S]*?)^```\s*$/gm; let m;
  while ((m = re.exec(text))) out.push({ lang: m[1], code: m[2], line: text.slice(0, m.index).split('\n').length });
  return out;
}

const DOMAIN_FILES = ['money', 'allocation', 'pricing', 'deadlines', 'roles', 'fingerprint', 'calendar', 'index'];
/** Writes the plan's real @sah/domain package (Plan 01 Task 2) into `dir`, optionally rewriting imports to `ext`. */
function writeDomain(dir, ext = '') {
  const p01 = readPlan('plan01');
  fs.mkdirSync(dir, { recursive: true });
  for (const f of DOMAIN_FILES) {
    let code = block(p01, `\`packages/domain/src/${f}.ts\`:`);
    if (ext) code = code.replace(/from '\.\/([a-z-]+)'/g, `from './$1${ext}'`);
    fs.writeFileSync(path.join(dir, `${f}${ext || '.ts'}`), code);
  }
}

function fresh(dir) { fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true }); return dir; }

module.exports = { PLANS_DIR, BASELINE_DIR, FILES, readPlan, block, blocks, writeDomain, fresh };
