import { requireProofScope } from './alpha-proof.mjs';
import { validateEvidence, requiredSteps } from '../../tests/support/python-alpha-evidence.mjs';
const safeDiagnostics = new Set(['FUNCTION_NOT_PYTHON', 'FUNCTION_NOT_IDLE', 'FUNCTION_NOT_ALLOWLISTED',
  'CURRENT_SOURCE_COMPONENT_MISSING', 'STALE_SOURCE_DIGEST', 'COMPONENT_BUILD_EVIDENCE_MISMATCH',
  'WORKER_NOT_READY', 'INSTALLATION_PREFLIGHT_FAILED', 'COMPONENT_EVIDENCE_INVALID', 'STALE_GENERATION',
  'INSTALLATION_SCOPE_REJECTED', 'ALPHA_SWITCH_OFF', 'FORBIDDEN', 'VERIFIED_SCOPE_REQUIRED',
  'FUNCTION_CHECK_UNAVAILABLE', 'SOURCE_CHECK_UNAVAILABLE']);
const id = value => {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9._-]{1,128}$/.test(value)) throw new Error('ALPHA_PROOF_INVALID_ID');
  return value;
};

export async function runPythonAlphaProof(config, { journey, kube, log = () => {}, failure = () => {} }) {
  requireProofScope(config.scope);
  let steps = requiredSteps;
  if (config.journey !== 'python-functions') throw new Error('ALPHA_PROOF_UNKNOWN_JOURNEY');
  if (!/^[a-f0-9]{40}$/.test(config.commit ?? '') || !/^sha256:[a-f0-9]{64}$/.test(config.imageDigest ?? '')) {
    throw new Error('ALPHA_PROOF_BUILD_IDENTITY_REQUIRED');
  }
  id(config.runId);
  // Unique immutable ConfigMaps prevent a failed retry from exposing old proof.
  if (await kube.getConfigMap(config.evidenceConfigMap)) throw new Error('ALPHA_PROOF_EVIDENCE_ALREADY_EXISTS');
  const state = { firstStep: 'preflight' };
  try {
    const report = await journey(name => { if (!state.failed) state.firstStep = (steps.includes(name) || name === 'no-legacy-baseline') ? name : 'unknown-step'; }, () => { state.failed = true; });
    const noBaseline = report?.legacyBaseline === 'absent: installation declares no Knative';
    if (noBaseline) steps = requiredSteps.map(name => name === 'knative' ? 'no-legacy-baseline' : name);
    const incomplete = steps.find(name => report?.steps?.[name] !== 'passed');
    if (incomplete) state.firstStep = incomplete;
    else if (Object.values(report.steps).some(status => status !== 'passed')) state.firstStep = 'unknown-step';
    validateEvidence(report);
    const activation = value => ({ functionId: id(value.functionId), activationId: id(value.activationId),
      backend: value.backend, generation: value.generation, status: value.status });
    const evidence = { journey: config.journey, commit: config.commit, imageDigest: config.imageDigest,
      time: report.time, runId: config.runId, tenantId: id(report.tenantId), workspaceId: id(report.workspaceId),
      namedWorkspaceId: id(report.namedWorkspaceId), steps: Object.fromEntries(steps.map(name => [name, 'passed'])),
      ...(noBaseline ? { legacyBaseline: report.legacyBaseline, comparison: 'owner-expected',
        move: report.move, rollback: report.rollback, rollbackVerification: 'selection-only' } : {}),
      functions: report.functions.map(fn => ({ workload: 'json-transform', warmup: fn.warmup,
        ...(noBaseline ? { before: null, comparison: 'owner-expected', ownerExpectedMatch: true }
          : { resultsMatch: true, before: activation(fn.before) }), after: activation(fn.after),
        sourceDigest: fn.sourceDigest, artifactDigest: fn.artifactDigest, revisionId: id(fn.revisionId) })),
      namedFunctionIds: report.namedFunctions.map(fn => id(fn.functionId)),
      namedFunctions: report.namedFunctions.map(fn => ({ functionId: id(fn.functionId), result: fn.result,
        codes: (fn.codes ?? []).map(code => safeDiagnostics.has(code) ? code : 'UNREPORTED_DIAGNOSTIC') })),
      notTested: ['production readiness', 'security qualification', 'load', 'isolation', 'egress', 'asynchronous invocation',
        'migration of named functions', 'public URL comparison', 'text-regex: Python source not published',
        'hash-sha256: Python source not published'] };
    const text = `${JSON.stringify(evidence, null, 2)}\n`;
    if ((config.secrets ?? []).some(secret => secret && text.includes(secret))) throw new Error('ALPHA_PROOF_SECRET_IN_EVIDENCE');
    await kube.createConfigMap(config.evidenceConfigMap, { 'evidence.json': text }, true);
    log(text);
    return text;
  } catch {
    failure(`ALPHA_PROOF_FAILED:${state.firstStep}\n`);
    throw new Error('ALPHA_PROOF_FAILED');
  }
}
