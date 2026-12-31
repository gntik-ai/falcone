import { duration } from './duration.js';
import type { RetryPolicy } from './types.js';
/** Conservative passing-error allowlist; an explicit false always wins. */
export const PASSING_ERRORS = ['DOWNSTREAM_BUSY', 'RATE_LIMITED', 'SERVICE_UNAVAILABLE', 'ECONNRESET', 'ETIMEDOUT'] as const;
export function retryable(policy: RetryPolicy | undefined, attempt: number, error: unknown): boolean {
  if (!policy || attempt >= (policy.maxAttempts ?? 1)) return false;
  const e = error && typeof error === 'object' ? error as { code?: string; retryable?: boolean; timeout?: string; ambiguous?: boolean } : {};
  if (e.retryable === false) return false;
  if (['AMBIGUOUS_INVOKE', 'AUTHORIZATION_FAILED'].includes(e.code ?? '') || policy.nonRetryableErrors?.includes(e.code ?? '')) return false;
  if (e.code === 'TASK_TIMEOUT') return e.timeout === 'startToClose' && e.retryable === true;
  if (e.code === 'LEASE_EXPIRED') return e.retryable === true && (!e.ambiguous || policy.retryAmbiguous === true);
  return e.retryable === true || (e.retryable === undefined && (PASSING_ERRORS as readonly string[]).includes(e.code ?? ''));
}
export function retryDelay(policy: RetryPolicy, attempt: number): number {
  const initial = duration(policy.initialInterval ?? 'PT1S');
  // Avoid 0 * Infinity when an otherwise valid coefficient overflows at a later attempt.
  return initial === 0 ? 0 : Math.min(initial * (policy.backoffCoefficient ?? 2) ** (attempt - 1), duration(policy.maximumInterval ?? 'PT1M'));
}
export function validateRetryPolicy(raw: unknown): void {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('retryPolicy');
  const p = raw as RetryPolicy;
  if (Object.keys(p).some(k => !['maxAttempts','initialInterval','backoffCoefficient','maximumInterval','nonRetryableErrors','timeouts','retryAmbiguous'].includes(k))) throw new Error('retryPolicy');
  if (p.maxAttempts !== undefined && (!Number.isInteger(p.maxAttempts) || p.maxAttempts < 1 || p.maxAttempts > 20)) throw new Error('maxAttempts');
  if (p.backoffCoefficient !== undefined && (!Number.isFinite(p.backoffCoefficient) || p.backoffCoefficient < 1)) throw new Error('backoffCoefficient');
  for (const v of [p.initialInterval, p.maximumInterval]) if (v !== undefined) duration(v);
  if (p.retryAmbiguous !== undefined && typeof p.retryAmbiguous !== 'boolean') throw new Error('retryAmbiguous');
  if (p.nonRetryableErrors !== undefined && (!Array.isArray(p.nonRetryableErrors) || !p.nonRetryableErrors.every(v => typeof v === 'string' && v.length > 0))) throw new Error('nonRetryableErrors');
  if (p.timeouts !== undefined) {
    if (!p.timeouts || typeof p.timeouts !== 'object' || Array.isArray(p.timeouts)) throw new Error('timeouts');
    for (const [k,v] of Object.entries(p.timeouts)) if (!['startToClose','scheduleToClose','heartbeat'].includes(k) || duration(v) <= 0) throw new Error('timeouts');
    if (p.timeouts.heartbeat && p.timeouts.startToClose && duration(p.timeouts.heartbeat) > duration(p.timeouts.startToClose)) throw new Error('heartbeat');
  }
}
