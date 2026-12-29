import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const [checkout, commit] = process.argv.slice(2);
if (!checkout || !/^[a-f0-9]{40}$/.test(commit ?? '')) throw new Error('An owner checkout and immutable commit are required');
// Read every owner blob before changing the imported copy.
const inputs = ['language-profile-matrix.json', 'language-profile-matrix.schema.json', 'language-profile-matrix.md'].map(name => {
  const path = `docs/contracts/${name}`;
  const bytes = execFileSync('git', ['-C', checkout, 'show', `${commit}:${path}`]);
  return { path, bytes };
});
const files = inputs.map(({ path, bytes }) => {
  writeFileSync(path, bytes);
  return { path, sha256: createHash('sha256').update(bytes).digest('hex'), gitBlob: createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') };
});
writeFileSync('docs/contracts/language-profile-provenance.json', JSON.stringify({ repository: 'gntik-ai/falcone-serverless', commit, matrixVersion: JSON.parse(inputs[0].bytes).matrixVersion, files }, null, 2) + '\n');
