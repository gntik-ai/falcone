// FLOW_SMTP_* settings of the native worker. Error messages name variables only, never values.
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { isEmailAddress } from './email-address.mjs';

const NAMES = ['HOST', 'PORT', 'SECURITY', 'USERNAME', 'PASSWORD_FILE', 'FROM'];
const DEFAULT_PORTS = Object.freeze({ starttls: 587, tls: 465, none: 25 });

export class SmtpConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SmtpConfigError';
    this.code = 'SMTP_CONFIG_INVALID';
  }
}

/** A service name (no dot), a cluster DNS suffix or loopback. */
function isClusterInternal(host) {
  if (['localhost', '127.0.0.1', '::1'].includes(host)) return true;
  if (isIP(host) || !/[a-z]/i.test(host) || /^0x/i.test(host)) return false;
  return !host.includes('.') || host.endsWith('.svc') || host.endsWith('.svc.cluster.local');
}

/** Resolves to undefined when email is not configured; throws on a partial or invalid configuration. */
export async function loadSmtpSettings(env = process.env) {
  const [host, port, security = 'starttls', username, passwordFile, from] = NAMES.map((name) => {
    const value = env[`FLOW_SMTP_${name}`]?.trim();
    return value ? value : undefined;
  });
  if (!NAMES.some((name) => env[`FLOW_SMTP_${name}`]?.trim())) return undefined;
  if (!host || !from) throw new SmtpConfigError('FLOW_SMTP_HOST and FLOW_SMTP_FROM must be set together with any FLOW_SMTP_* setting');
  if (!isIP(host) && !/^[A-Za-z0-9._-]+$/.test(host)) throw new SmtpConfigError('FLOW_SMTP_HOST must be a host name or IP address');
  if (!Object.hasOwn(DEFAULT_PORTS, security)) throw new SmtpConfigError('FLOW_SMTP_SECURITY must be starttls, tls or none');
  if (security === 'none' && !isClusterInternal(host)) throw new SmtpConfigError('FLOW_SMTP_SECURITY=none is accepted for a cluster-internal FLOW_SMTP_HOST only');
  const portNumber = Number(port ?? DEFAULT_PORTS[security]);
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) throw new SmtpConfigError('FLOW_SMTP_PORT must be a port number');
  if (!isEmailAddress(from)) throw new SmtpConfigError('FLOW_SMTP_FROM must be a single email address without a display name');
  if (Boolean(username) !== Boolean(passwordFile)) throw new SmtpConfigError('FLOW_SMTP_USERNAME and FLOW_SMTP_PASSWORD_FILE must be set together');
  let password;
  if (passwordFile) {
    try { password = (await readFile(passwordFile, 'utf8')).replace(/\r?\n$/, ''); }
    catch { throw new SmtpConfigError('FLOW_SMTP_PASSWORD_FILE cannot be read'); }
    if (!password) throw new SmtpConfigError('FLOW_SMTP_PASSWORD_FILE is empty');
  }
  const settings = { host, port: portNumber, security, from, ...(username ? { username } : {}) };
  // Non-enumerable, so that serialising or printing the settings cannot show the password.
  if (password) Object.defineProperty(settings, 'password', { value: password });
  return Object.freeze(settings);
}
