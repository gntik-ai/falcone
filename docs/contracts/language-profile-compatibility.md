# Function builder compatibility

The current language matrix is revision 17, imported byte for byte from
`gntik-ai/falcone-serverless` commit
`7aa3cc06786251a278de473908740f0551c1fc17`. Its provenance records the revision,
commit and file digests. The previous matrix is revision 15 from
`81f533ebdb98f2903c8503990c11e7a3e4723296`, with a separate provenance and digest.

Source builds accept exactly the current or previous compiler record. Python's
builder reports its compiler image; the other builders report the complete
compiler object. Python selects the revision by its complete import list because its compiler image is unchanged. Imports from different revisions cannot be mixed. Stored catalog digests use
the accepted record, so activation, rollback and calls preserve previous versions.

Python, JavaScript and TypeScript accept exactly the plain `imports` list, or
exactly `sourceImports` plus `httpHelperImports` when the source uses HTTPS, plus
`secretsHelperImports` when it uses `falcone.secret`, for either revision.
Every language receives 1024 host calls; HTTPS adds 20 and secrets add 16.
The clock requires no grant and does not imply HTTPS or secrets use.
Stored versions, including versions older than revision 15, retain their call and rollback paths;
only new uploads are checked against these two revisions.

Deploy this compatibility change to staging before releasing the next builder.
That builder must use exactly the compiler records of the imported commit above.
An administrator verifies six builds with the present builder, calls and rollback
of a previous version, then six builds after pinning the new builder.
Before pinning the new builder, rollback is a revert; afterwards, pin the present
builder first, then revert. New-builder versions may need rebuilding after revert.
