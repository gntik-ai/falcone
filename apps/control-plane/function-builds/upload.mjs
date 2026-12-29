import { languageForBuild, usesHttpHelper, componentLimit } from './languages.mjs';
import { createHash } from 'node:crypto';
import { deployPythonComponent } from '../functions-api/revisions/python-component.mjs';
import { createRevisionRouteStore } from '../revision-route-store.mjs';
import { createActiveRevisionBinding } from '../functions-api/revisions/active-binding.mjs';
import { sourceBuildEnabled } from './mode.mjs';
import { failBuild, getBuildById, tokenMatches } from './store.mjs';

export const RESULT_JSON_LIMIT = 1048576;
// The server reads this route's body with PYTHON_DEPLOY_BODY_LIMIT (route.bodyLimit), which exceeds
// component + result.json + multipart framing; each part is checked against its own limit below.

const digest = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const reply = (res, statusCode, body) => {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload), 'cache-control': 'no-store' });
  res.end(payload);
};
const refusal = (statusCode, code, message = code) => Object.assign(new Error(message), { statusCode, code });

// Minimal multipart/form-data reader for the two parts the builder sends.
export function parseMultipart(body, contentType) {
  const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType ?? '');
  if (!/^multipart\/form-data/i.test(contentType ?? '') || !boundary) throw refusal(400, 'INVALID_UPLOAD', 'A multipart/form-data body is required');
  const delimiter = Buffer.from(`--${boundary[1] ?? boundary[2]}`);
  const parts = new Map();
  let position = body.indexOf(delimiter);
  while (position !== -1) {
    position += delimiter.length;
    if (body.subarray(position, position + 2).toString('latin1') === '--') return parts;
    position += 2; // CRLF after the boundary line
    const headerEnd = body.indexOf('\r\n\r\n', position);
    const next = headerEnd === -1 ? -1 : body.indexOf(Buffer.concat([Buffer.from('\r\n'), delimiter]), headerEnd + 4);
    if (headerEnd === -1 || next === -1) break;
    const name = /name="([^"]*)"/i.exec(body.subarray(position, headerEnd).toString('latin1'))?.[1];
    if (name) {
      if (parts.has(name)) throw refusal(400, 'INVALID_UPLOAD', `Part ${name} appears twice`);
      parts.set(name, body.subarray(headerEnd + 4, next));
    }
    position = next + 2;
  }
  throw refusal(400, 'INVALID_UPLOAD', 'The multipart body is not terminated');
}

// Grants, budgets and configuration are Falcone's decision for this Function's own tenant and
// workspace. Only the exact validated HTTP-helper import form increases the host-call budget.
export function builtFunctionPolicy(row, imports) {
  const language = languageForBuild(row.language);
  const path = `source-builds/${row.tenant_id}/${row.workspace_id}/${row.function_id}`;
  return {
    budgets: { fuel: language?.componentPolicy.fuel ?? 100000000, timeoutMs: row.timeout_ms ?? 120000, memoryBytes: (row.memory_mb ?? 256) * 1048576, maxHostCalls: usesHttpHelper(language, imports) ? 221 : language?.componentPolicy.maxHostCalls ?? 201 },
    grants: [
      { family: 'storage', interface: 'falcone:host/storage@0.2.0', scope: { prefixes: [path] } },
      { family: 'http', interface: 'falcone:host/http@0.2.0', scope: { hosts: ['source-build.invalid'] } },
      { family: 'event', interface: 'falcone:host/events@0.2.0', scope: { topics: [path.replaceAll('/', '.')] } },
      { family: 'workflow', interface: 'falcone:host/workflows@0.2.0', scope: { targets: [path.replaceAll('/', '.')] } },
    ],
    effectiveConfiguration: {},
  };
}

