# Failed-run continuation compatibility

The supplied engine is falcone-workflow `0d48a35`. The implementation follows
`packages/engine-api/openapi/run-controls.yaml`, `runs.yaml`, and the saved graph
continuation behavior in that revision.

## Contract differences

- The engine ignores `repeatUnknown` without `from`, including in idempotency
  comparisons. Falcone rejects it with HTTP 400, as required by its public API.
- The engine receipt uses `rerunOf` (an engine run id). Falcone returns
  `retriedFrom` (a public execution id), plus `continued: true`.
- `resumedFrom` names the initial steps restarted, rather than the kept steps.
  Kept engine nodes have `reused: true`; their events, outputs and times are
  inherited. Saved-run previews are estimates, not admission promises.
- Engine refusal reasons are `run_not_failed`, `child_run`, `state_unavailable`,
  `start_request_unavailable`, `unsupported_plan`, and `outcome_unknown`.
  Falcone maps these to `RUN_NOT_FAILED`, `RUN_IS_CHILD`, `RUN_NOT_RESUMABLE`
  (the three unavailable-state/request/plan reasons), and `RUN_OUTCOME_UNKNOWN`.
  Unknown outcomes carry `stepIds`.
- Engine node child links use `children: [{runId, index?}]`. The public console
  retains its existing `childRun` and loop-item links for newly executed steps.
  Reused sub-flow steps and reused map items intentionally omit child links:
  the engine does not re-parent children or list them on reused nodes. This also
  applies when continuing a continuation; no ancestry-based link is inferred.

## Preview regression snapshots

`tests/fixtures/workflow-continuation-previews.json` contains the supplied
interpreter's event logs, the graph-node projection used by its `/nodes` route,
and the independent `continuation().resumedFrom` result. Item events carry only
the engine's occurrence `nodeId`, without invented parent or index fields.
`tests/support/record-continuation-previews.mjs` regenerates these snapshots from
a compiled graph directory of engine `0d48a35`. The route tests serve the snapshots
through the fake engine's `/nodes` and `/events` endpoints, then compare both kept
and restarted steps with these engine results.

## Rollback

Switch off or revert the continuation route behavior, the contract's new request
body and the console's continuation buttons. Keep the compatible reader
(`readCompatibleRunView` in `workflow-backend.mjs`) so existing continued runs
remain readable; no separate backport to `ff8b72b` or runtime switch is needed.
After a full revert, the older code answers HTTP 502
`WORKFLOW_BACKEND_INVALID_RESPONSE` for continued runs until the compatible reader
is restored. The runs themselves stay stored.

No deployment or queue action is part of this change.
