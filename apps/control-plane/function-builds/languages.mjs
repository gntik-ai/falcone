import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import Ajv2020 from 'ajv/dist/2020.js';

const root = new URL('../../../docs/contracts/', import.meta.url);
export const LANGUAGE_OWNER_COMMIT = '1c2bfb121f88f546e100cd5a5bfe654d1e0dc7ff';
export const PREVIOUS_LANGUAGE_OWNER_COMMIT = '7714a6b4165906851058119b96972d2eea117f0c';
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
if (!new Ajv2020({ strict: false }).compile(schema)(languageMatrix) || languageMatrix.matrixVersion !== languageProvenance.matrixVersion) throw new Error('INVALID_OWNER_MATRIX');
export const previousLanguageProvenance = JSON.parse(readFileSync(new URL('language-profile-provenance.previous.json', root)));
const previousBytes = readFileSync(new URL('language-profile-matrix.previous.json', root));
if (previousLanguageProvenance.repository !== languageProvenance.repository
  || previousLanguageProvenance.files.length !== 1
  || previousLanguageProvenance.files[0].path !== 'docs/contracts/language-profile-matrix.previous.json'
  || previousLanguageProvenance.commit !== PREVIOUS_LANGUAGE_OWNER_COMMIT
  || createHash('sha256').update(previousBytes).digest('hex') !== previousLanguageProvenance.files[0].sha256
  || createHash('sha1').update(`blob ${previousBytes.length}\0`).update(previousBytes).digest('hex') !== previousLanguageProvenance.files[0].gitBlob) throw new Error('OWNER_DIGEST_MISMATCH');
export const previousLanguageMatrix = JSON.parse(previousBytes);
if (previousLanguageMatrix.matrixVersion !== previousLanguageProvenance.matrixVersion) throw new Error('INVALID_OWNER_MATRIX');
const language = ({ allowance, componentPolicy, ...entry }) => {
  const profile = languageMatrix.profiles[entry.matrixProfile];
  return Object.freeze({
    entryPoint: 'main', fixedEntryPoint: false, plainSettings: true,
    ...entry, profile, allowance: profile.evidence[allowance],
    previousAllowance: previousLanguageMatrix.profiles[entry.matrixProfile].evidence[allowance],
    // Every source language has the same clock-inclusive host-call budget.
    componentPolicy: Object.freeze({ maxHostCalls: 1024, ...componentPolicy }),
  });
};
const javascriptPolicy = name => ({ checkVariant: 'javascript', componentLimit: 18 * 1048576, wasmToolsVersion: '1.240.0',
  refusalCode: 'JAVASCRIPT_BETA_REFUSED', exactImports: true,
  buildClaims: { language: name, engine: languageMatrix.profiles.javascript.evidence.javascriptBuildAllowance.engine, typeChecked: false } });
