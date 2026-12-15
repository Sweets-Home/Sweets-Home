import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApiClient, type CaseIntake, type GovernanceProposal } from '../../../../../packages/contracts/src/index';
import { jobHandlers } from '../../../src/jobs/registry';
import { handleCaseDeadline } from '../../../src/modules/operations/cases/deadlines';
import { enqueueJob, runDueJobs } from '../../../src/platform/jobs';
import { drain, tokenFor, type Sandbox } from '../../../src/sandbox/driver';
import { SANDBOX_IDS } from '../../../src/sandbox/seed';
import { freshWorld } from '../../helpers/sandbox';
import { prepare } from '../../payments/partial-refunds/fixture';

const { people: P, markets: M } = SANDBOX_IDS;
const call = () => ({ idempotencyKey: randomUUID() });
const reason = 'Checked the synthetic packing record';

// Use the public contract and the server's ordinary registries. No route or handler overrides.
async function client(sb: Sandbox, personId: string) {
  const token = await tokenFor(sb, personId);
  return createApiClient({
    baseUrl: 'https://cases.test',
    getToken: () => token,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      const { pathname, search } = new URL(request.url);
      const { method } = request;
      if (method !== 'POST' && method !== 'GET') throw new Error('Unexpected case request');
      const reply = await sb.app.inject({
        method, url: pathname + search, headers: Object.fromEntries(request.headers),
        payload: request.body ? await request.text() : undefined,
      });
      return new Response(reply.body, { status: reply.statusCode });
    },
  });
}

async function reportedOrder(sb: Sandbox) {
  const { orderId, lineId, complete } = await prepare(sb);
  await complete();
  const buyer = await client(sb, P.buyer1);
  const maker = await client(sb, P.makerA);
  const support = await client(sb, P.support);
  const intake: CaseIntake = { issue: 'missing_item', lineIds: [lineId], timeSensitive: true,
    statement: 'Synthetic buyer report', evidence: [{ kind: 'photo', reference: 'private_buyer_photo' }] };
  const open = () => buyer.openCase(orderId, intake, call());
  return { buyer, maker, support, orderId, lineId, open, caseId: (await open()).caseId };
}

