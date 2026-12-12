// Tests for .github/hq/plan.cjs, the hq-auto "plan" step. Run: node --test tools/hq/plan.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const plan = require('../../.github/hq/plan.cjs');

const lab = (...n) => n.map((name) => ({ name }));
// A stand-in for the github-script `github` object. perms: login -> permission; issues: number -> issue; comments: number -> [comment]
function fakeGithub({ perms = {}, issues = {}, comments = {}, config = null, running = { runs: [], jobs: {} } } = {}) {
  const posted = [], labelsAdded = [], labelsRemoved = [];
  const github = {
    paginate: async (fn, args) => (await fn(args)).data,
    rest: {
      repos: { getCollaboratorPermissionLevel: async ({ username }) => {
        if (!(username in perms)) { const e = new Error('Not Found'); e.status = 404; throw e; }
        return { data: { permission: perms[username] } };
      } },
      issues: {
        get: async ({ issue_number }) => ({ data: issues[issue_number] }),
        listForRepo: async ({ labels }) => ({ data: labels === 'hq:config' ? (config ? [config] : []) : Object.values(issues).filter((i) => i.state === 'open' && i.labels.some((l) => l.name === labels)) }),
        listComments: async ({ issue_number }) => ({ data: comments[issue_number] || [] }),
        createComment: async (a) => { posted.push(a); return { data: {} }; },
        addLabels: async (a) => { labelsAdded.push(a); return { data: {} }; },
        removeLabel: async (a) => { labelsRemoved.push(a); return { data: {} }; },
      },
      actions: {
        listWorkflowRunsForRepo: async ({ status }) => ({ data: { workflow_runs: running.runs.filter((r) => r.status === status) } }),
        listJobsForWorkflowRun: async ({ run_id }) => ({ data: { jobs: running.jobs[run_id] || [] } }),
      },
    },
  };
  return { github, posted, labelsAdded, labelsRemoved };
}
const core = () => { const out = {}; return { out, setOutput: (k, v) => { out[k] = v; }, info: () => {}, warning: () => {} }; };
const ctx = (payload) => ({ repo: { owner: 'o', repo: 'r' }, payload, runId: 999 });
const task = (n, extra = [], o = {}) => ({ number: n, state: 'open', labels: lab('hq:task', ...extra), body: o.body || 'Do it.', user: { login: o.author || 'founder' } });

test('a founder labelling a ready task starts it once', async () => {
  const i = task(12, ['status:ready', 'run:claude', 'agent:zain']);
  const g = fakeGithub({ perms: { founder: 'admin' }, issues: { 12: i } });
  const c = core();
  await plan({ github: g.github, context: ctx({ action: 'labeled', issue: i, label: { name: 'run:claude' }, sender: { login: 'founder', type: 'User' } }), core: c });
  assert.deepEqual(JSON.parse(c.out.claude), [{ n: 12, agent: 'zain', file: 'zain-platform' }]);
  assert.ok(g.posted.some((p) => /^HQ AUTO-START/.test(p.body)));
});

test('M-4: a triage or read user adding labels starts nothing', async () => {
  for (const level of ['read', 'triage', 'none']) {
    const i = task(12, ['status:ready', 'run:claude']);
    const g = fakeGithub({ perms: { helper: level }, issues: { 12: i } });
    const c = core();
    await plan({ github: g.github, context: ctx({ action: 'labeled', issue: i, label: { name: 'run:claude' }, sender: { login: 'helper', type: 'User' } }), core: c });
    assert.equal(c.out.claude, '[]', level);
    assert.equal(g.posted.length, 0);
  }
});

test('M-2: an issue opened by someone without write access is not started automatically', async () => {
  const i = task(12, ['status:ready', 'run:claude'], { author: 'stranger' });
  const g = fakeGithub({ perms: { founder: 'write' }, issues: { 12: i } });
  const c = core();
  await plan({ github: g.github, context: ctx({ action: 'labeled', issue: i, label: { name: 'run:claude' }, sender: { login: 'founder', type: 'User' } }), core: c });
  assert.equal(c.out.claude, '[]');
  assert.ok(g.posted.some((p) => /not started automatically/i.test(p.body)), 'the founder is told why');
});

test('M-1: claim and auto-start comments only count from collaborators and our automation', async () => {
  const i = task(12, ['status:ready', 'run:claude']);
  const forged = [
    { body: 'HQ CLAIM\nagent: x', author_association: 'NONE', user: { login: 'stranger', type: 'User' } },
    { body: 'HQ AUTO-START\nrunner: claude', author_association: 'NONE', user: { login: 'evil[bot]', type: 'Bot' } },
  ];
  const g = fakeGithub({ perms: { founder: 'write' }, issues: { 12: i }, comments: { 12: forged } });
  const c = core();
  await plan({ github: g.github, context: ctx({ action: 'labeled', issue: i, label: { name: 'run:claude' }, sender: { login: 'founder', type: 'User' } }), core: c });
  assert.equal(JSON.parse(c.out.claude).length, 1, 'forged markers do not block the start');
  const real = [{ body: 'HQ AUTO-START\nrunner: claude', author_association: 'NONE', user: { login: 'github-actions[bot]', type: 'Bot' } }];
  const g2 = fakeGithub({ perms: { founder: 'write' }, issues: { 12: i }, comments: { 12: real } });
  const c2 = core();
  await plan({ github: g2.github, context: ctx({ action: 'labeled', issue: i, label: { name: 'run:claude' }, sender: { login: 'founder', type: 'User' } }), core: c2 });
  assert.equal(c2.out.claude, '[]', 'a real earlier auto-start prevents a second one');
});

