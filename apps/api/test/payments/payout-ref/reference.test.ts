import { expect, it } from 'vitest';
import { fakeRef as providerRef } from '../../../src/modules/ledger/execution/fake';
import { fakeRef } from '../../../src/modules/ledger/execution/reference';

it('keeps the original provider export and exact payout reference format', () => {
  expect(providerRef).toBe(fakeRef);
  const attempt = '5ccaaea7-f60f-4341-9932-aa2283bc8e57';
  expect(fakeRef(attempt)).toBe('fake_payout:5ccaaea7-f60f-4341-9932-aa2283bc8e57');
});
