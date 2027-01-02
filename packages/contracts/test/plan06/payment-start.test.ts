import { describe, expect, it } from 'vitest';
import { createApiClient, subscriptionFixtures as f, Subscriptions as S } from '../../src';
import { startedFrom } from '../../src/subscriptions/terms';

const key = { idempotencyKey: 'synthetic-key-1' };
const shown = f.quote.quote;
const zone = shown.timezone;
const later = (iso: string, ms: number) => new Date(Date.parse(iso) + ms).toISOString();
/** Same fields moved by whole milliseconds. Valid while no daylight change falls between the two starts. */
const local = (value: string, ms: number) => later(value.slice(0, 23) + 'Z', ms).slice(0, -1) + value.slice(23);

function restart(ms: number): S.Quote {
  const p = shown.premium!;
  const bill = (b: NonNullable<S.Terms['nextRenewal']>) => ({ ...b, dueAt: later(b.dueAt, ms), dueLocal: local(b.dueLocal, ms),
    deadlineAt: b.deadlineAt && later(b.deadlineAt, ms), deadlineLocal: b.deadlineLocal && local(b.deadlineLocal, ms) });
  const schedule = p.schedule.map(bill);
  return { ...shown, quoteId: '00000000-0000-4000-8000-000000008888', issuedAt: later(shown.issuedAt, ms), expiresAt: later(shown.expiresAt, ms),
    premium: { ...p, anchor: { timezone: zone, anchorLocal: local(p.anchor.anchorLocal, ms), startsAt: later(p.anchor.startsAt, ms) },
      coverage: { startsAt: later(p.coverage.startsAt, ms), endsAt: schedule[1].dueAt }, introEndsAt: p.introEndsAt && later(p.introEndsAt, ms),
      nextRenewal: schedule[1], firstFullPriceRenewal: schedule.at(-1)!, schedule } };
}
function enrolled(quote: S.Quote, paidAfter = 0): S.Enrollment {
  const { coverage } = quote.premium!;
  const acceptedAt = quote.issuedAt;
  return { ...f.enrollment, asOf: later(acceptedAt, 90_000), agreement: { ...f.enrollment.agreement, quote, acceptedAt },
    invoice: { ...f.enrollment.invoice, startsAt: coverage.startsAt, endsAt: coverage.endsAt, paidAt: later(coverage.startsAt, paidAfter) } };
}
const enroll = (reply: unknown) => createApiClient({ baseUrl: 'https://api.test', getToken: () => 'token',
  fetchImpl: async () => new Response(JSON.stringify(reply), { status: 201 }) })
  .subscriptions.enroll(f.owner, f.quote, { accepted: true, route: 'website' }, key);
const mismatch = expect.objectContaining({ code: 'response_identity_mismatch' });

describe('P06-16B · the first month starts at payment', () => {
  it('accepts the shown offer restarted a few minutes later, with the same prices and dates', async () => {
    const started = S.Quote.parse(restart(4 * 60_000 + 321));
    const reply = await enroll(enrolled(started, 850));
    expect(reply.agreement.quote.premium!.coverage.startsAt).toBe(later(shown.issuedAt, 4 * 60_000 + 321));
    expect(reply.invoice.paidAt).toBe(later(reply.invoice.startsAt, 850));
  });

  it('still accepts the identical offer', async () => {
    expect((await enroll(enrolled(shown))).agreement.quote).toEqual(shown);
  });

  it('refuses a restart outside the time the offer was open, or under the same reference', async () => {
    await expect(enroll(enrolled(restart(-1000)))).rejects.toEqual(mismatch);
    await expect(enroll(enrolled(restart(Date.parse(shown.expiresAt) - Date.parse(shown.issuedAt))))).rejects.toEqual(mismatch);
    await expect(enroll(enrolled({ ...restart(60_000), quoteId: shown.quoteId }))).rejects.toEqual(mismatch);
  });

  it('refuses another offer, language or tax policy', async () => {
    const started = restart(60_000);
    for (const quote of [{ ...started, locale: 'ar' as const }, { ...started, policy: { ...started.policy, version: 'other' } },
      { ...started, premium: { ...started.premium!, offerVersion: started.premium!.offerVersion + 1 } },
      { ...started, premium: { ...started.premium!, offerId: '00000000-0000-4000-8000-000000007777' } }]) {
      await expect(enroll(enrolled(S.Quote.parse(quote)))).rejects.toEqual(mismatch);
    }
  });

  it('compares calendar dates in the market, not just durations', () => {
    expect(startedFrom(shown, restart(60_000))).toBe(true);
    const nextDay = restart(60_000);
    nextDay.premium!.schedule[1] = { ...nextDay.premium!.schedule[1], dueLocal: local(nextDay.premium!.schedule[1].dueLocal, 86_400_000) };
    expect(startedFrom(shown, nextDay)).toBe(false);
  });

  it('allows one minute between the month starting and the payment being confirmed, never before or beyond', () => {
    const { invoice } = f.enrollment;
    const paid = (ms: number) => S.InvoiceLine.safeParse({ ...invoice, paidAt: later(invoice.startsAt, ms) }).success;
    expect([-1, 0, 1, 60_000, 60_001].map(paid)).toEqual([false, true, true, true, false]);
  });
});
