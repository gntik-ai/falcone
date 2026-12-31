# Backup & Restore

Falcone has two backup layers:

- **Tenant-level artifacts** for tenant resources and restore workflows.
- **Platform backup evidence** for Helm state, Kubernetes Secrets, External Secrets/OpenBao state,
  and rollback support during platform migrations.

Use both layers for disaster recovery. Tenant artifacts are not a replacement for infrastructure
backups of PostgreSQL, DocumentDB, Kafka, SeaweedFS, OpenBao, and PersistentVolumes.

## Tenant-level restore

## Per-tenant artifact

A tenant backup is a multi-domain artifact. A restore can target all or a **subset** of domains:

| Domain | Contents |
| --- | --- |
| `iam` | Members, roles, service accounts |
| `postgres_metadata` | Relational schema/metadata |
| `mongo_metadata` | Document collections metadata |
| `kafka` | Topics / event config |
| `storage` | Object storage layout |

## Restore flows (verified by the suite)

- **Full restore on an empty tenant** — the golden path (`E1`).
- **Partial restore** — restore only selected domains, e.g. `iam + postgres_metadata`, or `kafka + storage` (`E2`).
- **Restore with conflicts** — e.g. an IAM role-name collision is detected and handled rather than silently overwriting (`E3`).
- **Degraded artifact** — a domain marked `not_available` (e.g. `mongo_metadata`) is handled without failing the whole restore (`E4`).
- **Format migration** — older artifact formats are migrated on restore (`E5`).

## Safety guarantees

The suite pins several operational invariants:

- **Tenant-ID mismatch** — restoring into a different tenant runs a **preflight** that proposes an identifier map; the restore only proceeds with that mapping, so resources are never silently grafted onto the wrong tenant (`EC2`).
- **Concurrent restore is blocked** — a second concurrent restore for the same tenant gets **`409 Conflict`** (`EC3`).
- **Partial failure & retry** — if one domain fails (e.g. Kafka), the operation can be retried to completion (`EC1`).
- **Max-size artifact** — large artifacts are handled without truncation or timeout (`EC4`).
- **Suspended tenant** — reprovision/restore on a suspended tenant is rejected or explicitly skipped (`EC5`).

## Running the restore workflow

```bash
npm run test:e2e:restore
```

This drives the restore behaviour against the workflow harness and can write a suite manifest report.

## Platform backup and rollback evidence

The all-core platform migration scripts under
`scripts/system-changes/make-all-services-core/` provide the current repo-grounded platform backup
and rollback workflow:

| Script | Purpose |
| --- | --- |
| `backup-kv.sh` | Create a backup archive for platform KV/Secrets and migration evidence. |
| `parity-check.sh` | Check source/target parity without mutating the install when run with `--dry-run`. |
| `migrate-platform-secrets.sh` | Migrate platform secrets with `--dry-run` or `--apply`. |
| `diff-rollout.sh` | Render/diff a rollout against a chart path. |
| `restore-kv.sh` | Restore from a backup archive, with `--dry-run`, `--apply`, and optional Helm rollback support. |

Create a platform backup archive:

```bash
scripts/system-changes/make-all-services-core/backup-kv.sh \
  --output /secure/path/falcone-kv-backup.tgz
```

Run a parity check before changing the platform:

```bash
scripts/system-changes/make-all-services-core/parity-check.sh --dry-run
```

Dry-run a restore:

```bash
scripts/system-changes/make-all-services-core/restore-kv.sh \
  --backup /secure/path/falcone-kv-backup.tgz \
  --dry-run
```

Apply a restore only after reviewing the dry-run output:

```bash
scripts/system-changes/make-all-services-core/restore-kv.sh \
  --backup /secure/path/falcone-kv-backup.tgz \
  --apply
```

When a Helm rollback is required, include the rollback flag and, if needed, a revision:

```bash
scripts/system-changes/make-all-services-core/restore-kv.sh \
  --backup /secure/path/falcone-kv-backup.tgz \
  --apply \
  --helm-rollback \
  --revision <helm-revision>
```

> [!DANGER]
> Do not use this Helm-rollback option across a webhook signing master-key adoption, rotation,
> recovery, or finalization. A historical revision may expose the old literal key and can point the
> application at a key that does not decrypt the restored database. Use the fixed chart's forward
> replay/recovery procedure in the
> [Webhook Signing Master-Key Lifecycle Runbook](/operations/webhook-signing-key-lifecycle).

