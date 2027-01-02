import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createSecureContext, TLSSocket, createServer as createTlsServer } from 'node:tls';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { emailSend } from '../../apps/workflow-worker/src/activities/email-send.mjs';
import { loadSmtpSettings } from '../../apps/workflow-worker/src/activities/smtp-settings.mjs';
import { mintExecutionToken } from '../../apps/workflow-worker/src/activities/execution-token.mjs';
import { createAssertionSigner, createNativeStore, createNativeWorker, executeNativeTask, loadConfig, startNativeHost } from '../../apps/workflow-worker/src/native-worker-runtime.mjs';
import { translateNativeDefinition } from '../../apps/control-plane-executor/src/runtime/native-flow-definition.mjs';

process.env.FLOW_EXECUTION_TOKEN_SECRET ??= randomBytes(32).toString('hex');
const password = randomBytes(12).toString('hex');
// Throwaway certificate, generated to stdout so that no key is written to disk.
const pem = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
  '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', '-', '-out', '-'], { encoding: 'utf8' }).stdout;
const tls = {
  key: pem.match(/-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----/)[0],
  cert: pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/)[0],
};

const SECRETS = ['alice@rcpt.example', 'bob@rcpt.example', 'Quarterly secret subject', 'very private body'];
const params = { to: SECRETS.slice(0, 2), subject: SECRETS[2], body: `${SECRETS[3]}\n.leading dot\n` };
const tenant = { tenantId: 'tenant-a', workspaceId: 'workspace-a' };

/**
 * Scripted SMTP server. `answer(verb, line)` overrides a reply: a string is sent as is,
 * an array is sent as separate fragments, 'DROP' closes the connection and 'SILENT' never answers. Verbs: GREETING, EHLO, STARTTLS,
 * AUTH, MAIL, RCPT, DATA, BODY (the reply after the message data).
 */
async function smtpServer(t, { security = 'none', auth, starttls = security === 'starttls', answer = () => undefined } = {}) {
  const state = { messages: [], commands: [], connections: 0 };
  const sockets = new Set();
  const session = (socket, secure, greet = true) => {
    sockets.add(socket);
    let buffer = '', data, login;
    const envelope = { to: [] };
    const reply = (verb, fallback, line) => {
      const value = answer(verb, line) ?? fallback;
      if (value === 'DROP') socket.destroy();
      else if (Array.isArray(value)) {
        value.forEach((fragment, i) => setTimeout(() => { if (!socket.destroyed) socket.write(`${fragment}\r\n`); }, i * 30));
      } else if (value !== 'SILENT') socket.write(`${value}\r\n`);
      return value;
    };
    const checkAuth = (user, pass, line) => reply('AUTH', auth && user === auth.user && pass === auth.pass ? '235 ok' : '535 bad credentials', line);
    const onData = chunk => {
      buffer += chunk.toString('utf8');
      let end;
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 2);
        if (data) {
          if (line !== '.') { data.push(line); continue; }
          state.messages.push({ ...envelope, secure, data: data.join('\r\n') }); data = undefined;
          reply('BODY', '250 queued', line); continue;
        }
        state.commands.push(line);
        if (login) {
          login.push(Buffer.from(line, 'base64').toString());
          if (login.length === 1) socket.write('334 UGFzc3dvcmQ6\r\n');
          else { checkAuth(...login, line); login = undefined; }
          continue;
        }
        const verb = line.split(/[ :]/)[0].toUpperCase();
        if (verb === 'EHLO') {
          const extensions = ['test.example', ...(starttls && !secure ? ['STARTTLS'] : []), ...(auth ? [`AUTH ${auth.mechanisms ?? 'PLAIN LOGIN'}`] : [])];
          reply(verb, extensions.map((e, i) => `250${i === extensions.length - 1 ? ' ' : '-'}${e}`).join('\r\n'), line);
        } else if (verb === 'STARTTLS') {
          if (reply(verb, '220 go ahead', line).startsWith('220')) {
            socket.removeListener('data', onData);
            const upgraded = new TLSSocket(socket, { isServer: true, secureContext: createSecureContext(tls) });
            upgraded.on('error', () => {});
            session(upgraded, true, false);
            return;
          }
        } else if (verb === 'AUTH') {
          const [, mechanism, initial] = line.split(' ');
          if (mechanism === 'PLAIN') checkAuth(...Buffer.from(initial, 'base64').toString().split('\0').slice(1), line);
          else { login = []; socket.write('334 VXNlcm5hbWU6\r\n'); }
        } else if (verb === 'MAIL') { envelope.from = line.slice(10); reply(verb, '250 ok', line); }
        else if (verb === 'RCPT') { envelope.to.push(line.slice(8)); reply(verb, '250 ok', line); }
        else if (verb === 'DATA') { if (reply(verb, '354 continue', line).startsWith('354')) data = []; }
        else if (verb === 'QUIT') socket.end('221 bye\r\n');
        else socket.write('502 unknown\r\n');
      }
    };
    socket.on('data', onData);
    socket.on('error', () => {});
    if (greet) reply('GREETING', '220 test.example ESMTP');
  };
  const onConnection = secure => socket => { state.connections++; session(socket, secure); };
  const server = security === 'tls' ? createTlsServer(tls, onConnection(true)) : createServer(onConnection(false));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  state.settings = { host: '127.0.0.1', port: server.address().port, security, from: 'flows@sender.example', ca: tls.cert,
    ...(auth ? { username: 'mailer', password } : {}) };
  return state;
}

