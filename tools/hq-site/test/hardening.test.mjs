import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { handle } from '../src/worker.js';
import { seal, keyFromBase64 } from '../src/session.js';

const R = 'Sweets-Home/Sweets-Home';
const ORIGIN = 'https://hq.example.pages.dev';
const KEY_B64 = Buffer.alloc(32, 3).toString('base64');
const env = { REPO: R, GITHUB_CLIENT_ID: 'Iv1.abc', GITHUB_CLIENT_SECRET: 's3cret', SESSION_KEY: KEY_B64, SITE_ORIGIN: ORIGIN };
const session = async () => 'hq_session=' + await seal(await keyFromBase64(KEY_B64), { login: 'founder-a', token: 'ghu_user', exp: Date.now() + 3600_000 });
const recorder = (reply = () => new Response(null, { status: 204 })) => {
  const calls = [];
  return { calls, fetchFn: async (url, init = {}) => { calls.push({ url: String(url), ...init }); return reply(String(url), init); } };
};

test('L-2: signing out also revokes the GitHub token', async () => {
  const gh = recorder();
  const res = await handle(new Request(ORIGIN + '/auth/logout', { method: 'POST', headers: { origin: ORIGIN, 'x-hq': '1', cookie: await session() } }), env, { fetchFn: gh.fetchFn });
  assert.equal(res.status, 204);
  assert.equal(gh.calls.length, 1);
  const c = gh.calls[0];
  assert.equal(c.url, 'https://api.github.com/applications/Iv1.abc/token');
  assert.equal(c.method, 'DELETE');
  assert.equal(c.headers.authorization, 'Basic ' + Buffer.from('Iv1.abc:s3cret').toString('base64'));
  assert.deepEqual(JSON.parse(c.body), { access_token: 'ghu_user' });
});

test('L-2: sign-out still clears the cookie when revoking fails or there is no session', async () => {
  const failing = recorder(() => { throw new Error('network down'); });
  const res = await handle(new Request(ORIGIN + '/auth/logout', { method: 'POST', headers: { origin: ORIGIN, 'x-hq': '1', cookie: await session() } }), env, { fetchFn: failing.fetchFn });
  assert.equal(res.status, 204);
  assert.match(res.headers.get('set-cookie'), /hq_session=;.*Max-Age=0/i);
  const none = recorder();
  await handle(new Request(ORIGIN + '/auth/logout', { method: 'POST', headers: { origin: ORIGIN, 'x-hq': '1' } }), env, { fetchFn: none.fetchFn });
  assert.equal(none.calls.length, 0);
});

test('L-3: a broken setting gives a plain 500 answer, not a crash', async () => {
  const res = await worker.fetch(new Request(ORIGIN + '/auth/me'), { ...env, SESSION_KEY: 'not-base64-and-wrong-length', ASSETS: { fetch: async () => new Response('') } }, {});
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.match(body.error, /HQ server error/);
  assert.ok(!JSON.stringify(body).includes('not-base64'), 'no secret or stack in the answer');
});

test('L-3: GitHub being unreachable gives a 502 answer', async () => {
  const down = recorder(() => { throw new Error('connect ECONNREFUSED'); });
  const res = await handle(new Request(ORIGIN + `/api/repos/${R}/issues`, { headers: { cookie: await session() } }), env, { fetchFn: down.fetchFn });
  assert.equal(res.status, 502);
  assert.match((await res.json()).error, /GitHub/);
});

test('L-4: API answers are always JSON, whatever GitHub sends', async () => {
  const odd = recorder(() => new Response('<html>oops</html>', { status: 200, headers: { 'content-type': 'text/html' } }));
  const res = await handle(new Request(ORIGIN + `/api/repos/${R}/issues`, { headers: { cookie: await session() } }), env, { fetchFn: odd.fetchFn });
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
});

test('L-5: the 64 KB limit counts bytes, not characters', async () => {
  const gh = recorder();
  const body = JSON.stringify({ body: 'é'.repeat(40_000) }); // ~40k characters, ~80k bytes
  const res = await handle(new Request(ORIGIN + `/api/repos/${R}/issues`, { method: 'POST', body, headers: { cookie: await session(), origin: ORIGIN, 'x-hq': '1' } }), env, { fetchFn: gh.fetchFn });
  assert.equal(res.status, 413);
  assert.equal(gh.calls.length, 0);
});
