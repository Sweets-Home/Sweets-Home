import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  createApiClient, createCheckoutFlow, fixtureIntent, fixturePreview, memoryCheckoutStore,
  type CheckoutOutcome, type CheckoutRequest, type CheckoutResult, type PendingCheckoutStore,
} from '@sah/contracts';
import { useState } from 'react';
import { expect, it, vi } from 'vitest';
import { BasketProvider, useBasket } from '../lib/cart';
import { LocaleProvider } from '../lib/locale';
import { CheckoutResultPage } from './purchase';

const mocks = vi.hoisted(() => ({ api: {}, store: null as PendingCheckoutStore | null, push: vi.fn() }));
vi.mock('../lib/api', () => ({ useApi: () => mocks.api }));
vi.mock('@sah/contracts/indexeddb', () => ({ indexedDbCheckoutStore: () => mocks.store }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push }) }));

const copy = {
  en: {
    earlier: 'We finished your earlier request first. Your basket is still here.',
    claimed: 'This request was already sent from your other device.',
    processing: 'Some requests are still being placed. This page updates automatically.',
  },
  ar: {
    earlier: 'أكملنا طلبك السابق أولًا. ما زالت سلتك كما هي.',
    claimed: 'أُرسل هذا الطلب بالفعل من جهازك الآخر.',
    processing: 'بعض الطلبات لدى الصنّاع لا تزال قيد التقديم. تُحدَّث هذه الصفحة تلقائيًا.',
  },
};
let buyerNumber = 0;

type ReceiptKind = 'stale' | 'fresh' | 'claimed' | 'fresh-rejected' | 'stale-rejected' | 'stale-processing' | 'stale-attention';
async function openReceipt(locale: 'en' | 'ar', kind: ReceiptKind) {
  const store = memoryCheckoutStore();
  mocks.store = store;
  const personId = `stale-notice-buyer-${++buyerNumber}`;
  const preview = fixturePreview();
  const lines = preview.offers.flatMap((offer) => offer.lines.map((line) => ({
    listingId: line.listingId, versionId: line.listingVersionId, makerId: offer.makerId,
    makerName: 'Synthetic maker', title: line.title, unitPriceMinor: line.unitPriceMinor,
    currency: offer.currency, quantity: line.quantity,
  })));
  const posts: CheckoutRequest[] = [];
  let receipt: CheckoutResult | undefined;
  let observed: CheckoutOutcome | undefined;
  const client = createApiClient({
    baseUrl: 'https://fixture.invalid', getToken: () => 'synthetic',
    fetchImpl: async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === '/v1/checkout/preview') return Response.json(preview);
      if (path === '/v1/checkout-intents/recent') return Response.json({
        matches: [], since: '2026-12-07T14:30:00.000Z', serverNow: '2026-12-07T15:00:00.000Z',
      });
      if (path === '/v1/checkouts' && init?.method === 'POST') {
        const body: CheckoutRequest = JSON.parse(String(init.body));
        posts.push(body);
        const canonicalId = kind === 'claimed' ? '00000000-0000-8000-8000-0000000000a2' : body.clientIntentId;
        receipt = fixtureIntent({
          clientIntentId: canonicalId, basketDigest: body.basketDigest, marketId: body.marketId,
          paymentMethodRef: body.paymentMethodRef,
          ...(kind === 'claimed' && { claimedBy: canonicalId }),
          ...(kind.endsWith('-rejected') && { orders: [], rejected: [{ makerId: 'a', code: 'insufficient_stock' }] }),
          ...(kind === 'stale-processing' && { status: 'processing', orders: [], pendingMakers: ['a'] }),
          ...(kind === 'stale-attention' && { status: 'needs_attention', orders: [],
            needsAttention: [{ makerId: 'a', status: 'needs_attention', chargedMinor: 0 }] }),
        });
        return kind.endsWith('-rejected')
          ? Response.json({ error: { code: 'checkout_rejected', ...receipt } }, { status: 409 })
          : Response.json(receipt, { status: kind === 'stale-processing' ? 202 : 201 });
      }
      if (receipt && path === `/v1/checkout-intents/${receipt.clientIntentId}`) return Response.json(receipt);
      throw new Error(`Unexpected synthetic route: ${path}`);
    },
  });
  Object.assign(mocks.api, {
    person: { personId, grants: [{ role: 'customer' }] }, restoring: false, client,
    market: { id: 'm1', checkoutEnabled: true }, marketId: 'm1', mode: 'fixture',
  });

  function Journey() {
    const { flow, cart, edit, remember } = useBasket();
    const [id, setId] = useState<string>();
    async function place() {
      if (!flow || !cart) throw new Error('Expected ready synthetic cart');
      flow.setSelection(cart, 'pm_fake_visa');
      const originalPrompt = await flow.prepareCheckout();
      if (originalPrompt.step !== 'review') throw new Error(`Expected original review: ${originalPrompt.step}`);
      if (kind.startsWith('stale') || kind === 'claimed') {
        // A second controller completes while this view retains its ORIGINAL prompt.
        const firstTab = createCheckoutFlow(client, store, personId);
        firstTab.setSelection(cart, 'pm_fake_visa');
        const firstPrompt = await firstTab.prepareCheckout();
        if (firstPrompt.step !== 'review') throw new Error('Expected competing review');
        const first = await firstTab.placeRequest(firstPrompt);
        if (first.step !== 'result') throw new Error('Expected competing receipt');
      }
      const outcome = await flow.placeRequest(originalPrompt);
      if (outcome.step !== 'result') throw new Error(`Expected saved receipt: ${outcome.step}`);
      observed = outcome;
      remember(outcome);
      setId(outcome.result.clientIntentId);
    }
    return <>
      <button disabled={!cart} onClick={() => { void edit(() => lines); }}>Fill synthetic basket</button>
      <button disabled={!cart?.lines.length} onClick={() => { void place(); }}>Place original review</button>
      <output data-testid="basket-lines">{cart?.lines.length}</output>
      {id && <CheckoutResultPage intent={id} />}
    </>;
  }

  render(<LocaleProvider locale={locale}><BasketProvider><Journey /></BasketProvider></LocaleProvider>);
  await waitFor(() => expect((screen.getByRole('button', { name: 'Fill synthetic basket' }) as HTMLButtonElement).disabled).toBe(false));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Fill synthetic basket' })); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Place original review' })); });
  await waitFor(() => expect(observed).toBeDefined());
  expect(posts).toHaveLength(1);
  expect(observed?.result).toEqual(receipt);
  expect(screen.getByTestId('basket-lines').textContent).toBe(String(lines.length));
  return observed!;
}

