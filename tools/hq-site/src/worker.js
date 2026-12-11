// Sweets@Home HQ Worker: GitHub sign-in for repository collaborators with write access,
// and a narrow proxy to the GitHub API acting as the signed-in founder.
// Secrets (entered by a founder in Cloudflare, never in the repository):
//   GITHUB_CLIENT_SECRET, SESSION_KEY (32 random bytes, base64)
// Variables: GITHUB_CLIENT_ID, REPO (owner/name), SITE_ORIGIN (https://… of this site)
import { keyFromBase64, seal, open } from './session.js';
import { allowed } from './allow.js';

const GH_API = 'https://api.github.com';
const SESSION_HOURS = 8;
const MAX_BODY = 64 * 1024;
const WRITE_OK = new Set(['admin', 'maintain', 'write']);

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });
const cookies = req => Object.fromEntries((req.headers.get('cookie') || '').split(';').map(c => c.trim()).filter(Boolean)
  .map(c => { const i = c.indexOf('='); return [c.slice(0, i), c.slice(i + 1)]; }));
const cookie = (name, value, maxAge, sameSite = 'Strict') =>
  `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=${sameSite}; Max-Age=${maxAge}`;
const ghHeaders = token => ({ authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'sah-hq-site' });
const randomState = () => Array.from(crypto.getRandomValues(new Uint8Array(24)), b => b.toString(16).padStart(2, '0')).join('');
const sameText = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && a.length > 0 &&
  [...a].reduce((d, ch, i) => d | (ch.charCodeAt(0) ^ b.charCodeAt(i)), 0) === 0;

function configError(env) {
  for (const k of ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'SESSION_KEY', 'REPO', 'SITE_ORIGIN']) if (!env[k]) return k;
  return null;
}

// Writes must come from the HQ page itself: same origin plus a custom header a cross-site form cannot send.
const fromSite = (req, env) => req.headers.get('origin') === env.SITE_ORIGIN && req.headers.get('x-hq') === '1';

