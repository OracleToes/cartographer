# ADR 0001 — Scratch feature design decisions

Status: accepted. Absorbs the decision-record comments removed from the
scratch implementation (`src/runtime/scratch.ts`, `spill.ts`, and the
scratch parts of `paths.ts`, `tools.ts`, `cli.ts`, `live-session.ts`,
`state-block.ts`, `jobs.ts`, `carto-extension.ts`, `project-tree.ts`,
`palette.ts`). SPEC.md §2, §5.3, §6.1, §6.4, §8 carries the normative text.

## 1. One deletion mechanism (scratch.ts `walk`)

Scratch folders are removed only through `walk`: no second mechanism exists.
The walk never follows a symlink — every entry is `lstat`ed, directories go
on an explicit stack (no recursion), and everything else, including a symlink
to a directory outside scratch, is unlinked as the link itself, leaving its
target untouched. A missing root is success. The root itself is removed too:
callers point `walk` at the folder that is theirs (`.scratch/carto/`,
`spills/<G>/`); `.scratch/` stays because no caller points at it. Entries
that cannot be removed are recorded in the result and left in place; the
walk continues.

The `{ rmdir }` marker on the stack makes the walk post-order: the marker
sits below the children, so a directory — the root included — is removed
only after everything below it is gone. A symlinked directory is never
pushed because `lstat` says it is not a directory.

## 2. Preparation (paths.ts `prepareScratch`)

Scratch is prepared once per process, in `cli.ts` at startup, never inside
`openLiveSession`, which also runs at every collapse. Creates `.scratch/`
and `.scratch/carto/` with a `.gitignore` of `*` if missing; never removes
anything, never follows a symlink, and never throws — any failure becomes
`{ on: false, reason }` and the session runs without scratch. EEXIST means
someone else made the folder first; a re-`lstat` decides whether it is
usable. The `.gitignore` is written exclusively: an existing one is left
exactly as it is.

## 3. Wipe interaction (cli.ts)

`.brain` is prechecked before scratch is touched: a `.brain` the wipe would
refuse (symlink, file, unreadable) leaves scratch untouched too. The two
removals are independent; the order is not atomic and SPEC says so. Entries
that cannot be removed are left and listed. After a wipe, the fresh session
gets a fresh scratch folder — creation only, no sweep.

## 4. Per-command check and TMPDIR redirect

Before every `bash` command and every command the person starts in the jobs view, `.scratch` and `.scratch/carto/`
must both be real directories. A missing `carto/` is recreated with a plain
non-recursive `mkdir` and its `.gitignore` written with `wx`; a missing
`.scratch` fails the check. Never throws, never follows a symlink.

`TMPDIR`, `TMP` and `TEMP` then point at the agent's scratch folder for that
command only; the Carto process's own environment is untouched. A failed
check leaves the command on the host's own environment — the hook never
throws, which would fail the call.

## 5. Read-only exception (tools.ts)

A write inside the scratch folder goes through even in read only mode. The
check runs on the same absolute resolved path the write will use, so check
and write cannot disagree.

`resolveRealPath` resolves an absolute path component by component,
following symlinks — the real location the write will use. A dangling
symlink fails closed (`undefined`). Once a component does not exist the rest
is appended lexically. An absolute path splits to a leading empty component;
the walk anchors at the root so every candidate below it is absolute, not
cwd-relative.

The scratch folder itself must exist and be a real directory: if the agent
removed it, the exception does not apply, and nothing in the check
recreates it.

Two known races stay open and accepted: the check-then-write gap and the
spill-file gap. `bash` was never gated by read only mode.

## 6. Scratch decision and the state-block line

The host's scratch decision is made once at process start and replaced after
a wipe; the state block reports it and the shell tools consume it. The
holds-check is one directory read that stops at the first entry other than
Carto's own `.gitignore` and `spills/` — no scan, no cap, so the block never
carries a count or a size. A folder that cannot be read — gone, or replaced
by a symlink — holds nothing as far as the state block is concerned, and the
check never throws.

The state-block line: one line when scratch is off, with the reason; one
line with the path when the folder holds anything beyond Carto's own files;
omitted when it is on and empty.

## 7. Clear (paths.ts `clearScratch`, palette.ts)

Clearing the agent's scratch folder is destructive, so it takes a typed word
confirmation, not a default. Clear removes everything in the folder through
the one deletion mechanism, then recreates it empty with its `.gitignore`.
The running session is unaffected: the decision stays on and the same path
is live again. Never throws; entries that cannot be removed are left and
listed, as in a wipe. Scratch off is a no-op with the reason reported.

## 8. Spill writer (spill.ts)

A long `bash` command's full output is kept in `.scratch/carto/spills/<G>/`,
inside the project and outside the `.brain` wall, so `read` reaches the spill
file in both scope modes. There is no fallback location (Decided 12): when the
spill file cannot be created the command fails with pi's own "Failed to preserve
complete shell output", and pi kills the command. Carto's own `bash` does not do
this today: it cuts the output to its end, and the command goes on (ADR 0007
§11).

The override never calls `super.createTempFile` — that would leave an empty
`tmp-XXXX` directory in the OS temp directory. It `lstat`s every level of
the path, creates missing ones non-recursively, then `lstat`s again: a
racing `mkdir` that made a symlink must not pass. Every level must be a real
directory: the agent can replace a level through bash, and an unchecked
writer would create files outside scratch that no removal could ever reach.
Files are created flat with the `wx` flag and mode 0600. EEXIST on `mkdir`
is fine — the following `lstat` decides whether it is the directory this
writer needs.

`toFileError` duplicates the errno mapping locally because pi-durable's own
`toFileError` is not exported; anything unmapped is `unknown`, which pi
reports as-is.

One `SpillExecutionEnv` per conversation (the harness's env factory) carries
the live generation so every spill lands in its own folder. The factory runs
per call and `openLiveSession` reruns at every collapse, so the closure
always holds the current generation.

## 9. Spill removal (spill.ts `removeStaleSpillFolders`)

The scratch plan left spill removal to gate A's A.4/A.6; momo ruled gate A
out of scope (2026-12-10), so this module owns removal: every
`spills/<X>` folder except the live generation's is walked away, at startup
for older generations and at every collapse, since `openLiveSession` reruns
with the new generation. The live generation survives because its folder is
the one kept. Failures are left in place and never thrown; scratch never
blocks a session.

## 10. Tree scan budget (project-tree.ts)

Every entry the walk keeps counts against the budget; skipped `.brain`/`.git`
names and git-ignored entries cost nothing, so a large ignored directory
cannot starve the rest of the tree.