describe('Plan 04 server and worker integration', () => {
  let sb: Sandbox;
  beforeEach(async () => { ({ sb } = await freshWorld()); });
  afterEach(async () => { await sb?.app.close(); });

  it('serves all five case routes with separate customer, maker, staff and Finance views', async () => {
    const { buyer, maker, support, orderId, caseId } = await reportedOrder(sb);
    const a = await client(sb, P.founderA);
    const b = await client(sb, P.founderB);
    const finance = await client(sb, P.buyer2);
    const agree = async (terms: GovernanceProposal) => {
      const { requestId, termsHash } = await a.ops.proposeGovernance(terms, call());
      const vote = { decision: 'approve' as const, termsHash, reason };
      expect((await a.ops.decideGovernance(requestId, vote, call())).status).toBe('pending');
      return b.ops.decideGovernance(requestId, vote, call());
    };
    const scope = { personId: P.buyer2, role: 'FIN' as const, marketId: M.pilot, expiresAt: null, reason };
    const reply = { type: 'statement', expectedVersion: 1, statement: 'Synthetic maker reply' } as const;
    const key = call();
    const receipt = await maker.caseAction(caseId, reply, key);
    expect(await maker.caseAction(caseId, reply, key)).toEqual(receipt);
    const debit = await support.caseAction(caseId, { type: 'decide', expectedVersion: receipt.version, reason,
      outcome: 'maker_debit', amountMinor: 1060, corroboration: { kind: 'record', reference: 'packing' } }, call());
    expect(debit.status).toBe('awaiting_maker');
    await expect(finance.caseDetails(caseId, 'finance')).rejects.toMatchObject({ status: 404 });
    const grant = await agree({ action: 'grant', ...scope });
    expect(grant.status).toBe('granted');
    expect((await buyer.orderCases(orderId)).cases).toMatchObject([{ caseId, pendingMinor: 1060 }]);
    expect((await finance.ops.cases(M.pilot)).cases).toMatchObject([{ caseId, orderId }]);
    await expect(finance.ops.cases(M.london)).rejects.toMatchObject({ status: 403 });
    const customerView = await buyer.caseDetails(caseId, 'customer');
    const makerView = await maker.caseDetails(caseId, 'maker');
    const staffView = await support.caseDetails(caseId, 'staff');
    const financeView = await finance.caseDetails(caseId, 'finance');
    expect(customerView.events[0].details).toMatchObject({ evidence: [{ reference: 'private_buyer_photo' }] });
    expect(customerView.events[1]).not.toHaveProperty('details');
    expect(makerView.events[0]).not.toHaveProperty('details');
    expect(makerView.events[1].details).toEqual({ ...reply, evidence: [] });
    expect(staffView.events.map(e => e.actorId)).toEqual([P.buyer1, P.makerA, P.support]);
    expect(financeView.decision).toMatchObject({ amountMinor: 1060, reason });
    expect(financeView.events.every(e => !e.details)).toBe(true);
    expect((await agree({ action: 'revoke', ...scope, grantId: grant.grantId! })).status).toBe('revoked');
    await expect(finance.caseDetails(caseId, 'finance')).rejects.toMatchObject({ status: 404 });
    await expect(finance.ops.cases(M.pilot)).rejects.toMatchObject({ status: 403 });

    const objection = await maker.caseAction(caseId, { type: 'object', expectedVersion: debit.version, reason }, call());
    const reversal = { type: 'review', expectedVersion: objection.version, outcome: 'reverse', reason } as const;
    await expect(support.caseAction(caseId, reversal, call())).rejects.toMatchObject({ status: 403 });
    expect((await a.caseAction(caseId, reversal, call())).status).toBe('reversed');
    expect(await buyer.caseDetails(caseId, 'customer')).toMatchObject({ pendingMinor: 0, status: 'reversed' });
    expect((await sb.deps.pool.query('SELECT id FROM refunds')).rows).toEqual([]);
  });

  it('verifies one real partial remedy through the client before closing the case', async () => {
    const { buyer, maker, support, orderId, caseId, lineId } = await reportedOrder(sb);
    const claim = { lineId, eventId: randomUUID(), quantity: 1 };
    const key = call();
    const owed = await maker.confirmMissingItem(orderId, claim, key);
    expect(owed.amountMinor).toBe(1120);
    expect(await maker.confirmMissingItem(orderId, claim, key)).toEqual(owed);
    const decision = await support.caseAction(caseId, { type: 'decide', expectedVersion: 1, outcome: 'owed',
      owedRemedyId: owed.owedRemedyId, reason }, call());
    const close = { type: 'close', expectedVersion: decision.version, reason } as const;
    expect((await buyer.caseDetails(caseId, 'customer')).status).toBe('verifying');
    await expect(support.caseAction(caseId, close, call())).rejects.toMatchObject({ status: 409 });
    await drain(sb);
    expect((await support.caseAction(caseId, close, call())).status).toBe('closed');
    expect((await maker.caseDetails(caseId, 'maker')).decision).toMatchObject({ settlement: 'settled', amountMinor: 1120 });
    expect((await sb.deps.pool.query('SELECT status FROM refunds')).rows).toEqual([{ status: 'settled' }]);
  });

  it('leases the registered deadline once, skips obsolete reminders and honors the restore fence', async () => {
    expect(jobHandlers['case.deadline']).toBe(handleCaseDeadline);
    const { buyer, maker, caseId, open } = await reportedOrder(sb);
    const answered = await open();
    await maker.caseAction(answered.caseId, { type: 'statement', expectedVersion: 1, statement: 'Already replied' }, call());
    const reminders = async () => (await sb.deps.pool.query(
      "SELECT recipient_id, payload FROM notifications WHERE kind='case.maker_due'")).rows;
    const jobs = async () => (await sb.deps.pool.query(
      "SELECT status, attempts FROM jobs WHERE kind='case.deadline' AND payload->>'target'='maker'")).rows;
    sb.clock.advance(3_600_000);
    const restored = { ...sb.deps, config: { ...sb.deps.config, RESTORE_FENCE: '1' as const } };
    await runDueJobs(restored, jobHandlers, { fenced: false });
    expect(await jobs()).toEqual(Array(2).fill({ status: 'ready', attempts: 0 }));
    expect(await reminders()).toEqual([]);
    await drain(sb, { fenced: true });
    expect(await jobs()).toEqual(Array(2).fill({ status: 'done', attempts: 1 }));
    expect(await drain(sb)).toBe(0);
    expect(await reminders()).toEqual([{ recipient_id: P.makerA, payload: { caseId } }]);
    expect(await buyer.caseDetails(caseId, 'customer')).toMatchObject({
      status: 'open', version: 1, decision: null, overdue: ['maker'], automationAllowed: false,
    });
  });

  it('leaves a due payout unclaimed under either the restore fence or the optional provider fence', async () => {
    const attemptId = randomUUID();
    const now = sb.clock.now();
    const operationKey = 'payout.send:' + attemptId;
    await enqueueJob(sb.deps.pool, { kind: 'payout.send', operationKey, payload: { attemptId }, dueAt: now, now });
    const restored = { ...sb.deps, config: { ...sb.deps.config, RESTORE_FENCE: '1' as const } };
    expect(await runDueJobs(restored, jobHandlers, { fenced: false })).toBe(0);
    expect(await runDueJobs(sb.deps, jobHandlers, { fenced: true })).toBe(0);
    expect((await sb.deps.pool.query(
      'SELECT status, attempts, lease_token FROM jobs WHERE operation_key=$1', [operationKey])).rows)
      .toEqual([{ status: 'ready', attempts: 0, lease_token: null }]);
  });
});
