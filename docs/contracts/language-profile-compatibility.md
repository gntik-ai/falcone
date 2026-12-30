# Function builder compatibility

The current language matrix is revision 14, imported byte for byte from
`gntik-ai/falcone-serverless` commit
`ad8caabe9029240249839b22ed10e3f961fb0c81`. Its provenance records the revision,
commit and file digests. The previous matrix is revision 11 from
`68fdc50d019811108b9bddab2d44857a94f342b6`, with a separate provenance and digest.
Revisions 12 and 13 are not accepted as additional compiler records.

Source builds accept exactly the current or previous compiler record. Python's
builder reports its compiler image; the other builders report the complete
compiler object. Matching records count as current. Stored catalog digests use
the accepted record, so activation, rollback and calls preserve previous versions.

Python, JavaScript and TypeScript accept exactly the plain `imports` list, or
exactly `sourceImports` plus `httpHelperImports` with the current compiler. Plain
sources receive 201 host calls; HTTP-helper sources receive 221. Go, Java and
.NET retain their language budgets (1024, 201 and 1024 respectively).
HTTP imports do not themselves grant access to any host.

Deploy this compatibility change to staging before releasing the next builder.
That builder must use exactly the compiler records of the imported commit above.
An administrator verifies six builds with the present builder, calls and rollback
of a previous version, then six builds after pinning the new builder.
Before pinning the new builder, rollback is a revert; afterwards, pin the present
builder first, then revert. New-builder versions may need rebuilding after revert.
