// node --test tools/hq-vr/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { officeOrigin, roomOf, roomRect, seatPositions, tasksFor, validateData } from './logic.js';

const office = JSON.parse(readFileSync(new URL('./office.json', import.meta.url)));
const { tasks } = JSON.parse(readFileSync(new URL('./tasks.json', import.meta.url)));
const roomIds = office.departments.map((d) => d.id);
const member = (id) => office.members.find((m) => m.id === id);

test('the shipped office.json and tasks.json are valid', () => {
  assert.deepEqual(validateData(office, tasks), []);
  assert.equal(office.members.filter((m) => m.kind === 'founder').length, 2);
});

test('founders sit in the Founders room, idle agents in the break room, busy agents in their department', () => {
  assert.equal(roomOf(member('founder-1'), tasks, roomIds), 'fd');
  assert.equal(roomOf(member('lina'), tasks, roomIds), 'sc'); // Q3-ACC in progress
  assert.equal(roomOf(member('omar'), tasks, roomIds), 'br'); // only merged work
  assert.equal(roomOf(member('nabil'), tasks, roomIds), 'br'); // only waiting work
});

test('open work is listed before finished work', () => {
  const list = tasksFor(tasks, 'maya').map((t) => t.status);
  assert.deepEqual(list, ['ready', 'waiting', 'merged']);
});

test('seats stay inside their room', () => {
  const origin = officeOrigin(office);
  for (const d of office.departments) {
    const r = roomRect(d.room, office.unit, origin);
    for (const s of seatPositions(r, 8, 1.8)) {
      assert.ok(s.x > r.x0 && s.x < r.x1 && s.z > r.z0 && s.z < r.z1, `${d.id} seat ${JSON.stringify(s)} outside`);
    }
  }
});

test('validation catches unknown assignees and departments', () => {
  const bad = { ...office, members: [...office.members, { id: 'x', kind: 'agent', dept: 'nope' }] };
  const errs = validateData(bad, [...tasks, { code: 'T1', status: 'ready', assignee: 'ghost' }]);
  assert.ok(errs.some((e) => e.includes('unknown dept')));
  assert.ok(errs.some((e) => e.includes('unknown assignee ghost')));
});
