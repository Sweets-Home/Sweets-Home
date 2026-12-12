// Small, tested rules the HQ page relies on (review findings M-A, M-B, M-C, L-A, L-B, L-C).

const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const AUTOMATION = new Set(['github-actions[bot]', 'claude[bot]']);

// A report counts only if a member, collaborator or our automation wrote it, on an HQ task.
export function trustedReport(c, taskIssues) {
  const n = +((String(c.issue_url || '').match(/\/(\d+)$/) || [])[1] || 0);
  if (!taskIssues.has(n)) return false;
  if (TRUSTED.has(c.author_association)) return true;
  return !!(c.user && c.user.type === 'Bot' && AUTOMATION.has(c.user.login));
}

// Team config issue body: preface, a ```json block, and anything after it.
export function parseConfig(body) {
  const s = String(body || '');
  const m = s.match(/```json\s*\n?([\s\S]*?)```/);
  const fail = { ok: false, data: null, preface: '', suffix: '' };
  if (!m) return fail;
  let data;
  try { data = JSON.parse(m[1]); } catch { return fail; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return fail;
  for (const k of ['members', 'departments']) if (data[k] !== undefined && !Array.isArray(data[k])) return fail;
  return { ok: true, data, preface: s.slice(0, m.index).trim(), suffix: s.slice(m.index + m[0].length) };
}

export function configBody(parsed, data) {
  if (!parsed || !parsed.ok) throw new Error('The HQ team config is unreadable; fix the hq:config issue on GitHub first.');
  // Backticks are written as \u0060 so text like ```bash``` can't end the json block early (review N-2).
  const json = JSON.stringify(data, null, 1).replace(/`/g, '\\u0060');
  return (parsed.preface ? parsed.preface + '\n\n' : '') + '```json\n' + json + '\n```' + parsed.suffix;
}

// Replace only the description part of an issue body, keep everything else, never truncate.
export function replaceDescription(oldBody, desc, after) {
  const body = String(oldBody || '');
  const text = String(desc || '').trim() + (after ? '\n\nAfter: ' + after : '');
  const sec = body.match(/(### What to do[ \t]*\n)([\s\S]*?)(?=\n### |$)/);
  if (sec) return body.slice(0, sec.index) + sec[1] + '\n' + text + '\n' + body.slice(sec.index + sec[0].length);
  const cut = body.indexOf('\n---\n');
  return cut >= 0 ? text + '\n' + body.slice(cut) : text;
}

const MANAGED = /^(hq:task$|status:|agent:|run:|priority:)/;
// Labels to add and remove; labels the HQ does not manage are never removed.
// Tasks use the default managed set; findings pass /^finding:/ (review N-1).
export function labelChanges(oldLabels, newLabels, managed = MANAGED) {
  const before = new Set(oldLabels || []), after = new Set(newLabels || []);
  return {
    add: [...after].filter((l) => !before.has(l)),
    remove: [...before].filter((l) => !after.has(l) && managed.test(l)),
  };
}

export const safeColor = (c, fallback) => (/^#[0-9a-f]{6}$/i.test(String(c || '')) ? c : fallback);
export const safePriority = (p) => (/^P[0-3]$/.test(String(p || '')) ? p : '');

// Fill {name} placeholders without letting data trigger String.replace's $ patterns.
export function fill(s, vars) {
  return String(s).replace(/\{(\w+)\}/g, (all, k) => (vars && k in vars ? String(vars[k]) : all));
}
