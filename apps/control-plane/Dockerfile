# Control-plane runtime image for the kind deploy.
# BUILD CONTEXT = repo root (so it can COPY the backend action modules):
#   docker build -f apps/control-plane/Dockerfile -t <ref> .
#
# The server (server.mjs) validates the Keycloak JWT and dispatches /v1/* to the
# repo's real action modules under /repo. Bare imports inside those modules
# (e.g. `pg`) resolve via the /node_modules symlink -> /app/node_modules
# (Node's ESM resolver walks up to the filesystem root from /repo).
#
# Base image is overridable for disconnected / private-registry builds (issue #929):
# pass `--build-arg NODE_BASE_IMAGE=<registry>/library/node:22-alpine` (e.g. a Harbor
# mirror) so the build pulls its base layers only from that registry. The default
# preserves the current Docker Hub base, so connected builds and release-images.yml are
# unchanged.
ARG NODE_BASE_IMAGE=node:22-alpine
FROM ${NODE_BASE_IMAGE}
WORKDIR /app

# The in-cluster alpha proof uses the existing migration source validator.
RUN apk add --no-cache python3

# Server deps (pg for the DI Pool; JWT/JWKS verification is dependency-free via node:crypto).
COPY apps/control-plane/package.json ./
RUN npm install --omit=dev --no-audit --no-fund \
  && ln -sfn /app/node_modules /node_modules

COPY apps/control-plane/serverless-native-dispatch.mjs ./
COPY apps/control-plane/synchronous-native-invoke.mjs apps/control-plane/native-function-settings.mjs ./
COPY apps/control-plane/native-alpha-allowlist.mjs apps/control-plane/native-alpha-fetch-identity.mjs ./
COPY apps/control-plane/serverless/credentials/ ./serverless/credentials/
COPY docs/contracts/serverless/dispatch-envelope/ /docs/contracts/serverless/dispatch-envelope/
COPY docs/contracts/serverless/capability-grants/ /docs/contracts/serverless/capability-grants/
COPY docs/contracts/serverless/execution-credential/ /docs/contracts/serverless/execution-credential/

COPY apps/control-plane/revision-route-store.mjs apps/control-plane/revision-runtime-manifest.mjs apps/control-plane/revision-storage-pin.json ./
COPY docs/contracts/serverless/revision-record/ /docs/contracts/serverless/revision-record/
COPY docs/contracts/worker-execution-api.manifest.json /docs/contracts/worker-execution-api.manifest.json
COPY docs/contracts/worker-execution-api/ /docs/contracts/worker-execution-api/
COPY docs/contracts/worker-execution-api-dependencies/ /docs/contracts/worker-execution-api-dependencies/

COPY apps/control-plane/python-wasm-preflight.mjs apps/control-plane/function-allowance-date.mjs ./
COPY docs/contracts/python-wasm/ /docs/contracts/python-wasm/
COPY docs/contracts/language-profile-matrix.json docs/contracts/language-profile-matrix.schema.json \
     docs/contracts/language-profile-matrix.md docs/contracts/language-profile-provenance.json /docs/contracts/
COPY docs/contracts/language-profile-matrix.previous.json docs/contracts/language-profile-provenance.previous.json /docs/contracts/
COPY apps/control-plane/functions-api/ ./functions-api/
COPY apps/control-plane/function-builds/ ./function-builds/
COPY apps/control-plane/oci-authorization.mjs ./
COPY apps/control-plane/migrations/ ./migrations/
COPY apps/control-plane/src/admission/ ./src/admission/
COPY apps/control-plane/src/adapters/ ./src/adapters/
COPY docs/contracts/serverless/oci-authorization/ /docs/contracts/serverless/oci-authorization/
COPY apps/control-plane/quota-policy.mjs ./
COPY docs/contracts/serverless/quota-policy/ /docs/contracts/serverless/quota-policy/

COPY apps/control-plane/namespace-resolver.mjs apps/control-plane/serverless-admission-dispatch.mjs ./
COPY docs/contracts/platform-service-identity-v2.md /docs/contracts/platform-service-identity-v2.md
COPY docs/contracts/serverless/namespace-bindings/namespace-bindings.v1.schema.json /docs/contracts/serverless/namespace-bindings/namespace-bindings.v1.schema.json