export async function handle(req, env, { fetchFn = fetch } = {}) {
  const missing = configError(env);
  if (missing) return json(500, { error: `HQ is not configured: ${missing} is missing` });
  const url = new URL(req.url);
  const key = await keyFromBase64(env.SESSION_KEY);

  if (url.pathname === '/auth/login' && req.method === 'GET') {
    const state = randomState();
    const to = new URL('https://github.com/login/oauth/authorize');
    to.searchParams.set('client_id', env.GITHUB_CLIENT_ID);
    to.searchParams.set('redirect_uri', env.SITE_ORIGIN + '/auth/callback');
    to.searchParams.set('state', state);
    return new Response(null, { status: 302, headers: { location: to.toString(), 'set-cookie': cookie('hq_state', state, 600, 'Lax') } });
  }

  if (url.pathname === '/auth/callback' && req.method === 'GET') {
    const state = url.searchParams.get('state'), code = url.searchParams.get('code');
    if (!code || !sameText(state, cookies(req).hq_state)) return json(400, { error: 'Sign-in expired or was not started here. Try again.' });
    const tok = await fetchFn('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'sah-hq-site' },
      body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, code, redirect_uri: env.SITE_ORIGIN + '/auth/callback' }),
    }).then(r => r.json()).catch(() => ({}));
    if (!tok.access_token) {
      // GitHub's error is a short code such as incorrect_client_credentials or bad_verification_code; show only that.
      const reason = /^[a-z_]{1,64}$/.test(String(tok.error || '')) ? tok.error : 'unknown';
      return json(401, { error: 'GitHub did not sign you in. Try again.', reason });
    }
    const user = await fetchFn(GH_API + '/user', { headers: ghHeaders(tok.access_token) }).then(r => (r.ok ? r.json() : null)).catch(() => null);
    if (!user || !user.login) return json(401, { error: 'Could not read your GitHub account.' });
    const perm = await fetchFn(`${GH_API}/repos/${env.REPO}/collaborators/${encodeURIComponent(user.login)}/permission`, { headers: ghHeaders(tok.access_token) })
      .then(r => (r.ok ? r.json() : null)).catch(() => null);
    if (!perm || !WRITE_OK.has(perm.permission)) return json(403, { error: `${user.login} needs write access to ${env.REPO} to use the HQ.` });
    const box = await seal(key, { login: user.login, token: tok.access_token, exp: Date.now() + SESSION_HOURS * 3600_000 });
    const res = new Response(null, { status: 302, headers: { location: env.SITE_ORIGIN + '/' } });
    res.headers.append('set-cookie', cookie('hq_session', box, SESSION_HOURS * 3600, 'Lax'));
    res.headers.append('set-cookie', cookie('hq_state', '', 0, 'Lax'));
    return res;
  }

  const session = await open(key, cookies(req).hq_session);

  if (url.pathname === '/auth/logout' && req.method === 'POST') {
    if (!fromSite(req, env)) return json(403, { error: 'Not from the HQ page.' });
    if (session) {
      // Revoke the founder's GitHub token too, so a copied cookie stops working (review L-2).
      await fetchFn(`${GH_API}/applications/${encodeURIComponent(env.GITHUB_CLIENT_ID)}/token`, {
        method: 'DELETE',
        headers: { ...ghHeaders(''), authorization: 'Basic ' + btoa(`${env.GITHUB_CLIENT_ID}:${env.GITHUB_CLIENT_SECRET}`), 'content-type': 'application/json' },
        body: JSON.stringify({ access_token: session.token }),
      }).catch(() => null);
    }
    return new Response(null, { status: 204, headers: { 'set-cookie': cookie('hq_session', '', 0, 'Lax') } });
  }

  if (url.pathname === '/auth/me' && req.method === 'GET') {
    return session ? json(200, { login: session.login, repo: env.REPO }) : json(401, { error: 'Not signed in.' });
  }

  if (url.pathname.startsWith('/api/')) {
    if (!session) return json(401, { error: 'Not signed in.' });
    const path = url.pathname.slice(4);
    if (req.method !== 'GET' && !fromSite(req, env)) return json(403, { error: 'Not from the HQ page.' });
    if (!allowed(req.method, path, env.REPO)) return json(403, { error: 'The HQ is not allowed to make that call.' });
    let body;
    if (!['GET', 'HEAD', 'DELETE'].includes(req.method)) {
      const bytes = new Uint8Array(await req.arrayBuffer());
      if (bytes.byteLength > MAX_BODY) return json(413, { error: 'Request too large.' }); // bytes, not characters (L-5)
      body = new TextDecoder().decode(bytes);
    }
    let gh;
    try {
      gh = await fetchFn(GH_API + path + url.search, {
        method: req.method,
        headers: { ...ghHeaders(session.token), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body,
      });
    } catch {
      return json(502, { error: 'GitHub could not be reached. Try again.' }); // L-3
    }
    // The GitHub API answers JSON; never pass another type through to the page (L-4).
    return new Response(gh.body, { status: gh.status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
  }

  return null; // not ours: static assets
}

// Browser protections for every response (review finding M-1): no inline or foreign scripts,
// no framing, no MIME sniffing, no referrer. Styles may be inline; fonts are self-hosted in /fonts (L-D).
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data: blob:", // the 3D office's model loader turns textures into blob: images
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export function withSecurityHeaders(res) {
  const out = new Response(res.body, res);
  out.headers.set('content-security-policy', CSP);
  out.headers.set('x-content-type-options', 'nosniff');
  out.headers.set('x-frame-options', 'DENY');
  out.headers.set('referrer-policy', 'no-referrer');
  return out;
}

export default {
  async fetch(req, env, ctx) {
    try {
      const res = await handle(req, env);
      return withSecurityHeaders(res || await env.ASSETS.fetch(req));
    } catch {
      // A crash (for example a broken SESSION_KEY) becomes a plain answer with the security headers,
      // not a Cloudflare error page (L-3).
      return withSecurityHeaders(json(500, { error: 'HQ server error. A setting may be wrong; check the Worker settings.' }));
    }
  },
};
