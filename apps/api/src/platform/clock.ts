export interface Clock { now(): Date }

export const systemClock: Clock = { now: () => new Date() };

export class FakeClock implements Clock {
  private t: number;
  constructor(iso = '2026-12-07T15:00:00.000Z') { this.t = Date.parse(iso); }
  now(): Date { return new Date(this.t); }
  set(iso: string): void { this.t = Date.parse(iso); }
  advance(ms: number): void { this.t += ms; }
}
