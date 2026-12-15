import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { ApiError, fixtureCase, fixtureGovernance, fixtureMissingItem } from '@sah/contracts';
import { LocaleProvider } from '../../lib/locale';
import { OrderSupport, StaffCases } from './Cases';
import { FounderDesk, MakerNotice } from './Governance';

const api = vi.hoisted(() => ({ value: {} }));
vi.mock('../../lib/api', () => ({ useApi: () => api.value }));
const c = fixtureCase();
const g = fixtureGovernance();
const f = fixtureMissingItem();
const market = { id: c.marketId, currency: 'USD', currencyExponent: 2, timezone: 'America/New_York' };
const person = (roles: string[], personId = g.review.proposedBy) => ({
  personId, grants: roles.map(role => ({ role, marketId: role === 'OWN' ? null : market.id, expiresAt: null })),
});
const current = vi.fn(() => true);
function session(client: object, roles: string[] = [], id?: string) {
  Object.assign(api.value, { mode: 'real', person: person(roles, id), market, marketId: market.id,
    storage: { scope: 'test' }, isSessionCurrent: current, client });
}
const order = { id: c.summary.orderId, currency: 'USD', status: 'completed' as const,
  items: [{ lineId: c.summary.lineIds[0], title: 'Brownie tray', quantity: 4 }] };
const refresh = vi.fn(async () => {});
const key = { idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/) };
const show = (view: React.ReactNode, locale: 'en' | 'ar' = 'en') =>
  render(<LocaleProvider locale={locale}>{view}</LocaleProvider>);
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const enter = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const buyer = <OrderSupport order={order} viewer="customer" onRefresh={refresh}/>;
const maker = <OrderSupport order={order} viewer="maker" onRefresh={refresh}/>;
const orderCases = vi.fn(async () => ({ cases: [c.summary] }));
beforeEach(() => { sessionStorage.clear(); vi.clearAllMocks(); current.mockReturnValue(true); });

it.each([
  ['en', 'Get order help', /Missing item/, 'Finance · Refund obligation recorded', 'Refund status · Due'],
  ['ar', 'مساعدة في الطلب', /منتج مفقود/, 'المالية · تم تسجيل التزام الاسترداد', 'حالة الاسترداد · مستحق'],
] as const)('labels the recorded obligation separately from settlement in %s case history',
  async (locale, help, issue, event, settlement) => {
    const summary = { ...c.summary, version: 4, status: 'verifying', deadlines: { ...c.summary.deadlines, objection: null } };
    const detail = { ...c.views.customer, ...summary,
      decision: { ...c.views.customer.decision, makerResponse: 'accepted', settlement: 'due',
        owedRemedyId: '00000000-0000-4000-8000-000000000441' },
      events: [...c.views.customer.events,
        { version: 3, at: '2026-12-07T15:20:00.000Z', role: 'maker', action: 'accept' },
        { version: 4, at: '2026-12-07T15:25:00.000Z', role: 'FIN', action: 'execute' }],
    };
    session({ orderCases: async () => ({ cases: [summary] }), caseDetails: async () => detail });
    show(buyer, locale);
    click(help);
    fireEvent.click(await screen.findByRole('button', { name: issue }));
    expect(await screen.findByText(settlement)).toBeTruthy();
    fireEvent.click(screen.getByText(/^(Case history|سجل الحالة) · 4$/));
    expect(screen.getByText(event).closest('li')).toBeTruthy();
    expect(screen.queryByRole('option', { name: /Refund obligation recorded|تم تسجيل التزام الاسترداد/ })).toBeNull();
  });

