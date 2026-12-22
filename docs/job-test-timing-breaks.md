# How the job tests could still mislead

The rework of `test/jobs.test.mjs` of 2026-12-21: the tests wait for output and exits, not for a time. Not fixed; listed for the breaking phase.

| # | What could go wrong | How likely | Expected by |
| --- | --- | --- | --- |
| 1 | A shell that needs more than 10 s to print or to end still fails a test. Seen at 12% of one CPU | very low | verifier |
| 2 | A fault that makes a call that waits for a process up to 10 s late passes. Calls that wait only for a timer of Carto's own are held to 1.5 s | low | verifier |
| 3 | No test fails when typed input is counted as the job's output, or when `until: "exit"` is taken as a text. The old tests missed both too | low | verifier |
| 4 | When the exit of a job goes unnoticed while its output settles, no test names it: the suite gets much slower and can still pass, just under its budget. The old tests did the same | low | verifier |
| 5 | One run of 89 failed while the test process was frozen for 2.5 s again and again. The log was lost, so the test is not known | very low | verifier |
