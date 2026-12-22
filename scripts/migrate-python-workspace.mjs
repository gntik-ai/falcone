// Runtime credentials are read from the environment, never command-line arguments.
import pg from 'pg';
import { migratePythonWorkspace } from './lib/migrate-python-workspace.mjs';
import { createMigrationAdapters } from './lib/python-workspace-migration-adapters.mjs';

let pool;
try {
  const options = { mode: 'move', dryRun: false, idle: false };
  const argv = process.argv.slice(2);
  while (argv.length) {
    const flag = argv.shift();
    if (flag === '--tenant') options.tenantId = argv.shift();
    else if (flag === '--workspace') options.workspaceId = argv.shift();
    else if (flag === '--verification-input') options.verificationInput = JSON.parse(argv.shift());
    else if (flag === '--move-back') options.mode = 'move-back';
    else if (flag === '--dry-run') options.dryRun = true;
    else if (flag === '--idle-workspace') options.idle = true;
    else throw new Error('INVALID_ARGUMENTS');
  }
  pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  let adapter;
  const lazy = Object.fromEntries(['runtimeStatus', 'list', 'selection', 'busy', 'component', 'ready', 'select', 'invoke'].map(name => [name, (...args) => {
    adapter ??= createMigrationAdapters({ pool, token: process.env.FUNCTIONS_MIGRATION_OPERATOR_TOKEN });
    return adapter[name](...args);
  }]));
  const report = await migratePythonWorkspace(options, lazy);
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.diagnostics.length || report.functions.some(fn => ['refused', 'failed', 'invocation-failed'].includes(fn.result)) ? 1 : 0;
} catch {
  console.log(JSON.stringify({ diagnostics: ['MIGRATION_COMMAND_CONFIGURATION_INVALID'], securityQualified: false, productionQualified: false }));
  process.exitCode = 1;
} finally { await pool?.end(); }