const send = (smtp, extra = {}, context) => emailSend({ params: { ...params, ...extra }, tenant, context }, { smtp });
async function failure(promise) {
  const error = await promise.then(() => assert.fail('expected the step to fail'), e => e);
  assert.equal(error.name, 'TaskError');
  for (const secret of SECRETS) assert.ok(!`${error.message} ${error.stack}`.includes(secret));
  return [error.code, error.retryable];
}

for (const security of ['none', 'starttls', 'tls']) {
  for (const signIn of [false, true]) {
    test(`email.send delivers over ${security} ${signIn ? 'with' : 'without'} sign-in`, async t => {
      const server = await smtpServer(t, { security, auth: signIn ? { user: 'mailer', pass: password } : undefined });
      const result = await send(server.settings);
      assert.deepEqual(Object.keys(result), ['status', 'messageId']);
      assert.equal(result.status, 'success');
      assert.match(result.messageId, /^<[0-9a-f-]{36}@sender\.example>$/);
      assert.equal(server.messages.length, 1);
      const [message] = server.messages;
      assert.equal(message.secure, security !== 'none');
      assert.equal(message.from, '<flows@sender.example>');
      assert.deepEqual(message.to, ['<alice@rcpt.example>', '<bob@rcpt.example>']);
      const [headers, body] = message.data.split('\r\n\r\n');
      assert.match(headers, /^From: flows@sender\.example\r\n/);
      assert.ok(headers.includes(`Message-ID: ${result.messageId}`));
      assert.ok(headers.includes(`Subject: ${SECRETS[2]}\r\n`));
      assert.equal(Buffer.from(body, 'base64').toString(), `${SECRETS[3]}\r\n.leading dot\r\n`);
      assert.equal(server.commands.some(c => c.startsWith('AUTH')), signIn);
    });
  }
}

test('email.send signs in with LOGIN when PLAIN is not offered', async t => {
  const server = await smtpServer(t, { auth: { user: 'mailer', pass: password, mechanisms: 'LOGIN' } });
  await send(server.settings);
  assert.equal(server.messages.length, 1);
});

test('a long non-ASCII subject is sent as folded encoded words', async t => {
  const server = await smtpServer(t);
  const subject = 'Résumé 📨 '.repeat(20);
  await send(server.settings, { subject });
  const header = /\r\nSubject: ((?:.*)(?:\r\n .*)*)/.exec(server.messages[0].data)[1];
  assert.ok(header.split('\r\n ').every(word => word.length <= 75));
  assert.equal([...header.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)].map(m => Buffer.from(m[1], 'base64').toString()).join(''), subject);
});

