`v1.json` is copied unchanged from
https://github.com/gntik-ai/falcone-workflow/blob/33ec5873/packages/contract-fixtures/fixtures/cel-identifiers/v1.json.

SHA-256: `351648f1d211fde93c0240f1b3da67ad1e49e00f49f96855098882f2ae6e3376`.

The shared parser mirrors the token repair in that commit's
`packages/engine/src/graph/cel.ts`, using pinned cel-js 0.5.0 internals through
relative imports so Node and the console browser bundle use identical tokens.
Existing branch lexer-gap handling is retained; native templates still reject
lexer gaps. The repair never rewrites expression text, strings or comments.

Delivery is draft only, for falcone-staging. Merge and deployment require the
administrator to confirm staging runs an engine containing falcone-workflow #485.
This change does not build an engine image or start deployment. After deployment,
the administrator verifies a flow with ask, format and index steps. Rollback:
revert the merge; published flows continue running.
