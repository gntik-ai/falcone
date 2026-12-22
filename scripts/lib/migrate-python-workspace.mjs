import { readKnativeAvailability } from './python-knative-availability.mjs';
import { warmNativeInvocation } from './python-invocation-warmup.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { readPythonOwnerImport, evaluatePythonAlpha, sha256 } from '../../apps/control-plane/python-wasm-preflight.mjs';

const safeCodes = new Set(['COMPONENT_EVIDENCE_INVALID', 'STALE_SOURCE_DIGEST', 'STALE_GENERATION', 'FUNCTION_NOT_IDLE',
  'FUNCTION_NOT_ALLOWLISTED', 'INSTALLATION_SCOPE_REJECTED', 'ALPHA_SWITCH_OFF', 'FORBIDDEN', 'VERIFIED_SCOPE_REQUIRED']);
const safeCode = (error, fallback) => safeCodes.has(error?.code) ? error.code : fallback;

export const sourceDigest = source => `sha256:${sha256(Buffer.from(source, 'utf8'))}`;
export function checkPythonSource(source) {
  const result = spawnSync('python3', [fileURLToPath(new URL('./python-alpha-source-check.py', import.meta.url))],
    { input: source, encoding: 'utf8', timeout: 10000, maxBuffer: 1048576 });
  if (result.error || result.status !== 0) return ['SOURCE_CHECK_UNAVAILABLE'];
  try { return JSON.parse(result.stdout); } catch { return ['SOURCE_CHECK_UNAVAILABLE']; }
}

export function installationPreflight(env, owner, clock) {
  const p = owner.matrix?.profiles?.python;
  const a = owner.allowance;
  return evaluatePythonAlpha({ matrix: owner.matrix, installationScope: env.FUNCTIONS_INSTALLATION_SCOPE,
    alphaEnabled: env.FUNCTIONS_NATIVE_ALPHA === 'true', clock,
    request: { profile: p?.id, version: p?.toolchainVersion, wasmtimeVersion: p?.wasmtimeVersion,
      compilerImage: a?.compiler?.image, componentDigest: a?.compiler?.componentDigest,
      componentSize: a?.compiler?.componentSize, entryPoint: a?.entryPoint, imports: a?.imports } });
}

