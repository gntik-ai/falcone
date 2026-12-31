import assert from 'node:assert/strict';

// Guide example rules only: deliberately small text rules for the forms taught
// on this page. These are not upload or builder validation, or a language parser.
const rules = {
  python: {
    entry: /\bdef main\(params\):/g,
    imports: ['os', 'time', 'falcone'],
    helpers: ['falcone.secret("example-secret")', 'falcone.http("GET", "https://example.org/")'],
  },
  javascript: {
    entry: /\bexport (?:async )?function main\(params\)/g,
    imports: [],
    helpers: ['falcone.secret("example-secret")', 'falcone.http("GET", "https://example.org/")'],
  },
  typescript: {
    entry: /\bexport (?:async )?function main\(params: Record<string, unknown>\)/g,
    imports: [],
    helpers: ['falcone.secret("example-secret")', 'falcone.http("GET", "https://example.org/")'],
  },
  go: {
    entry: /\bfunc Main\(params map\[string\]any\) \(any, error\)/g,
    imports: ['fmt', 'os', 'time', 'errors', 'falcone.local/go-profile/bindings'],
    helpers: ['falcone.Secret("example-secret")', 'falcone.HTTP("GET", "https://example.org/", nil, nil)'],
  },
  java: {
    entry: /\bpublic static Object main\(Map<String, Object> params\)/g,
    imports: ['java.util.Map'],
    helpers: ['Falcone.secret("example-secret")', 'Falcone.http("GET", "https://example.org/", Map.of(), new byte[0])'],
  },
  dotnet: {
    entry: /\bpublic static JsonNode\? Main\(JsonObject p\)/g,
    imports: ['System', 'System.Collections.Generic', 'System.Text.Json.Nodes'],
    helpers: ['Falcone.Secret("example-secret")', 'Falcone.Http("GET", "https://example.org/", new Dictionary<string, string>(), Array.Empty<byte>())'],
  },
};

export function checkGuideExample({ language, kind, source }) {
  const rule = rules[language];
  assert.ok(rule, 'guide example rules: unknown language');
  // Mask literals and comments so text in results cannot masquerade as code.
  const code = source.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\/|\/\/[^\n]*|#[^\n]*/g, match => ' '.repeat(match.length));
  assert.equal([...code.matchAll(rule.entry)].length, 1, 'guide example rules: entry point must occur exactly once');
  if (language === 'java' || language === 'dotnet') {
    assert.equal([...code.matchAll(/\bpublic (?:static )?class Function\b/g)].length, 1, 'guide example rules: entry point class');
  }
  const imports = [];
  if (language === 'go') {
    for (const match of source.matchAll(/\bimport\s*(\([^)]*\)|"[^"]*")/g)) {
      for (const name of match[1].matchAll(/"([^"]*)"/g)) imports.push(name[1]);
    }
  } else {
    for (const match of code.matchAll(/\b(?:import|from|using)\s+([^;\n]+)/g)) {
      imports.push(...match[1].trim().split(/\s*,\s*/));
    }
  }
  for (const name of imports) assert.ok(rule.imports.includes(name), `guide example rules: forbidden import ${name}`);
  assert.ok(language === 'go' || !/\b(?:require|import)\s*\(/.test(code), 'guide example rules: forbidden dynamic import');
  // Settings may read process.env; no other process API is taught here.
  const safeSettings = code.replace(/\bprocess\.env\.APP_LABEL\b/g, '');
  assert.ok(!/\b(?:eval|exec|compile|open|__import__|ProcessBuilder|Process|Runtime|File|Files|FileStream|StreamReader|Directory|Path|IO|Socket|socket|subprocess|process|Deno|Bun|Thread|Threading)\b|\bos\s*\.\s*(?!environ\b|Getenv\b)\w+|\b(?:setTimeout|setInterval|fetch|WebSocket)\s*\(/.test(safeSettings), 'guide example rules: forbidden call');

  // Accept only the helper calls printed in this guide, including their exact
  // argument forms. Mask accepted spans before looking for unknown helper uses.
  let remaining = language === 'java' ? code.replace(/\bFalcone\.Response\b/g, match => ' '.repeat(match.length)) : code;
  let count = 0;
  for (const call of rule.helpers) {
    let offset = source.indexOf(call);
    while (offset !== -1) {
      if (/\b(?:falcone|Falcone)\s*\./.test(code.slice(offset, offset + call.length))) {
        remaining = remaining.slice(0, offset) + ' '.repeat(call.length) + remaining.slice(offset + call.length);
        count++;
      }
      offset = source.indexOf(call, offset + call.length);
    }
  }
  assert.ok(!/\b(?:falcone|Falcone)\s*(?:\.|\[)/.test(remaining), 'guide example rules: helper form or arguments');
  assert.equal(count, ['secret', 'https'].includes(kind) ? 1 : 0, 'guide example rules: helper count');
  if (count && ['python', 'go'].includes(language)) {
    assert.ok(imports.includes(language === 'python' ? 'falcone' : 'falcone.local/go-profile/bindings'), 'guide example rules: helper import');
  }
}
