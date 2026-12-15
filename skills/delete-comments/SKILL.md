---
name: delete-comments
description: Audit every code comment in the named codebase or code section — categorise each as Tautology, Excuse, Stale or Decision Record, delete or move accordingly, ban comments with a ratchet lint rule, and estimate how many lines of code the deletion sheds.
---

# delete-comments

Take a look at every code comment in `<my codebase | this section of the code>`.

Categorise each comment as:

- Tautology: simply repeats what is already visible from the code
- Excuse: many comments allow the agent to get away with a hacky implementation, which then gets propagated through the code
- Stale: references code or implementation information that is no longer relevant
- Decision Record: documents an important, non-obvious decision about the code

For each comment, take this action:

- Tautology/Stale: delete the comment
- Excuse: delete the comment and file an issue to fix the hacky implementation
- Decision Record: move it into an ADR

Once this is done:

- Create a lint rule banning comments for `<my codebase | this section of the code>`
- Take a ratchet approach, assuming not all comments will be deleted this PR
- Create a `/delete-comment` skill in this repository so we can repeat this process later
- Estimate for me how many lines of code we'll shed by deleting all comments

## Exception: one-line dependency pointers (momo C482)

A single full-line comment that POINTS at the code a function depends on is
allowed. It lets the code explain its own dependencies, which a delete-comments
pass would otherwise strip. Use a fixed, greppable convention so the ratchet can
tell a pointer apart from noise:

    // -> <target>
    // -> <target> -- <one short reason>

Examples:
    // -> sim::orbit::trace_steps
    // -> src/cargo.rs TRACTOR_RANGE
    // -> draw_world -- runs first, so the cockpit circle reveals the world
    // -> ADR-0007

Rules for a pointer comment:
- One line only, and it must start with the exact marker `// ->`.
- The target is one of `<identifier>`, `<path>`, `<path> <identifier>` or
  `ADR-<nnnn>`. Everything before ` -- ` is the target. Never a description
  or a restatement of the line beneath it.
- At most one short reason may follow, after ` -- `. No other prose.
- `ADR-0007` means the file `docs/adr/0007-*.md` (or the ADR folder the repo
  uses). A Decision Record moved into an ADR leaves `// -> ADR-0007` at the
  code it governs.
- The ratchet lint you write checks each target: the path or ADR file exists,
  and the identifier's last name (`trace_steps`, `TRACTOR_RANGE`) still
  appears in code, not only in pointers. It fails on a stale pointer at once;
  it does not wait for an audit pass.

A pointer is NOT an Excuse and NOT a Tautology — it is a cross-reference, kept by
design. The ratchet excludes `// ->` lines from the count and keeps the ban on
every other full-line comment, so this single exception cannot be used to smuggle
ordinary commentary back in.