## Recommended practice

- Schedule per-tenant backups so each tenant can be restored independently — this is what keeps restore from being an all-or-nothing platform operation.
- Always restore through the preflight when the target tenant differs from the source, so identifiers are remapped rather than colliding.
- Treat the underlying backends (PostgreSQL, the FerretDB + DocumentDB document store, object storage, Kafka) with your standard infrastructure backup tooling in addition to the tenant-level artifact, for full disaster recovery. The document store's durable state lives in the DocumentDB engine's PostgreSQL volume, so back it up as a Postgres instance.
- Back up Helm values, rendered manifests, Kubernetes Secrets, ExternalSecret resources, OpenBao KV
  state, and PersistentVolumes before chart upgrades or migration scripts.
- Do not paste real credentials into issue comments, docs, or terminal transcripts. Use placeholders
  when sharing evidence.
- Couple every backup containing `webhook_signing_secrets` with the matching current/recovery Secret
  identity and protected custody version. The generic KV archive is secret-bearing recovery custody,
  not audit evidence, and does not replace the PostgreSQL backup.

## Flows and Functions

Treat the following as one recovery set with a recorded backup time. Preserve tenant and workspace
IDs; copying only the visible flow definitions or Function source omits the durable execution state.

| Resource | Restore together |
| --- | --- |
| Control-plane PostgreSQL (`DB_URL`) | Workspaces, Functions, version history, backend selections, active revision bindings, builds, preparations, settings, secret names and allowed hosts, calls, results, and waiting background inputs |
| Executor metadata PostgreSQL (`CONTROL_DB_URL`, falling back to its data DSN) | Flow definitions and versions, trigger registrations and pause state, native schedules and occurrences, public webhook addresses and deliveries, event delivery state, native run mappings, execution credentials, and audit outbox |
| Workflow engine database | The engine's own durable runs and pending work; use its backup procedure and align its recovery point with Falcone's |
| Private Function artifact bucket (`FUNCTIONS_NATIVE_ARTIFACT_BUCKET`) | Every component and its signature, provenance and supporting objects, retaining object keys and bytes; configure the copy to use a separate bucket |
| Workspace secret store | OpenBao KV v2 at `{mount}/data/falcone/workspace-secrets/{tenantId}/{workspaceId}/{name}`, including KV metadata and versions; the mount is `BAO_KV_MOUNT` (legacy `VAULT_KV_MOUNT`), default `secret` |
| Flow trigger key (`FLOW_TRIGGER_SECRET_KEY`) | The same key that encrypted the restored per-trigger signing secrets; a different key cannot authenticate an existing webhook |
| Control-plane master key (`WEBHOOK_SIGNING_KEY`, `WEBHOOK_SIGNING_KEY_ID`) | The matching key material and identity, including recovery custody from the webhook lifecycle runbook; this key also derives the key encrypting waiting Function inputs |

Retain the Function artifact signing and verification key configuration, including
`FUNCTIONS_NATIVE_SIGNING_KEY_ID` and the protected key mounted at
`FUNCTIONS_NATIVE_SIGNING_KEY_PATH` when operator component signing is used. Retain the trusted
public keys and identities used between Falcone, the Function pool and the workflow engine.
Do not export secret values into a run report. Missing workspace secret values must produce
`SECRET_NOT_FOUND` or `SECRET_UNAVAILABLE`; an empty replacement is not a recovery strategy.
Tenant data buckets, workspace databases and Kafka data needed by the workload are also part of
its recovery set. An artifact bucket backup does not include them.

### Backups made before the revision validator correction

Start the corrected control plane once before taking a new backup. Its startup migration 126
updates `falcone_revision_schema_valid(jsonb,jsonb)` to retain its defining schema's search path.
Older dumps contain a validator whose recursive calls fail during `pg_restore` with
`function falcone_revision_schema_valid(jsonb, jsonb) does not exist`.

For an older custom-format dump, keep all services stopped and restore into a new empty database.
Restore pre-data first, then capture the validator's schema in its function configuration before
loading rows and constraints. For the standard `public` schema, with PostgreSQL connection
variables pointing to the copy and `DUMP` pointing to the archive:

