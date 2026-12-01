import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const playwrightModule = process.env.PLAYWRIGHT_MODULE;
assert(playwrightModule && isAbsolute(playwrightModule), 'Set PLAYWRIGHT_MODULE to the installed Playwright entry file');
const { chromium } = await import(pathToFileURL(playwrightModule).href);
const { outputFiles: [script] } = await build({
  bundle: true, write: false, format: 'iife', platform: 'browser',
  stdin: { resolveDir: process.cwd(), contents: `
    import { resolveSandboxBackend, sandboxStorage } from './src/lib/sandbox-backend';
    import { indexedDbCheckoutStore } from '@sah/contracts/indexeddb';
    import { getOrCreateCart, replaceCartLines } from '@sah/contracts';
    window.sandboxStorageTest = { resolveSandboxBackend, sandboxStorage, indexedDbCheckoutStore, getOrCreateCart, replaceCartLines };
  ` },
});
const server = createServer((_req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end('<!doctype html><title>Local sandbox storage fixture</title>');
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN, headless: true, args: ['--disable-dev-shm-usage'] });
  const context = await browser.newContext();
  await context.addInitScript(() => Object.defineProperty(navigator, 'locks', { value: undefined }));
  const first = await context.newPage();
  const second = await context.newPage();
  for (const page of [first, second]) {
    await page.goto(origin);
    await page.addScriptTag({ content: script.text });
  }
  const input = {
    personId: '00000000-0000-4000-8000-000000000021', marketId: '00000000-0000-4000-8000-000000000101',
    apiUrl: 'http://127.0.0.1:3000',
  };
  const read = (page, settings) => page.evaluate(async ({ apiUrl, marketId, personId }) => {
    const { resolveSandboxBackend, sandboxStorage, indexedDbCheckoutStore, getOrCreateCart } = window.sandboxStorageTest;
    const backend = resolveSandboxBackend({ environment: 'development', mode: 'real', apiUrl, marketId });
    const scope = sandboxStorage(backend);
    const store = indexedDbCheckoutStore({ databaseName: scope.databaseName });
    return { scope, cart: await getOrCreateCart(store, personId, marketId), locksDisabled: navigator.locks === undefined };
  }, settings);
  const original = await Promise.all([read(first, input), read(second, input)]);
  assert.ok(original.every(({ locksDisabled }) => locksDisabled));
  assert.deepEqual(original[0].cart, original[1].cart);
  await second.evaluate(({ cartChannel }) => {
    const channel = new BroadcastChannel(cartChannel);
    channel.onmessage = (event) => { window.cartUpdate = event.data; channel.close(); };
  }, original[1].scope);
  await first.evaluate(async ({ scope, cart, personId, marketId }) => {
    const { indexedDbCheckoutStore, replaceCartLines } = window.sandboxStorageTest;
    const store = indexedDbCheckoutStore({ databaseName: scope.databaseName });
    await replaceCartLines(store, personId, cart, [{
      listingId: 'fixture-listing', versionId: 'fixture-version', makerId: 'fixture-maker', makerName: 'Synthetic maker',
      title: 'Browser storage fixture', unitPriceMinor: 2000, currency: 'USD', quantity: 1,
    }]);
    const channel = new BroadcastChannel(scope.cartChannel);
    channel.postMessage({ personId, marketId });
    channel.close();
  }, { ...original[0], personId: input.personId, marketId: input.marketId });
  await second.waitForFunction(({ personId, marketId }) => window.cartUpdate?.personId === personId
    && window.cartUpdate.marketId === marketId, input);
  const reloaded = await read(second, input);
  assert.equal(reloaded.cart.lines[0].listingId, 'fixture-listing');
  for (const settings of [{ ...input, apiUrl: 'http://127.0.0.1:3001' },
    { ...input, marketId: '00000000-0000-4000-8000-000000000102' }]) {
    const changed = await read(second, settings);
    assert.notEqual(changed.scope.databaseName, reloaded.scope.databaseName);
    assert.notEqual(changed.scope.cartChannel, reloaded.scope.cartChannel);
    assert.notEqual(changed.cart.cartId, reloaded.cart.cartId);
    assert.equal(changed.cart.lines.length, 0);
  }
  console.log('Chromium passed two-tab IndexedDB and BroadcastChannel isolation across sandbox API origins and markets with Web Locks disabled.');
} finally {
  await browser?.close();
  server.closeAllConnections();
  server.close();
}
