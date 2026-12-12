// The "plan" step of .github/workflows/hq-auto.yml, run with actions/github-script.
// Decides which HQ tasks start automatically. Tests: tools/hq/plan.test.mjs
//
// Safety rules (review of PR #145):
// - Only people with write, maintain or admin access can start work, by labelling (M-4)
//   or by closing a chain's last dependency.
// - Only tasks opened by people with write access start automatically (M-2).
// - Only HQ CLAIM / HQ AUTO-START comments from collaborators or GitHub Actions count (M-1).
// - At most MAX_CLAUDE automatic Claude runs at a time across both workflows (M-3).
// - Chain steps start only when every dependency was completed, not closed as not planned.
// - Report-only roles never start automatically: an automatic run is a full session with write access,
//   which their role file's tool limits do not restrict (review of PR #153, M-3).
const MAX_CLAUDE = 2;
const REPORT_ONLY = new Set(['rasid']);
const WRITE = new Set(['admin', 'maintain', 'write']);
const TRUSTED_ASSOC = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const FILES = { atlas: 'atlas-cto', rami: 'rami-web', noor: 'noor-mobile', maya: 'maya-payments', omar: 'omar-orders',
  kareem: 'kareem-checkout', zain: 'zain-platform', lina: 'lina-qa', nabil: 'nabil-security', salma: 'salma-product',
  yara: 'yara-design', hadi: 'hadi-growth', reem: 'reem-ops', sami: 'sami-research' };
const SAFE_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

