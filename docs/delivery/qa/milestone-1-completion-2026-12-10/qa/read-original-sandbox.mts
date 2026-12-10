/** Preservation control only. GETs after transient synthetic sign-in; no key/configuration access. */
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createApiClient } from '../../../../../packages/contracts/src/client';
const baseline = JSON.parse(await readFile(new URL('../../milestone-1-2026-12-10/automated/existing-sandbox-readback.json', import.meta.url), 'utf8'));
const guest = createApiClient({ baseUrl: 'http://127.0.0.1:3000', getToken: () => null });
const health = await guest.health(); assert.equal(health.environment, 'sandbox');
async function as(personId: string) { const login = await guest.signIn(personId); return createApiClient({ baseUrl: 'http://127.0.0.1:3000', getToken: () => login.token }); }
const one = await as('00000000-0000-4000-8000-000000000021');
const two = await as('00000000-0000-4000-8000-000000000022');
const orders = [];
for (const original of baseline.existingOrdersReadable) {
  const order = await one.order(original.id).catch(() => two.order(original.id));
  const actual = { id: order.id, status: order.status, paymentStatus: order.paymentStatus };
  assert.deepEqual(actual, original); orders.push(actual);
}
const stock = (await guest.discovery('00000000-0000-4000-8000-000000000101')).listings
  .map(({ listingId, available }) => ({ listingId, available })).sort((a,b) => a.listingId.localeCompare(b.listingId));
assert.deepEqual(stock, baseline.stock);
const report = { status: 'PASS', scope: 'preservation only, not current-main product acceptance', at: new Date().toISOString(), health,
  existingOrdersReadable: orders, stock, privateConfigurationRead: false,
  operations: 'Only normal GETs after ephemeral synthetic dev sign-in; no order/stock/clock/database/configuration mutations' };
await writeFile(new URL('./original-sandbox-preservation.json', import.meta.url), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ status: report.status, knownOrdersUnchanged: orders.length, stock }));
