import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { jobHandlers } from '../../../src/jobs/registry';
import { handoffCodeFor } from '../../../src/modules/handoff/code';
import { handleCaseDeadline } from '../../../src/modules/operations/cases/deadlines';
import { caseRoutes } from '../../../src/modules/operations/cases/routes';
import { routeModules } from '../../../src/routes';
import { api, drain, getOrderAs, placeConfirmedOrder, setupPayment, type Sandbox } from '../../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../../src/sandbox/seed';
import { freshWorld } from '../../helpers/sandbox';

const { people: P, markets: M } = SANDBOX_IDS;
const hour = 3_600_000;
const evidence = [{ kind: 'photo', reference: 'private-synthetic-photo' }];
const reason = 'Reviewed order and packing records';
const decision = { type: 'decide', outcome: 'maker_debit', amountMinor: 1200,
  corroboration: { kind: 'record', reference: 'packing-record' }, reason };

// Run the same Fastify plugin and lease handler before and after central registration.
const addRoute = !routeModules.includes(caseRoutes);
const addHandler = !jobHandlers['case.deadline'];
beforeAll(() => {
  if (addRoute) routeModules.push(caseRoutes);
  if (addHandler) jobHandlers['case.deadline'] = handleCaseDeadline;
});
afterAll(() => {
  if (addRoute) routeModules.splice(routeModules.indexOf(caseRoutes), 1);
  if (addHandler) delete jobHandlers['case.deadline'];
});

