import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createApiClient } from '../../../../../packages/contracts/src/client.ts';

const baseUrl = 'http://127.0.0.1:3000';
const marketId = '00000000-0000-4000-8000-000000000101';
const guest = createApiClient({ baseUrl, getToken: () => null });
const read = async (name: string) => JSON.parse(await readFile(new URL(name, import.meta.url), 'utf8'));
const as = async (suffix: string) => {
  const { token } = await guest.signIn(`00000000-0000-4000-8000-${suffix.padStart(12, '0')}`);
  return createApiClient({ baseUrl, getToken: () => token });
};

try {
  assert.equal((await guest.health()).environment, 'sandbox');
  const [buyer, other, founder] = await Promise.all([as('22'), as('21'), as('1')]);
  const retests = await Promise.all(['native-cancel', 'native-fail', 'web-cancel', 'web-fail'].map(name => read(`${name}.json`)));
  const expired = [];
  for (const retest of retests) {
    assert.equal(retest.phase, 'verified');
    let order = await buyer.order(retest.id);
    const due = Date.parse(retest.before.deadline);
    while (order.status !== 'canceled' && Date.now() < due + 45_000) {
      await new Promise(resolve => setTimeout(resolve, 2500));
      order = await buyer.order(retest.id);
    }
    assert.equal(order.status, 'canceled');
    assert.equal(order.cancelReason, 'payment_retry_expired');
    assert.ok(Date.parse(order.serverNow) >= due);
    assert.equal(order.deadlines.retryDeadlineAt, retest.before.deadline);
    assert.equal(order.payment.attempts.length, 1);
    assert.equal(order.payment.attempts[0].providerRef, retest.before.attempts[0].providerRef);
    const money = await founder.ops.moneyTrail(order.id);
    assert.ok(money.journals);
    assert.equal(money.journals.filter(journal => journal.kind === 'capture').length, 0);
    assert.equal(money.charges.filter(attempt => attempt.status === 'succeeded').length, 0);
    expired.push({ name: retest.name, id: order.id, status: order.status, cancelReason: order.cancelReason,
      originalDeadline: retest.before.deadline, observedAfterExpiryAt: order.serverNow,
      originalPaymentIntent: order.payment.attempts[0].providerRef, captures: 0 });
  }

  const old = await read('../../android-e2e-2026-12-09/api-results.json');
  const oldIds = new Set<string>([...old.preexistingBuyerOrderIds, ...old.nativeBefore.ids]);
  for (const receipt of Object.values(old.orders) as Array<{ orders: Array<{ sellerOrderId: string }> }>) {
    for (const order of receipt.orders) oldIds.add(order.sellerOrderId);
  }
  for (const order of old.nativeAfter ?? []) oldIds.add(order.id);
  const preserve = [];
  for (const id of oldIds) {
    const order = await buyer.order(id).catch(() => other.order(id));
    preserve.push({ id: order.id, status: order.status, paymentStatus: order.paymentStatus });
  }
  const stock = (await guest.discovery(marketId)).listings.map(({ listingId, available }) => ({ listingId, available }));
  const stockOf = (id: string) => stock.find(item => item.listingId === id)?.available;
  assert.equal(stockOf('00000000-0000-4000-8000-000000000602'), 1);
  assert.equal(stockOf('00000000-0000-4000-8000-000000000603'), 2);
  const output = { at: new Date().toISOString(), expired, preservedOriginalOrders: preserve, stock };
  await writeFile(new URL('./final-audit.json', import.meta.url), JSON.stringify(output, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ expired, preservedOriginalOrders: preserve.length, stock }));
} catch (error) {
  console.error('Audit stopped', { code: error instanceof Error ? ('code' in error ? error.code : error.name) : 'unknown' });
  process.exitCode = 1;
}
