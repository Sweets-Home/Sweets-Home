import { describe, expect, it, vi } from 'vitest';
import {
  CaseAction, CaseDetails, CaseIntake, GovernanceProposal, GovernanceReview, MissingItemClaim,
  MissingItemReceipt, SuspensionNotice, createApiClient, fixtureCase, fixtureGovernance, fixtureMissingItem,
} from '../src';

const call = { idempotencyKey: 'synthetic-command-1' };
const other = '00000000-0000-4000-8000-000000000999';
const api = 'https://api.example.test';
function harness(token: string | null = 'synthetic-test') {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const client = createApiClient({ baseUrl: api, getToken: () => token, fetchImpl: fetch,
    newKey: () => { throw new Error('unexpected automatic key'); } });
  function reply(body: unknown, status = 200) { fetch.mockResolvedValueOnce(Response.json(body, { status })); }
  function sent() {
    return fetch.mock.calls.map(([url, init]) => ({
      url, method: init?.method, body: init?.body && JSON.parse(String(init.body)),
      key: new Headers(init?.headers).get('idempotency-key'), authorization: new Headers(init?.headers).get('authorization'),
    }));
  }
  return { client, fetch, reply, sent };
}
const post = (path: string, body: unknown) => ({
  url: api + path, method: 'POST', body, key: call.idempotencyKey, authorization: 'Bearer synthetic-test',
});
const get = (path: string) => ({
  url: api + path, method: 'GET', body: undefined, key: null, authorization: 'Bearer synthetic-test',
});