test('TLS certificates are verified and starttls never downgrades', async t => {
  for (const security of ['tls', 'starttls']) {
    const server = await smtpServer(t, { security });
    const { ca, ...untrusted } = server.settings;
    assert.deepEqual(await failure(send(untrusted)), ['EMAIL_UNAVAILABLE', true]);
    assert.equal(server.messages.length, 0);
  }
  const plain = await smtpServer(t);
  assert.deepEqual(await failure(send({ ...plain.settings, security: 'starttls' })), ['EMAIL_UNAVAILABLE', true]);
  assert.ok(!plain.commands.some(c => c.startsWith('MAIL')));
  const injected = await smtpServer(t, { security: 'starttls', answer: verb => verb === 'STARTTLS' ? '220 go\r\n250 injected' : undefined });
  assert.deepEqual(await failure(send(injected.settings)), ['EMAIL_UNAVAILABLE', true]);
});

for (const [verb, reply, expected] of [
  ['GREETING', '421 later', ['EMAIL_DEFERRED', true]],
  ['GREETING', '554 no', ['EMAIL_REJECTED', false]],
  ['GREETING', 'garbage', ['EMAIL_UNAVAILABLE', true]],
  ['GREETING', 'DROP', ['EMAIL_UNAVAILABLE', true]],
  ['EHLO', '421 later', ['EMAIL_DEFERRED', true]],
  ['MAIL', '451 later', ['EMAIL_DEFERRED', true]],
  ['MAIL', '550 no alice@rcpt.example', ['EMAIL_REJECTED', false]],
  ['RCPT', '450 later', ['EMAIL_DEFERRED', true]],
  ['RCPT', '550 no', ['EMAIL_REJECTED', false]],
  ['DATA', '451 later', ['EMAIL_DEFERRED', true]],
  ['DATA', '554 no', ['EMAIL_REJECTED', false]],
  ['DATA', 'DROP', ['EMAIL_UNAVAILABLE', true]],
  ['BODY', '451 not accepted', ['EMAIL_DEFERRED', true]],
  ['BODY', '554 no', ['EMAIL_REJECTED', false]],
  ['BODY', 'DROP', ['EMAIL_OUTCOME_UNKNOWN', false]],
  ['BODY', 'SILENT', ['EMAIL_OUTCOME_UNKNOWN', false]],
  ['BODY', 'garbage', ['EMAIL_OUTCOME_UNKNOWN', false]],
  ['BODY', '354 again', ['EMAIL_OUTCOME_UNKNOWN', false]],
]) {
  test(`${verb} answered "${reply}" fails ${expected[0]}`, async t => {
    const server = await smtpServer(t, { answer: v => v === verb ? reply : undefined });
    assert.deepEqual(await failure(send({ ...server.settings, timeoutMs: 500 })), expected);
    assert.equal(server.messages.length, verb === 'BODY' ? 1 : 0);
  });
}

for (const [first, last] of [['250', '451'], ['250', '554'], ['451', '250'], ['554', '451']]) {
  for (const [delivery, reply] of [
    ['coalesced', `${first}-message queued\r\n${last} connection closing`],
    ['fragmented', [`${first}-message queued`, `${last} connection closing`]],
    ['inconsistent continuation', `${first}-message queued\r\n${last}-connection closing\r\n${first} bye`],
  ]) {
    test(`a ${delivery} ${first}/${last} reply is unintelligible`, async t => {
      for (const [verb, expected] of [['MAIL', ['EMAIL_UNAVAILABLE', true]], ['BODY', ['EMAIL_OUTCOME_UNKNOWN', false]]]) {
        const server = await smtpServer(t, { answer: v => v === verb ? reply : undefined });
        assert.deepEqual(await failure(send({ ...server.settings, timeoutMs: 500 })), expected);
        assert.equal(server.messages.length, verb === 'BODY' ? 1 : 0);
      }
    });
  }
}

