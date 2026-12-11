import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';

const schema = JSON.parse(readFileSync(new URL('../../docs/contracts/serverless/namespace-bindings/namespace-bindings.v1.schema.json', import.meta.url), 'utf8'));
const validate = new Ajv2020({ allErrors: true }).compile(schema);

export class NamespaceResolutionError extends Error {
  constructor() {
    super('No namespace binding is available for this execution.');
    this.name = 'NamespaceResolutionError';
    this.code = 'NAMESPACE_BINDING_UNAVAILABLE';
    this.statusCode = 403;
  }
}

// Only operator configuration enters this factory. Copy into private maps so later
// mutation of the input cannot alter the authorization boundary.
export function createNamespaceResolver(bindings = { schema_version: 1, tenants: [] }) {
  if (!validate(bindings)) throw new TypeError('Invalid namespace-bindings v1 configuration');
  const tenants = new Map();
  const owners = new Map();
  function claim(namespace, tenantId) {
    if (owners.has(namespace) && owners.get(namespace) !== tenantId) {
      throw new TypeError('Namespace claimed by multiple tenants');
    }
    owners.set(namespace, tenantId);
  }
  for (const tenant of bindings.tenants) {
    if (tenants.has(tenant.tenant_id)) throw new TypeError('Duplicate tenant binding');
    const pools = new Map();
    for (const pool of tenant.pools) {
      if (pools.has(pool.profile)) throw new TypeError('Duplicate profile binding');
      claim(pool.namespace, tenant.tenant_id);
      pools.set(pool.profile, pool.namespace);
    }
    if (tenant.oci_namespace) claim(tenant.oci_namespace, tenant.tenant_id);
    tenants.set(tenant.tenant_id, { pools, ociNamespace: tenant.oci_namespace });
  }
  return Object.freeze({
    // identity is the authenticated SEC-01 identity; revision is trusted stored
    // revision metadata. Neither argument may be taken from invocation input.
    resolve(identity, revision) {
      const tenant = tenants.get(identity?.tenantId);
      const poolNamespace = tenant?.pools.get(revision?.profile);
      const mode = revision?.runtime_mode ?? 'wasm';
      if (!poolNamespace || !['wasm', 'oci'].includes(mode)
        || (mode === 'oci' && !tenant.ociNamespace)) throw new NamespaceResolutionError();
      return mode === 'oci' ? tenant.ociNamespace : poolNamespace;
    },
  });
}
