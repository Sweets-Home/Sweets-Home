import { isSandboxEnvironment, type Config } from '../config';
import { systemClock, type Clock } from '../platform/clock';

export const demoStart = '2026-12-07T15:00:00.000Z';
export const maxAdvanceMs = 7 * 24 * 60 * 60 * 1000;

/** A process-local demo clock with an optional reproducible initial instant. */
export class OffsetClock implements Clock {
  private readonly base: number;
  private advanceMs = 0;

  constructor(start?: Date, private readonly wallNow: () => number = Date.now) {
    this.base = start === undefined ? 0 : +start - wallNow();
    if (!Number.isFinite(this.base)) throw new RangeError('Invalid demo clock start');
  }

  get offsetMs(): number { return this.advanceMs; }

  now(): Date { return new Date(this.wallNow() + this.base + this.advanceMs); }

  advance(ms: number): void {
    if (!Number.isSafeInteger(ms) || ms < 1 || ms > maxAdvanceMs
      || !Number.isFinite(+new Date(+this.now() + ms))) throw new RangeError('Invalid demo clock advance');
    this.advanceMs += ms;
  }
}

export function fakeSandboxEnabled(config: Config): boolean {
  return isSandboxEnvironment(config.APP_ENV) && config.PAYMENT_PROVIDER === 'fake' && config.RESTORE_FENCE !== '1';
}

export function sandboxClock(config: Config, embeddedWorker: boolean, start = process.env.SANDBOX_CLOCK_START): Clock {
  if (!embeddedWorker || !fakeSandboxEnabled(config)) return systemClock;
  if (start === undefined) return new OffsetClock();
  const date = new Date(start);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(start) || !Number.isFinite(+date)
    || date.toISOString().replace('.000Z', 'Z') !== start.replace('.000Z', 'Z')) {
    throw new Error('SANDBOX_CLOCK_START must be an ISO UTC instant');
  }
  return new OffsetClock(date);
}
