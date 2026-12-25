// Context supplied by the calling engine. Additional invocation identifiers preserve
// the existing LLM idempotency key across Temporal retries.
export class TaskError extends Error {
  constructor(code, message = code, retryable = false) {
    super(message);
    this.name = 'TaskError';
    this.code = code;
    this.retryable = retryable;
  }

  // Compatibility for callers inspecting the former activity error surface.
  get type() { return this.code; }
  get nonRetryable() { return !this.retryable; }
}

// Native callers supply the root run; the Temporal adapter uses the current run.
// `stepSignal` is set by the native worker only: steps pass it to their in-flight calls. `signal` is
// the engine's cancellation signal; a Temporal worker shutdown must not abort a running step.
/** @typedef {{runId?: string, rootRunId?: string, nodeId?: string,
 * attempt?: number, signal?: AbortSignal, stepSignal?: AbortSignal, heartbeat?: Function,
 * executionId?: string, activityId?: string}} TaskContext */
