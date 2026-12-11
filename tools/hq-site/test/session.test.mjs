import test from 'node:test';
import assert from 'node:assert/strict';
import { seal, open, keyFromBase64 } from '../src/session.js';

const KEY_B64 = Buffer.alloc(32, 7).toString('base64');

test('a sealed session opens with the same key and keeps its fields', async () => {
  const key = await keyFromBase64(KEY_B64);
  const box = await seal(key, { login: 'founder-a', token: 'ghu_x', exp: Date.now() + 60_000 });
  assert.equal(typeof box, 'string');
  assert.ok(!box.includes('ghu_x'), 'the token must not be readable in the cookie');
  const s = await open(key, box);
  assert.equal(s.login, 'founder-a');
  assert.equal(s.token, 'ghu_x');
});

test('an expired session does not open', async () => {
  const key = await keyFromBase64(KEY_B64);
  const box = await seal(key, { login: 'a', token: 't', exp: Date.now() - 1 });
  assert.equal(await open(key, box), null);
});

test('a tampered or foreign session does not open', async () => {
  const key = await keyFromBase64(KEY_B64);
  const other = await keyFromBase64(Buffer.alloc(32, 9).toString('base64'));
  const box = await seal(key, { login: 'a', token: 't', exp: Date.now() + 60_000 });
  const flipped = box.slice(0, -2) + (box.at(-2) === 'A' ? 'B' : 'A') + box.at(-1);
  assert.equal(await open(key, flipped), null);
  assert.equal(await open(other, box), null);
  assert.equal(await open(key, 'garbage'), null);
  assert.equal(await open(key, ''), null);
});

test('a key that is not 32 bytes is refused', async () => {
  await assert.rejects(() => keyFromBase64(Buffer.alloc(16).toString('base64')));
});