// Add a language here to keep runtime selection, build input and component policy together.
export const FUNCTION_LANGUAGES = Object.freeze([
  language({ runtimeIds: ['python:3.12'], builderLanguage: 'python', sourceFile: 'source.py', matrixProfile: 'python', allowance: 'januaryAlphaAllowance', plainSettings: true,
    starterExample: 'def main(params):\n    return {"hello": params.get("name", "world")}\n',
    componentPolicy: { checkVariant: 'python', componentLimit: Math.ceil(languageMatrix.profiles.python.evidence.januaryAlphaAllowance.compiler.componentSize / 1048576) * 1048576 } }),
  language({ runtimeIds: ['nodejs:18', 'nodejs:20', 'nodejs:22'], builderLanguage: 'javascript', sourceFile: 'source.js', matrixProfile: 'javascript', allowance: 'javascriptBuildAllowance',
    starterExample: 'export function main(params) {\n  return { hello: params.name ?? "world" };\n}\n', componentPolicy: javascriptPolicy('javascript') }),
  language({ runtimeIds: ['typescript'], builderLanguage: 'typescript', sourceFile: 'source.ts', matrixProfile: 'javascript', allowance: 'javascriptBuildAllowance',
    starterExample: 'export function main(params: { name?: string }): { hello: string } {\n  return { hello: params.name ?? "world" };\n}\n', componentPolicy: javascriptPolicy('typescript') }),
  // The Go builder claims no language or engine, checks types, and lists only the imports the component uses.
  // Go draws host randomness in addition to its log lines, so it gets the builder's host-call budget.
  language({ runtimeIds: ['go:1.26'], builderLanguage: 'go', sourceFile: 'source.go', matrixProfile: 'go', allowance: 'goBuildAllowance',
    entryPoint: 'Main', fixedEntryPoint: true,
    starterExample: 'package main\n\nfunc Main(params map[string]any) (any, error) {\n\tname, ok := params["name"].(string)\n\tif !ok {\n\t\tname = "world"\n\t}\n\treturn map[string]any{"hello": name}, nil\n}\n',
    componentPolicy: { checkVariant: 'toolchain', componentLimit: 18 * 1048576, wasmToolsVersion: '1.258.3', maxHostCalls: 1024,
      refusalCode: 'GO_BETA_REFUSED', exactImports: false, buildClaims: { language: undefined, engine: undefined, typeChecked: true } } }),
  language({ runtimeIds: ['java:21'], builderLanguage: 'java', sourceFile: 'Function.java', matrixProfile: 'java', allowance: 'javaBuildAllowance',
    fixedEntryPoint: true,
    starterExample: 'import java.util.Map;\npublic class Function {\n    public static Object main(Map<String, Object> params) {\n        return Map.of("hello", params.getOrDefault("name", "world"));\n    }\n}\n',
    componentPolicy: { checkVariant: 'toolchain', componentLimit: 18 * 1048576, wasmToolsVersion: '1.240.0', maxHostCalls: 1024, fuel: 220000000, helperFuel: 440000000,
      refusalCode: 'JAVA_BETA_REFUSED', exactImports: true,
      buildClaims: { language: 'java', engine: 'TeaVM', javascriptProfile: 'javascript-wasi-v1', typeChecked: true } } }),
  language({ runtimeIds: ['dotnet:10'], builderLanguage: 'dotnet', sourceFile: 'Function.cs', matrixProfile: 'dotnet', allowance: 'dotnetBuildAllowance',
    // The catalog base uses the SDK's stable version; languageProfile keeps the exact preview version.
    catalogVersion: '10.0.403', entryPoint: 'Main', fixedEntryPoint: true,
    starterExample: 'using System.Text.Json.Nodes;\npublic static class Function {\n    public static JsonNode? Main(JsonObject p) => new JsonObject { ["hello"] = p["name"]?.DeepClone() ?? JsonValue.Create("world") };\n}\n',
    componentPolicy: { checkVariant: 'toolchain', componentLimit: 18 * 1048576, wasmToolsVersion: '1.258.3', maxHostCalls: 1024, fuel: 500000000,
      refusalCode: 'DOTNET_BETA_REFUSED', exactImports: false, buildClaims: { language: undefined, engine: undefined, typeChecked: true } } }),
]);
export const languageForRuntime = runtime => FUNCTION_LANGUAGES.find(item => item.runtimeIds.includes(runtime));
export const languageForBuild = name => FUNCTION_LANGUAGES.find(item => item.builderLanguage === name);
export const componentProfiles = (sourceBuilds) => [...new Set(FUNCTION_LANGUAGES
  .filter(language => sourceBuilds || language.builderLanguage === 'python').map(language => language.matrixProfile))];
export const componentLimit = name => FUNCTION_LANGUAGES.find(language => language.matrixProfile === name)?.componentPolicy.componentLimit;

// Which host helpers a component's imports say it uses, against one compiler record: exactly
// sourceImports plus httpHelperImports and/or secretsHelperImports, multiplicity included. null for
// every other list, which is then judged as a plain source.
export function helperImports(allowance, imports) {
  if (!Array.isArray(imports) || !Array.isArray(allowance?.sourceImports)) return null;
  const actual = JSON.stringify([...imports].sort());
  for (const [http, secrets] of [[true, false], [false, true], [true, true]]) {
    if ((http && !allowance.httpHelperImports) || (secrets && !allowance.secretsHelperImports)) continue;
    const expected = [...allowance.sourceImports, ...(http ? allowance.httpHelperImports : []), ...(secrets ? allowance.secretsHelperImports : [])];
    if (JSON.stringify(expected.sort()) === actual) return { http, secrets };
  }
  return null;
}

// Each helper adds the host calls it may spend: 20 HTTPS calls, and one read for each of 16 secrets.
export function maxHostCalls(language, helpers) {
  return (language?.componentPolicy.maxHostCalls ?? 1024) + (helpers?.http ? 20 : 0) + (helpers?.secrets ? 16 : 0);
}

// The fuel of one call. A language may need more when its verified imports name a helper.
export function fuelBudget(language, helpers) {
  const policy = language?.componentPolicy;
  return (helpers && policy?.helperFuel) || (policy?.fuel ?? 100000000);
}

// A profile that lists only the imports a component uses must not take a helper interface in any other
// form: exactly a helper form of this compiler record, or the record's whole import list.
export function strayHelperImport(language, allowance, imports) {
  if (language.componentPolicy.exactImports || helperImports(allowance, imports)) return false;
  const helperNames = [...(language.allowance.httpHelperImports ?? []), ...(language.allowance.secretsHelperImports ?? [])];
  return imports.some(name => helperNames.includes(name))
    && JSON.stringify([...imports].sort()) !== JSON.stringify([...allowance.imports].sort());
}

// Only the languages whose compiler record has the secret helper can read workspace secrets.
export const readsSecrets = language => Array.isArray(language?.allowance.secretsHelperImports);
