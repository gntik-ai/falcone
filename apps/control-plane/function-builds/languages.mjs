import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import Ajv2020 from 'ajv/dist/2020.js';

const root = new URL('../../../docs/contracts/', import.meta.url);
export const LANGUAGE_OWNER_COMMIT = '38f9e23dbe122442e2279749c6675d2eab460ad2';
export const languageProvenance = JSON.parse(readFileSync(new URL('language-profile-provenance.json', root)));
if (languageProvenance.repository !== 'gntik-ai/falcone-serverless' || languageProvenance.commit !== LANGUAGE_OWNER_COMMIT) throw new Error('INVALID_OWNER_PROVENANCE');
for (const file of languageProvenance.files) {
  if (!/^docs\/contracts\/language-profile-matrix\.(json|schema\.json|md)$/.test(file.path)) throw new Error('INVALID_OWNER_PATH');
  const bytes = readFileSync(new URL(file.path.split('/').at(-1), root));
  if (createHash('sha256').update(bytes).digest('hex') !== file.sha256
    || createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') !== file.gitBlob) throw new Error('OWNER_DIGEST_MISMATCH');
}
export const languageMatrix = JSON.parse(readFileSync(new URL('language-profile-matrix.json', root)));
const schema = JSON.parse(readFileSync(new URL('language-profile-matrix.schema.json', root)));
if (!new Ajv2020({ strict: false }).compile(schema)(languageMatrix) || languageMatrix.matrixVersion !== '9') throw new Error('INVALID_OWNER_MATRIX');
const language = (runtimeIds, builderLanguage, sourceFile, matrixProfile, allowance, plainSettings, starterExample, componentPolicy) => Object.freeze({
  componentPolicy: Object.freeze(componentPolicy), runtimeIds, builderLanguage, sourceFile, entryPoint: 'main', matrixProfile,
  profile: languageMatrix.profiles[matrixProfile], allowance: languageMatrix.profiles[matrixProfile].evidence[allowance], plainSettings, starterExample,
});
// Add a language here to keep runtime selection, build input and component policy together.
export const FUNCTION_LANGUAGES = Object.freeze([
  language(['python:3.12'], 'python', 'source.py', 'python', 'januaryAlphaAllowance', true,
    'def main(params):\n    return {"hello": params.get("name", "world")}\n', { checkVariant: 'python', componentLimit: Math.ceil(languageMatrix.profiles.python.evidence.januaryAlphaAllowance.compiler.componentSize / 1048576) * 1048576 }),
  language(['nodejs:18', 'nodejs:20', 'nodejs:22'], 'javascript', 'source.js', 'javascript', 'javascriptBuildAllowance', false,
    'export function main(params) {\n  return { hello: params.name ?? "world" };\n}\n', { checkVariant: 'javascript', componentLimit: 18 * 1048576, wasmToolsVersion: '1.240.0' }),
  language(['typescript'], 'typescript', 'source.ts', 'javascript', 'javascriptBuildAllowance', false,
    'export function main(params: { name?: string }): { hello: string } {\n  return { hello: params.name ?? "world" };\n}\n', { checkVariant: 'javascript', componentLimit: 18 * 1048576, wasmToolsVersion: '1.240.0' }),
]);
export const languageForRuntime = runtime => FUNCTION_LANGUAGES.find(item => item.runtimeIds.includes(runtime));
export const languageForBuild = name => FUNCTION_LANGUAGES.find(item => item.builderLanguage === name);
export const componentProfiles = (sourceBuilds) => [...new Set(FUNCTION_LANGUAGES
  .filter(language => sourceBuilds || language.builderLanguage === 'python').map(language => language.matrixProfile))];
export const componentLimit = name => FUNCTION_LANGUAGES.find(language => language.matrixProfile === name)?.componentPolicy.componentLimit;
