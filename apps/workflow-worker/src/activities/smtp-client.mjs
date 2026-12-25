// Minimal SMTP submission client (one plain-text message per connection). The repository has no
// SMTP library. The part that matters is the retry boundary: once message data has been written,
// a missing or unintelligible reply is never retryable, so that no message goes out twice.
// Server reply texts can echo addresses and therefore never reach an error.
import { connect as tcpConnect, isIP, isIPv6 } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { toNonRetryable, toRetryable } from './errors.mjs';

const MAX_REPLY_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 60000;

const unavailable = () => toRetryable('EMAIL_UNAVAILABLE', 'the mail server could not take the message');
const refusal = (code) => {
  if (code >= 500 && code < 600) return toNonRetryable('EMAIL_REJECTED', `the mail server rejected the message (${code})`);
  if (code >= 400 && code < 500) return toRetryable('EMAIL_DEFERRED', `the mail server deferred the message (${code})`);
  return unavailable();
};

/** Collects complete (possibly multi-line) SMTP replies from the current socket. */
function createReader() {
  let socket, buffer = '', lines = [], code, reply, failure, waiter;
  const settle = () => {
    if (!waiter || (!reply && !failure)) return;
    const { resolve, reject } = waiter;
    waiter = undefined;
    if (reply) { resolve(reply); reply = undefined; } else reject(failure);
  };
  const broken = () => { failure ??= unavailable(); settle(); };
  const onData = (chunk) => {
    if (failure) return; // nothing after a malformed or lost reply may be read as an answer
    buffer += chunk.toString('latin1');
    if (buffer.length > MAX_REPLY_BYTES || lines.length > 200) return broken();
    let end;
    while (!reply && (end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).replace(/\r$/, '');
      buffer = buffer.slice(end + 1);
      const match = /^([2-5][0-9]{2})([ -]|$)(.*)$/.exec(line);
      // All lines of one reply carry the same code; otherwise it is unclear what the server meant.
      if (!match || (lines.length && match[1] !== code)) return broken();
      code = match[1];
      lines.push(match[3]);
      if (match[2] !== '-') { reply = { code: Number(code), lines }; lines = []; }
    }
    settle();
  };
  return {
    attach(next) {
      socket?.removeListener('data', onData);
      socket = next;
      socket.on('data', onData);
      socket.on('error', broken);
      socket.on('end', broken);
      socket.on('close', broken);
    },
    detach() { socket.removeListener('data', onData); },
    get pending() { return buffer.length > 0 || Boolean(reply) || lines.length > 0; },
    fail: broken,
    next() {
      return new Promise((resolve, reject) => { waiter = { resolve, reject }; settle(); });
    },
  };
}

/**
 * Send one message. Resolves when the server has accepted it; otherwise rejects with a TaskError.
 *
 * @param {{ host: string, port: number, security: 'starttls'|'tls'|'none', username?: string,
 *   password?: string, ca?: string|Buffer, timeoutMs?: number }} settings
 * @param {{ from: string, recipients: string[], data: string }} message  `data` is the complete
 *   CRLF message without the terminating dot; no line may start with a dot.
 */
export async function sendSmtpMessage(settings, message, { signal } = {}) {
  const { host, port, security } = settings;
  const reader = createReader();
  const tlsOptions = { ...(isIP(host) ? { host } : { servername: host }), ...(settings.ca ? { ca: settings.ca } : {}) };
  let socket, raw, handedOver = false, expired = false;
  const abort = () => { expired = true; reader.fail(); socket?.destroy(); };
  const timer = setTimeout(abort, settings.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  signal?.addEventListener('abort', abort, { once: true });

  const read = async () => {
    const reply = await reader.next();
    if (expired) throw unavailable();
    return reply;
  };
  const command = async (line, expected = 250) => {
    socket.write(`${line}\r\n`);
    const reply = await read();
    if (Math.floor(reply.code / 100) !== Math.floor(expected / 100)) throw refusal(reply.code);
    return reply;
  };
  const hello = async () => {
    const address = socket.localAddress ?? '127.0.0.1';
    const reply = await command(`EHLO [${isIPv6(address) ? 'IPv6:' : ''}${address}]`);
    return reply.lines.slice(1).map((line) => line.toUpperCase().split(/[ =]+/));
  };

  try {
    if (signal?.aborted) throw unavailable();
    if (security === 'tls') socket = tlsConnect({ port, ...tlsOptions, host });
    else socket = tcpConnect({ host, port });
    reader.attach(socket);
    const greeting = await read();
    if (greeting.code !== 220) throw refusal(greeting.code);
    let extensions = await hello();

    if (security === 'starttls') {
      if (!extensions.some(([name]) => name === 'STARTTLS')) throw unavailable(); // never downgrade
      await command('STARTTLS', 220);
      // Plaintext sent ahead of the handshake must not be read as a protected reply.
      if (reader.pending) throw unavailable();
      reader.detach();
      raw = socket;
      socket = tlsConnect({ socket: raw, ...tlsOptions });
      reader.attach(socket);
      await new Promise((resolve, reject) => {
        const failed = () => reject(unavailable());
        socket.once('secureConnect', resolve);
        socket.once('error', failed);
        socket.once('close', failed);
      });
      extensions = await hello();
    }

    if (settings.username) {
      const mechanisms = extensions.filter(([name]) => name === 'AUTH').flatMap((words) => words.slice(1));
      const encode = (value) => Buffer.from(value, 'utf8').toString('base64');
      if (mechanisms.includes('PLAIN')) {
        await command(`AUTH PLAIN ${encode(`\0${settings.username}\0${settings.password}`)}`, 235);
      } else if (mechanisms.includes('LOGIN')) {
        await command('AUTH LOGIN', 334);
        await command(encode(settings.username), 334);
        await command(encode(settings.password), 235);
      } else throw unavailable();
    }

    await command(`MAIL FROM:<${message.from}>`);
    // One refused recipient stops the whole step while nothing has been sent yet.
    for (const recipient of message.recipients) await command(`RCPT TO:<${recipient}>`);
    await command('DATA', 354);
    if (expired || socket.destroyed) throw unavailable();

    handedOver = true;
    socket.write(`${message.data}\r\n.\r\n`);
    const accepted = await read();
    if (accepted.code >= 400) throw refusal(accepted.code); // an explicit refusal is not unclear
    if (accepted.code !== 250) throw unavailable();
    socket.end('QUIT\r\n');
  } catch (error) {
    socket?.destroy();
    const refused = error?.code === 'EMAIL_REJECTED' || error?.code === 'EMAIL_DEFERRED';
    if (handedOver && !refused) {
      throw toNonRetryable('EMAIL_OUTCOME_UNKNOWN', 'the message was sent to the mail server but its acceptance is unknown');
    }
    throw error?.name === 'TaskError' ? error : unavailable();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    // Do not keep the connection open for a server that never closes it.
    const open = socket, underlying = raw;
    if (open && !open.destroyed) setTimeout(() => { open.destroy(); underlying?.destroy(); }, 1000).unref();
  }
}
