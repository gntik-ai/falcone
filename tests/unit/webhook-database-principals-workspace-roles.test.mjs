import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyWebhookDatabasePrincipalSessions } from '../../apps/control-plane/webhook-database-principals.mjs';

test('control-plane startup accepts both bounded workspace data roles granted by the configured grantor', async () => {
  const names = {
    schema: 'c25_schema',
    runtime: 'c25_runtime',
    writer: 'c25_writer',
    lifecycle: 'c25_lifecycle',
    grantor: 'c25_admin',
  };
  const controlPlaneLogin = 'falcone_global';
  const authorityRoles = [
    'falcone_app',
    'falcone_webhook_key_writer',
    'falcone_webhook_key_lifecycle',
  ];
  const dataRoles = ['falcone_service', 'falcone_anon'];
  const boundedAttributes = {
    rolcanlogin: false,
    rolsuper: false,
    rolcreatedb: false,
    rolcreaterole: false,
    rolreplication: false,
    rolbypassrls: false,
  };
  const roles = [...authorityRoles, ...dataRoles].map((rolname) => ({
    rolname,
    ...boundedAttributes,
  }));
  const memberships = authorityRoles.map((granted_role, index) => ({
    granted_role,
    member_role: [names.runtime, names.writer, names.lifecycle][index],
    grantor_role: names.grantor,
    admin_option: false,
    inherit_option: index === 0,
    set_option: index !== 0,
  }));

  function pool(sessionUser) {
    return {
      async query(sql, parameters = []) {
        if (/session_user::text/i.test(sql)) {
          return { rows: [{
            ...boundedAttributes,
            session_user: sessionUser,
            current_user: sessionUser,
            rolcanlogin: true,
            rolcreatedb: sessionUser === controlPlaneLogin,
          }] };
        }
        if (/server_version_num/i.test(sql)) {
          return { rows: [{ server_version_num: 160000 }] };
        }
        if (/WHERE rolname = ANY/i.test(sql)) {
          return { rows: roles.filter(({ rolname }) => parameters[0].includes(rolname)) };
        }
        if (/WHERE rolname = \$1/i.test(sql)) {
          return { rows: parameters[0] === names.grantor
            ? [{ rolname: names.grantor, rolcanlogin: true, rolsuper: true }]
            : roles.filter(({ rolname }) => rolname === parameters[0]) };
        }
        if (/FROM pg_auth_members/i.test(sql)) {
          return { rows: memberships.filter(({ granted_role, member_role }) => (
            parameters[0].includes(granted_role) || parameters[0].includes(member_role)
          )) };
        }
        assert.fail(`Unexpected principal catalog query: ${sql}`);
      },
    };
  }

  const options = {
    controlPlanePool: pool(controlPlaneLogin),
    schemaPool: pool(names.schema),
    runtimePool: pool(names.runtime),
    writerPool: pool(names.writer),
    lifecyclePool: pool(names.lifecycle),
    names,
  };

  // Establish that the unchanged webhook graph and authenticated sessions are valid.
  assert.equal((await verifyWebhookDatabasePrincipalSessions(options)).schemaExecutor, names.schema);

  // Reproduce the chart's grants without changing any webhook membership.
  memberships.push(...dataRoles.map((granted_role) => ({
    granted_role,
    member_role: controlPlaneLogin,
    grantor_role: names.grantor,
    admin_option: false,
    inherit_option: true,
    set_option: true,
  })));

  await assert.doesNotReject(
    () => verifyWebhookDatabasePrincipalSessions(options),
    'Control-plane startup must accept falcone_service and falcone_anon memberships without ADMIN OPTION from the configured grantor',
  );
});
