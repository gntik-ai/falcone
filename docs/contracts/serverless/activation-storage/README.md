# Activation storage v1 (STO-03.t1)

Falcone owns this schema in its existing metadata PostgreSQL database.
The existing `apps/control-plane/tenant-store.mjs::ensureSchema` owner/runner
applies `apps/control-plane/migrations/002-activation-acceptance.sql` after
creating the legacy activation and workspace tables. The migration is forward
only and repeatable; its statements execute as one atomic PostgreSQL query.
This implements the ownership direction in
[serverless ADR 0009](https://github.com/gntik-ai/falcone-serverless/blob/main/docs/adr/0009-schema-migration-ownership.md),
whose status remains Proposed; this issue authorizes the Falcone schema change.
No runtime performs DDL and no invocation or relay is wired by this change.

## Exact insert contract

All listed columns are **NOT NULL**. Identifiers use Falcone's `TEXT` convention,
not PostgreSQL UUID columns. JSON values use `JSONB`; timestamps use `TIMESTAMPTZ`.
The logical names map to these physical tables in the metadata schema:

| Logical record | Physical table | Columns and types |
| --- | --- | --- |
| activation | `fn_activations` | `activation_id TEXT`, `tenant_id TEXT`, `workspace_id TEXT`, `status TEXT`, `payload JSONB`, `created_at TIMESTAMPTZ` |
| dedup | `activation_dedup` | `tenant_id TEXT`, `workspace_id TEXT`, `idempotency_key TEXT`, `activation_id TEXT`, `created_at TIMESTAMPTZ` |
| activation_outbox | `activation_outbox` | `outbox_id TEXT`, `tenant_id TEXT`, `workspace_id TEXT`, `activation_id TEXT`, `event_type TEXT`, `payload JSONB`, `created_at TIMESTAMPTZ`, `delivery_state TEXT` |

`activation_id` and `outbox_id` retain globally unique primary keys. The activation
also has a unique index on `(tenant_id, workspace_id, activation_id)`.
Dedup has exactly `UNIQUE (tenant_id, workspace_id, idempotency_key)`; contention
produces SQLSTATE `23505`. Both child tables reference the activation through
`FOREIGN KEY (tenant_id, workspace_id, activation_id)`. The activation additionally
references authoritative workspace ownership through `(tenant_id, workspace_id)`
to `workspaces(tenant_id, id)`. Foreign keys use the default `NO ACTION` behavior.
No accepted-work deletion cascade or retention job is introduced. Existing explicit
administrative tenant/workspace purges delete child rows before activations;
tenant purge also supports the legacy table without `tenant_id`.

All `created_at` fields default to `NOW()`. Activation `payload` defaults to `{}`
for legacy writers; new admission supplies the accepted request payload.
`status` remains unrestricted text to preserve existing statuses; admission uses
`accepted`. Outbox `event_type` is text, with `activation.accepted` for admission.
Outbox payload is required and has no default. `delivery_state` defaults to
`pending` and accepts `pending`, `delivered`, or `failed`.

[serverless #393](https://github.com/gntik-ai/falcone-serverless/issues/393)
requires scoped activation/dedup/outbox records but specifies no delivery column
names or state enumeration. These are the v1 publication fields; `delivered`
means acknowledged publication, and `failed` means retained for operator review.
Do not confuse them with `flow_audit_outbox`'s lifecycle-audit delivery fields.
Retry scheduling, inbox processing, fenced leases, dispatch and retention remain
future work requiring additive Falcone migrations and coordinated contracts.
There is no reference transaction helper in this schema change.

## Admission and scope

The three inserts in
[Falcone #1331](https://github.com/gntik-ai/falcone/issues/1331) can use precisely
the listed columns without DDL. Its corrected schema predecessor is
**Falcone #2142 (STO-03.t1)**, replacing the stale `#1284` dependency.
Keep #1331 held until this schema is merged and verified available.

On one checked-out application connection, start a transaction and set
transaction-local `app.tenant_id` and `app.workspace_id` from verified admission
context, then insert activation, dedup and outbox and commit. Return accepted
only after commit. Roll back on any failure, including `23505`. Admission and
transaction helpers belong to #1331, not this migration.

All three tables enable and force RLS. Every policy checks both scope fields on
reads and writes. Unfiltered reads return only the active scope; absent, empty,
or partially missing scope returns no rows and rejects inserts. Cross-scope
updates/deletes see no target rows; moving visible rows outside scope is denied.
The application role must be `NOSUPERUSER NOBYPASSRLS`, with only required DML
privileges, and cannot own or alter the schema policies. GUCs are a trusted
application boundary: arbitrary SQL clients able to set them are not an identity
verification mechanism. Never derive them from payload fields or reuse
session-level scope across pooled requests. Role provisioning/grants remain
with the existing deployment owner; this migration grants no new privileges.

## Upgrade compatibility

Legacy activation fields, primary keys and statuses remain intact. Historical
`created_at` copies `started_at`; historical payloads become `{}`. Tenant backfill
uses only `workspaces.id -> tenant_id`. Missing, ambiguous or inconsistent
ownership aborts the whole migration; operators must repair authoritative
ownership before retrying. It never picks an arbitrary owner or drops rows.
The composite workspace foreign key keeps that relationship valid afterward.

Existing `insertFnActivation` column lists remain valid: an invoker-rights insert
trigger resolves omitted tenant IDs through authoritative workspace ownership.
Legacy roles using that path need workspace read access. Explicit tenant IDs
are checked by the workspace foreign key. `resource_id` becomes nullable so the
six-column admission insert is possible; legacy inserts still supply it.
Existing result/log/timing fields are preserved. Existing privileged internal
writers continue working; non-bypass application writers must supply verified
transaction-local scope, including on legacy paths. Do not switch runtime roles
or traffic as part of this schema rollout.

## Deployment, evidence and rollback

Use the existing control-plane schema pipeline with its DDL owner/BYPASSRLS
connection. Require tenant-isolation review before rollout. Verify staging
health and existing activation writes before downstream admission wiring.
Record migration `002-activation-acceptance`, database/deployment identity, schema
owner and application role attributes, required column types/nullability,
scoped unique indexes, composite foreign keys, `relrowsecurity` and
`relforcerowsecurity`, and application-role scope probes.

The real ephemeral PostgreSQL regression suite is
`tests/unit/activation-acceptance-postgres.test.mjs`, discovered by
`pnpm test:unit` when `DATABASE_URL` is set. It also registers through the existing
`tests/integration/http-idempotency-postgres.test.mjs` entry point, whose CI job
provides `HTTP_IDEMPOTENCY_TEST_DATABASE_URL` and requires real PostgreSQL with
`HTTP_IDEMPOTENCY_TEST_REQUIRED=1`. Missing required database configuration fails
that gate; ordinary unit runs without a database skip these integration cases.
The database role needs permission to create isolated schemas and a temporary
non-bypass role. Both entry points are guarded in
`tests/unit/serverless-test-discovery.test.mjs`.
Maker verification on PostgreSQL 16 passed fresh and representative upgrade
runs through `ensureSchema`, runner reruns, authoritative backfill rejection,
column/constraint/RLS introspection, legacy inserts, atomic commit/rollback,
concurrent `23505`, distinct-scope keys, foreign references and application-role
scope tests. This is local evidence, not a claim of staging deployment.

If verification fails, keep additive tables and data and leave admission
unwired. No automatic deletion, destructive reverse migration, traffic switch
or retirement is provided. Restore and any destructive remediation remain the
administrator's responsibility.
