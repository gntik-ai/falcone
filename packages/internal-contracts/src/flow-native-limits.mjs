// Shared native-engine duration limit for publication and designer field feedback.
// The engine's fixed-length ISO 8601 form: no calendar years or months. Returns NaN for anything else.
export const nativeDurationMs = value => {
  if (typeof value !== 'string') return NaN;
  const match = /^P(?:(\d+(?:\.\d+)?)W|(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?)$/.exec(value);
  if (!match || !match.slice(1).some(v => v !== undefined) || value.endsWith('T')) return NaN;
  const ms = match.slice(1).reduce((sum, v, index) => sum + Number(v ?? 0) * [604800000, 86400000, 3600000, 60000, 1000][index], 0);
  return Number.isFinite(ms) && ms <= Number.MAX_SAFE_INTEGER / 2 ? ms : NaN;
};
export const NATIVE_MAX_DURATION_MS = 30 * 86400000;
export const validNativeRunTimeout = value => {
  const ms = nativeDurationMs(value);
  return ms > 0 && ms <= NATIVE_MAX_DURATION_MS;
};
