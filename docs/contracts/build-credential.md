# Build credential contract

| Field | Value |
| --- | --- |
| Contract ID | ctr-build-credential |
| Version | 1 |
| Provider | functions-api |
| Consumes ctr-host-storage-api | falcone-serverless:STO-01.t1 |
| Consumes ctr-platform-service-identity | falcone-serverless:SEC-01.t1 |

## Claims

| Claim | Meaning |
| --- | --- |
| Tenant | Tenant of the build. |
| Workspace | Workspace of the build. |
| Build ID | Identifier of the build. |
| Audience | ctr-host-storage-api |
| Bound service identity | Compiler identity. |
| Bound build key | Thumbprint of a key generated for this build only. |
| Issued-at | Time Falcone issued the credential. |
| Expiry | Time at which the credential ceases to be valid. |
| Readable object references | Exact object references authorized for reads. |
| Output prefix | Normalized object key prefix authorized for writes. |

Falcone signs the credential. Signing keys never leave Falcone.

## Current-build context

| Field | Requirement |
| --- | --- |
| Source | Falcone's build record contains the tenant, workspace, build ID, state, and deadline. |
| Selector | The per-build key the caller proves on each call selects the record. |
| Request fields | Never used to select the record or supply context. |
| Record lookup | Defined by ctr-host-storage-api. |

## Authorization rule

Allow only when all four clauses hold. Otherwise deny.

| Clause | Requirement |
| --- | --- |
| Caller authentication | The caller authenticates as the compiler via ctr-platform-service-identity. |
| Credential validation | The Falcone signature is valid, the audience is ctr-host-storage-api, the credential is unexpired, and its bound service identity equals the authenticated identity. |
| Build binding | The caller proves possession of the bound build key on this call. The credential's tenant, workspace, and build ID equal the verified context, and the build is unfinished. |
| Object scope | A read matches an exact readable object reference. A write targets a normalized key strictly below the normalized output prefix at a path-segment boundary. |

Reject traversal, including encoded traversal and encoded separators, before
matching keys. Match literal references and prefixes without wildcard expansion.
A sibling path that merely shares the prefix's characters is outside its scope.

## Decisions

Each row assumes the other authorization conditions hold.

| Case | Decision |
| --- | --- |
| Valid read | Allow |
| Valid write | Allow |
| Missing credential | Deny |
| Missing or non-compiler identity | Deny |
| Authenticated identity differs from bound identity | Deny |
| Another build's credential without its build key | Deny |
| Build ID differs from context | Deny |
| Out-of-scope key | Deny |
| Prefix traversal | Deny |
| Expired credential | Deny |
| Wrong audience | Deny |
| Request tenant or workspace differs from context | Deny |
| Finished build | Deny |

## Lifetime

| Field | Requirement |
| --- | --- |
| Maximum age in minutes | 15 |
| Expiry | Earlier of the build deadline and issued-at plus maximum age. |
| Completion | Invalid as soon as the build completes. |

The credential can never expire later than the build deadline. Consumers report
storage calls cut off by expiry as a build budget limit.

## Handling

| Field | Requirement |
| --- | --- |
| Transport | Only in the authenticated compiler call. |
| Residency | Only in compiler memory. |
| Toolchain hand-off | Forbidden |
| Persistence | Forbidden |
| Logging | Forbidden |
| Tracing | Forbidden |
| Build output | Forbidden |
| Standing compiler storage credential | Forbidden |
