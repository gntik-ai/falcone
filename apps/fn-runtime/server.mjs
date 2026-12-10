// Falcone function runtime — the container image each function's Knative Service
// runs. It loads the function source from FN_SRC (set per ksvc revision) and, on
// POST, executes main(params) and returns { status, result, logs }. Knative scales
// this from zero per function; the control-plane invokes it over the ksvc URL.
//
// nodejs convention (OpenWhisk-compatible): the source defines a `main(params)`
// function (global, module.exports.main, or exports.main) returning a value/Promise.
import http from 'node:http';
import path from 'node:path';
import querystring from 'node:querystring';
import { getQuickJS } from 'quickjs-emscripten';
import { pathToFileURL } from 'node:url';
import { createInvocationVerifier } from './invocation-auth.mjs';

const PORT = Number(process.env.PORT || 8080);
// The Knative revision timeout is capped at five minutes.
const MAX_INVOCATION_MS = 300_000;
// Only these data-only module methods cross the interpreter boundary.
const tenantModules = {
  path: {
    basename: path.posix.basename, dirname: path.posix.dirname, extname: path.posix.extname,
    format: path.posix.format, isAbsolute: path.posix.isAbsolute, join: path.posix.join,
    normalize: path.posix.normalize, parse: path.posix.parse,
    relative: (from, to) => path.posix.relative(path.posix.resolve('/', from), path.posix.resolve('/', to)),
    resolve: (...parts) => path.posix.resolve('/', ...parts),
  },
  querystring: {
    escape: querystring.escape, unescape: querystring.unescape, parse: querystring.parse,
    decode: querystring.decode, stringify: querystring.stringify, encode: querystring.encode,
  },
};
const moduleMembers = JSON.stringify(Object.fromEntries(Object.entries(tenantModules)
  .map(([name, members]) => [name, Object.keys(members)])));

const bootstrap = String.raw`(async (source, input, modules, env, call, fetchText, finish) => {
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  const builtins = Object.create(null);
  for (const [name, keys] of Object.entries(parse(modules))) {
    const members = Object.create(null);
    for (const key of keys) {
      members[key] = (...args) => {
        const response = parse(call(name, key, stringify(args)));
        if ('error' in response) throw new Error(response.error);
        return response.value;
      };
    }
    builtins[name] = members;
  }
  builtins.path.sep = '/';
  builtins.path.delimiter = ':';
  builtins.path.posix = builtins.path;
  const require = (specifier) => {
    if (typeof specifier !== 'string') throw new TypeError('Module specifier must be a string');
    const name = specifier.startsWith('node:') ? specifier.slice(5) : specifier;
    if (!Object.hasOwn(builtins, name)) throw new Error('Module is unavailable to tenant functions: ' + specifier);
    return builtins[name];
  };
  const console = {};
  for (const level of ['log', 'info', 'warn', 'error']) {
    console[level] = (...args) => call('console', level, stringify(args.map(String)));
  }
  globalThis.console = console;
  // Only explicitly projected workspace secret values are exposed.
  globalThis.process = Object.freeze({ env: Object.freeze(Object.assign(Object.create(null), parse(env))) });
  globalThis.fetch = async (url, options = {}) => {
    const response = parse(await fetchText(String(url), stringify(options)));
    if ('error' in response) throw new TypeError(response.error);
    const { body, headers, ...metadata } = response;
    const entries = new Map(headers);
    let used = false;
    const text = async () => {
      if (used) throw new TypeError('Response body already consumed');
      used = true;
      return body;
    };
    return { ...metadata, get bodyUsed() { return used; }, text, json: async () => parse(await text()),
      headers: { get: (name) => entries.get(String(name).toLowerCase()) ?? null,
        has: (name) => entries.has(String(name).toLowerCase()), [Symbol.iterator]: () => entries.entries() } };
  };
  try {
    const module = { exports: {} };
    const compiled = new Function('module', 'exports', 'require', 'console', source +
      '\n;return (typeof main !== "undefined") ? main : (module.exports && module.exports.main);');
    const main = compiled(module, module.exports, require, console);
    if (typeof main !== 'function') throw new Error('the action must define a main(params) function');
    const result = await main(...parse(input));
    finish(stringify({ result: result === undefined ? {} : result }));
  } catch (error) {
    finish(stringify({ error: error instanceof Error ? error.message : String(error) }));
  }
})`;

