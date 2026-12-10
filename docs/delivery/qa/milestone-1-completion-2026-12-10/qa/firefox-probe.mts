import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
const modulePath = process.env.FIREFOX_PLAYWRIGHT_MODULE!;
const executablePath = process.env.FIREFOX_BIN!;
assert.ok(modulePath && executablePath, 'Supply the isolated Firefox tool and binary paths');
const { firefox } = await import(pathToFileURL(modulePath).href);
const server = createServer((_req, res) => { res.end('<!doctype html><title>Isolated capability probe</title>'); });
await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
const address = server.address(); assert.ok(address && typeof address !== 'string');
let browser;
try {
  browser = await firefox.launch({ executablePath, headless: true, firefoxUserPrefs: { 'dom.weblocks.enabled': false } });
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${address.port}`);
  const observed = await page.evaluate(() => ({ secureContext: isSecureContext, webLocks: typeof navigator.locks !== 'undefined' }));
  assert.equal(observed.secureContext, true); assert.equal(observed.webLocks, false);
  const report = { status: 'PASS', scope: 'tool capability probe only; no product acceptance', version: browser.version(),
    binarySha256: createHash('sha256').update(await readFile(executablePath)).digest('hex'),
    mechanism: 'real Firefox preference dom.weblocks.enabled=false in a fresh isolated profile; no injected API override', observed };
  await writeFile(new URL('./firefox-probe.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
} finally { await browser?.close(); await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done())); }
