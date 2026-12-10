# Function runtime

Function source runs in a fresh QuickJS WebAssembly interpreter on each
invocation. Define `main(params, context)`, `module.exports.main`, or
`exports.main`. A function may return a JSON-serializable value or a promise
for one.

`require` accepts `path` and `querystring`, with or without the `node:` prefix.
These interfaces accept JSON-compatible arguments. Paths use POSIX syntax and
resolve relative to a virtual root. Every other module is denied, including
`fs`, `fs/promises`, `child_process`, `net`, and `tls`. Dynamic imports are
disabled. Code that used other Node modules or globals must migrate to
JavaScript equivalents. The runtime exposes projected workspace secrets as
read-only values in `process.env`.

Use `console.log`, `console.info`, `console.warn`, and `console.error` for
captured logs. The `fetch` interface accepts a URL string and optional method,
headers, text body, and redirect policy. It provides response metadata,
headers, and the `text()` and `json()` body readers.