describe('case records and restricted views', () => {
  it('binds intake, order history, staff inbox and a versioned action to their paths', async () => {
    const { client, reply, sent } = harness();
    const { intake, opened, summary, action, acted, marketId } = fixtureCase();
    const { orderId, caseId } = summary;
    reply(opened, 201);
    expect(await client.openCase(orderId, intake, call)).toEqual(opened);
    reply({ cases: [summary] });
    expect(await client.orderCases(orderId)).toEqual({ cases: [summary] });
    reply({ cases: [summary] });
    expect(await client.ops.cases(marketId)).toEqual({ cases: [summary] });
    reply(acted);
    expect(await client.caseAction(caseId, action, call)).toEqual(acted);
    expect(sent()).toEqual([post(`/v1/orders/${orderId}/cases`, intake), get(`/v1/orders/${orderId}/cases`),
      get(`/v1/ops/cases?marketId=${marketId}`), post(`/v1/cases/${caseId}/actions`, action)]);
  });

  it('preserves only the audience-specific event fields, proposed debit and live objection deadline', async () => {
    const { client, reply } = harness();
    const { views, summary } = fixtureCase();
    for (const audience of ['customer', 'maker', 'finance', 'staff'] as const) {
      const detail = views[audience];
      expect(CaseDetails[audience].parse(detail)).toEqual(detail);
      reply(detail);
      expect(await client.caseDetails(summary.caseId, audience)).toEqual(detail);
    }
    for (const [audience, data] of [['maker', views.customer], ['customer', views.staff],
      ['finance', views.staff], ['customer', views.finance], ['staff', views.maker]] as const) {
      reply(data);
      await expect(client.caseDetails(summary.caseId, audience)).rejects.toMatchObject({ code: 'invalid_response' });
    }
    expect(CaseDetails.maker.safeParse({ ...views.maker, automationAllowed: true }).success).toBe(false);
    expect(CaseDetails.maker.safeParse({ ...views.maker, pendingMinor: 0 }).success).toBe(false);
    expect(CaseDetails.staff.safeParse({ ...views.staff, events: views.staff.events.slice(1) }).success).toBe(false);
  });

  it('validates safety scope, verified records, every action variant and immutable line references', () => {
    const { intake, summary, marketId } = fixtureCase();
    expect(CaseIntake.safeParse({ ...intake, lineIds: [...intake.lineIds, ...intake.lineIds] }).success).toBe(false);
    expect(CaseIntake.safeParse({ ...intake, evidence: [{ kind: 'photo', reference: 'https://example.test' }] }).success).toBe(false);
    const reason = { expectedVersion: 2, reason: 'Reviewed packing evidence' };
    const batch = { ...reason, type: 'assess_safety', scope: 'batch', communication: 'Do not consume', batchRef: 'demo_batch' };
    expect(CaseAction.safeParse(batch).success).toBe(false);
    expect(CaseAction.safeParse({ ...reason, type: 'decide', outcome: 'maker_debit', amountMinor: 100,
      corroboration: { kind: 'photo', reference: 'photo_a' } }).success).toBe(false);
    for (const body of [
      { type: 'statement', expectedVersion: 1, statement: 'Please check.' },
      { ...batch, affectedOrderIds: [summary.orderId] },
      { ...reason, type: 'assess_safety', scope: 'store', communication: 'Please stop orders' },
      { ...reason, type: 'decide', outcome: 'owed', owedRemedyId: other },
      { ...reason, type: 'decide', outcome: 'no_remedy' },
      { ...reason, type: 'decide', outcome: 'maker_debit', amountMinor: 100, corroboration: { kind: 'record', reference: 'demo' } },
      ...['finance_review','withdraw','release','object','appeal','close','reopen'].map(type => ({ ...reason, type })),
      { expectedVersion: 2, type: 'accept' }, { ...reason, type: 'review', outcome: 'reverse' },
    ]) expect(CaseAction.safeParse(body).success).toBe(true);
    expect(CaseAction.safeParse({ ...reason, type: 'finance_review', marketId }).success).toBe(false);
  });

  it('rejects a mismatched case, order or revision and preserves a stale-version conflict', async () => {
    const { client, reply } = harness();
    const { summary, views, action, acted } = fixtureCase();
    reply(views.maker);
    await expect(client.caseDetails(other, 'maker')).rejects.toMatchObject({ code: 'response_identity_mismatch' });
    reply({ cases: [summary] });
    await expect(client.orderCases(other)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
    reply({ ...acted, version: acted.version + 1 });
    await expect(client.caseAction(summary.caseId, action, call)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
    reply({ error: { code: 'stale_case', version: 6 } }, 409);
    await expect(client.caseAction(summary.caseId, action, call)).rejects.toMatchObject({
      status: 409, code: 'stale_case', details: { version: 6 },
    });
  });

  it('separates the owed amount from verified settlement and keeps reversals visible', () => {
    const { views } = fixtureCase();
    const { receipt } = fixtureMissingItem();
    const owed = { ...views.maker, status: 'verifying', pendingMinor: 0,
      deadlines: { ...views.maker.deadlines, objection: null },
      events: [views.maker.events[0], { ...views.maker.events[1], outcome: 'owed' }],
      decision: { outcome: 'owed', owedRemedyId: receipt.owedRemedyId, amountMinor: receipt.amountMinor,
        reversed: false, settlement: 'processing' } };
    expect(CaseDetails.maker.parse(owed)).toEqual(owed);
    expect(CaseDetails.maker.safeParse({ ...owed, decision: { ...owed.decision, settlement: undefined } }).success).toBe(false);
    const reversed = { ...owed, status: 'reversed', decision: { ...owed.decision, settlement: 'settled', reversed: true } };
    expect(CaseDetails.maker.parse(reversed)).toEqual(reversed);
    expect(CaseDetails.maker.safeParse({ ...views.maker, status: 'verifying' }).success).toBe(false);
  });
});

describe('founder governance and maker notices', () => {
  it('binds decisions to the reviewed hash and request and preserves founder evidence separately from notices', async () => {
    const { client, reply, sent } = harness();
    const { proposal, proposed, review, vote, voted } = fixtureGovernance();
    const id = review.requestId;
    reply(proposed, 201);
    expect(await client.ops.proposeGovernance(proposal, call)).toEqual(proposed);
    reply(review);
    expect(await client.ops.governance(id)).toEqual(review);
    reply(voted);
    expect(await client.ops.decideGovernance(id, vote, call)).toEqual(voted);
    expect(sent()).toEqual([post('/v1/ops/governance', proposal), get(`/v1/ops/governance/${id}`),
      post(`/v1/ops/governance/${id}/decisions`, vote)]);
    reply({ ...voted, termsHash: 'f'.repeat(64) });
    await expect(client.ops.decideGovernance(id, vote, call)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
    reply({ ...voted, requestId: other });
    await expect(client.ops.decideGovernance(id, vote, call)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
    reply({ error: { code: 'terms_changed' } }, 409);
    await expect(client.ops.decideGovernance(id, vote, call)).rejects.toMatchObject({ status: 409, code: 'terms_changed' });
    expect(GovernanceReview.safeParse({ ...review, subjectKey: 'platform_bank' }).success).toBe(false);
    expect(GovernanceReview.safeParse({ ...review, disagreement: true }).success).toBe(false);
  });

  it('constrains the five proposal shapes without accepting bank details or a market Owner', () => {
    const { proposal } = fixtureGovernance();
    const reason = 'Synthetic policy change';
    const grant = { action: 'grant', reason, personId: other, role: 'FIN', marketId: proposal.marketId, expiresAt: null };
    const limit = { action: 'refund_limit', reason, marketId: proposal.marketId, currency: 'USD', role: 'SUP', amountMinor: 0 };
    const bank = { action: 'platform_bank', reason, providerChangeRef: other };
    for (const data of [proposal, grant, { ...grant, action: 'revoke', grantId: other }, limit, bank]) {
      expect(GovernanceProposal.parse(data)).toEqual(data);
    }
    for (const data of [{ ...grant, role: 'OWN' }, { ...grant, action: 'revoke' }, { ...bank, account: 'unsupported' },
      { ...limit, amountMinor: 1.1 }, { ...proposal, responseDueAt: 'later' }]) {
      expect(GovernanceProposal.safeParse(data).success).toBe(false);
    }
  });

  it('keeps maker notices private and uses only canonical response and appeal paths', async () => {
    const { client, reply, sent } = harness();
    const { notice, review } = fixtureGovernance();
    const { requestId } = notice;
    const statement = { statement: 'Please review this information.' };
    reply(notice);
    expect(await client.suspension(requestId)).toEqual(notice);
    reply({ requestId, recorded: 'response' });
    expect(await client.respondToSuspension(requestId, statement, call)).toEqual({ requestId, recorded: 'response' });
    reply({ requestId, recorded: 'appeal' });
    expect(await client.appealSuspension(requestId, statement, call)).toEqual({ requestId, recorded: 'appeal' });
    const path = `/v1/makers/me/suspensions/${requestId}`;
    expect(sent()).toEqual([get(path), post(path + '/responses', statement), post(path + '/appeals', statement)]);
    expect(SuspensionNotice.safeParse({ ...notice, history: review.history }).success).toBe(false);
    expect(SuspensionNotice.safeParse({ ...notice, appealPath: 'https://example.test/appeals' }).success).toBe(false);
    expect(SuspensionNotice.safeParse({ ...notice, effect: 'unchanged' }).success).toBe(false);
    reply({ requestId, recorded: 'response' });
    await expect(client.appealSuspension(requestId, statement, call)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
  });

  it('validates a two-founder suspension, joint reconsideration and the effect of lifting a restriction', async () => {
    const { client, reply } = harness();
    const { review, vote, notice } = fixtureGovernance();
    const second = { ...review.votes[0], actorId: other, grantId: review.requestId,
      at: '2026-12-07T16:00:00.000Z', payload: { decision: vote.decision, reason: vote.reason } };
    const execution = { kind: 'execution', phase: review.phase, termsHash: vote.termsHash, actorId: null, grantId: null,
      grantExpiresAt: null, at: second.at, payload: { status: 'suspended', appealBy: notice.appealBy } };
    const current = { requestId: review.requestId, terms: review.terms, status: notice.status };
    const decided = { ...review, current, status: notice.status, appealBy: notice.appealBy,
      votes: [...review.votes, second], history: [...review.history, second, execution] };
    expect(GovernanceReview.parse(decided)).toEqual(decided);
    expect(GovernanceReview.safeParse({ ...decided, votes: [...review.votes, review.votes[0]] }).success).toBe(false);
    expect(GovernanceReview.safeParse({ ...decided, history: [...review.history, second, { ...execution, termsHash: 'e'.repeat(64) }] }).success).toBe(false);
    const phase = 'joint_reconsideration';
    const appeal = 'Please reconsider the new information.';
    const appealed = { ...decided, phase, status: 'pending', votes: [], termsHash: 'c'.repeat(64), appeal,
      history: [...decided.history, { ...execution, actorId: review.subjectPersonId, phase, kind: 'appeal', payload: { statement: appeal } }] };
    expect(GovernanceReview.parse(appealed)).toEqual(appealed);
    const lifted = { ...notice, phase, appeal, effect: 'unchanged', status: 'lifted' };
    expect(SuspensionNotice.parse(lifted)).toEqual(lifted);
    reply({ requestId: notice.requestId, phase, status: 'upheld', disagreement: false,
      appealBy: notice.appealBy, termsHash: appealed.termsHash });
    await expect(client.ops.decideGovernance(notice.requestId,
      { ...vote, termsHash: appealed.termsHash, decision: 'lift' }, call)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
  });
});

describe('maker missing-item contracts and command safeguards', () => {
  it('keeps the partial event ID and explicit retry key stable after a lost reply and accepts legacy whole-line receipts', async () => {
    const { client, fetch, reply, sent } = harness();
    const { orderId, partial, receipt, whole, wholeReceipt } = fixtureMissingItem();
    fetch.mockRejectedValueOnce(new Error('lost reply'));
    await expect(client.confirmMissingItem(orderId, partial, call)).rejects.toMatchObject({ status: 0, code: 'network_error' });
    reply(receipt);
    expect(await client.confirmMissingItem(orderId, partial, call)).toEqual(receipt);
    const request = post(`/v1/orders/${orderId}/missing-items`, partial);
    expect(sent()).toEqual([request, request]);
    reply(wholeReceipt);
    expect(await client.confirmMissingItem(orderId, whole, call)).toEqual(wholeReceipt);
    expect(receipt.amountMinor).toBe(1120);
    reply(wholeReceipt);
    await expect(client.confirmMissingItem(orderId, partial, call)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
    reply(receipt);
    await expect(client.confirmMissingItem(orderId, { ...partial, quantity: 2 }, call))
      .rejects.toMatchObject({ code: 'response_identity_mismatch' });
    reply({ error: { code: 'exceeds_remaining_quantity', remainingQuantity: 2 } }, 409);
    await expect(client.confirmMissingItem(orderId, partial, call)).rejects.toMatchObject({
      status: 409, code: 'exceeds_remaining_quantity', details: { remainingQuantity: 2 },
    });
  });

  it('validates all money components and rejects mixed claim modes', () => {
    const { partial, receipt, whole } = fixtureMissingItem();
    for (const invalid of [{ ...whole, quantity: 1 }, { ...whole, eventId: other }, { ...partial, amountMinor: 1 },
      { ...partial, quantity: 0 }, { ...partial, quantity: 0.5 }]) expect(MissingItemClaim.safeParse(invalid).success).toBe(false);
    expect(MissingItemReceipt.safeParse({ ...receipt, amountMinor: 1121 }).success).toBe(false);
    expect(MissingItemReceipt.safeParse({ ...receipt, allocation: { ...receipt.allocation, commissionMinor: 1001 } }).success).toBe(false);
  });

  it('rejects missing authentication, malformed IDs, unsafe keys and invalid commands before dispatch', async () => {
    const { client, fetch } = harness();
    const { partial, orderId } = fixtureMissingItem();
    const { intake } = fixtureCase();
    const { proposal } = fixtureGovernance();
    for (const idempotencyKey of ['', 'short', ' xxxxxxxx', 'duplicate,key', 'line\nbreak', 'x'.repeat(201)]) {
      await expect(client.confirmMissingItem(orderId, partial, { idempotencyKey })).rejects.toMatchObject({ code: 'idempotency_key_required' });
      await expect(client.openCase(orderId, intake, { idempotencyKey })).rejects.toMatchObject({ code: 'idempotency_key_required' });
      await expect(client.ops.proposeGovernance(proposal, { idempotencyKey })).rejects.toMatchObject({ code: 'idempotency_key_required' });
    }
    await expect(client.openCase('../cases', intake, call)).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(client.caseAction(other, { type: 'accept', expectedVersion: 0 }, call)).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(client.ops.decideGovernance(other, { termsHash: 'bad', decision: 'reject', reason: 'Incorrect' }, call))
      .rejects.toMatchObject({ code: 'invalid_request' });
    expect(fetch).not.toHaveBeenCalled();
    const anonymous = harness(null);
    await expect(anonymous.client.orderCases(orderId)).rejects.toMatchObject({ status: 401 });
    expect(anonymous.fetch).not.toHaveBeenCalled();
  });
});
