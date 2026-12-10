import test from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../src/worker.js';
import { seal, keyFromBase64 } from '../src/session.js';

const R = 'Sweets-Home/Sweets-Home';
const ORIGIN = 'https://hq.example.pages.dev';
const KEY_B64 = Buffer.alloc(32, 3).toString('base64');
const env = { REPO: R, GITHUB_CLIENT_ID: 'Iv1.abc', GITHUB_CLIENT_SECRET: 's3cret', SESSION_KEY: KEY_B64, SITE_ORIGIN: ORIGIN };

// A stand-in for GitHub: records every call and answers from a table.
function fakeGithub(routes) {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', headers: init.headers || {}, body: init.body });
    for (const [match, reply] of routes) if (String(url).includes(match)) {
      const r = typeof reply === 'function' ? reply(String(url), init) : reply;
      return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{"message":"not stubbed"}', { status: 599 });
  };
  return { calls, fetchFn };
}
const cookieOf = res => (res.headers.get('set-cookie') || '').split(';')[0];
async function sessionCookie(login = 'founder-a') {
  const key = await keyFromBase64(KEY_B64);
  return 'hq_session=' + await seal(key, { login, token: 'ghu_user', exp: Date.now() + 3600_000 });
}

test('login redirects to GitHub with the client id, a state, and a state cookie', async () => {
  const res = await handle(new Request(ORIGIN + '/auth/login'), env, { fetchFn: fakeGithub([]).fetchFn });
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get('location'));
  assert.equal(loc.origin + loc.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(loc.searchParams.get('client_id'), 'Iv1.abc');
  assert.equal(loc.searchParams.get('redirect_uri'), ORIGIN + '/auth/callback');
  const state = loc.searchParams.get('state');
  assert.ok(state && state.length >= 20);
  assert.match(res.headers.get('set-cookie'), /hq_state=.+HttpOnly.+Secure.+SameSite=Lax/i);
});

test('callback with a wrong state is refused and never calls GitHub', async () => {
  const gh = fakeGithub([]);
  const req = new Request(ORIGIN + '/auth/callback?code=c1&state=wrong', { headers: { cookie: 'hq_state=right' } });
  const res = await handle(req, env, { fetchFn: gh.fetchFn });
  assert.equal(res.status, 400);
  assert.equal(gh.calls.length, 0);
});

test('callback signs in a collaborator with write access and sets a sealed session cookie', async () => {
  const gh = fakeGithub([
    ['/login/oauth/access_token', { body: { access_token: 'ghu_user', token_type: 'bearer' } }],
    ['/collaborators/founder-a/permission', { body: { permission: 'write' } }],
    ['api.github.com/user', { body: { login: 'founder-a' } }],
  ]);
  const req = new Request(ORIGIN + '/auth/callback?code=c1&state=st4te-st4te-st4te-st4te', { headers: { cookie: 'hq_state=st4te-st4te-st4te-st4te' } });
  const res = await handle(req, env, { fetchFn: gh.fetchFn });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), ORIGIN + '/');
  const set = res.headers.getSetCookie().join('\n');
  assert.match(set, /hq_session=[^;]+;.*HttpOnly/i);
  assert.ok(!set.includes('ghu_user'), 'the GitHub token must not appear in the cookie');
  const exchange = gh.calls.find(c => c.url.includes('access_token'));
  assert.equal(exchange.method, 'POST');
  assert.ok(String(exchange.body).includes('s3cret'), 'the secret is sent to GitHub only');
});

test('callback refuses someone without write access', async () => {
  for (const permission of ['read', 'none']) {
    const gh = fakeGithub([
      ['/login/oauth/access_token', { body: { access_token: 'ghu_other' } }],
      ['/collaborators/visitor/permission', { body: { permission } }],
      ['api.github.com/user', { body: { login: 'visitor' } }],
    ]);
    const req = new Request(ORIGIN + '/auth/callback?code=c&state=sssssssssssssssssssss', { headers: { cookie: 'hq_state=sssssssssssssssssssss' } });
    const res = await handle(req, env, { fetchFn: gh.fetchFn });
    assert.equal(res.status, 403, permission);
    assert.ok(!(res.headers.get('set-cookie') || '').includes('hq_session=e'), 'no session for ' + permission);
  }
  const gh404 = fakeGithub([
    ['/login/oauth/access_token', { body: { access_token: 'ghu_other' } }],
    ['/collaborators/stranger/permission', { status: 404, body: {} }],
    ['api.github.com/user', { body: { login: 'stranger' } }],
  ]);
  const req = new Request(ORIGIN + '/auth/callback?code=c&state=sssssssssssssssssssss', { headers: { cookie: 'hq_state=sssssssssssssssssssss' } });
  assert.equal((await handle(req, env, { fetchFn: gh404.fetchFn })).status, 403);
});

