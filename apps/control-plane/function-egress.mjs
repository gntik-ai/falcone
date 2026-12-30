import { isIP } from 'node:net';

const deny = (entry, message, code = 'HTTP_HOST_NOT_ALLOWED') => { throw Object.assign(new Error(`${message}: ${JSON.stringify(entry)}.`), { code }); };
const validDomain = name => typeof name === 'string' && name.length <= 253 && name.includes('.')
  && !isIP(name) && name.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  && !/^\d+(?:\.\d+)*$/.test(name) && URL.canParse(`https://${name}`) && !isIP(new URL(`https://${name}`).hostname);

const validName = name => validDomain(name) && !/\.(local|internal|svc)$/.test(name);

// Validate before persisting a deployment; DNS and public-address enforcement belong to the worker.
export function normalizeFunctionHosts(hosts = [], env = process.env) {
  if (!Array.isArray(hosts)) deny(hosts, 'execution.allowedHosts must be an array');
  if (hosts.length > 10) deny(hosts[10], 'A Function may name at most 10 hosts');
  const allowed = String(env.FUNCTION_EGRESS_ALLOWED_HOSTS ?? '').split(',').map(name => name.trim()).filter(Boolean);
  const domain = String(env.PUBLIC_DOMAIN_ROOT ?? '').trim().toLowerCase();
  const seen = new Set();
  for (const host of hosts) {
    if (env.FUNCTION_EGRESS_ENABLED !== 'true') deny(host, 'This installation does not allow outside calls', 'HTTP_EGRESS_DISABLED');
    if (!validName(host) || seen.has(host)) deny(host, 'Use a unique lower-case exact public host name in xn-- form, without a port or path');
    if (!validDomain(domain)) deny(host, 'The installation domain must be configured before outside calls are allowed', 'HTTP_EGRESS_MISCONFIGURED');
    if (host === domain || host.endsWith(`.${domain}`)) deny(host, 'The installation domain is not allowed');
    if (allowed.length && !allowed.includes(host)) deny(host, 'This host is not allowed by the installation');
    seen.add(host);
  }
  return [...seen];
}

export const httpGrants = (hosts = []) => hosts.map(host => ({ family: 'http', interface: 'falcone:host/http@0.2.0', scope: { hosts: [host] } }));
export const hostChanges = (before = [], after = []) => ({ addedHosts: after.filter(host => !before.includes(host)), removedHosts: before.filter(host => !after.includes(host)) });
