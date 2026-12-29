import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('workspace documentation catalog keeps credential hint prose in locale files', () => {
  const catalog = JSON.parse(readFileSync(new URL(
    '../../packages/internal-contracts/src/snippet-catalog-data.json',
    import.meta.url,
  ), 'utf8'));

  const inlineHints = catalog
    .filter((entry) => typeof entry.secretPlaceholderRef === 'string'
      && /\s/.test(entry.secretPlaceholderRef.trim()))
    .map(({ id, secretPlaceholderRef }) => ({ id, hint: secretPlaceholderRef }));

  assert.deepEqual(inlineHints, [],
    'Credential hints must live in locale files so workspace documentation follows the selected language; '
    + 'the shared snippet catalog must contain locale references instead of inline user-facing prose.');
});

test('all catalog copy references resolve in both console languages', () => {
  const catalog = JSON.parse(readFileSync(new URL('../../packages/internal-contracts/src/snippet-catalog-data.json', import.meta.url)));
  for (const language of ['en', 'es']) {
    const locale = JSON.parse(readFileSync(new URL(`../../apps/web-console-next/src/locales/${language}/pages.console-docs-page.json`, import.meta.url)));
    for (const entry of catalog) {
      for (const field of ['label', 'secretPlaceholderRef', 'dependencyNote']) {
        const value = entry[field];
        if (value === undefined || (field === 'label' && ['Node.js', 'Python', 'JavaScript', 'cURL', 'AWS CLI'].includes(value))) continue;
        assert.match(value, /^(snippetLabels|credentialHints|dependencyNotes)\.[\w-]+$/);
        const resolved = value.split('.').reduce((object, key) => object?.[key], locale);
        assert.equal(typeof resolved, 'string', `${language}: ${value}`);
        assert.ok(resolved.trim());
      }
    }
  }
});