test('a consistent multiline reply is accepted', async t => {
  const server = await smtpServer(t, { answer: v => v === 'BODY' ? ['250-message queued', '250 bye'] : undefined });
  assert.equal((await send(server.settings)).status, 'success');
});

test('one refused recipient stops the step before any data is sent', async t => {
  const server = await smtpServer(t, { answer: (verb, line) => verb === 'RCPT' && line.includes('bob@') ? '550 unknown user' : undefined });
  assert.deepEqual(await failure(send(server.settings)), ['EMAIL_REJECTED', false]);
  assert.ok(!server.commands.includes('DATA'));
});

test('a refused sign-in is not retried and nothing is sent', async t => {
  const server = await smtpServer(t, { auth: { user: 'mailer', pass: 'something else' } });
  assert.deepEqual(await failure(send(server.settings)), ['EMAIL_REJECTED', false]);
  assert.ok(!server.commands.some(c => c.startsWith('MAIL')));
});

test('a refused connection is retryable', async () => {
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const { port } = server.address(); server.close(); await once(server, 'close');
  assert.deepEqual(await failure(send({ host: '127.0.0.1', port, security: 'none', from: 'flows@sender.example' })), ['EMAIL_UNAVAILABLE', true]);
});

test('an abort is retryable before the data was sent and not after', async t => {
  for (const [verb, expected] of [['MAIL', ['EMAIL_UNAVAILABLE', true]], ['BODY', ['EMAIL_OUTCOME_UNKNOWN', false]]]) {
    const controller = new AbortController();
    const server = await smtpServer(t, { answer: v => { if (v !== verb) return undefined; setImmediate(() => controller.abort()); return 'SILENT'; } });
    assert.deepEqual(await failure(send(server.settings, {}, { stepSignal: controller.signal })), expected);
  }
});

test('invalid input, including a sender and header injection, is refused before connecting', async t => {
  const server = await smtpServer(t);
  for (const extra of [
    { from: 'someone@else.example' }, { from: '' }, { cc: ['c@rcpt.example'] },
    { to: [] }, { to: 'alice@rcpt.example' }, { to: Array(21).fill('a@rcpt.example') }, { to: ['not-an-address'] },
    { to: ['a@rcpt.example\r\nBcc: x@evil.example'] }, { to: ['a@rcpt.example\n'] }, { to: ['a@rcpt.example> NOTIFY=NEVER'] },
    { to: ['Alice <a@rcpt.example>'] },
    { subject: 'hi\r\nBcc: x@evil.example' }, { subject: 'hi\n' }, { subject: 'hi\r' }, { subject: 'hi\u2028x' },
    { subject: undefined }, { subject: 'x'.repeat(301) },
    { body: 5 }, { body: 'é'.repeat(128 * 1024 + 1) },
  ]) assert.deepEqual(await failure(send(server.settings, extra)), ['VALIDATION_ERROR', false], JSON.stringify(extra).slice(0, 80));
  assert.equal(server.connections, 0);
  await send(server.settings, { to: Array(20).fill('a@rcpt.example'), subject: 'x'.repeat(300), body: 'x'.repeat(256 * 1024) });
  assert.equal(server.messages.length, 1);
});

const base = { FLOW_SMTP_HOST: 'mail', FLOW_SMTP_FROM: 'flows@sender.example' };

