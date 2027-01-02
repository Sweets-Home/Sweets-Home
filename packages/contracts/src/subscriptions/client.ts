import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { z } from 'zod';
import type { CommandOptions } from '../client';
import { ApiError } from '../api-error';
import * as S from './index';
import { matchesChoice, matchesConfirmation, matchesPreview } from './funding';
import { id, same, startedFrom } from './terms';

const root = '/v1/maker/subscription';
const invoices = root + '/invoices/';
const funding = '/v1/plan/renewal-preference';
const offers = '/v1/ops/subscription-offers';
const exceptions = '/v1/ops/subscription-exceptions';
const target = (a: S.SupportTarget | S.FinanceTarget) => '/v1/ops/markets/' + a.marketId + '/makers/' + a.makerId + '/subscription';
const digest = (value: unknown) => bytesToHex(sha256(JSON.stringify(value)));
const offerRevision = (v: S.Offer) => digest([v.offerId, v.offerRef, v.version, v.authorId, v.terms]);
const invoiceIdentity = (a: S.Agreement, i: S.InvoiceLine) => digest([a, i.invoiceId, i.month]);
const settlement = (i: S.InvoiceLine) => i.paidAt ? digest([i.paidAt, i.collection]) : '';
const definitive = (invoice: S.InvoiceLine) => !invoice.review && invoice.status !== 'pending'
  && (invoice.status !== 'grace' || invoice.eligibleMinor !== null);
type RecoveryGuard = { identity: string; version: number } & ({ consentId: string } | { stop: S.Summary });
function stopGuard(s: S.Summary, c: S.Choice): RecoveryGuard | undefined {
  if ((c.action === 'cancel' || c.action === 'revoke') && s.agreement && s.invoice)
    return { identity: invoiceIdentity(s.agreement, s.invoice), version: s.version, stop: s };
}
type Owner = S.Maker | S.CatalogTarget | S.FinanceTarget | S.SupportTarget;
export type SubscriptionRecovery = Pick<Map<string, string>, 'get' | 'set' | 'delete'>;
type Get = <T>(path: string, schema: z.ZodType<T>) => Promise<T>;
type Post = <T>(path: string, schema: z.ZodType<T>, body: unknown, call: CommandOptions, status: number[]) => Promise<T>;

function input(valid: unknown): asserts valid {
  if (!valid) throw new ApiError(422, 'invalid_request');
}
function parse<T>(schema: z.ZodType<T>, value: unknown) {
  const parsed = schema.safeParse(value);
  input(parsed.success);
  return parsed.data;
}
const errors = new Map<number, string[]>([
  [401, ['unauthenticated']], [403, ['forbidden','distinct_owner_required','offer_approver_required']],
  [404, ['not_found','maker_not_found']],
  [409, ['conflict','idempotency_key_reused','refresh_subscription_quote','refresh_offer_quote',
    'refresh_subscription_consent','refresh_subscription_investigation','offer_expired','offer_stage_changed',
    'offer_version_changed','offer_not_approved','retire_offer_first','ambiguous_offer',
    'subscription_pending','subscription_reconcile','subscription_expired','subscription_unknown','subscription_disabled']],
  [422, ['invalid_request','invalid_subscription_quote','invalid_funding_choice','explicit_consent_required',
    'invalid_funding_preview','invalid_offer_command','invalid_exception_page','invalid_subscription_investigation']],
]);
// Suppress arbitrary error details, foreign receipts and provider references.
function sanitized(e: unknown) {
  if (!(e instanceof ApiError)) return new ApiError(0, 'network_error');
  const list = errors.get(e.status);
  return new ApiError(e.status, list ? (list.includes(e.code) ? e.code : list[0]) :
    e.status === 0 && ['invalid_response','network_error','response_identity_mismatch'].includes(e.code) ? e.code : 'internal_error');
}
function checked<T extends { owner: Owner }>(owner: Owner, value: T | S.Unavailable, matches: (v: T) => boolean) {
  if ('outcome' in value) throw new ApiError(409, 'subscription_' + value.outcome);
  if (!same(owner, value.owner) || !matches(value)) throw new ApiError(0, 'response_identity_mismatch');
  return value;
}

