/** Fixed ISO 8601 durations: calendar years/months have no unambiguous deadline. */
export const MAX_DURATION_MS = 30 * 24 * 60 * 60 * 1000;
export function duration(value: unknown, maximum = Number.MAX_SAFE_INTEGER / 2): number {
  if (typeof value !== 'string') throw new Error('INVALID_DURATION');
  const match = /^P(?:(\d+(?:\.\d+)?)W|(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?)$/.exec(value);
  if (!match || !match.slice(1).some(v => v !== undefined) || value.endsWith('T')) throw new Error('INVALID_DURATION');
  const ms = match.slice(1).reduce((sum, v, i) => sum + Number(v ?? 0) * [604800000,86400000,3600000,60000,1000][i]!, 0);
  if (!Number.isFinite(ms) || ms < 0 || ms > maximum) throw new Error('INVALID_DURATION');
  return ms;
}
