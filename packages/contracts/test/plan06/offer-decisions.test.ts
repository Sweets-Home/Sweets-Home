import { describe, expect, it } from 'vitest';
import { createApiClient, Subscriptions as S, subscriptionFixtures as f } from '../../src';

const call = { idempotencyKey: 'offer-rejection-01' };
const pending = f.ownerCatalog.items[0];
const reject: S.Decision = { action: 'reject', reason: 'Correct the qualification dates' };
const path = '/v1/ops/subscription-offers';
const decisionPath = path + '/' + pending.offerId + '/decisions';

function transport(surface: 'web' | 'mobile', replies: unknown[], store = new Map<string, string>()) {
  const sent: { path: string; method: string; key: string | null; body: string | null }[] = [];
  const api = createApiClient({ baseUrl: 'https://sandbox.invalid', getToken: () => 'fixture',
    subscriptionRecovery: store,
    fetchImpl: async (url, init) => {
      const request = surface === 'web' ? new Request(url, init) : null;
      const headers = request?.headers ?? new Headers(init?.headers);
      const body = request ? await request.text() : init?.body as string | undefined;
      sent.push({ path: String(url).replace('https://sandbox.invalid', ''), method: request?.method ?? init!.method!,
        key: headers.get('idempotency-key'), body: body || null });
      const reply = await replies.shift();
      if (reply instanceof Error) throw reply;
      if (reply instanceof Response) return reply;
      const payload = JSON.stringify(reply);
      return request ? new Response(payload) : { ok: true, status: 200, json: async () => JSON.parse(payload) } as Response;
    } });
  return { api: api.subscriptions, sent };
}

describe('subscription offer decisions', () => {
  it('keeps rejection distinct from approval and closes the revision without exposing reasons', () => {
    expect(S.Decision.parse(reject)).toEqual(reject);
    expect(S.Catalog.parse(f.ownerCatalog).items[0].actions).toEqual(['approve', 'reject']);
    expect(S.Catalog.parse(f.rejectedCatalog).items).toEqual([{ ...pending, stage: 'rejected', approvedBy: null, actions: [] }]);
    expect(S.OfferReceipt.parse(f.rejection)).toEqual({ owner: f.approver, receipt: { ...f.approval.receipt, action: 'reject' } });
    expect(S.OfferReceipt.safeParse({ ...f.rejection, owner: f.admin }).success).toBe(false);
    for (const stage of ['approved', 'published', 'retired', 'rejected']) {
      expect(S.Offer.safeParse({ ...pending, stage, actions: ['reject'],
        approvedBy: stage === 'rejected' ? null : f.approver.actorId }).success).toBe(false);
    }
    for (const patch of [{ approvedBy: f.approver.actorId }, { actions: ['publish'] }, { reason: reject.reason }]) {
      expect(S.Offer.safeParse({ ...f.rejectedCatalog.items[0], ...patch }).success).toBe(false);
    }
  });

  it('does not offer rejection through the public helper when a draft has already been decided', () => {
    expect(S.canDecide(f.approver, pending, 'reject')).toBe(true);
    expect(S.canDecide(f.approver, { ...pending, stage: 'rejected' }, 'reject')).toBe(false);
    expect(S.canDecide(f.approver, { ...pending, approvedBy: f.approver.actorId }, 'reject')).toBe(false);
    expect(S.canDecide(f.approver, { ...pending, stage: 'approved', approvedBy: f.approver.actorId }, 'reject')).toBe(false);
  });

  it('only exposes current, unexpired actions for the distinct Owner of this exact scope', () => {
    const catalog = { ...f.ownerCatalog, items: [{ ...pending, actions: ['reject'] }] };
    const next = { ...pending, offerId: f.owner.makerId, version: pending.version + 1 };
    for (const patch of [{ owner: f.admin }, { owner: { ...f.approver, actorId: pending.authorId } },
      { owner: { ...f.approver, makerId: f.owner.makerId } }, { asOf: pending.terms.endsAt },
      { items: [...catalog.items, next] }, { items: [next, ...catalog.items] }]) {
      expect(S.Catalog.safeParse({ ...catalog, ...patch }).success).toBe(false);
    }
    expect(S.Catalog.parse({ ...catalog, items: [next, ...f.rejectedCatalog.items] }).items).toHaveLength(2);
  });
});

