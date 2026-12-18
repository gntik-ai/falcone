import { readFileSync } from 'node:fs';
import { preflightPythonAlpha } from './lib/python-wasm-preflight.mjs';
const inputs = process.argv[2] ? JSON.parse(readFileSync(process.argv[2])) : {};
if (process.argv[3]) inputs.compilerManifest = readFileSync(process.argv[3]);
if (process.argv[4]) inputs.componentBytes = readFileSync(process.argv[4]);
const report = preflightPythonAlpha({ ...inputs, installationScope: process.env.FUNCTIONS_INSTALLATION_SCOPE, alphaEnabled: process.env.FUNCTIONS_NATIVE_ALPHA === 'true' });
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.alphaReady ? 0 : 1;
