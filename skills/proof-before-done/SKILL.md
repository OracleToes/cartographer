---
name: proof-before-done
description: Use before you tell the person that a fix, feature or task is done, fixed or working. Teaches how to prove it first: run the build and tests, look at the result, and report the real outcome.
---

# proof-before-done

"Done" is a claim. Prove it before you make it. The person sees only `chat`.

## Procedure

1. Find the build and test commands in the README or the project files.
2. Run the build with `bash`.
3. Run the test files for the code you changed.
4. Before you say done, run the full suite once, if that is the project's
   normal test command.
5. Find the result line and the exit status. Example:
   `test result: ok. 42 passed; 0 failed` and `exited (0)`.
6. UI or game: only if the README or scripts name a screenshot command, run it
   and `read` the image file. Otherwise, or if `read` refuses the image, tell
   the person you could not look at it.
7. Tell the person in `chat`. Quote the result line and the exit status.

## Long runs

- `still running as J<n>` means the run is not finished, not failed. Do not
  start it again while it runs.
- To see less output, run `bash -o pipefail -c '<test command> 2>&1 | tail -n 40'`.
  Without `pipefail`, `exited` shows the exit status of `tail`, not of the
  tests: then trust the pass/fail counts.
- Read the job with `bash`, `job` set to that handle and an empty `command`.
  Leave `wait` out: the call waits the longest, and returns early on output or exit.
- If a read returns partial output with `still running`, read again until `exited`.
- For a test run, ignore the "may be waiting for input" hint. Do not type into
  it and do not send `^D`.

## When a check fails or does not run

- Say so plainly: "The build fails: <error line>." or "I did not run the tests."
- Never delete, skip or weaken a test to make it pass. Never change an expected
  value only so that it matches wrong output.
- If a test also failed before your change, say so. Do not fix it unless the
  person asks.
- Fix the cause and run the check again. After two tries at the same failure,
  stop and tell the person what fails and what you tried.

## Stop

Say "done" only when the build exited with 0 (if there is a build), the tests
you ran passed, and you quote both results in `chat`. Otherwise, report what
passed, what failed, and what you did not run.