# Server source + domain-B modules + the verified runtime route table.
COPY apps/control-plane/alpha-proof-operator.mjs ./
COPY apps/control-plane/server.mjs apps/control-plane/routes.mjs \
     apps/control-plane/route-table.mjs apps/control-plane/route-invoke.mjs \
     apps/control-plane/runtime-teardown-coordinator.mjs \
     apps/control-plane/jwt-verify.mjs apps/control-plane/sa-revocation.mjs \
     apps/control-plane/kc-admin.mjs apps/control-plane/social-providers.mjs \
     apps/control-plane/keycloak-public-base.mjs \
     apps/control-plane/tenant-store.mjs \
     apps/control-plane/invitation-handlers.mjs apps/control-plane/tenant-user-handlers.mjs \
     apps/control-plane/b-handlers.mjs apps/control-plane/auth-handlers.mjs \
     apps/control-plane/approval-roles.mjs \
     apps/control-plane/workspace-iam-client-handlers.mjs apps/control-plane/workspace-iam-context.mjs \
     apps/control-plane/saga.mjs apps/control-plane/dataplane.mjs \
     apps/control-plane/schema-retry.mjs apps/control-plane/tenant-scope.mjs apps/control-plane/console-rights.mjs \
     apps/control-plane/model-authz.mjs apps/control-plane/workspace-authz.mjs \
     apps/control-plane/governance-schema.mjs apps/control-plane/workspace-quota.mjs \
     apps/control-plane/dimension-quota.mjs apps/control-plane/product-quota.mjs \
     apps/control-plane/metrics-handlers.mjs apps/control-plane/metrics-registry.mjs \
     apps/control-plane/health-response.mjs \
     apps/control-plane/storage-handlers.mjs apps/control-plane/seaweedfs-identity.mjs \
     apps/control-plane/storage-quota.mjs \
     apps/control-plane/mongo-handlers.mjs apps/control-plane/pg-handlers.mjs \
     apps/control-plane/kafka-handlers.mjs \
     apps/control-plane/fn-handlers.mjs apps/control-plane/function-executor.mjs \
     apps/control-plane/record-retention-worker.mjs apps/control-plane/record-retention-audit.mjs \
     apps/control-plane/record-retention-builds.mjs apps/control-plane/record-retention-calls.mjs \
     apps/control-plane/function-background.mjs apps/control-plane/function-background-store.mjs \
     apps/control-plane/function-secret-lock.mjs apps/control-plane/function-secret-refs.mjs apps/control-plane/function-egress.mjs \
     apps/control-plane/function-secret-attempts.mjs apps/control-plane/function-secret-grant.mjs \
     apps/control-plane/remediate-function-secrets.mjs \
     apps/control-plane/function-invocation-auth.mjs \
     apps/control-plane/flow-function-invoke.mjs apps/control-plane/flow-run-authority.mjs \
     apps/control-plane/flow-resource-steps.mjs apps/control-plane/flow-ai-completions.mjs \
     apps/control-plane/application-handlers.mjs \
     apps/control-plane/vault-secrets.mjs apps/control-plane/secret-rotation-deps.mjs \
     apps/control-plane/realtime-handlers.mjs \
     apps/control-plane/webhook-handlers.mjs apps/control-plane/webhook-db.mjs \
     apps/control-plane/webhook-schema.mjs apps/control-plane/webhook-key-runtime.mjs \
     apps/control-plane/webhook-database-principals.mjs \
     apps/control-plane/webhook-runtime.mjs \
     apps/control-plane/webhook-key-lifecycle-cli.mjs \
     apps/control-plane/webhook-key-credential-cli.mjs \
     apps/control-plane/kubernetes-api.mjs \
     apps/control-plane/audit-store.mjs apps/control-plane/audit-writer.mjs \
     apps/control-plane/audit-hash.mjs \
     apps/control-plane/transport-security.mjs \
     apps/control-plane/request-body.mjs \
     apps/control-plane/control-plane-startup.mjs \
     apps/control-plane/knative-runtime.mjs apps/control-plane/knative-runtime-handlers.mjs \
     apps/control-plane/runtime-cleanup-repository.mjs \
     apps/control-plane/control-plane-database-startup.mjs \
     apps/control-plane/tenant-config-export.mjs \
     apps/control-plane/route-map.runtime.json ./

