// Every error code or reason the engine can answer with, per upstream operation, and what Falcone answers.
// `schema` names the pinned definition that carries the reason. `unpinned` says why a reason outside the
// pinned artifacts is listed. `route: 'scheduled'` is a start with `startBefore`, which has no public request.

const answer = (status, code, message, extra = {}) => ({ status, code, message, retryable: status === 503, ...extra });
// Falcone never reads a definition back, so no public request can surface these.
const notApplicable = Object.freeze({ notApplicable: 'Falcone does not read definitions back' });
const unavailable = answer(503, 'WORKFLOW_BACKEND_UNAVAILABLE', 'Recorded workflow backend is temporarily unavailable.');
const invalidResourceRequest = answer(400, 'INVALID_WORKFLOW_REQUEST', 'Invalid workflow request');
const notFound = answer(404, 'EXECUTION_NOT_FOUND', 'Execution not found');
const notWaiting = answer(409, 'NOT_WAITING', 'This step is not waiting for a decision');
const startRejected = answer(422, 'WORKFLOW_START_REJECTED', 'Workflow start rejected');
const refusedDefinition = reason => answer(422, 'NATIVE_DEFINITION_REJECTED', `Unsupported node: review (${reason})`);

const AUTHENTICATION = 'engine HTTP transport: every route authenticates first';

const row = (operation, engineStatus, reason, falcone, extra = {}) => ({ operation, engineStatus, reason, falcone, ...extra });

export const ENGINE_OPERATIONS = Object.freeze({
  publish: 'POST /definitions',
  'get-definition': 'GET /definitions/{flowRef}/plans/{compiledPlanHash}',
  start: 'POST /runs',
  get: 'GET /runs/{runId}',
  list: 'GET /runs',
  events: 'GET /runs/{runId}/events',
  nodes: 'GET /runs/{runId}/nodes',
  cancel: 'POST /runs/{runId}/cancel',
  rerun: 'POST /runs/{runId}/rerun',
  decision: 'POST /runs/{runId}/nodes/{nodeId}/decision',
});

