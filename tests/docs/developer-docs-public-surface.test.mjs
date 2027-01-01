import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { routes } from '../../apps/control-plane/routes.mjs';
import { loadRoutes, matchRoute } from '../../apps/control-plane/route-table.mjs';

const read = path => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const developer = read('docs-site/guide/developer-end-to-end.md');
const runtime = read('apps/control-plane/route-map.runtime.json');
const openapi = read('apps/control-plane-executor/openapi/control-plane.openapi.json');

// Only the two handlers used by this walkthrough that the executor OpenAPI omits.
// Each citation is the exact declaration, found once in the source, so unrelated edits cannot move it.
const executorSource = 'apps/control-plane-executor/src/runtime/server.mjs';
const exceptions = [
  {
    method: 'POST', path: '/v1/flows/workspaces/{workspaceId}/flows/{flowId}/executions',
    source: executorSource,
    declaration: "['POST', new RegExp(`${fl}/([^/]+)/executions$`), `${templates.fl}/{flowId}/executions`, ([w, f], c) =>",
  },
  {
    method: 'DELETE', path: '/v1/flows/workspaces/{workspaceId}/flows/{flowId}',
    source: executorSource,
    declaration: "['DELETE', new RegExp(`${fl}/([^/]+)$`), `${templates.fl}/{flowId}`, ([w, f], c) =>",
  },
];

function templateMatches(template, path) {
  const expected = template.split('/');
  const actual = path.split('/');
  return expected.length === actual.length && expected.every((segment, index) =>
    /^\{\w+\}$/.test(segment) ? actual[index].length > 0 : segment === actual[index]);
}

