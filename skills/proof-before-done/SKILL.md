---
name: proof-before-done
description: Use before you tell the person that a fix, feature or task is done, fixed or working. Teaches how to prove it first: run the build and tests, look at the result, and report the real outcome.
---

# proof-before-done

"Done" is a claim. Prove it before you make it. The person sees only `chat`.

## Procedure

1. Read the request again where the person wrote it: the message or the plan
   file. Your notes can leave a part out. List each thing it asks for.
2. Find the build and test commands in the request, the README or the project
   files. Use the whole command: `cargo test --lib` does not run the files in
   `tests/`, so it proves nothing about them.
3. Run the build with `bash`.
4. Run the test files for the code you changed.
5. Before you say done, run the full suite once, if that is the project's
   normal test command.
6. Find the result line and the exit status. Example:
   `test result: ok. 42 passed; 0 failed` and `exited (0)`.
7. UI or game: only if the README or scripts name a screenshot command, run it
   and `read` the image file. Otherwise, or if `read` refuses the image, tell
   the person you could not look at it.
8. Tell the person in `chat`. Go through your list: each thing is met, not met,
   or not checked. Quote the result line and the exit status.

## What a result proves

- A result proves only what ran. To say that one test passes, find its name in
  the output.
- A result is about the code and the check as they were when it ran. If you
  changed either one after that, run it again before you quote it. A check that
  now finds 0 may still look for the old value.
- An old note is not a result. "It passes now" in Chat or the Ledger can be
  wrong: run it again.
- When your result differs from the reference picture or the plan, your result
  is wrong until you have found the reason. Do not call it "by design".
- A test that takes its expected value from the code it tests proves only that
  the code agrees with itself. Take the value from the plan or the picture.
- A cause you have not tested is a guess. Say "probably", and what would prove it.

## Long runs

- `still running as J<n>` means the run is not finished, not failed. Do not
  start it again while it runs.
- Do not send a test run through `head` or `tail`. `head` can cut the failure
  off, and `tail` hides the exit status. Long output is cut to its end anyway,
  and a cut result names a file with the full output: search it for `FAILED`.
- Go on with work that does not need the result: the state names the job when
  it exits. Then read it with `bash` and `job` set to that handle.
- When nothing else can go on, call `bash` with `job` and `until: "exit"`: the
  call waits for the end. If it answers `Not waiting`, do other work first, or
  send the same call again if there is none. Do not read the job again and again.
- For a test run, ignore the "may be waiting for input" hint. Do not type into
  it and do not send `^D`.

## When a check fails or does not run

- Say so plainly: "The build fails: <error line>." or "I did not run the tests."
- An old test that fails after your change may be right. Find out what it
  protects before you touch it. Change it only when the request asks for the new
  behaviour, and name the test and the change in `chat`.
- Never delete, skip or weaken a test to make it pass. Never change an expected
  value, or what the code does, only so that a wrong text or output becomes true.
- If a test also failed before your change, say so. Do not fix it unless the
  person asks.
- Fix the cause and run the check again. After two tries at the same failure,
  stop and tell the person what fails and what you tried.

## Stop

Say "done" only when the build exited with 0 (if there is a build), the tests
you ran passed, and you quote both results in `chat`. Otherwise, report what
passed, what failed, and what you did not run.