it('opens a customer safety report using selected receipt lines and opaque evidence', async () => {
  const openCase = vi.fn().mockResolvedValue({ ...c.opened, status: 'escalated', late: true });
  session({ openCase, orderCases, caseDetails: vi.fn().mockResolvedValue(c.views.customer) });
  show(buyer);
  expect(orderCases).not.toHaveBeenCalled();
  click('Get order help');
  click('Report a problem');
  enter('Issue', 'safety');
  fireEvent.click(screen.getByLabelText(/Brownie tray/));
  enter('Your statement', 'An allergen was not listed');
  enter('Evidence reference', 'https://example.test');
  click('Submit report');
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(openCase).not.toHaveBeenCalled();
  enter('Evidence reference', 'synthetic_box');
  click('Submit report');
  await waitFor(() => expect(openCase).toHaveBeenCalledWith(order.id, {
    issue: 'safety', lineIds: c.summary.lineIds, timeSensitive: false, statement: 'An allergen was not listed',
    evidence: [{ kind: 'photo', reference: 'synthetic_box' }],
  }, key));
  expect(await screen.findByText(/Safety report escalated/)).toBeTruthy();
  expect(screen.queryByText('Report missing items')).toBeNull();
});

it('keeps a timely maker objection versioned and refreshes the actual case', async () => {
  const caseDetails = vi.fn().mockResolvedValueOnce(c.views.maker).mockResolvedValue({
    ...c.views.maker, ...c.acted, decision: { ...c.views.maker.decision, makerResponse: 'objected' },
    reviewMode: 'independent', deadlines: { ...c.summary.deadlines, objection: null },
  });
  const caseAction = vi.fn().mockResolvedValue(c.acted);
  session({ orderCases, caseDetails, caseAction });
  show(maker);
  click('Get order help');
  fireEvent.click(await screen.findByRole('button', { name: /Missing item/ }));
  await screen.findByText('Awaiting maker');
  enter('Next action', 'object');
  enter('Reason', c.action.reason);
  click('Send response');
  await waitFor(() => expect(caseAction).toHaveBeenCalledWith(c.summary.caseId, c.action, key));
  expect(caseDetails).toHaveBeenCalledWith(c.summary.caseId, 'maker');
  expect(await screen.findByText('Independent review')).toBeTruthy();
  expect(screen.queryByText('Accept proposed debit')).toBeNull();
});

it('retains the economic event and key across a lost partial refund reply, then displays an obligation', async () => {
  const confirmMissingItem = vi.fn().mockRejectedValueOnce(new ApiError(0, 'network_error')).mockResolvedValue(f.receipt);
  session({ orderCases, confirmMissingItem });
  show(maker);
  click('Get order help');
  click('Report missing items');
  fireEvent.click(screen.getByLabelText(/I confirm/));
  click('Request refund');
  expect(await screen.findByRole('alert')).toBeTruthy();
  click('Retry same request');
  await waitFor(() => expect(confirmMissingItem).toHaveBeenCalledTimes(2));
  expect(confirmMissingItem.mock.calls[0]).toEqual(confirmMissingItem.mock.calls[1]);
  expect(confirmMissingItem.mock.calls[0]).toEqual([order.id, {
    lineId: order.items[0].lineId, eventId: expect.stringMatching(/^[0-9a-f-]{36}$/), quantity: 1,
  }, key]);
  expect(await screen.findByText(/Refund recorded/)).toBeTruthy();
  expect(screen.getByText(f.receipt.refundId)).toBeTruthy();
  expect(refresh).toHaveBeenCalledOnce();
});

it('keeps the market queue and Finance projection scoped to active grants', async () => {
  const cases = vi.fn().mockResolvedValue({ cases: [c.summary] });
  const caseDetails = vi.fn().mockResolvedValue(c.views.finance);
  session({ ops: { cases }, caseDetails }, ['FIN']);
  show(<StaffCases/>);
  click('View queue');
  fireEvent.click(await screen.findByRole('button', { name: /Missing item/ }));
  expect(await screen.findByText(c.views.finance.decision.reason)).toBeTruthy();
  expect(cases).toHaveBeenCalledWith(market.id);
  expect(caseDetails).toHaveBeenCalledWith(c.summary.caseId, 'finance');
  expect(screen.queryByLabelText('Next action')).toBeNull();
  cleanup();
  session({ ops: { cases }, caseDetails }, ['OPS']);
  show(<StaffCases/>);
  expect(screen.queryByText('View queue')).toBeNull();
});