export async function resolveMain(source, params, context, captureConsole, secretEnv = {}) {
  const engine = await getQuickJS();
  const runtime = engine.newRuntime();
  const vm = runtime.newContext();
  const abort = new AbortController();
  const pending = new Map();
  const deadline = Date.now() + MAX_INVOCATION_MS;
  runtime.setInterruptHandler(() => Date.now() >= deadline);
  const timeout = setTimeout(() => abort.abort(), MAX_INVOCATION_MS);
  let output;
  try {
    const entry = vm.unwrapResult(vm.evalCode(bootstrap));
    const input = [source, JSON.stringify([params, context]), moduleMembers, JSON.stringify(secretEnv)]
      .map((value) => vm.newString(value));
    const call = vm.newFunction('call', (moduleHandle, keyHandle, argsHandle) => {
      const module = vm.getString(moduleHandle);
      const key = vm.getString(keyHandle);
      try {
        const args = JSON.parse(vm.getString(argsHandle));
        if (module === 'console' && Object.hasOwn(captureConsole, key)) {
          captureConsole[key](...args);
          return vm.undefined;
        }
        if (!Object.hasOwn(tenantModules, module) || !Object.hasOwn(tenantModules[module], key)) {
          throw new Error('Module method is unavailable');
        }
        return vm.newString(JSON.stringify({ value: tenantModules[module][key](...args) }));
      } catch (error) {
        return vm.newString(JSON.stringify({ error: error.message }));
      }
    });
    const fetchText = vm.newFunction('fetchText', (urlHandle, optionsHandle) => {
      const url = vm.getString(urlHandle);
      const options = JSON.parse(vm.getString(optionsHandle)) ?? {};
      const promise = vm.newPromise();
      const task = fetch(url, {
        method: options.method, headers: options.headers, body: options.body,
        redirect: options.redirect, signal: abort.signal,
      }).then(async (response) => ({
        status: response.status, statusText: response.statusText, url: response.url,
        redirected: response.redirected, ok: response.ok, headers: [...response.headers],
        body: await response.text(),
      })).catch((error) => ({ error: error.message })).then((response) => {
        if (!promise.alive) return;
        vm.newString(JSON.stringify(response)).consume((data) => promise.resolve(data));
      });
      pending.set(task, promise);
      const release = () => {
        if (pending.delete(task)) promise.dispose();
      };
      task.then(release, release);
      // The interpreter retains its own reference to the returned promise.
      return promise.handle.dup();
    });
    const finish = vm.newFunction('finish', (value) => {
      output = JSON.parse(vm.getString(value));
    });
    const handles = [entry, ...input, call, fetchText, finish];
    try {
      vm.unwrapResult(vm.callFunction(entry, vm.undefined, ...handles.slice(1))).dispose();
    } finally {
      for (const handle of handles) handle.dispose();
    }
    while (!output) {
      vm.unwrapResult(runtime.executePendingJobs());
      if (output) break;
      if (pending.size === 0 || abort.signal.aborted) throw new Error('Function invocation did not complete');
      await Promise.race(pending.keys());
    }
    if (Object.hasOwn(output, 'error')) throw new Error(output.error);
    return output.result;
  } finally {
    clearTimeout(timeout);
    abort.abort();
    for (const promise of pending.values()) promise.dispose();
    pending.clear();
    vm.dispose();
    runtime.dispose();
  }
}

// Public keys and target identity are fixed for the revision before any FN_SRC evaluation.
export function createRuntimeServer(env = process.env) {
  const verifyInvocation = createInvocationVerifier(env);
  const secretEnv = Object.fromEntries((env.FN_SECRET_ENV_NAMES || '').split(',')
    .filter((name) => name && Object.hasOwn(env, name))
    .map((name) => [name, env[name]]));
  return http.createServer((req, res) => {
    // GET = readiness/health (Knative probes the container).
    if (req.method !== 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ status: 'ready', runtime: 'nodejs', node: process.version }));
    }
    // Missing credentials are rejected even before reading the body.
    const authorization = req.headers.authorization;
    const unauthorized = () => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized invocation' }));
    };
    if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) return unauthorized();
    const credential = authorization.slice(7);
    const redact = (value) => String(value).split(credential).join('[REDACTED]');
    const chunks = [];
    let bodyLength = 0;
    req.on('data', (c) => {
      bodyLength += c.length;
      if (bodyLength > 5e6) return req.destroy();
      chunks.push(c);
    });
    req.on('end', async () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const context = verifyInvocation(authorization, body);
      if (!context) return unauthorized();
      let params = {};
      if (body) { try { params = JSON.parse(body); } catch { params = {}; } }
      const logs = [];
      const cc = {
        log: (...a) => logs.push(a.map(redact).join(' ')),
        info: (...a) => logs.push(a.map(redact).join(' ')),
        warn: (...a) => logs.push(a.map(redact).join(' ')),
        error: (...a) => logs.push(a.map(redact).join(' '))
      };
      try {
        // #639: only the verified claims provide caller context; headers and params cannot forge it.
        const result = await resolveMain(process.env.FN_SRC || '', params, context, cc, secretEnv);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(redact(JSON.stringify({ status: 'success', result: result === undefined ? {} : result, logs })));
      } catch (e) {
        // Never log a raw tenant-controlled error: it may contain invocation credentials.
        const message = redact(e instanceof Error ? e.message : String(e));
        console.error('[fn-runtime] action threw:', message);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'failure', result: { error: message }, logs }));
      }
    });
  });
}
const server = createRuntimeServer();
// Bind only when run as the container entrypoint (CMD ["node","server.mjs"]); a
// test that imports this module gets `server` + the helpers without binding a port.
export { server };
const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) server.listen(PORT, () => console.log(`fn-runtime listening on :${PORT}`));
