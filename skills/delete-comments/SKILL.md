---
name: delete-comments
description: Use when the person asks you to remove or audit the code comments of a project or a part of it. Sorts each comment, deletes or moves it, and adds a lint rule so that new ones do not come back.
---

# delete-comments

Go through every comment in the code the person named. If they named none, ask
which part they mean.

## Sort each comment

| Kind | What it is | Do |
|---|---|---|
| Tautology | repeats what the code already shows | delete it |
| Stale | speaks of code or facts that are no longer there | delete it |
| Excuse | explains away a hacky implementation, which then gets copied | delete it, and list the hack |
| Decision Record | an important decision the code does not show | move it to an ADR, leave a pointer |
| Contract | what a field, type or function promises, when its name and type do not say it | keep it, as one line in the form below |

- Read the code under a comment before you sort it. Not sure whether it is a
  Decision Record? Treat it as one.
- A Contract says what holds: a unit, what `-1` or `undefined` means, who calls it,
  what comes back when it fails. Why it is so is a Decision Record. A comment that
  says both becomes both.
- Try the name first: a comment that only repeats the name is a Tautology. A better
  name can replace a Contract, but do not rename now. Add the idea to the Ledger note.
- A comment that says why odd code must stay as it is, such as a bug in a library
  or a limit of the platform, is a Decision Record, not an Excuse. Without it the
  next agent "cleans up" the code and breaks it. Give its pointer a reason:
  `// -> ADR-0007 -- looks odd, must stay: driver bug`.
- Could a type, a test or a lint rule hold the decision instead? Add that
  idea to the Ledger note with the hacks. Do not build the type, test or rule now.
- List a hack: keep one open Ledger `note` for all of them, and add each with
  `append`: the file, the function and what is wrong. Do not fix it now. If the
  project keeps its own list of issues, add it there too.
- ADR: a file `<nnnn>-<name>.md` in the folder the project uses, otherwise
  `docs/adr/`. Write what was decided and why, in the comment's own words.
- Some comments are read by a tool: `eslint-disable`, `@ts-expect-error`,
  `# noqa`, `// SAFETY:`, `#!`, a licence header, doc comments that build the
  public documentation. They are code. Leave them.

## Work in parts

1. Count first: how many comment lines each file has. Tell the person in `chat`
   how many lines you expect to go, and which files hold most of them.
2. Plan one Atlas node for a file or a small folder. One node is one step.
   Put this page's handle in `keep` at every `collapse` until the work is done.
   Otherwise the page leaves your context. The handle is the R at the top of the
   `skill` result, or the X marked `personMessage` in the state.
3. Change comments only. `git diff` must show no change to the code itself.
4. After each part, build and run the tests, then record and commit.

## Pointers: a comment that may stay

A single full-line comment that POINTS at the code a function depends on is
allowed. It has a fixed form, so that the lint rule can tell it from noise:

    // -> <target>
    // -> <target> -- <one short reason>

Examples:

    // -> sim::orbit::trace_steps
    // -> src/cargo.rs TRACTOR_RANGE
    // -> draw_world -- runs first, so the cockpit circle reveals the world
    // -> ADR-0007

- One line, starting with exactly `// ->` (or the language's own comment sign and
  `->`). The target is an identifier, a path, a path and an identifier, or
  `ADR-<nnnn>`. Never a description of the line below it.
- At most one short reason after ` -- `. No other prose.
- `ADR-0007` is the file `0007-*.md` in the ADR folder. A Decision Record that
  moved there leaves this pointer at the code it governs.

## Contracts: the other comment that may stay

One doc-comment line directly above the declaration it speaks of:

    /** Step of the last `^C`; -1 once a line is typed. */
    interruptStep: number;

- One line of at most 120 characters, the comment signs included and the indentation
  not, in the language's own doc-comment form and place. If it
  does not fit, the rest is a Decision Record, or the declaration does too much.
- Only above a declaration: a field, a type, a function, a constant. Never above a
  step inside a function.
- With a pointer too, the pointer comes first and the Contract stays next to the
  declaration.

## The lint rule

Not every comment goes at once, so the rule is a ratchet. Look for one in the
project first and extend it. Otherwise write a small script:

- It counts the full-line comments of each file and compares them with a stored
  number. More than that number fails; fewer lowers it.
- It does not count pointers, Contracts in their form, or comments that a tool
  reads. A Contract that is too long or not above a declaration counts. It checks each
  pointer: the path or the ADR exists, and the identifier's last name
  (`trace_steps`) still appears in code. A stale pointer fails at once.
- It runs with the project's normal test or lint command. A rule that nobody
  runs guards nothing.

Prove it: add a comment, see it fail, take the comment out again.

## Stop

You are done when each named file is sorted, the lint rule passes, the build
works, and no test fails that passed before. Tell the person in `chat`: how many lines went, which
decisions moved to which ADR, the list of hacks, and the decisions a type, a
test or a lint rule could hold.