it('shows the market date and zone and blocks a stale buyer appeal until the case is refreshed', async () => {
  const caseDetails = vi.fn().mockResolvedValueOnce(c.views.customer).mockResolvedValue(
    { ...c.views.customer, ...c.acted, reviewMode: 'independent' });
  const caseAction = vi.fn().mockRejectedValue(new ApiError(409, 'stale_case'));
  session({ orderCases, caseDetails, caseAction });
  show(buyer);
  click('Get order help');
  fireEvent.click(await screen.findByRole('button', { name: /Missing item/ }));
  await screen.findByText('Awaiting maker');
  expect(screen.getByText(/Dec 8, 2026.+10:10.+EST/)).toBeTruthy();
  enter('Next action', 'appeal');
  enter('Reason', 'Please check the receipt');
  click('Send response');
  await screen.findByRole('alert');
  expect(caseAction).toHaveBeenCalledWith(c.summary.caseId, { expectedVersion: 2, type: 'appeal', reason: 'Please check the receipt' }, key);
  expect(screen.getByRole('button', { name: 'Send response' }).matches(':disabled')).toBe(true);
  expect(screen.queryByText('Retry same request')).toBeNull();
  click('Refresh');
  expect(await screen.findByText('Independent review')).toBeTruthy();
  expect(screen.queryByText('Appeal decision')).toBeNull();
});

it('requires confirmation of edited quantities and reuses the original claim after reopening', async () => {
  const confirmMissingItem = vi.fn().mockRejectedValueOnce(new ApiError(0, 'invalid_response')).mockResolvedValue(f.receipt);
  session({ orderCases, confirmMissingItem });
  show(maker);
  click('Get order help');
  click('Report missing items');
  fireEvent.click(screen.getByLabelText(/I confirm/));
  enter('Missing quantity', '٢');
  expect((screen.getByLabelText(/I confirm/) as HTMLInputElement).checked).toBe(false);
  fireEvent.click(screen.getByLabelText(/I confirm/));
  click('Request refund');
  await screen.findByRole('alert');
  click('Hide help');
  click('Get order help');
  click('Report missing items');
  fireEvent.click(screen.getByLabelText(/I confirm/));
  click('Request refund');
  expect(await screen.findByText(/earlier refund is unverified/)).toBeTruthy();
  expect(confirmMissingItem).toHaveBeenCalledOnce();
  enter('Missing quantity', '2');
  fireEvent.click(screen.getByLabelText(/I confirm/));
  click('Request refund');
  await screen.findByText(/Refund recorded/);
  expect(confirmMissingItem.mock.calls[1]).toEqual(confirmMissingItem.mock.calls[0]);
  expect(confirmMissingItem.mock.calls[1][1].quantity).toBe(2);
  expect(sessionStorage.length).toBe(0);
});

it('uses the existing full-line contract without an economic event and rejects requests after sign-out', async () => {
  const confirmMissingItem = vi.fn().mockResolvedValue({ ...f.receipt, allocation: undefined, alreadyConfirmed: true });
  session({ orderCases, confirmMissingItem });
  show(maker);
  click('Get order help');
  click('Report missing items');
  fireEvent.click(screen.getByLabelText(/Entire order line/));
  fireEvent.click(screen.getByLabelText(/I confirm/));
  current.mockReturnValue(false);
  click('Request refund');
  expect(confirmMissingItem).not.toHaveBeenCalled();
  current.mockReturnValue(true);
  click('Request refund');
  await screen.findByText(/Previously recorded refund/);
  expect(confirmMissingItem).toHaveBeenCalledWith(order.id, { lineId: c.summary.lineIds[0] }, key);
});

