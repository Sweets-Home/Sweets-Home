import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { handle, withSecurityHeaders } from '../src/worker.js';
import { allowed } from '../src/allow.js';

const R = 'Sweets-Home/Sweets-Home';
const ORIGIN = 'https://hq.example.pages.dev';
const env = { REPO: R, GITHUB_CLIENT_ID: 'Iv1.abc', GITHUB_CLIENT_SECRET: 's3cret', SESSION_KEY: Buffer.alloc(32, 3).toString('base64'), SITE_ORIGIN: ORIGIN };

function checkHeaders(res) {
  const csp = res.headers.get('content-security-policy') || '';
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self'(;|$)/, 'scripts only from the site itself, no inline scripts');
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /base-uri 'none'/);
  assert.match(csp, /connect-src 'self'/);
  assert.match(csp, /font-src 'self'(;|$)/, 'fonts only from the site itself (review L-D)');
  assert.match(csp, /style-src 'self' 'unsafe-inline'(;|$)/, 'no outside stylesheets (review L-D)');
  assert.ok(!/googleapis|gstatic/.test(csp));
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
}

test('static pages are served with the security headers', async () => {
  const assets = { fetch: async () => new Response('<!DOCTYPE html><p>hi', { headers: { 'content-type': 'text/html' } }) };
  const res = await worker.fetch(new Request(ORIGIN + '/'), { ...env, ASSETS: assets }, {});
  assert.equal(res.status, 200);
  checkHeaders(res);
  assert.equal(await res.text(), '<!DOCTYPE html><p>hi');
});

test('API and auth answers carry the security headers too', async () => {
  const res = await worker.fetch(new Request(ORIGIN + '/auth/me'), { ...env, ASSETS: { fetch: async () => new Response('') } }, {});
  assert.equal(res.status, 401);
  checkHeaders(res);
  const redirect = await worker.fetch(new Request(ORIGIN + '/auth/login'), { ...env, ASSETS: { fetch: async () => new Response('') } }, {});
  assert.equal(redirect.status, 302);
  checkHeaders(redirect);
});

test('a server error answer carries the security headers too (review L-3)', async () => {
  const res = await worker.fetch(new Request(ORIGIN + '/auth/me'), { ...env, SESSION_KEY: 'broken', ASSETS: { fetch: async () => new Response('') } }, {});
  assert.equal(res.status, 500);
  checkHeaders(res);
});

test('withSecurityHeaders keeps status, body and existing headers', async () => {
  const res = withSecurityHeaders(new Response('x', { status: 418, headers: { 'set-cookie': 'a=b', 'content-type': 'text/plain' } }));
  assert.equal(res.status, 418);
  assert.equal(res.headers.get('set-cookie'), 'a=b');
  assert.equal(res.headers.get('content-type'), 'text/plain');
  checkHeaders(res);
});

test('the repository comment feed may be read, but comments cannot be edited or deleted', () => {
  assert.equal(allowed('GET', `/repos/${R}/issues/comments`, R), true);
  assert.equal(allowed('PATCH', `/repos/${R}/issues/comments/5`, R), false);
  assert.equal(allowed('DELETE', `/repos/${R}/issues/comments/5`, R), false);
  assert.equal(allowed('POST', `/repos/${R}/issues/comments`, R), false);
});

void handle;
