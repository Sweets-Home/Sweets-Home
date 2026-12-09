import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import { FulfillmentPicker } from '../src/components/FulfillmentPicker';
import { fakeClient, renderWithProviders } from './helpers';

const mockSave = jest.fn(async (..._args: unknown[]) => {});
jest.mock('../src/basket', () => ({ useBasket: () => ({ setFulfillment: (...args: unknown[]) => mockSave(...args) }) }));
beforeEach(() => mockSave.mockClear());
const options = { makerId: 'maker', pickupLocality: 'Nottingham', delivery: { enabled: true, listingIds: ['brownies'], postalCodes: ['21236'], feeMinor: 450, etaMinutes: 45, revision: 1 } };

test('saves only a complete supported delivery address and marks unsaved changes', async () => {
  const onEdit = jest.fn();
  await renderWithProviders(<FulfillmentPicker makerId="maker" listingIds={['brownies']} currency="USD" disabled={false} onEdit={onEdit} />, { client: fakeClient({ fulfillmentOptions: async () => options }) });
  await fireEvent.press(await screen.findByRole('button', { name: 'Delivery' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Save delivery address' }));
  expect(mockSave).not.toHaveBeenCalled();
  for (const [field, value] of Object.entries({ line1: '1 Synthetic Street', city: 'Nottingham', region: 'MD', postalCode: '99999' })) await fireEvent.changeText(screen.getByLabelText(({ line1: 'Street address', city: 'City', region: 'State', postalCode: 'ZIP code' } as Record<string, string>)[field]), value);
  await fireEvent.press(screen.getByRole('button', { name: 'Save delivery address' }));
  expect(mockSave).not.toHaveBeenCalled();
  await fireEvent.changeText(screen.getByLabelText('ZIP code'), '21236');
  await fireEvent.press(screen.getByRole('button', { name: 'Save delivery address' }));
  await waitFor(() => expect(mockSave).toHaveBeenCalledWith('maker', { method: 'delivery', address: { line1: '1 Synthetic Street', line2: '', city: 'Nottingham', region: 'MD', postalCode: '21236' } }));
  expect(onEdit).toHaveBeenCalledWith(true);
  expect(onEdit).toHaveBeenLastCalledWith(false);
});

test('does not offer delivery for a product its maker has not authorized', async () => {
  await renderWithProviders(<FulfillmentPicker makerId="maker" listingIds={['unauthorized-item']} currency="USD" disabled={false} onEdit={() => {}} />, { client: fakeClient({ fulfillmentOptions: async () => options }) });
  expect(await screen.findByText('This maker has not enabled delivery.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Delivery' })).toBeNull();
  expect(mockSave).not.toHaveBeenCalled();
});