// The adapter returns only verified, scoped data. Raw errors, source, results and
// credentials never enter the report: function output may itself contain secrets.
export async function migratePythonWorkspace({ tenantId, workspaceId, mode = 'move', dryRun = false, idle = false, verificationInput = {} }, adapters,
  { env = process.env, clock = () => new Date(), loadOwner = readPythonOwnerImport } = {}) {
  const report = { tenantId, workspaceId, mode, dryRun, scope: 'non-production', securityQualified: false,
    installationScope: ['non-production', 'production'].includes(env.FUNCTIONS_INSTALLATION_SCOPE) ? env.FUNCTIONS_INSTALLATION_SCOPE : 'unknown',
    productionQualified: false, allowance: null, compilerDigest: null, diagnostics: [], functions: [] };
  if (!tenantId || !workspaceId || !['move', 'move-back'].includes(mode)) {
    report.diagnostics.push('INVALID_ARGUMENTS'); return report;
  }
  if (env.FUNCTIONS_INSTALLATION_SCOPE !== 'non-production') report.diagnostics.push('INSTALLATION_SCOPE_REJECTED');
  if (env.FUNCTIONS_NATIVE_ALPHA !== 'true') report.diagnostics.push('ALPHA_SWITCH_OFF');
  if (!idle) report.diagnostics.push('IDLE_WORKSPACE_CONFIRMATION_REQUIRED');
  if (report.diagnostics.length) return report;
  let knativeAvailable;
  if (mode === 'move-back') {
    try { knativeAvailable = await readKnativeAvailability(env, () => adapters.runtimeStatus()); }
    catch { report.diagnostics.push('KNATIVE_AVAILABILITY_STATEMENT_REQUIRED'); return report; }
  }
  let owner;
  try {
    owner = loadOwner();
    report.allowance = { decision: owner.allowance?.decision ?? null, sourceCommit: owner.provenance.commit };
    report.compilerDigest = owner.allowance?.compiler?.image?.split('@')[1] ?? null;
    if (mode === 'move') {
      const preflight = installationPreflight(env, owner, clock);
      report.preflight = preflight;
      if (!preflight.alphaEligible) { report.diagnostics.push(...preflight.diagnostics); return report; }
    }
  } catch {
    if (mode === 'move') { report.diagnostics.push('OWNER_EVIDENCE_INVALID'); return report; }
  }
  const scope = { tenantId, workspaceId };
  let functions;
  try { functions = await adapters.list(scope); }
  catch { report.diagnostics.push('FUNCTION_LIST_UNAVAILABLE'); return report; }
  const prepared = [];
  for (const fn of functions) {
    const row = { functionId: fn.resource_id, beforeBackend: null, afterBackend: null,
      beforeGeneration: null, generation: null, plannedBackend: null, activationId: null, result: 'refused', diagnostics: [] };
    report.functions.push(row);
    try {
      const before = await adapters.selection(scope, fn);
      row.beforeBackend = row.afterBackend = before.backend;
      row.beforeGeneration = row.generation = before.generation;
      if (!/^python(?:[:\-]|$)/.test(fn.runtime ?? '')) { row.diagnostics.push('FUNCTION_NOT_PYTHON'); continue; }
      const target = mode === 'move' ? 'native' : 'knative';
      if (before.backend === target) { row.result = 'unchanged'; continue; }
      if (await adapters.busy(scope, fn)) { row.diagnostics.push('FUNCTION_NOT_IDLE'); continue; }
      if (mode === 'move') {
        row.diagnostics.push(...checkPythonSource(fn.source_code));
        if (!String(env.FUNCTIONS_NATIVE_ALPHA_ALLOWLIST ?? '').split(',').map(id => id.trim()).includes(fn.resource_id)) row.diagnostics.push('FUNCTION_NOT_ALLOWLISTED');
        if (row.diagnostics.length) continue;
        const component = await adapters.component(scope, fn);
        if (!component) { row.diagnostics.push('CURRENT_SOURCE_COMPONENT_MISSING'); continue; }
        if (component.sourceDigest !== sourceDigest(fn.source_code)) { row.diagnostics.push('STALE_SOURCE_DIGEST'); continue; }
        const a = owner.allowance;
        const b = component.build;
        if (b?.compilerImage !== a.compiler.image || b?.recipeCommit !== a.compiler.recipeCommit
          || b?.ownerCommit !== owner.provenance.commit || b?.profile !== a.profile
          || b?.componentizePy !== a.componentizePy || b?.cpython !== a.cpython
          || b?.wasmtimeVersion !== owner.matrix.profiles.python.wasmtimeVersion || b?.entryPoint !== a.entryPoint
          || !isDeepStrictEqual(component.allowance, { ...a, sourceCommit: owner.provenance.commit, importedDigests: owner.provenance.files })) {
          row.diagnostics.push('COMPONENT_BUILD_EVIDENCE_MISMATCH');
          report.diagnostics.push('COMPONENT_BUILD_EVIDENCE_MISMATCH'); continue;
        }
        if (!await adapters.ready(scope, fn)) { row.diagnostics.push('WORKER_NOT_READY'); continue; }
      }
      row.result = 'planned'; row.plannedBackend = target;
      prepared.push({ fn, row, before, target });
    } catch (error) {
      const code = safeCode(error, 'FUNCTION_CHECK_UNAVAILABLE');
      row.diagnostics.push(code);
      if (['COMPONENT_EVIDENCE_INVALID', 'INSTALLATION_SCOPE_REJECTED', 'ALPHA_SWITCH_OFF'].includes(code)) report.diagnostics.push(code);
    }
  }
  // Inconsistent installation/compiler evidence is an installation-wide refusal.
  if (report.diagnostics.length) {
    for (const { row } of prepared) { row.result = 'refused'; row.diagnostics.push('INSTALLATION_PREFLIGHT_FAILED'); }
    return report;
  }
  if (dryRun) return report;
  for (const { fn, row, before, target } of prepared) {
    try {
      // The adapter locks and rechecks the source, revision and idle state before CAS.
      const after = await adapters.select(scope, fn, before, target);
      row.afterBackend = after.backend;
      row.generation = after.generation;
      row.result = 'moved';
      if (target === 'knative' && knativeAvailable === false) {
        const selected = await adapters.selection(scope, fn);
        if (selected.backend !== target || selected.generation !== after.generation) throw new Error('SELECTION_VERIFICATION_FAILED');
        row.verification = 'selection-only'; row.result = 'verified';
        continue;
      }
      row.verification = 'invocation';
      let invocation;
      try {
        if (target === 'native') {
          const warmed = await warmNativeInvocation(() => adapters.invoke(scope, fn, target, verificationInput));
          invocation = warmed.value; row.warmup = warmed.warmup;
        } else invocation = await adapters.invoke(scope, fn, target, verificationInput);
      }
      catch (error) { row.warmup = error.warmup; invocation = { activationId: null, ok: false }; }
      row.activationId = invocation.activationId;
      row.result = invocation.ok ? 'verified' : 'invocation-failed';
      if (!invocation.ok) {
        row.diagnostics.push('PUBLIC_INVOCATION_FAILED');
        if (target === 'native') {
          // Failed public verification must not strand this move on native. CAS
          // preserves any intervening operator selection; never force a return.
          const restored = await adapters.select(scope, fn, after, 'knative');
          row.afterBackend = restored.backend; row.generation = restored.generation;
          row.diagnostics.push('RETURNED_TO_KNATIVE');
        }
      }
    } catch (error) {
      // A transport timeout can occur after a successful selection write.
      try {
        const current = await adapters.selection(scope, fn);
        row.afterBackend = current.backend; row.generation = current.generation;
      } catch { row.afterBackend = null; row.generation = null; }
      row.result = 'failed'; row.diagnostics.push(safeCode(error, 'MIGRATION_STEP_FAILED'));
    }
  }
  return report;
}
