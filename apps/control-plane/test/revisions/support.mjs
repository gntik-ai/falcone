import { readFileSync } from 'node:fs';
import { createRevisions } from '../../functions-api/revisions/index.mjs';
export const fixtures = JSON.parse(readFileSync(new URL('../../../../docs/contracts/serverless/revision-record/fixtures.v2.json', import.meta.url)));
export const inputs = record => {
  const copy = structuredClone(record);
  delete copy.revision_id;
  return copy;
};
// Exercise the real storage adapter's validation and serialization with detached rows.
export function memoryRevisions() {
  const rows = new Map();
  return createRevisions({ async query(sql, values) {
    const key = JSON.stringify(values.slice(0, 4));
    if (sql.startsWith('INSERT INTO function_revisions')) {
      if (rows.has(key)) throw new Error('Duplicate revision');
      const row = { record: structuredClone(values[9]), contract_version: values[4] };
      rows.set(key, row);
      return { rows: [structuredClone(row)] };
    }
    if (sql.startsWith('SELECT * FROM function_revisions')) {
      return { rows: rows.has(key) ? [structuredClone(rows.get(key))] : [] };
    }
    throw new Error(`Unexpected storage operation: ${sql}`);
  } });
}
