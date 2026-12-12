import test from 'node:test';
import assert from 'node:assert/strict';
import { allowed } from '../src/allow.js';

const R = 'Sweets-Home/Sweets-Home';

test('the HQ calls it needs are allowed for this repository', () => {
  for (const [m, p] of [
    ['GET', `/repos/${R}/issues`],
    ['GET', `/repos/${R}/issues/12`],
    ['GET', `/repos/${R}/issues/12/comments`],
    ['POST', `/repos/${R}/issues`],
    ['PATCH', `/repos/${R}/issues/12`],
    ['POST', `/repos/${R}/issues/12/comments`],
    ['POST', `/repos/${R}/issues/12/labels`],
    ['DELETE', `/repos/${R}/issues/12/labels/status%3Aready`],
    ['GET', `/repos/${R}/labels`],
    ['GET', `/repos/${R}/actions/workflows`],
  ]) assert.equal(allowed(m, p, R), true, `${m} ${p}`);
});

test('other repositories, other endpoints and other methods are refused', () => {
  for (const [m, p] of [
    ['GET', `/repos/someone/else/issues`],
    ['DELETE', `/repos/${R}/issues/12`],
    ['PUT', `/repos/${R}/contents/AGENTS.md`],
    ['GET', `/repos/${R}/contents/.env`],
    ['POST', `/repos/${R}/pulls/3/merge`],
    ['PUT', `/repos/${R}/pulls/3/merge`],
    ['GET', `/user/repos`],
    ['POST', `/repos/${R}/actions/secrets`],
    ['GET', `/repos/${R}/issues/12/../../contents/x`],
    ['GET', `/repos/${R}/issues/abc`],
    ['PATCH', `/repos/${R}/issues/12/comments/5`],
  ]) assert.equal(allowed(m, p, R), false, `${m} ${p}`);
});

test('the repository match is exact, not a prefix', () => {
  assert.equal(allowed('GET', `/repos/${R}-evil/issues`, R), false);
  assert.equal(allowed('GET', `/repos/sweets-home/sweets-home/issues`, R), true, 'GitHub owner and repo names are case-insensitive');
});