it('retains the claim when the user closes the panel before the receipt returns', async () => {
  let finish!: (receipt: typeof f.receipt) => void;
  const reply = new Promise<typeof f.receipt>(resolve => { finish = resolve; });
  const confirmMissingItem = vi.fn().mockReturnValueOnce(reply).mockResolvedValue(f.receipt);
  session({ orderCases, confirmMissingItem });
  show(maker);
  const submit = () => {
    click('Get order help');
    click('Report missing items');
    fireEvent.click(screen.getByLabelText(/I confirm/));
    click('Request refund');
  };
  submit();
  click('Hide help');
  await act(async () => { finish(f.receipt); await reply; });
  expect(refresh).not.toHaveBeenCalled();
  submit();
  await screen.findByText(/Refund recorded/);
  expect(confirmMissingItem.mock.calls[1]).toEqual(confirmMissingItem.mock.calls[0]);
});

it('accepts a compliance assessment with the batch scope and keeps the maker debit unavailable', async () => {
  const entry = { ...c.summary, status: 'escalated', issue: 'safety' };
  const detail = { ...c.views.staff, ...entry, decision: null, pendingMinor: 0 };
  const caseDetails = vi.fn().mockResolvedValueOnce(detail).mockResolvedValue({ ...detail, version: 3, status: 'assessed' });
  const caseAction = vi.fn().mockResolvedValue({ ...c.acted, status: 'assessed' });
  session({ ops: { cases: vi.fn().mockResolvedValue({ cases: [entry] }) }, caseDetails, caseAction }, ['COMP']);
  show(<StaffCases/>);
  click('View queue');
  fireEvent.click(await screen.findByRole('button', { name: /Food safety/ }));
  await screen.findByText('Escalated');
  enter('Next action', 'assess_safety');
  enter('Affected scope', 'batch');
  enter('Batch reference', 'batch_1');
  enter('Safety communication', 'Batch withdrawn');
  enter('Reason', 'Missing allergen');
  fireEvent.click(screen.getByLabelText(/I confirm/));
  click('Send response');
  await screen.findByText('Safety assessed');
  expect(caseAction).toHaveBeenCalledWith(entry.caseId, {
    type: 'assess_safety', expectedVersion: 2, scope: 'batch', batchRef: 'batch_1',
    affectedOrderIds: [entry.orderId], reason: 'Missing allergen', communication: 'Batch withdrawn',
  }, key);
  enter('Next action', 'decide');
  expect(screen.queryByRole('option', { name: 'Proposed maker debit' })).toBeNull();
});

it('uses the server objection deadline when an appeal is already pending', async () => {
  const pending = { ...c.views.maker, ...c.acted, reviewMode: 'independent', deadlines: { ...c.summary.deadlines, objection: null } };
  session({ orderCases, caseDetails: vi.fn().mockResolvedValue(pending) });
  show(maker);
  click('Get order help');
  fireEvent.click(await screen.findByRole('button', { name: /Missing item/ }));
  await screen.findByText('Independent review');
  expect(screen.getByRole('option', { name: 'Object to debit' })).toBeTruthy();
  expect(screen.queryByRole('option', { name: 'Accept proposed debit' })).toBeNull();
  expect(screen.getByText(/Dec 8, 2026.+10:10.+EST/)).toBeTruthy();
});

it('clears the loaded request when the founder edits the lookup ID', async () => {
  const governance = vi.fn().mockResolvedValue(g.review);
  session({ ops: { governance } }, ['OWN'], '00000000-0000-4000-8000-000000000002');
  show(<FounderDesk/>);
  click('Review request');
  enter('Request ID', g.review.requestId);
  click('Load request');
  await screen.findByText(g.review.termsHash);
  enter('Request ID', c.summary.orderId);
  expect(screen.queryByText('Record vote')).toBeNull();
  expect(screen.queryByText(g.review.termsHash)).toBeNull();
});

