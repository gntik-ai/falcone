import { writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, relative } from 'node:path';

// Read an existing owner checkout; never alter it or resolve a mutable branch.
const [source, commit, ...extra] = process.argv.slice(2);
if (!source || !/^[0-9a-f]{40}$/.test(commit ?? '')) throw new Error('Usage: node scripts/import-python-wasm.mjs OWNER_CHECKOUT IMMUTABLE_COMMIT [docs/... evidence paths]');
const { execFileSync } = await import('node:child_process');
const files = ['language-profile-matrix.json', 'language-profile-matrix.schema.json', 'language-profile-matrix.md', 'compiler-runtime-config.md'].map(name => `docs/contracts/${name}`);
const matrix = JSON.parse(execFileSync('git', ['-C', source, 'show', `${commit}:docs/contracts/language-profile-matrix.json`]));
const references = new Set();
function collectReferences(value) {
  if (typeof value === 'string' && value.startsWith('docs/')) references.add(value);
  else if (Array.isArray(value)) value.forEach(collectReferences);
  else if (value && typeof value === 'object') Object.values(value).forEach(collectReferences);
}
collectReferences(matrix.profiles?.python?.evidence);
for (const path of extra) {
  if (!/^docs\/[a-zA-Z0-9_./-]+$/.test(path) || path.split('/').includes('..')) throw new Error('Invalid evidence path');
  if (!references.has(path)) throw new Error('Evidence path is not referenced by the owner matrix');
  files.push(path);
}
const root = resolve('docs/contracts/python-wasm/upstream');
const sourceFiles = [...new Set(files)].sort().map(path => ({ path, bytes: execFileSync('git', ['-C', source, 'show', `${commit}:${path}`], { maxBuffer: 16 * 1024 * 1024 }) }));
const records = sourceFiles.map(({ path, bytes }) => {
  const target = resolve(root, path);
  mkdirSync(resolve(target, '..'), { recursive: true });
  writeFileSync(target, bytes);
  return { path: relative(root, target), sha256: createHash('sha256').update(bytes).digest('hex'), gitBlob: createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') };
});
writeFileSync('docs/contracts/python-wasm/provenance.json', JSON.stringify({ repository: 'gntik-ai/falcone-serverless', commit, files: records }, null, 2) + '\n');