const names = (i) => (i.labels || []).map((l) => (typeof l === 'string' ? l : l.name));
const deps = (i) => { const m = (i.body || '').match(/^After:\s*(.+)$/mi); return m ? [...m[1].matchAll(/#(\d+)/g)].map((x) => +x[1]) : []; };
const trustedMarker = (c, head) =>
  new RegExp('^' + head, 'm').test(c.body || '') &&
  (TRUSTED_ASSOC.has(c.author_association) || (c.user && c.user.type === 'Bot' && c.user.login === 'github-actions[bot]'));

module.exports = async function plan({ github, context, core }) {
  const { owner, repo } = context.repo;
  const ev = context.payload;
  const permCache = new Map();
  async function canWrite(login) {
    if (!login) return false;
    if (!permCache.has(login)) {
      let p = 'none';
      try { p = (await github.rest.repos.getCollaboratorPermissionLevel({ owner, repo, username: login })).data.permission; } catch { p = 'none'; }
      permCache.set(login, WRITE.has(p));
    }
    return permCache.get(login);
  }
  const files = { ...FILES };
  try {
    const cfg = await github.rest.issues.listForRepo({ owner, repo, labels: 'hq:config', state: 'open', per_page: 1 });
    const m = cfg.data[0] && (cfg.data[0].body || '').match(/```json\s*([\s\S]*?)```/);
    if (m) for (const a of (JSON.parse(m[1]).members || [])) if (a && SAFE_NAME.test(String(a.id)) && SAFE_NAME.test(String(a.agent))) files[a.id] = a.agent;
  } catch (e) { core.warning('Team config not read: ' + e.message); }
  const allDone = async (ds) => {
    for (const d of ds) {
      const r = await github.rest.issues.get({ owner, repo, issue_number: d });
      if (r.data.state !== 'closed' || r.data.state_reason === 'not_planned') return false;
    }
    return true;
  };

  core.setOutput('claude', '[]');
  core.setOutput('codex', '[]');
  if (ev.sender && ev.sender.type === 'Bot') { core.info('Change made by a bot; not starting.'); return; }
  if (!(await canWrite(ev.sender && ev.sender.login))) { core.info('Sender lacks write access; not starting.'); return; }

  const candidates = [];
  if (ev.action === 'closed') {
    const done = ev.issue.number;
    const open = await github.paginate(github.rest.issues.listForRepo, { owner, repo, state: 'open', labels: 'hq:task', per_page: 100 });
    for (const i of open) {
      if (i.pull_request || !deps(i).includes(done) || !names(i).includes('status:waiting')) continue;
      if (!(await allDone(deps(i)))) continue;
      await github.rest.issues.removeLabel({ owner, repo, issue_number: i.number, name: 'status:waiting' }).catch(() => {});
      await github.rest.issues.addLabels({ owner, repo, issue_number: i.number, labels: ['status:ready'] });
      await github.rest.issues.createComment({ owner, repo, issue_number: i.number,
        body: `HQ: everything this task waits for (${deps(i).map((d) => '#' + d).join(', ')}) is done, so it moved to Ready.` });
      i.labels = names(i).filter((n) => n !== 'status:waiting').concat('status:ready');
      candidates.push(i);
    }
  } else {
    candidates.push(ev.issue);
  }

  let claudeRunning = null;
  async function countClaude() {
    let n = 0;
    for (const status of ['in_progress', 'queued']) {
      const runs = (await github.rest.actions.listWorkflowRunsForRepo({ owner, repo, status, per_page: 100 })).data.workflow_runs || [];
      for (const r of runs) {
        if (r.id === context.runId) continue;
        if (r.name === 'claude') n++;
        else if (r.name === 'hq-auto') {
          const jobs = (await github.rest.actions.listJobsForWorkflowRun({ owner, repo, run_id: r.id })).data.jobs || [];
          n += jobs.filter((j) => String(j.name).startsWith('claude') && ['in_progress', 'queued'].includes(j.status)).length;
        }
      }
    }
    return n;
  }

  const claude = [], codex = [];
  for (const i of candidates) {
    const L = names(i);
    if (i.state !== 'open' || !L.includes('hq:task') || !L.includes('status:ready')) continue;
    const run = L.includes('run:claude') ? 'claude' : L.includes('run:codex') ? 'codex' : null;
    if (!run) continue;
    if (deps(i).length && !(await allDone(deps(i)))) { core.info(`#${i.number} still waits on unfinished tasks.`); continue; }
    const agentLabel = L.find((n) => n.startsWith('agent:'));
    const agent = agentLabel && SAFE_NAME.test(agentLabel.slice(6)) ? agentLabel.slice(6) : '';
    if (REPORT_ONLY.has(agent)) {
      await github.rest.issues.createComment({ owner, repo, issue_number: i.number,
        body: `HQ: not started automatically, because ${agent} is a report-only role. Run it as a subagent from a Claude session instead (docs/hq/monitoring.md).` });
      continue;
    }
    if (!(await canWrite(i.user && i.user.login))) {
      await github.rest.issues.createComment({ owner, repo, issue_number: i.number,
        body: 'HQ: not started automatically, because this issue was opened by someone without write access to the repository. To run it, open a new HQ task with the same content.' });
      continue;
    }
    const comments = await github.paginate(github.rest.issues.listComments, { owner, repo, issue_number: i.number, per_page: 100 });
    if (comments.some((c) => trustedMarker(c, 'HQ AUTO-START') || trustedMarker(c, 'HQ CLAIM'))) { core.info(`#${i.number} already started or claimed.`); continue; }
    if (run === 'claude') {
      if (claudeRunning === null) claudeRunning = await countClaude();
      if (claudeRunning + claude.length >= MAX_CLAUDE) {
        await github.rest.issues.createComment({ owner, repo, issue_number: i.number,
          body: `HQ: not started, because ${MAX_CLAUDE} automatic Claude runs are already active. Remove and re-add the run:claude label when one finishes.` });
        continue;
      }
    }

    const file = files[agent] && SAFE_NAME.test(files[agent]) ? files[agent] : '';
    await github.rest.issues.createComment({ owner, repo, issue_number: i.number,
      body: `HQ AUTO-START\nrunner: ${run}\nagent: ${agent || 'none'}\nStarted automatically because the task is Ready with run:${run}. The run claims it next (docs/hq/shared-tasks.md).` });
    (run === 'claude' ? claude : codex).push({ n: i.number, agent, file });
  }
  core.setOutput('claude', JSON.stringify(claude));
  core.setOutput('codex', JSON.stringify(codex));
};
