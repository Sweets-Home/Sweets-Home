// Live data for the 3D office: who is signed in, the team from the pinned hq:config issue,
// and tasks from GitHub issues labelled hq:task. The building layout and each person's look
// stay in office.json; anyone new on the HQ gets a default look until one is set.

const L2ST = { 'status:waiting': 'waiting', 'status:ready': 'ready', 'status:in-progress': 'progress', 'status:in-review': 'review' };
const labels = (i) => (i.labels || []).map((l) => (typeof l === 'string' ? l : l.name));
const pick = (L, p) => { const x = L.find((l) => l.startsWith(p)); return x ? x.slice(p.length) : ''; };

export function toTask(i) {
  const L = labels(i);
  const m = String(i.title || '').match(/^\[([^\]]{1,40})\]\s*(.*)$/);
  let status = 'waiting';
  for (const l of L) if (L2ST[l]) status = L2ST[l];
  if (i.state === 'closed') status = L.includes('status:verified') ? 'verified' : 'merged';
  return {
    id: 'gh-' + i.number, issue: i.number, code: m ? m[1] : '#' + i.number, title: m ? m[2] : String(i.title || ''),
    priority: pick(L, 'priority:') || 'P2', status, assignee: pick(L, 'agent:'),
  };
}

// Merge the live team into office.json: keep the 3D rooms, take people from GitHub.
export function mergeTeam(office, cfgMembers) {
  if (!Array.isArray(cfgMembers) || !cfgMembers.length) return office;
  const rooms = new Set(office.departments.map((d) => d.id));
  const byId = new Map(office.members.map((m) => [m.id, m]));
  const agentDefault = office.members.find((m) => m.kind === 'agent');
  const founderDefault = office.members.find((m) => m.kind === 'founder') || agentDefault;
  const members = cfgMembers
    .filter((m) => m && m.id && (m.kind === 'agent' || m.kind === 'founder'))
    .map((m, k) => {
      const base = byId.get(m.id) || (m.kind === 'founder' ? founderDefault : agentDefault);
      const dept = rooms.has(m.dept) && m.dept !== 'br' ? m.dept : (m.kind === 'founder' ? 'fd' : 'eng');
      return { ...base, ...m, id: m.id, dept, order: m.order ?? 100 + k, look: base.look, avatar: byId.has(m.id) ? base.avatar : base.avatar };
    });
  return { ...office, members };
}

async function getJson(url) {
  const r = await fetch(url, { credentials: 'same-origin' });
  if (r.status === 401) { const e = new Error('signed out'); e.signedOut = true; throw e; }
  if (!r.ok) throw new Error(`${url.split('?')[0]}: HTTP ${r.status}`);
  return r.json();
}

export async function loadLive(office) {
  const me = await getJson('/auth/me');
  const base = '/api/repos/' + me.repo;
  const tasks = [];
  for (let p = 1; p <= 3; p++) {
    const page = await getJson(`${base}/issues?labels=hq%3Atask&state=all&per_page=100&page=${p}`);
    tasks.push(...page);
    if (page.length < 100) break;
  }
  const cfgIssues = await getJson(`${base}/issues?labels=hq%3Aconfig&state=open&per_page=5`);
  let cfg = null;
  const ci = cfgIssues.find((i) => !i.pull_request);
  const m = ci && String(ci.body || '').match(/```json\s*([\s\S]*?)```/);
  try { if (m) cfg = JSON.parse(m[1]); } catch { cfg = null; }
  return {
    login: me.login,
    office: mergeTeam(office, cfg && cfg.members),
    taskExport: {
      exportedAt: new Date().toISOString(),
      live: true,
      tasks: tasks.filter((i) => !i.pull_request && i.state_reason !== 'not_planned').map(toTask),
    },
  };
}
