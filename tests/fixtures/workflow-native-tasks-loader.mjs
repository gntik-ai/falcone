import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const workerRequire = createRequire(new URL('../../apps/workflow-worker/package.json', import.meta.url));
let forbidTemporal = false;

export function initialize(data) {
  forbidTemporal = data?.forbidTemporal === true;
}

export async function resolve(specifier, context, next) {
  if (forbidTemporal && specifier.startsWith('@temporalio/')) throw new Error('Temporal forbidden');
  return next(specifier, context);
}

export async function load(url, context, next) {
  if (!url.endsWith('/activities/index.ts')) return next(url, context);
  const ts = workerRequire('typescript');
  const source = await readFile(new URL(url), 'utf8');
  return { format: 'module', source: ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText, shortCircuit: true };
}
