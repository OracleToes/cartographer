# Tests audit

Run a sustained cleanup campaign across this repository's tests. Make every
retained test earn its execution and maintenance cost. Read each subsystem's
production code before its tests. Identify the behavior contracts and
realistic regressions worth protecting. Remove obsolete tests,
implementation-mirroring assertions, duplicate coverage, unused fixtures and
unnecessary mocks. Consolidate overlapping tests around the strongest behavior
checks. Repair valuable flaky tests instead of preserving their retry tax.
Treat deletions and consolidation as first-class deliverables.

This repository's budget is time, not lines: the build and the whole suite must
finish inside the wall-clock limit in `test/guard.mjs`. A run that overruns is a
failure, not a pass. Run one test file after a build, or the whole suite, during
the work whenever the result helps; a change is accepted on the whole suite, not
on the tests that happen to touch it. `docs/tests.md` has the full policy. Justify
genuinely new coverage by naming the break it catches, never by padding a
replacement suite, and never offset growth by deleting an independent safety
contract.

Do not stop after easy deletions or a small first push. Work through every
in-scope subsystem. Do not chase a deletion percentage or add replacement
tests just to keep the count up. Demonstrate a retained guard by naming the
break it catches and reading the code that would trip it. Where reading does not
settle it, and for every new or rewritten test, break the code on purpose, see the
test fail, and restore the code. Never delete the only useful regression guard to
make a failure disappear. Keep platform and integration boundaries that
protect distinct behavior — one of each, not one per test.