function readResult(parts) {
  const raw = parts.get('result.json');
  if (!raw) throw refusal(400, 'INVALID_UPLOAD', 'Part result.json is required');
  if (raw.length > RESULT_JSON_LIMIT) throw refusal(413, 'RESULT_TOO_LARGE', `result.json is limited to ${RESULT_JSON_LIMIT} bytes`);
  let result;
  try { result = JSON.parse(raw.toString('utf8')); } catch { throw refusal(400, 'INVALID_UPLOAD', 'result.json is not valid JSON'); }
  if (!result || typeof result !== 'object' || Array.isArray(result) || !['succeeded', 'failed'].includes(result.status)) {
    throw refusal(400, 'INVALID_UPLOAD', 'result.json must carry status succeeded or failed');
  }
  return result;
}

function publishPayload(row, result, bytes) {
  if (!bytes) throw refusal(400, 'INVALID_UPLOAD', 'Part component.wasm is required for a succeeded build');
  const language = languageForBuild(row.language);
  if (!language) throw refusal(422, 'WRONG_PROFILE');
  const limit = componentLimit(language.matrixProfile);
  if (bytes.length > limit) throw refusal(413, 'COMPONENT_TOO_LARGE', `Component limit is ${limit} bytes`);
  if (!result.manifest || typeof result.manifest !== 'object' || !result.build || typeof result.build !== 'object') {
    throw refusal(422, 'BUILDER_RESULT_INVALID', 'result.json lacks build or manifest evidence');
  }
  const artifactDigest = digest(bytes);
  return { runtimeMode: 'wasm', profile: language.matrixProfile, componentBase64: bytes.toString('base64'),
    artifactDigest, sourceDigest: row.source_digest, build: result.build,
    manifest: { ...structuredClone(result.manifest), artifactDigest, ...builtFunctionPolicy(row, result.manifest.imports) } };
}

// deployPythonComponent only binds a revision it creates; a rebuild that reproduces an older revision
// returns it unchanged, so the binding is moved explicitly inside the same transaction.
async function activateRevision(db, scope, revisionId) {
  const state = await createRevisionRouteStore(db).getRouteState(scope);
  if (state?.targets?.length === 1 && state.targets[0].weight === 100 && state.targets[0].revision_id === revisionId) return;
  await createActiveRevisionBinding(db).record(scope, revisionId, { expected_generation: state?.generation ?? 0 });
}

async function selectNative(db, row, buildId) {
  await db.query(`INSERT INTO function_backend_selections (tenant_id, workspace_id, resource_id, backend, target_mode, generation, actor)
    VALUES ($1,$2,$3,'native','wasm',1,$4)
    ON CONFLICT (tenant_id, workspace_id, resource_id) DO UPDATE
    SET backend='native', target_mode='wasm', generation=function_backend_selections.generation+1, actor=$4, selected_at=NOW()`,
  [row.tenant_id, row.workspace_id, row.function_id, `build:${buildId}`]);
}

