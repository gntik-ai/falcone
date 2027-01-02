import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { identifierCases } from '../../packages/contract-fixtures/fixtures/cel-identifiers/cases.mjs';
import { defaultExpressionEngine, hasValidTemplateTokens, findUnusableStepName, validateFlowDefinition } from '../../packages/internal-contracts/src/flow-definition-validator.mjs';
import { parse } from '../../packages/internal-contracts/src/cel-parser.mjs';

const bytes = readFileSync(new URL('../../packages/contract-fixtures/fixtures/cel-identifiers/v1.json', import.meta.url));
const fixture = JSON.parse(bytes);
test('upstream fixture bytes remain unchanged', () => {
  assert.equal(createHash('sha256').update(bytes).digest('hex'), '351648f1d211fde93c0240f1b3da67ad1e49e00f49f96855098882f2ae6e3376');
});
for (const [source, accepted, name] of identifierCases(fixture)) {
  test(`upstream CEL identifier parity: ${source}`, () => {
    assert.equal(defaultExpressionEngine.parse(source).ok, accepted);
    assert.equal(hasValidTemplateTokens(source), accepted);
    assert.equal(validateFlowDefinition({ nodes: [{ id: 'save', type: 'task', input: '${' + source + '}' }] }, { nativeFlow: true }).ok, accepted);
    if (name) assert.equal(findUnusableStepName(source, [name]), accepted ? undefined : name);
  });
}
test('repair preserves string and comment offsets and token images', () => {
  const source = 'nodes.ask.output.text == "ask trueValue format" // ask format nullValue';
  const result = parse(source);
  assert.equal(result.isSuccess, true);
  const tokens = [];
  const visit = node => node.children ? Object.values(node.children).flat().forEach(visit) : tokens.push(node);
  visit(result.cst);
  for (const token of tokens) assert.equal(token.image, source.slice(token.startOffset, token.endOffset + 1));
  assert.ok(tokens.some(token => token.image === '"ask trueValue format"'));
  assert.ok(tokens.every(token => token.startOffset < source.indexOf('//')));
});

for (const [image, sourceRoot] of [['control-plane-executor', 'app'], ['control-plane', 'repo']]) {
  test(`${image} image layout loads the validator and contracts index`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'falcone-cel-image-'));
    try {
      const installed = join(directory, 'app/node_modules');
      const contracts = join(directory, sourceRoot, 'packages/internal-contracts');
      await mkdir(installed, { recursive: true });
      await cp(new URL('../../packages/internal-contracts/src', import.meta.url), join(contracts, 'src'), { recursive: true });
      // Only ancestor dependencies are installed; no workspace package installation is copied.
      for (const dependency of ['cel-js', 'ajv', 'ajv-formats']) {
        await symlink(fileURLToPath(new URL(`../../packages/internal-contracts/node_modules/${dependency}`, import.meta.url)), join(installed, dependency), 'dir');
      }
      const dockerfile = readFileSync(new URL(`../../apps/${image}/Dockerfile`, import.meta.url), 'utf8');
      assert.ok(dockerfile.includes(`RUN ln -sfn /app/node_modules /${sourceRoot}/packages/internal-contracts/node_modules`));
      await symlink(installed, join(contracts, 'node_modules'), 'dir');
      const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
        import assert from 'node:assert/strict';
        const validator = await import(${JSON.stringify(join(contracts, 'src/flow-definition-validator.mjs'))});
        const contracts = await import(${JSON.stringify(join(contracts, 'src/index.mjs'))});
        for (const name of ['ask', 'format', 'index']) {
          assert.equal(validator.defaultExpressionEngine.parse('nodes.' + name + '.output.text').ok, true);
        }
        assert.equal(typeof contracts.validateFlowDefinition, 'function');
        console.log('image imports passed');
      `], { timeout: 30000 });
      assert.match(stdout, /image imports passed/);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test('repair rejects lexer errors without changing legacy unrepaired expressions', () => {
  for (const word of ['ask', 'format']) {
    const source = `nodes.a.output.x == '${word}'`;
    assert.equal(parse(source).isSuccess, false);
    assert.equal(defaultExpressionEngine.parse(source).ok, false);
    assert.equal(hasValidTemplateTokens(source), false);
    const result = validateFlowDefinition({ nodes: [
      { id: 'route', type: 'branch', arms: [{ when: source, next: 'done' }], default: 'done' },
      { id: 'done', type: 'wait', duration: 'PT1S' },
    ] });
    assert.ok(result.errors.some(error => error.code === 'FLW-E005'));
  }
  assert.equal(parse("nodes.a.output.x == 'hello'").isSuccess, true);
});