export const ENGINE_ERRORS = Object.freeze([
  row('publish', 400, 'invalid_request', unavailable, { schema: 'Refusal' }),
  row('publish', 401, 'identity_required', unavailable, { schema: 'Refusal' }),
  row('publish', 409, 'immutable_version_conflict', unavailable, { schema: 'Refusal' }),
  row('publish', 422, 'unsupported_version', refusedDefinition('unsupported_version'), { schema: 'Refusal' }),
  row('publish', 422, 'unsupported_node', refusedDefinition('unsupported_node'), { schema: 'Refusal' }),
  row('publish', 422, 'invalid_sequence', refusedDefinition('invalid_sequence'), { schema: 'Refusal' }),
  row('publish', 422, 'invalid_value', refusedDefinition('invalid_value'), { unpinned: 'engine graph validator: wait durations and retry values' }),
  row('get-definition', 400, 'invalid_request', notApplicable, { schema: 'Refusal' }),
  row('get-definition', 401, 'identity_required', notApplicable, { schema: 'Refusal' }),
  row('get-definition', 404, 'not_found', notApplicable, { schema: 'Refusal' }),

  row('start', 400, 'invalid_request', answer(400, 'INVALID_WORKFLOW_REQUEST', 'Workflow engine refused the start request'), { schema: 'InvalidRequest' }),
  row('start', 401, 'identity_required', unavailable, { schema: 'Refusal' }),
  row('start', 409, 'idempotency_conflict', answer(409, 'WORKFLOW_START_CONFLICT', 'Workflow start conflict'), { schema: 'IdempotencyConflict' }),
  row('start', 422, 'unknown_plan', startRejected, { schema: 'StartRejection' }),
  row('start', 422, 'unsupported_version', startRejected, { schema: 'StartRejection' }),
  row('start', 422, 'invalid_input', answer(422, 'INVALID_INPUT', 'Invalid run input'), { schema: 'StartRejection' }),
  row('start', 422, 'attributes_limit_exceeded', startRejected, { schema: 'AttributesLimitExceeded',
    body: { code: 'attributes_limit_exceeded', violations: [{ field: 'labels', kind: 'attribute_count', limit: 1, actual: 2 }] } }),
  row('start', 500, 'internal_error', unavailable, { unpinned: 'engine HTTP transport: an unexpected failure' }),
  row('start', 503, 'commit_not_performed', unavailable, { schema: 'RetryableUnavailable' }),

  row('start', 401, 'identity_required', answer(401, 'WORKFLOW_START_FORBIDDEN', 'Workflow engine refused the caller'), { schema: 'Refusal', route: 'scheduled' }),
  row('start', 422, 'unknown_plan', startRejected, { schema: 'DeadlineStartRejection', route: 'scheduled' }),
  row('start', 422, 'unsupported_version', startRejected, { schema: 'DeadlineStartRejection', route: 'scheduled' }),
  row('start', 422, 'invalid_input', answer(422, 'INVALID_INPUT', 'Invalid run input'), { schema: 'DeadlineStartRejection', route: 'scheduled' }),
  row('start', 422, 'start_expired', answer(422, 'START_EXPIRED', 'Scheduled start expired'), { schema: 'DeadlineStartRejection', route: 'scheduled' }),

  row('get', 401, 'identity_required', unavailable, { unpinned: AUTHENTICATION }),
  row('get', 404, 'not_found', notFound, { schema: 'RunNotFound' }),
  row('get', 503, 'read_unavailable', unavailable, { schema: 'GetUnavailable' }),

  row('list', 401, 'identity_required', unavailable, { unpinned: AUTHENTICATION }),
  row('list', 400, 'invalid_request', invalidResourceRequest, { schema: 'InvalidRequest' }),
  row('events', 401, 'identity_required', unavailable, { unpinned: AUTHENTICATION }),
  row('events', 400, 'invalid_request', invalidResourceRequest, { schema: 'InvalidRequest' }),
  row('events', 404, 'not_found', notFound, { schema: 'RunNotFound' }),
  row('nodes', 401, 'identity_required', unavailable, { unpinned: AUTHENTICATION }),
  row('nodes', 400, 'invalid_request', invalidResourceRequest, { schema: 'InvalidRequest' }),
  row('nodes', 404, 'not_found', notFound, { schema: 'RunNotFound' }),

  row('cancel', 401, 'identity_required', unavailable, { unpinned: AUTHENTICATION }),
  row('cancel', 400, 'invalid_request', invalidResourceRequest, { schema: 'InvalidRequest' }),
  row('cancel', 404, 'not_found', notFound, { schema: 'RunNotFound' }),
  row('cancel', 409, 'already_terminal', notFound, { schema: 'AlreadyTerminal', body: { reason: 'already_terminal', runId: 'run', executionStatus: 'terminal', terminalOutcome: 'succeeded' } }),

  row('rerun', 401, 'identity_required', unavailable, { unpinned: AUTHENTICATION }),
  row('rerun', 400, 'invalid_request', invalidResourceRequest, { schema: 'InvalidRequest' }),
  row('rerun', 404, 'not_found', notFound, { schema: 'RunNotFound' }),
  row('rerun', 409, 'rerun_unavailable', answer(409, 'WORKFLOW_RERUN_UNAVAILABLE', 'Execution cannot be run again'), { schema: 'RerunUnavailable' }),

  row('decision', 401, 'identity_required', answer(502, 'WORKFLOW_BACKEND_INVALID_RESPONSE', 'Invalid workflow backend response'), { unpinned: AUTHENTICATION }),
  row('decision', 400, 'invalid_request', invalidResourceRequest, { schema: 'InvalidRequest' }),
  row('decision', 404, 'not_found', notWaiting, { schema: 'RunNotFound' }),
  row('decision', 409, 'not_waiting', notWaiting, { schema: 'NotWaiting' }),
  row('decision', 409, 'already_decided', answer(409, 'ALREADY_DECIDED', 'Already decided by actor-b at 2027-01-01T00:00:00Z', { decidedBy: 'actor-b', decidedAt: '2027-01-01T00:00:00Z' }),
    { schema: 'AlreadyDecided', body: { reason: 'already_decided', decidedBy: 'actor-b', decidedAt: '2027-01-01T00:00:00Z' } }),
]);
