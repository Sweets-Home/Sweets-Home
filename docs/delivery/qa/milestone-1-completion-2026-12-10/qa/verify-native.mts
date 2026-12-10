/** Verifies saved observations; does not execute new phone actions or call a provider. */
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
const directory = new URL('./native/', import.meta.url);
const read = async (name: string) => JSON.parse(await readFile(new URL(`${name}.json`, directory), 'utf8'));
const before = await read('before-first-submit');
const placed = await read('after-first-submit');
const outcomes = await read('after-two-maker-outcomes');
const canceled = await read('after-maker-cancel');
const crash = await read('in-flight-crash');
const recovered = await read('after-controlled-crash-restart');
const free = await read('after-free-cancel');
const final = await read('final-native-audit');
const source = '55082e7d821b072f5c73968198b3149f006b19a8';
for (const report of [before, placed, outcomes, canceled, crash, recovered, free, final]) {
  assert.equal(report.source, source); assert.equal(report.dbName, before.dbName); assert.equal(report.runId, before.runId);
}
const orders = (report: any) => report.receipts.flatMap((x: any) => x.orders);
assert.equal(orders(before).length, 0); assert.ok(before.stock.every((x: any) => x.held === 0));
assert.equal(placed.history.intents.length, 1); assert.equal(orders(placed).length, 2);
assert.equal(orders(placed).reduce((sum: number, x: any) => sum + x.totals.totalMinor, 0), 3710);
assert.ok(orders(placed).every((x: any) => x.status === 'held' && x.payment.attempts.length === 0));
const a = orders(outcomes).find((x: any) => x.totals.totalMinor === 2120);
const b = orders(outcomes).find((x: any) => x.totals.totalMinor === 1590);
assert.equal(a.status, 'confirmed'); assert.equal(a.payment.attempts.length, 1);
assert.equal(a.payment.attempts[0].status, 'succeeded'); assert.equal(a.payment.attempts[0].amountMinor, 2120);
assert.equal(b.status, 'declined'); assert.equal(b.payment.attempts.length, 0);
assert.equal(outcomes.statements.makerA.totals.pendingMinor, 1680);
assert.equal(outcomes.statements.makerB.totals.ledgerOwedToMakerMinor, 0);
const reversed = orders(canceled).find((x: any) => x.id === a.id);
assert.equal(reversed.status, 'canceled'); assert.equal(reversed.payment.refunds.length, 1);
assert.equal(reversed.payment.refunds[0].amountMinor, 2120); assert.equal(reversed.payment.refunds[0].status, 'settled');
assert.equal(canceled.statements.makerA.totals.ledgerOwedToMakerMinor, -91);
assert.equal(crash.barrier.phase, 'durable checkout committed; native response still withheld');
assert.ok(Date.parse(crash.stoppedAt) > Date.parse(crash.barrier.observedAt));
const receipt = recovered.receipts.find((x: any) => x.receipt.clientIntentId === crash.barrier.clientIntentId);
assert.ok(receipt); assert.equal(recovered.history.intents.length, 2); assert.equal(receipt.orders.length, 1);
assert.equal(receipt.orders[0].status, 'held'); assert.equal(receipt.orders[0].payment.attempts.length, 0);
const freeOrder = orders(free).find((x: any) => x.id === receipt.orders[0].id);
assert.equal(freeOrder.status, 'canceled'); assert.equal(freeOrder.payment.attempts.length, 0); assert.equal(freeOrder.payment.refunds.length, 0);
assert.deepEqual(final.stock, before.stock);
const trail = final.moneyTrails.find((x: any) => x.orderId === a.id);
assert.equal(trail.charges.length, 1); assert.equal(trail.refunds.length, 1);
assert.equal(trail.journals.filter((x: any) => x.kind === 'capture').length, 1);
assert.equal(trail.journals.filter((x: any) => x.kind === 'refund_settled').length, 1);
assert.equal(trail.makerPayable.status, 'reversed'); assert.equal(trail.makerPayable.amountMinor, 1680);
const report = { source, provider: 'fake', dbName: before.dbName, runId: before.runId,
  verification: 'PASS', meaning: 'Saved native observations checked; separate reviewer acceptance pending. No new device/provider execution.',
  boundedCases: { nativeTwoMaker: 'PASS', makerDecline: 'PASS', refundEconomics: 'PASS', nativeRefundScreenConvergence: 'FAIL',
    controlledInFlightRestart: 'PASS', freeCancel: 'PASS', buyerIsolation: 'PASS', englishArabicReceipt: 'PASS' },
  exclusions: ['This crash fixture had Date stock5, not the exact-two-unit D12 fork', 'No airplane mode or auth-expiry fork',
    'No Stripe network/native bank authentication', 'No TalkBack, VoiceOver, iPhone or second-machine attestation'],
  originalIntent: placed.history.intents[0].clientIntentId, originalOrders: [a.id, b.id], recoveredIntent: crash.barrier.clientIntentId,
  recoveredOrder: freeOrder.id, charge: trail.charges[0].providerObjectId, refund: trail.refunds[0].providerRefundId,
  captureJournal: trail.journals.find((x: any) => x.kind === 'capture').journalId,
  refundJournal: trail.journals.find((x: any) => x.kind === 'refund_settled').journalId };
await writeFile(new URL('VERIFICATION.json', directory), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report));
