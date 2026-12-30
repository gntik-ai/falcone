# Function builder compatibility

The current language matrix is revision 15, imported byte for byte from
`gntik-ai/falcone-serverless` commit
`81f533ebdb98f2903c8503990c11e7a3e4723296`. Its provenance records the revision,
commit and file digests. The previous matrix is revision 14 from
`ad8caabe9029240249839b22ed10e3f961fb0c81`, with a separate provenance and digest.

Source builds accept exactly the current or previous compiler record. Python's
builder reports its compiler image; the other builders report the complete
compiler object. Matching records count as current. Stored catalog digests use
the accepted record, so activation, rollback and calls preserve previous versions.

Python, JavaScript and TypeScript accept exactly the plain `imports` list, or
exactly `sourceImports` plus `httpHelperImports` when the source uses HTTPS, plus
`secretsHelperImports` when it uses `falcone.secret` (current compiler only:
revision 14 has no secret helper). Plain sources receive 201 host calls; the HTTP
helper adds 20 and the secret helper 16. Go, Java and .NET retain their language
budgets (1024, 201 and 1024 respectively). Neither import grants access to a host
or to a secret by itself.

Deploy this compatibility change to staging before releasing the next builder.
That builder must use exactly the compiler records of the imported commit above.
An administrator verifies six builds with the present builder, calls and rollback
of a previous version, then six builds after pinning the new builder.
Before pinning the new builder, rollback is a revert; afterwards, pin the present
builder first, then revert. New-builder versions may need rebuilding after revert.