# Backend action modules consumed at runtime (resolved under /repo). Copy the
# services whose actions the route table dispatches to, plus internal-contracts
# (shared) and apps/control-plane-executor (IAM/console modules). Add more dirs as
# families are wired.
COPY packages/observability /repo/packages/observability
COPY packages/provisioning-orchestrator /repo/packages/provisioning-orchestrator
COPY packages/internal-contracts        /repo/packages/internal-contracts
# The browser-compatible CEL parser imports pinned internals through this package-local path.
RUN ln -sfn /app/node_modules /repo/packages/internal-contracts/node_modules
RUN node --input-type=module -e "await import('/repo/packages/internal-contracts/src/flow-definition-validator.mjs'); await import('/repo/packages/internal-contracts/src/index.mjs')"
# The flow proof imports the definition store and its lifecycle event builder.
COPY packages/audit                     /repo/packages/audit
COPY packages/adapters                  /repo/packages/adapters
COPY packages/event-gateway             /repo/packages/event-gateway
COPY packages/scheduling-engine         /repo/packages/scheduling-engine
COPY packages/webhook-engine            /repo/packages/webhook-engine
# workspace-docs-service supplies migration 087 in the boot schema/recovery set
# (governance-schema.mjs GOVERNANCE_MIGRATIONS). Without this dir the CP boot
# ENOENTs on 087-workspace-doc-notes.sql, permanently fails schema/recovery and
# exits (server.mjs) -> CrashLoopBackOff on any build after v0.6.3.
COPY packages/workspace-docs-service    /repo/packages/workspace-docs-service
COPY apps/control-plane-executor                 /repo/apps/control-plane-executor
# Pure task descriptors used by the flow definition store; no Temporal worker runtime.
COPY apps/workflow-worker/src/activities/catalog-names.mjs /repo/apps/workflow-worker/src/activities/catalog-names.mjs
COPY apps/workflow-worker/src/activities/llm-batch-schema.mjs /repo/apps/workflow-worker/src/activities/llm-batch-schema.mjs
# Orchestrator audit writers resolve their shared append seam relative to /repo.
COPY apps/control-plane/audit-store.mjs           /repo/apps/control-plane/audit-store.mjs
COPY apps/control-plane/audit-hash.mjs            /repo/apps/control-plane/audit-hash.mjs
COPY apps/control-plane/kc-admin.mjs              /repo/apps/control-plane/kc-admin.mjs
COPY apps/control-plane/social-providers.mjs      /repo/apps/control-plane/social-providers.mjs
COPY apps/control-plane/keycloak-public-base.mjs  /repo/apps/control-plane/keycloak-public-base.mjs
COPY scripts/backfill-tenant-realm-audience.mjs    /repo/scripts/backfill-tenant-realm-audience.mjs
COPY scripts/backfill-workspace-service-accounts.mjs /repo/scripts/backfill-workspace-service-accounts.mjs
COPY scripts/rollback-workspace-service-accounts.mjs /repo/scripts/rollback-workspace-service-accounts.mjs
COPY scripts/rebind-workspace-user.mjs             /repo/scripts/rebind-workspace-user.mjs
COPY scripts/lib/workspace-service-accounts.mjs    /repo/scripts/lib/workspace-service-accounts.mjs
COPY apps/control-plane/tenant-store.mjs           /repo/apps/control-plane/tenant-store.mjs
COPY apps/control-plane/oci-authorization.mjs /repo/apps/control-plane/oci-authorization.mjs
COPY apps/control-plane/migrations/ /repo/apps/control-plane/migrations/
COPY docs/contracts/serverless/oci-authorization/ /repo/docs/contracts/serverless/oci-authorization/
COPY apps/control-plane/quota-policy.mjs /repo/apps/control-plane/quota-policy.mjs
COPY docs/contracts/serverless/quota-policy/ /repo/docs/contracts/serverless/quota-policy/
COPY apps/control-plane/function-secret-refs.mjs   /repo/apps/control-plane/function-secret-refs.mjs
COPY apps/control-plane/vault-secrets.mjs          /repo/apps/control-plane/vault-secrets.mjs

