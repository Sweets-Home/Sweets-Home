// Fence balance, syntax of every new or changed code block (against ./baseline), names the revisions removed, ticket IDs.
const fs = require('fs');
const path = require('path');
const ts = require('typescript');
const { PLANS_DIR, BASELINE_DIR, FILES, blocks } = require('./lib.cjs');

let failures = 0;
const report = [`typescript ${ts.version}; plans ${PLANS_DIR}; baseline ${BASELINE_DIR}`];
for (const f of Object.values(FILES)) {
  const s = fs.readFileSync(path.join(PLANS_DIR, f), 'utf8').replace(/\r\n/g, '\n');
  const fences = s.split('\n').filter((l) => /^```/.test(l)).length;
  if (fences % 2) failures += 1;
  report.push(`${f}: ${fences} fence lines (${fences % 2 ? 'UNBALANCED' : 'balanced'})`);
  const basePath = path.join(BASELINE_DIR, f);
  const before = new Set(fs.existsSync(basePath) ? blocks(fs.readFileSync(basePath, 'utf8').replace(/\r\n/g, '\n')).map((b) => b.code) : []);
  const changed = blocks(s).filter((b) => ['ts', 'tsx', 'js'].includes(b.lang) && !before.has(b.code));
  let bad = 0;
  for (const b of changed) {
    const kind = b.lang === 'tsx' ? ts.ScriptKind.TSX : b.lang === 'js' ? ts.ScriptKind.JS : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(`block.${b.lang}`, b.code, ts.ScriptTarget.ES2022, true, kind);
    const d = (sf.parseDiagnostics ?? [])[0];
    if (d) { bad += 1; report.push(`  SYNTAX ${f}:${b.line + sf.getLineAndCharacterOfPosition(d.start ?? 0).line + 1}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`); }
  }
  failures += bad;
  report.push(`  code blocks changed since baseline: ${changed.length}, syntax errors: ${bad}`);
}
const stale = [
  [/findRecentDuplicate/, 'client-side duplicate page scan'],
  [/'k-xxxxxxxx/, 'invalid k- UUID fallback'],
  [/sah_test'/, 'shared test database URL'],
  [/infra\/db-init/, 'shared test database init file'],
  [/truncateDisposable/, 'old reset that refused run database names (R3)'],
  [/await admitCheckout\(deps, sessionId\);\n/, 'unbounded inline admission in the route'],
  [/await untilBlocked\(\)/, 'lock tests that wait for any lock instead of the holder (R3)'],
  [/await sweepStaleRunDatabases\(\)/, 'automatic database sweep (R4: must stay off)'],
  [/test:db:sweep -w @sah\/api\n/, 'sweep step in CI (R4)'],
  [/WITH \(FORCE\)/, 'forced database drop (R4)'],
  [/dropRunDatabase\([^,)]*\)/, 'drop by name alone, without the owner (R4)'],
  [/Ghorayeba box', added: \['peanut'\][^\n]*\n\s*offer: fixtureOffer\(\{ offerId: '[^']+', makerId: 'b', totalMinor: 1590 \}\)/, 'inconsistent mixed fixture (R3)'],
];
for (const f of Object.values(FILES)) {
  const s = fs.readFileSync(path.join(PLANS_DIR, f), 'utf8');
  for (const [re, what] of stale) if (re.test(s)) { failures += 1; report.push(`STALE in ${f}: ${what}`); }
}
const p01 = fs.readFileSync(path.join(PLANS_DIR, FILES.plan01), 'utf8');
const ids = [...p01.matchAll(/^> \| (R[234]-[\w]+) \|/gm)].map((m) => m[1]);
const dup = ids.filter((x, i) => ids.indexOf(x) !== i);
report.push(`ticket and amendment rows in Plan 01: ${ids.length} (${ids.join(', ')})`);
if (dup.length) { failures += 1; report.push('DUPLICATE IDs: ' + dup.join(', ')); }
console.log(report.join('\n'));
console.log(failures ? `FAILED: ${failures}` : 'ALL STATIC CHECKS PASSED');
process.exit(failures ? 1 : 0);
