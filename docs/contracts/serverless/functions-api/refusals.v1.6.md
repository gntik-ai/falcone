# Synchronous invoke refusals 1.6.0

The compatible [OpenAPI revision](openapi.v1.6.yaml) retains 1.5.0 and adds
`503 busy`, `detail.reason: at_capacity`, `retryable: true`, and `Retry-After: 1`
when the native worker remains full or unreachable after bounded waiting.
The Function did not run; its activation is recorded as refused.
[Fixtures](refusals.v1.6.json) retain the earlier refusals and add `worker_busy`.