# Source modules under apps/control-plane use repository-relative ../../packages imports.
# The image flattens control-plane files into /app, so preserve that resolved absolute seam
# without duplicating package contents.
RUN ln -sfn /repo/packages /packages

# Fail the BUILD if the route map references a handler module the image did not COPY
# (fix-scheduling-handler-dockerfile): `/v1/scheduling/*` dispatched to
# /repo/packages/scheduling-engine/... which was never COPY'd, so every scheduling
# request 500'd with ERR_MODULE_NOT_FOUND at runtime. This static check turns a
# missing COPY into a build failure instead of a runtime 500.
RUN node -e "const fs=require('fs');const list=JSON.parse(fs.readFileSync('./route-map.runtime.json','utf8'));const mods=[...new Set(list.filter(r=>typeof r.module==='string').map(r=>r.module))];const miss=mods.filter(p=>!fs.existsSync(p));if(miss.length){console.error('[build] route map references missing handler modules:\n  '+miss.join('\n  '));process.exit(1)}console.log('[build] all '+mods.length+' route handler modules resolve')"

# Reconcile using a build context mount; the catalog is never shipped
# in the runtime image. The installed runtime dependencies resolve via /node_modules.
# The CEL parser needs the same package-local link under /source as under /repo;
# `rw` allows creating it, and writes to a bind mount are discarded after the step.
RUN --mount=type=bind,source=.,target=/source,rw \
  ln -sfn /app/node_modules /source/packages/internal-contracts/node_modules \
  && node /source/scripts/check-control-plane-routes.mjs

# Import the side-effect-free database-startup seam that server.mjs imports at
# boot. This makes an incomplete explicit COPY list fail during image build,
# before the published image can crash-loop with ERR_MODULE_NOT_FOUND.
RUN node -e "import('./control-plane-database-startup.mjs').then(()=>console.log('[build] control-plane database-startup import resolves')).catch((error)=>{console.error('[build] control-plane database-startup import failed:',error.code||error.name);process.exit(1)})"
RUN node -e "import('./serverless-native-dispatch.mjs').then(()=>console.log('[build] standalone native dispatch contracts resolve')).catch((error)=>{console.error('[build] native dispatch import failed:',error.code||error.name);process.exit(1)})"
RUN node -e "import('./synchronous-native-invoke.mjs').then(()=>console.log('[build] synchronous native invoke contracts resolve')).catch((error)=>{console.error('[build] synchronous native invoke import failed:',error.code||error.name);process.exit(1)})"
RUN node -e "import('./runtime-teardown-coordinator.mjs').then(()=>console.log('[build] runtime teardown import resolves')).catch((error)=>{console.error('[build] runtime teardown import failed:',error.code||error.name);process.exit(1)})"

ENV NODE_ENV=production \
    KNATIVE_RUNTIME_MODE=disabled \
    KNATIVE_RUNTIME_STATUS_FILE=/var/run/falcone/knative/status.json \
    FUNCTIONS_ENABLED=true
USER 1000
EXPOSE 8080
CMD ["node", "server.mjs"]

# Alpha proof Job entry points, shipped by the existing release image workflow.
# Preserve repository-relative module and contract paths; no Git client is used.
COPY scripts/ /repo/scripts/
COPY tests/support/ /repo/tests/support/
COPY tests/staging-smoke/ /repo/tests/staging-smoke/
COPY tests/fixtures/python-alpha/ /repo/tests/fixtures/python-alpha/
COPY apps/control-plane/ /repo/apps/control-plane/
COPY docs/contracts/ /repo/docs/contracts/