test('settings: absent is disabled, defaults apply and partial or unsafe values stop without showing a secret', async () => {
  assert.equal(await loadSmtpSettings({}), undefined);
  assert.equal(await loadSmtpSettings({ FLOW_SMTP_HOST: '', FLOW_SMTP_FROM: ' ' }), undefined);
  assert.deepEqual({ ...await loadSmtpSettings(base) }, { host: 'mail', port: 587, security: 'starttls', from: 'flows@sender.example' });
  assert.equal((await loadSmtpSettings({ ...base, FLOW_SMTP_SECURITY: 'tls' })).port, 465);
  for (const host of ['mail', 'localhost', '127.0.0.1', 'mail.ns.svc', 'mail.ns.svc.cluster.local']) {
    assert.equal((await loadSmtpSettings({ ...base, FLOW_SMTP_HOST: host, FLOW_SMTP_SECURITY: 'none' })).port, 25);
  }
  // A file that holds a recognisable value and is certainly readable.
  const signedIn = await loadSmtpSettings({ ...base, FLOW_SMTP_USERNAME: 'mailer', FLOW_SMTP_PASSWORD_FILE: new URL(import.meta.url).pathname });
  assert.ok(signedIn.password.length > 0);
  assert.ok(!JSON.stringify(signedIn).includes('password'));
  const marker = 'hunter2-marker';
  for (const env of [
    { FLOW_SMTP_HOST: 'mail' }, { FLOW_SMTP_FROM: 'flows@sender.example' }, { FLOW_SMTP_PORT: '25' },
    { FLOW_SMTP_USERNAME: marker }, { ...base, FLOW_SMTP_USERNAME: marker }, { ...base, FLOW_SMTP_PASSWORD_FILE: marker },
    { ...base, FLOW_SMTP_USERNAME: marker, FLOW_SMTP_PASSWORD_FILE: `/nonexistent/${marker}` },
    { ...base, FLOW_SMTP_USERNAME: marker, FLOW_SMTP_PASSWORD_FILE: '/dev/null' },
    { ...base, FLOW_SMTP_SECURITY: marker }, { ...base, FLOW_SMTP_PORT: marker }, { ...base, FLOW_SMTP_PORT: '70000' },
    { ...base, FLOW_SMTP_FROM: `Name <${marker}@x.example>` }, { ...base, FLOW_SMTP_HOST: `user:${marker}@mail` },
    ...['smtp.example.com', '10.0.0.5', '2001:db8::1', '2130706433'].map(host => ({ ...base, FLOW_SMTP_HOST: host, FLOW_SMTP_SECURITY: 'none' })),
  ]) {
    await assert.rejects(loadSmtpSettings(env), error => {
      assert.equal(error.code, 'SMTP_CONFIG_INVALID', JSON.stringify(env));
      assert.match(error.message, /FLOW_SMTP_/);
      assert.ok(!error.message.includes(marker));
      return true;
    });
  }
});

const { privateKey } = generateKeyPairSync('ed25519');
const config = { issuer: 'worker', audience: 'engine', caller: 'hosted', keyId: 'kid', actorSubject: 'worker',
  concurrency: 8, workspaceConcurrency: 2, graceMs: 100, requestTimeoutMs: 2000, excludeFunctions: [], healthPort: 0 };
const assertion = createAssertionSigner(config, privateKey);
const store = { owns: async () => true, credential: async () => mintExecutionToken(tenant.tenantId, tenant.workspaceId),
  scopes: async () => [tenant], probe: async () => {}, probeScope: async () => tenant };
const task = () => ({ ...tenant, type: 'email.send', runId: 'run-a', rootRunId: 'run-a', operationId: 'op', attemptId: 'attempt',
  fencingToken: '1', expectedRevision: '0', leaseUntil: new Date(Date.now() + 10000).toISOString(), input: params, ambiguous: false });

test('the configuration loader reads the FLOW_SMTP settings', async () => {
  const env = Object.fromEntries(Object.entries({ ENGINE_URL: 'http://127.0.0.1:1234', ISSUER: 'worker', AUDIENCE: 'engine',
    CALLER: 'hosted', KEY_ID: 'kid', ACTOR_SUBJECT: 'worker', SIGNING_KEY_FILE: '/mounted/key' }).map(([k, v]) => [`NATIVE_WORKER_${k}`, v]));
  assert.equal((await loadConfig(env)).smtp, undefined);
  assert.equal((await loadConfig({ ...env, ...base })).smtp.host, 'mail');
  await assert.rejects(loadConfig({ ...env, FLOW_SMTP_HOST: 'mail' }), { code: 'SMTP_CONFIG_INVALID' });
});

