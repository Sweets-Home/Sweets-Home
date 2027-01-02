import { expect, it } from 'vitest';
import { addMonths, toInstant, toWall } from './offer-time';

const zone = 'America/New_York';
it('reads a market wall time with the offset in force on that day', () => {
  expect(toInstant('2027-02-01T00:00', zone)).toBe('2027-02-01T05:00:00.000Z');
  expect(toInstant('2027-07-01T00:00', zone)).toBe('2027-07-01T04:00:00.000Z');
  expect(toWall('2027-07-01T04:00:00.000Z', zone)).toBe('2027-07-01T00:00');
});
it('refuses a time the clock skips and takes the first of a repeated one', () => {
  expect(toInstant('2027-03-14T02:30', zone)).toBeNull();
  expect(toInstant('2027-11-07T01:30', zone)).toBe('2027-11-07T05:30:00.000Z');
});
it.each(['', '2027-02-30T00:00', '2027-13-01T00:00', 'tomorrow', '2027-02-01'])('refuses %j', wall => {
  expect(toInstant(wall, zone)).toBeNull();
});
it('adds calendar months the way the server checks a grant, keeping the last day of a short month', () => {
  expect(addMonths('2027-01-31T09:15', 1)).toBe('2027-02-28T09:15');
  expect(addMonths('2027-11-15T00:00', 3)).toBe('2028-02-15T00:00');
});
