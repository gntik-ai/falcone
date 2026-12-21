export function setting(name) {
  const value = process.env[name];
  if (!value) throw new Error('STAGING_SMOKE_PREREQUISITE_REQUIRED');
  return value;
}
export async function request(path, method = 'GET', body) {
  try {
    if (setting('ALPHA_PROOF_SCOPE') !== 'falcone-staging') throw new Error();
    const origin = new URL(setting('ALPHA_PROOF_API_URL'));
    if (origin.protocol !== 'https:' || origin.username || origin.password || origin.search || origin.hash) throw new Error();
    const response = await fetch(new URL(path, origin), { method, redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { authorization: `Bearer ${setting('ALPHA_PROOF_API_TOKEN')}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!response.ok) throw new Error();
    return await response.json();
  } catch { throw new Error('STAGING_SMOKE_REQUEST_FAILED'); }
}
export const segment = value => encodeURIComponent(value);