test('email.send is claimed with or without a mail server, and readiness does not depend on it', async t => {
  for (const smtp of [undefined, { host: '127.0.0.1', port: 1, security: 'none', from: 'flows@sender.example' }]) {
    const claimed = [];
    const host = await startNativeHost({ config: { ...config, smtp }, store, assertion, probeEngine: async () => {},
      readKey: async () => {}, engine: async (s, op, body) => { claimed.push(body.taskTypes); return null; } });
    t.after(() => host.stop());
    while (!claimed.length) await delay(5);
    assert.ok(claimed[0].includes('email.send'));
    assert.equal((await fetch(`http://127.0.0.1:${host.server.address().port}/readyz`)).status, 200);
    host.stop(); await host.done;
  }
});

test('a native worker sends the step and neither logs nor reports addresses, subject or body', async t => {
  for (const [answer, operation] of [[() => undefined, 'complete'], [verb => verb === 'RCPT' ? '550 alice@rcpt.example unknown' : undefined, 'fail']]) {
    const server = await smtpServer(t, { answer });
    const written = [], reports = [];
    for (const method of ['log', 'error', 'warn', 'info', 'debug']) t.mock.method(console, method, (...args) => written.push(args.join(' ')));
    let claimed = false;
    const worker = createNativeWorker({ config: { ...config, smtp: server.settings }, store, assertion, log: line => written.push(line),
      engine: async (s, op, body) => {
        if (op === 'claim') { if (claimed) return null; claimed = true; return task(); }
        if (op === 'complete' || op === 'fail') reports.push({ op, body });
        return { accepted: true };
      } });
    while (!reports.length) await delay(5);
    worker.stop(); await worker.done;
    t.mock.restoreAll();
    assert.equal(reports[0].op, operation);
    if (operation === 'complete') assert.deepEqual(Object.keys(reports[0].body.output), ['status', 'messageId']);
    else assert.equal(reports[0].body.error.code, 'EMAIL_REJECTED');
    for (const secret of SECRETS) assert.ok(!`${written.join('\n')}${JSON.stringify(reports)}`.includes(secret));
  }
});

test('a task offered to a worker without a mail server fails as unavailable', async () => {
  const reports = [];
  await executeNativeTask({ scope: tenant, task: task(), store, config, assertion, log: () => {},
    engine: async (s, op, body) => { if (op !== 'begin') reports.push(body); return { accepted: true }; } });
  assert.equal(reports[0].error.code, 'CAPABILITY_UNAVAILABLE');
});

test('the worker process stops at start on a half-set mail configuration and names no value', () => {
  const env = { PATH: process.env.PATH, NATIVE_WORKER_ENGINE_URL: 'http://127.0.0.1:1', NATIVE_WORKER_ISSUER: 'i', NATIVE_WORKER_AUDIENCE: 'a',
    NATIVE_WORKER_CALLER: 'c', NATIVE_WORKER_KEY_ID: 'k', NATIVE_WORKER_ACTOR_SUBJECT: 's', NATIVE_WORKER_SIGNING_KEY_FILE: '/x',
    FLOW_SMTP_HOST: 'hunter2-marker' };
  const child = spawnSync(process.execPath, ['--input-type=module', '-e',
    "const { main } = await import('./apps/workflow-worker/src/native-worker-runtime.mjs'); await main();"], { env, encoding: 'utf8' });
  assert.notEqual(child.status, 0);
  const line = child.stderr.split('\n').find(l => l.startsWith('{"event":"native_worker_config_invalid"'));
  assert.match(JSON.parse(line).message, /FLOW_SMTP_FROM/);
  assert.ok(!line.includes('hunter2-marker'));
});

