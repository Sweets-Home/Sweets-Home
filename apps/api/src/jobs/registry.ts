import type { JobHandler } from '../platform/jobs';

/** Job kind -> handler. Each module task adds its entries here. */
export const jobHandlers: Record<string, JobHandler> = {
};
