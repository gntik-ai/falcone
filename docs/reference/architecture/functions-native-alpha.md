# Per-function native alpha

Issue #2161 adds an opt-in operator API. **#1435 stays open for the
classification gate and bulk selection.** This alpha substitutes an operator
allow-list for classification and accepts only `wasm`; OCI is never a default.

`FUNCTIONS_NATIVE_ALPHA` defaults to off. Enable it with the literal `true` in
staging values only, and set `FUNCTIONS_NATIVE_ALPHA_ALLOWLIST` to comma-separated
function resource IDs. Do not enable it in production values. No chart values
are changed in this repository.

Platform tokens need a verified `platform_operator`, `platform_admin`, or
`superadmin` role plus tenant and singular workspace bindings. Request fields,
query parameters and headers cannot select another tenant or workspace.

GET and PUT `/v1/platform/functions/{actionId}/backend-selection` read and set one
selection. PUT requires `backend` (`native` or `knative`), `targetMode: "wasm"`,
and `generation` equal to the last read generation. An unselected function reads
as Knative at generation zero. Successful writes increment generation and record
the verified subject and database time. Stale writes return 409. Both directions
require allow-list membership. The public function record is unchanged.

This alpha records selection intent only. Invocations continue through Knative.
Native execution requires a separate isolated backend with CPU, memory and
egress limits before selection can control invocation routing.

Apply `apps/control-plane/migrations/003-function-backend-selection.sql` through
the existing control-plane schema startup. For staging verification, snapshot the
public function read, GET its selection, PUT native with that generation, GET the
new generation, then PUT Knative with the new generation. Compare the public read
with the snapshot, including permissions, versions and activation history.
Invocations add activation history normally.

Rollback by disabling the switch: the API returns 404 before authentication and
selection reads return Knative without querying the table. To revert the merge,
apply `003-function-backend-selection.down.sql`; no other record depends on the
selection table.