// ---- approval reminders (#2540) ----
const NAMES = { flow: 'Purchase\r\nBcc: injected@evil.example', step: 'Check it\nX-Header: 1' };
// The input the engine holds after publication, plus the `notice` data it adds to each mail.
const reminderTask = (reminders, number, extra = {}) => {
  const definition = { apiVersion: 'v1.0', name: NAMES.flow, nodes: [{ id: 'review', name: NAMES.step, type: 'approval', timeout: 'P2D',
    form: [{ name: 'amount', label: 'Secret amount label', type: 'number' }], reminders }] };
  const { input } = translateNativeDefinition({ flowId: 'purchase', version: 1, definition }).definition.graph.nodes[0].notices.task;
  const kind = number ? 'reminder' : 'requested';
  return { ...task(), nodeId: 'review', operationId: JSON.stringify(['approval-notice', 'review', kind, number, 1]),
    input: { ...input, notice: { kind, number, nodeId: 'review', startedAt: '2027-01-02T10:00:00.000Z', dueAt: '2027-01-03T10:00:00.000Z' } }, ...extra };
};
// An approval may wait longer than a run's credential lasts: a reminder must not ask for one.
const expired = { ...store, credential: async () => { throw new Error('EXECUTION_CREDENTIAL_EXPIRED'); },
  runLink: async () => ({ executionId: 'tenant-a:workspace-a:purchase:native-1', flowId: 'purchase' }) };
const mailOf = message => {
  const [headers, ...body] = message.data.split('\r\n\r\n');
  // Long subjects travel as encoded words.
  const raw = /^Subject: (.*(?:\r\n .*)*)/m.exec(headers)[1];
  const words = [...raw.matchAll(/=\?UTF-8\?B\?([^?]*)\?=/g)].map(match => Buffer.from(match[1], 'base64'));
  return { headers, subject: words.length ? Buffer.concat(words).toString('utf8') : raw, body: Buffer.from(body.join(''), 'base64').toString('utf8') };
};
async function remind(t, claimed, { consoleUrl, runStore = expired, answer } = {}) {
  const server = await smtpServer(t, { answer });
  const reports = [], written = [];
  await executeNativeTask({ scope: tenant, task: claimed, store: runStore, config: { ...config, consoleUrl }, assertion,
    deps: { smtp: server.settings }, log: line => written.push(line),
    engine: async (s, op, body) => { if (op === 'complete' || op === 'fail') reports.push({ op, body }); return { accepted: true }; } });
  return { server, reports, written };
}

test('a reminder mail holds names, link and due time, and numbers itself from the second mail on', async t => {
  const reminders = { to: ['alice@rcpt.example'], onStart: true, after: 'P1D', text: 'Please decide.' };
  const consoleUrl = 'https://console.example.org';
  const first = await remind(t, reminderTask(reminders, 0), { consoleUrl });
  assert.equal(first.reports[0].op, 'complete');
  const mail = mailOf(first.server.messages[0]);
  assert.deepEqual(first.server.messages[0].to.length, 1);
  assert.equal(mail.body.replaceAll('\r\n', '\n'), [
    'Please decide.', '', 'Flow: Purchase Bcc: injected@evil.example', 'Step: Check it X-Header: 1', 'Due: 2027-01-04 10:00 UTC',
    'Open the run: https://console.example.org/console/flows/purchase/runs/tenant-a%3Aworkspace-a%3Apurchase%3Anative-1?workspaceId=workspace-a', '',
  ].join('\n'));
  assert.doesNotMatch(mail.headers, /^(Bcc|X-Header):/m);
  assert.ok(!mail.body.includes('Secret amount label') && !mail.body.includes('Reminder'));
  const second = await remind(t, reminderTask(reminders, 1), { consoleUrl });
  assert.match(mailOf(second.server.messages[0]).body, /^Reminder 1\r\n/);
  assert.match(mailOf(second.server.messages[0]).subject, /^Reminder 1: /);
});

test('without a console address the mail names the run, and without onStart the first mail has no number', async t => {
  const reminders = { to: ['alice@rcpt.example'], subject: 'Waiting', after: 'PT5M', every: 'PT5M', max: 2 };
  const first = mailOf((await remind(t, reminderTask(reminders, 1))).server.messages[0]);
  assert.equal(first.subject, 'Waiting');
  assert.match(first.body, /Run: tenant-a:workspace-a:purchase:native-1/);
  assert.doesNotMatch(first.body, /Reminder|http/);
  const unknown = mailOf((await remind(t, reminderTask(reminders, 2), { runStore: { ...expired, runLink: async () => { throw new Error('down'); } } })).server.messages[0]);
  assert.match(unknown.body, /^Reminder 2\r\n/);
  assert.match(unknown.body, /Run: run-a\r\n/);
});

