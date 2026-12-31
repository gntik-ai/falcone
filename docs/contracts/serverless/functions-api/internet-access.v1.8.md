# Function Internet access (1.8.0)

Deployments accept `execution.allowedHosts`, an array of at most 10 unique exact
lower-case host names, for source builds in all six languages (Python, JavaScript,
TypeScript, Go, Java and .NET). An
omitted or empty list permits no Internet destination. Editing the list requires
the same deployment permission as editing source. Invalid entries return 400
`HTTP_HOST_NOT_ALLOWED` and name the refused entry; disabled outside calls return
400 `HTTP_EGRESS_DISABLED` with “This installation does not allow outside calls”; a Function that is not
built from source, including a prebuilt component, returns 400 `HTTP_NOT_SUPPORTED`. Deployment authorization runs before list validation.

Names have no port, path, wildcard or IP address, contain a dot, and cannot end in
`.local`, `.internal`, `.svc` or the installation's domain (including the domain
itself). International names must use their ASCII `xn--` form. Names are not
silently normalized. Each name becomes one HTTP revision grant with
`scope.hosts: [name]`, in capability-grants form. Attempt credentials copy only
the pinned revision's grants with the credential interface version. Secret grants
remain independent. Prebuilt uploads retain only the existing version’s named
hosts; HTTP grants in the uploaded manifest cannot add destinations. Versions and queued builds save their own list; rollback
restores that list and rechecks installation policy before queuing a build.

Only HTTPS on port 443 to public addresses works. The worker enforces public DNS
addresses, 10 seconds per call (also bounded by the attempt deadline), 1 MiB and
20 calls per attempt. Redirects are returned and never followed. No User-Agent
is added automatically. The console shows a source example for each of the six
languages, in English and Spanish.

| Language | Call | Response |
| --- | --- | --- |
| Python | `falcone.http(method, url)` | `status`, `headers`, `body` |
| JavaScript, TypeScript | `falcone.http(method, url)` | `status`, `headers`, `body` |
| Go | `falcone.HTTP(method, url, headers, body)` from `falcone.local/go-profile/bindings`; returns `(Response, error)` | `Status`, `Headers`, `Body`, `Text()` |
| Java | `Falcone.http(method, url, headers, body)` | `status`, `headers`, `body`, `text()` |
| .NET | `Falcone.Http(method, url, headers, body)` | `Status`, `Headers`, `Body`, `Text` |

In Go, Java and .NET the response header map keeps only the last value of a repeated
header name (`Set-Cookie` included). Go, Java and .NET need a builder of owner matrix
revision 18; with an earlier builder the build fails and the running version stays active.

A refused, failed or timed-out helper call is explained using its stable code.
Guest log lines, source locations and the worker error envelope are preserved
for debugging. Unrelated exceptions mentioning a code retain their original type:

| Code | Meaning |
| --- | --- |
| `HTTP_DENIED` | The destination or request is not allowed. Check the version's hosts and HTTPS public address. |
| `HTTP_TIMEOUT` | The call took too long. The outside call's outcome may be unknown. |
| `HTTP_LIMIT` | The call exceeded the size limit or the attempt's call limit. |
| `HTTP_FAILED` | The call failed. The outside call's outcome may be unknown. |

Deployment and rollback audit metadata includes `internetAccess.addedHosts` and
`internetAccess.removedHosts`. It contains names only, never HTTP request content.

## Installation and companion chart work

The control plane defaults `FUNCTION_EGRESS_ENABLED` to false. Every nonempty
list is then refused with “This installation does not allow outside calls.”
`FUNCTION_EGRESS_ALLOWED_HOSTS` is a comma-separated exact-name allowlist; an
empty value adds no further restriction. The existing gateway setting `PUBLIC_DOMAIN_ROOT`
must name the installation's root domain when enabling access; missing or invalid
configuration fails closed for nonempty lists. These values come from trusted
installation configuration, never the request Host header.

No chart or network policy is changed here. The companion chart must expose and
pass `FUNCTION_EGRESS_ENABLED` (default false) and
`FUNCTION_EGRESS_ALLOWED_HOSTS` (default empty) to the control plane, and pass the
existing gateway installation root domain as `PUBLIC_DOMAIN_ROOT`. Staging already
sets `FUNCTION_EGRESS_ENABLED="true"` in falcone-charts #206. The Functions pool
worker's egress policy must permit UDP/TCP 53 to the installation resolver and TCP 443
to public destinations while denying private, loopback, link-local, metadata and
cluster/installation networks; keep existing internal control traffic rules.
The worker must retain its HTTP destination checks; network policy alone cannot
validate host names or DNS rebinding.

Administrator staging verification: deploy a Function naming one public host,
confirm it reaches that host, then confirm an unnamed host is denied. Verify that
an update and a rollback use their own lists. Rollback of this change is a revert;
retain the additive database columns.

When outside calls are enabled but `PUBLIC_DOMAIN_ROOT` is missing or invalid,
deployments naming hosts return 400 `HTTP_EGRESS_MISCONFIGURED`. The console asks
the user to contact the administrator to configure the installation domain.