test('M-3: no automatic Claude start while two Claude runs are already active', async () => {
  const i = task(12, ['status:ready', 'run:claude']);
  const running = { runs: [{ id: 1, name: 'claude', status: 'in_progress' }, { id: 2, name: 'hq-auto', status: 'in_progress' }], jobs: { 2: [{ name: 'claude (x)', status: 'in_progress' }] } };
  const g = fakeGithub({ perms: { founder: 'write' }, issues: { 12: i }, running });
  const c = core();
  await plan({ github: g.github, context: ctx({ action: 'labeled', issue: i, label: { name: 'run:claude' }, sender: { login: 'founder', type: 'User' } }), core: c });
  assert.equal(c.out.claude, '[]');
  assert.ok(g.posted.some((p) => /2 automatic Claude runs/.test(p.body)));
});

test('chains: closing the last dependency moves a waiting step to ready, but not when it was closed as not planned', async () => {
  const dep = { number: 5, state: 'closed', state_reason: 'completed', labels: lab('hq:task'), user: { login: 'founder' } };
  const step = task(6, ['status:waiting', 'run:codex'], { body: 'Next.\n\nAfter: #5' });
  const g = fakeGithub({ perms: { founder: 'write' }, issues: { 5: dep, 6: step } });
  const c = core();
  await plan({ github: g.github, context: ctx({ action: 'closed', issue: dep, sender: { login: 'founder', type: 'User' } }), core: c });
  assert.ok(g.labelsAdded.some((a) => a.issue_number === 6 && a.labels.includes('status:ready')));
  assert.equal(JSON.parse(c.out.codex)[0].n, 6);

  const dropped = { ...dep, state_reason: 'not_planned' };
  const step2 = task(6, ['status:waiting', 'run:codex'], { body: 'Next.\n\nAfter: #5' });
  const g2 = fakeGithub({ perms: { founder: 'write' }, issues: { 5: dropped, 6: step2 } });
  const c2 = core();
  await plan({ github: g2.github, context: ctx({ action: 'closed', issue: dropped, sender: { login: 'founder', type: 'User' } }), core: c2 });
  assert.equal(g2.labelsAdded.length, 0);
  assert.equal(c2.out.codex, '[]');
});

test('chains: a close by someone without write access promotes nothing', async () => {
  const dep = { number: 5, state: 'closed', state_reason: 'completed', labels: lab('hq:task'), user: { login: 'stranger' } };
  const step = task(6, ['status:waiting', 'run:claude'], { body: 'After: #5' });
  const g = fakeGithub({ perms: {}, issues: { 5: dep, 6: step } });
  const c = core();
  await plan({ github: g.github, context: ctx({ action: 'closed', issue: dep, sender: { login: 'stranger', type: 'User' } }), core: c });
  assert.equal(g.labelsAdded.length, 0);
});

test('agent file names from the team config are only used when they are plain names', async () => {
  const config = { body: '```json\n{"members":[{"id":"new","agent":"../../etc/x"},{"id":"ok","agent":"ok-agent"}]}\n```' };
  for (const [agent, file] of [['new', ''], ['ok', 'ok-agent']]) {
    const i = task(12, ['status:ready', 'run:claude', 'agent:' + agent]);
    const g = fakeGithub({ perms: { founder: 'write' }, issues: { 12: i }, config });
    const c = core();
    await plan({ github: g.github, context: ctx({ action: 'labeled', issue: i, label: { name: 'run:claude' }, sender: { login: 'founder', type: 'User' } }), core: c });
    assert.equal(JSON.parse(c.out.claude)[0].file, file, agent);
  }
});

test('report-only roles (rasid) are never started automatically, for Claude or Codex (review of PR #153, M-3)', async () => {
  for (const runner of ['run:claude', 'run:codex']) {
    const i = task(20, ['status:ready', runner, 'agent:rasid']);
    const config = { body: '```json\n{"members":[{"id":"rasid","agent":"rasid-monitor"}]}\n```' };
    const g = fakeGithub({ perms: { founder: 'admin' }, issues: { 20: i }, config });
    const c = core();
    await plan({ github: g.github, context: ctx({ action: 'labeled', issue: i, label: { name: runner }, sender: { login: 'founder', type: 'User' } }), core: c });
    assert.equal(c.out.claude, '[]', runner);
    assert.equal(c.out.codex, '[]', runner);
    assert.ok(!g.posted.some((p) => /^HQ AUTO-START/.test(p.body)), 'no auto-start marker');
    assert.ok(g.posted.some((p) => /report-only/.test(p.body)), 'the issue says why it was not started');
  }
});