describe('Plan 04 casework', () => {
  let sb: Sandbox;
  let order: string;
  let line: string;
  const rows = async (query: string, args: unknown[] = []) => (await sb.deps.pool.query(query, args)).rows;
  const open = (issue = 'missing_item', extra = {}, actor: string = P.buyer1, key?: string) =>
    api(sb, actor, 'POST', `/v1/orders/${order}/cases`, {
      issue, lineIds: [line], statement: 'Synthetic private buyer report', evidence, ...extra,
    }, { idempotencyKey: key });
  const read = (id: string, actor: string = P.buyer1) => api(sb, actor, 'GET', `/v1/cases/${id}`);
  const act = (id: string, actor: string, expectedVersion: number, input: object, key?: string) =>
    api(sb, actor, 'POST', `/v1/cases/${id}/actions`, { expectedVersion, ...input }, { idempotencyKey: key });
  const inbox = (actor: string, market = M.pilot as string) => api(sb, actor, 'GET', `/v1/ops/cases?marketId=${market}`);
  const missing = () => api(sb, P.makerA, 'POST', `/v1/orders/${order}/missing-items`, { lineId: line });

  beforeEach(async () => {
    ({ sb } = await freshWorld());
    await setupPayment(sb, P.buyer1);
    order = await placeConfirmedOrder(sb, P.buyer1, { makerId: C.makers.a, makerPersonId: P.makerA,
      listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 });
    line = (await getOrderAs(sb, P.buyer1, order)).body.items[0].lineId;
  });
  afterEach(async () => { await sb?.app.close(); });

  async function handoff() {
    const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, order);
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${order}/handoffs/code`, { code })).status).toBe(200);
    return sb.clock.now().getTime();
  }

  it.each([['missing_item', 2], ['opening', 12], ['safety', 72], ['visible_defect', 24]] as const)(
    'uses the recorded handoff and a half-open %s window, with no verdict on expiry', async (issue, hours) => {
      const start = await handoff();
      sb.clock.advance(hours * hour - 1);
      const before = await open(issue);
      expect(before).toMatchObject({ status: 201, body: { version: 1, late: false } });
      sb.clock.advance(1);
      const at = await open(issue);
      expect(at).toMatchObject({ status: 201, body: { late: true, status: issue === 'safety' ? 'escalated' : 'open' } });
      const detail = await read(at.body.caseId);
      expect(detail.body).toMatchObject({ orderId: order, lineIds: [line], policyVersion: 'support-v1',
        decision: null, deadlines: { intake: new Date(start + hours * hour).toISOString() } });
      expect(await rows('SELECT id FROM refund_reservations')).toHaveLength(0);
    });

  it('prevents impersonation, unrelated lines, scope errors, mutation and leakage of evidence', async () => {
    expect((await open()).status).toBe(409);
    await handoff();
    expect((await open(undefined, {}, P.buyer2)).status).toBe(404);
    expect((await open(undefined, { lineIds: [randomUUID()] })).status).toBe(422);
    expect((await open(undefined, { lineIds: [line, line] })).status).toBe(422);
    expect((await open(undefined, { reportedAt: '2026-01-01' })).status).toBe(422);
    const key = randomUUID();
    const [a, b] = await Promise.all([open(undefined, {}, P.buyer1, key), open(undefined, {}, P.buyer1, key)]);
    const id = a.body.caseId;
    expect(a.body).toEqual(b.body);
    expect((await open('opening', {}, P.buyer1, key)).status).toBe(409);
    expect((await read(id, P.buyer2)).status).toBe(404);
    expect((await read(id, P.makerB)).status).toBe(404);
    expect((await inbox(P.support, M.london)).status).toBe(403);
    expect((await inbox(P.support)).body.cases).toMatchObject([{ caseId: id, orderId: order }]);
    expect((await api(sb, P.makerA, 'GET', `/v1/orders/${order}/cases`)).body.cases).toHaveLength(1);
    const reply = { type: 'statement', statement: 'Private maker reply', evidence: [{ kind: 'message', reference: 'private-message' }] };
    expect((await act(id, P.makerB, 1, reply)).status).toBe(404);
    expect((await act(id, P.makerA, 1, reply)).status).toBe(200);
    expect(JSON.stringify((await read(id)).body)).not.toContain('Private maker reply');
    expect(JSON.stringify((await read(id, P.makerA)).body)).not.toContain('private-synthetic-photo');
    expect((await read(id, P.support)).body.events).toMatchObject([
      { role: 'customer', details: { evidence } }, { role: 'maker', details: { statement: reply.statement } },
    ]);
    expect(JSON.stringify(await rows("SELECT payload FROM notifications WHERE kind LIKE 'case.%'"))).not.toContain('private');
    await expect(rows('UPDATE support_case_events SET version = 2 WHERE case_id = $1', [id])).rejects.toThrow(/append-only/);
    await expect(rows('DELETE FROM support_cases WHERE id = $1', [id])).rejects.toThrow(/append-only/);
  });

  it('escalates late safety immediately to COMP, records scope and keeps incident details private', async () => {
    await handoff();
    sb.clock.advance(76 * hour);
    const { caseId: id } = (await open('safety')).body;
    expect(await rows("SELECT recipient_id FROM notifications WHERE kind = 'case.safety'")).toEqual([{ recipient_id: P.founderB }]);
    expect((await read(id, P.support)).status).toBe(404);
    const assessment = { type: 'assess_safety', scope: 'item', reason, communication: 'Contacted affected buyers in the sandbox' };
    expect((await act(id, P.founderA, 1, assessment)).status).toBe(403);
    expect((await act(id, P.founderB, 1, assessment)).status).toBe(200);
    expect((await read(id, P.founderB)).body.events[1].details).toMatchObject({
      ...assessment, affectedOrders: [{ orderId: order, status: 'completed' }],
    });
    expect(JSON.stringify((await read(id)).body)).not.toContain(assessment.communication);
    expect((await act(id, P.founderB, 2, decision)).status).toBe(409);
    expect(await rows('SELECT id FROM refund_reservations')).toHaveLength(0);
  });

  it('keeps safety intake open without a handoff or current COMP coverage', async () => {
    await rows("UPDATE role_grants SET revoked_at=$1, revoked_by=$2, revoke_reason='Rotation' WHERE role='COMP'",
      [sb.clock.now(), P.founderA]);
    const result = await open('safety', {}, P.support);
    expect(result).toMatchObject({ status: 201, body: { status: 'escalated' } });
    expect((await inbox(P.founderA)).body.cases).toMatchObject([{ caseId: result.body.caseId, status: 'escalated' }]);
    expect(await rows("SELECT recipient_id FROM notifications WHERE kind = 'case.safety'")).toHaveLength(0);
    expect(await rows("SELECT recipient_id FROM notifications WHERE kind = 'case.coverage_required'")).toHaveLength(2);
  });

  it('sends fenced reminders, never judges from evidence, taste or unanswered deadlines', async () => {
    await handoff();
    const id = (await open('taste', { timeSensitive: true })).body.caseId;
    sb.clock.advance(hour);
    await drain(sb);
    expect(await rows("SELECT recipient_id FROM notifications WHERE kind = 'case.maker_due'")).toEqual([{ recipient_id: P.makerA }]);
    sb.clock.advance(23 * hour);
    await drain(sb);
    expect((await read(id)).body).toMatchObject({ status: 'open', decision: null, overdue: ['maker', 'support'] });
    expect((await act(id, P.support, 1, decision)).status).toBe(409);
    expect(await rows('SELECT id FROM approval_requests')).toHaveLength(0);
    expect(await rows('SELECT id FROM refund_reservations')).toHaveLength(0);
  });

  it('serializes conflicting acts, keeps the disputed amount pending and allows independent owed settlement', async () => {
    await handoff();
    const id = (await open()).body.caseId;
    expect((await act(id, P.support, 1, { ...decision, corroboration: evidence[0] })).status).toBe(422);
    const results = await Promise.all([act(id, P.founderB, 1, decision), act(id, P.founderB, 1, decision)]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    sb.clock.advance(24 * hour - 1);
    expect((await act(id, P.makerA, 2, { type: 'object', reason })).body.status).toBe('under_review');
    sb.clock.advance(2 * hour);
    await drain(sb);
    expect((await act(id, P.makerA, 3, { type: 'accept' })).status).toBe(409);
    expect((await read(id)).body).toMatchObject({ status: 'under_review', pendingMinor: 1200, automationAllowed: false });
    expect((await missing()).status).toBe(200);
    await drain(sb);
    expect(await rows('SELECT status FROM refunds')).toEqual([{ status: 'settled' }]);
    expect((await act(id, P.founderB, 3, { type: 'review', outcome: 'reverse', reason })).status).toBe(403);
    expect((await act(id, P.founderA, 3, { type: 'review', outcome: 'uphold', reason })).status).toBe(409);
    expect((await act(id, P.founderA, 3, { type: 'review', outcome: 'reverse', reason })).body.status).toBe('reversed');
    expect((await read(id)).body).toMatchObject({ pendingMinor: 0, decision: { amountMinor: 1200 }, status: 'reversed' });
    expect(await rows('SELECT id FROM refunds')).toHaveLength(1);
  });

  it('distinguishes early maker acceptance from expiry and never treats either as an execution', async () => {
    await handoff();
    const id = (await open()).body.caseId;
    expect((await act(id, P.support, 1, decision)).body.status).toBe('awaiting_maker');
    expect((await act(id, P.buyer1, 2, { type: 'accept' })).status).toBe(403);
    expect((await act(id, P.makerA, 2, { type: 'accept' })).body.status).toBe('awaiting_execution');
    expect((await act(id, P.support, 3, { type: 'close', reason })).status).toBe(409);
    expect(await rows('SELECT id FROM refund_reservations')).toHaveLength(0);
  });

  it('treats the exact objection deadline as closed while leaving an in-system appeal open', async () => {
    await handoff();
    const id = (await open()).body.caseId;
    await act(id, P.support, 1, decision);
    sb.clock.advance(24 * hour);
    expect((await act(id, P.makerA, 2, { type: 'object', reason })).status).toBe(409);
    expect((await read(id)).body).toMatchObject({ status: 'awaiting_maker', overdue: ['objection'], automationAllowed: false });
    expect((await act(id, P.makerA, 2, { type: 'appeal', reason })).body.status).toBe('under_review');
    expect(await rows('SELECT id FROM refunds')).toHaveLength(0);
  });

  it('requires the other founder and a current grant, including on replay, and counts local business days', async () => {
    await handoff();
    const id = (await open()).body.caseId;
    const key = randomUUID();
    const deny = { type: 'decide', outcome: 'no_remedy', reason };
    expect((await act(id, P.founderB, 1, deny, key)).status).toBe(200);
    sb.clock.set('2026-12-11T21:15:00.000Z'); // Friday
    expect((await act(id, P.buyer1, 2, { type: 'appeal', reason })).body.status).toBe('under_review');
    expect((await read(id)).body.deadlines.appeal).toBe('2026-12-15T21:15:00.000Z');
    const reverse = { type: 'review', outcome: 'reverse', reason };
    expect((await act(id, P.founderB, 3, reverse)).status).toBe(403);
    await rows("UPDATE role_grants SET revoked_at=$1, revoked_by=$2, revoke_reason='Rotation' WHERE role IN ('OWN','LEAD')",
      [sb.clock.now(), P.founderA]);
    expect((await act(id, P.founderA, 3, reverse)).status).toBe(403);
    expect([403, 404]).toContain((await act(id, P.founderB, 1, deny, key)).status);
    expect((await read(id)).body.status).toBe('under_review');
  });

  it('uses the aggregate tier and keeps joint reconsideration blocked until both founders agree', async () => {
    await handoff();
    const credit = await api(sb, P.support, 'POST', '/v1/ops/approvals/goodwill-credits',
      { orderId: order, amountMinor: 7000, reason });
    expect(credit.status).toBe(201);
    const id = (await open()).body.caseId;
    expect((await act(id, P.support, 1, decision)).status).toBe(403);
    expect((await act(id, P.founderB, 1, decision)).body.status).toBe('awaiting_finance');
    expect((await act(id, P.founderA, 2, { type: 'finance_review', reason })).body.status).toBe('awaiting_maker');
    expect((await act(id, P.makerA, 3, { type: 'object', reason })).status).toBe(200);
    expect((await read(id)).body.reviewMode).toBe('joint_reconsideration');
    const reverse = { type: 'review', outcome: 'reverse', reason };
    expect((await act(id, P.founderA, 4, reverse)).body.status).toBe('under_review');
    expect((await act(id, P.founderA, 5, reverse)).status).toBe(409);
    expect((await act(id, P.founderB, 5, { ...reverse, outcome: 'uphold' })).body.status).toBe('under_review');
    expect((await read(id)).body.pendingMinor).toBe(1200);
    expect((await act(id, P.founderB, 6, reverse)).body.status).toBe('reversed');
    expect(await rows('SELECT id FROM refunds')).toHaveLength(0);
  });

  it('requires a fresh independent release after expiry and bars release during review', async () => {
    await handoff();
    const id = (await open()).body.caseId;
    await act(id, P.support, 1, decision);
    const release = { type: 'release', reason };
    expect((await act(id, P.founderA, 2, release)).status).toBe(409);
    sb.clock.advance(24 * hour);
    expect((await act(id, P.support, 2, release)).status).toBe(403);
    expect((await act(id, P.founderA, 2, release)).body.status).toBe('awaiting_execution');
    expect((await act(id, P.buyer1, 3, { type: 'appeal', reason })).body.status).toBe('under_review');
    expect((await act(id, P.founderA, 4, release)).status).toBe(409);
    expect(await rows('SELECT id FROM refunds')).toHaveLength(0);
  });

  it('remembers prior founder involvement when material evidence reopens the case', async () => {
    await handoff();
    const id = (await open()).body.caseId;
    await act(id, P.founderB, 1, { type: 'decide', outcome: 'no_remedy', reason });
    await act(id, P.buyer1, 2, { type: 'appeal', reason });
    expect((await act(id, P.founderA, 3, { type: 'review', outcome: 'uphold', reason })).body.status).toBe('decided');
    expect((await act(id, P.support, 4, { type: 'reopen', evidence, reason })).status).toBe(409);
    expect((await act(id, P.support, 4, { type: 'reopen', evidence: [{ kind: 'record', reference: 'new' }], reason })).status).toBe(200);
    expect((await read(id)).body.reviewMode).toBe('joint_reconsideration');
    expect((await act(id, P.founderB, 5, { type: 'review', outcome: 'reverse', reason })).body.status).toBe('under_review');
  });

  it('stops stale finance approvals and allows a supervisor to withdraw unsigned terms for new approval', async () => {
    await handoff();
    const id = (await open()).body.caseId;
    const credit = (amountMinor: number) => api(sb, P.support, 'POST', '/v1/ops/approvals/goodwill-credits',
      { orderId: order, amountMinor, reason });
    expect((await credit(7000)).status).toBe(201);
    expect((await act(id, P.founderA, 1, decision)).body.status).toBe('awaiting_finance');
    expect((await act(id, P.founderA, 2, { type: 'finance_review', reason })).status).toBe(403);
    expect((await act(id, P.founderB, 2, { type: 'withdraw', reason })).body.status).toBe('open');
    expect((await act(id, P.founderB, 3, decision)).body.status).toBe('awaiting_finance');
    expect((await credit(100)).status).toBe(201);
    expect((await act(id, P.founderA, 4, { type: 'finance_review', reason })).status).toBe(409);
    expect((await read(id)).body).toMatchObject({ status: 'awaiting_finance', pendingMinor: 1200 });
  });

  describe('review continuity', () => {
    const uphold = { type: 'review', outcome: 'uphold', reason };
    const reverse = { type: 'review', outcome: 'reverse', reason };
    const appeal = { type: 'appeal', reason };
    const reopen = { type: 'reopen', reason, evidence: [{ kind: 'record', reference: 'new-inspection' }] };

    async function appealAfterRelease(proposer: string = P.support) {
      await handoff();
      const id = (await open()).body.caseId;
      expect((await act(id, proposer, 1, decision)).body.status).toBe('awaiting_maker');
      sb.clock.advance(24 * hour);
      expect((await act(id, P.founderA, 2, { type: 'release', reason })).body.status).toBe('awaiting_execution');
      expect((await act(id, P.buyer1, 3, appeal)).body.status).toBe('under_review');
      return id;
    }

    describe('named founder review', () => {
      beforeEach(async () => {
        await rows("INSERT INTO role_grants (person_id, role, granted_at) VALUES ($1, 'OWN', $2)", [P.support, sb.clock.now()]);
      });

      const revokeOwner = (id: string) => rows(
        "UPDATE role_grants SET revoked_at=$1, revoked_by=$2, revoke_reason='Rotation' WHERE person_id=$3 AND role='OWN'",
        [sb.clock.now(), P.founderB, id]);
      const recipients = (kind: string) => rows('SELECT recipient_id FROM notifications WHERE kind=$1', ['case.' + kind]);

      async function founderDecision() {
        await handoff();
        const id = (await open()).body.caseId;
        expect((await act(id, P.founderB, 1, { type: 'decide', outcome: 'no_remedy', reason })).status).toBe(200);
        return id;
      }

      it('denies an added Owner, directs the appeal to the other founder and rechecks replay authority', async () => {
        const id = await founderDecision();
        expect((await act(id, P.buyer1, 2, appeal)).body.status).toBe('under_review');
        expect((await act(id, P.support, 3, uphold)).status).toBe(403);
        expect((await act(id, P.founderB, 3, uphold)).status).toBe(403);
        expect(await recipients('under_review')).toEqual([{ recipient_id: P.founderA }]);
        sb.clock.set((await read(id)).body.deadlines.appeal);
        await drain(sb);
        expect(await recipients('appeal_due')).toEqual([{ recipient_id: P.founderA }]);
        const key = randomUUID();
        expect((await act(id, P.founderA, 3, uphold, key)).body.status).toBe('decided');
        await revokeOwner(P.founderA);
        expect((await act(id, P.founderA, 3, uphold, key)).status).toBe(403);
        expect(await rows("SELECT actor_id FROM support_case_events WHERE action='review'")).toEqual([{ actor_id: P.founderA }]);
      });

      it('keeps coverage exhausted after revocation even with another active Owner', async () => {
        const id = await founderDecision();
        await revokeOwner(P.founderA);
        expect((await act(id, P.buyer1, 2, appeal)).body.status).toBe('under_review');
        expect(await recipients('under_review')).toEqual([]);
        expect(await recipients('coverage_required')).toEqual([{ recipient_id: P.founderB }]);
        expect((await act(id, P.founderA, 3, uphold)).status).toBe(403);
        expect((await act(id, P.founderB, 3, uphold)).status).toBe(403);
        await revokeOwner(P.founderB);
        sb.clock.set((await read(id)).body.deadlines.appeal);
        await drain(sb);
        expect(await recipients('appeal_due')).toEqual([]);
        expect(await recipients('coverage_required')).toEqual([{ recipient_id: P.founderB }]);
        expect((await read(id)).body).toMatchObject({ status: 'under_review', version: 3, overdue: ['appeal'] });
      });

      it('counts only the two founders for reconsideration and requires both votes to remain current', async () => {
        const id = await appealAfterRelease(P.support);
        expect((await read(id)).body.reviewMode).toBe('independent');
        const [{ state }] = await rows('SELECT state FROM support_case_events WHERE case_id=$1 AND version=4', [id]);
        expect(state.decision).toMatchObject({ signers: [{ personId: P.support, founder: false }],
          release: { personId: P.founderA, founder: true } });
        expect(await recipients('under_review')).toEqual([{ recipient_id: P.founderB }]);
        expect((await act(id, P.founderB, 4, uphold)).body.status).toBe('awaiting_execution');
        expect((await act(id, P.buyer1, 5, appeal)).body.status).toBe('under_review');
        expect((await read(id)).body.reviewMode).toBe('joint_reconsideration');
        expect(await recipients('under_review')).not.toContainEqual({ recipient_id: P.support });
        expect((await act(id, P.support, 6, reverse)).status).toBe(403);
        expect((await act(id, P.founderA, 6, reverse)).body.status).toBe('under_review');
        await revokeOwner(P.founderA);
        expect(await act(id, P.founderB, 7, reverse)).toMatchObject({ status: 409, body: { error: { code: 'case_authority_changed' } } });
        expect((await read(id)).body).toMatchObject({ status: 'under_review', version: 7, pendingMinor: 1200 });
      });
    });

    it('bars the Finance releaser from independent review and restores the verified release after appeal', async () => {
      const id = await appealAfterRelease();
      expect((await act(id, P.founderA, 4, uphold)).status).toBe(403);
      expect(await rows("SELECT recipient_id FROM notifications WHERE kind = 'case.under_review'")).toEqual([
        { recipient_id: P.founderB },
      ]);
      expect((await act(id, P.founderB, 4, uphold)).body.status).toBe('awaiting_execution');
      expect((await act(id, P.founderA, 5, { type: 'release', reason })).status).toBe(409);
      expect((await read(id)).body.pendingMinor).toBe(1200);
      expect(await rows("SELECT role, actor_id FROM support_case_events WHERE action='release'")).toEqual([
        { role: 'FIN', actor_id: P.founderA },
      ]);
      expect(await rows('SELECT id FROM refunds')).toHaveLength(0);
    });

    it('counts a founder release alongside the other founder decision for joint reconsideration', async () => {
      const id = await appealAfterRelease(P.founderB);
      expect((await read(id)).body.reviewMode).toBe('joint_reconsideration');
      expect((await act(id, P.founderA, 4, uphold)).body.status).toBe('under_review');
      expect((await act(id, P.founderB, 5, uphold)).body.status).toBe('awaiting_execution');
    });

    it('rejects reinstatement after the original Finance grant is revoked', async () => {
      const id = await appealAfterRelease();
      await rows("UPDATE role_grants SET revoked_at=$1, revoked_by=$2, revoke_reason='Rotation' WHERE role='FIN'",
        [sb.clock.now(), P.founderB]);
      expect(await act(id, P.founderB, 4, uphold)).toMatchObject({ status: 409, body: { error: { code: 'case_authority_changed' } } });
      expect((await read(id)).body.status).toBe('under_review');
      expect((await act(id, P.founderB, 4, reverse)).body.status).toBe('reversed');
    });

    it('rechecks the aggregate for a previously released decision before reinstatement', async () => {
      const id = await appealAfterRelease();
      expect((await api(sb, P.support, 'POST', '/v1/ops/approvals/goodwill-credits',
        { orderId: order, amountMinor: 500, reason })).status).toBe(201);
      expect(await act(id, P.founderB, 4, uphold)).toMatchObject({ status: 409, body: { error: { code: 'case_terms_changed' } } });
      expect((await read(id)).body.status).toBe('under_review');
    });

    it.each([false, true])('reopens an overturned decision on new evidence, closed=%s', async closed => {
      await handoff();
      const id = (await open()).body.caseId;
      await act(id, P.founderB, 1, { type: 'decide', outcome: 'no_remedy', reason });
      await act(id, P.buyer1, 2, appeal);
      expect((await act(id, P.founderA, 3, reverse)).body.status).toBe('reversed');
      if (closed) expect((await act(id, P.support, 4, { type: 'close', reason })).body.status).toBe('closed');
      const version = closed ? 5 : 4;
      expect((await act(id, P.support, version, { ...reopen, evidence })).status).toBe(409);
      expect((await act(id, P.support, version, reopen)).body.status).toBe('under_review');
      expect((await read(id)).body).toMatchObject({ reviewMode: 'joint_reconsideration', decision: { reversed: true } });
      expect((await act(id, P.founderA, version + 1, uphold)).body.status).toBe('under_review');
      expect((await act(id, P.founderB, version + 2, uphold)).body.status).toBe('decided');
      const detail = (await read(id)).body;
      expect(detail.decision).toMatchObject({ outcome: 'no_remedy', reversed: false });
      expect(detail.events[3]).toMatchObject({ action: 'review', outcome: 'reverse' });
      expect(detail.events.filter((e: { action: string }) => e.action === 'decide')).toHaveLength(1);
      expect((await act(id, P.support, version + 3, reopen)).status).toBe(409);
      expect(await rows('SELECT id FROM refunds')).toHaveLength(0);
    });

    it('permits an appeal of a reversal while preserving the original debit and its release history', async () => {
      const id = await appealAfterRelease();
      expect((await act(id, P.founderB, 4, reverse)).body.status).toBe('reversed');
      expect((await act(id, P.buyer1, 5, appeal)).body.status).toBe('under_review');
      expect((await read(id)).body.pendingMinor).toBe(0);
      expect((await act(id, P.founderA, 6, uphold)).body.status).toBe('under_review');
      expect((await act(id, P.founderB, 7, uphold)).body.status).toBe('awaiting_execution');
      expect((await read(id)).body).toMatchObject({ pendingMinor: 1200, decision: { reversed: false } });
      expect(await rows('SELECT id FROM refund_reservations')).toHaveLength(0);
    });

    it('reopens on a failed payment after reversal and retains the one existing obligation', async () => {
      await handoff();
      const id = (await open()).body.caseId;
      sb.fake.scriptRefunds('fail');
      const owedRemedyId = (await missing()).body.owedRemedyId;
      await act(id, P.founderB, 1, { type: 'decide', outcome: 'owed', owedRemedyId, reason });
      await act(id, P.buyer1, 2, appeal);
      expect((await act(id, P.founderA, 3, reverse)).body.status).toBe('reversed');
      await drain(sb);
      expect((await act(id, P.support, 4, { type: 'reopen', reason })).body.status).toBe('under_review');
      expect((await read(id)).body.decision).toMatchObject({ owedRemedyId, settlement: 'failed', reversed: true });
      expect((await act(id, P.founderA, 5, uphold)).body.status).toBe('under_review');
      expect((await act(id, P.founderB, 6, uphold)).body.status).toBe('verifying');
      expect((await act(id, P.support, 7, { type: 'close', reason })).status).toBe(409);
      expect(await rows('SELECT id FROM refund_reservations')).toHaveLength(1);
      expect(await rows('SELECT status FROM refunds')).toEqual([{ status: 'failed' }]);
    });
  });

  it('verifies an existing scoped remedy before closure, then reopens on new evidence without another remedy', async () => {
    await handoff();
    const id = (await open()).body.caseId;
    const owed = (await missing()).body.owedRemedyId;
    const link = { type: 'decide', outcome: 'owed', owedRemedyId: owed, reason };
    expect((await act(id, P.support, 1, { ...link, owedRemedyId: randomUUID() })).status).toBe(409);
    expect((await act(id, P.support, 1, link)).body.status).toBe('verifying');
    expect((await act(id, P.support, 2, { type: 'close', reason })).status).toBe(409);
    await drain(sb);
    expect((await act(id, P.support, 2, { type: 'close', reason })).body.status).toBe('closed');
    expect((await read(id)).body.decision).toMatchObject({ owedRemedyId: owed, amountMinor: 2120, settlement: 'settled' });
    const reopen = { type: 'reopen', reason, evidence: [{ kind: 'record', reference: 'new-inspection' }] };
    expect((await act(id, P.support, 3, reopen)).body.status).toBe('under_review');
    expect((await act(id, P.support, 4, decision)).status).toBe(409);
    expect(await rows('SELECT id FROM refund_reservations')).toHaveLength(1);
  });
});
