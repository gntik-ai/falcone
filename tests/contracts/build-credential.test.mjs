import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const document = readFileSync(new URL('../../docs/contracts/build-credential.md', import.meta.url), 'utf8');

function parseContract(markdown) {
  const [header, ...parts] = markdown.split(/^## (.+)$/m);
  const sections = new Map([['Header', header]]);
  for (let index = 0; index < parts.length; index += 2) {
    const name = parts[index];
    assert.ok(!sections.has(name), `Duplicate section: ${name}`);
    sections.set(name, parts[index + 1]);
  }

  return new Map([...sections].map(([name, body]) => {
    const lines = body.trim().split(/\r?\n/);
    const rows = lines.filter((line) => line.startsWith('|'));
    const headings = {
      Header: 'Field | Value',
      Claims: 'Claim | Meaning',
      'Authorization rule': 'Clause | Requirement',
      Decisions: 'Case | Decision',
    };
    assert.equal(rows[0], `| ${headings[name] ?? 'Field | Requirement'} |`, `${name}: table header`);
    assert.equal(rows[1], '| --- | --- |', `${name}: table separator`);
    const entries = new Map();
    for (const row of rows.slice(2)) {
      const match = /^\| ([^|]+) \| ([^|]+) \|$/.exec(row);
      assert.ok(match, `${name}: malformed row`);
      const [, field, value] = match;
      assert.ok(!entries.has(field), `${name}: duplicate row ${field}`);
      entries.set(field, value);
    }
    const prose = lines.filter((line) => !line.startsWith('|')).join(' ').replace(/\s+/g, ' ').trim();
    return [name, { entries, prose }];
  }));
}

const requirements = {
  Header: {
    'Contract ID': 'ctr-build-credential',
    Version: '1',
    Provider: 'functions-api',
    'Consumes ctr-host-storage-api': 'falcone-serverless:STO-01.t1',
    'Consumes ctr-platform-service-identity': 'falcone-serverless:SEC-01.t1',
  },
  Claims: {
    Tenant: 'Tenant of the build.',
    Workspace: 'Workspace of the build.',
    'Build ID': 'Identifier of the build.',
    Audience: 'ctr-host-storage-api',
    'Bound service identity': 'Compiler identity.',
    'Bound build key': 'Thumbprint of a key generated for this build only.',
    'Issued-at': 'Time Falcone issued the credential.',
    Expiry: 'Time at which the credential ceases to be valid.',
    'Readable object references': 'Exact object references authorized for reads.',
    'Output prefix': 'Normalized object key prefix authorized for writes.',
  },
  'Current-build context': {
    Source: "Falcone's build record contains the tenant, workspace, build ID, state, and deadline.",
    Selector: 'The per-build key the caller proves on each call selects the record.',
    'Request fields': 'Never used to select the record or supply context.',
    'Record lookup': 'Defined by ctr-host-storage-api.',
  },
  'Authorization rule': {
    'Caller authentication': 'The caller authenticates as the compiler via ctr-platform-service-identity.',
    'Credential validation': 'The Falcone signature is valid, the audience is ctr-host-storage-api, the credential is unexpired, and its bound service identity equals the authenticated identity.',
    'Build binding': "The caller proves possession of the bound build key on this call. The credential's tenant, workspace, and build ID equal the verified context, and the build is unfinished.",
    'Object scope': 'A read matches an exact readable object reference. A write targets a normalized key strictly below the normalized output prefix at a path-segment boundary.',
  },
  Decisions: {
    'Valid read': 'Allow',
    'Valid write': 'Allow',
    'Missing credential': 'Deny',
    'Missing or non-compiler identity': 'Deny',
    'Authenticated identity differs from bound identity': 'Deny',
    "Another build's credential without its build key": 'Deny',
    'Build ID differs from context': 'Deny',
    'Out-of-scope key': 'Deny',
    'Prefix traversal': 'Deny',
    'Expired credential': 'Deny',
    'Wrong audience': 'Deny',
    'Request tenant or workspace differs from context': 'Deny',
    'Finished build': 'Deny',
  },
  Lifetime: {
    'Maximum age in minutes': /^(?:[1-9]|1[0-5])$/,
    Expiry: 'Earlier of the build deadline and issued-at plus maximum age.',
    Completion: 'Invalid as soon as the build completes.',
  },
  Handling: {
    Transport: 'Only in the authenticated compiler call.',
    Residency: 'Only in compiler memory.',
    'Toolchain hand-off': 'Forbidden',
    Persistence: 'Forbidden',
    Logging: 'Forbidden',
    Tracing: 'Forbidden',
    'Build output': 'Forbidden',
    'Standing compiler storage credential': 'Forbidden',
  },
};

const requiredProse = {
  Header: '# Build credential contract',
  Claims: 'Falcone signs the credential. Signing keys never leave Falcone.',
  'Authorization rule': [
    'Allow only when all four clauses hold. Otherwise deny.',
    'Reject traversal, including encoded traversal and encoded separators, before matching keys.',
    'Match literal references and prefixes without wildcard expansion.',
    "A sibling path that merely shares the prefix's characters is outside its scope.",
  ].join(' '),
  Decisions: 'Each row assumes the other authorization conditions hold.',
  Lifetime: [
    'The credential can never expire later than the build deadline.',
    'Consumers report storage calls cut off by expiry as a build budget limit.',
  ].join(' '),
};

function validateContract(contract) {
  for (const [section, fields] of Object.entries(requirements)) {
    const table = contract.get(section);
    assert.ok(table, `${section}: missing section`);
    for (const [field, expected] of Object.entries(fields)) {
      const value = table.entries.get(field);
      const error = `${section}: ${field}`;
      if (expected instanceof RegExp) {
        assert.match(value ?? '', expected, error);
      } else {
        assert.equal(value, expected, error);
      }
    }
    assert.equal(table.entries.size, Object.keys(fields).length, `${section}: unexpected rows`);
    assert.equal(table.prose, requiredProse[section] ?? '', `${section}: normative prose`);
  }
  assert.equal(contract.size, Object.keys(requirements).length, 'Unexpected contract sections');
}

const contract = parseContract(document);

test('build credential v1 satisfies the contract', () => {
  validateContract(contract);
});

for (const [section, fields] of Object.entries(requirements)) {
  for (const field of Object.keys(fields)) {
    test(`rejects missing ${section}: ${field}`, () => {
      const fixture = structuredClone(contract);
      fixture.get(section).entries.delete(field);
      assert.throws(() => validateContract(fixture), (error) =>
        error instanceof assert.AssertionError && error.message.split('\n')[0] === `${section}: ${field}`);
    });
  }
}

const invalidValues = [
  ['Current-build context', 'Source', "The request's build ID selects the context."],
  ['Decisions', "Another build's credential without its build key", 'Allow'],
  ['Decisions', 'Request tenant or workspace differs from context', 'Allow'],
  ['Lifetime', 'Maximum age in minutes', '60'],
  ['Lifetime', 'Maximum age in minutes', 'fifteen'],
  ['Lifetime', 'Expiry', 'Issued-at plus maximum age.'],
  ['Lifetime', 'Expiry', 'Later of the build deadline and issued-at plus maximum age.'],
];

for (const [section, field, value] of invalidValues) {
  test(`rejects ${section}: ${field} set to "${value}"`, () => {
    const fixture = structuredClone(contract);
    fixture.get(section).entries.set(field, value);
    assert.throws(() => validateContract(fixture), (error) =>
      error instanceof assert.AssertionError && error.message.split('\n')[0] === `${section}: ${field}`);
  });
}

test('rejects prose that contradicts the build deadline bound', () => {
  const fixture = structuredClone(contract);
  fixture.get('Lifetime').prose += ' The credential may expire after the build deadline.';
  assert.throws(() => validateContract(fixture), (error) =>
    error instanceof assert.AssertionError && error.message.split('\n')[0] === 'Lifetime: normative prose');
});