it('binds a proposal to the active market and resets confirmation on scope changes', async () => {
  const proposeGovernance = vi.fn().mockResolvedValue(g.proposed);
  session({ ops: { proposeGovernance } }, ['OWN']);
  show(<FounderDesk/>);
  click('New proposal');
  enter('Maker ID', g.proposal.makerId);
  enter('Evidence ID', g.proposal.evidenceRef);
  enter(/^Response deadline/, g.proposal.responseDueAt);
  enter('Reason', g.proposal.reason);
  fireEvent.click(screen.getByLabelText(/I reviewed/));
  enter('Maker ID', c.summary.orderId);
  expect((screen.getByLabelText(/I reviewed/) as HTMLInputElement).checked).toBe(false);
  enter('Maker ID', g.proposal.makerId);
  fireEvent.click(screen.getByLabelText(/I reviewed/));
  click('Submit proposal');
  await screen.findByText(/Proposal saved/);
  expect(proposeGovernance).toHaveBeenCalledWith(g.proposal, key);
});

it('requires named founders and binds a second vote to the displayed terms and request', async () => {
  const governance = vi.fn().mockResolvedValue(g.review);
  const decideGovernance = vi.fn().mockResolvedValue(g.voted);
  const ops = { governance, decideGovernance };
  session({ ops }, ['OWN'], order.id);
  show(<FounderDesk/>);
  expect(screen.queryByText('Review request')).toBeNull();
  cleanup();
  session({ ops }, ['OWN'], '00000000-0000-4000-8000-000000000002');
  show(<FounderDesk/>);
  click('Review request');
  enter('Request ID', g.review.requestId);
  click('Load request');
  expect(await screen.findByText(g.review.termsHash)).toBeTruthy();
  expect(screen.getByText(g.review.response)).toBeTruthy();
  enter('Your decision', 'approve');
  enter('Reason', g.vote.reason);
  fireEvent.click(screen.getByLabelText(/I reviewed/));
  click('Record vote');
  await waitFor(() => expect(decideGovernance).toHaveBeenCalledWith(g.review.requestId, g.vote, key));
});

it('keeps the maker suspension notice separate from founder votes and accepts an Arabic appeal', async () => {
  const suspension = vi.fn().mockResolvedValue(g.notice);
  const appealSuspension = vi.fn().mockResolvedValue({ requestId: g.notice.requestId, recorded: 'appeal' });
  session({ suspension, appealSuspension });
  show(<MakerNotice/>, 'ar');
  click('مراجعة إشعار الإيقاف');
  enter('معرّف الطلب', g.notice.requestId);
  click('عرض الإشعار');
  await screen.findByText(g.notice.reason);
  expect(screen.queryByText(g.review.termsHash)).toBeNull();
  enter('بيانك', 'ظهرت معلومات جديدة');
  click('تقديم اعتراض');
  await waitFor(() => expect(appealSuspension).toHaveBeenCalledWith(g.notice.requestId,
    { statement: 'ظهرت معلومات جديدة' }, key));
});

it.each([
  [401, 'unauthenticated'], [403, 'forbidden'], [404, 'order_not_found'],
  [409, 'missing_event_changed'], [422, 'invalid_request'], [429, 'rate_limited'],
] as const)('preserves the refund identity through a lost receipt, HTTP %i retry, and same-maker return', async (status, code) => {
  const { createSandboxTransport } = await import('../../lib/sandbox-backend');
  const writes: { key: string | null; body: object }[] = [];
  const origin = 'http://localhost:3000';
  const transport = createSandboxTransport({ kind: 'real', origin, marketId: market.id }, {
    pageOrigin: 'http://localhost:3200',
    fetchImpl: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === '/health') return Response.json({ status: 'ok', build: 'synthetic', environment: 'test' });
      if (path.endsWith('/cases')) return Response.json({ cases: [] });
      if (path.endsWith('/missing-items')) {
        writes.push({ key: new Headers(init?.headers).get('idempotency-key'), body: JSON.parse(String(init?.body)) });
        if (writes.length === 1) throw new Error('Response lost after server accepted one unit');
        if (writes.length === 2) return Response.json({ error: { code } }, { status });
        return Response.json(f.receipt);
      }
      throw new Error('unexpected route');
    },
  });
  const onDenied = vi.fn(() => { current.mockReturnValue(false); });
  const open = () => {
    current.mockReturnValue(true);
    session(transport.client(() => 'synthetic', { isCurrent: current, onDenied }), [], '00000000-0000-4000-8000-000000000011');
    show(maker);
    click('Get order help');
    click('Report missing items');
    if (screen.queryByRole('button', { name: 'Retry same request' })) click('Retry same request');
    else {
      fireEvent.click(screen.getByLabelText(/I confirm/));
      click('Request refund');
    }
  };
  open();
  await screen.findByRole('button', { name: 'Retry same request' });
  click('Retry same request');
  if (status === 401 || status === 403) await waitFor(() => expect(onDenied).toHaveBeenCalledOnce());
  else await screen.findByRole('alert');
  expect(writes[1]).toEqual(writes[0]);
  cleanup();
  open();
  await waitFor(() => expect(writes).toHaveLength(3));
  expect(writes[2]).toEqual(writes[0]);
  await screen.findByText(/Refund recorded/);
  expect(sessionStorage.length).toBe(0);
});

