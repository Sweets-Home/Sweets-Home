/** Native Hermes feature probe only. Never reads globals containing configuration or credentials. */
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import WebSocket from 'ws';
const targets = await (await fetch('http://127.0.0.1:8083/json/list')).json();
const matches = targets.filter((x: { title?: string }) => x.title?.includes('com.anonymous.onlinecookportal'));
assert.equal(matches.length, 1, 'Require one target for the installed native portal');
const target = matches[0];
const url = new URL(target.webSocketDebuggerUrl);
assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname) && url.port === '8083');
const socket = new WebSocket(url, { origin: 'http://127.0.0.1:8083', handshakeTimeout: 5000 });
const result = await new Promise<unknown>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('Native runtime probe did not answer')), 10_000);
  socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: {
    expression: 'JSON.stringify({hermes:typeof globalThis.HermesInternal!=="undefined",metro:typeof globalThis.__r!=="undefined",randomUUID:typeof globalThis.crypto?.randomUUID})',
    returnByValue: true, timeout: 2000,
  } }));
  socket.onmessage = event => {
    const message = JSON.parse(String(event.data));
    if (message.id !== 1) return;
    clearTimeout(timer);
    if (message.error || message.result?.exceptionDetails) reject(new Error('Native feature expression failed'));
    else resolve(JSON.parse(message.result.result.value));
  };
  socket.onerror = () => { clearTimeout(timer); reject(new Error('Native inspector connection failed')); };
});
socket.close();
const record = { surface: 'Installed Android app / Hermes runtime; not a browser test', target: target.title, features: result };
const name = process.argv[2] ?? 'runtime-features';
assert.match(name, /^[a-z0-9-]+$/);
await writeFile(new URL(`./${name}.json`, import.meta.url), JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify(record));
