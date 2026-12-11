# Execution updates contract

| Field | Value |
| --- | --- |
| Contract ID | ctr-execution-updates |
| Version | 1 |
| Provider | functions-api |

Version 1 is never edited in place. Breaking changes ship as version 2 alongside version 1.

## Rules

| Rule ID | Rule |
| --- | --- |
| EU-TYPES | Update types are started, heartbeat, progress, checkpoint_committed, cancel_acknowledged, cancel_uncertain and drain. |
| EU-FIELDS | Every update carries job_id, invocation_key, attempt_id and fencing_token. |
| EU-TRANSPORT | Updates use authenticated HTTP inside the cluster network (in-cluster). Unauthenticated updates are rejected. The sender (Wasm worker or OCI shim) is identified by the execution credential, never by a field. |
| EU-STALE | A fencing_token older than the current attempt's gets stale_attempt and no state change. |
| EU-TERMINAL | An update for a terminal attempt gets attempt_terminal and no state change. |
| EU-LOST | If heartbeats stop for longer than the profile heartbeat budget, the attempt is marked lost. |
