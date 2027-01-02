# Start Here: DevOps / Operator

Use this path when you own the cluster, registry, storage classes, exposure, security context, or
backup plan.

## Source of truth

The deployment source is the sibling Helm chart:

```text
../falcone-charts/charts/in-falcone
```

The C-25 chart source in `Chart.yaml` is `0.3.1`. Use it only with a compatible control-plane image
and after its release/live-verification gates complete. The chart is published as:

```text
oci://ghcr.io/gntik-ai/charts/in-falcone
```

The repo-local install convention is to clone `falcone-charts` as a sibling of this application
repository:

```bash
git clone https://github.com/gntik-ai/falcone-charts.git ../falcone-charts
helm dependency build ../falcone-charts/charts/in-falcone
```

## Choose an install path

| Target | Guide | Exposure object | Platform values |
| --- | --- | --- | --- |
| Local evaluation on kind | [Quickstart: kind](/guide/quickstart) | Port-forward for the quickstart, Ingress render for public surface | `values/dev.yaml`, `values/platform-kubernetes.yaml`, `values/profiles/all-in-one.yaml` |
| Remote Kubernetes | [Kubernetes Install](/operations/kubernetes-install) | `Ingress` | `values/prod.yaml`, `values/platform-kubernetes.yaml`, profile values |
| OpenShift | [OpenShift Install](/operations/openshift-install) | `Route` | `values/prod.yaml`, `values/platform-openshift.yaml`, profile values |
| OpenShift with internal Harbor | [OpenShift Install](/operations/openshift-install#openshift-with-harbor-or-air-gap) | `Route` | OpenShift values plus `deploy/openshift/values-openshift.yaml` |

The [legacy `0.3.0` plain-manifest reference](/operations/openshift-airgapped-harbor) is not a
supported C-25/chart `0.3.1` install or upgrade path. Use the matched Helm/OpenShift path for new,
fresh, and already Helm-managed deployments and the
[Webhook Signing-Key Lifecycle runbook](/operations/webhook-signing-key-lifecycle); copying only a
newer image into the legacy manifests is unsafe and unsupported. No supported or safely rehearsed
resource-import path moves a manual installation into Helm. Existing manual `0.3.0` installations
must remain pinned to `0.3.0` and continue their existing manual process until a separate
manual-to-Helm migration is approved and rehearsed.

## Required cluster decisions

Before installing, decide:

- Namespace or Project name.
- Whether Helm may create the namespace (`--create-namespace`, `global.createNamespace=true`) or
  whether your platform team pre-creates it (`global.createNamespace=false`).
- Exposure kind: Kubernetes `Ingress`, Kubernetes `LoadBalancer`, or OpenShift `Route`.
- Storage class for stateful services.
- Image source: public registries, a private registry, or an air-gapped Harbor mirror.
- Whether External Secrets Operator and OpenBao are installed by this chart or managed externally.

The chart rejects disabling core services with legacy `<component>.enabled=false` overrides. Tune
replicas, storage, image locations, security contexts, and external-service-compatible secret
references instead.

## Readiness checklist

Use these checks after install:

```bash
kubectl -n falcone get pods
kubectl -n falcone wait --for=condition=complete job/falcone-in-falcone-bootstrap --timeout=15m
kubectl -n falcone rollout status deploy/falcone-control-plane --timeout=5m
kubectl -n falcone rollout status deploy/falcone-control-plane-executor --timeout=5m
kubectl -n falcone rollout status deploy/falcone-web-console --timeout=5m
```

On OpenShift, use `oc` with the same resource names:

```bash
oc -n falcone get route
oc -n falcone wait --for=condition=complete job/falcone-in-falcone-bootstrap --timeout=15m
oc -n falcone get pods
```

## Record retention on staging

Only the operator configures record retention. Keep it disabled outside the approved
staging deployment. The chart in the companion `falcone-charts` repository must pass
these environment variables to `control-plane`:

| Variable | Default | Meaning |
| --- | --- | --- |
| `RECORD_RETENTION_DAYS` | `0` | Keep all records at `0`; otherwise an integer from `7` to `3650` for ended Function calls and eligible completed builds. |
| `RECORD_RETENTION_MODE` | `report` | `report` counts candidates without deleting; `delete` permits removal. |

Invalid values stop service startup.

The control-plane worker runs every 30 seconds, processing one workspace at a time.
Each table loses at most 500 rows in a round. Both modes advance to the next
workspace after every round, so a busy workspace cannot starve other tenants.
Sweeps repeat, revisiting any remaining backlog until no eligible records remain.
A busy or failing batch is retried on the next sweep; other batches still run.
Round logs preserve committed counts and include only fixed failure codes, never
error messages or identifiers.
Report mode counts the full eligible backlog for each workspace without the
500-row deletion limit, then advances to the next workspace. It does not sum repeated reports into a
removed-record counter. The `record-retention-round` JSON log contains counts by table
and no record identifiers. Round logs and daily audit entries explicitly include
`notCovered: ['flow_runs', 'flow_run_calls']`: Flow runs and their calls are not
covered by the report counts or cleanup yet. `falcone_records_removed_total{table="..."}` on the
control-plane metrics endpoint counts successful removals in this process only.

The worker currently handles Function calls without a Flow run, their deduplication,
outbox and ended background-call rows, and eligible completed Function builds.
Open calls, keys younger than 24 hours, the newest build of an existing Function, builds referenced by an
existing version or serving route, and builds with pending runtime cleanup remain.
Run-associated calls and Flow records remain pending engine-checked run cleanup.
`flow_start_receipts` is retained: the current runtime writes it but has no direct
reader of its `result`; `flow_backend_locators` references it through a foreign
key. Receipts also have no creation timestamp from which to enforce the minimum
24-hour replay window. Do not remove receipts independently of their locators.
Provisioning operations, outbound webhook deliveries, other new RC 2 tables and
tables outside the approved inventory remain outside this worker. Existing
schedule-occurrence, hook-delivery, Flow audit-outbox and event-delivery cleanup
continues independently, including when `RECORD_RETENTION_DAYS=0`.
One `platform.record-retention.daily` security audit entry summarizes each completed
UTC day on a subsequent worker round. It includes the last reported backlog snapshot
per workspace and the day's committed removal totals by table, without record IDs.
Repeated reports replace snapshots; failed transactions do not add removals. Summary
accounting survives restarts, and a failed audit append is retried atomically.
The worker deletes detailed `record_retention_counts` rows in the same transaction
that appends their daily audit event. Delete batches store only nonzero counts.
Tenant purges also remove their detailed count rows. The daily completion markers
in `record_retention_days` and the security audit entries remain.
No daily entry is finalized while retention is disabled at `0`; pending summaries
resume when retention is enabled again.

Start staging in `report`. Compare reported backlog counts with database counts using
the same eligibility conditions, including `fn_activations`, and
verify that no rows disappear. The activation tables enforce row level security:
inspection must set both tenant and workspace, using an ordinary application role.
Only the administrator switches to `delete` after the deployment checks pass.

To stop further removal, set `RECORD_RETENTION_DAYS=0` and restart the service, or
revert the deployment. Existing cleanup of schedules, hooks and secret attempts is
unchanged. Removed records return only from a backup. **Start a restored copy in
`report` mode before its first startup**; with `delete`, its old eligible records
can disappear again in the first round. Retention indexes may remain after rollback.

## Operations next steps

- [Helm Configuration](/operations/helm-configuration) for values layering and supported profiles.
- [Kubernetes Install](/operations/kubernetes-install) for remote Kubernetes.
- [OpenShift Install](/operations/openshift-install) for Route, restricted-v2, and Harbor guidance.
- [Backup & Restore](/operations/backup-restore) for tenant and platform backup evidence.
- [Webhook Signing Master-Key Lifecycle](/operations/webhook-signing-key-lifecycle) for the
  version-coupled install, legacy adoption, rotation, recovery, finalization, and secret-safe
  evidence procedure.
