// Shared native-engine duration limit for publication and designer field feedback.
export const validNativeRunTimeout = value => {
  if (typeof value !== 'string') return false;
  const match = /^P(?:(\d+(?:\.\d+)?)W|(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?)$/.exec(value);
  if (!match || !match.slice(1).some(v => v !== undefined) || value.endsWith('T')) return false;
  const ms = match.slice(1).reduce((sum, v, index) => sum + Number(v ?? 0) * [604800000, 86400000, 3600000, 60000, 1000][index], 0);
  return Number.isFinite(ms) && ms > 0 && ms <= 30 * 86400000;
};
