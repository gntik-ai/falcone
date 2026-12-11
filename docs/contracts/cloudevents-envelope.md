# ctr-cloudevents-envelope

Version: v1 (envelopeversion "1"). Incompatible changes publish v2 alongside v1; published v1 is immutable.

## Attributes

All listed attributes are required. Extension names are lowercase and unprefixed.

| Attribute | Meaning |
| --- | --- |
| specversion | CloudEvents "1.0". |
| id | Event identifier, stable for the same source event. |
| source | Source URI mapped below. |
| type | kafka, storage, webhook or schedule. |
| subject | Source-relative event subject mapped below. |
| time | Event occurrence time in RFC 3339 format. |
| datacontenttype | Media type of data, normally application/json. |
| envelopeversion | Contract version, exactly "1". |
| tenantid | Verified tenant scope. |
| workspaceid | Verified workspace scope. |
| triggerid | Verified trigger identifier. |
| deliveryid | Stable logical delivery identifier across duplicates, retries and replay. |
| idempotencykey | Stable key exposed to invoked code for idempotent side effects. |
| attempt | Positive integer, increasing for each delivery attempt. |
| orderingkey | Source ordering partition key; interpreted only within the verified scope. |

The schema leaves data unconstrained. Ownership extensions below are nonempty strings.
Schema shape validation does not establish ownership; adapters must verify resource ownership at runtime.

## Scope derivation

1. **SCOPE-1:** tenantid and workspaceid MUST be set only from the trigger's verified source binding. The trigger source binding MUST verify each ownership field against the trigger's workspace before delivery.
2. **SCOPE-2:** Adapters MUST overwrite inbound attributes named tenantid and workspaceid with the verified binding values; overwriting is mandatory even when inbound values look valid.
3. **SCOPE-3:** Tenant/workspace fields in data or headers MUST NOT select scope. Payload data and headers are untrusted, including CloudEvents copied from a producer.

## Source types

Patterns are JSON Schema regular expressions. URI authority identifiers and path components must be encoded so embedded slashes do not alter the mapping.

| Type value | Source mapping | Subject mapping | Ownership fields checked against trigger workspace |
| --- | --- | --- | --- |
| kafka | `^kafka://[^/]+$` | `^topics/[^/]+/partitions/[0-9]+/offsets/[0-9]+$` | clusterid, topic |
| storage | `^storage://[^/]+$` | `^objects/.+$` | bucketid |
| webhook | `^webhook://[^/]+$` | `^requests/[^/]+$` | webhookid |
| schedule | `^schedule://[^/]+$` | `^ticks/[^/]+$` | scheduleid |

Kafka source authority is the bound cluster identifier; topic identifies the bound topic.
Storage source authority is the bound bucket identifier; subject contains the object key, including for direct S3 writes.
Webhook source authority is the bound webhook identifier; subject contains the request identifier.
Schedule source authority is the bound schedule identifier; subject contains the tick identifier.
Each ownership extension MUST match the verified source binding, including the resource represented by source and subject.

## Delivery semantics

Delivery is at-least-once. There is no exactly-once guarantee.
Consumers deduplicate logical deliveries using deliveryid within tenantid/workspaceid scope.
The idempotencykey is exposed to code and stays stable across retries and replay of the same logical delivery.
Duplicates have an increasing attempt; consumers must tolerate receiving attempts out of order.
Retry or replay may reorder events unless strict ordering is chosen. The orderingkey identifies the ordering partition when strict ordering is enabled; it does not itself guarantee ordered dispatch.
Dedupe storage, retry policy and strict ordering implementation belong to later delivery tasks.
