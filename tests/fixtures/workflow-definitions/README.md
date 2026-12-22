# Native definition compiler fixture

`index.ts.txt` is an unmodified copy of
[`packages/engine/src/definitions/index.ts`](https://github.com/gntik-ai/falcone-workflow/blob/c39d35c6a5798e999d44ee5cda4dff96b7a028f5/packages/engine/src/definitions/index.ts)
at commit `c39d35c6a5798e999d44ee5cda4dff96b7a028f5`, the pinned workflow
contract revision. Tests execute its pure compiler after removing imports and
the persistence section and transpiling TypeScript with the workflow worker's existing TypeScript dependency,
so the fixture also runs on CI's Node 20 runtime.
