import { act, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../lib/locale';
import { MakerQueuePage } from './order';

const state = vi.hoisted(() => ({ client: { makerQueue: vi.fn() } }));
vi.mock('../lib/api', () => ({
  useApi: () => ({
    person: { personId: 'fixture-maker', grants: [{ role: 'maker' }] },
    restoring: false,
    client: state.client,
  }),
}));
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

it('renders a slow successful maker queue while the background refresh clock keeps running', async () => {
  vi.useFakeTimers();
  state.client.makerQueue.mockImplementation(() => new Promise((resolve) => {
    window.setTimeout(() => resolve({ orders: [] }), 6000);
  }));
  render(<LocaleProvider locale="en"><MakerQueuePage /></LocaleProvider>);
  await act(async () => { await vi.advanceTimersByTimeAsync(28_000); });
  expect(screen.getByText('There are no requests ready for you yet.')).toBeTruthy();
  expect(state.client.makerQueue).toHaveBeenCalledTimes(3);
});
