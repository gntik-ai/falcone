# Function builder compatibility

The current language matrix is revision 19, imported byte for byte from
`gntik-ai/falcone-serverless` commit
`1c2bfb121f88f546e100cd5a5bfe654d1e0dc7ff`. Its provenance records the revision,
commit and file digests. The previous matrix is revision 18 from
`7714a6b4165906851058119b96972d2eea117f0c`, with a separate provenance and digest.

Source builds accept exactly the current or previous compiler record. Python's
builder reports its compiler image; the other builders report the complete
compiler object. The manifest's engineVersion selects the revision (48.0.12 for revision 19, 49.0.5 for revision 18), and build.wasmtimeVersion must match. Compiler records, imports and budgets are unchanged. Imports from different revisions cannot be mixed. Stored catalog digests use
the accepted record, so activation, rollback and calls preserve previous versions.

Every language accepts its plain form, or exactly `sourceImports` plus `httpHelperImports`
when the source uses HTTPS, plus `secretsHelperImports` when it reads a secret. Python,
JavaScript, TypeScript and Java take exactly the plain `imports` list as the plain form;
Go and .NET take any subset of it, and refuse an `http` or `secrets` import outside a
helper form or the complete list. Both revisions include helper forms for all six languages.
Every language receives 1024 host calls; HTTPS adds 20 and secrets add 16. Java's fuel is
220,000,000, or 440,000,000 when its verified imports name a helper.
The clock requires no grant and does not imply HTTPS or secrets use.
Stored versions, including versions built with revision 15 or older, retain their call and rollback paths;
only new uploads are checked against these two revisions.

Deploy this compatibility change to staging before pinning the next builder.
That builder must use exactly the compiler records of the imported commit above.
An administrator verifies six builds with the present builder, calls and rollback
of a previous version, then six builds after pinning the new builder.
The normal rollback pins the older worker and builder together and retains this compatibility change. Reverting Falcone after the pin also requires replacing every stored 48.0.12 version with a revision built by the older builder.
