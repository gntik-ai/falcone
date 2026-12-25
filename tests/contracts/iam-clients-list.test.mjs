import test from 'node:test';
import assert from 'node:assert/strict';
import { LOCAL_HANDLERS } from '../../apps/control-plane/b-handlers.mjs';

test('iamListClients returns the console client collection with optional presentation fields absent', async () => {
  const client = { id: 'client-id', clientId: 'real-client', enabled: true, publicClient: true, serviceAccountsEnabled: false };
  const result = await LOCAL_HANDLERS.iamListClients({ params: { realmId: 'realm' }, kcAdmin: { listClients: async () => [client] } });
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.body, { items: [client], total: 1 });
});
