# Synchronous invoke refusal mapping 1.5.0

This version adds a 409 `FUNCTION_NOT_BUILT` refusal when a native Function has no
active revision binding. Its message is `This Function has no built version yet.`
The response has an empty detail and is not retryable. No activation is admitted.
A bound revision that is missing or outside the verified scope retains the 404
`GW_REVISION_UNAVAILABLE` refusal. Other 1.4.0 refusals remain unchanged.

`refusals.v1.5.json` defines the envelopes and `openapi.v1.5.yaml` the response schema.

Source Function action responses also carry `servingRevisionId` and `latestBuild`.
Without a serving binding, `activeVersionId` is null and status/provisioning state
is `building` or `build_failed`. Latest build diagnostics include message and line;
an older serving revision is reported by `previousVersionServing`.