function requestPartial(quantity = '1') {
  show(maker);
  click('Get order help');
  click('Report missing items');
  enter('Missing quantity', quantity);
  fireEvent.click(screen.getByLabelText(/I confirm/));
  click('Request refund');
}

it('keeps a stale response from erasing the first maker claim or crossing accounts', async () => {
  const confirmMissingItem = vi.fn().mockRejectedValueOnce(new ApiError(0, 'network_error'))
    .mockImplementationOnce(async () => {
      current.mockReturnValue(false);
      throw new ApiError(409, 'exceeds_remaining_quantity');
    }).mockResolvedValue(f.receipt);
  const client = { confirmMissingItem, orderCases };
  session(client, [], g.review.subjectPersonId);
  requestPartial();
  await screen.findByRole('button', { name: 'Retry same request' });
  await act(async () => click('Retry same request'));
  expect(current()).toBe(false);
  cleanup();

  current.mockReturnValue(true);
  session(client, [], g.review.proposedBy);
  requestPartial();
  await screen.findByText(/Refund recorded/);
  const first = confirmMissingItem.mock.calls[0];
  expect(confirmMissingItem.mock.calls[2][1].eventId).not.toBe(first[1].eventId);
  expect(confirmMissingItem.mock.calls[2][2]).not.toEqual(first[2]);
  cleanup();

  session(client, [], g.review.subjectPersonId);
  requestPartial();
  await screen.findByText(/Refund recorded/);
  expect(confirmMissingItem.mock.calls[3]).toEqual(first);
  expect(sessionStorage.length).toBe(0);
});

it('allows a correction after a local quantity error and a definitive remaining-quantity refusal', async () => {
  const confirmMissingItem = vi.fn().mockRejectedValueOnce(new ApiError(409, 'exceeds_remaining_quantity'))
    .mockResolvedValue(f.receipt);
  session({ orderCases, confirmMissingItem });
  requestPartial('5');
  await screen.findByRole('alert');
  expect(confirmMissingItem).not.toHaveBeenCalled();
  expect(sessionStorage.length).toBe(0);
  enter('Missing quantity', '3');
  fireEvent.click(screen.getByLabelText(/I confirm/));
  click('Request refund');
  await screen.findByText(/exceeds the remaining units/);
  expect(sessionStorage.length).toBe(0);
  enter('Missing quantity', '1');
  fireEvent.click(screen.getByLabelText(/I confirm/));
  click('Request refund');
  await screen.findByText(/Refund recorded/);
  const [refused, corrected] = confirmMissingItem.mock.calls;
  expect(refused[1].quantity).toBe(3);
  expect(corrected[1].quantity).toBe(1);
  expect(corrected[1].eventId).not.toBe(refused[1].eventId);
  expect(corrected[2]).not.toEqual(refused[2]);
});