describe.each(['web', 'mobile'] as const)('%s offer decisions', surface => {
  it('sends the selected role and explicit scope even for the same person or a default', async () => {
    const targets: S.CatalogTarget[] = [f.approver, { ...f.approver, role: 'ADM' },
      { ...f.approver, marketId: null }, { ...f.approver, makerId: f.owner.makerId }];
    const { api, sent } = transport(surface, targets.map(owner => ({ ...f.catalog, owner })));
    for (const owner of targets) await api.offers(owner);
    expect(sent).toEqual(targets.map(({ role, marketId, makerId }) => ({
      path: path + '?role=' + role + '&marketId=' + marketId + '&makerId=' + makerId, method: 'GET', key: null, body: null,
    })));
  });

  it('rejects the displayed paid or targeted grant revision with just its references and reason', async () => {
    for (const makerId of [null, f.owner.makerId]) {
      const owner = { ...f.approver, makerId };
      const row = { ...pending, makerId, terms: makerId ? f.grantDraft.terms : pending.terms };
      const receipt = { ...f.rejection, owner };
      const { api, sent } = transport(surface, [{ ...f.ownerCatalog, owner, items: [row] }, receipt]);
      const list = await api.offers(owner);
      expect(await api.decide(owner, list.items[0], { ...reject, reason: ' ' + reject.reason + ' ' }, call)).toEqual(receipt);
      expect(sent).toHaveLength(2);
      expect(sent[1]).toMatchObject({ path: decisionPath, method: 'POST', key: call.idempotencyKey });
      expect(JSON.parse(sent[1].body!)).toEqual({ ...reject, offerRef: row.offerRef, marketId: owner.marketId,
        makerId, expectedVersion: row.version });
    }
  });

  it('blocks invalid reasons, self decisions, scope changes and closed or ineligible revisions locally', async () => {
    const { api, sent } = transport(surface, []);
    const deny = (owner: S.CatalogTarget, row: S.Offer, command: S.Decision) =>
      expect(api.decide(owner, row, command, call)).rejects.toMatchObject({ status: 422, code: 'invalid_request' });
    for (const reason of [undefined, '', '  \t', 'x'.repeat(501), 'bad\0reason'])
      await deny(f.approver, pending, { ...reject, reason } as S.Decision);
    for (const owner of [f.admin, { ...f.approver, actorId: pending.authorId }, { ...f.approver, makerId: f.owner.makerId },
      { ...f.approver, marketId: f.owner.actorId }]) await deny(owner, pending, reject);
    for (const row of [f.rejectedCatalog.items[0], { ...pending, actions: [] }, { ...pending, version: 0 },
      { ...pending, version: 2147483648 }]) await deny(f.approver, row, reject);
    expect(sent).toEqual([]);
  });

  it('discards receipts with another actor, scope, action, reference, version or private details', async () => {
    const receipt = f.rejection.receipt;
    for (const change of [{ owner: { ...f.approver, actorId: f.owner.actorId } },
      { owner: { ...f.approver, marketId: null } }, { owner: { ...f.approver, makerId: f.owner.makerId } },
      ...[{ action: 'approve' }, { offerRef: f.owner.actorId }, { offerId: f.owner.actorId },
        { version: 2 }, { reason: reject.reason }].map(patch => ({ receipt: { ...receipt, ...patch } }))]) {
      const { api } = transport(surface, [{ ...f.rejection, ...change }]);
      await expect(api.decide(f.approver, pending, reject, call)).rejects.toMatchObject({ status: 0, details: {} });
    }
  });

  it('keeps stale and denied decisions definitive and private', async () => {
    for (const [status, code] of [[403, 'distinct_owner_required'], [409, 'offer_version_changed'],
      [409, 'offer_stage_changed'], [409, 'offer_expired']] as const) {
      const { api, sent } = transport(surface, [Response.json({ error: { code, reason: reject.reason } }, { status })]);
      await expect(api.decide(f.approver, pending, reject, call)).rejects.toMatchObject({ status, code, details: {} });
      expect(sent).toHaveLength(1);
    }
  });

  it('recovers a lost rejection only after reading its revision, with the original command and key', async () => {
    const store = new Map<string, string>();
    const first = transport(surface, [new Error('lost')], store);
    await expect(first.api.decide(f.approver, pending, reject, call)).rejects.toMatchObject({ code: 'network_error' });
    expect(JSON.stringify([...store])).not.toContain(reject.reason);
    const otherRole: S.CatalogTarget = { ...f.approver, role: 'ADM' };
    const otherScope = { ...f.approver, makerId: f.owner.makerId };
    const next = { ...pending, offerId: f.owner.actorId, version: 2 };
    const { api, sent } = transport(surface, [{ ...f.catalog, owner: otherRole }, { ...f.catalog, owner: otherScope },
      f.catalog, { ...f.ownerCatalog, items: [next] }, { ...f.ownerCatalog, items: [next, ...f.rejectedCatalog.items] },
      f.rejection], store);
    const replay = () => api.decide(f.approver, pending, reject, call);
    const blocked = (op: Promise<unknown>) => expect(op).rejects.toMatchObject({ code: 'subscription_read_required' });
    await blocked(replay());
    await api.offers(otherRole);
    await api.offers(otherScope);
    await blocked(replay());
    await expect(api.offers(f.approver)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
    await expect(api.offers(f.approver)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
    await blocked(replay());
    await api.offers(f.approver);
    await blocked(api.decide(f.approver, pending, reject, { idempotencyKey: 'another-key' }));
    await blocked(api.decide(f.approver, pending, { ...reject, reason: 'Changed' }, call));
    await blocked(api.decide(f.approver, pending, { ...reject, action: 'approve' }, call));
    await blocked(api.decide(f.approver, next, reject, call));
    expect(sent.map(r => r.method)).toEqual(['GET', 'GET', 'GET', 'GET', 'GET']);
    expect(await replay()).toEqual(f.rejection);
    expect(sent.filter(r => r.method === 'POST')).toEqual(first.sent);
  });
});
