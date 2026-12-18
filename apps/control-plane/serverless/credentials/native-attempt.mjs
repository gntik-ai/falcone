import { createIssuer, verifyNoHostOperation } from './index.mjs';
import { buildNativeDispatch } from '../../serverless-native-dispatch.mjs';

const reject = reason => ({ verdict: 'reject', reason });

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
    if (snapshot.projection.grants.length !== 0) {
      return reject('host-grants-0.2.0-incompatible-with-credential-0.1.0');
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
      audience, attempt_deadline: Date.parse(deadline) / 1000, pinned_grants: [],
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
    const verified = verifyNoHostOperation(issued.credential, {
      ...Object.fromEntries(['tenant', 'workspace', 'pool_profile', 'revision', 'activation', 'attempt']
        .map(field => [field, authorization[field]])),
      now: clock(), audience, max_lifetime_seconds: maxLifetimeSeconds,
      attempt_deadline: authorization.attempt_deadline, attempt_state: 'active', pinned_grants: [],
      holder: 'wasm-host-binding', presented_handle: 'native_alpha_attempt',
      handle_registry: [{ handle: 'native_alpha_attempt', attempt: attempt_id, state: 'active' }],
    }, keySet);
    if (verified.verdict !== 'accept') return reject('native-credential-verification-failed');
    const context = { credential: verified.claims, activation_id, attempt_id, attempt_number, deadline, invocation };
    buildNativeDispatch(snapshot, {}, context);
    return { verdict: 'accept', reason: null, context,
      stand_ins: ['caller-identity', 'authorization', 'quota-reservation'] };
  } catch {
    return reject('native-credential-failed');
  }
}