```sh
pg_restore --exit-on-error --section=pre-data --dbname="$PGDATABASE" "$DUMP"
psql --set=ON_ERROR_STOP=1 --dbname="$PGDATABASE" <<'SQL'
SET search_path TO public;
ALTER FUNCTION public.falcone_revision_schema_valid(jsonb,jsonb) SET search_path FROM CURRENT;
SQL
pg_restore --exit-on-error --section=data --dbname="$PGDATABASE" "$DUMP"
pg_restore --exit-on-error --section=post-data --dbname="$PGDATABASE" "$DUMP"
```

If the installation uses a different schema, substitute that schema in both SQL statements.
This preserves the old function body while fixing its recursive lookup. The restore-copy test
exercises this procedure with an older-function dump and compares every application row.
Continue with the isolated recovery order below before starting services.

### Restore order and inspection without execution

1. Isolate the copy from live ingress, event producers, original buckets, secret stores, engine
   endpoints and outbound workload destinations. Keep the control plane, executor and engine
   workers stopped. Stopping only the engine workers is insufficient: the control plane starts
   background Function calls, and the executor starts schedule and event recovery when they boot.
2. Restore the control-plane and executor databases into empty, separate targets, then the engine
   database using the engine's procedure. Restore required database roles and grants as well.
3. Copy the bucket objects into a separate bucket and check their digests. Restore the matching
   workspace secret paths and protected key material. Point the copy's configuration at these
   targets; never let an inspection copy fall back to the original stores.
4. Before starting either Falcone service, pause starts in the copied database. For native flows,
   use an administrative connection to the executor metadata database while all services are
   stopped, and commit the following transaction. Preserve the original pause states separately
   if the copy will later resume service.

   ```sql
   BEGIN;
   INSERT INTO flow_trigger_pause_state (tenant_id, workspace_id, flow_id, paused)
   SELECT tenant_id, workspace_id, flow_id, true FROM flow_definitions
   ON CONFLICT (tenant_id, workspace_id, flow_id) DO UPDATE SET paused = true;
   UPDATE flow_schedules SET paused = true;
   UPDATE flow_trigger_registrations SET paused = true;
   UPDATE flow_public_hooks SET paused = true;
   COMMIT;
   ```

   For Temporal-backed flows, also pause the restored schedules in Temporal before the executor
   can connect. Keep event consumption and webhook ingress disabled. Pausing new starts does not
   cancel already admitted deliveries or background Function calls. For inspection with **no
   execution**, leave both Falcone services and engine workers stopped and inspect database rows
   and bucket objects through read-only administrative tools. There is no general read-only
   control-plane startup switch that makes its HTTP API safe for this purpose.
5. For a recovery intended to execute work, verify the isolated dependencies and restore the
   desired pause states, then start the control plane and executor. They can immediately dispatch
   work. Start the engine's workers afterwards. Re-enable ingress and events only after checking
   the recovered state and deciding which external effects can safely repeat.

### Work that can happen again

Work performed after the backup is absent from the copy. Replaying a webhook, an event or a
schedule can repeat an external side effect even if it succeeded on the original installation.
Use workload-level idempotency at external destinations; database restoration cannot undo those
side effects. Schedule recovery is bounded by each trigger's catch-up window and durable occurrence
identity; a paused schedule should not start work.

A background Function call still recorded as accepted can be dispatched from the copy once if its
waiting input can be decrypted and it is within the ten-minute waiting limit. Older accepted calls
end as not started and are not sent. A call recorded as running whose claim expires ends as
`result_unknown` and is not sent again: its external effects may already have occurred. Review that
outcome before deciding to make a new call. A backup taken before an original call was sent can
still contain an accepted row, so restoring it can repeat effects performed after that backup.

The dedicated database test command is `pnpm test:restore-copy`, gated by
`RESTORE_COPY_TEST_DATABASE_URL`. It requires a real PostgreSQL server and `pg_dump` and `pg_restore`
clients at least as new as that server. Without the variable it skips; with it, an absent or older
client fails explicitly. Do not treat a skipped run as restore evidence.

The test uses real PostgreSQL, dump/restore clients, HTTP domain handlers and recovery runners.
Object storage and OpenBao use repository fakes. Engine admission and status, HTTP identity,
builder Jobs with synthetic components, Function worker execution and token issuance are doubles.
It verifies persisted state, artifact digests and dispatch recovery; it does not certify execution
of guest code or restoration of the engine's own database, which is covered in falcone-workflow.
This covers the RC 1 recovery portion of #2082 and #1998; both issues remain open.