// A lost transport, malformed success or session change may follow a commit.
// Store only scoped fingerprints. Recovery requires a GET started after loss,
// then an explicit replay of the original operation, payload and key.
// Clients sharing a store must also distinguish identical sends while a GET
// is in flight. Only the latest send per actor needs to stay in memory.
type Dispatch = { busy: boolean };
const active = new WeakMap<SubscriptionRecovery, Map<string, Dispatch>>();
export function subscriptionClient(get: Get, post: Post, validateKey: (key: string) => void,
  token: () => string | null, store: SubscriptionRecovery = new Map()) {
  const latest = active.get(store) ?? new Map<string, Dispatch>();
  active.set(store, latest);
  const slot = (o: Owner) => digest(['subscription', o.actorId]);
  const outstanding = (key: string) => store.get(key)?.replace(/^read\//, '');

  // Keep the latest invoice independent of the short-lived permission to
  // retry or stop. Compare at response time, even when the command finished
  // while this read was in flight, or a different client shares the store.
  // Only the current invoice participates. A statement's historical rows
  // are snapshots and the summary version is a separate consent revision.
  function acceptInvoice({ owner, agreement, invoice }: Pick<S.Summary, 'owner' | 'agreement' | 'invoice'>) {
    if (!invoice || !agreement) return !invoice && !agreement;
    const resource = digest([owner, invoices + invoice.invoiceId]);
    // Migration 039 permits one invoice per maker and start instant, and
    // one first or grant invoice per agreement. Check both before writing
    // anything, even when this invoice ID has never been seen before.
    const bindings = [digest(['subscription-period', owner.makerId, Date.parse(invoice.startsAt)])];
    if (invoice.kind !== 'renewal')
      bindings.push(digest(['subscription-first', owner.makerId, agreement.agreementId]));
    const invoiceRef = digest(['subscription-invoice', invoice.invoiceId]);
    for (const key of bindings) {
      const known = store.get(key);
      if (known !== undefined && known !== invoiceRef) return false;
    }
    const identity = invoiceIdentity(agreement, invoice);
    const paid = settlement(invoice);
    const actor = slot(owner);
    const payment = outstanding(actor);
    const [pending, , expected, minimum] = payment?.split('/') ?? [];
    if (pending === resource && (identity !== expected || !(invoice.version >= Number(minimum)))) return false;
    const prior = store.get(resource);
    if (prior !== undefined) {
      const [known, version, settled] = prior.split('/');
      if (known !== identity || !(invoice.version >= Number(version)) || (settled && settled !== paid)) return false;
    }
    const next = [identity, invoice.version, paid].join('/');
    if (payment && pending === resource) {
      // A newer snapshot supersedes old detail evidence. Only a matching
      // invoice GET may grant permission to replay the payment again.
      if (prior !== next) store.delete(actor + '/invoice');
      if (prior !== next || !definitive(invoice)) store.set(actor, payment);
    }
    store.set(resource, next);
    for (const key of bindings) store.set(key, invoiceRef);
    return true;
  }

  // Serialize requests per actor, but never replace a lost payment with a
  // cancellation. Each can have its own outstanding receipt on reopen.
  function maySend(actor: string, pending: string, stop?: S.Summary) {
    if (latest.get(actor)?.busy) return false;
    const stopping = store.get(actor + '/stop');
    if (stopping !== undefined) return !!stop && stopping === 'read/' + pending;
    const prior = store.get(actor);
    if (prior === undefined) return true;
    if (!stop) return prior === 'read/' + pending;
    const payment = outstanding(actor);
    return store.get(actor + '/invoice') === digest([payment, stop.agreement, stop.invoice])
      && store.get(actor + '/summary') === digest([payment, stop]);
  }

  async function read<T extends { owner: Owner }>(o: Owner,
    target: string | { url: string; resource: string; contains: (v: T, revision: string) => boolean }, schema: z.ZodType<T>,
    matches: (v: T) => boolean = () => true, recoverable: (v: T) => boolean = () => true,
    evidence?: (v: T) => Pick<S.Summary, 'owner' | 'agreement' | 'invoice' | 'version'>) {
    const actor = slot(o);
    const path = typeof target === 'string' ? target : target.resource;
    const url = typeof target === 'string' ? target : target.url;
    const dispatch = latest.get(actor);
    const before = dispatch?.busy ? [] : [actor, actor + '/stop'].map(key => [key, outstanding(key)] as const);
    try {
      const value = checked(o, await get(url, z.union([schema, S.Unavailable])), matches);
      // A rejected stop summary must not advance the invoice revision or
      // confer recovery rights. Check all bindings before recording either.
      const current = evidence?.(value);
      const updates: [string, string][] = [];
      for (const [key, prior] of before) {
        if (!prior || dispatch !== latest.get(actor) || prior !== outstanding(key)) continue;
        const [resource, , identity, minVersion] = prior.split('/');
        const stopping = key !== actor;
        // Bind a permitted stop to the actual summary and matching invoice
        // observed after payment loss. Neither read alone authorizes a stop.
        if (!stopping && identity && path === root) updates.push([actor + '/summary', digest([prior, value])]);
        const [scope, revision] = resource.split(':');
        if (scope !== digest([o, path])) continue;
        if (revision && (typeof target === 'string' || !target.contains(value, revision)))
          throw new ApiError(0, 'response_identity_mismatch');
        if (identity) {
          if (!current?.agreement || !current.invoice || !(current.version >= Number(minVersion))
            || invoiceIdentity(current.agreement, current.invoice) !== identity)
            throw new ApiError(0, 'response_identity_mismatch');
          if (!stopping) updates.push([actor + '/invoice', digest([prior, current.agreement, current.invoice])]);
        }
        // A pending claim still blocks payment replay. The original stop
        // command can be recovered from its own fresh, scoped summary.
        updates.push([key, stopping || recoverable(value) ? 'read/' + prior : prior]);
      }
      if (current && !acceptInvoice(current)) throw new ApiError(0, 'response_identity_mismatch');
      for (const [key, update] of updates) store.set(key, update);
      return value;
    } catch (e) { throw sanitized(e); }
  }
  async function send<T extends { owner: Owner }>(o: Owner, path: string,
    resource: string | { path: string; revision: string }, body: unknown,
    schema: z.ZodType<T>, call: CommandOptions, matches: (v: T) => boolean, observed?: unknown,
    guard?: RecoveryGuard) {
    const key = call?.idempotencyKey;
    validateKey(key);
    if (!token()) throw new ApiError(401, 'unauthenticated');
    const actor = slot(o);
    const stop = guard && 'stop' in guard ? guard.stop : undefined;
    const k = stop ? actor + '/stop' : actor;
    const binding = digest([o, path, key, body, observed]);
    const scope = typeof resource === 'string' ? digest([o, resource]) : digest([o, resource.path]) + ':' + resource.revision;
    const pending = scope + '/' + binding + (guard ? '/' + guard.identity + '/' + guard.version : '');
    if (!maySend(actor, pending, stop)) throw new ApiError(409, 'subscription_read_required');
    const consent = guard && 'consentId' in guard ? digest(['subscription-website', o, guard.consentId]) : undefined;
    const spent = consent && store.get(consent);
    if (spent !== undefined && spent !== binding) throw new ApiError(409, 'subscription_consent_used');
    if (consent) store.delete(actor + '/invoice');
    if (consent || (stop && path !== funding + '/preview')) store.delete(actor + '/summary');
    store.set(k, pending);
    const dispatch = { busy: true };
    latest.set(actor, dispatch);
    try {
      const result = checked(o, await post(path, z.union([schema, S.Unavailable]), body, { idempotencyKey: key }, [200,201]), matches);
      if (consent) store.set(consent, binding);
      store.delete(k);
      return result;
    } catch (e) {
      const error = sanitized(e);
      if ([403,404,409,422].includes(error.status) && !['subscription_unknown','subscription_reconcile','subscription_pending'].includes(error.code))
        store.delete(k);
      throw error;
    } finally { dispatch.busy = false; }
  }
  return {
    get: async (maker: S.Maker) => read(parse(S.Maker, maker), root, S.Summary, undefined,
      v => v.plan !== 'review' && (!v.invoice || definitive(v.invoice)), v => v),
    statement: async (maker: S.Maker) => read(parse(S.Maker, maker), root + '/statement', S.Statement,
      undefined, undefined, v => v),
    notices: async (maker: S.Maker) => read(parse(S.Maker, maker), root + '/notices', S.Notices),
    invoice: async (maker: S.Maker, invoiceId: string) => {
      const ref = parse(id, invoiceId);
      return read(parse(S.Maker, maker), invoices + ref, S.Invoice, v => v.invoice.invoiceId === ref,
        v => definitive(v.invoice),
        v => ({ ...v, version: v.invoice.version }));
    },
    quote: async (maker: S.Maker, selection: S.Selection, call: CommandOptions) => {
      const body = parse(S.Selection, selection);
      return send(parse(S.Maker, maker), root + '/quotes', root, body, S.QuoteView, call,
        v => v.quote.locale === body.locale && (!body.offerId || v.quote.premium?.offerId === body.offerId));
    },
    // A reactivation follows this same path using a fresh quote and explicit acceptance.
    enroll: async (maker: S.Maker, displayed: S.QuoteView, decision: S.Accept, call: CommandOptions) => {
      const o = parse(S.Maker, maker);
      const { owner, agreementVersion, quote } = parse(S.QuoteView, displayed);
      const accept = parse(S.Accept, decision);
      input(same(o, owner) && quote.premium && accept.route === (quote.premium.kind === 'paid' ? 'website' : 'grant'));
      const body = { quoteId: quote.quoteId, expectedVersion: quote.version, agreementVersion, ...accept };
      return send(o, root + '/enrollments', root, body, S.Enrollment, call, v => startedFrom(quote, v.agreement.quote)
        && v.agreement.agreementVersion === agreementVersion && v.agreement.route === accept.route
        && acceptInvoice(v), quote);
    },
    preview: async (maker: S.Maker, observed: S.Summary, choice: S.Choice, call: CommandOptions) => {
      const o = parse(S.Maker, maker);
      const s = parse(S.Summary, observed);
      const c = parse(S.Choice, choice);
      input(same(s.owner, o) && matchesChoice(s, c));
      return send(o, funding + '/preview', root, { ...c, expectedVersion: s.version }, S.FundingPreview, call,
        v => same(v.preview.choice, c) && matchesPreview(s, v), undefined, stopGuard(s, c));
    },
    confirm: async (maker: S.Maker, observed: S.Summary, displayed: S.FundingPreview, consent: S.Confirm, call: CommandOptions) => {
      const o = parse(S.Maker, maker);
      const s = parse(S.Summary, observed);
      const v = parse(S.FundingPreview, displayed);
      input(same(o, s.owner) && matchesPreview(s, v));
      const p = v.preview;
      const path = p.choice.action === 'cancel' ? root + '/cancellations' : funding;
      const body = { ...p.choice, previewId: p.id, expectedVersion: p.expectedVersion, agreementVersion: p.agreementVersion,
        coverageEndsAt: p.transition.coverageEndsAt, effective: p.effective, ...parse(S.Confirm, consent) };
      return send(o, path, root, body, S.FundingReceipt, call, r => matchesConfirmation(v, r), p, stopGuard(s, p.choice));
    },
    payWebsite: async (maker: S.Maker, displayed: S.Invoice, call: CommandOptions) => {
      const o = parse(S.Maker, maker);
      const { owner, invoice: i, agreement } = parse(S.Invoice, displayed);
      input(same(o, owner) && i.actions.includes('web-payment') && i.websiteConsent);
      const c = i.websiteConsent;
      const body = { expectedVersion: i.version, consentId: c.consentId, consentVersion: c.version };
      return send(o, '/v1/renewal-invoices/' + i.invoiceId + '/web-payment', invoices + i.invoiceId, body, S.Payment, call,
        v => {
          const attempt = v.originalAttempt ?? v.invoice.collection;
          return v.expectedVersion === i.version && v.invoice.invoiceId === i.invoiceId && same(v.agreement, agreement)
            && v.invoice.month === i.month && !!attempt && (attempt.route === 'earnings' ||
              (attempt.consentId === c.consentId && attempt.consentVersion === c.version && attempt.number === c.expectedAttempt + 1))
            && acceptInvoice(v);
        }, [agreement, i],
        { identity: invoiceIdentity(agreement, i), version: i.version, consentId: c.consentId });
    },
    offers: async (staff: S.CatalogTarget) => {
      const o = parse(S.CatalogTarget, staff);
      return read(o, {
        url: offers + '?role=' + o.role + '&marketId=' + o.marketId + '&makerId=' + o.makerId,
        resource: catalogResource(o),
        contains: (catalog, revision) => catalog.items.some(i => offerRevision(i) === revision),
      }, S.Catalog);
    },
    draft: async (staff: S.CatalogTarget, proposal: S.Draft, call: CommandOptions) => {
      const o = parse(S.CatalogTarget, staff);
      const d = parse(S.Draft, proposal);
      input(o.role === 'ADM' && (d.terms.kind !== 'grant' || o.makerId));
      return send(o, offers, catalogResource(o), { ...d, action: 'draft', marketId: o.marketId, makerId: o.makerId },
        S.OfferReceipt, call, v => v.receipt.action === 'draft' && v.receipt.offerRef === d.offerRef && v.receipt.version === d.expectedVersion + 1);
    },
    decide: async (staff: S.CatalogTarget, observed: S.Offer, decision: S.Decision, call: CommandOptions) => {
      const o = parse(S.CatalogTarget, staff);
      const offer = parse(S.Offer, observed);
      const d = parse(S.Decision, decision);
      input(S.canDecide(o, offer, d.action));
      const body = { ...d, offerRef: offer.offerRef, marketId: o.marketId, makerId: o.makerId, expectedVersion: offer.version };
      // A corrected draft may already be current. Recover against the original
      // immutable row in history, even when it no longer offers any actions.
      const resource = d.action === 'reject' ? { path: catalogResource(o), revision: offerRevision(offer) } : catalogResource(o);
      return send(o, offers + '/' + offer.offerId + '/decisions', resource, body, S.OfferReceipt, call,
        v => v.receipt.action === d.action && v.receipt.version === offer.version && v.receipt.offerId === offer.offerId
          && v.receipt.offerRef === offer.offerRef, offer);
    },
    exceptions: async (staff: S.FinanceTarget, query: S.Query = {}) => {
      const o = parse(S.FinanceTarget, staff);
      const { limit = 20, cursor } = parse(S.Query, query);
      const path = exceptions + '?marketId=' + o.marketId + '&makerId=' + o.makerId + '&limit=' + limit + (cursor ? '&cursor=' + cursor : '');
      return read(o, path, S.Exceptions, v => v.items.length <= limit && (!v.nextCursor || (v.nextCursor !== cursor && v.items.length === limit)));
    },
    reconciliation: async (staff: S.FinanceTarget, invoiceId: string) => {
      const o = parse(S.FinanceTarget, staff);
      const ref = parse(id, invoiceId);
      return read(o, target(o) + '/invoices/' + ref, S.Reconciliation, v => v.invoiceId === ref);
    },
    explain: async (staff: S.FinanceTarget, item: S.Finding, reason: S.Explanation, call: CommandOptions) => {
      const o = parse(S.FinanceTarget, staff);
      const f = parse(S.Finding, item);
      const body = { invoiceId: f.invoiceId, evidenceId: f.evidenceId, reason: f.reason, expectedVersion: f.version,
        explanation: parse(S.Explanation, reason) };
      return send(o, target(o) + '/investigations', target(o) + '/invoices/' + f.invoiceId, body, S.Investigation, call,
        v => v.receipt.invoiceId === f.invoiceId && v.receipt.evidenceId === f.evidenceId && v.receipt.reason === f.reason
          && v.receipt.version === f.version + 1);
    },
    history: async (staff: S.SupportTarget) => {
      const o = parse(S.SupportTarget, staff);
      return read(o, target(o) + '/history', S.SupportHistory);
    },
  };
}

// Preserve existing recovery fingerprints when the wire URL changes. The
// owner in the digest already includes actor, selected role and both IDs.
function catalogResource(o: S.CatalogTarget) {
  return offers + (o.marketId ? '?marketId=' + o.marketId + (o.makerId ? '&makerId=' + o.makerId : '') : '');
}
