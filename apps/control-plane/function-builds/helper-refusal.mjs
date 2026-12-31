import { sourceWithoutText } from '../function-secret-refs.mjs';

// A builder without the Go, Java and .NET helpers does not know them, so it refuses the first line
// that uses one with a general diagnostic. These are its exact refusals at that line.
const EARLIER_BUILDER = {
  go: { builder: [{ code: 'WASM-PACKAGE-NOT-IN-CATALOGUE' }], uses: /"falcone\.local\/go-profile\/bindings"/, keepStrings: true,
    refusal: { code: 'HELPERS_NOT_SUPPORTED', message: "This installation's builder cannot yet build Go Functions that use Internet access or secrets." } },
  dotnet: { builder: [{ code: 'WASM-UNSUPPORTED-API', message: 'Reserved wrapper identifier is not supported in a Function' }], uses: /\bFalcone\b/,
    refusal: { code: 'HELPERS_NOT_SUPPORTED', message: "This installation's builder cannot yet build .NET Functions that use Internet access or secrets." } },
  // Java reports a missing class like any type error, so the sentence names both causes. A qualified
  // name such as Falcone.Response reads to its compiler as a missing package.
  java: { builder: [{ code: 'SYNTAX_ERROR', message: 'Invalid Java source or type' },
    { code: 'IMPORT_NOT_AVAILABLE', message: 'Not available: An imported package' }], uses: /\bFalcone\b/,
    refusal: { code: 'SYNTAX_ERROR', message: "The build failed on a line that uses Falcone: check its types, or this installation's builder cannot yet build Java Functions that use Internet access or secrets." } },
};

// The stored refusal for such a failed build, or null to keep the builder's own.
export function helperBuildRefusal(language, source, result) {
  const earlier = Object.hasOwn(EARLIER_BUILDER, language) ? EARLIER_BUILDER[language] : null;
  const known = earlier?.builder.some(({ code, message }) => result.code === code && (!message || result.message === message));
  if (!known || source == null) return null;
  const line = sourceWithoutText(language, source, { keepStrings: earlier.keepStrings }).split('\n')[result.line - 1];
  return line !== undefined && earlier.uses.test(line) ? { ...earlier.refusal, line: result.line } : null;
}
