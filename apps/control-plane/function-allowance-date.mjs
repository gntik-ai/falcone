// Administrator decision, 1 January 2027: Functions have no end date on non-production
// installations only. Callers must still enforce installation scope and the alpha switch.
export function functionAllowanceDateAccepted(date, allowance) {
  const start = allowance?.windowStart;
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())
    || typeof start !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(start)) return false;
  const startDate = new Date(`${start}T00:00:00Z`);
  return Number.isFinite(startDate.getTime()) && startDate.toISOString().slice(0, 10) === start
    && date.getTime() >= startDate.getTime();
}
