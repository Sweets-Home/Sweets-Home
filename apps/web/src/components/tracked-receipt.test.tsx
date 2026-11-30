import { act, fireEvent, render, screen } from '@testing-library/react';
import { createApiClient, fixtureMixedPreview, fixtureProcessing, type CheckoutRequest, type CheckoutResult } from '@sah/contracts';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { BasketProvider, useBasket } from '../lib/cart';
import { LocaleProvider } from '../lib/locale';
import { CheckoutResultPage } from './purchase';

const mocks = vi.hoisted(() => ({ api: {}, navigate: vi.fn() }));
vi.mock('../lib/api', () => ({ useApi: () => mocks.api }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.navigate }) }));
// Run the production provider and controller against a transactional store in JSDOM.
vi.mock('@sah/contracts/indexeddb', async () => {
  const { memoryCheckoutStore } = await import('@sah/contracts');
  return { indexedDbCheckoutStore: () => memoryCheckoutStore() };
});
afterEach(() => { vi.useRealTimers(); mocks.navigate.mockClear(); });

function complete(receipt: CheckoutResult): CheckoutResult {
  return {
    ...receipt, status: 'complete', pendingMakers: [],
    orders: receipt.orders.map((order) => ({ ...order, currentStatus: 'confirmed', chargedMinor: 2120 })),
  };
}

let buyerNumber = 0;
function renderJourney(
  mode: 'processing' | 'complete' | 'history',
  varyReply: (result: CheckoutResult) => CheckoutResult = (result) => result,
) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-07T15:00:00.000Z'));
  const personId = `tracked-buyer-${++buyerNumber}`;
  let receipt = fixtureProcessing();
  const quote = fixtureMixedPreview();
  const lines = quote.offers.flatMap((offer) => offer.lines.map((line) => ({
    listingId: line.listingId, versionId: line.listingVersionId, makerId: offer.makerId,
    makerName: offer.makerId, title: line.title, unitPriceMinor: line.unitPriceMinor,
    currency: offer.currency, quantity: line.quantity,
  })));
  const getPaths: string[] = [];
  let postCount = 0;
  const client = createApiClient({
    baseUrl: 'https://fixture.invalid', getToken: () => 'synthetic',
    fetchImpl: async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === '/v1/checkout/preview') return Response.json(quote);
      if (path === '/v1/checkout-intents/recent') return Response.json({
        matches: [], since: '2026-12-07T14:30:00.000Z', serverNow: '2026-12-07T15:00:00.000Z',
      });
      if (path === '/v1/checkouts' && init?.method === 'POST') {
        postCount++;
        const body: CheckoutRequest = JSON.parse(String(init.body));
        receipt = fixtureProcessing({
          clientIntentId: body.clientIntentId, basketDigest: body.basketDigest,
          paymentMethodRef: body.paymentMethodRef, marketId: body.marketId,
        });
        return Response.json(mode === 'complete' ? complete(receipt) : receipt, { status: mode === 'complete' ? 201 : 202 });
      }
      if (path === `/v1/checkout-intents/${receipt.clientIntentId}`) {
        getPaths.push(path);
        if (getPaths.length === 1) return Response.json(varyReply(complete(receipt)));
        return Response.json({ error: { code: 'temporarily_unavailable' } }, { status: 503 });
      }
      throw new Error(`Unexpected fixture call: ${path}`);
    },
  });
  Object.assign(mocks.api, { person: { personId, grants: [{ role: 'customer' }] }, restoring: false, market: { id: 'm1' }, client });

  function Journey() {
    const { flow, cart, outcomes, history, edit, remember } = useBasket();
    const [id, setId] = useState<string | null>(null);
    async function openReceipt() {
      if (mode === 'history') { setId(receipt.clientIntentId); return; }
      if (!flow || !cart) throw new Error('Expected a ready cart');
      flow.setSelection(cart, 'pm_fake_visa');
      const prompt = await flow.prepareCheckout();
      if (prompt.step !== 'review') throw new Error(`Expected an offered review: ${prompt.step}`);
      const outcome = await flow.placeRequest(prompt);
      if (outcome.step !== 'result' || outcome.disposition !== 'own') throw new Error('Expected the controller to issue an own outcome');
      remember(outcome);
      setId(outcome.result.clientIntentId);
    }
    return <>
      <button disabled={!cart} onClick={() => { void edit(() => lines); }}>Fill basket</button>
      <button disabled={cart?.lines.length !== 2} onClick={() => { void openReceipt(); }}>Open receipt</button>
      <button disabled={!cart || !flow} onClick={() => { if (cart) flow?.setSelection(cart, 'pm_fake_declined'); }}>Change selected card</button>
      <button disabled={!cart} onClick={() => { void edit((previous) => previous.slice(0, 1)); }}>Remove one maker</button>
      <output data-testid="basket-count">{cart?.lines.length}</output>
      {id && <>
        <output data-testid="receipt-status">{history[id]?.status}</output>
        <output data-testid="outcome-status">{outcomes[id]?.result.status}</output>
        <CheckoutResultPage intent={id} />
      </>}
    </>;
  }

  render(<LocaleProvider locale="en"><BasketProvider><Journey /></BasketProvider></LocaleProvider>);
  return { getPaths, postCount: () => postCount };
}

