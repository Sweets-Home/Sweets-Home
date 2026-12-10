/** Read-only preservation audit of known existing sandbox orders. Never loads configuration files. */
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createApiClient } from '../../../../packages/contracts/src/client';
const guest = createApiClient({ baseUrl: 'http://127.0.0.1:3000', getToken: () => null });
const before = JSON.parse(await readFile(new URL('../p1-fixes-2026-12-09/retest/final-audit.json', import.meta.url), 'utf8'));
const health = await guest.health();
assert.equal(health.environment, 'sandbox');
async function client(suffix: string) {
  const { token } = await guest.signIn(`00000000-0000-4000-8000-${suffix.padStart(12, '0')}`);
  return createApiClient({ baseUrl: 'http://127.0.0.1:3000', getToken: () => token });
}
const [one, two] = await Promise.all([client('21'), client('22')]);
const orders = [];
for (const original of [...before.preservedOriginalOrders, ...before.expired]) {
  const order = await one.order(original.id).catch(() => two.order(original.id));
  orders.push({ id: order.id, status: order.status, paymentStatus: order.paymentStatus });
}
const stock = (await guest.discovery('00000000-0000-4000-8000-000000000101')).listings
  .map(({ listingId, available }) => ({ listingId, available })).sort((a,b) => a.listingId.localeCompare(b.listingId));
assert.deepEqual(stock, [...before.stock].sort((a,b) => a.listingId.localeCompare(b.listingId)));
await writeFile(new URL('./automated/existing-sandbox-readback.json', import.meta.url), JSON.stringify({
  at: new Date().toISOString(), health, existingOrdersReadable: orders, stock,
  operations: 'GET only after transient synthetic dev sign-in; no shared sandbox clock/stock/order/data changes',
  sourceOfRunningSandbox: '418124b3 plus two exact P1 production blobs; not current-main acceptance',
}, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ existingOrdersReadable: orders.length, stock, sandbox: health.environment }));
