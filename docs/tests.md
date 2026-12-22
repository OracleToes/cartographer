# Tests

The test policy for Carto. `AGENTS.md` §5 has the short form.

## Commands and budget

`npm test` runs `test/guard.mjs`, which builds the project and then runs the whole
suite. It must pass before work is reported as done. During the work, run it, or
one test file after a build, whenever the result helps.

The budget, `BUDGET_MS` in `test/guard.mjs`, is for the build and the whole suite
together, not a per-test allowance. The guard stops a run that reaches it, and that
is a failure.
The usual cause is a test that sleeps to let a watcher fire, or one that polls until
a durable task settles. Make the slow test faster or remove the one that earns
least. Do not add a per-test exemption or raise the budget.

`npm test -- --no-limit` runs the same build and suite with no budget, and reports
the total time. It is for checking Carto on the phone (Termux), which may not meet
the budget. Work is accepted on plain `npm test`.

## What a test must earn

A test earns its place by catching a break that matters. Before adding one, name
the break. If you cannot name a change that would make it fail, it is not a test.

These do not earn their place:

- A test that mirrors the implementation: it asserts that a function calls what
  it calls, so it fails on every refactor and on no defect.
- A second test for the same break through a different door.
- A test whose only failure mode is the platform it runs on.
- Fixtures and mocks nobody reads.

Removing these is a deliverable. Report it as one.

A new test is trusted only after the code was broken on purpose and the test failed.

## Probes are not tests

A probe is a throwaway check for something you are not yet sure works: a PTY
transcript, a script against a fake server, a one-off in a scratch folder. Use one
when you need it, and do not commit it. If it proves something worth keeping, turn
it into a test.

## What to protect

Read the product code before its tests. The contracts worth a guard are the ones
the specification makes promises about. In Carto those are:

| Area | The promise |
| --- | --- |
| Handles | Records are named by generation-local handles; raw durable IDs are refused |
| Brain | One current document per project, `history: "latest"`, latest state wins |
| Context | The projection the person sees is the projection the model is sent |
| Chat | Chat is never collapsed by default; a fold is manual and stays in context |

Platform and integration boundaries are kept when they protect distinct
behaviour: SQLite storage, a real HTTP stream, a real PTY. Keep one of each, not
one per test.