// POST /v1/internal/function-builds/{buildId}/result — the builder's only door. The caller proves
// itself with the build's one-time token and nothing else; scope always comes from the stored build.
export async function fnBuildUpload(ctx, res) {
  const env = ctx.env ?? process.env;
  if (!sourceBuildEnabled(env)) return reply(res, 404, { code: 'NO_ROUTE' });
  const buildId = ctx.params.buildId;
  const bearer = /^Bearer\s+(\S+)$/i.exec(String(ctx.req?.headers?.authorization ?? ''))?.[1];
  const deny = () => reply(res, 401, { code: 'INVALID_UPLOAD_TOKEN', message: 'The upload token is not valid for this build.' });
  const known = bearer ? await getBuildById(ctx.pool, buildId) : null;
  if (!known || !tokenMatches(known, bearer)) return deny();
  let client;
  try {
    const parts = parseMultipart(ctx.rawBody ?? Buffer.alloc(0), ctx.rawContentType ?? ctx.contentType);
    const result = readResult(parts);
    client = await ctx.pool.connect();
    await client.query('BEGIN');
    const row = (await client.query('SELECT * FROM function_builds WHERE build_id=$1 FOR UPDATE', [buildId])).rows[0];
    if (!row || !tokenMatches(row, bearer)) { await client.query('ROLLBACK'); return deny(); }
    const bytes = parts.get('component.wasm');
    if (row.status !== 'building') { await client.query('ROLLBACK'); return reply(res, 409, { code: 'BUILD_NOT_ACCEPTING', message: 'This build no longer accepts a result.' }); }
    if (row.upload_token_used_at) { await client.query('ROLLBACK'); return reply(res, 409, { code: 'UPLOAD_TOKEN_USED', message: 'The upload token was already used.' }); }
    if (new Date(row.upload_token_expires_at).getTime() <= (ctx.clock?.() ?? new Date()).getTime()) {
      await client.query('ROLLBACK');
      return reply(res, 401, { code: 'UPLOAD_TOKEN_EXPIRED', message: 'The upload token expired with the build deadline.' });
    }
    // The token counts once: it is consumed (and its hash dropped) together with this result.
    await client.query('UPDATE function_builds SET upload_token_used_at=NOW(), upload_token_hash=NULL WHERE build_id=$1', [buildId]);
    if (result.status === 'failed') {
      const settingsUnsupported = Object.keys(row.environment ?? {}).length > 0
        && (result.code === 'SETTINGS_NOT_SUPPORTED'
          || typeof result.message === 'string' && result.message.startsWith('Plain settings are not supported for ')
          || result.message === 'Environment settings are only supported for Python by this builder');
      await failBuild(client, buildId, settingsUnsupported
        ? { code: 'SETTINGS_NOT_SUPPORTED', message: `This installation's builder does not support plain settings for ${row.language}.` }
        : { code: String(result.code ?? 'BUILD_FAILED'), message: String(result.message ?? 'The build failed.'), line: result.line });
      await client.query('COMMIT');
      return reply(res, 200, { buildId, status: 'failed' });
    }
    // function_backend_selections (and the component tables) are row-level-secured by transaction-local scope.
    await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.workspace_id', $2, true)", [row.tenant_id, row.workspace_id]);
    const payload = publishPayload(row, result, bytes);
    const scope = { tenant_id: row.tenant_id, workspace_id: row.workspace_id, function_id: row.function_id };
    const snapshot = await deployPythonComponent(client, scope, payload, {
      env, clock: ctx.pythonAlphaClock, objects: ctx.pythonComponentObjects, readSigningKey: ctx.pythonSigningKeyReader, allowSourceBuild: true, expectedLanguage: row.language,
    });
    await activateRevision(client, scope, snapshot.revision.revision_id);
    await selectNative(client, row, buildId);
    await client.query(`UPDATE function_builds SET status='succeeded', revision_id=$2, artifact_digest=$3, finished_at=NOW(), cleanup_pending=TRUE WHERE build_id=$1`,
      [buildId, snapshot.revision.revision_id, payload.artifactDigest]);
    await client.query('COMMIT');
    return reply(res, 200, { buildId, status: 'succeeded', revisionId: snapshot.revision.revision_id });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    if (error.statusCode && /^[A-Z_]+$/.test(error.code ?? '')) {
      if (error.statusCode !== 400) await failBuild(ctx.pool, buildId, { code: error.code, message: error.message }).catch(() => {});
      return reply(res, error.statusCode, { code: error.code, message: error.message });
    }
    if (error.code && /^[A-Z_]+$/.test(error.code)) {
      // deployPythonComponent refused the component: the build fails with that check's code.
      await failBuild(ctx.pool, buildId, { code: error.code, message: error.message }).catch(() => {});
      return reply(res, error.code === 'COMPONENT_TOO_LARGE' ? 413 : 422, { code: error.code, message: error.message });
    }
    return reply(res, 500, { code: 'UPLOAD_FAILED', message: 'The result could not be stored; retry the upload.' });
  } finally { client?.release(); }
}
