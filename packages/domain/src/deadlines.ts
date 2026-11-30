function validInstant(date: Date): number {
  const time = date.getTime();
  if (!Number.isFinite(time)) throw new RangeError('an instant must be a valid Date');
  return time;
}

/** The action is eligible only while now < deadline, including millisecond boundaries. */
export function isOpen(now: Date, deadline: Date): boolean {
  return validInstant(now) < validInstant(deadline);
}

export function addMs(date: Date, ms: number): Date {
  if (!Number.isSafeInteger(ms)) throw new RangeError('milliseconds must be a safe integer');
  const result = new Date(validInstant(date) + ms);
  validInstant(result);
  return result;
}
