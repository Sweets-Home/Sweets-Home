import type { Config } from '../config';
import type { Pool } from '../db/pool';
import type { Clock } from './clock';

/** The kernel never calls a payment provider. Finance supplies and binds this slot when F1 is integrated. */
export interface Deps<TPayments = unknown> {
  pool: Pool;
  clock: Clock;
  config: Config;
  payments: TPayments;
  /** Runtime admission policy for case refunds, evaluated for each poll. */
  canClaimCaseRefunds?(): boolean;
}
