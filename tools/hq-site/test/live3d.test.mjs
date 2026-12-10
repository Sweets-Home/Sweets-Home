import test from 'node:test';
import assert from 'node:assert/strict';
import { toTask, mergeTeam } from '../public/office3d/live.js';

const lab = (...n) => n.map((name) => ({ name }));

test('GitHub issues become 3D office tasks with the same column rules as the board', () => {
  assert.deepEqual(toTask({ number: 119, title: '[F-STRIPE-02] API crash', state: 'open', labels: lab('hq:task', 'status:ready', 'agent:zain', 'priority:P0') }),
    { id: 'gh-119', issue: 119, code: 'F-STRIPE-02', title: 'API crash', priority: 'P0', status: 'ready', assignee: 'zain' });
  assert.equal(toTask({ number: 1, title: 'x', state: 'open', labels: lab('hq:task', 'status:in-progress') }).status, 'progress');
  assert.equal(toTask({ number: 2, title: 'x', state: 'open', labels: lab('hq:task') }).status, 'waiting');
  assert.equal(toTask({ number: 3, title: 'x', state: 'closed', labels: lab('hq:task', 'status:in-review') }).status, 'merged');
  assert.equal(toTask({ number: 4, title: 'x', state: 'closed', labels: lab('hq:task', 'status:verified') }).status, 'verified');
  const plain = toTask({ number: 5, title: 'No code here', state: 'open', labels: ['hq:task'] });
  assert.equal(plain.code, '#5');
  assert.equal(plain.priority, 'P2');
});

const office = {
  departments: ['eng', 'sc', 'pd', 'mo', 'rl', 'fd', 'br'].map((id) => ({ id })),
  members: [
    { id: 'atlas', name: 'Atlas', kind: 'agent', dept: 'eng', look: { skin: 'a' }, avatar: 'Business_Male_01' },
    { id: 'founder-1', name: 'Founder 1', kind: 'founder', dept: 'fd', look: { skin: 'f' }, avatar: 'Business_Male_07' },
  ],
};

test('the live team replaces the sample team but keeps each known person\'s look', () => {
  const out = mergeTeam(office, [
    { id: 'atlas', name: 'Atlas', kind: 'agent', dept: 'sc', role_en: 'CTO' },
    { id: 'newbie', name: 'New Agent', kind: 'agent', dept: 'marketing-2' },
    { id: 'founder-1', name: 'Ahmed', kind: 'founder', dept: 'fd' },
    { id: 'bad', name: 'Bad', kind: 'robot', dept: 'eng' },
  ]);
  assert.deepEqual(out.departments, office.departments, 'rooms stay as built');
  assert.deepEqual(out.members.map((m) => m.id), ['atlas', 'newbie', 'founder-1']);
  const atlas = out.members[0];
  assert.equal(atlas.dept, 'sc');
  assert.equal(atlas.avatar, 'Business_Male_01');
  assert.deepEqual(atlas.look, { skin: 'a' });
  const newbie = out.members[1];
  assert.equal(newbie.dept, 'eng', 'a department with no 3D room falls back to Engineering');
  assert.ok(newbie.avatar && newbie.look, 'a new person gets a default body');
  assert.equal(out.members[2].name, 'Ahmed');
});

test('an empty or missing live team keeps the built-in team', () => {
  assert.equal(mergeTeam(office, []), office);
  assert.equal(mergeTeam(office, null), office);
});
