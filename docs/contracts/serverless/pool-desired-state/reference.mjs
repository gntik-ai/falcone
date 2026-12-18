import { createHash } from 'node:crypto';

// Contract reference only; this does not produce or persist projections.
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
export const contentDigest = value => createHash('sha256').update(canonical(value)).digest('hex');

export function producerAccepts(current, next, expected) {
  return ['config', 'routing'].every(section => {
    const generation = `${section}_generation`;
    const changed = canonical(current[section]) !== canonical(next[section]);
    return expected[generation] === current[generation]
      && next[generation] === current[generation] + Number(changed)
      && Number.isSafeInteger(next[generation]);
  });
}

export function consumerDecision(current, next) {
  const fields = ['config_generation', 'routing_generation'];
  if (fields.some(field => next[field] < current[field])) return 'reject';
  if (fields.every(field => next[field] === current[field])) {
    return contentDigest(next) === contentDigest(current) ? 'noop' : 'reject';
  }
  return 'apply';
}

export function revisionIdentity(record) {
  const fields = ['code_digest', 'profile', 'engine_version', 'wasi_version',
    'interface_version', 'effective_config', 'runtime_mode', 'base', 'function_image_digest'];
  return contentDigest(Object.fromEntries(fields.filter(field => field in record).map(field => [field, record[field]])));
}
