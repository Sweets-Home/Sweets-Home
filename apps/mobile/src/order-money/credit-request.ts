import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  ApiError, CreditReserve, CreditSelection, randomId, type ApiClient, type CreditScope,
} from '@sah/contracts';

type Request = { kind: 'reserve'; body: CreditReserve } | { kind: 'release'; body: CreditSelection };
type Pending = Request & { key: string; scope: string; amountMinor: number };
type Snapshot = { scope: string; raw: string | null; pending: Pending | null };
type Outcome = 'declined' | 'saved' | 'storage' | 'changed' | 'unknown';

const sending = new Map<string, Promise<void>>();
const declined = new Set(['credit_payment_started', 'credit_reservation_unavailable', 'credit_not_reservable', 'insufficient_credit']);

export async function readRequest(scope: string, target: CreditScope, total: number): Promise<Snapshot> {
  await sending.get(scope);
  const raw = await AsyncStorage.getItem(scope);
  if (raw === null) return { scope, raw, pending: null };
  const value = JSON.parse(raw);
  const { key, amountMinor, kind } = value;
  const invalid = new Error('invalid_credit_request');
  if (value.scope !== scope || typeof key !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(key) ||
      !Number.isSafeInteger(amountMinor) || amountMinor <= 0 || amountMinor >= total) throw invalid;
  if (kind !== 'reserve' && kind !== 'release') throw invalid;
  const request: Request = kind === 'reserve'
    ? { kind, body: CreditReserve.parse(value.body) }
    : { kind, body: CreditSelection.parse(value.body) };
  if (request.body.currency !== target.currency || request.body.marketId !== target.marketId ||
      (request.kind === 'reserve' && request.body.amountMinor !== amountMinor)) throw invalid;
  return { raw, scope, pending: { ...request, key, scope, amountMinor } };
}

// One writer per local buyer, market and order, including across a screen remount.
// A retry uses the original key and body even if the latest snapshot shows the change.
export async function sendRequest(snapshot: Snapshot, proposal: Request & { amountMinor: number },
  orderId: string, total: number, current: () => boolean, client: ApiClient): Promise<Outcome> {
  const { scope, raw, pending } = snapshot;
  if (!current() || sending.has(scope)) return 'changed';
  let finish!: () => void;
  sending.set(scope, new Promise<void>(resolve => { finish = resolve; }));
  let attempted = false;
  try {
    if (await AsyncStorage.getItem(scope) !== raw || !current()) return 'changed';
    const request = pending ?? { ...proposal, key: randomId(), scope };
    const saved = raw ?? JSON.stringify(request);
    if (raw === null) await AsyncStorage.setItem(scope, saved);
    if (!current()) return 'changed';

    let result: Outcome = 'saved';
    try {
      attempted = true;
      const call = { idempotencyKey: request.key };
      const receipt = request.kind === 'reserve'
        ? await client.reserveCredit(orderId, request.body, call)
        : await client.releaseCredit(orderId, request.body, call);
      const due = request.kind === 'reserve' ? total - request.amountMinor : total;
      if (receipt.cashDueMinor !== due || receipt.amountMinor !== request.amountMinor) return 'unknown';
    } catch (error) {
      // Access, validation and transport errors can precede receipt lookup on replay.
      if (!(error instanceof ApiError && error.status === 409 && declined.has(error.code))) return 'unknown';
      result = 'declined';
    }
    if (await AsyncStorage.getItem(scope) !== saved) return 'changed';
    await AsyncStorage.removeItem(scope);
    return result;
  } catch {
    return attempted ? 'unknown' : 'storage';
  } finally {
    sending.delete(scope);
    finish();
  }
}
