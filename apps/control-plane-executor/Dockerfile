# Control-plane executor service (change: add-control-plane-executor).
# Build from the REPO ROOT so the executor's relative import of the adapter plan
# builders (apps/control-plane-executor/src/runtime -> ../../../../packages/adapters/src) resolves:
#   docker build -f apps/control-plane-executor/Dockerfile -t in-falcone-control-plane-executor:0.7.0 .
#
# Base image is overridable for disconnected / private-registry builds (issue #929):
# pass `--build-arg NODE_BASE_IMAGE=<registry>/library/node:22-alpine` (e.g. a Harbor
# mirror). The default preserves the current Docker Hub base, so connected builds and
# release-images.yml are unchanged.
ARG NODE_BASE_IMAGE=node:22-alpine
FROM ${NODE_BASE_IMAGE}

WORKDIR /app

# Install runtime deps at /app/node_modules so they are accessible from ALL paths
# under /app (including packages/internal-contracts, packages/webhook-engine, etc.
# which are copied as sibling directories and may import shared packages).
# Node ESM resolution walks UP from the importing file's directory; placing
# node_modules at /app ensures it is reached regardless of which sub-tree the
# import originates from.
COPY apps/control-plane-executor/package.json /app/package.json
RUN npm install --omit=dev --no-package-lock

# App sources + the adapter plan-builder layer the executor imports. The Mongo data
# adapter loads internal-contracts (JSON read at runtime), so ship that src too.
# The flows-related modules import from:
#   - apps/workflow-worker/src/activities/catalog-names.mjs (task-type names)
#   - packages/audit/src/flow-lifecycle-events.mjs (lifecycle event builder)
#   - packages/webhook-engine/src/ (webhook signing)
#   - packages/workspace-docs-service/ (console workspace docs route)
COPY apps/control-plane-executor/src /app/apps/control-plane-executor/src
COPY apps/control-plane/workspace-authz.mjs /app/apps/control-plane/workspace-authz.mjs
COPY apps/control-plane/model-authz.mjs /app/apps/control-plane/model-authz.mjs
COPY apps/control-plane/knative-runtime.mjs /app/apps/control-plane/knative-runtime.mjs
COPY apps/control-plane/vault-secrets.mjs /app/apps/control-plane/vault-secrets.mjs
COPY apps/control-plane/audit-writer.mjs /app/apps/control-plane/audit-writer.mjs
COPY apps/control-plane/audit-store.mjs /app/apps/control-plane/audit-store.mjs
COPY apps/control-plane/audit-hash.mjs /app/apps/control-plane/audit-hash.mjs
COPY apps/control-plane/runtime-cleanup-repository.mjs /app/apps/control-plane/runtime-cleanup-repository.mjs
COPY apps/control-plane/function-background-store.mjs /app/apps/control-plane/function-background-store.mjs
COPY apps/control-plane/function-secret-attempts.mjs /app/apps/control-plane/function-secret-attempts.mjs
COPY apps/control-plane/kc-admin.mjs /app/apps/control-plane/kc-admin.mjs
COPY apps/control-plane/social-providers.mjs /app/apps/control-plane/social-providers.mjs
COPY apps/control-plane/keycloak-public-base.mjs /app/apps/control-plane/keycloak-public-base.mjs
COPY scripts/backfill-tenant-realm-audience.mjs /app/scripts/backfill-tenant-realm-audience.mjs
COPY packages/observability /app/packages/observability
COPY packages/adapters/src /app/packages/adapters/src
COPY packages/internal-contracts/src /app/packages/internal-contracts/src
# The browser-compatible CEL parser imports pinned internals through this package-local path.
RUN ln -sfn /app/node_modules /app/packages/internal-contracts/node_modules
RUN node --input-type=module -e "await import('/app/packages/internal-contracts/src/flow-definition-validator.mjs'); await import('/app/packages/internal-contracts/src/index.mjs')"
# Realtime executor (add-ferretdb-realtime-cdc-remediation #460) imports the shared logical-
# replication modules (WalReplicationClient/CollectionCatalog/provisionLogicalReplication) from the
# CDC bridge. Node resolves their deps (pg-logical-replication, bson — declared in this image's
# package.json) from /app/node_modules via the upward walk.
COPY packages/mongo-cdc-bridge/src /app/packages/mongo-cdc-bridge/src
COPY apps/workflow-worker/src/activities/catalog-names.mjs /app/apps/workflow-worker/src/activities/catalog-names.mjs
COPY apps/workflow-worker/src/activities/llm-batch-schema.mjs /app/apps/workflow-worker/src/activities/llm-batch-schema.mjs
COPY packages/provisioning-orchestrator/src /app/packages/provisioning-orchestrator/src
COPY packages/audit/src /app/packages/audit/src
COPY packages/webhook-engine/src /app/packages/webhook-engine/src
COPY packages/workspace-docs-service/actions /app/packages/workspace-docs-service/actions
COPY packages/workspace-docs-service/src /app/packages/workspace-docs-service/src

COPY docs/contracts/workflow/upstream/packages/engine-api/contracts/engine-run-v1-alpha2/schema.json /app/docs/contracts/workflow/upstream/packages/engine-api/contracts/engine-run-v1-alpha2/schema.json
COPY docs/contracts/workflow/upstream-additive/packages/engine-api/contracts/engine-run-v1-alpha2/schema.json /app/docs/contracts/workflow/upstream-additive/packages/engine-api/contracts/engine-run-v1-alpha2/schema.json

COPY docs/contracts/workflow/upstream-additive/packages/engine-api/contracts/engine-run-controls-v1/schema.json /app/docs/contracts/workflow/upstream-additive/packages/engine-api/contracts/engine-run-controls-v1/schema.json

ENV NODE_ENV=production \
    PORT=8080 \
    KNATIVE_RUNTIME_MODE=disabled \
    KNATIVE_RUNTIME_STATUS_FILE=/var/run/falcone/knative/status.json \
    FUNCTIONS_ENABLED=true

EXPOSE 8080
# Numeric UID, not `USER node` (#965). Kubernetes resolves `runAsNonRoot: true` against the
# image's numeric UID only — it never reads /etc/passwd to map a username — so a named user
# leaves the container in CreateContainerConfigError ("image has non-numeric user (node)")
# unless every consumer pins `runAsUser`. 1000 IS `node` in the official node images.
USER 1000
WORKDIR /app/apps/control-plane-executor
CMD ["node", "src/runtime/main.mjs"]
