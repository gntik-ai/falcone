import pg from 'pg';
import { createFlowStore } from './flow-executor.mjs';
import { createJwtVerifier, jwtVerifierOptionsFromEnv } from './jwt-verify.mjs';
import { withPostgresSsl } from '../../../../packages/internal-contracts/src/transport-security.mjs';
import { workflowBackendFromEnv } from './workflow-backend.mjs';

import { pathToFileURL } from 'node:url';
import { createWorkspaceTenantResolver } from './workspace-dsn-resolver.mjs';

// Read the bearer assertion from stdin; never persist operator credentials.
// Arguments: workspaceId priorVersion reason [--workspace | flowId:publishedVersion ...].
export async function publishNativeCohort({ args, token, verifier, pool, env = process.env, backendFactory = workflowBackendFromEnv, definitionStore }) {
  const [workspaceId, previous, reason, ...flows] = args;
  if (env.FLOWS_NATIVE_ALPHA !== 'true') throw new Error('Native cohort administration requires a non-production installation with FLOWS_NATIVE_ALPHA=true');
  if (!workspaceId || !/^(0|[1-9][0-9]*)$/.test(previous ?? '') || !Number.isSafeInteger(Number(previous)) || !reason?.trim()) throw new Error('Expected workspaceId priorVersion reason [--workspace | flowId:publishedVersion ...]');
  const workspaceMode = flows.length === 1 && flows[0] === '--workspace';
  const entries = (workspaceMode ? [] : flows).map(value => {
    const match = /^([^:]+):([1-9][0-9]*)$/.exec(value);
    if (!match || !Number.isSafeInteger(Number(match[2]))) throw new Error(`Invalid flow entry "${value}": expected flowId:publishedVersion with a positive integer version`);
    return { flowId: match[1], version: Number(match[2]) };
  });
  if (!verifier) throw new Error('Operator JWT verification is not configured');
  const verified = await verifier.verify(token.trim(), workspaceId);
  if (!verified || verified.workspaceId !== workspaceId || verified.invalidWorkspaceBinding || (verified.workspaceIds && !verified.workspaceIds.includes(workspaceId))) throw new Error('Workspace binding mismatch');
  const identity = { ...verified };
  if (identity.platformCaller && !identity.tenantId) {
    identity.tenantId = await createWorkspaceTenantResolver({ pool })(workspaceId);
    if (!identity.tenantId) throw Object.assign(new Error('Workspace not found'), { statusCode: 404, code: 'NOT_FOUND' });
  }
  if (workspaceMode && (!identity.platformCaller || !identity.actorId || !identity.tenantId)) throw new Error('Verified platform operator required');
  const backend = backendFactory(env, { pool });
  await backend.ensureSchema();
  const unpublished = [];
  if (workspaceMode) {
    const definitions = definitionStore ?? createFlowStore({ pool });
    for (const flow of await definitions.listDefinitions(identity)) {
      const current = await definitions.getLatestVersion({ ...identity, flowId: flow.flowId });
      if (!current) {
        unpublished.push({ flowId: flow.flowId, result: 'refused', reason: 'NO_PUBLISHED_VERSION' });
        continue;
      }
      entries.push({ flowId: flow.flowId, version: current.version });
    }
  }
  const result = await backend.cohort.publish({ identity, entries, reason, priorVersion: Number(previous), reportRefusals: workspaceMode });
  if (workspaceMode) result.report.push(...unpublished);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let token = '';
  for await (const chunk of process.stdin) token += chunk;
  const pool = new pg.Pool(withPostgresSsl({ connectionString: process.env.CONTROL_DB_URL ?? process.env.DATA_DB_URL ?? process.env.DB_URL ?? process.env.DATABASE_URL }));
  try {
    console.log(JSON.stringify(await publishNativeCohort({ args: process.argv.slice(2), token, verifier: createJwtVerifier(jwtVerifierOptionsFromEnv()), pool })));
  } catch {
    console.error('COHORT_COMMAND_FAILED');
    process.exitCode = 1;
  } finally { await pool.end(); }
}
