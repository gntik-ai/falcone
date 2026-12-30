import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import { createIssuer, verify, verifyNoHostOperation } from './index.mjs';
import { buildNativeDispatch } from '../../serverless-native-dispatch.mjs';
import { secretNamesOfGrants } from '../../function-secret-refs.mjs';

const load = path => JSON.parse(readFileSync(new URL(path, import.meta.url)));
const ajv = new Ajv2020({ strict: false });
const v1Grants = ajv.compile(load('../../../../docs/contracts/serverless/capability-grants/capability-grants.v1.schema.json'));
const pinnedSchema = load('../../../../docs/contracts/worker-execution-api-dependencies/revision-runtime-manifest.schema.json');
ajv.addSchema(pinnedSchema);
const pinnedGrant = ajv.getSchema(`${pinnedSchema.$id}#/$defs/grant`);
const interfaces = new Map([
  ['storage', 'storage'], ['http', 'http'], ['event', 'events'], ['workflow', 'workflows'],
]);

const reject = reason => ({ verdict: 'reject', reason });

// Projection grants are 0.2.0, credential capabilities 0.1.0; only the interface version differs.
export const capabilityGrants = grants => grants.map(grant => ({ ...grant,
  interface: `falcone:host/${interfaces.get(grant?.family)}@0.1.0`,
}));

// Host-only inputs: snapshot from the pinned reader, scope from invoke authorization,
// pool/profile from host routing, and dependencies from installation configuration.
// This standalone alpha boundary has no production caller.
export async function createNativeAttemptContext(input, configuration) {
  try {
    const { env = process.env, keySource, keySet, maxLifetimeSeconds, audience,
      clock = () => Date.now() / 1000 } = configuration;
    if (env.FUNCTIONS_INSTALLATION_SCOPE !== 'non-production' || env.FUNCTIONS_NATIVE_ALPHA !== 'true') {
      return reject('native-alpha-disabled');
    }
    const { snapshot, scope, pool_profile, activation_id, attempt_id, deadline,
      attempt_number = 1, invocation } = structuredClone(input);
    if (!Array.isArray(snapshot?.projection?.grants)) return reject('invalid-pinned-snapshot');
    const grants = capabilityGrants(snapshot.projection.grants);
    if (!snapshot.projection.grants.every(grant => pinnedGrant(grant))
      || (grants.length !== 0 && !v1Grants(grants))) {
      return reject('pinned-grant-without-v1-counterpart');
    }
    if (!scope?.tenantId || !scope.workspaceId
      || snapshot.revision.tenant_id !== scope.tenantId || snapshot.revision.workspace_id !== scope.workspaceId
      || snapshot.revision.function_id !== scope.resourceId
      || snapshot.projection.revision !== snapshot.revision.revision_id
      || snapshot.projection.runtime_mode !== snapshot.revision.runtime_mode) return reject('invalid-pinned-snapshot');
    const now = clock();
    const authorization = {
      tenant: scope.tenantId, workspace: scope.workspaceId, pool_profile,
      revision: snapshot.revision.revision_id, activation: activation_id, attempt: attempt_id,
      audience, attempt_deadline: Date.parse(deadline) / 1000, pinned_grants: grants,
    };
    // All three prerequisites lack production sources. Object identity confines
    // these stand-ins to this call; none can be supplied by a request.
    const caller = Object.freeze({ kind: 'non-production-native-alpha' });
    const reservation = { ...authorization };
    const issue = createIssuer({
      authenticateCaller: identity => identity === caller ? caller : null,
      authorize: (identity, value) => identity === caller && value === authorization ? authorization : null,
      reserveContext: (identity, value) => identity === caller && value === reservation ? reservation : null,
      keySource, maxLifetimeSeconds, clock: () => now,
    });
    const issued = await issue({ serviceIdentity: caller, authorization, quotaReservation: reservation,
      lifetimeSeconds: maxLifetimeSeconds });
    if (issued.verdict !== 'accept') return reject('native-credential-issuance-failed');
    const verificationContext = {
      ...Object.fromEntries(['tenant', 'workspace', 'pool_profile', 'revision', 'activation', 'attempt']
        .map(field => [field, authorization[field]])),
      now: clock(), audience, max_lifetime_seconds: maxLifetimeSeconds,
      attempt_deadline: authorization.attempt_deadline, attempt_state: 'active', pinned_grants: grants,
      holder: 'wasm-host-binding', presented_handle: 'native_alpha_attempt',
      handle_registry: [{ handle: 'native_alpha_attempt', attempt: attempt_id, state: 'active' }],
    };
    const results = grants.length === 0
      ? [verifyNoHostOperation(issued.credential, verificationContext, keySet)]
      : grants.map(requested_capability => verify(issued.credential,
        { ...verificationContext, requested_capability }, keySet));
    const verified = results[0];
    if (results.some(result => result.verdict !== 'accept')) return reject('native-credential-verification-failed');
    // The signed form leaves this function only for a revision that names secrets: the worker sends
    // it to the secret endpoint as its proof.
    const context = { credential: verified.claims, activation_id, attempt_id, attempt_number, deadline, invocation,
      ...(secretNamesOfGrants(grants).length ? { signed_credential: issued.credential } : {}) };
    buildNativeDispatch(snapshot, {}, context);
    return { verdict: 'accept', reason: null, context,
      stand_ins: ['caller-identity', 'authorization', 'quota-reservation'] };
  } catch {
    return reject('native-credential-failed');
  }
}
