---
name: tests-audit
description: Use when the person asks you to audit, clean up or speed up a project's tests. Teaches how to go through them one part at a time, keep each test that catches a real break, and remove or merge the rest without losing a guard.
---

# tests-audit

Every test must earn the time it takes to run and to maintain. A test earns it
by catching a break that matters. Removing a test that does not is a result, as
much as writing a good one. There is no number of tests to reach or to delete.

## Before you start

1. Read the project's own test rules: `AGENTS.md`, the README, a test document.
   They come before this page. Note any time limit for the suite.
2. Run the whole suite once. Write the count, the time and each failure in the
   Ledger. A test that fails now is not yours to delete: report it.
3. `git status` must show no changes in the code and the tests. If it does, ask
   the person before you go on.
4. Plan: one Atlas node for each part of the project, with its code files and
   its test files. One part is one step of the loop. Do not stop after the easy ones.
5. Put this page's handle in `keep` at every `collapse` until the work is done.
   Otherwise the page leaves your context. The handle is the R at the top of the
   `skill` result, or the X marked `personMessage` in the state.

## For one part

1. Read the code first, then its tests. Large files: only the lines you need.
2. Write in the part's Atlas node what the code promises: what the person or
   other code would miss if it broke.
3. For each test, name the break it catches: "fails if a deleted record comes
   back". Look at what it asserts, not at its name. To see which tests share a
   guard, break the code and run all of the part's tests (undo it as in *Prove a
   guard*). Then choose:

| The test | Do |
|---|---|
| catches a real break, and no other test does | keep |
| catches the same break as another test | keep the stronger one; move over any assertion that only the other has |
| repeats the code: asserts that a function calls what it calls, or exact words nobody relies on | remove, or assert the result instead |
| tests something that no longer exists | remove |
| cannot fail: looks for the absence of a text the code can no longer print, or looks before it could be there | repair the assertion if that break can still happen; otherwise remove |
| is good but fails now and then | wait for the event, not for a time; never add a retry. If the code is at fault, leave the test and report the bug |
| is slow | time its steps first; look for one long wait, or cases that could run side by side; remove it only if it earns nothing |

4. Remove helpers, fixtures and mocks that nothing uses any more: `rg` the name.
5. Run the part's test files, then the whole suite unless the person told you
   not to. Then record and commit. Say in the commit which tests went, and which
   test now catches each one's break.

## Before you remove a test

- If it catches a real break, name the test that still catches that break. If
  you cannot, keep it.
- Each real boundary (the database, the network, a terminal, another system)
  keeps at least one test. Another one stays if it catches a break of its own.
- Search the project's documents for its name: one can say why it exists, and
  must be changed with it.
- A test for a bug that happened stays, unless another test catches that bug.
- After a merge, compare the old and the new test (`git show HEAD:<file>`),
  assertion by assertion. None may be lost by accident.
- Not sure: keep it, and list it for the person.

## Prove a guard

Do this when reading does not settle whether a test catches its break, and for
every test you write, merge or change:

1. Break the code on purpose with one small `edit`.
2. Build if the tests run built code. Run the test. It must fail at the assertion
   you expect: a syntax error in your break fails too, and proves nothing. A test
   that hangs instead needs a time limit of its own.
3. Undo the break with `edit`. `git diff` must show no change in that code file.

If the test still passes, first check that the build ran, that the test reaches
the line you broke, and that no second check in the code hides the break. Then
try one other break. If it passes again, strengthen the test, or list it for the
person. Never leave the break in while you do something else, and never
`collapse` before it is undone.

## Never

- Never change product code to make a test simpler. A bug you find: report it.
- Never delete, skip or weaken a test because it fails.
- Never raise the time limit.

## Stop

You are done when every part in the plan is done and no test fails that passed
at the start. Run the whole suite once more. Tell the person in `chat`: tests and
time before and after, what you removed or merged and why, what you were not sure
about, and any bug.
