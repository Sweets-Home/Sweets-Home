import { describe, expect, it } from 'vitest';
import { localDayRange, localTimeWithOffset } from '../src';

const NY = 'America/New_York';

describe('market-local business days (A12)', () => {
  it('turns a New York day into its half-open UTC interval', () => {
    expect(localDayRange('2026-12-07', NY)).toEqual({ from: new Date('2026-12-07T05:00:00Z'), to: new Date('2026-12-08T05:00:00Z'), hours: 24 });
  });

  it('has 23 hours on the spring-forward day and 25 on the fall-back day', () => {
    expect(localDayRange('2026-03-08', NY)).toEqual({ from: new Date('2026-03-08T05:00:00Z'), to: new Date('2026-03-09T04:00:00Z'), hours: 23 });
    expect(localDayRange('2026-11-01', NY)).toEqual({ from: new Date('2026-11-01T04:00:00Z'), to: new Date('2026-11-02T05:00:00Z'), hours: 25 });
  });

  it('keeps the two 01:30 instants of the fall-back day apart', () => {
    expect(localTimeWithOffset(new Date('2026-11-01T05:30:00Z'), NY)).toBe('2026-11-01T01:30-04:00');
    expect(localTimeWithOffset(new Date('2026-11-01T06:30:00Z'), NY)).toBe('2026-11-01T01:30-05:00');
  });
});
