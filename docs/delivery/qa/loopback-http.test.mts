import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import net from 'node:net';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApiClient } from '@sah/contracts';
import { createLoopbackTransport } from '../../qa/loopback-http.mts';

const socketProbe = String.raw`
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { pathToFileURL } from 'node:url';

const [helper, mode, filename] = process.argv.slice(1);
const port = helper === 'A01' ? 3100 : 80;
const seen = [];
const requests = [];
const stop = 'socket probe stopped before native connect';
const when = '2026-12-07T15:00:00.000Z';
const ids = {
  'Founder A (sandbox)': '00000000-0000-4000-8000-000000000001',
  'Maker A (sandbox)': '00000000-0000-4000-8000-000000000011',
  'Maker B (sandbox)': '00000000-0000-4000-8000-000000000012',
};
let build = 'test';

const saved = net.Socket.prototype.connect;
const restoreProxy = mode === 'dynamic' ? http.setGlobalProxyFromEnv({
  http_proxy: 'http://192.0.2.8:3128', no_proxy: '',
}) : undefined;
net.Socket.prototype.connect = function (...args) {
  const [target] = Array.isArray(args[0]) ? args[0] : args;
  const observed = { host: target.host ?? target.hostname, port: Number(target.port) };
  seen.push(observed);
  if (observed.host !== '127.0.0.1' || observed.port !== port) {
    throw new Error(stop);
  }
  // Let the real HTTP client serialize the request. Supply earlier fake responses
  // in memory to reach the authenticated and raw branches without dialing at all.
  this.connecting = true;
  this._read = () => {};
  let wire = Buffer.alloc(0);
  let replied = false;
  const write = (parts, callback) => {
    wire = Buffer.concat([wire, ...parts.map(part => Buffer.from(part))]);
    callback();
    const end = wire.indexOf('\r\n\r\n');
    if (end < 0 || replied) return;
    const head = wire.subarray(0, end).toString();
    const [requestLine, ...headerLines] = head.split('\r\n');
    const headers = Object.fromEntries(headerLines.map(line => {
      const colon = line.indexOf(':');
      return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()];
    }));
    const size = Number(headers['content-length'] ?? 0);
    if (wire.length < end + 4 + size) return;
    replied = true;
    const [method, path] = requestLine.split(' ');
    const body = size ? JSON.parse(wire.subarray(end + 4).toString()) : undefined;
    requests.push({ method, path, headers, body });
    let result;
    if (path === '/health') result = { status: 'ok', environment: 'sandbox', build };
    else if (path === '/v1/dev/personas') {
      result = { personas: Object.entries(ids).map(([displayName, id]) => ({ displayName, id, preferredLanguage: 'en' })) };
    } else if (path === '/v1/dev/sessions') {
      assert.ok(Object.values(ids).includes(body.personId));
      result = { personId: body.personId, token: 'fake-' + body.personId };
    } else if (path === '/v1/dev/clock') {
      assert.equal(headers.authorization, 'Bearer fake-' + ids['Founder A (sandbox)']);
      result = { now: when };
    } else if (path === '/v1/makers/me' && method === 'GET') {
      assert.equal(headers.authorization, 'Bearer fake-' + ids['Maker A (sandbox)']);
      result = { id: '00000000-0000-4000-8000-000000000501', personId: ids['Maker A (sandbox)'], marketId: ids['Founder A (sandbox)'] };
    } else {
      // The first raw maker mutation is the final request. Refuse its response
      // and prove neither the helper nor its transport attempts another dial.
      queueMicrotask(() => this.destroy(new Error(stop)));
      return;
    }
    const json = Buffer.from(JSON.stringify(result));
    queueMicrotask(() => {
      this.push(Buffer.concat([Buffer.from(
        'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ' +
        json.length + '\r\nConnection: close\r\n\r\n'), json]));
      this.push(null);
    });
  };
  this._write = (chunk, _encoding, callback) => write([chunk], callback);
  this._writev = (entries, callback) => write(entries.map(entry => entry.chunk), callback);
  queueMicrotask(() => {
    this.connecting = false;
    this.emit('connect');
  });
  return this;
};

try {
  if (helper === 'A01') {
    const { createOwnedApi, scenarios } = await import(pathToFileURL(filename).href);
    const dbName = 'sah_test_0123456789ab';
    class Child extends EventEmitter {
      connected = true;
      exitCode = null;
      signalCode = null;
      kill(signal = 'SIGTERM') {
        this.connected = false;
        this.signalCode = signal;
        this.emit('exit', null, signal);
        return true;
      }
    }
    const api = createOwnedApi({
      dbName, runId: '0123456789ab', ownerToken: 'fixture-only',
      url: 'postgres://synthetic:fixture-password@127.0.0.1:5433/' + dbName,
    }, {
      preflight: async () => {},
      spawn(env) {
        const child = new Child();
        build = env.BUILD_ID;
        queueMicrotask(() => child.emit('message', {
          kind: 'listen', address: '127.0.0.1', port, database: dbName, build,
        }));
        return child;
      },
      startupTimeoutMs: 1000,
    });
    try {
      await assert.rejects(scenarios({ query() { throw new Error('unexpected DB query'); } }, api,
        () => assert.fail('unexpected acceptance check')), new RegExp(stop));
    } finally {
      await api.stop();
    }
  } else {
    process.argv = [process.execPath, filename, 'price', '2200', '--origin', 'http://localhost:80'];
    await assert.rejects(import(pathToFileURL(filename).href), new RegExp(stop));
  }

  assert.ok(requests.length > 0, JSON.stringify(seen));
  assert.deepEqual(seen, requests.map(() => ({ host: '127.0.0.1', port })));
  const personas = '/v1/dev/personas';
  const signIn = '/v1/dev/sessions';
  const clock = '/v1/dev/clock';
  assert.deepEqual(requests.slice(0, -1).map(r => r.path), helper === 'A01'
    ? ['/health', personas, signIn, clock, personas, signIn, personas, signIn]
    : [personas, '/health', signIn, clock, signIn, '/v1/makers/me']);
  assert.ok(requests.every(r => r.headers.host === (port === 80 ? '127.0.0.1' : '127.0.0.1:3100')));
  assert.ok(requests.some(r => r.path === '/v1/dev/clock' && r.headers.authorization));
  const raw = requests.at(-1);
  assert.deepEqual([raw.method, raw.path, raw.body], helper === 'A01'
    ? ['POST', '/v1/listings/00000000-0000-4000-8000-000000000601/stock', { quantity: 5, reason: 'A01 run' }]
    : ['PUT', '/v1/listings/00000000-0000-4000-8000-000000000601', { priceMinor: 2200 }]);
  assert.equal(raw.headers.authorization, 'Bearer fake-' + ids['Maker A (sandbox)']);
  assert.ok(raw.headers['idempotency-key']);
} catch (error) {
  console.error('attempted targets:', JSON.stringify(seen));
  throw error;
} finally {
  net.Socket.prototype.connect = saved;
  restoreProxy?.();
}
`;