test('a reminder inside a sub-flow names the child run, not its parent', async t => {
  // The routing table holds the parent and, once someone has opened it, the child run.
  const rows = new Map([['parent-run', { executionId: 'exec-parent', flowId: 'parent-flow' }], ['child-run', { executionId: 'exec-child', flowId: 'child-flow' }]]);
  const routed = () => ({ ...createNativeStore({ query: async (sql, [runId, tenantId, workspaceId]) => ({
    rows: tenantId === 'tenant-a' && workspaceId === 'workspace-a' && rows.has(runId) ? [rows.get(runId)] : [] }) }), owns: expired.owns });
  const claimed = reminderTask({ to: ['alice@rcpt.example'], onStart: true }, 0, { runId: 'child-run', rootRunId: 'parent-run' });
  const consoleUrl = 'https://console.example.org';
  const linked = mailOf((await remind(t, claimed, { consoleUrl, runStore: routed() })).server.messages[0]);
  assert.match(linked.body, /\/console\/flows\/child-flow\/runs\/exec-child\?workspaceId=workspace-a\r\n/);
  rows.delete('child-run');
  const unmapped = mailOf((await remind(t, claimed, { consoleUrl, runStore: routed() })).server.messages[0]);
  assert.match(unmapped.body, /Run: child-run\r\n/);
  assert.doesNotMatch(unmapped.body, /parent|http/);
});

test('a failed reminder reports only itself and no address', async t => {
  const { reports, written } = await remind(t, reminderTask({ to: ['alice@rcpt.example'], onStart: true }, 0),
    { answer: verb => verb === 'RCPT' ? '550 alice@rcpt.example unknown' : undefined });
  assert.deepEqual(reports.map(report => [report.op, report.body.error.code, report.body.operationId.includes('approval-notice')]), [['fail', 'EMAIL_REJECTED', true]]);
  assert.ok(!`${written.join('\n')}${JSON.stringify(reports)}`.includes('alice@rcpt.example'));
});

test('a reminder is not sent for a run of another workspace, and an ordinary step cannot pose as one', async t => {
  const foreign = await remind(t, reminderTask({ to: ['alice@rcpt.example'], onStart: true }, 0), { runStore: { ...expired, owns: async () => false } });
  assert.equal(foreign.server.messages.length, 0);
  const forged = reminderTask({ to: ['alice@rcpt.example'], onStart: true }, 0);
  const posing = await remind(t, { ...forged, nodeId: forged.operationId }, { runStore: store });
  assert.equal(posing.server.messages.length, 0);
  assert.equal(posing.reports[0].body.error.code, 'VALIDATION_ERROR');
});

test('the console address is optional and must be a plain http(s) address', async () => {
  const env = Object.fromEntries(Object.entries({ ENGINE_URL: 'http://127.0.0.1:1234', ISSUER: 'worker', AUDIENCE: 'engine',
    CALLER: 'hosted', KEY_ID: 'kid', ACTOR_SUBJECT: 'worker', SIGNING_KEY_FILE: '/mounted/key' }).map(([k, v]) => [`NATIVE_WORKER_${k}`, v]));
  assert.equal((await loadConfig(env)).consoleUrl, undefined);
  assert.equal((await loadConfig({ ...env, NATIVE_WORKER_CONSOLE_URL: 'https://console.example.org/' })).consoleUrl, 'https://console.example.org');
  for (const bad of ['console.example.org', 'ftp://x', 'https://u:p@x', 'https://x/?a=1']) {
    await assert.rejects(loadConfig({ ...env, NATIVE_WORKER_CONSOLE_URL: bad }), { code: 'NATIVE_CONFIG_INVALID' }, bad);
  }
});
