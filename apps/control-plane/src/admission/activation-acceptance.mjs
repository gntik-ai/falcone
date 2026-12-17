import { randomUUID } from 'node:crypto';

export class DuplicateActivationError extends Error {
  constructor() {
    super('An activation already exists for this idempotency key');
    this.name = 'DuplicateActivationError';
    this.code = 'duplicate_activation';
  }
}

export function requireActivationContext(context) {
  if (!context || !['tenant_id', 'workspace_id'].every(key =>
    typeof context[key] === 'string' && context[key].trim().length > 0)) {
    throw new TypeError('Activation acceptance requires tenant_id and workspace_id context');
  }
}

// The store resolves only after its transaction has committed.
export async function acceptActivation({ store, context, idempotencyKey, payload = {} }) {
  requireActivationContext(context);
  if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
    throw new TypeError('Activation acceptance requires an idempotency key');
  }
  const activation_id = randomUUID();
  await store.accept({
    activation_id,
    tenant_id: context.tenant_id,
    workspace_id: context.workspace_id,
    idempotency_key: idempotencyKey,
    payload,
  });
  return activation_id;
}