async function click(name: string) {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
}

async function open() {
  await act(async () => {});
  await click('Fill basket');
  await click('Open receipt');
}

it('settles the real tracked outcome on the first terminal intent reply, then acknowledges the unchanged cart', async () => {
  const { getPaths, postCount } = renderJourney('processing');
  await open();
  await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
  await act(async () => { await vi.advanceTimersByTimeAsync(3500); });
  expect(screen.getByText('Charged \u2068$21.20\u2069')).toBeTruthy();
  const result = {
    history: screen.getByTestId('receipt-status').textContent,
    tracked: screen.getByTestId('outcome-status').textContent,
    lookups: getPaths.length,
    alerts: screen.queryAllByRole('alert').length,
    stillProcessing: screen.queryByText(/Some makers are still being placed/) !== null,
  };
  await click('Continue browsing');
  expect({ ...result, lines: screen.getByTestId('basket-count').textContent }).toEqual({
    history: 'complete', tracked: 'complete', lookups: 1, alerts: 0, stillProcessing: false, lines: '0',
  });
  expect(postCount()).toBe(1);
  expect(mocks.navigate).toHaveBeenCalledWith('/en');
});

it('respects a later card selection when acknowledging a bound completed receipt', async () => {
  renderJourney('complete');
  await open();
  expect(screen.getByTestId('outcome-status').textContent).toBe('complete');
  await click('Change selected card');
  await click('Continue browsing');
  expect(screen.getByTestId('basket-count').textContent).toBe('2');
});

it('keeps a newer durable cart version even with a genuine terminal outcome', async () => {
  renderJourney('complete');
  await open();
  await click('Remove one maker');
  await click('Continue browsing');
  expect(screen.getByTestId('basket-count').textContent).toBe('1');
});

it('displays terminal intent history while leaving the cart when no outcome is tracked', async () => {
  const { postCount } = renderJourney('history');
  await open();
  expect(screen.getByTestId('receipt-status').textContent).toBe('complete');
  expect(screen.getByTestId('outcome-status').textContent).toBe('');
  expect(postCount()).toBe(0);
  await click('Continue browsing');
  expect(screen.getByTestId('basket-count').textContent).toBe('2');
});

it.each<[string, (receipt: CheckoutResult) => CheckoutResult]>([
  ['card', (receipt) => ({ ...receipt, paymentMethodRef: 'pm_fake_declined' })],
  ['market', (receipt) => ({ ...receipt, marketId: 'another-market' })],
  ['revision', (receipt) => ({ ...receipt, revises: {
    clientIntentId: '00000000-0000-8000-8000-0000000000a1', makerId: 'a', offerDigest: 'a'.repeat(64),
  } })],
])('refuses a terminal view with a mismatched %s', async (_field, varyReply) => {
  const { getPaths } = renderJourney('processing', varyReply);
  await open();
  expect(screen.getByRole('alert')).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(getPaths).toHaveLength(1);
  expect(screen.getByTestId('outcome-status').textContent).toBe('processing');
  await click('Continue browsing');
  expect(screen.getByTestId('basket-count').textContent).toBe('2');
});
