import { test, expect } from '@playwright/test';
import { build } from 'vite';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { identifierCases } from '../../../../packages/contract-fixtures/fixtures/cel-identifiers/cases.mjs';

test('the browser bundle agrees with every upstream CEL identifier entry', async ({ page }) => {
  const directory = await mkdtemp(join(tmpdir(), 'falcone-cel-'));
  let server;
  try {
    await build({
      configFile: false, logLevel: 'error',
      build: { outDir: directory, lib: {
        entry: fileURLToPath(new URL('../../../../packages/internal-contracts/src/flow-definition-validator.mjs', import.meta.url)),
        formats: ['es'], fileName: () => 'validator.js',
      } },
    });
    const bundle = await readFile(join(directory, 'validator.js'));
    server = createServer((request, response) => {
      response.setHeader('content-type', request.url === '/validator.js' ? 'text/javascript' : 'text/html');
      response.end(request.url === '/validator.js' ? bundle : '<!doctype html><title>CEL parity</title>');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    const fixture = JSON.parse(await readFile(new URL('../../../../packages/contract-fixtures/fixtures/cel-identifiers/v1.json', import.meta.url), 'utf8'));
    const cases = identifierCases(fixture);
    const results = await page.evaluate(async entries => {
      const { defaultExpressionEngine, hasValidTemplateTokens, findUnusableStepName } = await import('/validator.js');
      return entries.map(([source, , name]) => [
        defaultExpressionEngine.parse(source).ok,
        hasValidTemplateTokens(source),
        name ? findUnusableStepName(source, [name]) ?? null : null,
      ]);
    }, cases);
    expect(results).toEqual(cases.map(([, accepted, name]) => [accepted, accepted, !accepted && name ? name : null]));
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
