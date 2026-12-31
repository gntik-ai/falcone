import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('Function guides identify handler error details as log lines rather than call results', () => {
  const examples = readFileSync(new URL('../../docs-site/guide/function-examples.md', import.meta.url), 'utf8');
  const functions = readFileSync(new URL('../../docs-site/guide/functions.md', import.meta.url), 'utf8');
  const failureParagraph = examples.split(/\n\s*\n/).find(paragraph => paragraph.includes('For **failure**'));
  const logsSection = functions.match(/^## Logs and errors\s*\n([\s\S]*?)(?=^## |$(?![\s\S]))/m)?.[1];
  const expectedFailures = [...examples.matchAll(/^Expected failure:.*$/gm)].map(match => match[0]);

  assert.ok(failureParagraph, 'The examples guide must have a failure paragraph');
  assert.ok(logsSection, 'The Functions guide must have a Logs and errors section');
  assert.equal(expectedFailures.length, 6, 'The six language examples must each state their expected failure');

  const missingLogGuidance = [];
  if (!failureParagraph.includes('handler error:')) missingLogGuidance.push('function-examples.md failure paragraph');
  if (!logsSection.includes('handler error:')) missingLogGuidance.push('functions.md Logs and errors');
  for (const line of expectedFailures) {
    if (!line.includes('handler error:')) missingLogGuidance.push(line);
  }
  assert.deepEqual(missingLogGuidance, [],
    'Failure guidance must identify handler error: as the log line containing the cause; the result only reports "The execution failed."');
});
