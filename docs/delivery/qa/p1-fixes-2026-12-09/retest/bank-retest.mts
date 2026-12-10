import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createApiClient } from '../../../../../packages/contracts/src/client.ts';
import { basketDigest } from '../../../../../packages/domain/src/fingerprint.ts';

const [command, name] = process.argv.slice(2);
const evidence = new URL(`./${name}.json`, import.meta.url);
const original = new URL('../../android-e2e-2026-12-09/api-results.json', import.meta.url);
const baseUrl = 'http://127.0.0.1:3000';
const marketId = '00000000-0000-4000-8000-000000000101';
const guest = createApiClient({ baseUrl, getToken: () => null });
const persona = async (suffix: string) => {
  const { token } = await guest.signIn(`00000000-0000-4000-8000-${suffix.padStart(12, '0')}`);
  return createApiClient({ baseUrl, getToken: () => token });
};

async function main() {
  assert.match(name, /^(native|web)-(cancel|fail)$/);
  assert.equal((await guest.health()).environment, 'sandbox');
  const buyer = await persona('22');
  type Order = Awaited<ReturnType<typeof buyer.order>>;
  const view = (order: Order) => ({
    id: order.id, status: order.status, paymentStatus: order.paymentStatus,
    totalMinor: order.totals.totalMinor, deadline: order.deadlines.retryDeadlineAt,
    bufferEndsAt: order.deadlines.bufferEndsAt, serverNow: order.serverNow,
    attempts: order.payment.attempts.map(({ attemptNo, status, providerRef }) => ({ attemptNo, status, providerRef })),
  });
  const waitOrder = async (id: string, accepts: (o: Order) => boolean, seconds: number) => {
    for (let i = 0; i < seconds; i++) {
      const order = await buyer.order(id);
      if (accepts(order)) return order;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    throw new Error('Expected order state did not arrive');
  };
  const emit = async (result: object, create?: boolean) => {
    await writeFile(evidence, JSON.stringify(result, null, 2) + '\n', { flag: create ? 'wx' : 'w' });
    console.log(JSON.stringify(result));
  };
  if (command === 'stage') {
    const prior = JSON.parse(await readFile(original, 'utf8')).orders;
    const useMakerA = name.startsWith('web-');
    const title = useMakerA ? 'Date maamoul box' : 'Ghorayeba box';
    const listing = (await guest.discovery(marketId)).listings.find(item => item.title === title);
    assert.ok(listing && listing.available > 0);
    const repeat = name === 'web-fail'
      ? JSON.parse(await readFile(new URL('./web-cancel.json', import.meta.url), 'utf8'))
      : useMakerA ? prior.nativeDecline : prior.nativeScaFailReplacement;
    const priorPaymentMethod = prior.nativeScaFailReplacement.paymentMethodRef;
    assert.match(priorPaymentMethod, /^pm_/);
    const sellers = [{ makerId: listing.maker.id, lines: [{ listingVersionId: listing.versionId, quantity: 1 }] }];
    const preview = await buyer.preview({ marketId, sellers });
    assert.equal(preview.unavailable.length, 0);
    const clientIntentId = randomUUID();
    // Write the intent before transmitting so an ambiguous reply will never cause another purchase.
    await emit({ name, phase: 'staging', id: null, clientIntentId, maker: useMakerA ? '11' : '12' }, true);
    let receipt = await buyer.checkout({ marketId, clientIntentId, paymentMethodRef: priorPaymentMethod,
      basketDigest: basketDigest(sellers), offers: preview.offers.map(({ offerId, digest }) => ({ offerId, digest })),
      repeatOf: repeat.clientIntentId,
    });
    for (let i = 0; receipt.status === 'processing' && i < 30; i++) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      receipt = await buyer.intent(clientIntentId);
    }
    assert.equal(receipt.clientIntentId, clientIntentId);
    assert.equal(receipt.orders.length, 1);
    assert.equal(receipt.orders[0].makerId, listing.maker.id);
    const id = receipt.orders[0].sellerOrderId;
    await emit({ name, phase: 'staged', id, clientIntentId, maker: useMakerA ? '11' : '12', staged: view(await buyer.order(id)) });
    return;
  }
  const record = JSON.parse(await readFile(evidence, 'utf8'));
  assert.equal(record.name, name);
  if (command === 'accept') {
    assert.equal(record.phase, 'staged');
    const maker = await persona(record.maker);
    const pending = await waitOrder(record.id, order => order.status === 'maker_pending', 360);
    await maker.accept(record.id, pending.version);
    const before = view(await waitOrder(record.id, order => order.paymentStatus === 'action_required', 45));
    assert.ok(before.deadline && before.attempts.length === 1 && before.attempts[0].providerRef?.startsWith('pi_'));
    await emit({ ...record, phase: 'action_required', before });
  } else if (command === 'verify' || command === 'audit-capture') {
    assert.equal(record.phase, command === 'verify' ? 'action_required' : 'verified');
    const after = command === 'verify'
      ? view(await waitOrder(record.id, order => order.paymentStatus === 'definite_failure', 45))
      : record.after;
    const founder = await persona('1');
    const money = await founder.ops.moneyTrail(record.id);
    assert.ok(money.journals, 'Ops trail must include journal evidence');
    // The charges field contains all provider attempts, including failures.
    const captures = money.journals.filter(journal => journal.kind === 'capture').length;
    const successfulAttempts = money.charges.filter(attempt => attempt.status === 'succeeded').length;
    const gate = {
      originalDeadline: after.deadline === record.before.deadline,
      originalAttempt: after.attempts.length === 1 && after.attempts[0].attemptNo === record.before.attempts[0].attemptNo && after.attempts[0].providerRef === record.before.attempts[0].providerRef,
      zeroCaptures: captures === 0 && successfulAttempts === 0,
    };
    await emit({ ...record, phase: 'verified', after, captures, successfulAttempts, gate });
    assert.ok(Object.values(gate).every(Boolean));
  } else throw new Error('Expected stage, accept, verify or audit-capture');
}

try { await main(); }
catch (error) {
  // Never emit raw request bodies, headers, provider replies, or stack traces.
  console.error('Retest stopped', { code: error instanceof Error ? ('code' in error ? error.code : error.name) : 'unknown' });
  process.exitCode = 1;
}
