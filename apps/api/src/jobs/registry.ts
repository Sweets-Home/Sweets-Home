import type { JobHandler } from '../platform/jobs';
import { handleCheckoutAdmit } from '../modules/orders/checkout';
import { handleReleaseBuffer } from '../modules/orders/lifecycle';

/** Job kind -> handler. Each module task adds its entries here. */
export const jobHandlers: Record<string, JobHandler> = {
  'order.release_buffer': handleReleaseBuffer,
  'checkout.admit': handleCheckoutAdmit,
};