function apiRequests(markdown) {
  return codeBlocks(markdown).flatMap(block => block.replace(/\\\r?\n/g, ' ').split('\n').flatMap(line => {
    if (!/\bcurl\s/.test(line)) return [];
    const url = line.match(/\$(?:API\b|\{API\})(\/v1\/[^\s"']+)/);
    if (!url) return [];
    const method = line.match(/(?:^|\s)(?:-[a-zA-Z]*X\s*|--request(?:=|\s+))([A-Z]+)/)?.[1] ?? 'GET';
    const path = url[1].split('?')[0].replace(/\$(?:\{\w+\}|\w+)/g, 'doc-value');
    return [{ method, path }];
  }));
}

function requestViolations(markdown, runtimeJson, openapiJson) {
  // Same effective route loading and server matcher as route-catalog-reconciliation.test.mjs.
  const table = loadRoutes(JSON.parse(runtimeJson), routes);
  const paths = JSON.parse(openapiJson).paths;
  return apiRequests(mainPath(markdown)).filter(({ method, path }) =>
    !matchRoute(table, method, path) &&
    !Object.entries(paths).some(([template, operations]) => operations[method.toLowerCase()] && templateMatches(template, path)) &&
    !exceptions.some(entry => entry.method === method && templateMatches(entry.path, path))
  ).map(({ method, path }) => `No handler: ${method} ${path}`);
}

function citationViolations(server, openapiJson) {
  const paths = JSON.parse(openapiJson).paths;
  const lines = server.split('\n').map(line => line.trim());
  return exceptions.flatMap(entry => {
    const citation = `${entry.source}: ${entry.method} ${entry.path}`;
    const errors = [];
    if (paths[entry.path]?.[entry.method.toLowerCase()]) errors.push(`${citation}: exception is now declared in OpenAPI`);
    if (lines.filter(line => line === entry.declaration).length !== 1) errors.push(`${citation}: handler declaration drifted`);
    return errors;
  });
}

function examplesViolations(examplesExist, files) {
  const errors = examplesExist ? ['docs-site/guide/examples.md must be unpublished'] : [];
  for (const [path, contents] of Object.entries(files)) {
    if (/\/guide\/examples\b|\bexamples\.md\b/.test(contents)) errors.push(`${path} links to unpublished examples`);
  }
  return errors;
}

function docsSourceFiles(directory = 'docs-site') {
  return readdirSync(new URL(`../../${directory}/`, import.meta.url), { withFileTypes: true }).flatMap(entry => {
    // Generated build outputs and installed dependencies are not documentation sources.
    if (['node_modules', 'cache', 'dist'].includes(entry.name)) return [];
    const path = `${directory}/${entry.name}`;
    return entry.isDirectory() ? docsSourceFiles(path) : [[path, read(path)]];
  });
}

function mainPath(markdown) {
  return markdown.split(/^## Local cluster \(operator\)\s*$/m)[0];
}

function transportViolations(markdown) {
  const main = mainPath(markdown);
  const errors = [];
  for (const forbidden of ['kubectl', 'port-forward', '127.0.0.1']) {
    if (main.includes(forbidden)) errors.push(`Main path contains ${forbidden}`);
  }
  for (const variable of ['API', 'IAM']) {
    if (!new RegExp(`^export ${variable}=["']https://<[^>]+>["']$`, 'm').test(main)) {
      errors.push(`${variable} must use an HTTPS hostname placeholder`);
    }
  }
  return errors;
}

function codeBlocks(markdown, languages) {
  return [...markdown.matchAll(/^```([^\n]*)\n([\s\S]*?)^```\s*$/gm)]
    .filter(match => !languages || languages.includes(match[1].trim()))
    .map(match => match[2]);
}

// Explicit non-shell exclusions: jq --arg bindings used inside single-quoted jq programs.
// No shell-internal or loop variables are currently needed by these examples.
const nonShellVariables = new Set(['tenant', 'workspace', 'action']);

function variableViolations(markdown) {
  const assigned = new Set();
  const errors = [];
  for (const [index, block] of codeBlocks(markdown, ['', 'bash', 'sh', 'shell']).entries()) {
    for (const match of block.matchAll(/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g)) {
      const variable = match[1] ?? match[2];
      const jqBinding = nonShellVariables.has(variable) && block.includes(`--arg ${variable} `);
      if (!assigned.has(variable) && !jqBinding) {
        errors.push(`Block ${index + 1}: $${variable} needs an assignment in an earlier block`);
      }
    }
    for (const match of block.matchAll(/^(?:export )?([A-Za-z_]\w*)=/gm)) assigned.add(match[1]);
  }
  return errors;
}

test('developer main path uses operator-provided public hostnames', () => {
  assert.deepEqual(transportViolations(developer), []);
});

test('transport checker rejects a seeded port-forward without writing docs', () => {
  const fixture = 'export API="https://<console hostname>"\nexport IAM="https://<identity hostname>"\n';
  assert.deepEqual(transportViolations(fixture), []);
  assert.ok(transportViolations(`${fixture}kubectl port-forward svc/example 8080:8080`).includes('Main path contains kubectl'));
  assert.deepEqual(transportViolations(`${fixture}\n## Local cluster (operator)\nkubectl port-forward svc/example 8080:8080`), []);
});

test('developer shell variables have sources in earlier blocks on the same page', () => {
  assert.deepEqual(variableViolations(mainPath(developer)), []);
});

test('Flows shell variables have sources in earlier blocks on the same page', () => {
  assert.deepEqual(variableViolations(read('docs-site/guide/flows.md')), []);
});

test('MCP shell variables have sources in earlier blocks on the same page', () => {
  assert.deepEqual(variableViolations(read('docs-site/guide/mcp.md')), []);
});

test('variable checker rejects unassigned variables, including braced and same-block uses', () => {
  const fixture = '```bash\nexport API="https://<console hostname>"\n```\n\n```bash\ncurl "$API/v1/workspaces/x"\n```';
  assert.deepEqual(variableViolations(fixture), []);
  for (const use of ['$UNASSIGNED', '${UNASSIGNED}', 'UNASSIGNED=x\necho $UNASSIGNED']) {
    assert.ok(variableViolations(`${fixture}\n\n\x60\x60\x60bash\n${use}\n\x60\x60\x60`).some(error => error.includes('$UNASSIGNED')));
  }
});

test('variable checker distinguishes YAML expressions from shell variables', () => {
  const yaml = '```yaml\ncollection: ${input.items}\nitem: ${item}\nindex: ${index}\nerror: ${error}\n```';
  assert.deepEqual(variableViolations(yaml), []);
  for (const language of ['', 'bash', 'sh', 'shell']) {
    assert.ok(variableViolations(`${yaml}\n\n\x60\x60\x60${language}\necho $item\n\x60\x60\x60`)
      .some(error => error.includes('$item')));
  }
});

test('each public API curl in the developer main path resolves to a handler', () => {
  assert.ok(apiRequests(mainPath(developer)).length > 0, 'walkthrough must include API requests');
  assert.deepEqual(requestViolations(developer, runtime, openapi), []);
  for (const entry of exceptions) {
    assert.ok(apiRequests(mainPath(developer)).some(request =>
      request.method === entry.method && templateMatches(entry.path, request.path)), 'allow-list must remain minimal');
  }
});

test('request checker rejects removed collection routes and wrong methods on GET-only routes', () => {
  const fixture = command => `\x60\x60\x60bash\n${command}\n\x60\x60\x60`;
  assert.deepEqual(requestViolations(fixture('curl "$API/v1/platform/runtime/knative"'), runtime, openapi), []);
  assert.deepEqual(requestViolations(fixture('curl "$API/v1/collections/x/documents"'), runtime, openapi),
    ['No handler: GET /v1/collections/x/documents']);
  assert.deepEqual(requestViolations(fixture('curl -X PUT "$API/v1/platform/runtime/knative"'), runtime, openapi),
    ['No handler: PUT /v1/platform/runtime/knative']);
  assert.deepEqual(apiRequests(fixture('curl -sX POST "${API}/v1/flows/workspaces/${WS}/flows/$FLOW/executions"')),
    [{ method: 'POST', path: '/v1/flows/workspaces/doc-value/flows/doc-value/executions' }]);
  assert.equal(templateMatches('/v1/flows/{flowId}', '/v1/flows/a/b'), false);
  assert.equal(templateMatches('/v1/flows/{flowId}', '/v1/flows/'), false);
});

test('allow-list citations point to current executor regexes and operations absent from OpenAPI', () => {
  const server = read(executorSource);
  assert.deepEqual(citationViolations(server, openapi), []);
  assert.ok(server.includes("const fl = '^/v1/flows/workspaces/([^/]+)/flows';"));
  assert.ok(server.includes("fl: '/v1/flows/workspaces/{workspaceId}/flows',"));
  assert.deepEqual(citationViolations(`\n${server}`, openapi), [], 'moved lines keep their citation');
  const { declaration } = exceptions[0];
  for (const changed of [server.replace(declaration, ''), `${server}\n${declaration}`]) {
    assert.ok(citationViolations(changed, openapi).length > 0, 'a missing or repeated declaration must fail');
  }
  const updatedOpenapi = JSON.parse(openapi);
  updatedOpenapi.paths[exceptions[0].path].post = {};
  assert.ok(citationViolations(server, JSON.stringify(updatedOpenapi)).some(error => error.includes('now declared')));
});

test('obsolete examples page is absent and no docs source links to it', () => {
  assert.deepEqual(examplesViolations(
    existsSync(new URL('../../docs-site/guide/examples.md', import.meta.url)),
    Object.fromEntries(docsSourceFiles()),
  ), []);
});

test('examples checker catches stale links anywhere in docs sources', () => {
  assert.deepEqual(examplesViolations(false, { 'guide/page.md': '[Developer](/guide/developer-end-to-end)' }), []);
  assert.ok(examplesViolations(true, {}).length > 0);
  for (const link of ['/guide/examples', './examples.md', '/guide/examples#data']) {
    assert.ok(examplesViolations(false, { 'nested/page.md': link }).length > 0);
  }
});

// Exact historical/legal exceptions, never a keyword-based content exemption.
const retiredEngineExceptions = [
  'docs-site/architecture/adrs.md', // ADR index also contains the original records.
  'docs-site/operations/openshift-airgapped-harbor.md', // Frozen unsupported 0.3.0 manual.
  'docs-site/guide/third-party-licenses.md',
];

function retiredEngineViolations(files, allowed = retiredEngineExceptions) {
  const paths = new Set(files.map(([path]) => path));
  return [
    ...allowed.filter(path => !paths.has(path)).map(path => `Missing exception: ${path}`),
    ...files.filter(([path, contents]) =>
      /\.(?:md|mdx|html|vue)$/i.test(path) && !allowed.includes(path) && /temporal/i.test(`${path}\n${contents}`)
    ).map(([path]) => `Retired engine reference: ${path}`),
  ];
}

test('current docs pages do not name the retired workflow engine', () => {
  assert.deepEqual(retiredEngineViolations(docsSourceFiles()), []);
});

test('retired engine checker rejects sample pages including code, links and mixed case', () => {
  for (const contents of ['Temporal', 'temporal', 'TeMpOrAl', '```sh\nTEMPORAL_ADDRESS=x\n```', '[ADR-11](/architecture/adrs#temporal)']) {
    const violations = retiredEngineViolations([['docs-site/nested/sample.md', contents]], []);
    assert.deepEqual(violations, ['Retired engine reference: docs-site/nested/sample.md']);
    assert.throws(() => assert.deepEqual(violations, []), assert.AssertionError,
      'the same assertion used for real pages must fail for this sample');
  }
  assert.deepEqual(retiredEngineViolations([['docs-site/TEMPORAL.md', 'Native engine']], []),
    ['Retired engine reference: docs-site/TEMPORAL.md']);
  assert.deepEqual(retiredEngineViolations([['docs-site/sample.md', 'Native engine']], []), []);
  assert.deepEqual(retiredEngineViolations([], ['docs-site/missing.md']),
    ['Missing exception: docs-site/missing.md']);
  assert.deepEqual(retiredEngineViolations([['docs-site/history.md', 'Temporal']], ['docs-site/history.md']), []);
  assert.deepEqual(retiredEngineViolations([['docs-site/history.md/other.md', 'Temporal']], ['docs-site/history.md']),
    ['Missing exception: docs-site/history.md', 'Retired engine reference: docs-site/history.md/other.md']);
});

function repetitionGuidanceViolations(page) {
  const required = [
    /Before the begin barrier,[\s\S]*?without consuming an attempt,[\s\S]*?`maxAttempts: 1`/,
    /Without a `retryPolicy`[\s\S]*?`AMBIGUOUS_INVOKE`[\s\S]*?`retryable: false`/,
    /With a `retryPolicy`[\s\S]*?not reclaimed[\s\S]*?`LEASE_EXPIRED`/,
    /can be repeated automatically[\s\S]*?`startToClose`[\s\S]*?`TASK_TIMEOUT`/,
    /`REQUEST_TIMEOUT`[\s\S]*?`UPSTREAM_UNAVAILABLE`[\s\S]*?destination may already have acted/,
    /only for idempotent destinations/,
  ];
  return required.flatMap((pattern, index) => pattern.test(page) ? [] : [`Missing repetition rule ${index}`]);
}

test('repetition guidance checker rejects missing lease, retry and idempotency rules', () => {
  const page = read('docs-site/architecture/flows.md');
  assert.deepEqual(repetitionGuidanceViolations(page), []);
  for (const phrase of ['without consuming an attempt', 'LEASE_EXPIRED', 'can be repeated automatically',
    'REQUEST_TIMEOUT', 'only for idempotent destinations']) {
    assert.ok(repetitionGuidanceViolations(page.replaceAll(phrase, 'omitted')).length > 0, phrase);
  }
});

test('native operating guidance preserves worker ambiguity and cancellation boundaries', () => {
  const worker = read('apps/workflow-worker/src/native-worker-runtime.mjs');
  assert.match(worker, /if \(task\.ambiguous\)\s*\{[^}]*failureReport\('AMBIGUOUS_INVOKE', false\)/);
  for (const path of ['docs-site/architecture/flows.md', 'docs-site/architecture/flows-runbook.md']) {
    const page = read(path);
    assert.deepEqual(repetitionGuidanceViolations(page), [], path);
    assert.match(page, /`AMBIGUOUS_INVOKE`/);
    assert.match(page, /`retryable: false`/);
    assert.doesNotMatch(page, /retryAmbiguous|policy permits ambiguous retries|cancel\/terminate/);
  }
  const backend = read('apps/control-plane-executor/src/runtime/workflow-backend.mjs');
  assert.match(backend, /failure\(400, 'NATIVE_TERMINATE_UNSUPPORTED'/);
  assert.match(read('docs-site/architecture/flows-runbook.md'), /terminate is refused for native runs with `400 NATIVE_TERMINATE_UNSUPPORTED`/);
});

test('executor native environment configuration is discoverable in the operator reference', () => {
  const backend = read('apps/control-plane-executor/src/runtime/workflow-backend.mjs');
  const page = read('docs-site/operations/environment-variables.md');
  const variables = [...new Set(backend.match(/env\.(FLOWS_NATIVE_[A-Z_]+)/g))];
  assert.ok(variables.length >= 8);
  for (const variable of variables) assert.ok(page.includes(`\x60${variable.slice(4)}\x60`), variable);
});

test('native runbook distinguishes hook refusals, quota evaluation and mail startup faults', () => {
  const page = read('docs-site/architecture/flows-runbook.md');
  const row = label => page.split('\n').find(line => line.startsWith(`| ${label}:`));
  const hook = row('Web start refused');
  for (const phrase of ['401 INVALID_SIGNATURE', '400', '429 RATE_LIMITED', 'Retry-After',
    '300 seconds', '60 starts per minute per hook', '30 refusals per minute per source',
    '`paused` field through the authenticated API', 'sender\'s clock',
    'same stable `FLOW_TRIGGER_SECRET_KEY`', 'without printing it', 'authentication_failed']) {
    assert.ok(hook.includes(phrase), phrase);
  }
  assert.match(row('Quota reached'), /metering_unavailable[\s\S]*usage is below the limit[\s\S]*metadata database access/);
  assert.match(row('Email disabled'), /CAPABILITY_UNAVAILABLE/);
  const startup = row('Bad or missing mail configuration');
  for (const phrase of ['password', 'SMTP_CONFIG_INVALID', 'pod events', 'native_worker_config_invalid', 'every step type stops']) {
    assert.ok(startup.includes(phrase), phrase);
  }
  assert.match(row('Email not sent'), /lost SMTP acknowledgement[\s\S]*duplicate delivery is safe/);
  for (const path of ['docs-site/architecture/flows.md', 'docs-site/architecture/flows-runbook.md']) {
    assert.ok(read(path).includes('public-flow-hooks.mjs'), path);
    assert.ok(!read(path).includes('webhook-handlers.mjs'), path);
  }
});
