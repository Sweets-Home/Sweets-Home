import Stripe from 'stripe';
import { z } from 'zod';
import { ProviderUnavailableError } from '../provider';

// The installed SDK generates types for Clover. Use its raw v1 transport and validate
// the Endive responses at the boundary. Task 16a used this same provider version.
const apiVersion = '2026-11-18.endive';
const listPage = z.object({
  object: z.literal('list'),
  data: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9_]+$/) }).loose()).max(100),
  has_more: z.boolean(),
});
const scopeHeaders = z.object({ 'stripe-account': z.string().optional(), 'stripe-context': z.string().optional() });
const responseScope = z.object({ lastResponse: z.object({
  headers: z.union([z.instanceof(Headers).transform((headers) => ({
    'stripe-account': headers.get('stripe-account') ?? undefined,
    'stripe-context': headers.get('stripe-context') ?? undefined,
  })), scopeHeaders]),
  stripeAccount: z.string().optional(), apiVersion: z.string().optional(),
  status: z.number().optional(), statusCode: z.number().optional(),
}) });

export function stripeResponse<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) throw new ProviderUnavailableError('Stripe response could not be verified');
  return result.data;
}

export function verifyScopeHeaders(data: unknown, account: string) {
  const headers = stripeResponse(scopeHeaders, data);
  if ((headers['stripe-account'] !== undefined && headers['stripe-account'] !== account)
    || (headers['stripe-context'] !== undefined && headers['stripe-context'] !== account)) {
    throw new ProviderUnavailableError('Stripe response account could not be verified');
  }
}

function verifyAccount(data: unknown, account: string) {
  const { lastResponse } = stripeResponse(responseScope, data);
  const status = lastResponse.statusCode ?? lastResponse.status;
  if (status === undefined || status < 200 || status >= 300
    || (lastResponse.apiVersion !== undefined && lastResponse.apiVersion !== apiVersion)) {
    throw new ProviderUnavailableError('Stripe response status or version could not be verified');
  }
  if (lastResponse.stripeAccount !== undefined && lastResponse.stripeAccount !== account) {
    throw new ProviderUnavailableError('Stripe response account could not be verified');
  }
  verifyScopeHeaders(lastResponse.headers, account);
}

export class StripeTransport {
  readonly #stripe: Stripe;

  private constructor(stripe: Stripe, readonly account: string) { this.#stripe = stripe; }

  static async connect(secretKey: string, httpClient?: Stripe.HttpClient): Promise<StripeTransport> {
    const stripe = new Stripe(secretKey, { httpClient, maxNetworkRetries: 0, timeout: 10_000, telemetry: false });
    let response: unknown;
    try {
      response = await stripe.rawRequest('GET', '/v1/account', undefined, { apiVersion });
    } catch {
      throw new ProviderUnavailableError('Stripe sandbox account unavailable');
    }
    const identity = stripeResponse(z.object({
      object: z.literal('account'), id: z.string().regex(/^acct_[A-Za-z0-9_]+$/), livemode: z.literal(false).optional(),
    }), response);
    verifyAccount(response, identity.id);
    return new StripeTransport(stripe, identity.id);
  }

  async read(path: string, query?: URLSearchParams) {
    try {
      const url = query?.size ? `${path}?${query}` : path;
      const response = await this.#stripe.rawRequest('GET', url, undefined, { apiVersion });
      verifyAccount(response, this.account);
      return response;
    } catch (error) {
      if (error instanceof ProviderUnavailableError) throw error;
      throw new ProviderUnavailableError('Stripe sandbox read unavailable');
    }
  }

  // A charge create can recover a verified snapshot from a StripeCardError.
  // Preserve errors here only until the adapter classifies and redacts them.
  async post(path: string, data: Record<string, unknown>, idempotencyKey: string) {
    const response = await this.#stripe.rawRequest('POST', path, data, { apiVersion, idempotencyKey });
    verifyAccount(response, this.account);
    return response;
  }

  async *list(path: string, query: URLSearchParams, maxPages = 1000) {
    const params = new URLSearchParams(query);
    params.set('limit', '100');
    const seen = new Set<string>();
    for (let pageNumber = 0; pageNumber < maxPages; pageNumber += 1) {
      const page = stripeResponse(listPage, await this.read(path, params));
      for (const row of page.data) {
        if (seen.has(row.id)) throw new ProviderUnavailableError('Stripe pagination repeated an object');
        seen.add(row.id);
        yield row;
      }
      if (!page.has_more) return;
      const cursor = page.data.at(-1)?.id;
      if (!cursor) throw new ProviderUnavailableError('Stripe pagination did not return a cursor');
      params.set('starting_after', cursor);
    }
    throw new ProviderUnavailableError('Stripe pagination limit reached');
  }
}
