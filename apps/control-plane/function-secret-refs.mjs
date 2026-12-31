import { secretEnvVarName } from './vault-secrets.mjs';

// A value-free representation shared by the registry, snapshots, and API handlers.
export function normalizeFunctionSecretRefs(refs = []) {
  if (!Array.isArray(refs)) throw new TypeError('execution.secrets must be an array');
  const names = new Map();
  return refs.map((ref) => {
    const name = typeof ref === 'string' ? ref : (ref?.name ?? ref?.secretName);
    const env = (typeof ref === 'object' && (ref?.env ?? ref?.mountAlias)) || secretEnvVarName(name);
    if (!/^[a-z][a-z0-9_-]{0,62}$/.test(name ?? '') || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(env ?? '') || names.has(env)) {
      throw new TypeError('Invalid or duplicate workspace secret env mapping');
    }
    names.set(env, name);
    return { name, env };
  });
}

// A native Function reads by name and never sees an env variable, so only the names are validated: a
// repeated one is refused. The stored mapping and the API still carry an alias per secret, and every
// reader expects it to be unique, so a usable requested alias is kept and any other one is derived.
export function normalizeNativeSecretRefs(refs = [], isReserved = () => false) {
  if (!Array.isArray(refs)) throw new TypeError('execution.secrets must be an array');
  const names = new Set();
  const taken = new Set();
  const usable = env => !taken.has(env) && !isReserved(env);
  const parsed = refs.map((ref) => {
    const name = typeof ref === 'string' ? ref : (ref?.name ?? ref?.secretName);
    const requested = typeof ref === 'object' ? (ref?.env ?? ref?.mountAlias) : undefined;
    if (!/^[a-z][a-z0-9_-]{0,62}$/.test(name ?? '') || names.has(name)
      || (requested && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(requested))) {
      throw new TypeError('Invalid or duplicate workspace secret reference');
    }
    names.add(name);
    const env = requested && usable(requested) ? requested : null;
    if (env) taken.add(env);
    return { name, env };
  });
  return parsed.map(({ name, env }) => {
    if (env) return { name, env };
    const base = secretEnvVarName(name);
    let alias = base;
    for (let n = 1; !usable(alias); n += 1) alias = n === 1 ? `SECRET_${base}` : `SECRET_${base}_${n}`;
    taken.add(alias);
    return { name, env: alias };
  });
}

export function functionSecretRefs(row) {
  return row?.secret_refs ?? row?.execution?.secrets ?? row?.secrets ?? row?.parameters?.execution?.secrets ?? [];
}

// Native Functions read named workspace secrets at run time (falcone.secret("name")).
export const MAX_FUNCTION_SECRETS = 16;
export const MIN_SECRET_VALUE_CHARS = 8;
// The one audience of an execution credential (ctr-execution-credential v1 profile). The worker
// sends the signed credential to the secret endpoint only when it has this audience.
export const SECRET_CREDENTIAL_AUDIENCE = 'falcone-host-capabilities';
export const SECRET_UNAVAILABLE_MESSAGE = "A secret of this Function can't be read now.";

export const secretValueLongEnough = value => typeof value === 'string' && [...value].length >= MIN_SECRET_VALUE_CHARS;

// The capability-grants form of one named secret. A grant needs a family and a scope; the scope is
// the unreachable host every source build already holds, so the grant opens nothing but the name.
export function secretGrants(names = []) {
  return (names ?? []).map(name => ({ family: 'http', interface: 'falcone:host/http@0.2.0',
    scope: { hosts: ['source-build.invalid'] }, secretRef: { name } }));
}

export function secretNamesOfGrants(grants) {
  return [...new Set((Array.isArray(grants) ? grants : []).map(grant => grant?.secretRef?.name).filter(Boolean))];
}

// A light reading of Go, Java and C# source for hints: comments and the text of literals are blanked,
// line breaks stay, and the code inside C# interpolation holes stays. It is not a parser.
const COMMENT = String.raw`\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)`;
const QUOTED = String.raw`"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'`;
const LITERALS = {
  go: [String.raw`\x60[^\x60]*\x60`, QUOTED],
  java: [String.raw`"""[\s\S]*?"""`, QUOTED],
  dotnet: [String.raw`(\$+)?("{3,})[\s\S]*?\2`, String.raw`(?:\$@|@\$|@)"(?:""|[^"])*"`,
    String.raw`\$"(?:\\.|\{\{|\{(?:[^{}"\n]|"(?:\\.|[^"\\\n])*")*\}|[^"\\{\n])*"`, QUOTED],
};
const blank = text => text.replace(/[^\n]/g, ' ');

export function sourceWithoutText(language, source, { keepStrings = false } = {}) {
  const pattern = new RegExp([COMMENT, ...LITERALS[language]].join('|'), 'g');
  return source.replace(pattern, token => {
    if (token.startsWith('//') || token.startsWith('/*')) return blank(token);
    if (keepStrings) return token;
    // An interpolated C# string calls what its holes name.
    if (language === 'dotnet' && /^(?:\$|@\$)/.test(token)) {
      const holes = token.replaceAll('{{', '').match(/\{(?:[^{}"]|"(?:\\.|[^"\\])*")*\}/g) ?? [];
      return `${holes.map(hole => sourceWithoutText(language, hole)).join(' ')}${'\n'.repeat(token.split('\n').length - 1)}`;
    }
    return blank(token);
  });
}

const SECRET_HELPER_CALLS = { go: 'falcone.Secret', java: 'Falcone.secret', dotnet: 'Falcone.Secret' };
export const secretHelperCall = language => SECRET_HELPER_CALLS[language] ?? 'falcone.secret';

// Does the source call the secret helper? Only a hint for a deployment warning.
export function usesSecretHelper(language, source) {
  if (language === 'go') {
    const code = sourceWithoutText(language, source);
    // The package name, or the alias its one fixed import path is given.
    const imports = sourceWithoutText(language, source, { keepStrings: true });
    const aliases = ['falcone', ...[...imports.matchAll(/(?:^|[\s(;])([A-Za-z_]\w*)[ \t]+"falcone\.local\/go-profile\/bindings"/g)]
      .map(match => match[1]).filter(alias => alias !== 'import')];
    return aliases.some(alias => new RegExp(`(?<![\\w.])${alias}\\s*\\.\\s*Secret\\s*\\(`).test(code));
  }
  if (language === 'java' || language === 'dotnet') {
    const code = sourceWithoutText(language, source);
    const name = language === 'java' ? 'secret' : 'Secret';
    const staticImport = language === 'java' ? /\bimport\s+static\s+Falcone\s*\.\s*(?:secret|\*)\s*;/ : /\busing\s+static\s+(?:global::)?Falcone\s*;/;
    return new RegExp(`\\bFalcone\\s*\\.\\s*${name}\\s*\\(`).test(code)
      || (staticImport.test(code) && new RegExp(`(?<![\\w.])${name}\\s*\\(`).test(code));
  }
  if (language === 'python') {
    return /\bfalcone\s*\.\s*secret\s*\(/.test(source)
      || /^\s*from\s+falcone\s+import\s+[^\n#]*\bsecret\b/m.test(source)
      || [...source.matchAll(/\bimport\s+falcone\s+as\s+([A-Za-z_]\w*)/g)].some(([, alias]) => new RegExp(`\\b${alias}\\s*\\.\\s*secret\\s*\\(`).test(source));
  }
  return /\bfalcone\s*(\?\.|\.)\s*secret\s*\(/.test(source);
}