for (const helper of ['A01', 'A07']) {
  for (const mode of ['env', 'cli', 'lowercase', 'dynamic']) {
    test(`${helper} reaches startup, authentication and raw mutation with private sockets under ${mode} proxy configuration`, () => {
      const filename = fileURLToPath(new URL(helper === 'A01' ? '../../qa/a01-live-recovery.mts' : '../../qa/a07-live-checkout.mts', import.meta.url));
      const proxy = 'http://192.0.2.8:3128';
      const env: NodeJS.ProcessEnv = { PATH: process.env.PATH };
      if (mode === 'env') Object.assign(env, { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxy, NO_PROXY: '' });
      if (mode === 'cli') Object.assign(env, { HTTP_PROXY: proxy, NO_PROXY: '' });
      if (mode === 'lowercase') Object.assign(env, { NODE_USE_ENV_PROXY: '1', http_proxy: proxy, no_proxy: '' });
      const args = [
        ...(mode === 'cli' ? ['--use-env-proxy'] : []), '--import', 'tsx',
        '--input-type=module', '-e', socketProbe, helper, mode, filename,
      ];
      const result = spawnSync(process.execPath, args, { encoding: 'utf8', env, timeout: 10_000 });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
    });
  }
}

async function fixture(t: TestContext, handler: RequestListener) {
  const server = createServer(handler);
  const sockets = new Set<net.Socket>();
  const connections = new EventTarget();
  const socketErrors: string[] = [];
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('error', (error: NodeJS.ErrnoException) => socketErrors.push(error.code ?? error.message));
    socket.once('close', () => {
      sockets.delete(socket);
      if (!sockets.size) connections.dispatchEvent(new Event('drained'));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as net.AddressInfo;
  const transport = createLoopbackTransport(`http://localhost:${port}`);
  t.after(async () => {
    transport.close();
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  return {
    ...transport,
    port,
    async drained() {
      if (sockets.size) await once(connections, 'drained', { signal: AbortSignal.timeout(1_000) });
      assert.equal(sockets.size, 0);
      assert.deepEqual(socketErrors.filter(code => code !== 'ECONNRESET'), []);
    },
  };
}

test('private HTTP sends the exact method, origin-form query, bearer, idempotency key and JSON bytes', async t => {
  const body = JSON.stringify({ locality: 'Perry Hall', text: 'مرحبا' });
  const requests: { method?: string; path?: string; host?: string; auth?: string; key?: string | string[]; body: string }[] = [];
  const api = await fixture(t, async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({
      method: request.method, path: request.url, host: request.headers.host, auth: request.headers.authorization,
      key: request.headers['idempotency-key'], body: Buffer.concat(chunks).toString(),
    });
    assert.equal(request.headers['content-type'], 'application/json');
    assert.equal(request.headers['content-length'], String(Buffer.byteLength(body)));
    response.writeHead(201, { 'content-type': 'application/json', 'x-fixture': 'owned-loopback' });
    response.end('{"versionId":"fixture"}');
  });
  const result = await api.fetch(new URL(`${api.origin}/v1/listing?mode=qa%20fixture`), {
    method: 'PUT', headers: new Headers({
      authorization: 'Bearer synthetic', 'idempotency-key': 'original-intent-key', 'content-type': 'application/json',
    }), body,
  });
  assert.equal(result.status, 201);
  assert.equal(result.headers.get('x-fixture'), 'owned-loopback');
  assert.equal(await result.text(), '{"versionId":"fixture"}');
  assert.deepEqual(requests, [{
    method: 'PUT', path: '/v1/listing?mode=qa%20fixture', host: `127.0.0.1:${api.port}`, auth: 'Bearer synthetic',
    key: 'original-intent-key', body,
  }]);
  await api.drained();
});

test('a typed client gets JSON and keeps distinct 401, 404 and 409 error envelopes; raw calls get 202 text', async t => {
  const responses = [
    [200, { status: 'ok', build: 'fixture', environment: 'sandbox' }],
    [401, { error: { code: 'unauthorized' } }],
    [404, { error: { code: 'not_found' } }],
    [409, { error: { code: 'intent_body_changed', differs: ['contents'] } }],
    [202, { status: 'processing' }],
    [204, undefined],
  ] as const;
  let seen = 0;
  const api = await fixture(t, (_request, response) => {
    const [status, json] = responses[seen++];
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(json && JSON.stringify(json));
  });
  const client = createApiClient({ baseUrl: api.origin, getToken: () => 'fixture', fetchImpl: api.fetch });
  assert.deepEqual(await client.health(), responses[0][1]);
  await assert.rejects(client.health(), { status: 401, code: 'unauthorized' });
  await assert.rejects(client.health(), { status: 404, code: 'not_found' });
  await assert.rejects(client.health(), { status: 409, code: 'intent_body_changed', details: responses[3][1].error });
  const processing = await api.fetch(`${api.origin}/processing`);
  assert.equal(processing.status, 202);
  assert.equal(await processing.text(), '{"status":"processing"}');
  const empty = await api.fetch(`${api.origin}/empty`);
  assert.equal(empty.status, 204);
  assert.equal(await empty.text(), '');
  await api.drained();
  assert.equal(seen, responses.length);
});

test('invalid targets, overrides and bodies and a pre-aborted request never attempt a socket', async t => {
  const api = createLoopbackTransport('http://127.0.0.1:3000');
  t.after(api.close);
  const connect = t.mock.method(net.Socket.prototype, 'connect', () => {
    throw new Error('unexpected socket attempt');
  });
  const target = `${api.origin}/health`;
  for (const href of [
    'http://192.0.2.8:3000/health', 'http://127.0.0.1:3001/health', 'https://127.0.0.1:3000/health',
    'http://localhost:3000/health', 'http://127.1:3000/health', 'http://@127.0.0.1:3000/health',
    'http://user:fake@127.0.0.1:3000/health', `${target}#`, `${api.origin}//192.0.2.8/`,
  ]) {
    await assert.rejects(api.fetch(href), /outside the configured loopback endpoint/);
  }
  await assert.rejects(api.fetch(new Request(target)), /not a Request/);
  await assert.rejects(api.fetch(target, { headers: { Host: '192.0.2.8:3128' } }), /unsupported loopback HTTP header: host/);
  await assert.rejects(api.fetch(target, { method: 'DELETE' }), /unsupported loopback HTTP method/);
  await assert.rejects(api.fetch(target, { redirect: 'follow' }), /unsupported loopback HTTP method or redirect mode/);
  await assert.rejects(api.fetch(target, { credentials: 'include' }), /unsupported loopback HTTP option: credentials/);
  await assert.rejects(api.fetch(target, { method: 'POST', body: new URLSearchParams() }), /only supports JSON/);
  await assert.rejects(api.fetch(target, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: 'malformed',
  }), SyntaxError);
  await assert.rejects(api.fetch(target, { signal: AbortSignal.abort() }), { name: 'AbortError' });
  api.close();
  await assert.rejects(api.fetch(target), /transport is closed/);
  assert.equal(connect.mock.callCount(), 0);
});

test('redirects are refused without displaying Location or making a second connection', async t => {
  const api = await fixture(t, (_request, response) => {
    response.writeHead(307, { location: 'http://192.0.2.8:3128/synthetic' });
    response.end('synthetic redirect body');
  });
  const original = net.Socket.prototype.connect;
  const endpoints: { host: string; port: number }[] = [];
  t.mock.method(net.Socket.prototype, 'connect', function (this: net.Socket, ...args: unknown[]) {
    const [target] = (Array.isArray(args[0]) ? args[0] : args) as [{ host: string; port: number }];
    endpoints.push({ host: target.host, port: target.port });
    if (target.host !== '127.0.0.1' || target.port !== api.port) throw new Error('unexpected socket attempt');
    return Reflect.apply(original, this, args);
  });
  await assert.rejects(api.fetch(`${api.origin}/redirect`), { message: 'loopback HTTP redirect refused (HTTP 307)' });
  await api.drained();
  assert.deepEqual(endpoints, [{ host: '127.0.0.1', port: api.port }]);
});

test('the byte limit applies to both a declared body and total chunks', async t => {
  const api = await fixture(t, (request, response) => {
    if (request.url === '/declared') {
      response.writeHead(200, { 'content-length': 1_048_577 });
      response.flushHeaders();
      return;
    }
    response.writeHead(200);
    response.write(Buffer.alloc(524_289));
    response.end(Buffer.alloc(524_288));
  });
  for (const path of ['/declared', '/chunks']) {
    await assert.rejects(api.fetch(api.origin + path), /response byte limit exceeded/);
    await api.drained();
  }
});

test('an incomplete body and a connection error reject and release sockets', async t => {
  const api = await fixture(t, (request, response) => {
    if (request.url === '/reset') {
      request.socket.destroy();
      return;
    }
    response.writeHead(200, { 'content-length': 50 });
    const socket = response.socket;
    response.write('short', () => socket?.end());
  });
  await assert.rejects(api.fetch(`${api.origin}/short`), /response was truncated/);
  await api.drained();
  await assert.rejects(api.fetch(`${api.origin}/reset`), { code: 'ECONNRESET' });
  await api.drained();
});

test('abort and shutdown interrupt body reads and close their connections', async t => {
  const written = new EventTarget();
  const api = await fixture(t, (_request, response) => {
    response.write('partial', () => written.dispatchEvent(new Event('chunk')));
  });
  const controller = new AbortController();
  const firstChunk = once(written, 'chunk');
  const aborted = assert.rejects(api.fetch(`${api.origin}/abort`, { signal: controller.signal }), { name: 'AbortError' });
  await firstChunk;
  controller.abort();
  await aborted;
  await api.drained();

  const nextChunk = once(written, 'chunk');
  const stopped = assert.rejects(api.fetch(`${api.origin}/stop`), /transport is closed/);
  await nextChunk;
  api.close();
  await stopped;
  await api.drained();
  await assert.rejects(api.fetch(`${api.origin}/stopped`), /transport is closed/);
});

test('periodic response chunks do not extend the whole-request deadline', { timeout: 9_000 }, async t => {
  let sent = 0;
  const api = await fixture(t, (_request, response) => {
    response.write('first');
    const interval = setInterval(() => {
      sent += 1;
      response.write('more');
    }, 150);
    response.once('close', () => clearInterval(interval));
    // Let the test fail on its own deadline even if a regression leaks a socket.
    interval.unref();
  });
  const requested = performance.now();
  await assert.rejects(api.fetch(`${api.origin}/delayed`), /response deadline exceeded/);
  assert.ok(performance.now() - requested < 7_500);
  assert.ok(sent >= 2, 'the fixture sent delayed chunks before the deadline');
  await api.drained();
});
