---
name: proof-before-done
description: Use before you tell the person that a fix, feature or task is done, fixed or working. Teaches how to prove it first: run the build and tests, look at the result, and report the real outcome.
---

# proof-before-done

"Done" is a claim. Prove it before you make it. Only the person's view counts,
and they see only `chat`.

## Procedure

1. Find the project's build and test commands. Look in the README,
   `package.json`, `Makefile` or `Cargo.toml`. Example: `npm test`,
   `cargo build && cargo test`, `pytest`.
2. Run the build with `bash`.
3. Run the tests that cover your change with `bash`.
4. Read the last lines of the output. Find the result line and the exit status.
   - Example: `test result: ok. 42 passed; 0 failed` and `exited (0)`.
5. For a UI or a game, also look at it. Save a screenshot to a file with the
   project's own tool, then `read` the image file. This works only when vision
   is on; if `read` says it is not, tell the person you could not look.
6. Tell the person in `chat`. Quote the result line and the exit status.

## Long runs

- If `bash` returns `still running as J3`, the run is not finished. It is not a
  failure either.
- Read more output with `bash`, `job` `"J3"` and an empty `command`.
- Wait until you see `exited (<code>)`. Do not guess the result.

## When a check fails or does not run

- Say so plainly: "The build fails: <error line>." or "I did not run the tests."
- Do not write "done", "fixed" or "works" for something you did not check.
- Fix the cause, then run the check again.
- Never delete, skip or weaken a test to make it pass. Never change an expected
  value only so that it matches wrong output.
- If you cannot fix it, stop. Tell the person what fails and what you tried.

## Stop

You may say "done" only when:

- the build exited with 0 (if the project has a build), and
- the tests you ran passed, and
- you quote both results in `chat`.

Otherwise, report what is true: what passed, what failed, what you did not run.
