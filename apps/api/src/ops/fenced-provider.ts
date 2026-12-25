import { channel } from 'node:diagnostics_channel';
import type { PaymentProvider } from '../modules/payments/provider';

type Method = keyof Omit<PaymentProvider, 'name' | 'account' | 'environment' | 'createReplayWindowMs'>;
const providerAttempt = channel('sah.restore.provider_attempt');

export class ProviderFencedError extends Error {
  constructor(method: Method) {
    super(`provider call ${method} refused by the restore fence`);
    this.name = 'ProviderFencedError';
  }
}

/** Credential-free payment port for restored processes. Every operation, including reads, fails closed. */
export class FencedPaymentProvider implements PaymentProvider {
  readonly name = 'fake';
  readonly account = 'acct_fenced';
  readonly environment = 'test';
  readonly createReplayWindowMs = 0;
  readonly networkCalls = 0;
  readonly attempted: Record<Method, number> = {
    createPaymentSetup: 0, completePaymentSetup: 0, createCharge: 0, retrievePayment: 0,
    retrieveCharge: 0, replayCreate: 0, blockCharge: 0, reconcilePayment: 0, cancelPayment: 0,
    createRefund: 0, retrieveRefund: 0, verifyEvent: 0, listTransactions: 0,
  };

  private refuse(method: Method): never {
    this.attempted[method] += 1;
    providerAttempt.publish(method);
    throw new ProviderFencedError(method);
  }

  async createPaymentSetup(): Promise<never> { return this.refuse('createPaymentSetup'); }
  async completePaymentSetup(): Promise<never> { return this.refuse('completePaymentSetup'); }
  async createCharge(): Promise<never> { return this.refuse('createCharge'); }
  async retrievePayment(): Promise<never> { return this.refuse('retrievePayment'); }
  async retrieveCharge(): Promise<never> { return this.refuse('retrieveCharge'); }
  async replayCreate(): Promise<never> { return this.refuse('replayCreate'); }
  async blockCharge(): Promise<never> { return this.refuse('blockCharge'); }
  async reconcilePayment(): Promise<never> { return this.refuse('reconcilePayment'); }
  async cancelPayment(): Promise<never> { return this.refuse('cancelPayment'); }
  async createRefund(): Promise<never> { return this.refuse('createRefund'); }
  async retrieveRefund(): Promise<never> { return this.refuse('retrieveRefund'); }
  verifyEvent(): never { return this.refuse('verifyEvent'); }
  async listTransactions(): Promise<never> { return this.refuse('listTransactions'); }
}