it.each(['en', 'ar'] as const)('explains the saved original stale draft in %s without another checkout POST', async (locale) => {
  const outcome = await openReceipt(locale, 'stale');
  expect(outcome).toMatchObject({ disposition: 'own', alreadySent: true });
  expect(screen.getByText(copy[locale].earlier).getAttribute('role')).toBe('status');
  expect(screen.queryByText(copy[locale].claimed)).toBeNull();
});

it.each(['en', 'ar'] as const)('does not call a fresh first submission earlier in %s', async (locale) => {
  const outcome = await openReceipt(locale, 'fresh');
  expect(outcome).toMatchObject({ disposition: 'own', alreadySent: false });
  expect(screen.queryByText(copy[locale].earlier)).toBeNull();
  expect(screen.queryByText(copy[locale].claimed)).toBeNull();
});

it.each(['en', 'ar'] as const)('keeps the specific claimed-device notice without a second generic notice in %s', async (locale) => {
  const outcome = await openReceipt(locale, 'claimed');
  expect(outcome).toMatchObject({ disposition: 'claimed', alreadySent: true });
  expect(screen.getByText(copy[locale].claimed).getAttribute('role')).toBe('status');
  expect(screen.queryByText(copy[locale].earlier)).toBeNull();
});

it.each(['en', 'ar'] as const)('does not invent an earlier request for the first HTTP409 rejection in %s', async (locale) => {
  const outcome = await openReceipt(locale, 'fresh-rejected');
  expect(outcome.result).toMatchObject({ status: 'complete', orders: [], rejected: [{ code: 'insufficient_stock' }] });
  expect(screen.queryByText(copy[locale].earlier)).toBeNull();
  expect(outcome).toMatchObject({ disposition: 'own', alreadySent: false });
});

it.each(['en', 'ar'] as const)('explains a genuine cached all-rejected HTTP409 result in %s', async (locale) => {
  const outcome = await openReceipt(locale, 'stale-rejected');
  expect(outcome).toMatchObject({ disposition: 'own', alreadySent: true, result: { orders: [] } });
  expect(screen.getByText(copy[locale].earlier).getAttribute('role')).toBe('status');
});

it.each(['en', 'ar'] as const)('does not announce a saved HTTP202 processing receipt as finished in %s', async (locale) => {
  const outcome = await openReceipt(locale, 'stale-processing');
  expect(outcome).toMatchObject({ disposition: 'own', alreadySent: true, result: { status: 'processing' } });
  expect(screen.getByText(copy[locale].processing).getAttribute('role')).toBe('status');
  expect(screen.queryByText(copy[locale].earlier)).toBeNull();
});

it.each(['en', 'ar'] as const)('does not announce a saved needs-attention receipt as finished in %s', async (locale) => {
  const outcome = await openReceipt(locale, 'stale-attention');
  expect(outcome).toMatchObject({ disposition: 'own', alreadySent: true, result: { status: 'needs_attention' } });
  expect(screen.queryByText(copy[locale].earlier)).toBeNull();
});