test('a refused token exchange names GitHub\'s error code but never echoes other fields', async () => {
  const gh = fakeGithub([
    ['/login/oauth/access_token', { body: { error: 'incorrect_client_credentials', error_description: 'secret s3cret is wrong', error_uri: 'https://x' } }],
  ]);
  const req = new Request(ORIGIN + '/auth/callback?code=c&state=sssssssssssssssssssss', { headers: { cookie: 'hq_state=sssssssssssssssssssss' } });
  const res = await handle(req, env, { fetchFn: gh.fetchFn });
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.equal(body.reason, 'incorrect_client_credentials');
  assert.ok(!JSON.stringify(body).includes('s3cret'));
  const odd = fakeGithub([['/login/oauth/access_token', { body: { error: '<script>x</script>' } }]]);
  const res2 = await handle(new Request(ORIGIN + '/auth/callback?code=c&state=sssssssssssssssssssss', { headers: { cookie: 'hq_state=sssssssssssssssssssss' } }), env, { fetchFn: odd.fetchFn });
  assert.equal((await res2.json()).reason, 'unknown');
});

test('me answers with the login when signed in, 401 otherwise', async () => {
  const fetchFn = fakeGithub([]).fetchFn;
  const ok = await handle(new Request(ORIGIN + '/auth/me', { headers: { cookie: await sessionCookie() } }), env, { fetchFn });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { login: 'founder-a', repo: R });
  const no = await handle(new Request(ORIGIN + '/auth/me'), env, { fetchFn });
  assert.equal(no.status, 401);
});

test('api forwards an allowed read to GitHub with the founder token', async () => {
  const gh = fakeGithub([[`/repos/${R}/issues?labels=hq%3Atask`, { body: [{ number: 119 }] }]]);
  const req = new Request(ORIGIN + `/api/repos/${R}/issues?labels=hq%3Atask`, { headers: { cookie: await sessionCookie() } });
  const res = await handle(req, env, { fetchFn: gh.fetchFn });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), [{ number: 119 }]);
  assert.equal(gh.calls[0].url, `https://api.github.com/repos/${R}/issues?labels=hq%3Atask`);
  assert.equal(gh.calls[0].headers.authorization, 'Bearer ghu_user');
});

test('api refuses calls outside the allow list, without calling GitHub', async () => {
  const gh = fakeGithub([]);
  const req = new Request(ORIGIN + `/api/repos/${R}/pulls/3/merge`, { method: 'PUT', headers: { cookie: await sessionCookie(), origin: ORIGIN, 'x-hq': '1' } });
  const res = await handle(req, env, { fetchFn: gh.fetchFn });
  assert.equal(res.status, 403);
  assert.equal(gh.calls.length, 0);
});

test('api writes need the HQ header and the site origin', async () => {
  const gh = fakeGithub([[`/repos/${R}/issues/12/labels`, { body: [] }]]);
  const base = { method: 'POST', body: JSON.stringify({ labels: ['status:ready'] }) };
  const noHeader = new Request(ORIGIN + `/api/repos/${R}/issues/12/labels`, { ...base, headers: { cookie: await sessionCookie(), origin: ORIGIN } });
  assert.equal((await handle(noHeader, env, { fetchFn: gh.fetchFn })).status, 403);
  const foreign = new Request(ORIGIN + `/api/repos/${R}/issues/12/labels`, { ...base, headers: { cookie: await sessionCookie(), origin: 'https://evil.example', 'x-hq': '1' } });
  assert.equal((await handle(foreign, env, { fetchFn: gh.fetchFn })).status, 403);
  assert.equal(gh.calls.length, 0);
  const good = new Request(ORIGIN + `/api/repos/${R}/issues/12/labels`, { ...base, headers: { cookie: await sessionCookie(), origin: ORIGIN, 'x-hq': '1', 'content-type': 'application/json' } });
  const res = await handle(good, env, { fetchFn: gh.fetchFn });
  assert.equal(res.status, 200);
  assert.equal(gh.calls[0].method, 'POST');
  assert.equal(gh.calls[0].body, JSON.stringify({ labels: ['status:ready'] }));
});

test('api refuses oversized bodies and unsigned requests', async () => {
  const gh = fakeGithub([]);
  const big = new Request(ORIGIN + `/api/repos/${R}/issues`, { method: 'POST', body: 'x'.repeat(70_000), headers: { cookie: await sessionCookie(), origin: ORIGIN, 'x-hq': '1' } });
  assert.equal((await handle(big, env, { fetchFn: gh.fetchFn })).status, 413);
  const anon = new Request(ORIGIN + `/api/repos/${R}/issues`);
  assert.equal((await handle(anon, env, { fetchFn: gh.fetchFn })).status, 401);
  assert.equal(gh.calls.length, 0);
});

test('logout clears the session cookie', async () => {
  const res = await handle(new Request(ORIGIN + '/auth/logout', { method: 'POST', headers: { origin: ORIGIN, 'x-hq': '1' } }), env, { fetchFn: fakeGithub([]).fetchFn });
  assert.equal(res.status, 204);
  assert.match(res.headers.get('set-cookie'), /hq_session=;.*Max-Age=0/i);
});

test('the worker refuses to run when a secret is missing', async () => {
  const res = await handle(new Request(ORIGIN + '/auth/login'), { ...env, GITHUB_CLIENT_SECRET: '' }, { fetchFn: fakeGithub([]).fetchFn });
  assert.equal(res.status, 500);
  assert.ok(!(await res.text()).includes('s3cret'));
});
