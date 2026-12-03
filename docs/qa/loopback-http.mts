/** Bounded parent HTTP for the sandbox QA helpers. The global agents are never used. */
import { Agent, request, type ClientRequest, type IncomingMessage } from 'node:http';

const HOST = '127.0.0.1';
const RESPONSE_LIMIT = 1024 * 1024;
const TIMEOUT_MS = 5_000;
const allowedOptions = new Set(['method', 'headers', 'body', 'signal', 'redirect']);
const allowedHeaders = new Set(['accept', 'content-type', 'authorization', 'idempotency-key']);

function loopbackOrigin(raw: string) {
  // Validate the raw spelling before URL normalizes explicit :80, aliases or paths.
  const match = /^http:\/\/(?:127\.0\.0\.1|localhost):([1-9][0-9]{0,4})$/.exec(raw);
  if (!match || match[0] !== raw || Number(match[1]) > 65_535) {
    throw new Error('origin must be a bare http loopback origin such as http://127.0.0.1:3000');
  }
  return { origin: new URL(raw).origin, port: Number(match[1]) };
}

export function createLoopbackTransport(rawOrigin: string) {
  const { origin, port } = loopbackOrigin(rawOrigin);
  const expectedHost = new URL(origin).host;
  const active = new Set<() => void>();
  let closed = false;

  const fetch: typeof globalThis.fetch = async (input, init = {}) => {
    if (closed) throw new Error('loopback HTTP transport is closed');
    if (typeof input !== 'string' && !(input instanceof URL)) {
      throw new TypeError('loopback HTTP requires a URL string or URL, not a Request');
    }
    const href = String(input);
    const url = new URL(href);
    const authority = /^http:\/\/([^/?#]+)(?:[/?#]|$)/.exec(href)?.[1];
    if (url.origin !== origin || url.username || url.password || href.includes('#') || href.includes('\\')
      || (authority !== expectedHost && !(port === 80 && authority === `${expectedHost}:80`))
      || url.pathname.startsWith('//')) {
      throw new Error(`refusing a request to ${url.origin} outside the configured loopback endpoint`);
    }

    for (const option of Reflect.ownKeys(init)) {
      if (typeof option !== 'string' || !allowedOptions.has(option)) {
        throw new TypeError(`unsupported loopback HTTP option: ${String(option)}`);
      }
    }
    const { method = 'GET', body, signal, redirect } = init;
    if ((method !== 'GET' && method !== 'POST' && method !== 'PUT') || (redirect !== undefined && redirect !== 'error')) {
      throw new TypeError('unsupported loopback HTTP method or redirect mode');
    }
    const headers = new Headers(init.headers);
    const outgoing: Record<string, string> = {};
    for (const [name, value] of headers) {
      if (!allowedHeaders.has(name)) throw new TypeError(`unsupported loopback HTTP header: ${name}`);
      outgoing[name] = value;
    }
    if (body != null) {
      if (method === 'GET' || typeof body !== 'string' || headers.get('content-type') !== 'application/json') {
        throw new TypeError('loopback HTTP only supports JSON request bodies on POST or PUT');
      }
      JSON.parse(body);
      outgoing['content-length'] = String(Buffer.byteLength(body));
    }
    signal?.throwIfAborted();

    return new Promise<Response>((resolve, reject) => {
      // A new private agent has no inherited proxy configuration or reusable
      // connection. The only destination supplied to Node is literal IPv4.
      const agent = new Agent({ keepAlive: false, proxyEnv: {} });
      let req: ClientRequest | undefined;
      let incoming: IncomingMessage | undefined;
      let settled = false;
      const deadline = performance.now() + TIMEOUT_MS;

      function finish(error: unknown, result?: Response) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        active.delete(cancel);
        signal?.removeEventListener('abort', abort);
        incoming?.destroy();
        req?.destroy();
        agent.destroy();
        if (result) resolve(result);
        else reject(error);
      }

      const abort = () => finish(signal?.reason);
      const cancel = () => finish(new Error('loopback HTTP transport is closed'));
      const timeout = () => finish(new Error('loopback HTTP response deadline exceeded'));
      const limit = () => finish(new Error('loopback HTTP response byte limit exceeded'));
      const truncated = () => finish(new Error('loopback HTTP response was truncated'));
      const timer = setTimeout(timeout, TIMEOUT_MS);
      active.add(cancel);
      signal?.addEventListener('abort', abort, { once: true });

      try {
        req = request({ hostname: HOST, port, family: 4, path: url.pathname + url.search, method, headers: outgoing, agent }, response => {
          incoming = response;
          response.on('error', finish);
          response.on('aborted', truncated);
          response.on('close', () => {
            if (!response.complete) truncated();
          });

          const status = response.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            finish(new Error(`loopback HTTP redirect refused (HTTP ${status})`));
            return;
          }
          if (Number(response.headers['content-length']) > RESPONSE_LIMIT) {
            limit();
            return;
          }

          const chunks: Buffer[] = [];
          let size = 0;
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > RESPONSE_LIMIT) limit();
            else chunks.push(chunk);
          });
          response.on('end', () => {
            if (!response.complete) {
              truncated();
              return;
            }
            if (performance.now() >= deadline) {
              timeout();
              return;
            }
            try {
              const responseHeaders = new Headers();
              for (let i = 0; i < response.rawHeaders.length; i += 2) {
                responseHeaders.append(response.rawHeaders[i], response.rawHeaders[i + 1]);
              }
              const bytes = size ? new Uint8Array(Buffer.concat(chunks, size)) : null;
              finish(undefined, new Response(bytes, { status, statusText: response.statusMessage, headers: responseHeaders }));
            } catch (error) {
              finish(error);
            }
          });
        });
        req.on('error', finish);
        req.on('upgrade', (_response, socket) => {
          socket.destroy();
          finish(new Error('loopback HTTP response upgrade refused'));
        });
        req.end(body ?? undefined);
      } catch (error) {
        finish(error);
      }
    });
  };

  return {
    origin,
    fetch,
    close() {
      closed = true;
      for (const cancel of active) cancel();
    },
  };
}
