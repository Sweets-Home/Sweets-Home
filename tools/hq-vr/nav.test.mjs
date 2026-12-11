// node --test tools/hq-vr/nav.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NavGrid, footprint } from './nav.js';
import { deskLayout } from './logic.js';

// A 10 m × 10 m room split by a wall at x = 5 with a 1.4 m door between z = 4.3 and z = 5.7.
function splitRoom() {
  const nav = new NavGrid({ x0: 0, z0: 0, x1: 10, z1: 10 }, 0.2, 0.28);
  nav.addBox({ x0: 4.95, z0: 0, x1: 5.05, z1: 4.3 });
  nav.addBox({ x0: 4.95, z0: 5.7, x1: 5.05, z1: 10 });
  return nav;
}

test('walls and the body radius around them are blocked', () => {
  const nav = splitRoom();
  assert.equal(nav.isFree(5, 2), false);
  assert.equal(nav.isFree(4.8, 2), false); // inside the radius
  assert.equal(nav.isFree(4.5, 2), true);
  assert.equal(nav.isFree(5, 5), true); // the doorway
  assert.equal(nav.isFree(-1, 5), false); // outside the grid
});

test('moving into a wall slides along it instead of passing through', () => {
  const nav = splitRoom();
  const p = nav.move(4.6, 2, 0.5, 0.1);
  assert.ok(p.x < 4.7, `crossed the wall to x=${p.x}`);
  assert.equal(p.z, 2.1);
});

test('the path to the other side goes through the door, not the wall', () => {
  const nav = splitRoom();
  const path = nav.findPath(2, 1, 8, 1);
  assert.ok(path && path.length >= 2, 'expected a route with corners');
  const all = [{ x: 2, z: 1 }, ...path];
  for (let i = 1; i < all.length; i++) {
    assert.ok(nav.lineFree(all[i - 1].x, all[i - 1].z, all[i].x, all[i].z), `leg ${i} cuts through an obstacle`);
  }
  assert.ok(path.some((p) => p.z > 4.3 && p.z < 5.7), 'route should pass the doorway');
  const end = path[path.length - 1];
  assert.ok(Math.hypot(end.x - 8, end.z - 1) < 0.2);
});

test('an unreachable target gives no path', () => {
  const nav = splitRoom();
  nav.addBox({ x0: 4.95, z0: 4.3, x1: 5.05, z1: 5.7 }); // close the door
  assert.equal(nav.findPath(2, 1, 8, 1), null);
});

test('a point inside furniture snaps to the nearest free spot', () => {
  const nav = new NavGrid({ x0: 0, z0: 0, x1: 6, z1: 6 });
  nav.addBox({ x0: 2, z0: 2, x1: 4, z1: 4 });
  const p = nav.nearestFree(3, 2.1, 2);
  assert.ok(p && nav.isFree(p.x, p.z));
  assert.ok(p.z < 2, 'expected the closest free side');
});

test('footprint of a turned rectangle swaps width and depth', () => {
  const f = footprint(0, 0, 2, 1, Math.PI / 2);
  assert.ok(Math.abs(f.x1 - 0.5) < 1e-9 && Math.abs(f.z1 - 1) < 1e-9);
});

test('desk pods seat people face to face and leave walking room by the desks', () => {
  const rect = { x0: 0, z0: 0, x1: 14, z1: 8, cx: 7, cz: 4, w: 14, d: 8 };
  const seats = deskLayout(rect, 7);
  assert.equal(seats.length, 7);
  assert.equal(seats.filter((s) => s.ry === 0).length, 4);
  const nav = new NavGrid({ x0: 0, z0: 0, x1: 14, z1: 8 });
  for (const s of seats) nav.addBox(footprint(s.deskX, s.deskZ, 1.4, 0.75));
  for (const s of seats) {
    assert.ok(s.x > rect.x0 && s.x < rect.x1 && s.z > rect.z0 && s.z < rect.z1);
    assert.ok(nav.isFree(s.x, s.z), `seat ${JSON.stringify(s)} is inside a desk`);
  }
});
