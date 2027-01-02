// Pinned cel-js 0.5.0 internals: relative imports also resolve in the browser bundle.
// Runtime images link this package-local node_modules to their installed dependencies.
// Token repair matches falcone-workflow commit 33ec5873, graph/cel.ts.
import { CelParser } from '../node_modules/cel-js/dist/parser.js';
import { CELLexer, Identifier, True, False, Null, ReservedIdentifiers } from '../node_modules/cel-js/dist/tokens.js';
const parser = new CelParser();
const wordPrefixes = new Set([True, False, Null, ReservedIdentifiers]);

export function parse(source) {
  const lexed = CELLexer.tokenize(source);
  // Preserve legacy lexer-gap behavior only when no word needs repair.
  // Native templates separately reject gaps through hasValidTemplateTokens.
  // Repair only keyword prefixes at token boundaries. Strings and skipped comments
  // never enter this path; exact keywords retain their original token and meaning.
  // Keep the upstream token identities for its parser, without mutating its lexer,
  // token definitions or shared parser instance.
  const tokens = [];
  let end = -1;
  let repaired = false;
  for (const token of lexed.tokens) {
    if (token.startOffset < end) {
      // Reject a token straddling the repaired word; never discard its suffix.
      if (token.endOffset >= end) return { isSuccess: false };
      continue;
    }
    const word = wordPrefixes.has(token.tokenType)
      ? /^[a-zA-Z_][a-zA-Z0-9_]*/.exec(source.slice(token.startOffset))?.[0]
      : undefined;
    if (word && word.length > token.image.length) {
      repaired = true;
      end = token.startOffset + word.length;
      tokens.push({ ...token, image: word, endOffset: end - 1,
        endColumn: token.startColumn + word.length - 1,
        tokenType: Identifier, tokenTypeIdx: Identifier.tokenTypeIdx });
    } else tokens.push(token);
  }
  if (repaired && lexed.errors.length) return { isSuccess: false };
  parser.input = tokens;
  const cst = parser.expr();
  return parser.errors.length ? { isSuccess: false } : { isSuccess: true, cst };
}
