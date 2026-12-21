import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { publishComponent } from './lib/python-component-registry.mjs';

if (process.env.GITHUB_EVENT_NAME !== 'push' || process.env.GITHUB_REF !== 'refs/heads/main'
    || process.env.GITHUB_REPOSITORY !== 'gntik-ai/falcone') throw new Error('Publication requires the falcone main push workflow');
const output = resolve(process.argv[2] ?? 'python-component-build');
const record = JSON.parse(readFileSync(join(output, 'component-record.json')));
try {
  const published = await publishComponent(readFileSync(join(output, 'component.wasm')), record,
    { token: process.env.GITHUB_TOKEN, actor: process.env.GITHUB_ACTOR });
  writeFileSync(join(output, 'component-record.json'), JSON.stringify(published, null, 2) + '\n');
  appendFileSync(process.env.GITHUB_STEP_SUMMARY,
    `Python json-transform (non-production compatibility only)\n\nOCI: \`${published.reference}\`\n\nArtifact id: \`${published.artifactId}\`\n\nAnonymous layer SHA256 verification: passed.\n\ncompilation reproducibility unproven\n`);
} catch (error) {
  // Do not emit underlying transport exceptions, which might contain headers.
  console.error(error instanceof assert.AssertionError ? error.message : 'GHCR publication or verification failed');
  process.exitCode = 1;
}
