import { TaskError } from './task-context.mjs';

/**
 * Build a non-retryable task failure with a stable code.
 */
export function toNonRetryable(code, message) {
  return new TaskError(code, message ?? code, false);
}

/**
 * Build a retryable task failure; the calling engine owns retry scheduling.
 */
export function toRetryable(code, message) {
  return new TaskError(code, message ?? code, true);
}

/**
 * True when an error is a Node/undici/network transport failure (connection refused,
 * reset, DNS, timeout at the socket layer) — i.e. transient and worth retrying.
 */
export function isTransientNetworkError(err) {
  const code = err?.code ?? err?.cause?.code;
  return (
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'EAI_AGAIN' ||
    code === 'ENETUNREACH' ||
    code === 'EHOSTUNREACH' ||
    code === 'EPIPE' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'UND_ERR_SOCKET'
  );
}

/**
 * Map a platform-executor error (carries `.statusCode` + `.code` via control-plane
 * `clientError`) to a task failure using the D6 classification table.
 *
 * Retryable: network/transport errors, HTTP 429, HTTP 503, 5xx with no client code.
 * Non-retryable: every other 4xx, schema errors, auth errors, and explicit codes.
 *
 * @param {Error & { statusCode?: number, code?: string }} err
 * @param {Record<string,string>} [codeOverrides] map executor `.code` → activity error code
 */
export function classifyExecutorError(err, codeOverrides = {}) {
  if (isTransientNetworkError(err)) {
    return toRetryable('UPSTREAM_UNAVAILABLE', err?.message ?? 'upstream unavailable');
  }
  const status = err?.statusCode;
  const code = err?.code;
  const mapped = code && codeOverrides[code] ? codeOverrides[code] : code;

  // Transient HTTP statuses are retryable regardless of the executor code.
  if (status === 429 || status === 503 || status === 502 || status === 504) {
    return toRetryable(mapped ?? 'UPSTREAM_UNAVAILABLE', err?.message ?? 'upstream temporarily unavailable');
  }
  // Any other 4xx (auth, schema, not-found, validation) is deterministic → non-retryable.
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return toNonRetryable(mapped ?? 'CLIENT_ERROR', err?.message ?? 'client error');
  }
  // 5xx (other than the transient set above) without a network signal: treat as
  // non-retryable by default — a deterministic server bug should not loop forever.
  // Callers that know better pass an explicit classification before reaching here.
  return toNonRetryable(mapped ?? 'UPSTREAM_ERROR', err?.message ?? 'upstream error');
}
