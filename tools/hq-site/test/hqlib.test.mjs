import test from 'node:test';
import assert from 'node:assert/strict';
import { trustedReport, parseConfig, configBody, replaceDescription, labelChanges, safeColor, safePriority, fill } from '../public/hq-lib.js';

const tasks = new Set([119, 122]);
const comment = (o) => ({ id: 1, issue_url: 'https://api.github.com/repos/o/r/issues/122', author_association: 'COLLABORATOR', user: { login: 'founder-a', type: 'User' }, body: 'HQ REPORT\nagent: nabil', ...o });

test('M-A: only members, collaborators and GitHub automation can file reports, and only on HQ tasks', () => {
  for (const a of ['OWNER', 'MEMBER', 'COLLABORATOR']) assert.equal(trustedReport(comment({ author_association: a }), tasks), true, a);
  for (const a of ['NONE', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', undefined]) assert.equal(trustedReport(comment({ author_association: a }), tasks), false, String(a));
  assert.equal(trustedReport(comment({ author_association: 'NONE', user: { login: 'github-actions[bot]', type: 'Bot' } }), tasks), true, 'the hq-auto workflow');
  assert.equal(trustedReport(comment({ author_association: 'NONE', user: { login: 'evil[bot]', type: 'Bot' } }), tasks), false, 'other bots');
  assert.equal(trustedReport(comment({ issue_url: 'https://api.github.com/repos/o/r/issues/5' }), tasks), false, 'not an HQ task');
});

const cfgBody = 'The HQ site rewrites this issue.\n\n```json\n{"version":2,"departments":[{"id":"eng"}],"members":[{"id":"atlas"},{"id":"lina"}]}\n```\n\nNotes kept after the block.';

test('M-B: a readable config keeps its preface and the text after the block', () => {
  const p = parseConfig(cfgBody);
  assert.equal(p.ok, true);
  assert.equal(p.data.members.length, 2);
  p.data.members.push({ id: 'new' });
  const out = configBody(p, p.data);
  assert.ok(out.startsWith('The HQ site rewrites this issue.\n\n```json\n'));
  assert.ok(out.endsWith('\n```\n\nNotes kept after the block.'));
  assert.equal(parseConfig(out).data.members.length, 3);
});

test('M-B: a missing or broken config is never written over', () => {
  for (const body of ['no json here', '```json\n{"members":[{"id":"a"},]}\n```', '```json\n[1,2]\n```', '', '```json\n{"members":"x"}\n```']) {
    const p = parseConfig(body);
    assert.equal(p.ok, false, JSON.stringify(body));
    assert.throws(() => configBody(p, { members: [] }), /unreadable/);
  }
});

const issueBody = '### What to do\n\nOld task text.\n\n### Done when\n\nTests pass.\n\n### Files or folders this task may change\n\napps/api';

test('M-C: editing the description replaces only that part of a template issue', () => {
  const out = replaceDescription(issueBody, 'New task text.', '');
  assert.ok(out.includes('### What to do\n\nNew task text.\n'));
  assert.ok(out.includes('### Done when\n\nTests pass.'));
  assert.ok(out.includes('apps/api'));
  assert.ok(!out.includes('Old task text.'));
});

test('M-C: a plain issue keeps everything after the first --- and never truncates', () => {
  const long = 'x'.repeat(3000);
  const plain = 'Old desc\n\nAfter: #1\n\n---\nAgent: `agent:zain`\nMore notes.';
  const out = replaceDescription(plain, long, '#119, #120');
  assert.ok(out.startsWith(long + '\n\nAfter: #119, #120\n\n---\nAgent: `agent:zain`\nMore notes.'));
  assert.ok(!out.includes('Old desc'));
  assert.ok(!out.includes('After: #1\n'));
  const noAfter = replaceDescription(plain, 'Short', '');
  assert.ok(!/^After:/m.test(noAfter));
  assert.equal(replaceDescription('', 'Hello', '#5'), 'Hello\n\nAfter: #5');
});

test('M-C: in a template issue the After line is kept in the What to do section', () => {
  const out = replaceDescription(issueBody, 'Text', '#9');
  assert.ok(out.includes('### What to do\n\nText\n\nAfter: #9\n'));
  assert.ok(out.includes('### Done when'));
});

test('L-C: only the labels that change are added or removed', () => {
  const { add, remove } = labelChanges(['hq:task', 'status:ready', 'agent:zain', 'needs-human-signoff'], ['hq:task', 'status:in-progress', 'agent:zain', 'run:claude']);
  assert.deepEqual(add.sort(), ['run:claude', 'status:in-progress']);
  assert.deepEqual(remove, ['status:ready'], 'a label the HQ does not manage is never removed');
});

test('L-A and L-B: colours and priority classes are only ever safe values', () => {
  assert.equal(safeColor('#a1B2c3', '#000000'), '#a1B2c3');
  for (const bad of ['#000"/><a href="x">', 'red', '#12345', '', null, 'url(x)']) assert.equal(safeColor(bad, '#111111'), '#111111');
  assert.equal(safePriority('P0'), 'P0');
  for (const bad of ['p0', 'P4', 'P1 x" onclick="y', '', undefined]) assert.equal(safePriority(bad), '');
});

test('nit: text filling does not expand $ patterns from data', () => {
  assert.equal(fill('Task {x} saved', { x: "$& and $' and $1" }), "Task $& and $' and $1 saved");
});

test('N-1: a finding can move between accepted, rejected and proposed', () => {
  const FINDING = /^finding:/;
  assert.deepEqual(labelChanges(['hq:finding', 'finding:accepted'], ['hq:finding', 'finding:rejected'], FINDING), { add: ['finding:rejected'], remove: ['finding:accepted'] });
  assert.deepEqual(labelChanges(['hq:finding', 'finding:rejected', 'agent:sami'], ['hq:finding', 'agent:sami'], FINDING), { add: [], remove: ['finding:rejected'] });
  assert.deepEqual(labelChanges(['hq:finding', 'finding:accepted', 'needs-human-signoff'], ['hq:finding'], FINDING).remove, ['finding:accepted']);
});

test('N-2: backticks in team text survive a save and read back', () => {
  const p = parseConfig(cfgBody);
  p.data.members[0].persona = 'Use ```bash``` blocks and `inline` code';
  const out = configBody(p, p.data);
  const back = parseConfig(out);
  assert.equal(back.ok, true);
  assert.equal(back.data.members[0].persona, 'Use ```bash``` blocks and `inline` code');
});
