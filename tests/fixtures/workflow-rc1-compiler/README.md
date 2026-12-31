# Engine compiler snapshot

These files are byte-for-byte copies from the supplied workflow checkout at the
commit in `provenance.json`. The guide contract test transpiles and executes the
pure `compileDefinition` entry point and its real graph validator. It excludes
the persistence section, as the older `workflow-definitions` fixture does.
No task types or graph fields are changed to make an example pass.

## Publication and dispatch doubles

The child-flow store resolves only the child printed on the examples page, version
1, in the test workspace. Its plan is compiled by the real compiler. Task dispatch
checks use doubles for PostgreSQL, Events and outbound HTTP. Publication checks
model a configured document database with `MONGO_HOST`. No Function
lookup is performed by the compiler. Topic existence is a documented prerequisite;
these offline tests do not connect to a broker or execute Functions, SMTP or AI.
The signature tests double metadata storage and engine start, and send the printed
requests to the real public-hook handler and verifier over a local HTTP server.
Test secrets and encryption keys are generated in memory and never saved.

MongoDB examples are validated and compiled as available. A separate assertion
checks publication refusal when the installation has no document database.

Related issue #1619 remains open. This change only addresses the guide portion.
