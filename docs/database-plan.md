# Brain database refactor: working plan

**Status: draft, not ready for implementation.** This document begins the plan
requested by the person. It records confirmed requirements, source-derived
constraints, and the work needed to establish a complete implementation plan.
It does not authorize application changes or resolve unverified mechanisms by
assigning them to an implementer. Earlier investigation documents
(`database-proposal.md`, `planned-fixes.md`) were deleted after the person's
decisions below superseded their recommendations. `SPEC.md`
remains the specification except where the person's later instructions override
it; this draft is not a specification.

No proposed runtime, schema, deletion protocol, crash protocol, or
physical-byte deletion experiment has been verified as part of this draft. The
existing test suite checks today's code, not this plan.

## 1. Agreed boundaries and intent

These are the person's expressed requirements, not a claim that they have
approved every proposed engineering choice:

- Make deletion real at the application level, using best practices, and make
  recovery safe. Do not claim an erasure guarantee beyond the supported
  storage contract. SSD wear-leveling, external backups, filesystem snapshots and material outside
  Carto's control are not required to be erased.
- The Brain is used by one person and one agent at a time; Brain updates go
  through Carto. Older Carto releases and independent concurrent readers or
  writers need not be supported. Internal connections, interrupted operations,
  and recovery still matter.
- **Do not migrate old `.brain` folders.** Detect an incompatible old version,
  explain that starting will delete the incompatible project `.brain`, and
  ask the person to confirm before doing so. A refusal must leave it intact.
  A reset deletes the directory as a whole, including any diagnostic logs
  inside it; the warning must say so. This explicit old-folder reset is distinct
  from an individual record deletion, which must not scrub diagnostic logs.
- Preserve existing records and interactions for Brains created in the new
  format: IDs, relevant order, marks, pins, archive grace, generation-local
  handles and counters, atomic Brain/archive moves, and recovery. Atlas links
  and attachments are permissive; deleting a target must not cascade links.
- Preserve live ephemeral `!d` / apply-now: remove the item from the model view
  now, but retain its raw Pi generation bytes until collapse removes the old
  generation. Do not trigger a collapse or consume archive grace for this.
- If a deleted tool call has a separately retained output, keep the output
  readable in the archive; do not silently delete it or restore the deleted
  call. Ordinary paired restoration may be refused with an explanation unless
  a safe alternative is established.
- Collapse logging and other diagnostics, including `/copy-session`, are
  available only with `--logging`. Preserve their usefulness as-is when enabled.
  Diagnostic logs and `--logging` diagnostics are exempt from individual
  deletion, validation and related interference; do not scrub them on deletion.
  Ordinary `/copy`, the normal transcript, errors and recovery are not logging.
- Preserve prompt-prefix behavior on collapse, apply-now, ordinary rounds and
  resume for both Strata and llama.cpp. Server cache retention is not under
  Carto's control.
- Standardize and verify the actual Node and SQLite versions on both deployment
  targets: **EndeavourOS Linux x86_64** and **Android 12 aarch64 using Termux**.
  The installed versions are recorded under gate D; the person chose minimum
  versions checked at startup over pinned exact versions: Node ≥ 26.13.1,
  SQLite ≥ 3.54.1.

`SPEC.md` §3.4 says nothing outside collapse removes text, whereas the current
Brain/archive apply-now paths perform immediate logical actions and §4.1
specifies the live-ephemeral exception. The eventual implementation stage must
reconcile the specification with the person's instructions without silently
changing the specified live-ephemeral behavior. No SPEC change is made here.

## 2. Direction under investigation

The proposed direction is **current-row, per-record SQLite storage**, with the
archive in the same Brain database, accessed via the existing Chord SQLite
adapter and Carto-owned SQL; Pi retains its separate live generation store.
This is an engineering recommendation, not a confirmed physical schema or a
claim that Chord tables cannot work. Source inspection found that Chord's table
writes use current-row SQL; an optional outbox can record writes. The earlier
blanket claim that Chord tables inherently retain history was incorrect.

The plan must explicitly define representations for Chat, Ledger, Atlas,
file pins, pinned ephemera, handles/counters, deletion marks, archive and
recovery metadata. JSON may remain appropriate inside an individual row. Order
must be represented deliberately, not inferred universally from timestamps,
rowids or IDs. The design must preserve atomicity where the Brain and archive
are changed together, as well as domain validation and stale-editor checks.

Changing the schema alone will not remove whole-Brain costs: current callers
frequently read and serialize the entire state. The final design must identify
which ordinary reads and writes become record-level and which genuinely need a
whole snapshot.

## 3. Incompatible old folders: replacement, not migration

The confirmed behavior is warning and confirmation before deleting an
incompatible old `.brain` and starting fresh. There is no conversion, preservation
of old data, compatibility layer, or migration of old pending journals. New
format operations still require their own recovery journals.

Constraints for a safe implementation, derived from that decision:

- Identify a known incompatible old format **before opening a session or
  modifying its contents**. The current `brainDatabasePath` calls
  `ensureBrainDirectory`, which creates a directory and may write `.gitignore`;
  current `openBrain` initializes database tables. Neither is a read-only
  compatibility check. The format/version discriminator and a safe inspection
  method are not yet established.
- Explain the affected project path and that the whole directory, including
  Brain, archive, live generations, recovery state and logs, will be deleted.
  Confirmation is for this destructive reset, not just starting an application.
- Refusal, absent confirmation, or an inability to confirm must not delete the
  folder. Unknown, damaged, or newer formats must not be assumed to be a known
  old version; stop and report rather than erase them. Define an interactive
  and a non-interactive path that respects this rule; no silent default approval.
- Validate path ownership and avoid following a `.brain` symlink. Existing
  `wipeProjectBrain` rejects a symlink or non-directory; whether and how it can
  be reused safely is to be established. Close any inspection handles before a
  reset. Failure or interruption during removal must not be mistaken for a
  successful fresh start; define and verify the retry/partial-removal behavior.

These are safety constraints, not a completed discriminator or reset protocol.
The person did not ask for migration or for automatic deletion without consent.

**Decision (person, 2026-12-04): headless refuses and exits.** Faced with a
known incompatible old `.brain`, headless Carto prints the project path and the
same explanation as the TUI, changes nothing, and exits non-zero. There is no
flag that pre-approves the reset; it is confirmed only interactively, in the TUI.

## 4. What must be established before implementation

These are **gates**, not implementation-stage instructions to discover missing
mechanisms. For each, record the chosen design, evidence, failure states and
acceptance checks in this document before treating it as ready.

### A. Deletion lifecycle and completion

Map ownership and lifecycle for each affected item across Brain rows, archive,
Pi generations, projections, journals, internal temporary files and SQLite
sidecars. Distinguish an intentional retained item from a duplicate belonging to
the deleted item, and distinguish diagnostic exports and logs from internal
recovery material. Preserve the explicit live-ephemeral delay above.

Establish a complete protocol for transactional logical removal, checked SQLite
cleanup, retry after interruption and failure reporting. The current Brain asks
for `secure_delete`, but production deletes do not call its test-only
`compact()`; WAL can retain older page images. `wal_checkpoint(TRUNCATE)` can
be blocked, and a successful delete alone does not establish cleanup. A durable
non-content cleanup marker is a candidate, not an established protocol. Never
unlink a live or hot WAL as a shortcut. Account for writes while cleanup is
pending, every relevant connection, disk-full and I/O errors, and the point at
which Carto can truthfully report completion.

Verify with distinctive markers in actual Carto-managed files, including WAL,
recovery state, projections and crash-left files. Establish how the result is
bounded by SQLite, filesystem and platform guarantees; neither a row query nor
a raw-byte scan proves physical erasure on every storage device. Avoid turning
an existing diagnostic log into a deletion-validation target.

**Decision (person, 2026-12-04): a deletion is reported done when the logical
removal commits.** The record is then gone from the Brain, every view and the
model's context. Physical cleanup of Carto's own files (pages, WAL, journals,
snapshots) starts immediately after; a durable, content-free "cleanup pending"
marker is kept until it succeeds, cleanup is retried after a crash or a block,
and Carto shows a notice while cleanup is still pending. A blocked or failed
cleanup never undoes or fails the deletion. "Physically gone" is bounded by
SQLite and filesystem guarantees; SSD wear-leveling and backups stay out of
scope. The live-ephemeral delay is unchanged: its bytes are cleaned when
collapse removes the old generation.

**Status: design drafted from source reading (2026-12-05), revised after
nine independent reviews (the ninth on 2026-12-08). Not implemented and
not exercised. Of the seven questions in A.9, six were answered by the
person on 2026-12-08 and one (question 4) waits for E4. The answers were
written into A.1-A.10 the same day and have had two skeptical reviews
(a first and a delta review of the follow-up commits); the revisions
made in answer to the second are not yet reviewed.**
Claims about today's code and the dependencies cite file and line. Claims
about SQLite behaviour that the installed source cannot show are marked
"SQLite docs" and are listed as experiments in A.8; none of them has been
run.

#### A.1 Inventory

Where deleted content can live, who owns the bytes, and which §5.4 path
reaches it. The paths are abbreviated: `!d` (live ephemeral delete-now),
*ephemeral mark*, *record now* (Brain record apply-now), *archive drop*
(archive apply-now delete) and *collapse* (collapse and archive expiry, with
the record and archive delete marks a collapse applies).

**The Brain database**, `.brain/brain.sqlite` (`paths.ts:47-48`). Carto owns
it through one Chord connection per process (`openBrain`,
`brain-store.ts:251-255`; `cli.ts:132`, reopened only after `close` at
`cli.ts:150-154`). Internal state, reached by every path.

- *Rows.* Today one JSON Brain document and one row per archive item, plus
  counters and two journals (`brain-store.ts:121-133`). In the new format,
  per-record rows and gate B's bookkeeping (B.3). Current-row storage: a
  delete removes or rewrites a row.
- *Freed space inside the file.* Freed cell space, freed b-tree and overflow
  pages, and freelist pages. `openBrain` already sets `secure_delete = ON`
  (`brain-store.ts:255`). With `ON`, SQLite overwrites deleted content with
  zeros, freelist pages included; `FAST` would leave freelist pages (SQLite
  docs, `PRAGMA secure_delete`).
- *WAL*, `brain.sqlite-wal`. Whole page images of every transaction since
  the last reset, including the pages as they were before a delete. Chord
  sets WAL and a 1,000-page auto-checkpoint (`chord/dist/sqlite/node.js:4,
  182-184`). An auto-checkpoint is passive and does not shrink the file, so
  old frames past the point where the WAL restarts stay until overwritten
  (SQLite docs, WAL). Chord's `close()` runs `wal_checkpoint(TRUNCATE)` with
  `exec` and discards its result (`node.js:152-166`). Today's `compact()`
  (checkpoint and `VACUUM`, `brain-store.ts:622-625`) is called only by a
  test (`test/brain-store.test.mjs:152`).
- *SHM*, `brain.sqlite-shm`. The WAL index: frame numbers and page numbers,
  no page content (SQLite docs, WAL file format). Not a content location;
  scanned anyway (A.10).
- *Journals and bookkeeping in the Brain* (B.3). No content: operation
  rows, the collapse journal, Cancel records, the input marker and the
  ephemeral delete marks (`ephemeralDeletes`, `collapse.ts:650`). They do
  hold identity: a deleted item's id stays in operation rows until T2, in
  delete marks and Cancel records until the collapse, and in the input
  marker until M3 (B.3, B.4 f). Content: carry rows until retired, and a
  work edit's new value. Today's `chat_edit_journal` holds the old text in
  `before` (B.1); B.4 c replaces it with ids. A content row is deleted when
  its work is done, and that delete is a deletion here (B.2 rule 6).
- *A deleted call embedded in a kept result.* An archived tool result's
  `ephemeral.model` can hold the assistant message with the call, arguments
  included (§5.3). A pin carries no `model`, only `entity`
  (`records.ts:131-147`); a pinned `read` result's `entity.path` comes from
  the call's arguments. The sweep builds that payload as
  `[callMessage, result]` (`collapse.ts:303`), and keeps the original call
  for it when an edit removed the call (`collapse.ts:260-266`). When the
  call is deleted and the result is kept, the call's arguments are a
  duplicate of the call inside a separate item. The logical transaction of
  the call's deletion rewrites that payload to gate C's representation of a
  kept result, under the `brain` target (A.5). **This depends on gate C**:
  until gate C defines the representation there is no mechanism for this
  copy. The one decided exception is a pinned `read` result's
  `entity.path`, which is kept (§5.3).

**The live generation store**, `.brain/context/<gen>.sqlite` with `-wal` and
`-shm`. Pi-durable owns the contents; Carto opens the one connection
(`live-session.ts:193-195`) and closes it (`closeLiveSession`,
`live-session.ts:1090-1093`; `SqliteStorage.close`, `pi-durable/dist/storage/
sqlite/storage.js:435-448`). Read-only connections are opened by the sweep
(`collapse.ts:213`, closed at `:322`) and by collapse recovery's check
(`collapse.ts:148`, closed at `:153`). A collapse also opens the new
destination store writable and closes it at once (`collapse.ts:746-747`),
and B.4 e step 8 opens it as the next live store. Gate B adds three more:
B.5 step 3's read-only look at the live store, the read of `pi.system` in
step 5's repair, and B.4 g step 2's creation of a first store.
Append-only: entries, `pi.system` heads, edits, inbox and document
revisions. Reached by `!d` and record now
(the copies are listed in B.4 a's decision), and removed whole by collapse
(B.4 e step 7). Carto never deletes rows from it to erase. It already has
`secure_delete = ON` (`live-session.ts:194`); nothing here relies on that.

**Head revision files**, `<gen>.head.<rev>.md` and `.json` (B.3; today
`<gen>.projection.md` and `.json`, `projection-files.ts:73-80`). Derived
duplicates, owned by Carto. The Markdown holds the head text. Today's
sidecar holds each head ephemeral item with its text (`ephemeralItems`,
`projection-files.ts:94-95`; `projection.ts:198`) and a SHA-256 of each
part's text (`projection-files.ts:20-22, 90`). A replaced revision is removed
after T1 (B.4 a step 5); the rest go with their generation.

**Temporary and crash-left files.**

- `.tmp-<pid>` snapshot temps (`projection-files.ts:85-100`). Today a stop
  between write and rename leaves them. B.3 writes final names exclusively,
  and B.5 step 5 deletes any `.tmp-*`.
- Prepared revision files of a failed T1, and the destination files of a
  `reserved` or `rolled-back` collapse (B.4, B.4 e). Unnamed; B deletes them.
- SQLite's own temporary files: sorts, statement journals and `VACUUM`'s
  copy. They hold live content at the time. The unix VFS unlinks them as soon
  as they are opened, so a crash leaves only freed blocks (SQLite docs,
  temporary files). Whether they exist depends on `temp_store` and on
  compile options (A.8).
- **Bash output spill files**, `$TMPDIR/tmp-<random>/pi-output-<uuid>.log`.
  Carto registers pi-durable's bash tool (`carto-extension.ts:17, 398`).
  When a command's output is long, the tool writes all of it to such a file
  (`pi-durable/dist/env/node.js:735-741`; the directory comes from
  `mkdtemp(join(tmpdir(), …))`, `:1166-1190`) and stores the path in the
  result as `fullOutputPath` (`tools/bash.js:19, 86`). It also shows the
  path in a diagnostic, "Full output: <path>" (`bash.js:69-70`), which the
  live store keeps. Nothing in Carto or pi-durable reads the file back, and
  nothing deletes it. It belongs to the result by identity (the path in
  its details), so deleting the result would leave its full output on disk
  indefinitely. **Decided (question 6 (c), 2026-12-08):** Carto redirects
  only these files into the agent's scratch space,
  `.scratch/spill/<G>/` if the person's scratch decision keeps that
  folder (amendment of 2026-12-08: not under `.brain`, because `read`
  cannot open anything under `.brain`, SPEC §6.2, and the bash result
  gives the agent the spill path). G is the live generation. Carto
  removes the folder with G (A.4) and at startup (A.6). The
  redirect is a subclass of `NodeExecutionEnv` that overrides
  `createTempFile`; `live-session.ts:254` constructs the environment as
  `new NodeExecutionEnv({ cwd: root })`. Correction to the first draft of
  question 6: `createTempFile` does not put the file directly in the OS
  temp directory. It calls `createTempDir("tmp-")`, which is
  `mkdtemp(join(tmpdir(), "tmp-"))` (`env/node.js:1166-1172`), and
  writes `pi-output-<uuid>.log` inside that fresh `tmp-XXXX` directory
  (`:1178-1190`; the spill calls it at `:737`). So the override must not
  call `super.createTempFile`: that would make the `tmp-XXXX` directory in
  the OS temp directory and leave it behind, empty, with the file moved
  out. The override makes `spill/<G>/` itself and writes
  `<prefix><uuid><suffix>` directly in it, with no `tmp-XXXX` directory
  of its own: the uuid already makes the name unique, and the extra level
  would add a directory to every removal. The removal of `spill/<G>/` is
  still recursive, so a directory inside it would go too. Nothing in
  `src/` calls `createTempDir` or `createTempFile`; pi-durable's codemode
  also calls `createTempDir` (`codemode/codemode.js:400`), but Carto
  registers only the bash tool (`carto-extension.ts:17, 398`), so that
  path is not reached.
- The editor temp, `carto-edit-*/message.md` in the OS temp directory
  (`compose.ts:118-140`). It holds the text being composed or edited, which
  can be a record later deleted. It is removed in a `finally`; a `SIGKILL` or
  power loss while the editor is open leaves it where no startup step
  looks. **Decided (question 3 (b), 2026-12-08):** it moves to
  `.brain/tmp/`, which startup empties (A.6), so a crash-left one is found
  and removed at the next start, and with it any swap file the editor
  wrote beside it. `compose.ts` today builds the path from `tmpdir()`;
  the directory becomes an argument.

**An export handed to the person (not Carto's to clean).** The `/copy`
fallback file (`clipboard.ts:95-98`), written because the person asked to
copy and the clipboard failed. Carto shows its path; from then on it is
theirs, like the clipboard.

**Files Carto writes on its own and leaves.** The edit-recovery draft,
written when an edit fails, with the new text: of a record
(`app.ts:2443-2446`), an archived item (`archive-draft.txt`,
`:2486-2488`), a pin (`pin.txt` or `pin.json`, `:2536-2538`) or a live
context item (`work.txt` or `work.json`, `:2573-2575`). The scratch copy
(`editScratch`, `app.ts:2639-2645`), which the person can ask for, but which
Carto also opens silently in place of an edit it cannot make
(`app.ts:2393-2395, 2404, 2463, 2518-2520, 2546-2551`), with a record's or
an item's text. It opens in the person's editor, and Carto then says
"Scratch copy saved at <path>; the original is unchanged"
(`app.ts:2646-2647`), so the person may have written into it. Today
neither file is ever deleted; the status line shows each path.
**Decided (question 5, 2026-12-08), each kind on its own:**

- *Edit-recovery drafts are the person's.* Never cleaned, like the `/copy`
  fallback, each in its own `carto-edit-recovery-*` directory under the OS
  temp directory, outside `.brain/tmp/`, so startup's sweep cannot reach
  them. A deleted record's text can stay in one for good: an explicit
  exception to "a deletion is cleaned up", listed in A.7.
- *Scratch copies are deleted when the editor exits, if the person left
  them unchanged.* After the editor returns, Carto reads the file and
  compares it with the text it wrote; equal, it removes the file and its
  `carto-scratch-*` directory. A changed copy is the person's: it stays,
  and the status line says so (it already shows the path,
  `app.ts:2646-2647`). It also stays outside `.brain/tmp/`. A crash with
  the editor open leaves an unchanged copy (A.7).

**Diagnostic logs (exempt).** `.brain/collapse-log.jsonl`
(`collapse-log.ts:59, 124`), which holds context dumps, and `/copy-session`
output. Per §1 and §5.5 they are never scrubbed by a deletion and never a
validation target. The exemption assumes gate F. Today `appendCollapseLog`
runs on every collapse, `--logging` or not (`live-session.ts:1258`), so
until gate F lands the log copies context at every collapse. Also exempt:
pi-tui's write log. With `PI_TUI_WRITE_LOG` set, pi-tui appends every byte
it writes to the terminal, rendered context included, to the file the
variable names, or to `tui-<time>-<pid>.log` inside it if it names a
directory (`pi-tui/dist/terminal.js:101-110, 437-440`). It is a
diagnostic the person turns on; Carto neither sets nor cleans it.

**No content.** `.brain/.gitignore` (`paths.ts:20-45`),
`.brain/settings.json` (`workspace.ts:78-89`), `~/.carto/config.json`
(`config.ts:167`), and the content-free bookkeeping above.

**A duplicate or a separate item.** Decided by identity, never by text
(B.2 rule 5). A copy belongs to the deleted item when it carries the item's
identity:

- the item's own id: its record, its pin (a pin has the item's id, so
  delete-now removes it, B.4 b), its released head entry, its marks;
- an entry naming it: a `carto.user` entry's `chatRecordId`, an agent Chat
  call part by call id, a `carto.restored` entry's archive id;
- a carry row bound to it, a work edit's value for it;
- an archive row whose restore payload holds a deleted agent Chat call
  (B.4 a), deleted with the record;
- a deleted call embedded in a kept result's payload (above): rewritten,
  not deleted, because the result is a separate item (gate C);
- a head revision or sidecar that rendered it, and the live store's history.

Separate items are kept: another record with equal text, an archive row with
its own id, gate C's retained output of a deleted call (with its path, per
§5.3), and every export above.

#### A.2 Rules every deletion follows

1. **Done at the logical commit; cleanup after it.** The deletion is
   reported at the Brain commit that removes the item: T1 for apply-now
   (B.4 a, b), the archive drop's own commit, or a collapse's T-commit. That
   same transaction inserts the cleanup-pending marker's targets (A.3).
   Cleanup starts only after that commit has returned, never runs inside a
   transaction, and never changes logical state: no outcome of cleanup
   restores, fails or delays an item, a journal or a generation.
2. **Copies are reached by identity.** Duplicates (A.1) that are Brain rows
   are removed in the logical transaction. Duplicates in files or in the
   live store are named as targets. Separate items are not touched.
3. **SQLite overwrites; Carto unlinks only whole discarded files.** Inside a
   database that stays, deleted bytes go through `secure_delete` and a
   TRUNCATE checkpoint. Carto never edits, truncates or unlinks such a
   database's files. Carto unlinks only files that a committed Brain decision
   discarded whole: a replaced head revision, an ended generation, and
   leftovers that nothing names.
4. **Never unlink a WAL a database still uses.** Carto never unlinks the
   Brain's WAL, the live store's WAL, or the WAL of a store kept as unnamed
   (B.2 rule 2). A discarded generation's WAL is unlinked only after the
   commit that discarded it has returned and every Carto connection to that
   store is closed, in the order of A.4.
5. **A marker names places, never content.** It names the Brain, a
   generation id or a revision id. It never holds a record id, an item or
   archive id, a path, a hash or text: it outlives the item and must not
   identify it.
6. **Open-time settings are read back.** Every writable store connection,
   the Brain's and each generation store's, sets `synchronous = FULL`
   (gate B's decision: FULL on every Carto-managed database) and keeps
   `journal_mode = WAL`; the Brain also sets `secure_delete = ON`. Each is
   read back with `get`. Chord opens with `synchronous = NORMAL`
   (`node.js:183`), so the store helper (A.4) sets FULL itself. Chord sets
   WAL with `exec` and discards the reply (`node.js:182`); SQLite answers
   with the mode actually in force, and a file system that cannot do WAL
   keeps the old one (SQLite docs, `PRAGMA journal_mode`). If
   `secure_delete` or `synchronous` reads back wrong, Carto refuses to open
   the store (the Brain before reading it) and names the setting, as gate D
   refuses a SQLite below its minimum: no file system causes that, only a
   SQLite Carto cannot rely on. What happens when a store cannot use WAL is
   question 4. The same `synchronous` and `journal_mode` readbacks run on
   every writable open of a generation store, through the helper of A.4,
   so a store never runs in rollback-journal mode or below FULL unnoticed.
   `temp_store` stays at its default. SQLite unlinks its temporary files
   as soon as it opens them (SQLite docs, temporary files; E3), so they
   leave only freed blocks, which A.7 puts out of scope anyway. Keeping
   them in memory would cost memory on Termux and buy nothing.
7. **Carto's own content temp files live in `.brain/tmp/`** (question 3
   (b), 2026-12-08): the editor temp. The bash spill files are not in it:
   question 6 (c) puts them in the scratch space,
   `.scratch/spill/<G>/` (provisional, A.1). Today the editor temp is in
   the OS temp directory (`compose.ts:118`), where a crash-left one is
   never found. Startup empties `.brain/tmp/` (A.6) and removes the
   spill folders of other generations. Exports (A.1), edit-recovery
   drafts and scratch
   copies stay where they are, outside it (question 5), so the sweep
   cannot delete what has become the person's.
8. **A cleanup failure is reported, never fatal.** It keeps the marker and
   the notice. It does not fail the operation, refuse to open, or block
   other writes. Rule 6 is a configuration check, not a cleanup failure.
9. **Diagnostics are exempt.** Cleanup never reads, rewrites or deletes
   `collapse-log.jsonl`, `/copy-session` output or pi-tui's write log.
10. **No `VACUUM`.** Under `secure_delete = ON` it adds nothing to erasure.
    It rewrites the whole database through the WAL and needs free space up
    to the database's size (SQLite docs, `VACUUM`), which would put
    disk-full on the cleanup path. `auto_vacuum` stays off: zeroed freelist
    pages stay in the file. Today's `compact()` is dropped, with its test
    (`test/brain-store.test.mjs:152`): it runs `exec("VACUUM")`
    (`brain-store.ts:624`), which the Brain's allowlist refuses.

#### A.3 Durable state

The **cleanup-pending marker** is a table in the Brain (logical shape; the
physical schema is gate E). One row per target:

- `kind`: `brain`, `revision` or `generation`;
- `generation`: the generation id, for `revision` and `generation`;
- `revision`: the revision id (an `op_id` or a destination id, B.3), for
  `revision`;
- `epoch`: a random 128-bit token, replaced by every transaction that adds
  work to the target;
- `deletion`: set when the work includes an explicit deletion, as opposed
  to routine cleanup. Read only by the notice (A.5): a row with
  `deletion` unset can never raise the pending notice.

The row is unique on (`kind`, `generation`, `revision`). Writing a target
is an upsert that sets a new `epoch` and ORs `deletion`.

**`deletion`** is set by an apply-now delete; by a delete mark of a record,
an ephemeral item or an archive item, whoever placed it (the person or the
agent's `mark` tool, `tools.ts:495-501`), at the T-commit that applies it;
by an archive drop. It is **not** set by archive-now, a collapse's removal
of its source on its own, carry retires, the delete of a journal row, an
edit of a record (question 2, 2026-12-08), or archive expiry (question 1
(ii), 2026-12-08). The last two are decided, not left over. Expiry deletes
without anyone asking, so it is routine: its rows show a notice only
when blocked or failed (A.5). An expiry that happens in a collapse which
also applies a delete mark does not change this for the expiry: the rows
carry `deletion` because of the mark, the notice shows for the mark, and
the expired bytes ride along with it; nothing tells the two apart. A
collapse that applies expiry and no mark sets `deletion` on neither row.

An edit of a record writes one row: `kind = brain`, `deletion` unset,
no `generation` and no `revision` row. It is written in the edit's own
Brain transaction (rule 1 of A.2), and so carries no id, path or text. It
is the same row shape a carry retire writes. The old text stays in the
live store and in the head revision until the next collapse, as SPEC §5.6
requires: an edit does not rewrite the head (`rewriteHeadSnapshot` is
called only by apply-now and marks, `live-session.ts:834`), and Carto
never edits the live store.

At a collapse's T-commit that applies any delete mark (record, ephemeral
item or archive item), `deletion` is set on both rows the collapse writes:
the `brain` row, for the Brain content that left, and the source's
`generation` row, for the generation's copies until step 7 removes them.
One rule for every mark, so the notice errs towards showing. A collapse
that applies none sets it on neither.

**No content.** The row holds no text, path, hash, record or item id, or
error text. It is not free of all information. A generation id is
`gen-<UTC time>Z-<6 hex digits>` (`collapse.ts:70-73`), so a row tells when
its generation began, and a row's existence says something was removed
since. A revision id is a random `op_id` or a destination id (B.3). `epoch`
is random and does not count deletions. Attempt counts and the last error
code are kept in memory only. The standard is the decision's
"content-free": no content. Deleted items' ids remain in other bookkeeping
until T2 or the collapse (A.1); the marker adds none.

**Written** in the transaction of the logical removal (A.5 lists the targets
per path). Two leftovers are also written, each in a Brain commit of its
own, because no deletion names them:

- prepared revision files that a plain failure (below) could not delete
  get a `revision` target;
- destination files that a collapse rollback could not delete get a
  `generation` target (A.6).

**An unclear commit.** A `COMMIT` that throws may still have committed. If
the WAL sync fails after the commit frame was written, the connection's
in-memory WAL index says "not committed", but WAL recovery after a crash can
still replay the commit (SQLite docs, WAL; E9). A re-read on the same
connection therefore settles nothing. One rule covers every commit on the
Brain's connection. For example: T1, T-commit, `beginCollapse`
(`collapse.ts:730`), a re-run's new-destination commit, B.4 g's generation
record, Cancel records and input-marker writes, pins, marks, edits, the
archive drop, the agent's `chat` and `mark` writes (`tools.ts:336-522`),
T2, carry retires, the rollback commit of B.4 e's recovery, the
leftover-row commits above and startup's (A.6), and a pass's clearing
commit. The rule is for the Brain only. Generation stores are written by
pi-durable, which latches its own storage failures (`session/session.js`,
`#call`); their wrappers (A.4) classify nothing.

- **Where it is decided.** The Brain opens through A.4's store helper,
  whose handle is `gate(Base)`: a mixin over an injectable base class.
  In production `Base` is `DatabaseSync`; a test passes a fault-injecting
  subclass of it, so an injected fault reaches the gate from below, as a
  real one does (checks 18, 19 and 28). Every statement Chord runs reaches
  the gate, including the ones a transaction's callback runs through
  Chord's transaction handle, which calls the `DatabaseSync` directly
  (`node.js:108-118, 137`). While the gate is armed it classifies a
  failure synchronously, inside the failing call:
  - `exec("COMMIT")` throws: **unclear**, unless the error is on the
    write-failure list below.
  - `exec("ROLLBACK")` throws and a transaction is still open
    (`isTransaction`): nothing committed, but the connection's state is
    unknown. **Not saved, connection lost.** If no transaction is open,
    SQLite had already rolled back by itself, as it may after
    `SQLITE_FULL` or an I/O error (SQLite docs, result codes), and
    nothing more happens.
  - Any other throw, from the callback or from `BEGIN`, is a **plain
    failure**: nothing committed, and the connection is fine.

  Whichever of the first two cases occurs first fires the gate, and its
  kind (`unclear` or `notSaved`) is final.
- **Every commit passes the gate.** Brain code commits only through
  Chord's `transaction()`, whose `COMMIT` goes through `exec`. The gate
  refuses `END`, `SAVEPOINT` and `RELEASE` in `exec`, every
  transaction-control statement (`BEGIN`, `COMMIT`, `END`, `ROLLBACK`,
  `SAVEPOINT`, `RELEASE`) in `prepare`, which Chord's `run`, `get` and
  `all` use, and any `exec` text that is not exactly one statement (the
  one-statement rule below), except Chord's three exact strings, `BEGIN
  IMMEDIATE`, `COMMIT` and `ROLLBACK`. It sees every statement, a
  transaction callback's included. The gate cannot tell Chord's own
  `COMMIT` from a callback's, so a callback gets no `exec`: the
  wrapper's `transaction(callback)` hands it a handle with `run`,
  `runCounted`, `get` and `all`, and an `exec` that always throws. Chord's
  own `BEGIN IMMEDIATE`, `COMMIT` and `ROLLBACK` never pass through that
  handle. `brain-store.ts` uses `tx.run` and `tx.get` and no `tx.exec`
  today (`brain-store.ts:496, 585, 606`; a grep that stage 2 repeats).
  The throwing `exec` is the Brain variant's alone (see Scope). A
  statement that carries a second
  statement is refused in `prepare` by the same rule; whether `node:sqlite`
  ignores or rejects such a tail is not verified (E8), and either is
  harmless. A write outside a transaction commits by itself, with no
  `COMMIT` for the gate to see, so the wrapper enforces an exact
  allowlist on the text of every top-level call. The API name cannot
  decide it: `node:sqlite`'s `StatementSync` has no read-only accessor,
  `get("DELETE … RETURNING")` and `all("WITH … INSERT …")` are
  autocommit writes, and `exec` accepts any `PRAGMA`, including the
  writing `user_version = …` and `journal_mode = …`.
  - *When it is armed.* The helper builds the handle as `new
    (gate(Base))(path, …)`. The gate starts disarmed: it passes every
    statement straight to `Base` and classifies nothing. The helper runs
    its own open statements through it (WAL, `synchronous`,
    `secure_delete`, busy timeout, auto-checkpoint and the readbacks of
    A.2 rule 6), arms it, and only then builds the wrapper around it.
    The allowlist lives in the wrapper, so it is in force from the
    wrapper's first call, with no unarmed moment and no equality list.
    `openBrain` then runs everything else it needs in one `transaction()`
    before any operation: its DDL and `INSERT OR IGNORE`
    (`brain-store.ts:255-261`; the `secure_delete` pragma there is the
    helper's now), each as one `tx.run`, and, in the new format, gate E's
    marker table, the per-record schema and every migration, including a
    `user_version` write. Migrations are Carto's own statements, each one
    `tx.run`, inside that one transaction. Chord's
    `applySqliteMigrations` is not used for the Brain: it calls
    `transaction.exec` (`migrations.js:12, 28`), which throws here, and
    opens a `database.transaction` of its own, which would queue behind
    the outer one and never settle. The gate sees that commit. If it
    fails plainly, the open fails, `openBrain` closes the native handle
    before it rejects, and nothing was decided. If the failure is an
    unclear commit, the gate fires, `openBrain` rejects with a
    `BrainUnusableError` carrying the kind, and no handle is returned;
    `cli.ts` (`cli.ts:132`) has no host subscribed yet, so it prints that
    the outcome is unknown and exits non-zero, and the next open's
    idempotent DDL settles it. The replay below applies only to a gate
    that fires after the open has returned.
  - *Scope.* The Brain's variant only. A generation store's wrapper (A.4)
    has no allowlist, no gate and no throwing `exec`: its `transaction()`
    hands the callback a normal handle with a working `exec`. That is
    needed: pi-durable's `SqliteStorage.open` (`storage.js:72`) runs
    Chord's `applySqliteMigrations`, which calls `transaction.exec` with
    multi-line `CREATE TABLE … STRICT` text (`migrations.js:12, 28`).
    Carto's own statements on a generation store, `PRAGMA secure_delete =
    ON` (`live-session.ts:194`) and `PRAGMA quick_check` on a read-only
    open (`collapse.ts:150`), pass as today.
  - *Where.* In the wrapper, on every top-level call of `exec`, `run`,
    `runCounted`, `get` and `all`, by the text of that call. Chord caches
    prepared statements, and a statement first prepared inside a
    transaction is not prepared again, but every call still arrives with
    its text, so the check is on the call, never on `prepare`. A
    top-level call waits in Chord's queue until no transaction is open.
  - *Allowed* at the top level: a statement whose first keyword is
    `SELECT`; exactly `PRAGMA wal_checkpoint(TRUNCATE)`; and `PRAGMA
    busy_timeout = <integer>`. Everything else is refused with a plain
    error, including `WITH`, `INSERT`, `UPDATE`, `DELETE`, `REPLACE`,
    `CREATE`, `DROP`, `ALTER`, every other `PRAGMA`, `ATTACH`, `END
    TRANSACTION`, and all transaction control. A read that Carto writes
    with a leading `WITH` is rewritten as a `SELECT` over a subquery.
  - *Normalised* before matching, by a hand-written scanner that follows
    SQLite's tokenizer, not a regular expression, whose `.` and `\s`
    stop at characters SQLite does not. Whitespace is space, `\t`, `\n`,
    `\f` and `\r` only. A `--` comment runs to the next `\n` only, never
    to `\r`, `\v`, U+2028 or U+2029, or to the end of the text. A `/*`
    comment runs to the first `*/`; an unterminated one refuses the call.
    Any other character before the first keyword, `\v` and U+2028
    included, leaves the keyword unrecognised: refused. A text with
    U+0000 is refused. So `-- x\rSELECT 1\nDELETE FROM t` is a comment
    and a `DELETE`, and refused. Then the keyword is compared without
    case; exactly one statement is allowed, so after one trailing `;` and
    trailing whitespace or comments, any other `;` refuses the call, even
    inside a string literal or a comment (conservative on purpose). A
    multi-statement `exec("…; COMMIT")` is therefore refused whole.
  - *A second layer, not a proof.* This draft does not claim that a
    `SELECT` cannot write. An application function can; Carto registers
    none (a grep stage 2 repeats). The `pragma_*` table-valued functions
    are another way to reach a pragma from a `SELECT`; whether any writes
    is not verified here, so a `SELECT` text that contains `pragma_` in
    any case is refused (Carto uses none today, by grep). The evidence is
    check 30's differential test, which runs every accepted text against
    a scratch database. The first layer remains that every commit goes
    through `transaction()`.
- **The write-failure exception.** In WAL mode most pages reach the WAL
  only at `COMMIT`, unless the page cache spills earlier, so a full disk
  mostly shows up at `COMMIT`. SQLite writes a transaction's frames with
  the commit frame last, and syncs only after (SQLite docs, WAL). WAL
  recovery replays a commit only through a commit frame whose salts and
  checksum match (SQLite docs, WAL file format), so a `COMMIT` that failed
  while *writing* frames left nothing recovery will replay. The list is
  two extended result codes, read from the error's `errcode`:
  `SQLITE_FULL` and `SQLITE_IOERR_WRITE`. A `COMMIT` that throws one of
  them is a plain failure. Every other code, such as `SQLITE_IOERR_FSYNC`,
  stays unclear. Codes never make an unclear case clear except through
  this list. Two conditions: SQLite must write nothing after the commit
  frame, which holds while the device reports powersafe overwrite
  (otherwise a sync pads the last sector with copies of the commit frame;
  SQLite docs, `SQLITE_POWERSAFE_OVERWRITE`); and E8 and E9 must confirm
  both codes on both targets. Until they do, the list is empty, and a
  full disk at `COMMIT` is unclear.
- **The gate fires.** On an unclear `COMMIT` or a lost connection, the
  gate closes its native handle at once, before it rethrows. Chord's queue
  releases its barrier in a `finally` and starts the next queued
  operation before any caller sees the rejection (`node.js:38-46`). A
  queued transaction starts with `exec("BEGIN IMMEDIATE")` (`node.js:132`),
  so the gate's flag (below) alone stops it before its callback runs, and
  a top-level write is refused by the allowlist anyway. The close is for
  reads and for the unknown state: Chord caches prepared statements, and a
  queued top-level `get` or `all` of a `SELECT` cached earlier never
  passes through `prepare`, so a flag cannot stop it from reading a
  connection whose state after an unclear or lost commit is unknown. On a
  closed handle every later statement throws, queued or cached. SQLite
  rolls back the open transaction at the close, and, as the last
  connection, may checkpoint the WAL as it closes (SQLite docs, WAL);
  whether that keeps or drops an unclear commit's frames is part of E9.
  Either way the next start reads one durable answer. The gate sets its
  own `gated` flag before it closes, and its `exec` and `prepare` check
  the flag first. If the native `close()` throws, the gate catches that
  error, still schedules the hook, and still rethrows the original error;
  the flag keeps every later `exec` and `prepare` throwing, and only a
  cached read would get through, which is why the close, not the flag,
  is the first layer.
- **The gated state.** From then on the gate passes every call straight
  to the closed handle, which throws, and classifies nothing: Chord's own
  `ROLLBACK` after the failed `COMMIT` throws on the closed handle
  (`node.js:142-148`), and `isTransaction` would throw too, so neither may
  re-classify. The gate schedules the wrapper's `onUnusable(kind)` hook
  with `queueMicrotask`, exactly once, so it never runs on Chord's stack;
  a handler's error is caught and written to stderr, never thrown into
  SQLite's call. A handler that subscribes after the gate fired is
  called at once, in its own microtask, with the kind (replay). That
  matters for the start-up commits that run after `openBrain` has
  returned and before a host can subscribe: B.5's recovery and A.6's
  leftover-row commits, which today run inside the session open
  (`reconcileGenerations`, `collapse.ts:173-175`, called at
  `live-session.ts:162`). A gate there would otherwise never reach the
  host, and under the exit-at-once decision (question 7 (a)) the process
  would hang. A gate inside
  `openBrain`'s own startup transaction has no handle to replay on; it
  rejects the open (above).
- **What callers see.** Chord rejects the triggering transaction with an
  `AggregateError` of two errors: the `COMMIT` error (or, for `notSaved`,
  the callback's error) and the `ROLLBACK` error from the closed handle
  (`node.js:142-148`). Operations already queued in Chord fail at `BEGIN
  IMMEDIATE` (`node.js:132`) or at their first statement. Callers never
  see those shapes: the wrapper converts every rejection that settles
  after the gate fired into a `BrainUnusableError` carrying the kind,
  with the original as its `cause`, and rejects every later call up
  front with the same error. "Settles after the gate fired" means: the
  rejection passes through the wrapper after the gate's flag is set, so
  the wrapper's conversion time decides, not the time the error was
  thrown. A plain failure that settles after that is converted too; that
  only makes its caller do less. Its prepared files are then not deleted
  by the caller; they stay until the next start's orphan rule: B.5 step 5
  for revisions, and for a collapse destination B.5 step 4, which reads
  the `reserved` journal. Chord can also reject with an `AggregateError`
  of the callback's error and the `ROLLBACK` error, so the original
  error's code is not at the top. The wrapper unwraps a plain failure
  to the first error of that `AggregateError` (the callback's or the
  `COMMIT`'s) before it hands it on, so A.4's blocked-or-failed
  decision by code (`SQLITE_BUSY`, for the clearing commit) reads the
  original code.
- **What callers do.** Every caller of a Brain call tests for
  `BrainUnusableError` before any failure handling, and on it does
  nothing more: no file deletion, no marker row, no journal change, no
  retry, no timer. T1 keeps `R1`, which the unclear `COMMIT` may have
  named; T-commit and a collapse's rollback leave every file; a pass stops
  and does not re-arm its timer; a leftover-row commit writes nothing.
  The plain-failure rule below applies only to other errors. As a
  backstop, the file helper refuses every removal of a cleanup target and
  every write of a Brain-state file (A.4) made under a gated Brain's
  **epoch token**. The token belongs to one Brain handle: every Brain
  operation, pass and caller takes it from the handle it started on, and
  passes it to the file helper, which requires it as an argument, with no
  default: a call without one is a type error and refused at run time. The
  helper's latch for that token is set when the gate fires and when the
  handle closes, clean close or reset, so a stale caller that still holds
  the old token after a reset is refused too. A reopened Brain, even in
  the same process, has a fresh token and a fresh latch, so its orphan
  deletion and passes work (check 18). The test seam that switches the
  backstop off is not a flag in `src/`: the helper takes its latch check
  as an injected function, production binds the real one, and only
  a test builds the helper with one that always allows. A source test, as
  check 27's, fails if the seam's name appears under `src/`. That is a
  name match, not proof that production cannot disable the backstop. A
  process-wide latch would
  stop all cleanup for the rest of the
  process and strand rows; a latch the helper reads as "the current
  Brain's" would let a stale caller, still holding the old handle, through
  after a reopen, which the caller's own token does not. The files
  the allowlisted modules write (A.4) are outside the backstop. So a
  caller that misses the test still deletes nothing.
- **The next start** decides from durable state by B.5's ordinary rules:
  the orphan rule for prepared revision files (B.5 step 5), the collapse
  journal for T-commit (B.5 step 4), and the marker rows the recovered
  Brain holds. It makes no report of its own about the operation.
- **How often.** Only when a `COMMIT` fails after its frames may have
  reached the disk, which takes a failing device or `fsync`, and, until
  E8 and E9 confirm the write-failure list, a full disk at `COMMIT`. A
  full phone makes that last case far from rare.
- **What the hosts do: exit at once** (question 7 (a), answered
  2026-12-08). The hosts must meet H1, H3 and X1–X3 below, each checked
  by check 29. They are design requirements; the wiring is §6 stage 2's,
  and the gaps named are today's code, cited only to show what is not
  met yet. H2 and S1–S6 belong to options (b) and (c), which were
  rejected; they stay below as the record, marked, and are not required.
  - *Required (H1 and H3 are common to every option).*
    - **H1.** The hook acts by itself, not through an input loop or an
      await that may never settle. Gap: headless reads input in a
      `for await` whose body can be suspended in `exclusive(...)`, and
      whose `finally` awaits `queue` (`headless.ts:449-476`).
    - **H3.** Nothing more is written to the Brain, and Carto's own code
      removes no cleanup target and writes no Brain-state file (the
      core's backstop above; the allowlisted writers of A.4 are outside
      it).
  - *Rejected, not required: H2 belonged to (b) and (c) only.* Under
    (a) the hook's microtask queues before the callers' rejections
    settle and exits first, so no rejection is ever handled or
    unhandled.
    - **H2.** After the gate, no host entry point produces an unhandled
      rejection. Gap: navigation and palette calls are fired with `void`
      and no `.catch` (`app.ts:501-502, 749, 800-802, 828-829, 3096,
      3181-3287, 3343, 3434`), and neither `src/` nor pi-tui installs an
      `unhandledRejection` handler.
  - *Required: the immediate exit (question 7 (a), answered).*
    - **X1.** The hook, inside its microtask and with no `await`, does
      the following steps in order. Each step runs in its own `try` and
      `catch` with an empty catch body (it writes nothing, since stderr
      may be what failed), so a throw in one step, the unverified
      terminal restore or a broken stderr included, never skips a later
      step: the in-flight text, the agent's
      bash children and the editor's emergency save depend on them. A
      `finally` calls `process.exit` with a non-zero status as the last
      resort, since the core catches a throwing handler and without it
      Carto would live on gated with none of S:
      1. restores the terminal;
      2. writes the message to stderr, then the text of every operation
         in flight (each edit or message registered under X3, which may be
         several: the hook's microtask runs before any caller sees the
         rejection, so a text would be lost unless X3 registered it), and
         the text typed in the input box. Each of these writes has its own
         `try` with an empty catch, so a failed write does not drop the
         ones after it;
      3. kills each job's process group (a `bash` command still running at its wait) (jobs are spawned
         detached, `jobs.ts:351`);
      4. kills the active child process groups of every execution
         environment Carto constructed. The agent's bash tool spawns its
         children detached (`pi-durable` `env/node.js:764`, tracked in
         `activeChildPids`), so they outlive `process.exit`, and
         `NodeExecutionEnv.cleanup()` kills each tracked tree before its
         first await (`env/node.js:1191-1194`). Carto constructs that
         environment in a factory (`live-session.ts:254`). pi-durable
         calls the factory once per tool attempt and per generation
         (`harness/tool.js:382, 678`, `harness/generation.js:76`, through
         `buildEnv`, `harness/harness.js:171-176`), and nothing in the
         harness calls `cleanup`, so a set that keeps each returned
         instance would grow without bound. The factory therefore returns
         one instance per session (the cwd is fixed at the project root),
         which the host keeps; the hook calls its `cleanup` with an empty
         context, which `cleanup(_context)` ignores (`env/node.js:1191`);
      5. signals every open editor (X2), after the message of step 2.
      Gap: whether pi-tui's terminal restore can run synchronously is not
      verified.
    - **X2.** Step 5 of X1: the hook sends every open editor `SIGHUP`
      with a synchronous `child.kill("SIGHUP")`, no await, and does not
      wait for it. Carto spawns an editor at two sites, both with
      inherited stdio and without `detached`, so the editor is in Carto's
      own process group: `composeInEditor` (`compose.ts:123`) and
      `editSourceFile` (`compose.ts:150`), which `editScratch` and the
      open-source-file dialog use (`app.ts:2613, 2646`). The host keeps
      the child of each where the hook can read it. SIGHUP is the
      editor's emergency-save path (vim's swap file, nano's `.save`), and
      an earlier reason for not signalling the editor does not apply to
      it (E10).
    - **X3.** Each user-originated Brain call (an edit, a message, a
      record action) registers its text with the host, synchronously,
      before it makes the call, and clears it when the call settles
      without a `BrainUnusableError`. Several registrations can be live
      at once, and X1.2 prints all of them. The hook runs before any
      caller sees the rejection, so this registration is the only way it
      can know the texts.
  - *Rejected, not required: stopping in place (question 7 (b)).*
    - **S1.** The standing message is never overwritten, and the cut-off
      answer stays on screen. Gap: when the run ends, the live watch sets
      the transcript to the empty live document (`app.ts:1830-1838`), and
      a rebuild starts with `brain.read()` (`app.ts:1539`).
    - **S2.** No new run starts. Gap: rest wakes (`sleep-task.ts:61-79`)
      and watch callbacks (`app.ts:1846-1850`, `headless.ts:271-276`)
      start runs, whose `beforeRequest` reads the Brain
      (`carto-extension.ts:497-498`) and fails, and pi-durable then
      writes failure records to the live store, perhaps repeatedly.
    - **S3.** A gate at T-commit does not reach collapse recovery. Gap:
      the TUI's collapse catch reopens through `openLiveSession`
      (`app.ts:1942-1962`), which reads the Brain (`live-session.ts:162`),
      fails, and leaves the TUI in "Collapse recovery failed" without
      `shutdown()`.
    - **S4.** Every Brain action is refused with the standing message.
    - **S5.** Quitting ends the process within a bound: the cleanup
      timer stopped, `freeze.abandon()` called so paused streams end,
      jobs stopped, every open editor child signalled (X2: both spawn
      sites), then `process.exit`. Gap: Carto ends only when its
      event loop drains (its one `process.exit` is for `--help`,
      `cli.ts:93`); the 1.5 s `liveTimer` (`app.ts:3455`), an editor
      spawned with inherited stdio (`compose.ts:123, 150`), headless's
      await of `queue` (`headless.ts:476`), and a stream paused on the
      freeze gate
      (`stream-freeze.ts:100-116`) each keep it alive; and the TUI's
      non-wipe `shutdown` does not await `admission` or
      `contextActionQueue` (`app.ts:1499-1513`).
    - **S6.** Headless prints the message and exits non-zero, by H1.
  - *Rejected, not required: a reopen (question 7 (c)):* H1–H3, S2, S3,
    and the reopen's own machinery (question 7).
- **A plain failure** (any error that is not a `BrainUnusableError`) is
  the caller's ordinary failure: the deletion did not happen and is
  reported as failed. Prepared files are deleted at once, as B says, with
  a `revision` row if that fails. A plain failure of the clearing commit
  keeps the rows (A.4).

**Cleared** by a Brain transaction after the target's work succeeded
(A.4): `DELETE` where the key matches **and** `epoch` still equals the
token read before the work. A deletion that commits during the work has set
a new token, so its row stays for the next pass.

**Writes while cleanup is pending** are allowed without restriction.
Conflicts between operations are gate B's (B.2 rule 8), not cleanup's. A
later write does not bring deleted bytes back: it writes new page images of
live content, and zeroed space stays zeroed. The `brain` target needs one
TRUNCATE checkpoint that starts after the deleting commit; any later one
covers every earlier commit. On the Brain's single connection, Chord's queue
runs operations in call order (`node.js:7-54, 129-150`), so a checkpoint
issued after the commit returned starts after it.

**Several pending deletions** share a target's row. The live generation's
`generation` row collects every deletion made in that generation and clears
once, at the collapse that removes it.

Gate B already leaves the marker out of its stale checks and out of the
removal version (B.4 a step 2, B.4 e step 6, B.3).

#### A.4 The cleanup procedure

A **pass** works through the marker rows. One pass runs at a time per
process. Collapse step 7 (B.4 e) is a pass over the source's `generation`
target, and is serialized with the others. A request for a pass while one
runs is remembered, not dropped. When a pass ends, another starts at once
if a request came in meanwhile, or if a row's clear was skipped because its
`epoch` changed.

A target's state (waiting, blocked, or ready) is evaluated when its work
runs, not when step 1 read the row: a collapse can commit in between.

1. Read every row and its `epoch`.
2. Do each `revision` target, then each `generation` target, then the
   `brain` target, as below. File targets come first so that the clearing
   commit is the last Brain write of the pass. Every target runs, whatever
   an earlier one did: a failed or blocked `revision` or `generation`
   target (a spill folder that fails for ever, say) never skips the
   `brain` target, or a deleted token would stay in the WAL.
3. If any row's work succeeded, clear those rows in one Brain transaction
   (A.3); if none did, skip the commit. Issue it as the checkpoint below
   is issued, three calls in the same tick: `exec("PRAGMA busy_timeout =
   0")`, `transaction(...)`, then `exec` restoring the timeout. Chord's
   `transaction` starts with `BEGIN IMMEDIATE` and holds the queue until
   it settles (`node.js:24-41, 129-133`), so the zero timeout applies to
   the clearing transaction alone. Another process holding the
   write lock makes `BEGIN IMMEDIATE` throw `SQLITE_BUSY` at once, before
   the callback: a plain failure, counted as blocked. The rows stay and the
   pass is retried on the timer. Without the bracket that `BEGIN` would
   wait up to 5 s with the event loop frozen. Error codes have one job
   here: they tell blocked (`SQLITE_BUSY`) from failed (anything else),
   which only changes the notice. Whether a commit is clear or unclear is
   decided by A.3's rule and its listed exception, never by these codes.
4. Start the next pass at once if one was requested meanwhile or a clear
   was skipped for a new `epoch`. If a row failed or was blocked, schedule
   a retry (below).

**`brain` target.**

- The deleted bytes in `brain.sqlite`'s pages are already zeros: the
  deleting transaction wrote them, under `secure_delete = ON`, as WAL
  frames (SQLite docs; experiment E1).
- Run the checkpoint on the Brain's connection, outside any transaction,
  with no busy wait. Issue three calls in the same tick, without awaiting
  between them: `exec("PRAGMA busy_timeout = 0")`,
  `get("PRAGMA wal_checkpoint(TRUNCATE)")`, then `exec` restoring the
  connection's timeout (5,000 ms by Chord's default, `node.js:5, 174`).
  Chord's queue runs an operation at once when nothing is pending, and
  otherwise chains it behind the earlier ones in call order
  (`node.js:14-23, 43-46`); a failed operation does not stop the next
  (`node.js:51`). So the three run adjacent, nothing else runs with the
  zero timeout, and the timeout is restored even if the checkpoint throws.
  Use `get` for the checkpoint, not `exec`: `exec` drops the reply
  (`node.js:70-74`), and its first column, `busy`, is the only sign that a
  checkpoint was blocked (SQLite docs, `PRAGMA wal_checkpoint`). Success is
  no exception and `busy = 0`. SQLite then has copied every frame into the
  database, synced it, and truncated the WAL to zero bytes (SQLite docs;
  E2).
- **What can block it.** TRUNCATE waits, through the busy handler, until no
  other connection is writing or reading from the WAL (SQLite docs). Inside
  Carto nothing does: the Brain has one connection per process, its
  operations are serial, and `get` and `all` finish within one call
  (`node.js:75-88`). B.2 rule 9's lock keeps out a second new Carto. A block
  can therefore come only from outside: an older Carto (B.2 rule 9), a
  `sqlite3` shell, or a backup tool that uses SQLite. A plain file copy
  takes no lock and blocks nothing. The live store's connection is on
  another file and cannot block it.
- **When blocked**, the checkpoint returns at once with `busy = 1`, or
  throws `SQLITE_BUSY` if another connection holds a lock it needs (SQLite
  docs; E2). Both count as blocked. No busy handler runs. That matters:
  `node:sqlite` is synchronous, so a busy wait would freeze the event loop,
  with the TUI, streaming and timers, for the whole timeout, and A.2 rule 8
  says cleanup blocks nothing. The row stays, the notice says cleanup is
  blocked, and the WAL keeps the old frames until a later pass succeeds.
- **Errors.** `SQLITE_FULL` (the database file must grow to take frames past
  its end) and `SQLITE_IOERR` throw from `get`. The row stays. The WAL is
  still the valid state, so nothing else changes (SQLite docs).
- **Durable truncation.** Whether SQLite syncs the truncation itself is not
  shown here (E2). Step 3's clearing commit runs under `FULL`, which syncs
  the WAL file (B.2, "Dependency mechanisms"), and on Linux `fsync` also
  flushes the file's metadata, its size included (`fsync(2)`). So by the
  time the clear is durable the truncation is too; a crash before it leaves
  the row, and the next pass checkpoints again.
- Carto never unlinks `brain.sqlite-wal` or `-shm`. SQLite removes the WAL
  at the last connection's clean close (SQLite docs; E6); nothing relies on
  it.

**`revision` target** (generation G, revision X).

- If the Brain names X as G's current revision, the row is wrong: a named
  revision is never deleted. The pass clears the row and reports the
  inconsistency once, so a row that can never succeed does not stay in the
  notice for ever. Carto's own steps never write such a row; a bug or a
  hand-edited Brain could.
- Otherwise take the session's head lock (B.4 a step 5) when a session is
  open, unlink `<G>.head.<X>.md` and then `.json`, release the lock, and
  `fsync` `.brain/context/`.
- `ENOENT` on an unlink is success. `EINVAL` or `ENOSYS` from the directory
  `fsync` is "not supported" (B, question 5). Any other error fails the
  target.

**`generation` target** (generation G).

- **Waiting, not attempted**, while something still keeps G: it is the
  Brain's live generation; it is a `creating` generation (B.4 g owns it);
  it is the source of a `reserved` or `rolled-back` journal (kept for the
  re-run, B.4 e); it is the destination of a `reserved` journal (its
  rollback owns it); or it is the source of a `committed` journal, where
  B.4 e step 7, which verifies the destination first, is the only actor.
  Step 7 itself acts as that owner: it runs the target while the journal
  is `committed`. A waiting row is not a failure. If step 7's work fails,
  the row is **failed**, not waiting: it shows "failed, retrying" and is
  retried on the timer; a retry while the journal is still `committed`
  runs as step 7. Every transition of a journal out of `committed` also
  requests a pass.
- **No open connection.** Carto keeps a registry of the store paths it has
  open, and a path in it counts as blocked. Chord's `DatabaseSync` is
  protected (`node.d.ts:25`), and the live store's first close is
  pi-durable's, inside `harness.close` (`SqliteStorage.closeDatabase`,
  `storage.js:442-448`); `closeLiveSession`'s second `close()` then returns
  because Chord's `closed` flag is set (`node.js:154-156`), and it swallows
  errors anyway (`live-session.ts:1093`). So every store, and the Brain,
  is opened through one Carto module, the **store helper**. It is
  distinct from the **file helper**, `src/runtime/projection-files.ts`,
  the one module through which Carto removes cleanup targets and writes
  Brain-state files (the databases, heads, journals and generation files;
  gate B's `fsync` helper already lives there, B.2; A.6 change 20). It is
  not the only writer under `.brain`: `collapse-log.ts` (the exempt
  diagnostic), `workspace.ts` (`.brain/settings.json`) and `paths.ts`
  (`.brain/.gitignore`, the wipe) write there themselves. They are on
  check 27's allowlist, which is trusted, not enforced: it stops a new
  module or a new fs name, but a listed module can still touch any path.
  The store helper builds the `DatabaseSync` itself, wraps it in
  Chord's exported `NodeSqliteDatabase` (`node.js:121-128`), and returns a
  wrapper around that. Chord's open creates the database's directory
  (`node.js:177-178`); the store helper does that through the file
  helper. It has two writable variants:
  - *the Brain*: WAL, `synchronous = FULL`, `secure_delete = ON`, the
    busy timeout and auto-checkpoint Chord would set, and A.2 rule 6's
    readbacks; its handle is A.3's `gate(Base)`. Today `openBrain` calls
    Chord's `openNodeSqliteDatabase` (`brain-store.ts:254`), which sets
    `synchronous = NORMAL` (`node.js:183`); that call changes to the
    helper.
  - *a generation store*: what Chord's open applies (`node.js:172-186`),
    except that `synchronous` is set to FULL, not Chord's NORMAL
    (`node.js:183`), with `synchronous` and `journal_mode` read back as
    A.2 rule 6 says, and no gate and no statement allowlist: pi-durable
    latches its own failures (A.3), and `live-session.ts:194` and
    `collapse.ts:150` run statements the allowlist would refuse. Its
    `transaction()` hands the callback a handle with a working `exec`,
    which Chord's migrations need (A.3, Scope); it must not share the
    Brain wrapper's throwing one. B.5
    step 7 opens the live Pi store with FULL, and the exit-at-once
    decision's (question 7 (a)) "durable at each of its commits" depends
    on it.

  Read-only opens use either with `readOnly`. A test supplies the Brain's
  `Base`, a fault-injecting subclass of `DatabaseSync` that sits below
  the gate (checks 18, 19 and 28). Two type changes follow:
  `session.database` is typed as Chord's `NodeSqliteDatabase`
  (`live-session.ts:120`), whose private members exclude a wrapper, so it
  becomes the `SqliteDatabase` interface; and `isTransaction` is not in
  the pinned `@types/node` 22.15.3 (`sqlite.d.ts` declares only `isOpen`,
  at 236), so the types are bumped or the gate declares it. The
  wrapper forwards every call to Chord
  synchronously, with no `await` before handing it on, so calls issued in
  one tick reach Chord's queue in that tick and in call order. The
  wrapper implements the whole `SqliteDatabase` interface (`exec`, `run`,
  `runCounted`, `get`, `all`, `transaction`, `close`;
  `chord/dist/sqlite/database.d.ts:36-39`), is what Carto hands to
  `SqliteStorage.open` and what `session.database` holds. That works:
  `SqliteStorage.open` takes the interface structurally
  (`pi-durable/dist/storage/sqlite/storage.d.ts:3, 24`), uses
  `transaction` and `get` (`chord/dist/sqlite/migrations.js:11`,
  `storage.js:72-73`), and calls `close()` itself on failure
  (`storage.js:78-83`). The registry counts open connections per path. A
  connection leaves it when its first `close()` resolves. If that close
  rejects, Chord has still closed the handle in its `finally`
  (`node.js:158-164`), so the path is not blocked for good: the pass then
  `stat`s each entry of `/proc/self/fd` and treats the file as open only
  while one has the same `st_dev` and `st_ino` as the path. Comparing link
  text would miss a file reached through a symlink or another spelling of
  the path. Every open goes through the store helper: the Brain, the
  live store, B.5 step 3's read-only look, step 5's `pi.system` read for
  the repair, B.4 g step 2's creation, the destination's creation
  (today `collapse.ts:746-747`), B.4 e step 8's open, the sweep's read
  (`collapse.ts:213`) and the recovery check (`collapse.ts:148`).
- **Closing never waits, and closes once.** Chord's `close()` runs its
  TRUNCATE checkpoint under the connection's 5 s busy timeout (`node.js:5,
  159-160`), so a checkpoint blocked by another process would freeze the
  event loop at every close. The wrapper keeps its own `closed` state.
  Its first `close` latches the Brain's epoch token in the file helper
  (A.3), forwards `exec("PRAGMA busy_timeout = 0")`, catching
  that call's rejection, and then Chord's `close`, in the same tick; a
  blocked closing checkpoint then returns at once and leaves the WAL for
  the next open to recover. A repeat `close` resolves at once without
  forwarding anything. That matters: `closeLiveSession` closes
  `session.database` a second time after pi-durable's close
  (`live-session.ts:1091-1093`; `storage.js:442-448`), and Chord's `exec`
  has no closed check (`node.js:70-73`; only `close` has one,
  `node.js:154-156`), so a forwarded `exec` on a closed handle would
  reject, unawaited. After A.3's gate has closed the native handle,
  Chord's own `closed` flag is still false, so the wrapper's `close` is
  then a no-op too; otherwise Chord's checkpoint `exec` would throw on
  the closed handle, at `cli.ts`'s `await brain.close()`.
- **After A.3's gate** nothing in this section runs: the timer is off,
  a running pass stops at its next Brain call or file-helper call, and
  quitting follows A.3's requirements (H1, H3 and X1–X3: exit at once).
- **Unlink** `<G>.sqlite-wal`, `<G>.sqlite-shm`, `<G>.sqlite-journal`,
  every `<G>.head.*` file, and `<G>.sqlite` last; then `fsync`
  `.brain/context/`. The main file goes last so that
  a stop part-way always leaves the main file, which the row still names;
  Carto's own removals
  thus never leave a lone `-wal` or `-shm`, and startup can treat one as
  foreign (A.6). Today's recovery unlinks the main file first
  (`collapse.ts:159-162`); `removeGenerationFiles` leaves `-wal` and `-shm`
  behind entirely (`collapse.ts:109-111`), and discovery matches only
  `.sqlite` and the projection names (`collapse.ts:79`), so such a `-wal`
  is never found. Errors are classified as for a revision.
  **The spill folder comes after, and is separate.** Once G's own files
  are gone and the directory `fsync` has returned, remove G's spill
  directory, `.scratch/spill/<G>/` (question 6 (c); provisional, outside
  `.brain`, see "Gaps left by the answers"), recursively, with every
  file and directory in it, and `fsync` its parent; `ENOENT` is success.
  The store's removal does not depend on it: the main files are unlinked,
  and their directory `fsync` returned, before the spill is touched, and
  a spill failure never undoes or blocks that. By A.2 rule 8 a spill
  failure is a cleanup failure, not a silent one: the `generation` row
  stays (it is the marker, content-free like every row), the target
  shows "failed, retrying" and the notice, and the timer retries. A retry
  repeats the whole target: the main files are already gone, so each
  unlink is `ENOENT`, which is success, and only the spill removal
  can still fail. The row clears in the usual clearing commit, after
  the spill folder and its parent's `fsync` are done, so the order is:
  main files, directory `fsync`, spill removal, parent `fsync`, clearing
  commit. Startup's removal of other generations' spill folders (A.6) is a
  second route and does not clear the row; the row's own retry does.
  Two cases differ. A `.scratch/` that is foreign (the scratch plan
  manages it only when absent, empty or marked) never held a spill
  folder: there is nothing to remove, `ENOENT` is success, and the row
  does not fail. A `.scratch/` that changed after a folder existed
  fails: the removal `lstat`s `.scratch` and `spill/` first and refuses
  to follow a symlink (the plan's choice, as `.brain`'s own checks
  refuse one, `paths.ts:25-30`), and an unwritable one fails with its
  error code. Only that second case keeps the row failing for ever: see
  the gaps.
- **No overwrite before unlinking.** On btrfs (copy-on-write), writing over
  a file does not reach its old blocks; f2fs is log-structured and writes
  in place only under some of its update policies; and any SSD remaps
  writes. Overwriting would claim more than it can guarantee (A.7).

**Crash leftovers that no row names** are handled at startup (A.6).

**When each row may be cleared:**

- `brain`: after a TRUNCATE checkpoint that started after the commit that
  set the row's current `epoch` returned `busy = 0` without an error;
- `revision`: after both files are gone (unlinked or `ENOENT`) and the
  directory `fsync` returned or is not supported;
- `generation`: after all of G's files and then its spill directory
  (question 6 (c)) are gone and the directory `fsync`s returned or are
  not supported, with G kept by nothing, or with G the
  source of the `committed` journal whose step 7 is doing the work.

The clear is always its own commit after the work, never the removal's
transaction.

**When a pass runs.**

- Right after each logical removal returns, and right after an edit of a
  record commits (question 2: the edit's `brain` row, no notice). The
  caller does not await it; the session tracks it, as it tracks retire
  commits (B.4 e step 9).
- At collapse step 7, for the source.
- At startup (A.6).
- At shutdown, before the Brain closes: one pass, awaited, with one
  checkpoint attempt. Chord's `close()` then checkpoints again and discards
  the result. Not on A.3's unclear path, which skips the pass.
- Reset closes the Brain and wipes `.brain` (`cli.ts:149-156`), reached
  from the TUI by leaving `runTui` with `WIPE_REQUESTED` and entering it
  again (`cli.ts:173-180`), and in headless through `wipeSession`
  (`headless.ts:281-311`). Before its `close`, it stops the timer, lets a
  running pass finish its current target and skip the rest, and awaits it.
  A pass never runs against a closed or wiped Brain, and the reset does
  not wait for a blocked target, since a blocked one returns at once.
  The editor temp lives in `.brain/tmp/` (question 3 (b)), so the wipe
  of `.brain` (`paths.ts:61-76`) takes it with it. The spill files live in
  the scratch space, outside `.brain`; whether a reset removes them is
  the scratch plan's wipe (a gap below). Edit-recovery drafts and
  scratch copies are outside `.brain` and are the person's, or are
  removed by the scratch rule (question 5), not by reset.
- After a pass leaves a failed or blocked row: again after 1 s, then
  doubling up to 5 minutes, while the process runs, on a clock the tests
  can inject. A new removal resets the delay. Waiting `generation` rows are
  not retried on a timer; collapse step 7 acts on them when their
  generation ends, and a failed step 7 is retried as above. The retry
  timer is `unref`'d (the plan's decision), so a headless process is
  never kept alive by a row that cannot clear; such a row is retried at
  the next start (A.6 step 11). Whether today's timers are `unref`'d was
  not checked. UNVERIFIED.
- When a journal leaves `committed`.
- A row never expires and attempts are not capped. The notice stays until
  the row clears.

**Disk full and I/O errors.**

- If the removal transaction fails before `COMMIT` (for example
  `SQLITE_FULL` on a write), it rolled back: the deletion did not happen and
  is reported as failed. A `COMMIT` error is unclear, and stops Carto,
  unless A.3's write-failure list applies. Neither is a cleanup failure.
- The checkpoint may need to grow `brain.sqlite`; `SQLITE_FULL` keeps the
  row. The WAL keeps working.
- Unlinks and directory `fsync`s need no new data blocks. Any error other
  than `ENOENT` keeps the row (btrfs can report `ENOSPC` for metadata).
- If the clearing commit fails plainly, the rows stay; the work is
  idempotent and the next pass repeats it. An unclear clearing commit
  follows A.3's rule like any other.

#### A.5 Per delete path

For each path: where the deletion is done, the targets that transaction
writes, and what the person sees. "Live" is the live generation; "source" is
the generation a collapse ends.

- **`!d`, delete-now of an ephemeral item** (B.4 b). Done at T1. Targets:
  `brain`; `revision` for `R0` if the head was rewritten; `generation` for
  live, because the store keeps the entry until collapse (§1). If the item
  is a tool call whose result is archived, T1 also rewrites that archive
  row's payload (A.1; depends on gate C). A pinned or released result holds
  no call message; a pinned `read` result keeps its `entity.path` (§5.3).
- **Ephemeral delete mark.** The mark removes nothing; the item stays in the
  context until the collapse. Done at that collapse's T-commit. Targets:
  `brain`; `generation` for source. A kept result of a deleted call is
  rewritten in the T-commit, and the sweep never embeds a deleted call in
  a newly archived result (gate C).
- **Record now, delete** (B.4 a). Done at T1. Targets: `brain`; `revision`
  for `R0` if `R1` replaced it; `generation` for live, per B.4 a's
  decision. The archive rows holding an agent Chat call and the bound carry
  rows go in T1, under `brain`.
- **Record now, archive** (B.4 a). Not a deletion: the archive keeps the
  text. Targets: `brain` and `R0`'s `revision`, as B.4 a writes them. No
  `generation` target: nothing was promised about the live store's copies
  of an archived record.
- **Ephemeral archive-now** (B.4 b). Not a deletion. Targets: `brain`, and
  `revision` for `R0` if the head was rewritten, without `deletion`.
- **Record delete mark, archive delete mark, archive expiry.** Done at the
  collapse's T-commit. Target: `brain`, and the source's `generation`
  row, which every collapse writes (below). A delete mark sets `deletion`
  on both (A.3). **Archive expiry is routine** (question 1 (ii), decided
  2026-12-08): it never sets `deletion`, so it raises no notice unless
  its cleanup is blocked or fails. This departs from the decision of
  2026-12-04 ("a notice while cleanup is still pending") for expiry
  deletions only, and the person chose that knowingly. When one collapse
  applies both an expiry and a delete mark, A.3's mark rule sets
  `deletion` and the notice shows, for the mark.
- **Archive drop** (`applyArchive({ kind: "drop" })`). Done at its commit.
  Target: `brain`. Also `generation` for live when the dropped item was
  archived in the live generation and its entries are still in the live
  store: an ephemeral archive-now (B.4 b) or a record archive-now. Today's
  `sweptAtGeneration` cannot tell this apart. An apply-now stamps the live
  generation (`brain-store.ts:586, 611`), but a collapse stamps the
  destination (`collapse.ts:751-753` passes the new generation to
  `applyCollapse`, `brain-store.ts:503`), which never held the item. Gate E
  adds a content-free field to each archive row: the generation whose store
  held it when it was archived. The drop writes the `generation` target for
  it if it is still live. Today the archive view says "deleted for good"
  (`app.ts:905`; the collapse report says "archived item(s) deleted for
  good", `app.ts:1937`). **Decided (question 1 (iii), 2026-12-08):** it
  says "deleted". The plan's reason: the item is gone for good, but its
  bytes may remain until cleanup clears, and beside a pending notice "for
  good" reads as a claim about the bytes. SPEC.md said "deleted for good"
  in three places; they now say "deleted", and the two UI strings change
  with the implementation.
- **Every collapse.** T-commit writes `generation` for source (B.4 e step 6)
  and `brain` if anything left the Brain or the archive. When the collapse
  applies any delete mark, both rows carry `deletion` (A.3). Step 7 does
  the source's work, which also clears every deletion that waited for it.
- **Carry retire** (B.4 e step 9) and **the delete of a content-bearing
  journal row** (B.2 rule 6). Target: `brain`, without `deletion`.
- **Edit of a record** (question 2, decided 2026-12-08: option (b)
  without its notice). Not a deletion. Target: `brain` only, without
  `deletion`, written in the edit's own commit (A.3 says what the row
  carries). The pass that follows checkpoints, so the old text leaves the
  Brain's WAL at once; the person sees nothing. The old text stays in the
  live store and in the head revision until the next collapse, as SPEC
  §5.6 requires, and no `generation` or `revision` row is written for it.
  Options (c) and (d) are rejected. Only edits of Brain records are
  decided; other edits are in "Gaps left by the answers" (A.9).
- **Not marker paths.** A Cancel (B.4 i) drops queued messages and deletes
  nothing: their Chat records stay (B.7 question 8 (iv)). A whole-Brain
  reset (§3, and today's `WIPE_REQUESTED`, `paths.ts:61-76`) removes the
  directory with its markers; §3 owns its interruption and retry.

**What the person sees.** The deletion reports done at its commit, as
today, and cannot come back: the commit is durable under `FULL`, and
cleanup only removes bytes. Which rows show a notice follows from the
decision, which concerns deletions: a row with `deletion` set shows while
it is pending, so a deletion you ask for, or the agent asks for, always
shows it; any other row (a carry retire, archive expiry, an edit of a
record) shows only when it is blocked or has failed, because A.2 rule 8
reports failures. An edit therefore shows nothing in the normal case.
The notice gives one of four states:

- cleaning up (a pass is running or due);
- waiting for the next collapse (only `generation` rows for live are left);
- blocked (the checkpoint reported `busy`, for example another program has
  the Brain open);
- failed, with the error code, retrying.

**How the notice looks** (question 1 (i) (a), decided 2026-12-08): a
persistent indicator in the header for as long as any row that raised the
notice is pending or blocked or failed, and a status-line message
carrying the state whenever the state changes. Headless has no header:
it prints one line on stderr each time the state changes. The same four
states serve the indicator, the status line and the stderr line. Option
(c) (the indicator also says that a collapse finishes the cleanup early)
is rejected. SPEC §3.4 states this for the person.

#### A.6 Startup, and interaction with gate B

Against B.5's startup order:

- **Step 2, open the Brain.** The readbacks of A.2 rule 6 run here. SQLite
  recovers a hot WAL itself when the Brain opens; Carto never removes it.
  Deleted bytes may still be in that WAL until step 11.
- **Step 4, collapse journal.** A `committed` journal rolls forward through
  B.4 e step 7, which is the source's `generation` work (A.4), and clears
  the row. Today's `recoverCollapse` throws, and the project does not open,
  when an unlink fails (`collapse.ts:160, 163-165`). Under gate A only a
  failed verification of the destination still refuses (B); a failed
  unlink keeps the row, and startup goes on.
- **Step 5, head files.** In addition to B's deletion of unnamed revisions
  and `.tmp-*` files, startup:
  - empties `.brain/tmp/` (question 3 (b)), recursively. This takes a
    crash-left editor temp and any swap file the editor wrote beside it.
    An editor still open from a killed session loses its file;
  - removes every `.scratch/spill/<G>/` directory whose G is not the
    live generation (question 6 (c); provisional location, outside
    `.brain`). Step 4 has already rolled any `committed` source forward,
    and a `creating` generation has run no tool, so nothing else can
    still need one. A failed removal here writes no row (no deletion
    names that folder) and is reported once; nothing retries it until
    the next start. Who else empties `.scratch/` at startup is the
    scratch plan's (a gap below);
  - never touches the OS temp directory: edit-recovery drafts and scratch
    copies live there (question 5) and are not Carto's to sweep;
  - keeps and reports a `<G>.sqlite-wal` or `-journal` whose `<G>.sqlite`
    is absent and that nothing names, as B.2 rule 2 does for an unnamed
    store. The files are not inert: opening `<G>.sqlite` beside a lone
    `-wal` would replay its frames. And Carto's own removals never leave
    one (A.4, main file last), so it comes from outside Carto or an older
    Carto, and may hold the only copy of something. The report names the
    file, says Carto neither uses nor deletes it, and that the person may
    move or delete it; the start goes on;
  - deletes a lone `<G>.sqlite-shm` that nothing names: it holds no content
    (A.1) and no database without its main file uses it;
  - clears `revision` rows whose files are gone and whose revision the
    Brain does not name.

  A failed deletion of an unnamed revision, a `.tmp-*` file or a
  `creating` generation (B.4 g) writes a row and does not stop the start
  (A.2 rule 8). If the row cannot be written either, the orphan rule tries
  again at the next start.
- **Step 11.** One full pass. If startup refuses to open at any of steps 3
  to 9, Carto still runs the `brain` part of a pass before it closes the
  Brain. A checkpoint changes no logical state, and Chord's close would
  truncate the WAL anyway without clearing the row (`node.js:159-160`).
  File targets are left on a refusal: the refusal means Carto does not
  trust its view of the files.
- A `generation` row for the live generation survives restarts unchanged,
  and the notice shows from the first frame.

**With gate B's operations.**

- The hook reads the named revision under the head lock; a `revision`
  target unlinks under the same lock and never a named revision. Cleanup
  never touches the live store. The `brain` part runs on the Brain's queue,
  so it is ordered with T1, T2 and retires.
- During a collapse (B.2 rule 8) a pass only acts on targets nothing keeps,
  and the source is kept until T-commit. Step 7 is itself the pass for the
  source.

**What gate B must change for this design.** This draft does not edit gate
B; each change below is needed before both gates are consistent.

1. *B.2 rule 2.* A store or revision that only a cleanup row names is named
   for deletion: the pass deletes it, and it is not "preserved and
   reported". Otherwise a source whose step 7 unlink failed, after the
   journal moved on to `written`, would be kept for ever at the next start.
2. *B.4 e step 7.* D(source) is the `generation` procedure of A.4 (change
   16). A failure there does not stop the collapse: step 8 goes on, and
   the row keeps the source named.
3. *B.4 e, recovery of a stop at 3–5.* A destination file that the rollback
   cannot unlink gets a `generation` row in the rollback's commit, so it
   never becomes an unnamed store.
4. *Every Brain commit in B.4 and B.5.* A failure is classified as in
   A.3, by the Brain's gate: a throwing `COMMIT` is unclear (with the
   listed write-failure exception once E8 and E9 confirm it), a throwing
   `ROLLBACK` with a transaction still open loses the connection, and
   anything else is plain. Every caller (T1, T-commit, T2, retires, the
   collapse rollback, leftover-row commits, startup's writes) first tests
   for `BrainUnusableError` and on it does nothing more; only other
   errors take the plain-failure path. This replaces case-by-case
   handling of a `COMMIT` error. After a plain failure of T1, prepared
   files that cannot be deleted get a `revision` row.
5. *B.4 a step 5, its recovery table, and B.4 b through its "same shape".*
   Step 5 runs D(`R0`) itself and then checkpoints, and the table's first
   recovery is "Retry D(`R0`)", so nothing is said to clear the rows. Step
   5 becomes "run a pass" (A.4): it deletes `R0` under the head lock,
   checkpoints with the reply read, and clears the rows. The table's
   retries become "run a pass".
6. *B.4 a step 2 (T1).* For a delete, T1 also writes the `generation` row
   for live, which B's own decision on these copies assumes. Today step 2
   writes rows only for the Brain's pages and for `R0`.
7. *B.4 e step 6 (T-commit).* T-commit also writes the `brain` row when
   anything left the Brain or the archive. Today it writes only the
   source's row.
8. *B.2 rule 2, for lone sidecars.* Rule 2 also covers a `-wal` or
   `-journal` whose main file is absent and that nothing names: kept and
   reported (A.6). A lone `-shm` holds no content and is deleted.
9. *B.5 steps 4 and 5, failures.* A failed unlink in step 4's roll-forward,
   or in step 5's deletion of unnamed revisions, `.tmp-*` files or a
   `creating` generation, keeps or writes a row and does not refuse to
   open (A.6).
10. *B.4 b (T1) and B.4 e step 4 (the sweep).* A deleted call's archived
    result is rewritten in T1 or T-commit, and the sweep never embeds a
    deleted call, both in gate C's representation (A.1).
11. *B.4 b (T1).* A delete-now also writes the `generation` row for live,
    as change 6 does for B.4 a.
12. *B.5 step 6.* "If the re-run fails … refuses to open" excludes a
    failed D(source) at step 7: that keeps the row and the start goes on.
13. *B.4 a's recovery table.* The row "after T2 … The marker resolves at
    the next collapse" holds only for the `generation` row for live. The
    `brain` and `revision` rows clear at the next pass.
14. *Every open of a store in gate B.* B.4 e step 4 (the sweep's read),
    step 5 (the destination's creation), step 7 (the verification) and
    step 8 (the destination's open); B.4 g step 2; B.5 steps 3, 5 and 7.
    Each goes through A.4's helper, so the registry sees it, and each
    writable one reads back `journal_mode`.
15. *B.5, refusals at steps 3–9.* Before Carto closes the Brain on such a
    refusal, it runs the `brain` part of a pass (A.6).
16. *Every D of a generation's files.* Wherever gate B deletes a
    generation's files, it uses A.4's `generation` order: WAL, SHM,
    journal, head files, the main file last, then the directory `fsync`,
    and only then the spill folder (question 6 (c)), which the row also
    waits for but which never stops the store's removal. So a stop
    part-way never leaves a lone `-wal`. The callers: B.4 e step 7
    (the source); the recovery table's row "3–5" and "Re-running"
    (the destination a rollback deletes); and B.4 g, with B.5 step 5,
    deleting a `creating` generation. A failure in any of them writes or
    keeps a `generation` row (changes 3 and 9).
17. *An unclear commit.* On an unclear commit or a lost connection
    (A.3), the Brain's handle closes, every caller in B.4 and B.5 that
    receives a `BrainUnusableError` does nothing more, the hosts meet
    A.3's requirements for the exit-at-once answer to question 7 (H1, H3
    and X1–X3), and B.5 decides at the next start.
18. *B.8, only if the measured suite misses its budget.* Its kill checks
    keep one stop per distinct durable state instead of one per step
    (A.10, "Time"). Not needed by the estimate; listed so that this
    trim, if used, is a recorded change to B.8.
19. *B.4 e step 7, only if question 4 is answered (b).* Under
    `locking_mode = EXCLUSIVE`, a step-7 retry after step 8 has opened the
    destination as the live store skips re-verifying it; the first
    attempt verified it before any unlink.
20. *B.2's `fsync` helper.* It and A.4's file helper are one module,
    `src/runtime/projection-files.ts`, through which every removal of a
    cleanup target and every write of a Brain-state file goes, gate B's
    included (the allowlisted writers of A.4 stay outside it). Today
    `collapse.ts` unlinks directly (`collapse.ts:23, 109-112, 159-166`).

The answers of 2026-12-08 add no change to this list: the `.brain/tmp/`
sweep and the spill removal are A.6's own step 5 and change 16. Of the
twenty, two (18 and 19) stay conditional: 18 on the measured suite, 19
on question 4, which is still open.

#### A.7 Limits

**Guaranteed** once a deletion's rows have cleared:

- From the logical commit on, the item is in no Brain read, no view and no
  model request (gate B), and the commit survives a crash (`FULL`).
- No Carto-managed file under `.brain`, read through the file system, holds
  its bytes, the exempt diagnostic logs aside. Before the rows clear, the
  copies in A.1 may remain, and the notice says so. While a `generation`
  row for live waits, the live store and the live generation's
  `.scratch/spill/<G>/` still hold the deleted result's copies. A file
  left in `.brain/tmp/` by a crash stays until the next start's sweep
  (A.6). The spill folder is outside `.brain`, so this bullet's "under
  `.brain`" does not cover it; see the gaps below. A spill folder whose
  removal fails keeps its generation's row, with the notice and the
  retry, so the guarantee holds only once the folder is gone too (A.4).
- Both need two other gates. Gate C, for a deleted call's arguments inside
  a kept result (A.1). Gate F, so that the collapse log is written only
  under `--logging` (A.1); until then it copies context at every collapse.

**Explicit exceptions to "a deletion is cleaned up"** (question 5,
decided 2026-12-08). A deleted record's or item's text can stay for good
in:

- an edit-recovery draft (`carto-edit-recovery-*` under the OS temp
  directory): the person's, never cleaned, outside `.brain/tmp/`;
- a scratch copy the person changed in the editor (`carto-scratch-*`):
  the person's; the status line says so;
- a scratch copy left unchanged by a crash while the editor was open, or
  by the exit-at-once hook of A.3, which ends the process before the
  compare-and-delete runs (question 5 (ii) (d)).

**Not guaranteed:**

- Blocks the file system has freed: a truncated WAL's old length, unlinked
  files, and on copy-on-write or log-structured file systems (btrfs, f2fs)
  the old physical copy of every page SQLite zeroed. Also an ext4 journal in
  `data=journal` mode. Carto has no portable way to reach them.
- SSD wear-leveling and remapping, and when the device discards freed
  blocks.
- Backups, file-system snapshots, sync tools that copied `.brain`.
- Memory: the process heap, swap and core dumps.
- Copies outside Carto's files: the exports in A.1, clipboard managers,
  terminal scrollback, an editor's own swap, backup and undo files, and the
  model server's prompt cache and logs (§1). Also headless output, when
  stdout or stderr is redirected to a file or to journald. A crash-left
  editor temp is not in this list: it lives in `.brain/tmp/`, and the
  next start removes it. Until then it holds the text, and an editor
  still open from the killed session loses its file when the sweep runs.
  A project on a file system with limits (FUSE, a network mount) takes
  the editor temp writes there, since they are now inside the project
  (question 3 (b)); a sync tool watching the project can copy them too,
  though `.brain/.gitignore` keeps them out of git.
- The old text of an edited record in the live store and in the head
  revision until the next collapse (question 2, SPEC §5.6). Its Brain
  copy is cleaned at once, without a notice.
- Power loss beyond what `FULL`, the `fsync` calls and the device's flushes
  honour (B.8, "What these checks cannot prove").
- Timing: the live store's copies remain until the next collapse, with no
  upper bound, as decided.
- Where the directory `fsync` is not supported (B, question 5), a power
  loss can bring back any of the unlinked files after the row has cleared.
  A returned `<G>.sqlite`, or a lone `-wal` or `-journal`, is then kept
  and reported (B.2 rule 2, A.6); a lone `-shm` is deleted, since it
  holds no content; a returned revision is deleted at the next start as
  unnamed.
- Every temporary file other than the bash spill files: question 6 (c)
  redirects only those. What programs the agent starts write to the OS
  temp directory is theirs (A.1).

No hash of deleted text is left in Carto's files: the generation record
holds the SHA-256 of the named revision only (B.3), and `R0`, whose sidecar
holds its part hashes, is deleted. A hash would confirm a guess, not reveal
text.

#### A.8 What the code and dependencies do not settle

Experiments, to run on both targets (EndeavourOS, Node 26.13.1 with bundled
SQLite 3.54.1; Termux, Node 26.14.0 with shared `libsqlite` 3.54.1):

- **E1, `secure_delete`.** Put a token in an inline cell, an overflow
  chain longer than a page, and an indexed value. Also update a token value
  to a shorter one, force a page split and a rebalance around a token row,
  and rewrite a large JSON document holding a token (today's Brain shape).
  Delete or overwrite; checkpoint with TRUNCATE; scan `brain.sqlite` and its
  `-wal`. Expected: no token. Control: a table holding one token row,
  deleted with no other write before the scan, under `secure_delete = OFF`,
  leaves the token in the main file. A control with other writes is not
  reliable: they can reuse the freed page and overwrite the token anyway.
- **E2, TRUNCATE checkpoint.** With no other connection: the reply's three
  columns and the WAL's size after. With another process holding a read
  transaction, and separately the write lock, under `busy_timeout = 0`:
  whether the reply is `busy = 1` or a `SQLITE_BUSY` error, and that the WAL
  keeps its frames. A reading of SQLite's `OP_Checkpoint` suggests it turns
  `SQLITE_BUSY` into `busy = 1`, so the throw may never happen; A.4 treats
  both as blocked either way, and E2 records which occurs. Whether SQLite
  syncs the truncation.
- **E3, temporary files.** That SQLite unlinks its temporary files when it
  opens them on both targets: during a large sort, with `SQLITE_TMPDIR`
  pointed at an empty directory, the directory lists no file. Termux's
  `libsqlite` is built by Termux, with options not read here
  (`PRAGMA compile_options`).
- **E4, `journal_mode`.** The readback in Termux's app storage, and on a
  FUSE path such as `/sdcard`, where WAL may be refused (question 4). On
  the FUSE path also: which error the first access after `journal_mode =
  WAL` gives, if the `-shm` mapping fails, and whether Carto can tell it
  from other I/O errors; whether a read-only open (as the sweep and B.5
  step 3 use) works there; and, for question 4 (b), whether
  `locking_mode = EXCLUSIVE` before the first access avoids the mapping,
  and what a second connection to the same store then gets.
- **E5, crash ordering.** The kill tests of A.10. As B.8 says, they prove
  ordering, not power loss.
- **E6, handles.** After `close()`, no entry of `/proc/self/fd` has the
  file's `st_dev` and `st_ino`; whether SQLite removes the WAL at the last
  close. The registry of A.4 does not depend on the latter. Run on Termux
  as well: that the app can read and `stat` its own `/proc/self/fd`
  entries there, which the registry's fallback and check 7 rely on.
- **E7, stalls.** A timer firing every 10 ms keeps firing while a pass
  meets a blocked checkpoint (a reader or a writer in another process).
  Also measure the stall of a successful TRUNCATE checkpoint, which copies
  frames and syncs twice on the event loop, with a large WAL on the phone:
  it runs after every removal.
- **E8, file-size limit and write errors.** Which SQLite error a write
  past `RLIMIT_FSIZE` gives, read from the error's `errcode`: probably
  `SQLITE_IOERR_WRITE` from `EFBIG`, not `SQLITE_FULL` (unverified).
  Node is said to set `SIGXFSZ` to ignored at startup (since about v12);
  that is from memory and was not checked here. The `trap` in check 6 is
  harmless either way. Also: that `node:sqlite` errors carry the extended
  code in `errcode`, that `DatabaseSync` has `isTransaction` (at run time
  from about Node 22.16, from memory), that it can be subclassed with
  `exec` and `prepare` overridden, and that closing it from inside an
  overridden `exec`, mid-transaction, makes every later statement throw,
  cached `StatementSync` objects included (A.3, A.4, checks 18 and 19), on
  both Node versions. For A.3's write-failure list: a `COMMIT` that fails
  with `SQLITE_FULL` or `SQLITE_IOERR_WRITE` while writing frames, with
  the process then killed, never comes back committed after reopening,
  over many runs with the limit placed at different offsets in the
  commit's frames; and whether the device reports powersafe overwrite.
- **E9, an unclear commit.** Make the WAL sync of a commit fail after its
  frame is written (a fault-injecting file system or a failing device,
  probably manual). Let A.3's gate close the handle, which as the last
  connection may checkpoint on its way out, then quit; and separately
  kill the process before the close. Reopen: whether recovery replays the
  commit in each case, and that startup's ordinary rules then keep or
  delete `R1` to match (A.3).
  Also the reverse of E8's write case: a sync error after a complete
  commit frame is reported with a code outside the write-failure list.
- **E10, an editor at `process.exit`.** With an editor spawned through
  compose, from each of its two sites (`composeInEditor`, `compose.ts:123`,
  and `editSourceFile`, `:150`, as the scratch copy uses; inherited stdio,
  same process group), call
  `process.exit` and watch the editor, in a terminal with a job-control
  shell and on Termux. Node does not kill child processes on exit. The
  editor is spawned without `detached`, so it is in Carto's process
  group. The expected course, from POSIX job control and unverified: when
  Carto exits, that group is orphaned at once. The kernel sends `SIGHUP`
  and `SIGCONT` at that moment only to members that are *stopped*, and the
  editor is running, so it gets neither. The shell takes the terminal
  back; later reads of the terminal by a process in a background,
  orphaned group fail with `EIO` and do not stop it. The likely outcome
  is an editor that may keep running, painting over the shell prompt,
  until it reads the terminal and fails. Run it twice: as is, and with
  X2's `SIGHUP` sent first. Record what each common editor does (vim's
  swap file, nano's `.save`, beside the temp file), and whether the person
  can still recover the text. Also message visibility: with an editor open
  on the same terminal the editor is in the alternate screen, and the
  hook prints its message (X1.2) before it sends `SIGHUP`; record whether
  the message is still readable once the editor repaints or exits, and
  whether printing it after the signal, or twice, changes that.

Gaps in the dependencies:

- **Chord has no checkpoint call.** Its facade exposes `exec`, `run`,
  `runCounted`, `get` and `all` (`node.d.ts:28-32`); the `DatabaseSync` is
  a protected field (`node.d.ts:25`). A.4's three adjacent calls are
  enough: `get` reads the reply, and the queue keeps the zero timeout to
  the checkpoint alone. A second Brain connection with its own zero
  timeout would also work, but its checkpoint would hold off the main
  connection's writers while it runs, and it is one more connection for
  rule 4 and the registry to account for; this draft does not use one.
- **Chord's `close()` drops the checkpoint's reply** (`node.js:159-160`)
  and its open drops `journal_mode`'s (`node.js:182`). A.2 rule 6 and A.4
  work around both; neither needs a change upstream.
- **Other handles on a store.** Source reading found one connection per
  store: the one Carto passes to `SqliteStorage.open`
  (`live-session.ts:193-195`), closed by `SqliteStorage.close`
  (`storage.js:442-448`), plus the read-only ones in `collapse.ts`. Not
  every pi-durable code path was read; E6 lists the open handles before
  step 7. That `SqliteStorage.open` accepts a Carto wrapper is settled
  from source (A.4).
- **Gate E** must provide the marker table and the archive row's source
  generation (A.5).

#### A.9 Questions for the person

**Status, 2026-12-08.** The person answered questions 1, 2, 3, 5, 6 and 7.
Question 4 stays deferred to E4 and was not asked. Each answer is marked
ANSWERED below with the chosen option and the date; options that were not
chosen are marked REJECTED and stay as the record. The answers are
decisions. They are written into A.1-A.8 and A.10 (the design text no
longer says "if question N is answered X"). The person's reasons are
recorded only where they were stated. The "Gaps left by the answers" at
the end of this section list what an answer left undecided.

1. **How does the cleanup notice look, and what does it say?** After you
   or the agent delete something, Carto shows a notice until the last
   copies are removed from its files. That much is decided for deletions
   by you or the agent, and for routine cleanup the notice shows only when
   it is stuck or failing (A.5). Something deleted from the current
   conversation is only fully removed at the next collapse, so its notice
   can stay for hours. Headless has no header: under every option below
   it prints one line on stderr each time the notice changes.
   - (i) How it looks.
     - (a) **CHOSEN.** A persistent indicator in the header while any
       deletion's cleanup is still pending, and a status-line message
       with the state (A.5) when it changes.
     - (b) **REJECTED.** A status-line message at each change, with no
       persistent indicator.
     - (c) **REJECTED.** As (a), and the indicator also says that a
       collapse finishes the cleanup early (a deletion never starts one
       by itself).
     - Recommendation: **(a)**. A notice that lasts hours needs a place
       that stays; a status line scrolls away. (c) says everything (a)
       does and one thing more, that a collapse ends the wait. It is not
       recommended because that is rarely a reason to start a collapse,
       and the header is narrow on a phone. Choose (c) if you would want
       to know.
   - (ii) Archive expiry deletes items whose grace has run out, without
     anyone asking, at a collapse.
     - (a) **CHOSEN.** Routine: no notice unless its cleanup is blocked
       or fails. This departs from the decision's "a notice while
       cleanup is pending", for expiry deletions only.
     - (b) **REJECTED.** A deletion: the notice shows while its cleanup
       is still pending, normally for a moment during the collapse. This
       follows the decision as written.
     - No recommendation; this is the owner's call. (a) departs from the
       decision as written and spares a notice that would flash at a
       collapse each time something expires, since expiry is automatic.
       (b) keeps the decision whole and costs that flash.
   - (iii) What the archive view says after a drop. Today it says "deleted
     for good" (A.5). The item is gone for good, but its bytes may remain
     until cleanup clears.
     - (a) **REJECTED.** Keep "deleted for good"; the cleanup notice says
       the rest.
     - (b) **CHOSEN.** "deleted", with the notice.
     - Recommendation: **(b)**. Beside a notice that says cleanup is
       pending, "for good" reads as a claim about the bytes.
   - **ANSWERED 2026-12-08: (i) (a), (ii) (a), (iii) (b).** The person
     chose (ii) (a) knowingly, as a departure from the decision of
     2026-12-04 for expiry deletions only; SPEC §3.4 says so in so many
     words. The person gave no reasons for (i) or (iii). The plan's own
     reason for (iii) is the recommendation's: "for good" beside a
     pending notice reads as a claim about the bytes. SPEC.md's three
     "deleted for good" (the preamble, §3.3 and §3.4) now say "deleted".
     Written into A.3, A.5 and A.10 (checks 21 and 31).
2. **Does an edit get a deletion's cleanup?** When you edit a record, its
   old wording stays on disk for a while; the options differ in how much
   of it Carto removes and whether you see a notice. In detail: the old
   text stays in the Brain's WAL, because automatic checkpoints are
   passive and never truncate it (A.1): until the next cleanup pass with
   a `brain` target, which follows not only deletions but archive-now,
   carry retires and journal deletes (A.5), or Chord's checkpoint at
   close. It also stays in the live store until the
   next collapse: the original entry and any earlier `carto.edit-chat`
   value. An edit does not rewrite the head: `rewriteHeadSnapshot` is
   called only by apply-now and marks (`live-session.ts:834`; `app.ts:1209,
   1231, 1242`), so an edited head record's old text also stays in the
   named revision until the next collapse. Today nothing says any of it is
   cleaned.
   - (a) **REJECTED.** No. What you would notice: nothing; edits look as
     they do today,
     and the old wording lingers in Carto's files until later deletions
     and collapses clear it. An edit is not a deletion: no row and no
     notice. The old Brain bytes are zeroed in the database file
     (`secure_delete`), but their frames stay in the WAL until some later
     TRUNCATE checkpoint.
   - (b) **CHOSEN, without its notice.** The Brain only. What you would
     notice: a cleanup notice flashes for a moment after each edit (not
     chosen: the notice shows only if the edit's cleanup is blocked or
     fails, see the answer below); the old wording
     leaves the Brain's files at once, and the rest of Carto's files at
     the next collapse. An edit writes a `brain` row with `deletion` set
     (as chosen it is left unset, so the row cannot raise the notice;
     A.3), and the pass removes the old text from the Brain's files. The
     head file and the live store keep it until the next collapse.
   - (c) **REJECTED.** Like a deletion. What you would notice: after
     every edit, a
     notice that stays until the next collapse, though nothing goes any
     sooner than in (b). As (b), plus a `generation` row for live. The head
     still keeps the old text until then.
   - (d) **REJECTED.** As (c), and an edited head record is cleaned at
     once too. What
     you would notice: the notice of (c), and the next model request
     after an edit is slower and, on a paid model, costs more, because the
     model's cache of the context is rebuilt from the edited record on.
     An edit of a head record rewrites the head and names a new revision,
     so the old revision goes at the next pass. This is a gate B change.
   - Recommendation: **(b)**. It cleans at once the one place an edit can
     be cleaned without new costs, and its notice is brief. (c) adds an
     hours-long notice after every edit while removing nothing sooner; (d)
     makes every head edit cost a prefix rebuild.
   - **ANSWERED 2026-12-08: (b), without its notice.** An edit of a
     record gets a quiet, Brain-only cleanup. A record edit is silent in
     the normal case. **Settled 2026-12-08, option (a) of the follow-up
     question:** if its cleanup is blocked or fails, the same header
     indicator and status line show as for any stuck cleanup, so a
     routine row (an edit, an expiry, a carry retire) shows a notice only
     when blocked or failed. The old text in the live store and the
     head stays until the next
     collapse, as SPEC §5.6 requires; (c) and (d) are rejected. This
     fits the SPEC and does not override it. The edit's marker row is one
     `brain` row with `deletion` unset (A.3), the shape a carry retire
     writes, so it cannot raise the pending notice. Written into A.3, A.4,
     A.5, A.7 and A.10 (check 31). The question covered edits of records;
     see the gaps below for the other edit kinds.
3. **Where does the editor's temporary file live?** When you write or edit
   text in your own editor, Carto hands it a temporary file; the question
   is where that file goes, which decides whether a file left by a crash
   is ever found and removed. In detail: Carto writes the text being
   composed or edited to a file for the person's editor
   (`compose.ts:118-140`). If Carto is killed while the editor is open, the
   file stays. Today it is in the OS temp directory, where nothing looks
   for it. Editors also write their own swap and backup files beside it,
   and the editor can outlive a killed Carto.
   - (a) **REJECTED.** Leave it where it is. What you would notice:
     nothing changes;
     after a crash with the editor open, the text stays in the system's
     temporary folder until the system clears it. A crash-left file is one
     of A.7's limits.
   - (b) **CHOSEN.** `.brain/tmp/`, emptied at startup. What you would
     notice: your editor shows a path inside your project; a file left
     by a crash is
     removed the next time Carto starts. Startup finds a crash-left file
     and the editor's swap files with it. But an editor still open from a
     killed session loses its file, and a project on an unusual file
     system (FUSE, network) takes the temporary writes.
   - (c) **REJECTED.** A per-project directory under the OS temp
     directory, `carto-<uid>/<hash of the project's real path>/`,
     emptied at that
     project's startup. What you would notice: the editor shows a path in
     the system's temporary folder, as today; a file left by a crash is
     removed the next time Carto starts in that project. If you move or
     rename the project, files left under its old path are not found
     (A.7). Both levels are created with mode 0700; before using them
     Carto checks, without following links, that each is a directory, not
     a symlink, and owned by the user, and refuses otherwise, since the OS
     temp directory is shared. An editor still open from a killed session
     loses its file, as in (b).
   - Recommendation: **(c)**. It gets (b)'s startup sweep without putting
     temporary text inside the project, where a FUSE or network file
     system, or a sync tool watching the project, would take it. Its cost
     is the ownership checks a shared directory needs, which are a few
     `lstat` calls. Questions 5 and 6 build on the answer.
   - **ANSWERED 2026-12-08: (b), `.brain/tmp/`, emptied at startup.** The
     person gave no reason; the recommendation, (c), was not taken. The
     cost the options named for (b) applies (A.7). Written into A.1,
     A.2 rule 7, A.4, A.6 step 5, A.7 and check 9.
4. **What if a store's file system cannot do WAL's shared memory?
   Deferred until E4; not asked now.** The design assumes WAL (gate B,
   A.4). WAL keeps its index in a `-shm` file mapped into memory. On a FUSE
   mount, such as Termux's `/sdcard`, the mapping may fail; the likely sign
   is an I/O error at the first access, not a `journal_mode` readback
   other than `wal` (SQLite docs, WAL). E4 needs the person's phone and has
   not been run; it decides whether this question needs an answer at all,
   and which error Carto would have to recognise. The person already
   chose, for the same storage, to continue with a notice when a directory
   `fsync` is not supported (B.7, question 5). The options, for when E4
   has run:
   - (a) Refuse to open such a project, say why, and suggest moving it to
     app storage.
   - (b) Use WAL without shared memory: `locking_mode = EXCLUSIVE` set
     before the first access keeps the index in the process's memory
     (SQLite docs, WAL without shared memory). Chord's open runs `PRAGMA
     journal_mode = WAL` as its first statement (`node.js:172-186`);
     A.4's helper already builds its own `DatabaseSync`, so it can set
     `locking_mode` first. The cost: only one connection may have a store
     open at a time. Carto already has one Brain connection; its other
     opens of a store must come strictly one after another, which A.4's
     registry can enforce. Once step 8 has opened the destination as the
     live store, step 7 cannot open it again, so a step-7 retry while the
     journal is still `committed` would skip re-verifying it (gate B
     change 19, only under this answer). E4 would also check this mode.
   - (c) Fall back to rollback-journal mode. Cleanup still holds:
     `secure_delete` zeroes pages, and the journal is unlinked at each
     commit. But gate B's reasoning about `FULL` and the WAL (B.2), the
     checkpoint of A.4 and every check would need a second variant.
   - Leaning, not a recommendation until E4: (b), since it keeps one
     design.
5. **Are the files Carto saves after a failed or declined edit yours, or
   Carto's to delete?** When an edit fails, Carto saves your new text to
   a draft file. For an edit it cannot make, it opens a scratch copy of
   the record's or item's text in your editor instead, and you may type
   into it. Both go in the system's temporary folder, and Carto never
   deletes either, so a record you delete later still has its text in
   them. You answer for each kind; the two answers can differ. If you
   answer "yours" for a kind, a deleted record's text can stay in the
   temporary folder for good. That is an exception to the decision that a
   deletion is cleaned up.
   In detail: two kinds (A.1). The edit-recovery drafts, saved when an
   edit fails (`app.ts:2443-2446, 2486-2488, 2536-2538, 2573-2575`). The
   scratch copy (`app.ts:2639-2645`), which Carto also opens silently in
   place of an edit it cannot make (`app.ts:2393-2395, 2404, 2463,
   2518-2520, 2546-2551`), and then reports as "Scratch copy saved at
   <path>; the original is unchanged" (`app.ts:2646-2647`). Each lives
   today in its own `carto-edit-recovery-*` or `carto-scratch-*`
   directory under the OS temp directory, holds record or item text, and
   may hold what the person wrote. Under (i) (a), (ii) (a) and (ii) (d)
   the exception above applies (under (ii) (d), only when the person
   changed the copy or a crash left it).
   - (i) The edit-recovery drafts.
     - (a) **CHOSEN.** The person's: never cleaned, like the `/copy`
       fallback. Stays in its own directory under the OS temp directory,
       never inside question 3's directory, so question 3's startup
       sweep cannot delete it.
     - (b) **REJECTED.** Carto's: they live where question 3 puts
       temporary files and are deleted at the next start, even if the
       person wrote into them. Needs question 3 (b) or (c); under (a)
       nothing finds them.
     - (c) **REJECTED.** Carto's, deleted when the person deletes the
       record they came
       from; a crash leaves them for (b)'s startup sweep, so it too needs
       question 3 (b) or (c). What this can and cannot do: nothing
       durable links a file in the OS temp directory to a record, so the
       link lives in memory, for the same process only. After a restart,
       or in a later session, the file waits for the sweep. A durable link
       would need the record's id or the path in the Brain or in the
       file's name. That is an exception to A.2 rule 5's "no id, no path",
       as question 6 (a)'s is, and this option does not assume it.
     - Recommendation: **(a)**. A draft is what the person wrote after a
       failed edit, and nothing the person wrote is deleted behind them.
   - (ii) The scratch copies.
     - (a) **REJECTED.** The person's: never cleaned, as (i) (a).
     - (b) **REJECTED.** Carto's: deleted at the next start, as (i) (b).
       Needs question 3 (b) or (c).
     - (c) **REJECTED.** Carto's, deleted when the person deletes the
       item they came from; a crash leaves them for (b)'s sweep. Needs
       question 3 (b) or (c). The link is in memory and same-process
       only, as in (i) (c), with the same rule 5 exception if it were
       made durable.
     - (d) **CHOSEN.** A scratch copy is deleted as soon as the editor
       exits, if the person left it unchanged (Carto compares it with
       the text it wrote); a changed one is the person's, and the status
       line says so. It stays in its own directory under the OS temp
       directory, never inside question 3's directory, so the sweep
       cannot delete a copy that has become the person's. A crash while
       the editor is open leaves an unchanged scratch copy behind, one of
       A.7's limits.
     - Recommendation: **(d)**. The common case, a scratch copy only
       looked at, leaves nothing behind, and a changed copy is the
       person's.
   Where a kind is answered (b) or (c), that kind moves into question 3's
   directory; the other kind stays where it is.
   - **ANSWERED 2026-12-08: (i) (a), (ii) (d).** The person gave no
     reasons. The edit-recovery draft is the person's and is never
     cleaned: a deleted record's text can stay in one for good, an
     explicit exception to "a deletion is cleaned up", listed in A.7.
     A scratch copy is deleted when the editor exits if unchanged
     (compared with the text Carto wrote); a changed one is the person's
     and the status line says so. Both stay in their own directories
     under the OS temp directory, outside `.brain/tmp/`, so the startup
     sweep cannot delete them. A crash with the editor open leaves an
     unchanged copy (A.7). Written into A.1, A.6, A.7 and check 32.
6. **Who removes a bash result's full output?** When a command prints a
   lot, the agent's bash tool saves the whole output to a file and never
   deletes it, so deleting the result leaves that output on disk. In
   detail: pi-durable's bash tool writes long output to
   `pi-output-<uuid>.log`, in a fresh `tmp-XXXX` directory under the OS
   temp directory (not directly in it; corrected 2026-12-08 from
   `env/node.js:1166-1190`), and never deletes it
   (A.1). The path is in the result and in its "Full output" line; nothing
   in Carto or pi-durable reads the file back.
   - (a) **REJECTED.** Carto deletes the file when its result is
     deleted, and when the
     result's generation collapses. What you would notice: the output
     goes with its result; after a collapse, an archived result's "Full
     output" path points at nothing. The deletion writes a row naming the
     file's two random path parts: content-free, but an exception to A.2
     rule 5's "no path".
   - (b) **REJECTED.** Carto sets its process's `TMPDIR` to a
     per-generation directory
     and removes the directory with its generation and at startup. What
     you would notice: outputs go at the next collapse; so do other
     temporary files of programs the agent starts, which can break a
     long-running job or an editor's swap file. pi-durable reads
     `tmpdir()` on every call (`env/node.js:1166-1172`), so spill files
     move there. But so does everything else that uses it: `bash` commands and
     jobs inherit `process.env` (`env/node.js:227-235, 765`;
     `jobs.ts:348`), and so do the editor (`compose.ts:123, 150`), the
     editor temp, the edit-recovery drafts, the scratch copy and the
     `/copy` fallback (A.1). A job that outlives a collapse, or an
     editor's swap file, loses its directory. Needs a directory from
     question 3. After a collapse, an archived result's path points at
     nothing, as in (a).
   - (c) **CHOSEN** (location amended below). Carto redirects only these
     output files into a per-generation folder. What you would notice:
     a deleted result's
     full output goes
     at the next collapse, like the rest of that generation, and nothing
     else changes; after a collapse, an archived result's path points at
     nothing, as in (a). Carto subclasses `NodeExecutionEnv`, which it
     constructs (`live-session.ts:254`), and overrides `createTempFile`
     (`env/node.js:1178-1190`), which in pi-durable only the bash spill
     calls (`:737`). Spill files go to `.scratch/spill/<G>/`, G the live
     generation (the location is conditional on the scratch plan keeping
     `.scratch/`; see the answer below). A.4's
     `generation` target removes it with G, and startup removes every one
     but the live generation's (A.6). The correction above applies:
     `createTempFile` makes a `tmp-XXXX` directory first, so the override
     must not call `super`; A.1 says what it does. (The option as first
     offered put the folder under `.brain/tmp/`; the amendment below
     supersedes that.)
   - (d) **REJECTED.** Out of scope. What you would notice: nothing; the
     files stay until the system clears its temporary folder, as listed
     in A.7.
   - Recommendation: **(c)**. It matches the decided live-generation delay,
     needs no path in the marker, catches spill files a crash leaves, and
     moves nothing else.
   - **ANSWERED 2026-12-08: (c).** The person gave no reason for (c)
     itself; the reason for the location amendment is stated below.
     Carto redirects only the bash spill files into a per-generation
     folder,
     `.scratch/spill/<G>/` (the agent's scratch space, if the person's
     scratch decision keeps that folder; amended 2026-12-08, the first
     answer was `.brain/tmp/spill/<G>/`), by overriding
     `createTempFile` in a subclass of the environment it constructs.
     The person's reason for the amendment: `read` cannot open anything
     under `.brain` (SPEC §6.2), and the bash result tells the agent the
     spill path. The folder is removed with its generation (A.4) and at startup
     (A.6), and no path goes in the marker. The session's generation
     is fixed (`live-session.ts:114, 167-172`), so the subclass can be
     given G when it is built. Written into A.1, A.4, A.6, A.7 and
     check 17. The scratch lifecycle is the scratch plan's
     (`origin/plan/scratch`, `docs/scratch-plan.md`, not decided).
7. **What does Carto do when it cannot tell whether a change was
   saved?** Saving a change to the Brain can fail in a way that leaves it
   unknown whether the change was saved. A failing disk or device does
   that. So does a full disk, until experiments E8 and E9 show that case
   is clear (A.3), and on a full phone that is not rare. Carto cannot tell
   until it restarts. In every option the Brain is closed at once,
   nothing more is written to it, and the next start decides. The
   options differ in what happens on screen meanwhile, and in how much
   new code the hosts need (A.3, requirements H, X and S).
   - (a) **CHOSEN.** Exit at once. What you would notice: the screen
     returns to the shell with a message, and you restart Carto. If the
     trigger was a
     change you made, the message says that its outcome is unknown (or
     that it was not saved, when that is known) and to check the item. If
     it was a background change with no item (a carry retire, a journal
     write), it says that a background save's outcome is unknown, that
     there is nothing for you to check, and that the next start settles
     it. With an editor open the message may not stay visible: the editor
     holds the screen when the message is printed, and it may be lost
     when the editor repaints or exits (E10). What you lose:
     - The text of what you had just done: the edit or message whose
       save triggered this. The exit runs before the failure reaches the
       code that would keep an edit as a draft, as (b) would. Carto
       prints that text to the terminal after the exit, so it is in your
       scrollback, but it is not saved anywhere.
     - Text you were typing in the input box, printed the same way.
     - The answer being written, which is cut off and leaves the screen.
     - Work the agent had started: background jobs and the agent's own
       bash commands are stopped part-way. The bash commands are stopped
       by an explicit kill (X1); without it they would keep running after
       the screen says Carto closed.
     - An open editor's unsaved text is at risk. Carto does not wait for
       the editor; it sends it a hang-up (X2), which is the signal that
       makes vim and nano save an emergency copy. It may keep running
       over the shell prompt, or exit without saving, depending on the
       editor and the shell. That is unverified (E10); treat the text as
       lost.
     Nothing is drained or torn down: the live store opens with
     `synchronous = FULL` (A.4) and is durable at each of its commits, so
     an exit there is like a crash, which B's recovery already covers.
     Host work: H1, H3 and X1–X3, a small hook that restores the terminal,
     prints, stops jobs and the agent's commands, signals the editors and
     exits, and the registration of each change's text before it is made.
   - (b) **REJECTED.** Stop in place. What you would notice: a message
     stays on screen
     with the same words, asking you to quit and restart. The cut-off
     answer stays readable. An open editor is left alone, so you can
     finish and save your text. Whether a composed message that cannot be
     sent is then kept is unverified; an edit's text is kept as a draft,
     as refused edits are today. Background jobs run until you quit.
     Anything that needs the Brain is refused with the message. Headless
     prints the message and exits non-zero. pi-durable may still write
     to the live store until you quit. Host work: H1–H3 and S1–S6. Each S
     requirement is unmet today: the partial answer is cleared when the
     run ends, rest wakes and watches start new runs, a gate at a collapse
     routes into collapse recovery, timers and an editor keep the process
     alive, and headless cannot leave its input loop. Each needs its own
     change and its own check.
   - (c) **REJECTED.** Reopen inside the session. What you would notice:
     Carto stays on screen and reloads the project. The answer in
     progress is still cut
     off, and jobs still stop, because they belong to the session being
     closed (reset stops them too, `headless.ts:296`). An open editor's
     text has no session to go back to. Host work: H1–H3, S2, S3 and new
     teardown machinery: today only reset closes and reopens, by leaving
     `runTui` with `WIPE_REQUESTED` and entering it again
     (`cli.ts:173-180`), or in headless through `wipeSession`
     (`headless.ts:281-311`). A reopen started from inside a failing Brain
     call runs while that call's callers still wait on the queue being
     torn down: re-entrancy, with a risk of deadlock or of a half-closed
     session writing again.
   - Recommendation: **(a)**. It needs the least new code: a hook with no
     awaits. That is not a guarantee against a hang: the terminal restore
     it runs is unverified as synchronous (X1), `process.exit` runs exit
     handlers, and a synchronous write to stderr can block. Its losses
     are those listed above, and they fall whenever an unclear commit
     happens, which on a full phone can be often until E8 and E9 clear
     that case. (b) keeps the editor's text, the input box and the
     cut-off answer, but needs six host changes (S1–S6), each of which
     must be written and checked not to hang or to write after the gate.
     (c) is the only option that lets you carry on in the same session
     without restarting, and that settles the unknown outcome there and
     then; it costs the most, for the re-entrancy and teardown risks
     above.
   - **ANSWERED 2026-12-08: (a), exit at once** (X1: restore the
     terminal, print the message and the in-flight texts, kill jobs, kill
     the environment's children, `SIGHUP` the editors, `process.exit` in
     a `finally`). The person gave no reason. (b) and (c) are rejected:
     H2 and S1–S6 are not required, and check 29 keeps only the exit-at-
     once part. Written into A.3, A.4, A.6 change 17 and A.10.

**Gaps left by the answers** (for the coordinator; this draft does not
fill them):

1. *Other edits.* Question 2 asked about editing a record. The same code
   path also edits an archived item, a pin and a live context item
   (`app.ts:2486-2488, 2536-2538, 2573-2575`), and a work edit's new
   value is Brain content (A.1). None of them was asked. This draft
   writes the quiet `brain` row for record edits only.
2. *An expiry and a delete mark in one collapse.* A.3's mark rule sets
   `deletion`, so the notice shows, for the mark, and the expired bytes
   ride along under the same rows. The person's answer covers expiry
   alone; this reading is the plan's.
3. *Scratch copy edge cases (question 5 (ii) (d)).* Not stated: an editor
   that exits non-zero with the file unchanged; an editor that could not
   be started (no editor is set, `editSourceFile`, `compose.ts:140`),
   where the copy was written and never opened; a read-back of the file
   that fails; a file the person deleted; and whether the comparison is
   byte-exact, since an editor may add a final newline on save. This
   draft says "unchanged = equal to the text Carto wrote" and removes
   the copy only then; anything else stays and is reported.
4. *The spill redirect's place in check 27 (question 6 (c)).* The
   subclass creates a directory and a file in the scratch space. Check
   27 allows `fs` writes only in the file helper and its allowlisted
   modules. Whether the subclass's module is added to the allowlist or
   creates through the file helper is not decided. `compose.ts` writing
   the editor temp under `.brain/tmp/` is already allowlisted.
5. *Spill outside `.brain` (the amendment to question 6 (c)).* The spill
   files go to `.scratch/spill/<G>/` if the person's scratch decision
   keeps that folder, whose lifecycle is the scratch plan's
   (`origin/plan/scratch`, `docs/scratch-plan.md`, not reviewed or
   decided). Not decided here; each of these follows:
   - *A.4 `generation` target.* The removal of `spill/<G>/` comes after
     the store's own files, never blocks their removal, but does keep
     the row, with "failed, retrying", if it fails (A.4); it uses a path
     outside `.brain`. Whether it goes through the file helper, which
     today covers Brain-state files, and how the scratch space's own
     writers coexist with it, is open. A `.scratch/` replaced by a
     symlink is refused (not followed) and fails the row, as A.4 says.
   - *A foreign `.scratch/`.* The scratch plan manages `.scratch` only
     when it is absent, empty or marked, and gives the agent no scratch
     directory otherwise (`origin/plan/scratch`, `docs/scratch-plan.md`,
     about lines 375-381). Then no spill folder can be created at all.
     What the override does then (spill to the OS temp directory as
     today, refuse to spill, or truncate) is not decided; the first
     leaves spill files outside every cleanup, as before the answer.
     A foreign `.scratch/` never held a folder, so removal is `ENOENT`
     and no row fails (A.4). Only a `.scratch/` that changed after a
     folder existed (replaced by a symlink, or made unwritable) keeps
     the `generation` row failing for ever (A.4, "a row never expires").
     What then (give up after a bound, tell the person, leave it) is not
     decided.
   - *A.6 startup removal.* The removal of other generations' spill
     folders now runs against `.scratch/`; who creates and empties
     `.scratch/` at startup (the scratch plan recommends emptying it)
     and in what order against A.6 step 5 is open. If the scratch space
     is emptied whole, it already removes the spill, and the rule here
     would be redundant.
   - *A.10 scanner.* It walks `.brain/` and now also `.scratch/spill/`;
     whether it scans all of `.scratch/` (the agent's own files are not
     Carto's to scrub, as the exports are not) is open. Check 17 and the
     reset check follow whatever is chosen.
   - *The guarantee in A.7.* "No Carto-managed file under `.brain`" no
     longer covers the spill. Whether the guarantee is reworded to name
     the spill folder, or the spill is listed as a limit, is open, as is
     whether a reset (`paths.ts:61-76`, which removes only `.brain`)
     removes it.
6. *A spill still being written at a collapse (question 6 (c)).* A bash
   command running when step 7 removes `spill/<G>/` would hold an open
   spill stream. Whether a collapse waits for or aborts such a command
   was not read here; if it can outlive step 7, its file is removed
   under it. UNVERIFIED.
7. *The flat spill layout is the plan's choice, not the person's.* A flat
   `spill/<G>/` with no `tmp-XXXX` has consequences. pi-durable's
   `mkdtemp` makes each spill directory mode 0700 (`mkdtemp`'s default);
   the override must `mkdir` `spill/<G>/` with an explicit mode and
   create each file with an explicit mode, or the per-file privacy is
   lost. And `toFileError`, which pi-durable's `createTempFile` uses to
   return its `Result` shape, is module-local (`env/node.js:72`; the
   only export of that file is `NodeExecutionEnv`, so it cannot be
   imported), so the override needs its own error mapping into
   `Result<string, FileError>`. That mapping is possible from outside:
   `pi-durable/env` is in the package's exports map, and its
   `dist/env/index.d.ts` declares `export declare class FileError` with
   a public constructor `(code, message, path?, cause?)`, and exports
   `ok`, `err` and `toError` (VERIFIED by reading the d.ts).
8. *An older Carto on the same project.* A new Carto takes the project
   lock before anything under `.brain` is read (B.5 step 1, before step
   5's sweep; B.2 rule 9), so a second new Carto never reaches A.6 step 5
   (VERIFIED by reading B.5). An older Carto does not take the lock and
   keeps its editor temp in the OS temp directory; it does not sweep
   `.brain/tmp/`, and the new Carto's sweep does not reach the older
   one's temp. What remains: an older Carto's own live files under
   `.brain` are outside this design (gate D keeps old versions out).
9. *UI strings and the factory.* Two UI strings say "deleted for good"
   (`app.ts:905, 1937`) and `live-session.ts:254` builds a new
   environment per factory call. These are implementation, not
   decisions; they are listed so stage 2 does not miss them.

#### A.10 Acceptance checks

**Setup.** Each check plants a distinct ASCII token, for example
`CARTO-A-<random hex>`, so its UTF-8 and JSON-escaped forms are the same
bytes. Tokens go into a person Chat record, an agent Chat record (with an
archived result holding its call), a Ledger entry, an Atlas node, a pinned
ephemeral item, a tool result, a tool call's arguments while its result is
kept, an archived item, a carry row and a work edit's value. The
**scanner** reads the raw bytes of every file under `.brain/`,
recursively: databases, `-wal`, `-shm`, head revisions, `.tmp-*` and
crash-left files (`.brain/tmp/` included). It also walks `.scratch/spill/`
recursively (provisional, outside `.brain`; see the gaps), and reads
every `pi-output-*.log` file whose path a test result recorded, wherever
it landed, so a spill that escaped the redirect is found. It skips only
`collapse-log.jsonl`, by name. A bash
result long enough to spill gets its own token. Scans run while the Brain
and the live store are still open, as they are when a person looks, not
after a close whose checkpoint would hide what a pass left.

**Controls.** The scanner is trusted only once it has found a token:

- right after T1, before any pass, the token is in `brain.sqlite-wal`;
- with `secure_delete = OFF` (a test seam), a control table holding one
  token row, deleted with no other write before the scan, leaves the token
  in `brain.sqlite` when scanned at check 7's seam, after the checkpoint
  and before the clear (the clear is a write);
- with the checkpoint left out of the pass, the token stays in the WAL;
- after `!d`, the token is in the live store until the collapse;
- check 3's child reports each seam it reaches over a pipe before it is
  killed, and the test fails if the seam was not reached;
- check 7's `/proc/self/fd` probe reports a file the test holds open;
- each check below, except 12, which only repeats others on a second
  target, fails with the code broken on purpose:
  - 1: the `brain` part left out of a pass (the token stays in the WAL),
    and collapse step 7 left out (the token stays in the live store);
  - 2: a marker row written with the deleted record's id (a test seam);
  - 3: the removal and its marker row committed separately (the kill
    between them leaves the item deleted and no row), and the clear
    issued before the work (the kill after the clear leaves the token);
  - 4: the busy timeout not bracketed to 0 around the checkpoint or the
    clearing commit (the timer shows a stall), or `busy` read from `exec`'s
    missing reply (the row clears while blocked);
  - 5: an unlink or `fsync` error treated as success (the row clears and
    the file stays);
  - 6: `SQLITE_FULL` at the checkpoint treated as success (the row clears
    and the token stays in the WAL);
  - 7: the pass unlinking `brain.sqlite-wal` (the spy sees it), and the
    checkpoint run as `PASSIVE` (the WAL is not zero bytes at the seam);
  - 8: the waiting rule removed (the live store is unlinked);
  - 9: the lone-sidecar rule replaced by "delete" (the planted `-wal` is
    gone) and by "keep" (the planted `-shm` stays); the editor-temp sweep
    left out (the planted editor temp survives), and widened to the OS
    temp directory (the planted draft is gone);
  - 10: the readback skipped (a wrong setting opens);
  - 11: cleanup made to append a line to `collapse-log.jsonl` (the spy
    sees it);
  - 13: the clear as a plain `DELETE` without the `epoch` compare, or no
    re-pass;
  - 14: no wait on a `committed` journal's source;
  - 15: no check for a named revision;
  - 16: the call's payload left unrewritten (the token stays in the
    archive row);
  - 17: the spill-directory removal left out of the `generation` target
    (the token stays in the spill file); the override left out; the
    override calling `super`; startup removing the live generation's
    folder; the removal not recursive; the spill removal before the
    store's files; the row cleared although the spill removal failed;
  - 18 and 19: the gate not closing the handle on a throwing `COMMIT`
    (28's queued transaction then commits); the wrapper not converting to
    `BrainUnusableError`, with the backstop switched off by its test seam
    (T1's plain path then deletes `R1`, and 18 fails on `R1`; with the
    backstop on, the backstop masks the delete and 18 fails only on the
    type assertion, which proves less); a process-wide latch in place of
    the epoch token (the reopen's cleanup in 18 is refused); the gate
    not replaying to a late subscriber (18's start-up case hangs); the
    gate re-classifying in the gated state (`onUnusable`
    fires twice, the second time `notSaved`); the gate also firing on
    a callback error (19's plain case then gates); a caller that skips
    the `BrainUnusableError` test and takes its plain path, while the
    wrapper still converts, with the backstop switched off (`R1` is
    deleted, and 18 fails on `R1`); or the latch not set at `close` (a
    call carrying the closed handle's token passes after a reset);
  - 20: the registry entry dropped before `close()` resolves, with no
    `/proc/self/fd` fallback (the pass unlinks an open store);
  - 21: the notice ignoring `deletion` (an expiry's or an edit's pending
    row shows, or a `!d` row does not);
  - 22: the `brain` part left out of a refused start (the token stays in
    the WAL);
  - 23: the `journal_mode` readback skipped on a generation store (a
    rollback-journal store opens silently);
  - 24: the step-7 failure counted as waiting, not failed (the row never
    clears on the clock); the pass stopping at the first failed target
    (the `brain` row's token stays in the WAL);
  - 25: a failure inside the callback classified as unclear (the
    connection is lost where it should stay usable), and a `COMMIT` that
    throws a listed write-failure code still classified unclear once the
    list is confirmed;
  - 26: reset not awaiting the pass (the spy sees the pass touch a file
    after the wipe began);
  - 27: added to a module outside the file helper and the allowlist,
    each alone: a named `unlinkSync` import; a namespace `fs` import; a
    bare `"fs"` import; a `require("fs")`; a dynamic `import("node:fs")`;
    an `open` from `node:fs/promises`;
  - 28: the gate replaced by a flag the wrapper checks after the
    rejection (the queued transactions commit), and the gate setting its
    flag without closing the handle (the cached `get` returns its row),
    each run with the backstop switched off by its test seam, so the gate
    is tested alone;
  - 29: the hook awaiting a promise that never settles, for
    example headless's `queue` or the freeze gate (the child misses its
    deadline; an await of something that settles would not fail it); X1
    without the `finally` around `process.exit`, with an error thrown
    outside the steps (the child lives on); an X1 whose catch writes to
    stderr, with stderr broken (the later steps are skipped); X1 without
    the kill of the execution
    environment's children (the agent's bash child is still alive), and
    the factory returning a fresh instance per call (the bash child is
    not found); X2 without the `SIGHUP`, and with it for one of the two
    editor sites only (the other fake editor's marker is missing); one
    `try` around all of X1's steps (the throwing step's successors do not
    run); and X3 left out (the stderr output lacks the in-flight text);
    the `void` navigation case of H2 belonged to the rejected options (b)
    and (c) and is dropped;
  - 30: the allowlist replaced by a check on the API name (the `RETURNING`
    write through `get` commits); its `;` rule dropped (the
    multi-statement `exec` commits); the comment skipper written with a
    regular expression whose `.` or `\s` stops at `\r` (the `\r` case
    commits and the differential test fails); the check moved into
    `prepare` (the cached write commits); `tx.exec` left working (the
    mid-transaction `COMMIT` case commits); and the `pragma_` refusal
    removed (the `pragma_*` case is accepted and the differential test
    fails);
  - 31: the edit writing no row; the row with `deletion` set; a
    `generation` or `revision` row written; the head rewritten;
  - 32: the compare left out; the compare against the wrong text; the
    copy created under `.brain/tmp/`; a reset or pass removing a changed
    copy;
  - 33: the editor temp left in `tmpdir()`; a draft under `.brain/tmp/`;
    a reset, pass or sweep removing a draft.

**Checks.**

1. **Each path of A.5.** After the pass, the token is in no scanned file,
   except the live store, and the live generation's spill folder, while a
   `generation` row for live waits. After
   the next collapse it is nowhere, the marker table is empty, and the
   notice is gone.
2. **Content-free rows.** No marker row holds the token, the deleted
   record's id, the item's or archive row's id, or an Atlas path.
3. **Kill at each step**, by `SIGKILL` of a child process at a named seam.
   - Inside the removal commit, before `COMMIT` returns: on restart either
     the item is not deleted and there is no row, or both happened; never
     one without the other.
   - After the removal commit and before the pass; after the checkpoint and
     before the clear; between each unlink of a `generation` target; before
     the directory `fsync`: on restart the item is still deleted and the
     row is present, and the next pass removes the token and the row.
   - After the main files' directory `fsync` and before the spill
     removal (a `generation` target whose result's output spilled): on
     restart the row is present, the main store is gone, and the next
     pass removes the spill folder and its token, then clears the row;
     the spill removal and its parent `fsync` come before the clearing
     commit (A.4). The restart for this seam runs with startup's spill
     sweep (A.6 step 5) switched off by a test seam, so the row's own
     retry is what is tested. Made to fail on purpose: the clear issued
     before the spill removal (with the sweep off, the kill leaves the
     folder and no row).
   - After the clear: on restart the item is still deleted, there is no
     row, and the token is gone.
   - At each stop of B.4 e step 7: the same.
   - During a checkpoint, killed from another process while a large WAL is
     being copied: the row stays, and the next start's pass clears it. A
     kill can miss the window and the assertion still holds, so this one
     is manual, not in the suite.
   A kill cannot show a missing `fsync`: the page cache survives it (B.8).
4. **Blocked checkpoint**, with the retry clock injected.
   - Reader: a second process holds a read transaction on `brain.sqlite`.
     A deletion reports done; the row stays; the notice says blocked; the
     token is still in the WAL; other Brain writes succeed. When the reader
     ends, the next retry clears the row and the token is gone.
   - Writer: the deletion commits first. Then a second process takes the
     write lock; the pass meets `busy`; the lock is released; the retry
     clears the row. Nothing is asserted about Brain writes while the lock
     is held: they wait up to the busy timeout and fail
     (`node.js:5, 132, 174`).
   Each attempt returns at once (A.4): a timer firing every 10 ms
   meanwhile never misses more than one tick (E7). Again with the writer
   holding the lock across the clearing commit: the checkpoint has
   succeeded, `BEGIN IMMEDIATE` fails at once, the rows stay, the timer
   shows no stall, and the retry clears them.
5. **Unlink and `fsync` failures**, injected through Carto's file helper and
   by a read-only `.brain/context/` (as in B.8): the row and the notice
   stay, the deletion stays done, and the row clears once the cause is
   gone.
6. **Disk full**, in the suite. Through the file helper: `ENOSPC` on
   unlink and `fsync`. For SQLite: `PRAGMA max_page_count` set just above
   the database's size makes the next growth fail with `SQLITE_FULL`; and
   a child started as `sh -c "trap '' XFSZ; ulimit -f <blocks>; exec node
   …"` gets a write error once a file would pass the limit (E8).
   `max_page_count` can fail the removal commit or the clearing commit, but
   not a checkpoint, which writes only pages already committed; only the
   `ulimit -f` child exercises a failing checkpoint. A removal that fails
   before `COMMIT` changes nothing and reports the deletion failed. A
   failed checkpoint or clear keeps the row, and a later pass finishes. A
   real full file system (a loop-mounted image, which needs root) stays a
   manual check on the desktop.
7. **No live WAL is unlinked.** A spy on Carto's file helper records every
   unlink. Across checks 1–6 it never sees the Brain's `-wal` or `-shm`,
   or the live store's, and before each unlink it reads `/proc/self/fd`
   (present on Linux and Android): no entry has the `st_dev` and `st_ino`
   of the path being unlinked. The registry is not the reference, since
   it is what is being tested. Every
   successful checkpoint returns `busy = 0`, and at a seam between the
   checkpoint and the clear the Brain's WAL is zero bytes. (After the clear
   it is not: the clearing commit writes new frames.)
8. **Waiting rows wait.** A `generation` row for live is never acted on;
   repeated restarts keep the live store and the row.
9. **Leftovers at startup.** A planted unnamed `<G>.sqlite-wal` with no
   main file, and a planted unnamed `<G>.sqlite` with its `-wal`, are both
   kept and reported (B.2 rule 2, A.6); a planted lone `<G>.sqlite-shm` is
   deleted. A file left in `.brain/tmp/` by a killed editor session (a
   planted `message.md` and a swap file beside it) is deleted at startup,
   and a planted file in the OS temp directory, `carto-edit-recovery-*`
   and `carto-scratch-*` included, is left alone. Made to fail on purpose:
   the sweep left out (the planted file survives), and the sweep widened
   to the OS temp directory (the planted draft is gone).
10. **Readbacks.** A test seam that makes `secure_delete` or `synchronous`
    read back wrong makes Carto refuse to open, naming the setting, before
    any Brain read. `journal_mode` follows question 4.
11. **Diagnostics untouched.** With `--logging`, the file-helper spy shows
    that cleanup never opens, writes or unlinks `collapse-log.jsonl`. The
    log's content is never compared or scanned.
12. **Both targets.** Checks 1–4 run in the suite on EndeavourOS and on
    Termux (with `npm test -- --no-limit`, the person's). E1–E4 are
    experiments, not suite tests: they are run by hand once on each
    target before implementation (A.8), and are not in the time estimate.
13. **A deletion during a pass.** At a seam between pass step 1 and the
    clear, a second deletion commits on the same target. Its row survives
    the clear with its new `epoch`, and a re-pass starts and clears it with
    no other trigger: no timer, no new removal, no restart.
14. **A collapse during a pass.** A `generation` row for the live
    generation exists from an earlier `!d`. A pass reads it while that
    generation is live; at a seam after the pass's step 1, a collapse runs
    to T-commit, so the row's generation is now the source of a
    `committed` journal; the seam holds step 7 back. The pass must leave
    the row: the file-helper spy shows no source file unlinked before step
    7's verification of the destination, and step 7 then clears the row.
15. **A named revision.** A planted `revision` row naming the Brain's
    current revision: the pass deletes no file, clears the row and reports
    once.
16. **A deleted call with a kept result.** The token is in the call's
    arguments, and the result is archived; a pinned `read` result of the
    same call keeps only its path. After the deletion's commit no Brain row
    holds the token; after the pass no file does; the result is still
    readable. Depends on gate C.
17. **Bash spill.** A bash command whose output exceeds the tool's limit:
    its spill file is in `.scratch/spill/<G>/` (provisional location; if
    the scratch decision moves it, the check follows the folder the
    override is given), not in the OS temp directory. The child runs
    with `TMPDIR` set to a private empty directory and the test lists
    that directory afterwards: it must be empty, so no `tmp-XXXX` is
    left behind (a before-and-after listing of the shared `tmpdir()`
    would be racy under `--test-concurrency=7`). The files and the
    folder have the explicit modes of gap 7. A failing removal of the
    spill folder (a planted unwritable parent; permissions do not bind
    root, so under root the test plants a symlinked `.scratch/` instead,
    which A.4 refuses) leaves the main store
    already gone, keeps the `generation` row, shows "failed, retrying"
    and the notice, and clears the row on the injected clock once the
    cause is removed, with no new removal and no restart. While that row
    fails, a `brain` row from the same pass still clears and its token
    leaves the WAL: a failed target does not skip the later ones (A.4
    step 2). After the
    result is deleted the file is
    still there (the
    live generation's copies wait), and it is gone after the collapse's
    step 7; a planted file in another generation's spill folder is gone
    after startup; the live generation's folder survives a restart. Made
    to fail on purpose: the override left out (the file lands in the OS
    temp directory and the scanner finds it through the recorded path);
    the override calling `super.createTempFile` (an empty `tmp-XXXX` is
    left in the OS temp directory); startup removing the live
    generation's folder (the file is gone while G is live); the removal
    not recursive (a planted inner directory survives); the spill
    removal placed before the store's files (a planted spill failure
    keeps the main store); the row cleared although the spill removal
    failed (the folder stays and nothing retries).
18. **Unclear commit, committed.** Core protocol only, in process, with
    no host loaded. The Brain's `Base` is a fault-injecting subclass of
    `DatabaseSync`, below `gate(Base)`: its `exec("COMMIT")` runs the real
    `COMMIT` and then throws an error with code `SQLITE_IOERR_FSYNC`.
    Chord's `transaction`, the gate and the wrapper run unmodified. At T1:
    T1's caller receives a `BrainUnusableError` of kind `unclear`; `R1`
    still exists on disk afterwards, in this same process; the file-helper
    spy shows no removal or write by Carto's code after the gate fired,
    and the file helper refuses one carrying the gated handle's epoch
    token when the test asks for it; no marker
    row is written and the pass's timer is not armed; every later Brain
    call rejects with `BrainUnusableError`; `onUnusable` fires exactly
    once, in a later microtask, with `unclear`, and a hook that throws
    changes none of this. A test seam switches the backstop off, so that
    "callers test first" is tested alone: no caller removes or writes
    anything even then. Reopened in the test's process: `R1` is named
    and kept, the item is deleted, and startup reports nothing special.
    The reopen has a fresh token: a planted unnamed revision is deleted by
    its orphan rule and a pass runs and clears a planted row, in this same
    process, while a call carrying the old token is still refused. Again
    at T-commit: no file is touched; on reopening, the journal is
    `committed`, and step 7 rolls forward. A gate in a start-up commit
    that runs after `openBrain` returned (B.5's collapse-journal recovery,
    or A.6's leftover-row commit), before any host subscribed, reaches a
    host that subscribes afterwards (replay).
    A gate during `openBrain`'s own startup transaction makes `openBrain`
    reject with a `BrainUnusableError` of that kind and return no handle;
    the next open succeeds.
    A native `close()` made to throw inside the gate changes none of this.
19. **Unclear commit, not committed.** As 18, but the base's
    `exec("COMMIT")` throws the same error without committing. The caller
    sees `BrainUnusableError` of kind `unclear`; `R1` still exists in
    process; `onUnusable` fires once, not again for Chord's `ROLLBACK` on
    the closed handle. On reopening, `R1` is unnamed and deleted by the
    orphan rule, and the item is not deleted. Again at T-commit: the
    journal is `reserved`, and B.5 rolls back and re-runs. A callback
    error is a plain failure: prepared files are deleted at once and the
    connection stays usable. A base whose `ROLLBACK` throws while a
    transaction is still open gates with kind `notSaved`. Once E8 and E9
    have confirmed A.3's write-failure list, a variant throws
    `SQLITE_IOERR_WRITE` without committing and asserts a plain failure.
    Only E9's real failed sync stays manual.
20. **Registry.** A store whose `close()` is made to reject: while
    `/proc/self/fd` lists it, the pass never unlinks it; once it is not
    listed, the pass does.
21. **Notice rules.** A carry retire's, an expiry's (question 1 (ii)) and
    an edit's (question 2) rows show nothing while pending: no header
    indicator, no status-line message, no stderr line in headless. Made
    to fail, they show "failed, retrying" and the indicator appears. A
    `!d` row for live shows "waiting for the next collapse", with the
    header indicator, and the status-line message and the headless
    stderr line each appear once per state change, not once per frame.
    A collapse that applies only an expiry raises no notice; one that
    also applies a delete mark does (A.3). Made to fail on purpose: the
    notice reading a set `deletion` for an expiry or an edit (it shows
    while pending); the state-change message repeated on every pass.
22. **Refused start.** A start refused at step 6 still runs the `brain`
    part of a pass: the row clears and the token leaves the WAL.
23. **Generation-store readback.** A test seam that makes `journal_mode`
    read back wrong on a generation store's writable open is handled as
    question 4 decides, never silently.
24. **Step 7 failure.** An injected unlink failure in step 7: the row shows
    "failed, retrying", the journal moves on, and the row clears on the
    injected clock with no new removal and no restart. The same pass's
    `brain` row clears meanwhile, and its token leaves the WAL, though
    the step-7 row keeps failing. Made to fail on purpose: the pass
    stopping at the first failed target (the token stays in the WAL).
25. **A real write failure in a removal.** A child started as in check 6
    (`trap '' XFSZ; ulimit -f`), with the limit sized against the WAL's
    current size, not the database's. Two variants:
    - *During the callback.* `PRAGMA cache_size` is set to a few pages and
      the removal changes more pages than that, so the cache spills frames
      into the WAL inside the callback and one of those writes passes the
      limit. The statement throws before `COMMIT` (under `RLIMIT_FSIZE`
      probably `SQLITE_IOERR_WRITE`, not `SQLITE_FULL`; E8). It is not
      `COMMIT`, so it is a plain failure whatever the code. If SQLite
      rolled back on its own, Chord's `ROLLBACK` throws, `isTransaction`
      reports no transaction, and the connection stays usable (A.3).
    - *At `COMMIT`.* A removal smaller than the cache, with the limit
      just above the WAL, so the frames fail to write at `COMMIT`. Until
      A.3's write-failure list is confirmed, Carto stops as in 18; once it
      is, the check asserts a plain failure.

    In either plain case: the deletion is reported failed, prepared files
    are gone, no row exists, and a small Brain write that fits under the
    limit then succeeds on the same connection.
26. **Reset during a pass.** A pass is held at a seam on a failing target;
    reset is requested. The pass ends before `close`, no file under the
    wiped `.brain` is touched afterwards, and the new Brain has no row.
    A planted file in `.brain/tmp/` is gone after the reset, with the
    wipe. A planted spill file in `.scratch/spill/` is not asserted: the
    scratch plan owns it (a gap below). After the reset's `close`, and again
    after a clean close with no reset, a removal, a pass step and a
    Brain-state write that carry the closed handle's epoch token are all
    refused by the file helper (the latch set at `close`, A.3), while the
    new Brain's token works. The Brain's `close` meets a
    checkpoint blocked by another process's reader and returns at once
    (the timer shows no stall).
27. **Every file removal and write goes through the file helper.** The
    spy of check 7 sees only calls made through the file helper,
    `projection-files.ts` (A.4), and today's removals call `fs` directly
    (`collapse.ts:109-112, 159-166`). Matching call names is not sound, so
    the source test works on imports. Outside the file helper and the
    allowlisted modules, a file under `src/` may import from `node:fs`,
    `fs`, `node:fs/promises` and `fs/promises` only these names, by named
    import: from the callback and sync API, `accessSync`, `closeSync`,
    `constants`, `existsSync`, `lstatSync`, `opendirSync`, `readdirSync`,
    `readFileSync`, `readSync`, `realpathSync`, `statSync`, and
    `openSync` when every call passes the literal flag `"r"` (as
    `workspace.ts:135` does); from the promises API, `access`, `lstat`,
    `readdir`, `readFile`, `realpath` and `stat`, and not `open`, whose
    `FileHandle` can write. The test also fails on a namespace or default
    import of any of the four, on `require` or `createRequire` naming
    them, and on a dynamic `import()` of them. The allowlisted modules,
    each with its reason: `compose.ts` (the editor temp), `clipboard.ts`
    (the `/copy` fallback), `app.ts` (edit-recovery drafts and the scratch
    copy), `preview.ts` (its preview tree, `:28, 338, 342, 431`),
    `collapse-log.ts` (an exempt diagnostic, which writes
    `.brain/collapse-log.jsonl`), `config.ts` (`~/.carto/config.json`),
    `workspace.ts` (`.brain/settings.json`) and `paths.ts`
    (`.brain/.gitignore` and the wipe). The allowlist is trusted, not
    enforced: a listed module, `app.ts` included, can still use `fs` on
    any path, and the test checks only imports. The file-helper spy and
    the backstop cover calls through the helper, so they do not see these
    modules' writes, and check 29's H3 does not flag them. A listed module
    that no longer imports a writing name fails the test, so the list
    cannot go stale. `collapse.ts:23` imports `unlinkSync` today; it
    moves to the file helper. Limiting the test to `.brain` paths instead is not
    sound: paths are computed at run time. Writes inside pi-durable or
    SQLite are not Carto's calls; the scans cover their results.
28. **Operations queued behind a gated commit.** The backstop is switched
    off by its test seam, so the gate is tested alone. While the
    transaction of 18 is still in its callback, the test queues three
    operations, since after the open the wrapper refuses an autocommit
    write anyway (check 30): another Brain transaction; a transaction
    whose caller would delete a prepared file on failure; and a top-level
    `get` of a `SELECT` that Chord cached earlier, so it never goes
    through `prepare` again. A queued transaction starts with `exec("BEGIN
    IMMEDIATE")`, which throws on the closed handle, so its callback never
    runs; only the `get` reaches a cached `StatementSync`. All three
    reject with `BrainUnusableError`; no transaction commits, as
    reopening shows; the prepared file still exists; and the clearing
    commit of a pass held at its step 3 rejects the same way, with no
    timer armed. Control: the same operations queued behind a commit that
    succeeds all complete, the `get` returning its row.
29. **Host requirements** (A.3), each child with a hard timeout of 10 s,
    killed and failed if reached. The gate is fired by a background
    commit, a carry retire, through the base of 18.
    - *Every option:* H3, nothing more: the file-helper spy and the
      Brain's reopened state show no write after the gate. The spy sees
      helper calls only, not the allowlisted writers (check 27).
    - *Rejected options (b) and (c), not run:* H2, no unhandled rejection:
      after the gate, the test drives each navigation and palette entry
      point once, with a process-level `unhandledRejection` listener that
      fails the check. Not run under (a), where the child exits before
      any rejection settles.
    - *Exit at once (a):* a child running the TUI with a fake editor open
      (a script that sleeps and traps `SIGHUP`, writing a marker file),
      run twice, once through `composeInEditor` and once through the
      scratch path, `editSourceFile` (X2),
      an agent bash command started through the real execution
      environment (a `sleep` child), a submission in flight and text in
      the input box, and a headless child with a turn paused on the
      freeze gate, with two submissions in flight in one run. Each
      exits non-zero within 500 ms of the gate; leaves the terminal out
      of raw mode; leaves no job process group and no bash child alive;
      the fake editor's marker file shows it received `SIGHUP`; and the
      stderr output holds every in-flight submission's text and the input
      box's. Then X1's steps 1 to 5 are each made to throw in turn, one
      run per step: every run still exits non-zero within 500 ms and
      every other step's assertion above still holds (only the terminal
      assertion is dropped when step 1 throws). One more run has stderr
      closed or broken (EPIPE): the jobs and the execution environment's
      children are still killed, the editors still get `SIGHUP`, and the
      exit comes within 500 ms. The terminal assertion
      needs a pty, and `package.json` has no
      pty library: the child runs under util-linux `script(1)` (`script
      -qec '<child>; stty -a' <log>`), the test reads the typescript for
      the restore sequence and for `icanon` in the `stty` output. Whether
      `script` is on Termux is not verified; without it the pty assertion
      is skipped there and runs on the desktop. E10 covers what the real
      editor does.
    Question 7 was answered (a) on 2026-12-08, so the checks of the
    rejected options (b) and (c) (H2's unhandled-rejection drive and the
    stop-in-place child: standing message, partial answer, no new run,
    no collapse recovery, quit within 1 s) are not run. They are not
    deleted from the record: A.9 describes S1–S6.
30. **The wrapper's statement allowlist.** In process, after the open, each
    of these is refused, through each of `run`, `runCounted`, `get`, `all`
    and `exec` (where the call shape allows it), and the database is
    unchanged afterwards: a `DELETE … RETURNING`; a `WITH … INSERT`; the
    writing `PRAGMA user_version = 7` and `PRAGMA journal_mode = DELETE`;
    a statement with a leading comment, odd case and leading whitespace
    in front of a write; `"SELECT 1; DELETE …"` and `"…; COMMIT"` as one
    call; `END TRANSACTION`; bare top-level `BEGIN`, `COMMIT`,
    `ROLLBACK`, `SAVEPOINT x` and `RELEASE x`; `ATTACH`, `VACUUM`,
    `PRAGMA writable_schema = ON` and `EXPLAIN SELECT 1`; a write whose
    text was first prepared
    inside a transaction and is now called at the top level (the cached
    statement); `"-- x\rSELECT 1\nDELETE FROM t"`, with `\r`, and again
    with `\v`, U+2028 and U+2029 in place of `\r`; a leading `\v` or
    U+2028 before a write; an unterminated `/*`; U+0000 in the text;
    `"SELECT * FROM pragma_user_version(7)"` and the same in odd case;
    and, inside a transaction, `tx.exec(…)` of any text, which throws,
    and `tx.run("INSERT …; COMMIT; INSERT …")`, after which nothing
    committed before the transaction's own `COMMIT`. The allowed set
    still works: `SELECT`, `PRAGMA wal_checkpoint(TRUNCATE)`, `PRAGMA
    busy_timeout = 0`, with leading whitespace (the five characters above)
    and a comment, in odd case, and one trailing `;`. The openBrain
    startup transaction (DDL, `INSERT OR IGNORE`) works, and a Brain
    opened with the helper's statements passes with no equality list.
    **A differential test:** every text the normaliser accepts, from
    the cases above and from a fixed-seed generator that mixes the
    whitespace and comment characters, quotes and `;` into `SELECT`
    texts, runs against a scratch database, each text through `exec`,
    `run`, `get` and `all`. It must leave `total_changes()` unchanged,
    and a second connection's `data_version`, `schema_version` and
    `user_version` unchanged. A generation store's wrapper (A.4) is not
    tested for the allowlist: it has none. A test that `PRAGMA
    secure_delete = ON` and `PRAGMA quick_check` pass through it keeps
    that so, and another that `SqliteStorage.open` succeeds through it,
    its migrations running through `tx.exec` on a working handle, keeps
    the generation stores openable.
31. **A quiet edit cleanup** (question 2). A token in a record that is
    already in the live store and in the head revision (the test puts it
    there first, by a collapse that makes the record a head record, then
    adds a live-store entry for it). Edit the record to other text.
    The scan of this check covers the Brain's files only (`brain.sqlite`,
    `-wal`, `-shm`); the live store and the head revision are not part
    of it, and a separate assertion shows they still hold the old token
    (SPEC §5.6). Control: right after the edit's commit and before its
    pass, the old token is in `brain.sqlite` or in its WAL. Either place
    counts: in WAL mode a commit writes frames to the WAL and not to
    `brain.sqlite`, so the old text sits in the database file until a
    checkpoint copies the zeroed pages over it, and which of the two
    holds it depends on earlier checkpoints, which the test does not
    control. The scanner is trusted only once it has found the token
    there. The edit's commit writes one `brain` row, `deletion` unset,
    no `generation` and no `revision` row, holding no token and no id.
    After the pass the Brain's files hold no old token. No notice appears
    while the row is pending (check 21). Made to fail on purpose: the
    edit writing no row (the token stays in the Brain's files); the row
    written with `deletion` set (the
    notice shows); the edit also writing a `generation` or `revision`
    row (the test counts rows by kind); the edit rewriting the head (the
    head's revision id changes).
32. **Scratch copy** (question 5 (ii) (d)). With a fake editor script
    that leaves the file alone, the copy and its `carto-scratch-*`
    directory are gone after the editor exits. With one that changes it,
    the copy stays, and the status line says it is the person's. With
    that changed copy left in place, the test then restarts Carto
    (startup's sweep), runs a pass, and runs a reset: the changed copy
    is still there after each. The copy is created under `tmpdir()`, and
    the test asserts that no scratch copy is ever under `.brain/`. With
    the child killed while the fake editor
    runs, an unchanged copy remains (the A.7 limit). Made to fail on
    purpose: the compare left out (an unchanged copy stays, or a changed
    one is deleted); the comparison against the wrong text (a changed copy
    is deleted); the scratch copy created under `.brain/tmp/` (startup's
    sweep deletes a copy that has become the person's); a reset or a pass
    that removes the OS-temp copy (the planted changed copy is gone).
33. **Where the files live** (questions 3, 5). The editor temp is made
    under `.brain/tmp/`, not under `tmpdir()`; an edit-recovery draft
    (forced by a failing edit) and a scratch copy are made under
    `tmpdir()`, never under `.brain/`, and a draft is not removed by
    startup, by a pass, or by a reset. Made to fail on purpose: the editor
    temp left in `tmpdir()` (the planted-file sweep of check 9 would not
    find it); a draft written under `.brain/tmp/` (the startup sweep
    deletes it); a reset that removes a draft (the planted draft is
    gone); a pass or the startup sweep that removes a draft in the OS
    temp directory (likewise).

**Time.** By estimate, not measured. Every retry uses an injected clock,
so no check sleeps. One cost per child process is used throughout: a
child that loads Carto's storage and session modules, about 150–300 ms on
the desktop, from spawn to its seam.

- **Gate A, in process,** on temporary Brains: checks 1, 2, 5, 7–16,
  18–24, 26–28, 30–33, and 29's in-process part (H3). Perhaps 2–3
  seconds; checks 31–33 add little in process.
- **Gate A, kill and helper children.** Check 3 keeps one seam per
  distinct durable state: inside the removal commit; after it, before
  the pass; after the checkpoint, before the clear; after a generation
  target's first unlink; after its main file, before the directory
  `fsync`; after that `fsync`, before the spill removal; after the clear;
  and inside step 7's unlinks. Eight children;
  each restart reopens in the test's own process. Check 4, three helper
  processes; check 6, one; check 17, one real bash command; check 25,
  two; check 26, one helper reader; check 32, two fake-editor children
  (one leaves the file alone, one changes it) and one killed while the
  editor runs; check 33, one. Twenty children: about 3–7 seconds, at the
  per-child cost of the original fifteen (2–5 seconds).
- **Gate A, check 29's host children,** costed apart because they load
  the TUI and a pty: a TUI child with a fake editor and a headless
  child, each perhaps 0.5–1 second, so 1–2 seconds (question 7 (a); the
  stop-in-place child of rejected option (b) is not run).
- **Gate B (B.8).** B.8 gives no figure. A rough count from its text:
  about 35 groups, the two collapse groups with a stop at each of steps
  1–10 and between carry writes, for perhaps 100–150 children: 15–45
  seconds, plus perhaps 3–5 seconds in process.
- **Today's suite:** about 3 seconds of tests after a 1.9-second build
  (§D, target verification).

Run one after another, the tests would take
(2–3) + (3–7) + (1–2) + (15–45) + (3–5) + 3, about 27–65 seconds. Every
child has a hard timeout and is killed and failed when it is reached,
so a hang fails its check instead of the
budget. The guard runs `node --test --test-concurrency=7`
(`test/guard.mjs:68`): up to seven test files at once, each in its own
process. It runs only the top-level `test/*.test.mjs` files not in its
`grouped` set (`test/guard.mjs:26-34`), eight today, and some of those
are long. So the seven-way spread holds only if the new checks go into
at least seven new top-level files of similar length, outside `grouped`.
With that, on a desktop with at least seven free cores, the tests take
about a seventh of the total plus the longest file's excess: perhaps
5–11 seconds, after the build's 2. So **about 7–13 seconds** in all,
within the budget (25 seconds since 2026-12-21), with no check dropped. The assumptions are
unmeasured: the per-child cost, the core count, and an even spread over
files. Check 16 waits for gate C. No
figure is given for Termux; it runs under the person's `--no-limit`.
Manual: check 3's kill during a checkpoint, E9, and the real full file
system.

**Open item for the implementation-plan stage (§6, stage 2).** Measure
the suite once the checks exist. If it misses 25 seconds, AGENTS.md §5
says improve or drop, never raise the budget, and the owner decides. The
facts they will need: the measured time per file and per child; whether
a slimmer child entry point (storage and collapse modules only, no TUI
or providers) closes the gap; and what coarser kill checks in B.8 would
lose, one stop per distinct durable state instead of one per step, which
is a change to B.8 (A.6, change 18).

What these checks cannot prove is what B.8 says: process kills test
ordering and idempotency, not power loss; and a raw scan of Carto's files
says nothing about blocks the file system or the device still hold (A.7).

### B. Cross-store and projection recovery

Specify and validate recovery of an interrupted operation across the Brain DB,
Pi generation DB and projection files. Do not assume that independent WAL
databases share an atomic commit. Source inspection found a possible
same-generation window between the Brain commit and the two independently
renamed snapshot files, and a collapse power-loss durability question around
`NORMAL` SQLite synchronization and separately created files. These are
reasoning findings, not reproduced crashes.

The plan needs a state machine for edit, apply-now, same-generation unpin,
collapse and pending restore; durable ordering, retries, ambiguous/missing
files and preservation of the only recoverable copy must be explicit. `FULL`
synchronization may strengthen SQLite commits but does not by itself establish
durability of both databases, projections, renames and directories. Validate
process interruptions and I/O failures at transition boundaries, and state what
such checks cannot prove about actual power loss on each platform. Preserve
frozen-head selection and prompt prefix.

**Decision (person, 2026-12-04): `synchronous = FULL`.** A commit that has
returned must survive a power loss or OS crash, so a reported deletion is
permanent and cannot reappear. Today Pi defaults to `NORMAL` for both the
Brain and the live generation store (`src/runtime/brain-store.ts`); the new
format sets `FULL` on every Carto-managed database. Snapshot files, renames and
directories still need their own fsync ordering, which the recovery state
machine above must specify.

**Status: design drafted from source reading (2026-12-04). Not implemented,
not exercised, and the questions at the end of this gate are open.** Nothing
below has been run; every claim about today's code cites the function it was
read from.

#### B.1 What today's code does at each boundary

Read from the source, not reproduced:

- **Snapshot pair.** `writeSnapshot` (`src/runtime/projection-files.ts`) writes
  two `.tmp-<pid>` files and renames Markdown, then JSON, with no `fsync` of
  either file or of `.brain/context/`. A stop between the renames leaves a new
  Markdown beside an old sidecar. `rewriteHeadSnapshot` (`src/runtime/collapse.ts`)
  overwrites the live generation's pair in place, reading the old sidecar for
  the frozen Chat selection (`chat`) and the old Markdown for prefix order.
- **Record apply-now.** `applyRecordActionNow` (`src/runtime/live-session.ts`)
  commits the Pi omit (`applyOmitNow`) first, then the Brain action
  (`applyRecordAction`), then rewrites the head. Three independent commits, no
  journal.
- **Ephemeral apply-now and same-generation unpin.** The Context-view path in
  `src/ui/app.ts` (the `partId === "ephemera"` and `"transcript"` branches)
  does up to five separate commits: `archiveEphemeral`, `applyOmitNow`,
  `ephemeral.unpin`, `ephemeral.delete-mark`, `rewriteHeadSnapshot`.
- **Edit.** `editLiveChat` / `editLiveWork` already journal: the Brain
  transaction (`beginChatEdit` / `beginWorkEdit`) runs inside the Pi commit
  callback, then `finishPendingEdit`; `recoverContextEdit` and the
  `beforeRequest` hook in `src/runtime/carto-extension.ts` finish or re-admit
  it, keyed by a random `operation` id. The journal row stores `before` (the
  old contribution, so the old text) and `messages` (the new one).
- **Restore.** Collapse-committed ephemeral restores are archive rows with
  `restorePending` (`applyCollapse`). `openLiveSession` retries them only
  **after** `harness.resume()` and only when no run is active, with Pi
  `requestId` `carto.restore:<item id>`. The archive view's apply-now restore
  (`archiveView.onApplyNow`) writes to Pi and then calls `restore-complete`
  with no journal; a stop between them leaves the item in both places.
- **Collapse.** `performCollapse` reserves `collapse_journal`, writes the
  snapshot, creates an empty store, commits the sweep with `committed = 1`, and
  `recoverCollapse` deletes the source. The carried inputs exist only in the
  `carry` array of `collapseLiveSession`, which aborts the source run **before**
  the journal is reserved and admits them **after** the source is gone (§5.2).
  The automatic-collapse System Chat is a separate `brain.apply` with a
  time-stamped id, outside the sweep transaction.
- **Ordinary input.** `submitInput` commits a person Chat record to the Brain,
  then admits the input to Pi. A stop between them leaves a recorded message
  the agent never received.
- **Durability.** Chord's `openNodeSqliteDatabase`
  (`node_modules/@earendil-works/chord/dist/sqlite/node.js`) always sets
  `synchronous = NORMAL`; `openBrain`, `openLiveSession` and the destination
  creation in `performCollapse` keep it.
- **How the head reaches the model.** The `carto-context` section reads
  `markdownPath`, fixed when the session opens (`createCartoExtension` in
  `carto-extension.ts`; `openLiveSession` passes `paths.markdown`). Pi renders
  sections in the generation task's `prepare` phase, before the
  `beforeRequest` hook (`pi-durable/dist/harness/generation.js`), and records
  changed sections as `pi.system` entries (`planSystemEntries`,
  `dist/harness/prompt.js`). If the read throws, Pi keeps the last text shown.
  `separateFrozenHead` in the `beforeRequest` hook then moves that section
  text into the first user turn.
- **Unpinned head ephemera are never archived.** `ephemeral.unpin` removes the
  item from the Brain (`src/domain/brain.ts`). The head's `ephemeralItems` come
  only from pinned Brain items (`projectContext`, `src/domain/projection.ts`).
  The sweep reads only the generation's store (`performCollapse`). So an item
  pinned in an earlier generation and unpinned in this one is shown by the head
  until collapse, and then goes nowhere. That breaks SPEC §4 step 2. Any
  head rewrite in the same generation drops it at once.
- **Collapse owner.** `recoverCollapse` treats the journal's owner as dead
  only on `ESRCH` from `process.kill(pid, 0)`. On Android, signalling another
  app's pid gives `EPERM`, which reads as alive. A pid reused after a reboot
  also reads as alive. Either way the journal is never recovered and the
  project never opens.
- **Person messages in the sweep.** `performCollapse`'s `isRecordedPerson`
  decides which person messages are already Chat by counting equal texts.
- **Today's pending-edit guard does not stop a request.** The `beforeRequest`
  check in `carto-extension.ts` throws when an edit is unplaced. Pi's
  `hooks.each` catches the throw and reports it (`scheduler.js`), and the
  request goes out with `view.messages` (`generation.js`).
- **What a collapse carries.** `unansweredInputs` carries the inputs of a
  failed run only when the failure is `model_error`. Inputs of an
  `interrupted`, `restart_limit` or `turn_limit` run are dropped. Its inbox
  part does not skip state blocks: a queued `STATE_BLOCK_MARKER` input is
  carried as if the person had sent it (`live-session.ts:1146-1151`; only
  the failed-run part skips it, `:1141`). `collapseLiveSession` computes
  `carry` only for an automatic collapse. A person collapse drops queued
  messages with a status line (`app.ts`).
- **Carry delivery.** `collapseLiveSession` admits the carry one input at a
  time (`live-session.ts:1244-1245`). The first is admitted to an idle
  conversation, so it is placed at once and starts a run
  (`submissions.js:258-262`). The others queue behind that run. A steer is
  placed at its first boundary, `postTools` or `final`; a follow-up only at
  `final` (`inbox.js:45`). The first request sees only the first message.
  The carry is admitted even when paused; only the state block waits for
  unpause.
- **A stop keeps queued messages.** `Ctrl-X` calls `interruptRun`
  (`live-session.ts:979`), which aborts only the run task
  (`harness.abortTask`). The run's own inputs settle `unanswered` with reason
  `aborted` (`generation.js:331`), and `endRun` records `runFailure` with that
  reason (`live.js:73-101`). Queued inputs stay in the inbox: Pi withdraws them
  only on a conversation abort or an abort cascade (`withdrawInputs`,
  `scheduler.js:488, 891`). The abort handler calls `endRun` and no boundary
  (`generation.js:305-333`), so no new run starts.
- **A failed run strands queued messages the same way.** Every failure but
  an abort ends through `endFailedRun` (`generation.js:377, 423, 447, 481,
  496, 694, 1043`: `model_error`, `interrupted`, `restart_limit`, `no_model`,
  `nothing_to_answer`, `turn_limit`). It places a boundary only when
  `prepareFailure` returned one, which happens only under
  `afterFailedRun: "continue"` (`generation.js:501-522`). Carto sets no
  `afterFailedRun` (`live-session.ts:254`), so Pi's default `"keep"` applies
  (`agent.js:61`): the queued inputs stay queued, nothing is withdrawn, and
  no run starts until the next admission. Pi's README says the same: queued
  items "stay in the inbox until the next input, queued write, or continue
  places them" (pi-durable README, "Queued inputs after a failed run" and
  Busy Conversations). A `faulted` or `orphaned` run is
  ended by the scheduler's cleanup, which calls `endRun` and no boundary
  either (`settleSchedulerOutcome`, `live.js:215-256`).
- **The UI calls a stranded queue "running".** Each sent message holds
  `beginSubmission` until its submission settles and the run ends
  (`app.ts:2003-2022`). `RunActivity.running` is true while any is held
  (`run-activity.ts:9-11`). A queued message that nothing places never
  settles, so the header says "running" with no run, and `Ctrl-R` is not
  offered (`available: () => !state.running || …`, `app.ts:2809`).
- **Any idle admission places kept inputs.** When the conversation is idle and
  its inbox is not empty, any submission, a write included, is queued and then
  placed by a `final` boundary together with every queued input, and a run
  starts (`admitSubmission`, `submissions.js:221-244`). So a kept message is
  placed by the person's next message, `Ctrl-R`'s state block, a sleep wake or
  a tree read (`sleep-task.ts:71`, `tree-read-task.ts:17`), or one of Carto's
  own writes: an apply-now omit, a restore, an edit.
- **A queued input has no entry.** Its entry is appended only when it is
  placed (`appendInput`, `inbox.js:65, 76`). `harness.abortSubmission`
  (`harness.js:212`, `submissions.js:104-116`) withdraws a queued one and
  settles it `unanswered` with reason `aborted`: the same status a stop gives
  a run's inputs. It withdraws even an `onAbort: "keep"` input.
- **Agent Chat text in the archive.** The sweep skips a `chat` call part
  (`ephemeralPartsOf`, `collapse.ts:475`) but archives its result. The
  result's restore payload is `[callMessage, result]` (`collapse.ts:302-303`),
  and `callMessage` holds the call's `arguments.text`, which is the Chat text
  (`tools.ts:335-336`). When an edit removed the call, the original call is
  used (`collapse.ts:266, 279`). Deleting the Chat record leaves that copy in
  the archive.
- **A head rewrite takes every pinned item.** `rewriteHeadSnapshot` keeps
  the frozen Chat selection from the sidecar, but passes no ephemera choice
  to `projectContext` (`collapse.ts:802`), which shows every pinned Brain
  item (`projection.ts:155`). So an item pinned in this generation enters
  the head at the next same-generation rewrite.
- **The frozen selection lives only in the sidecar.** The head's Chat
  selection (`chat`) and part order exist only in the sidecar JSON
  (`rewriteHeadSnapshot` reads them back, `collapse.ts:795-804`). The Brain
  does not hold which records a head froze.
- **A writable open creates a missing store.** Chord's writable
  `openNodeSqliteDatabase` makes the directory and opens the path with
  `new DatabaseSync` (`chord/dist/sqlite/node.js:177-178`), which creates an
  empty database when the file is gone. `openLiveSession` opens the live
  store this way (`live-session.ts:189`).

#### B.2 Rules every operation follows

1. **One decision point.** Each operation has exactly one commit at which it
   happens. Before that commit, recovery rolls back by deleting only things
   nothing names. After it, recovery only rolls forward. For every operation
   except ordinary input, the decision point is a Brain transaction. The Brain
   holds the person's records, the archive and the journals, and independent
   WAL databases are never treated as committing together. **Exception:** for
   ordinary input (B.4 f) the decision point is Pi's admission. Until then the
   Brain holds no content, and its marker exists only so recovery can finish
   or report the input.
2. **The Brain names what is live**: the live generation and the id of its
   current head revision (B.3). A Carto file that neither the Brain nor a
   journal names is never trusted. If it is derived (head files, `.tmp-*`
   files), recovery deletes it. A Pi store that is not named is preserved and
   reported, because it may hold the only copy of live messages (today's rule
   in `reconcileGenerations`). The destination files of a `reserved` or
   `rolled-back` journal are named only so rollback can find them: rollback
   deletes them, and only a `committed` journal's destination is trusted
   (B.4 e, "Re-running").
3. **Durable before named.** Every file a Brain commit will name is written,
   `fsync`ed, and its directory `fsync`ed before that commit starts.
4. **Successor durable, and in use, before the predecessor is destroyed.** An
   old head revision is unlinked only after the Brain commit naming its
   successor has returned under `FULL`, and only once no render can still read
   it (B.4 a, step 5). A source generation is unlinked only after the collapse
   commit has returned and the destination's files are durable. Unlinks are
   followed by a directory `fsync`.
5. **Identity is minted, never matched.** Each operation gets a random
   `op_id` before anything is written. Every Pi write it makes carries a
   `requestId` derived from that id. Pi returns the existing submission for a
   repeated `requestId` (`admitSubmission`,
   `pi-durable/dist/harness/submissions.js`), but it reports an existing
   `unanswered` submission as `done`. A retry therefore reads the
   submission's real status before treating it as delivered. No step
   identifies an input, record or item by text equality. This includes the
   sweep: a person entry is matched to its Chat record by the `chatRecordId`
   in its `carto.user` entry data, replacing `isRecordedPerson`'s text count.
6. **Journals are content-free**, except a work edit's new value and carried
   inputs (B.4 c, e). Those rows are deleted when their work is done. The
   deletion sets the gate A cleanup-pending marker, so their freed pages and
   WAL frames are cleaned like any deleted record.
7. **The model never sees a state that a committed decision has superseded.**
   Recovery cannot run before Pi resumes (B.5). Instead, every request is
   rewritten by Carto's `beforeRequest` hook, and Carto's gated model wrapper
   sends it only on the hook's positive approval of those exact messages
   (B.5). The sweep
   applies committed operations the same way (B.4 e).
8. **Operations queue; conflicts are refused narrowly.** Unfinished
   operation rows form a queue per generation (B.5, "Several operations at
   once"). While a row is unfinished:
   - refused: any Brain write that names one of the row's targets. That means
     that record, its marks, that pin or delete mark, that archive item, or a
     carry row bound to it. An edit is refused too unless the session is idle
     (today's rule).
   - allowed: every other Brain write, further apply-now operations, and a
     collapse, whose sweep applies the rows (B.4 e).

   Between prepare and T1, a Brain change makes T1's stale check fail. The
   operation is then prepared again, at most a few times before it reports.
   This replaces today's `requireNoPendingEdit`, which blocks every
   `brain.apply` (`brain-store.ts`).

   **During a collapse, person actions wait or are refused; none races
   it.** The window opens when the collapse is asked for: `runCollapse`
   sets `state.collapsing` before the collapse's turn in the `admitting`
   chain (`app.ts:1865-1867`). It closes when step 8's writes are in
   (B.4 e). Per question 10 the rule is exact:
   - **Wait**, queued behind the collapse in the `admitting` chain and then
     acted on in the new session, in the order pressed:
     - sending a message, as today (`runSubmission` admits through
       `admitting`, `app.ts:2008`);
     - `Ctrl-X`, both the first press (stop) and the second (Cancel), as
       today (`app.ts:2791-2794`, "a stop pressed during replacement
       targets the newly opened session"). After the collapse the press is
       judged by state (question 8 (i)) against the new session. Per
       question 14 a Cancel that waited drops nothing (B.4 i);
     - a delete of a Brain record or an ephemeral item, as a mark or
       applied now, from the Context view, Atlas, Ledger or the archive
       view. In the new session it acts on what the collapse made of the
       target: a carried message's entry, a head record, or an archive row;
     - a pause or unpause (below);
     - a model switch. Today nothing guards it (`switchModel`,
       `app.ts:2186`), so it can configure a session that is closing.
   - **How a delete waits.** Today Context, Atlas and Ledger actions go
     through `queueContextAction`, which refuses while `state.collapsing`
     (`app.ts:1260-1270, 1292`). Archive-view actions go through
     `queueArchiveAction`, which has no such check (`app.ts:857-863`). The
     collapse holds its `admitting` turn while it awaits
     `contextActionQueue` (`app.ts:1908`), so a delete appended to that
     queue whose action called `admitting` would deadlock. The rule:
     - a delete pressed while `state.collapsing` is parked on `admitting`
       only, never appended to `contextActionQueue` or
       `archiveActionQueue` while the collapse runs;
     - its turn comes after the collapse's (`state.collapsing` is cleared
       in `collapseNow`'s `finally`, `app.ts:1964`). The turn appends the
       action to its view's queue directly, past the collapsing check, and
       does not await it. A collapse asked for meanwhile has set
       `state.collapsing` again, and would otherwise refuse the delete;
     - no action on either queue calls `admitting`. Today only the
       collapse, a send and `Ctrl-X` do (`app.ts:1867, 2008, 2794`). So a
       collapse that awaits the queue never waits on its own turn.
     - the parked delete records what was pressed (part, target id, mark
       or now) and **re-resolves the target at its turn**. The collapse
       may have moved it: a swept ephemeral item becomes an archive row
       with the same id (B.4 b), and a record marked for archive moves to
       the archive. Today `markRecord` resolves an ephemeral item only in
       the frozen head or the live store (`app.ts:1186-1241`), so it would
       say "that item is no longer in the live context" and do nothing.
       At its turn the delete acts on whichever exists: the live item or
       record, as today; else the archive row with that id, where a mark
       becomes the archive's delete mark, and a delete-now becomes that
       mark and the drop in one Brain transaction (today a drop needs the
       person's mark first, `app.ts:899-903`). A target found nowhere was
       already deleted by the collapse, and the status line says so;
     - the status line says "delete waits for the collapse" when a delete
       parks. Further presses park behind it in press order. The archive
       view's `d` `d` keeps working: the view arms the item at the first
       press (`archive-view.ts:139-152`) and keeps the arming across
       refreshes while the selection stays (`:180-196`), so the second
       press calls `onApplyNow` and parks after the mark; its turn finds
       the mark.
   - **How a pause waits.** Today `runPause` is not guarded (`app.ts:2103`).
     `togglePause` acts on `state.session` (`live-session.ts:880-925`):
     during a collapse that is the source. Before T-reserve it races the
     collapse's own `interruptRun` and `freeze.abandon()`; after
     `closeLiveSession` it fails. The flag the collapse copies is read once,
     at T-reserve (`live-session.ts:1184`), so a later press would be lost.
     A pause or unpause pressed during a collapse therefore waits in
     `admitting` like `Ctrl-X`, and its `togglePause` then acts on the new
     session. A pause that waited through a carry finds the carry's run and
     holds or interrupts it, as a pause does today.
   - **Refused** with "collapsing — hold on": `Ctrl-R` resume
     (`app.ts:2121`), and every other action that writes the Brain or Pi:
     archive and restore (applied now or as marks), other marks and their
     withdrawal, pins, and opening an editor. Today the Context, Atlas and
     Ledger ones are refused by `queueContextAction`, and the editors'
     checks throw (`app.ts:2427, 2530, 2567`). The archive view's restore,
     pin, apply-now and withdrawal are not checked today
     (`queueArchiveAction`); they gain the same refusal. B.6 lists this
     split as the body's reading of question 10.
   - Actions already in `contextActionQueue` when the window opens are
     drained by the collapse before T-reserve, as today (`collapseNow`
     awaits the queue, `app.ts:1908`). Archive-view actions already queued
     are drained too: the collapse also awaits `archiveActionQueue`, which
     it does not do today.
   - **Headless.** Lines run one at a time; sends and `/collapse` run inside
     `exclusive` (`headless.ts:442-454`), and the read loop awaits a send's
     whole run (`headless.ts:450-472`). An automatic collapse runs from the
     session watch, inside `exclusive` but outside the read loop
     (`headless.ts:274-276, 226-245`). Its `settle` keeps `exclusive` through
     the run the collapse starts, so waiting on `exclusive` would hold a
     line until that run ends. There is no `Ctrl-X` or Cancel. `/model` and
     `/pause` run outside `exclusive` (`headless.ts:363-377, 408-440`) and
     today race such a collapse, as does `/resume` in its held-stream
     branch (`headless.ts:381-389`). Instead, the driver keeps a promise for
     the collapse that is pending or in progress:
     - it is opened synchronously in the session watch, before
       `exclusive` is queued, whenever the session holds a collapse
       request (`collapseRequested`, the field `settle` reviews,
       `headless.ts:232`), as the TUI sets `state.collapsing` before its
       `admitting` turn. `settle` opens it too, before it calls
       `runCollapse`, if none is open. It resolves when `runCollapse`
       returns, or when `settle` decides not to collapse; never later, so
       nothing waits for the carried run that `settle` then follows
       (`headless.ts:239-240`). So the wait for `exclusive` is covered;
     - the watch fires only after a run ends, so a line can arrive between
       the run's end and the callback. `/model`, `/pause` and `/resume`
       therefore also check `session.state.collapseRequested`
       synchronously, **and only when no run is live**: if it is set and
       no promise is open, the command opens it and queues the same
       `settle` the watch would, then awaits it;
     - the agent also sets `collapseRequested` in the middle of a run
       (the `collapse` tool, `tools.ts:608`; an overflow,
       `carto-extension.ts:552`). While that run is live the commands act
       at once on the current session, as today: a pause must reach a
       working agent. The collapse cannot start before the run ends, and
       `settle` awaits any such command still in flight before it calls
       `runCollapse`, so the command never acts on a closing session. It
       learns of them through a tracked set: each of `/model`, `/pause`
       and `/resume` adds its promise to the driver's in-flight set when it
       starts acting on a session, and removes it when it settles; `settle`
       awaits every promise in the set, failures included, right before
       `runCollapse`;
     - `/model`, `/pause` and the held-stream `/resume` await it, not
       `exclusive`, and then read `session` afresh, after `settle` has
       reassigned it (`headless.ts:239`), so they act on the new session.
       A held stream cannot exist across a collapse, so `/resume` then
       finds nothing held and takes its ordinary path. `/mode` writes
       project settings, not the Brain or Pi, and is unaffected.

   The agent writes nothing in the window, because no run is live (B.4 e,
   step 2). The collapse thus computes from a Brain that cannot move under
   it, delivery never races a delete, and no P targets a closing Harness.
   Rows queued before the collapse are applied by its sweep, as above.
9. **One Carto process per project.** This is enforced by a lock that cannot
   outlive its process, keyed on the project root's real path and taken
   before anything under `.brain` is read (B.5). Pid liveness is not used.
   The lock excludes only Cartos that take it. An older Carto does not, so
   it can still open the same project beside a new one. Keeping old
   versions out must come from gate D (the version check) or §5.1 (the
   old-folder check), not from this lock.

**Dependency mechanisms relied on (AGENTS.md §2):**

- Chord's `NodeSqliteDatabase.transaction` (`BEGIN IMMEDIATE` … `COMMIT`,
  `ROLLBACK` on throw) and its `close()` checkpoint, in
  `node_modules/@earendil-works/chord/dist/sqlite/node.js`.
  `openNodeSqliteDatabase` sets `NORMAL` unconditionally, and `synchronous` is
  per connection. Carto therefore runs `PRAGMA synchronous = FULL` after every
  writable open: the Brain in `openBrain`, the live store in
  `openLiveSession`, and the destination creation in `performCollapse`. In WAL
  mode, `FULL` syncs the WAL at every commit
  ([SQLite `synchronous`](https://www.sqlite.org/pragma.html#pragma_synchronous)).
- Pi-durable's `requestId` deduplication, which `submit` and `admit` share
  through `admitSubmission` (`dist/harness/submissions.js`), and
  `Tx.submissionByRequest` (`dist/session/transaction.d.ts`).
  `harness.submission(id)` reads the real status.
- Pi-durable `admit(tx, draft)` inside `conversation.commit`, once per commit
  (README), as `admitInput` uses it today.
- Pi-durable's `beforeRequest` hook may replace the messages of one request
  (README, hooks; `generation.js` `request` phase). Carto's hook already does
  this to move the head (`separateFrozenHead`). A throw from it is caught and
  only reported (`scheduler.js` `hooks.each`), so it is not an enforcement
  point. `HookApi` offers `entry` and `entries` over raw history
  (`dist/harness/types.d.ts`), not the context view.
- Pi-durable placement rules (README, submissions; `generation.js`,
  `inbox.js`):
  - a write with `model` or `edits` waits for a `postTools` or `final`
    boundary, or the next admission;
  - an idle write is placed at once;
  - an abort places nothing, and queued writes "stay for later placement";
  - `conversation.abort()` withdraws queued inputs unless they were
    submitted with `onAbort: "keep"` (`withdrawAbortedInputs`). Carto does
    not use `keep`, and does not need it. Under question 4 a stop aborts only
    the run task, which withdraws nothing (B.1). A Cancel withdraws by
    submission (B.4 i). The only conversation abort is a collapse's step 3,
    and the carry rows stand for what it withdraws.
- Pi-durable's idle `write` with `model`, appended at once without a run
  when the inbox is empty (`submissions.js:221, 247-257`), and its
  `continue` submission, which starts one run on the context as it is and
  is rejected when busy (`submissions.js:207-218`; README, submissions).
  Both are deduplicated by `requestId` before any other check
  (`submissions.js:171-178`). Carry delivery uses them (question 9).
- Pi-durable's `harness.abortSubmission(id)` (`harness.js:212`), which
  withdraws one queued submission and reports `already_placed` or `settled`
  otherwise (`submissions.js:104-116`). Unlike submit, admit, abort and wait,
  it does not call `tasks.resume()`.
- **Process lock.** Chord implements one that the kernel releases with its
  holder: an abstract Unix socket on Linux and Android
  (`chord/dist/node/workers/lock.js`, `processLock`). It is **not exported**:
  `@earendil-works/chord/workers` re-exports only `base`, `child` and
  `workers` (`dist/node/workers/index.d.ts`). Carto uses the same mechanism
  directly: `node:net` listening on `\0carto-<hash of the project root's real
  path>`, held for the whole session. Abstract sockets are per network
  namespace; Termux's processes share one. If the person agrees, the alternative is to ask
  upstream to export it.
- **Nothing in the dependencies `fsync`s a directory or replaces a file pair
  atomically.**
  - Chord's `SyncFileSystem.flushFile` (`chord/dist/sync/files.d.ts`) flushes
    a file only.
  - Pi's JSONL storage flushes its sidecars before writing the marker that
    publishes them (`pi-durable/dist/storage/jsonl/storage.js`). That is the
    same ordering used here, but it is internal to that storage.

  Carto therefore adds a small helper in `src/runtime/projection-files.ts`
  over `node:fs`: `fsyncSync` on the file's descriptor, then on a descriptor
  of `.brain/context/`. Per the decision on question 5, a directory `fsync`
  that fails with `EINVAL` or `ENOSYS` counts as "not supported". The helper
  continues, and Carto shows a one-time notice. Any other error fails the
  operation.

#### B.3 Durable state

This is the logical shape only; the physical schema is gate E.

In the Brain database:

- **Generation record**: the live generation id, its state (`creating` or
  `live`, B.4 g), and its current head revision. For that revision it holds
  the id, the creation time and a SHA-256 of its Markdown. The hash is
  checked whenever the revision is opened or read (B.5 step 5, and the head
  read). This replaces today's mtime ordering in `discoverGenerations`
  (`collapse.ts:91-93`). It also holds what today exists only in the sidecar
  (B.1), as ids and keys, with no text: the frozen Chat selection, the part
  order, and the ids and handles of the head's ephemera. The revision's
  sidecar is then derived from this record and the Brain, and the
  question 3 repair can rebuild it "from the Brain" as decided, with no text
  matching (rule 5).
- **Operation rows**, a queue per generation (rule 8). Each holds `op_id`,
  queue position, kind, generation and phase. Its targets are held by
  identity: Pi entry id and part key (with the answering `toolResult` for a
  call part), record kind and id, archive item id. A person Chat target is
  held by its record id, because its input may still be queued with no entry
  (B.1). It is resolved when used: to the entry whose `carto.user` data names
  the record, or else to the submission of `carto.input:<record id>`. A
  carried message is never a queued submission: its carry write is placed
  at once as a `carto.user` entry naming the record (B.4 e, step 8), so it
  resolves to that entry. Rule 8 makes the delete wait while delivery runs, so
  T1 can never fall between reading a carry row and writing it. The row
  also holds the `requestId`s the operation will use.
  The generation record holds a **removal version**, a counter bumped only
  by a T1 that removes or changes content a request may hold: an apply-now
  delete or archive whose target is in the live context (it names a new
  head revision or has a Pi target), any apply-now delete or archive of a
  Chat record (a queued person message can be placed between prepare and
  T1, so "no Pi target at prepare" proves nothing). Nothing else
  bumps it: not an edit (edits are idle-only, B.4 c, so no request, and
  no pi-ai retry, is in flight), not a T2 (the hook already sends the effective contribution,
  so the request is the same before and after), not a restore (it adds
  content and supersedes nothing), not a carry retire, not a mark or pin,
  and not a Brain write whose target is in neither the head nor the live
  store. A request approval records it, and the gated wrapper compares it
  before sending (B.5).
- **Collapse journal**. It holds today's `source`, `destination` and
  `committed`, plus `trigger`, `reason`, the destination's head revision id,
  and a `state` of `reserved`, `committed`, `rolled-back`, `written` or
  `running`. `written` means every carry write is in and the `continue` is
  pending; `running` names the `continue` (`answeredBy`, B.4 e step 8).
  The row is deleted when nothing is left to deliver or retire (B.4 e,
  step 10). `owner_pid` is dropped
  (rule 9). The row is **not** deleted while it still has carry rows: a
  rolled-back journal row keeps its carry rows for the retried collapse
  (B.4 e). Each run or re-run of steps 4–7 gets a fresh destination id,
  written into the journal while it is `reserved` (B.4 e, "Re-running").
- **Carry rows**, keyed by the collapse journal's attempt id, not by a
  destination. Per question 11 a row lives until the first model request
  holding its message has gone out, and is then retired (B.4 e, step 9).
  Each row holds:
  - `seq`;
  - the source submission id;
  - the `whenBusy` mode;
  - the bound Chat record id, if any;
  - the input content as Pi holds it (`UserInput`, images included);
  - the `timestamp` its user message will carry (B.4 e, step 3).

  Deleting or archiving the bound Chat record deletes the row in the same
  transaction (B.4 a), so a carry never puts deleted or archived text back
  in front of the model. If that was the journal's last row, the same
  transaction ends the journal (B.4 e, step 10). Editing the bound record
  replaces the row's text in the edit's Brain transaction (B.4 c), so a
  later carry never brings back the old text.

  One extra row of kind `start` stands for the state-block start that an
  unpaused automatic collapse owes when it carries nothing.

  Per question 7, a person collapse writes carry rows exactly as an
  automatic one does. The journal's `trigger` is the only difference.
- **Cancel record** (B.4 i): the generation, the submission ids the Cancel
  withdraws, in inbox order, and the outcome of each. It names no run:
  per question 8 (iii) a Cancel drops only what is queued. It is
  content-free. It is deleted with the source's operation rows at the
  collapse that removes its generation, because the input-marker rule
  (B.4 f) and the carry classification (B.4 e, step 3) read it until
  then. Pi's `aborted` status cannot be used
  instead: a stop, a refusal and a Cancel all give it (B.1).
- **Released head ephemera**: an item that the current head revision shows
  (by the generation record's ephemera ids) and that was unpinned in this
  generation, so it is still in the head. That includes an item pinned in
  this generation that a rewrite brought into the head (B.1). It keeps its
  handle and text, has no pin, and is swept by the next collapse (B.4 b).
  It is stored as its own Brain list, `releasedEphemera` (id, generation,
  handle, kind, text, entity), not in `ephemera`: `PinnedEphemeral`
  requires `pinned` (`records.ts:145-146`), and every reader of
  `ephemera` takes an entry there as pinned. An item is in at most one of
  the two lists.
- **Input marker**: Chat record id, `requestId`, generation and `createdAt`
  (B.4 f).
- **Gate A cleanup-pending marker**, written in the same transaction as the
  logical removal it follows.

Files under `.brain/context/`:

- **Head revisions**, `<generation>.head.<rev>.md` and `.json`. `<rev>` is
  the `op_id` that wrote the revision, or the destination id for a
  generation's first head. A revision is written once to a new name and never
  renamed over, so today's two-rename window cannot occur. The pair becomes
  valid only when the Brain names `<rev>`.
- **Pi store**, `<generation>.sqlite` with its `-wal` and `-shm`.

**Write W(files):** for each file, create it with the exclusive flag, write
it, `fsync` the descriptor and close it. Then `fsync` the directory once
(`EINVAL` / `ENOSYS` there is "not supported", per the decision on
question 5). The read-only seal
(`sealSnapshot`) stays best-effort.

**Delete D(files):** unlink each file, then `fsync` the directory. A missing
file counts as success; any other error keeps the cleanup marker.

Today the sidecar is not only derived data: its `chat` list is the
frozen-head selection, and its part order is the prefix basis. In this
design both move into the generation record above. Readers take them from
there through the B.4 h function; the sidecar file is a derived copy.
Its `ephemeralItems` and the released head ephemera above carry what the
head shows. The head Markdown can sometimes be recovered from the latest
`pi.system` entries for `carto-context` in the live store (`prompt.js`), but
only when its hash matches the Brain's (B.5 step 5).

#### B.4 Operations

Each table row is a stop at that point and what recovery does about it. On
a Pi storage error, the Harness ends and closes itself (pi-durable README, "A
storage error ends the Harness"). Carto then tears the session down and
reopens it through B.5. A failed T1 deletes its prepared files at once; the
orphan rule covers a failure of that deletion.

**(a) Apply-now on a Brain record** (`applyRecordActionNow`, delete or archive)

1. *Prepare (no durable change).*
   - Read Brain `B0`, head revision `R0` and its sidecar.
   - Compute `B1` with the pure domain writes.
   - Compute the new head from `B1`, using `R0`'s `chat` selection and order,
     as `rewriteHeadSnapshot` does. Released head ephemera that this operation
     does not target keep their place.
   - Find the Pi targets: the person record by its id (B.3), or the agent's
     `chat` call part by its call id. A call part's target includes its
     `toolResult`.
   - Find any carry row bound to the record (B.3).
   - For an agent Chat delete, find every archive row whose restore payload
     holds that call id. Earlier collapses archived the call's result with
     the call, and so with the Chat text (B.1).
   - Mint a fresh `op_id` for **each** prepare, a re-prepare after a stale
     T1 included. `<rev>` is the `op_id` and files are created exclusively,
     so reusing an id whose failed T1 could not delete its files would hit
     `EEXIST`.
   - **Only if the new head text differs from `R0`'s**, W(`R1` files). It
     differs when the record is in `R0`'s head, or when the rewrite pulls
     in later Brain writes (B.6, "Rewrites pull in later Brain writes").
     Otherwise, as for a Ledger record written after the head was made,
     `R0` stays the head, as B.4 b already does for an ephemeral item.
2. *T1, the decision (Brain, `FULL`).*
   - Run the stale check against `B0` (rule 8). It compares records,
     ephemera, the archive, the live generation id and the named head
     revision id. It never compares bookkeeping: carry rows and their
     retires, operation rows and their T2s, journals, Cancel records,
     cleanup markers and the removal version. B.4 b uses the same set.
   - Apply the delete, or the move into the archive.
   - For a delete **or an archive**, also delete every unretired carry row
     bound to the record: an archived record is out of the model's view
     (SPEC §4.1, "not in the head"), so a later collapse must not put it
     back. If that removes the last row of a `running` journal, delete the
     journal too (B.4 e, step 10). For a delete, also delete every archive
     row found above.
   - If `R1` was written, name it as the head revision, with its Markdown
     hash and creation time. Otherwise the named revision stays `R0`.
   - Append the operation row to the generation's queue, with its targets and
     `requestId`s `carto.op:<op_id>:<n>`.
   - Insert the cleanup marker for the Brain's own pages, and for `R0` if
     `R1` replaced it.
   - Bump the removal version when B.3 says so.
3. *P (Pi, `FULL`).* Submit each target's `carto.apply-now` omit or replace
   with its `requestId`. The replacement is computed from the **effective
   contribution** (B.5): Pi's current contribution with every earlier
   unfinished row applied in queue order, then `omitOneNow`'s part-key logic.
   Do not block the caller on placement. A target whose effective
   contribution is already empty counts as done.
   - **One Pi commit at a time per generation, in queue order**, through
     one chain as today's `omitQueues` does (`live-session.ts:429-441`).
     Pi's inbox order then equals the queue order, which the
     last-edit-wins rule needs (B.5, "Several operations at once"). The
     chain holds only a Pi commit in progress, never a wait: nothing on it
     waits for placement, for a run, or for the inbox.
   - **A person message that is still queued** has no entry to omit (B.1).
     P withdraws it with `harness.abortSubmission` on the submission the
     record resolves to. `aborted` completes the target at once: the
     withdrawal is the Pi commit. `already_placed` means a boundary placed it
     first; P then omits the entry the submission names. `settled` with an
     entry is omitted the same way; `settled` without one needs nothing.
     That omit is a write like any other: it goes through the parking check
     below and is never sent to the chain unchecked.
   - **While a stop or a failed run has left inputs queued** and no run is
     live, a write would place them and start a run (B.1), which nobody
     asked for. P's writes are then **parked**: the row's phase says so, and
     they are not on the chain. Once one write is parked, every later write
     of the generation parks behind it, so queue order holds. Withdrawals
     are never parked, since they place nothing: P's withdrawal of a queued
     person message and a Cancel's C2 (B.4 i) go straight to the chain, and
     no parked write stands in front of them. The hook and the sweep
     enforce parked rows meanwhile. Parked writes re-enter the chain, in
     queue order, once a run is live again (Carto's session watch sees
     `pi.live.run`), or once the inbox holds no input (after a Cancel). An
     edit is refused instead (question 8 (ii)).
   - **"Inputs queued" counts inputs only.** `pi.inbox` also holds writes
     submitted while a run was live and left queued by a later stop. They
     are not the person's messages, and placing them starts no run. The
     parking check, a Cancel's C1 and the header's count all skip items
     with `mode: "write"`, as `unansweredInputs` does
     (`live-session.ts:1147`). Such writes are placed by the next boundary
     or admission, as Pi says (README, Busy Conversations).
   - **The check and the submit are one Pi commit.** The write is admitted
     inside `conversation.commit`, which first reads `pi.inbox` and
     `pi.live` (documents may be read before an admission, README "admit").
     If inputs are queued and no run is live, the callback admits nothing
     and returns "park". A run cannot start or stop between the check and
     the admission. The row's phase becomes `parked` in a Brain commit
     afterwards; a stop between the two leaves the row unparked, and
     recovery runs the same check again.
4. *T2.* Delete the row as soon as every write it submitted is placed. Each of
   these does it, whichever comes first:
   - the waiter Carto attaches to each submission (`submission.wait`, not
     awaited by the caller; an idle conversation places a write at once);
   - the request hook (B.5);
   - the next collapse (step e.6).
5. *Cleanup (gate A), right after T1.* It does not wait for P or T2: a
   parked write can delay T2 without bound (B.4 a, step 3), and `R0`'s
   files hold the deleted text, which the person's `FULL` decision says must
   not survive a reported deletion. Nothing needs `R0` once T1 has
   returned: the hook and the `carto-context` section use the named
   revision `R1`, the question 3 repair checks against `R1`'s hash, and the
   part order now lives in the generation record (B.3).
   - Only if `R1` replaced `R0` (step 1): take the session's head lock,
     the same one the `carto-context` section takes for its read, so no
     render is reading `R0`; D(`R0` files); release the lock. When the head
     did not change, `R0` stays named and holds no copy of the target.
   - Checkpoint the Brain.
   - The marker then waits for the live generation's removal at collapse
     (decision below).

| Stop | State found | Recovery |
| --- | --- | --- |
| before T1 | `R1` files not named | Delete them. The record is untouched and nothing was reported. |
| after T1, before or during P | operation row, `R0` cleanup marker | Retry D(`R0`) first. Submit any missing write by `requestId` (parking check included), or redo a withdrawal (idempotent: `settled`), and attach its waiter. The hook enforces the decision on every request until T2. |
| after P, before T2 | operation row, writes submitted | Resubmits are deduplicated. T2 follows the first placement observed. |
| after T2 | cleanup marker | Retry any file cleanup left. The marker resolves at the next collapse. |

Carto reports the deletion done at T1. From T1 on:

- the hook keeps the record out of every request;
- the sweep honours the row (B.4 e, step 4);
- P makes the live store agree at the next boundary.

This reverses today's order, where Pi goes first. Today a stop after the omit
leaves a record that is still in the Brain but hidden from the model, so it
is neither deleted nor kept. A request that was already sent before T1
cannot be recalled. That includes a deferred response being polled: the
`poll` phase only fetches it (`generation.js`).

> **Decision (person, 2026-12-04): these copies wait for the next collapse,
> as live-ephemeral `!d` does.** Deleting a Brain record does not force a
> collapse and Carto does not rewrite Pi's append-only store. The deletion's
> cleanup marker names the live generation and stays pending until collapse
> removes that generation; the notice says it will be cleaned at the next
> collapse. A deleted Brain record still has these copies in the live Pi
> store until then:
>
> - every earlier `pi.system` entry that rendered a head containing it
>   (`planSystemEntries` in `prompt.js`, appended in `generation.js`
>   `prepare`);
> - for a person Chat record, the original `carto.user` entry, which P only
>   omits from the model's view;
> - for an agent Chat record, the original assistant entry with its `chat`
>   call part, which P only replaces;
> - any `carto.edit-chat` entries holding earlier edited values;
> - the frames of those writes in the store's WAL.
>
> The marker resolves when collapse's removal of the old generation (and its
> WAL) completes.

**(b) Apply-now on an ephemeral item, including same-generation unpin**
(archive-now and delete-now, in the `app.ts` branches above)

This has the same shape as (a). T1 does the whole Brain side in one
transaction:

- the archive row, for archive only. Today's `archiveEphemeral` rule holds:
  the row is inserted only if absent, and a retry must not reset grace or a
  pin.
- the unpin, or the removal of a released head ephemeral;
- the cleared delete mark;
- the new head revision, **only if** the item is in `R0`'s head, pinned or
  released;
- the queued operation row and the cleanup marker.

P omits the live body entry, if there is one. Because the archive row and the
removal commit together, the item is never in neither place.

Delete-now keeps the live-ephemeral decision: Pi's bytes stay until collapse.

**Plain unpin** (the agent's `pin` tool in `src/runtime/tools.ts`, and
`toggleEphemeralPin` in `app.ts`) is one Brain commit. It must follow
SPEC §4 step 2, which today's code breaks (B.1):

The branch is chosen by whether the **current head revision shows the
item**, read from the generation record's ephemera ids (B.3), not by the
generation that pinned it. A same-generation rewrite brings in every pinned
item, including one pinned in this generation (B.1), so "pinned in this
generation" does not mean "not in the head".

- **In the current head.** The unpin turns it into a **released head
  ephemeral** in the same commit, and does not remove it:
  - `reconcileHandles` keeps its head handle;
  - later head rewrites keep it in place, so the head keeps showing it and
    the prefix does not move;
  - the next collapse sweeps it into the archive as an incoming item, or
    deletes it if it carries a delete mark;
  - archive-now and delete-now act on it as on any head item.
- **Not in the current head.** The unpin removes the pin as today, and the
  sweep finds the item in the store.

**Re-pinning a released head ephemeral** (the TUI's `toggleEphemeralPin`
and the agent's `pin` tool) is one Brain commit: the `ephemeral.pin` write
deletes the item's `releasedEphemera` entry and inserts the pin in the same
transaction. The item keeps its head handle, and the next collapse carries
it as pinned and does not archive it. A pin that only added a pin would
leave the item both pinned and released, and the collapse would archive an
item that is still pinned. Likewise, the unpin of a head item is one
`ephemeral.unpin` write that removes the pin and inserts the
`releasedEphemera` entry. Today `ephemeral.pin` only inserts or replaces
in `ephemera` (`brain.ts:59-69`) and `ephemeral.unpin` only removes from
it (`brain.ts:100-105`).

Both entry points already behave right on a released item, because they
look only in `ephemera`, where a released item is not:
- **The person's toggle is a pin.** `toggleEphemeralPin` unpins only an
  item it finds in `ephemera`; otherwise it takes the item from the frozen
  head and writes `ephemeral.pin` (`app.ts`, its "held" and frozen-head
  branches). A released item is shown by the head, so the toggle pins it,
  and the write clears the release.
- **The agent's `unpin` is a no-op.** The tool calls `ephemeral.unpin`
  only for an item held in `ephemera` (`tools.ts:454-455`), so for a
  released item it writes nothing. The item stays visible until the next
  collapse and is archived then. The tool's reply ("is unpinned; it will
  not be carried through the next collapse") is already true.
- **The agent's `pin`** writes `ephemeral.pin` (`tools.ts:464`), which
  clears the release as above.

An item pinned in this generation and shown by a rewritten head is both a
released head ephemeral and a body entry of the same generation. Both give
the same archive id: the pinned item's id is the `ephemeralItemId` the sweep
derives for its body entry. The sweep therefore inserts an archive id only
if it is absent and never upserts, so the item is archived once. Today's
`ARCHIVE_INSERT` is `ON CONFLICT DO UPDATE` (`brain-store.ts`), which would
reset grace and pin.

**(c) Edit** (`editLiveChat`, `editLiveWork`)

Today's protocol stays:

- the Brain transaction runs inside the Pi commit callback;
- the journal row records the edit;
- `recoverContextEdit` and the hook's finish complete it;
- the `requestId` is `carto.edit-<kind>:<operation>`, and placement is found
  by `operation` in the entry data.

Edits stay idle-only, as `editLiveWork` / `editLiveChat` check, so the write
is placed at once and T2 follows immediately. Per question 8 (ii) an edit is
also refused while inputs are queued with no run live, after a stop or a
failed run: its write would place them and start a run (B.1). The status
line says "N queued messages wait: send one, or `Ctrl-X` to drop them". The row's content changes:

- **`before` is replaced** by the target entry id and the tail entry id taken
  when the editor opened. The conflict test becomes: the target exists, and no
  entry whose `edits` target it was appended after that tail, whatever its
  kind: `carto.edit-chat`, `carto.edit-work`, or an apply-now's
  `carto.apply-now` omit or replace. A work edit is tested the same way.
- **A Chat edit's row holds no text.** The replacement is recomputed the way
  `editLiveChat` builds it: from the entry's **effective contribution**
  (B.5), with the new text from the Brain record T1 updated. It is never
  rebuilt from `entry.model`, which would bring back parts removed with `!d`.
- **A work edit's row keeps `messages` / `partJson`**, because until Pi takes
  it the new value exists nowhere else (rule 6).
- **A Chat edit of a record bound to an unretired carry row** also replaces
  the row's text with the new value, in the same Brain transaction. The
  carried message is already an entry, and the edit changes it like any
  person message. Without this, a collapse before the next request would
  carry the old text again (B.4 e, step 3). One more write in a
  transaction the edit already makes is simpler than a new refusal the
  person could not see the reason for, and it holds the edit to the same
  text in both places. Rule 8 refuses the editor during a collapse, so the
  row is never edited while delivery runs.

| Stop | Recovery |
| --- | --- |
| before the Brain transaction | Nothing changed. |
| Brain committed, Pi commit not stored | Re-admit from the row (today's path). |
| Pi stored, row not cleared | Found by `operation`; clear the row (today's path). |

**(d) Pending restore**

- *Collapse-committed restores* use the existing rows from `applyCollapse`.
  At the destination's first open, before any carried input:
  - each is checked against the gate C refusal;
  - it is placed with `carto.restore:<item id>[:<n>]` (the conversation is
    idle, so it is placed at once);
  - `restore-complete` deletes its row.

  A refused item stays readable in the archive, with its mark withdrawn and a
  notice.
- *Apply-now restore (`!r`)*:
  - T1 sets `restorePending` and queues an operation row (archive id,
    generation, `requestId`s);
  - P is `restoreEphemeral`;
  - T2 is `restore-complete` plus removing the row, done when placement is
    observed, as in (a).
  - **A `!r` row still unfinished at a collapse.** Today it can restore
    twice. The archive row keeps `restorePending` and its `restore` mark, so
    the destination restores it again (`openLiveSession`,
    `live-session.ts:340`). A placed restore entry in the source is also
    swept as a new incoming item. The rule is one outcome, whatever was
    placed: the row counts as **not yet restored**. The sweep skips every
    `carto.restored` entry whose `archiveId` names the row's item, placed or
    not, including half of a call and result pair. The archive row stays
    `restorePending` and is placed once in the destination as a
    collapse-committed restore. Nothing is lost: the archive row holds the
    content. While the row is unfinished, an apply-now on that restored
    entry names the row's target, so rule 8 refuses it.
- Restoring a Brain record is one Brain transaction and is not cross-store.

**(e) Collapse**

1. *Hold input.* Carto's own input path waits for the collapse: `submitInput`
   and the hosts' send actions. SPEC §4 already says a message sent during
   the rebuild waits for the new session.
2. *Stop the run.* Per question 7, both kinds take one path from here on.
   - Abort every live task of the conversation other than the run with
     `abortTask`, which withdraws nothing (B.1): the rest a sleep left and a
     tree read. Each can admit a state block (`sleep-task.ts:71`,
     `tree-read-task.ts:17`), and any admission would place the queued
     messages and start a run (B.1).
   - Then `interruptRun`, **for both kinds**. For a person collapse this is
     today's order, so a queued edit cannot deadlock the collapse. An
     automatic collapse is asked for after its run ended, but it waits for
     its turn in the `admitting` chain (`serviceCollapseRequest`,
     `app.ts:1849, 1876`), and a rest wake or a tree read can start a new
     run before that turn. `interruptRun` is a no-op when no run is live
     (`live-session.ts:979-981`).
   - Either way this is a stop (question 4): the run's inputs settle
     `aborted` and queued messages stay queued (B.1). Today's person-collapse
     drop goes: the status line "queued message(s) dropped by the collapse"
     and the clearing of `state.pending` (`app.ts:1895-1897`) are removed.
     The person drops queued messages first with a Cancel (B.4 i).
   - Carto's own admissions are held by step 1, person actions wait or are
     refused as rule 8 says, and P's writes park (B.4 a, step 3).

   No live run can now place or answer an input before T-reserve.
3. *T-reserve (Brain).*
   - First await every retire commit still outstanding (step 9). A retire
     started by the source's last request is detached; without this wait
     it could commit after the carry below has read its rows, and the
     rows would be carried again.
   - Then resolve any input marker still open in this process (B.4 f), as
     startup does. An M3 that failed in-process leaves a marker with no
     record; without this the carry below would read its message as bound to
     a deleted record and leave it out.
   - Compute `carry` from the stopped source, for both kinds. In order, it
     holds:
     1. the message carry rows still unretired from the collapse that made
        this generation, in `seq` order; never a `start` row, which ends
        its journal once admitted (step 10). Per questions 11 and 15 a row
        is retired at the first model output of a request holding its
        message (step 9), so a row is left whenever no request has produced
        output yet: the carry's run was stopped or refused before its first
        request, or stopped while a request was out with no output (a slow
        prefill, a held stream);
     2. the inputs of the last run, if it ended unanswered for any reason
        (`runFailure` present, any reason, `aborted` from a stop included):
        every submission in `runFailure.inputs` whose type is `input`. For a
        run a `continue` started these are the inputs placed into it
        (`submissions.js:216`), and the steers and follow-ups placed later
        (`live.run.inputs.push`, `generation.js:1062`); the `continue`
        itself is skipped, as today (`record.type !== "input"`,
        `live-session.ts:1139`). Carried writes are never inputs, so a
        retired carry is never carried again by this part either;
     3. every input still queued in Pi's inbox, in inbox order. Queued
        writes are skipped (`item.mode === "write"`, as today,
        `live-session.ts:1147`).

     **Content is the current one, never the raw first one.** Today part 2
     takes the raw entry's `model[0]` (`live-session.ts:1141-1144`) and
     part 3 the inbox item's content (`:1148-1151`). After a stop, an edit
     of a delivered input's Chat record is allowed (idle, nothing queued),
     so the raw entry would put the old text back. Instead:
     - part 2 takes the entry's **effective contribution** (B.5): Pi's last
       `replace` (a `carto.edit-chat` included) with every unfinished row
       applied. An entry whose contribution is empty is left out;
     - part 3 has no entry. An input is carried as Pi holds it, with one
       exception. Its Chat record holds `userText` of the content: the
       text parts joined, images left out (`chat-identity.ts:4-12`,
       recorded by `submitInput`, `live-session.ts:373`). If the record's
       current text differs from that, the input was edited: a string
       content becomes the record's text; in an array content, the first
       text part becomes the record's text, the other text parts are
       dropped, and every image part keeps its place. Text split around
       images thus becomes one text part at the first text position, the
       only loss. This is defensive: an edit is refused while inputs are
       queued (question 8 (ii)) and needs an entry, so a queued input's
       record should never differ. An image-only input has no record
       (`submitInput` records only non-empty text, `:374`) and is carried
       as Pi holds it.

     Left out: `STATE_BLOCK_MARKER` inputs, from either part (today's inbox
     part carries them, B.1); inputs bound to a Chat record that is no
     longer in the Brain, that carries a delete or archive mark (this
     collapse's T-commit removes it, SPEC §4.1: an archived record is "not
     in the head"), or that an unfinished delete or archive row targets.
     Deleted or archived text is never put back in front of the model. Also
     left out is anything a Cancel withdrew, which is no longer queued. A
     Cancel names no run (question 8 (iii)), so a stopped run's delivered
     inputs are always carried. How this goes beyond the wording of
     questions 6 and 7 is listed in B.6. This replaces `unansweredInputs`'
     `model_error`-only test (`live-session.ts:1134`).
   - In one transaction, insert the collapse journal (`reserved`) with its
     `trigger`, a new attempt id and destination id, and the carry rows in
     order. Each row also gets a `timestamp`, one `now` for the whole
     carry, as Pi gives a batch placed at one boundary (`inbox.js:65`); the
     carried user messages take it in step 8, so a re-issued write is
     byte-identical. Each row's bound record is checked, in this
     transaction, to exist and carry no delete or archive mark.
     An earlier journal whose rows were taken over is deleted in the same
     transaction.
   - A `start` row is written only for an automatic collapse, and only if
     the session is not paused. A person collapse that carries nothing waits
     for the person, as today.

   Then run `conversation.abort({ background: true })` to end the background
   tasks. It withdraws whatever is still queued, and the carry rows now stand
   for it. Then `closeLiveSession`.
4. *Compute.*
   - Run freshness, `readGenerationEphemera`, the writes and the head. The
     sweep applies the source's unfinished operation rows as if placed, using
     the same effective-contribution function as the hook (B.5). A delete
     therefore never reaches the archive through an unplaced P. An archive-now
     item is never swept a second time, because its archive id already exists
     and the sweep only inserts if absent.
   - The result of a `chat` call is not archived, as its call is not
     (`collapse.ts:475`). Both are the Chat record's, and the result's
     payload would copy the Chat text into the archive (B.1).
   - Entries of an unfinished `!r` row are skipped (B.4 d).
   - Released head ephemera become incoming items.
   - The automatic-collapse System Chat is one of the sweep's writes, with id
     `chat:system-collapse:<destination>`.
   - The head leaves out carried Chat records by id only.
   - The order is taken from the source's named head revision (its
     generation record, B.3).
5. *Files.* W(destination head revision). Then create the destination store:
   open it writable, set `FULL`, close it, and `fsync` the database file and
   the directory.
6. *T-commit (Brain, the decision).*
   - Today's `applyCollapse`: sweep, marks, grace and `restorePending` rows.
     Its stale check (`brain-store.ts:489-490`, after the reads at
     `:487-488`) stays as a guard. It compares the whole Brain and archive
     as JSON, so the reads it compares must cover only records, ephemera
     and the archive: never operation rows, carry rows, journals, Cancel
     records, cleanup markers or the removal version, which this design
     writes during a collapse's own steps. Rule 8
     holds or refuses the person's writes and no run is live, so it should
     not fire.
     If it does, the attempt is treated as a stop before T-commit: the
     journal goes to `rolled-back` and the collapse is re-run from its rows
     at once ("Re-running" below), at most a few times before it reports
     and leaves the re-run to the next start, where B.5 step 6's failure
     rule applies.
   - The live generation and head revision become the destination's, with the
     revision's hash, creation time, Chat selection, part order and head
     ephemera ids.
   - Delete the source's operation rows and Cancel records. The rows' effect
     is in the sweep and the head, and the source is going away.
   - The journal state becomes `committed`.
   - Insert the cleanup marker for the source. The markers that waited for
     this generation (the decision in (a)) resolve once step 7 completes.
7. *Remove the source.*
   - Verify the destination as `recoverCollapse` does.
   - D(source `.sqlite`, `-wal`, `-shm`, head files).
8. *Deliver.* Per question 9, the carried messages go in as separate real
   messages, and one run starts on all of them. On a reopen this is startup
   step 9, before any operation row is submitted (B.5).
   - Open the destination (`FULL`) and place restores (d). Restores are
     writes, placed at once in an idle conversation with an empty inbox.
   - For each carry row in `seq` order, in its own Pi commit, write the row
     as a `write` with `requestId` `carto.carry:<attempt id>:<seq>`. Its
     entry is `carto.user`, with data naming the row's `chatRecordId`, the
     attempt and `seq`, and `model` holding one user message with the row's
     content and `timestamp`.
     - **The inbox must be empty.** An idle write with `model` is appended
       at once, settles `done`, and starts no run only when the inbox is
       empty (`submissions.js:221, 247-257`). With queued items it is queued
       and a `final` boundary places it with them and starts a run
       (`:221-245`). The write is therefore made inside
       `conversation.commit`, which reads `pi.inbox` and `pi.live` first
       (documents may be read before an admission, README "admit") and
       admits only if the inbox holds nothing and no run is live.
     - **That check applies only to a `requestId` not yet submitted.**
       Before it, Carto looks the `requestId` up (`Tx.submissionByRequest`,
       `pi-durable/dist/session/transaction.d.ts:108`, the lookup
       `admitSubmission` makes first, `submissions.js:171-178`). A
       submission that exists is in, and only goes on existing, so the
       lookup needs no transaction of its own. An existing write or
       `continue` is skipped, whatever the inbox or `pi.live` hold. Without
       this, a restart after the `continue` started a run would find a
       live run and refuse to open forever. Nothing
       should be there: the store is new, step 1 holds Carto's input, rule 8
       holds the person's, restores are placed at once, and no stored task
       exists. If something is, the write is not admitted and delivery
       stops; the journal stays `committed` or `written`. Person actions
       must not run on that session: a person message would go in ahead
       of the carried ones. So the stop is a collapse failure with no
       reopen. In-process, Carto closes the session, says why, and exits,
       as today's failed collapse recovery does (`app.ts:1957-1961`)
       instead of reopening (`:1947-1956`); headless exits likewise. At the
       next start, B.5 step 9 finishes delivery before the UI starts. If
       it stops there again, Carto refuses to open, says why, and offers
       only "try again", as question 12 decides for a failing re-run. No
       person action ever runs while delivery is unfinished.
     - A repeated `requestId` returns the existing submission and writes
       nothing (`submissions.js:171-178`), so re-issuing after a crash is
       safe.
     - Carry rows keep `whenBusy`, but a write has no mode: every carried
       message is in the context before any run starts, so the mode no
       longer changes when it is read (B.6).
     - The carry bypasses `admitInput`'s invalidation of a sleep's rest
       (`live-session.ts:391-409`). That is harmless: a new store has no
       rest.
   - When every write is in, set the journal to `written` (Brain).
   - If any row remains, submit one `continue` with `requestId`
     `carto.carry:<attempt id>:go`, **paused or not**. Per question 9 the
     carried messages are delivered while paused, as today
     (`live-session.ts:1242-1245`) and SPEC §4. An idle `continue` creates
     its submission `placed` and starts one run on the context as it is
     (`submissions.js:207-218`), so the first request sees every carried
     message. It is rejected with `ConversationBusy` when a run is live
     (`:210-211`), but a repeated `requestId` is answered before that check
     (`:171-178`), so a re-issue after a crash is safe. Then set the journal
     to `running`, naming this `continue` as `answeredBy`. That update
     tolerates a missing journal and changes nothing then: a fast first
     response can retire every row (step 9), and step 10 has then already
     deleted the journal.
   - The branch "every row deleted before the `continue`, so none is sent"
     is defensive only. Rule 8 makes a delete wait until the collapse
     returns, and startup delivers before any person action, so it should
     not occur. If it does, no `continue` is sent: one with nothing new to
     answer ends `nothing_to_answer` (pi-durable README, Busy
     Conversations).
   - **The run's `first` entry is unset.** A `continue` takes
     `live.runFailure?.first`, and the destination has no failed run
     (`submissions.js:216`). Pi then sets it at the first tool-calling
     answer (`generation.js:956`), and gives `afterRun` hooks
     `run.first ?? end.answer` (`generation.js:832`). Carto's only
     `afterRun` hook reads `run.reason` and `run.answer`
     (`carto-extension.ts:574-582`), and nothing in `src/` reads `first`.
   - **Who waits on what.** The carried writes settle `done` at once, so
     nothing can wait on a carried message's answer through its own
     submission. The UI's run state comes from `pi.live.run` (B.4 i, the UI
     requirement), and the carry's answer is the `continue` submission's.
   - A `start` row admits the state block, with `requestId`
     `carto.carry:<attempt id>:start`, under the same deduplication, and
     only when there are no carried messages.
9. *Retire (Brain), per questions 11 and 15.* A carry row is retired at
   the first model output of a destination request that holds its
   message.
   - **Detection.** The request hook (B.5) finds the carried entries in the
     messages it approves: `carto.user` entries whose data names this
     attempt and a `seq`. It records their `seq`s with the approval. The
     gated wrapper, which is the last step before the network, marks the
     request as seen on the first model output it relays for that request:
     the first event other than `start` and `error`, that is a `text_*`,
     `thinking_*` or `toolcall_*` event, or `done`, except a `done` whose
     `stopReason` is `deferred` (B.5 says how the
     wrapper sees them). Then it commits, detached, one Brain transaction
     that deletes those carry rows and sets the gate A cleanup marker for
     their content.
   - **Never on a rejection.** Neither an HTTP status nor a raw provider
     event proves the model took the messages:
     - pi-ai calls `onResponse` for every failed HTTP attempt too:
       `retryProviderRequest` calls `onErrorResponse` on each
       (`pi-ai/dist/utils/provider-retry.js:90`), and the adapters route
       that to `onResponse` (`api/openai-completions.js:140`,
       `anthropic-messages.js:526`, `openai-responses.js:154`,
       `google-shared.js:558`);
     - a 200 stream can open with an error. Codex's `mapCodexEvents`
       calls `onProviderStreamEvent` first and only then throws on
       `error` or `response.failed` (`openai-codex-responses.js:553,
       558-571`), on both SSE and WebSocket; a rate or usage limit, a
       connection limit or a missing previous response arrive that way.
     A 429, a 5xx, a 401, a context-overflow 400 or an error-first stream
     means the model did not take the messages; if retries run out, the
     run fails `model_error` and a later collapse must still carry them.
     Model output is the one sign every adapter gives the same way, after
     its own error handling, and it means the model read the request. An
     error after some output does retire: the model saw the messages.
   - **Outstanding retires.** The session keeps every retire commit it
     started until it settles, and step 3 awaits them. A retire that fails
     is caught, never left as an unhandled rejection. It is reported once,
     and the rows stay. The next approved request holding them retries the
     retire. A collapse before that carries them once more, as in the
     crash window below.
   - **When a row is kept** (question 15). Any stop, abort or collapse
     before the request's first model output keeps the rows: a slow local
     prefill can take a minute or more, and a held stream (`freeze()`,
     `stream-freeze.ts:237`) relays no events until it is let go or
     abandoned (`:248`). In a live process, output then the retire is
     never lost: the retire is tracked from the moment the output is
     relayed, and step 3 awaits it. Only a `SIGKILL` between that output
     and the retire commit keeps the rows past it; on reopen the run
     restarts as `interrupted`. A run that resumes or retries retires them at its
     first output. A collapse that comes first carries them once more, and
     the agent may then see those messages twice (B.6).
   - A refused request never retires anything: nothing went out.
10. *Journal end (T-done, Brain).* The journal row is deleted (`delivered`)
    in the transaction that leaves it with nothing to deliver or retire:
    - carried messages: when the last row is retired (step 9), or deleted
      (B.4 a), and the `continue` was sent or was not needed;
    - only a `start` row: when the state block's submission exists (it is
      an input, not the `continue`, and starts its own run);
    - nothing carried and no `start` row (a person collapse that carried
      nothing, or a paused automatic collapse): right after step 8's
      restores.

    The journal's state therefore runs `reserved` → `committed` →
    `written` → `running` → deleted, with `rolled-back` only before
    `committed`, and `written`/`running` skipped when there is nothing to
    write.

**Pause.** The pause is memory-only. `state.paused` starts `false` at every
open (`live-session.ts:204`), so a `SIGKILL` forgets it: the reopened
session is unpaused, and a stored run resumes. Per question 13 a restart
still forgets it. Across a collapse it is kept for both kinds: today's code
copies it only for an automatic collapse (`next.state.paused = paused`,
`live-session.ts:1241`), and a person collapse now copies it the same way.
The flag is read once, at T-reserve (`live-session.ts:1184`), for the copy
and for the `start` row; a press during the collapse waits and acts on the
new session (rule 8). Carried messages do not depend on it: per question 9
the `continue` is sent paused or not, so a `SIGKILL` while paused with a
`written` journal changes nothing for the carry; startup sends the
`continue` (B.5 step 9).

The destination's carried messages are entries, so a Cancel never touches
them, and an apply-now delete or archive of one omits its entry like any
person message and removes its row, if still unretired (B.4 a). Rule 8 makes
a delete wait, and refuses an archive, until step 8's writes are in.

| Stop | State found | Recovery |
| --- | --- | --- |
| before 3 | no journal | Nothing durable changed. The source still holds its inputs, and the retry computes `carry` afresh. |
| 3–5 | journal `reserved`, carry rows | Delete the destination files the journal names and keep the source. Set the journal to `rolled-back` and **keep it with its carry rows**. Per the decision on question 1, re-run the collapse on the next start, whichever its `trigger` (question 7): it reuses these rows and never computes `carry` again. The re-run happens before Pi opens the source (B.5 step 6). |
| 6–7 | `committed` | Verify the destination and delete the source. |
| 8, between writes | `committed`, carry rows | Submit every row's write by `requestId`, inbox checked as above. The prefix already written is deduplicated, and order holds. |
| 8, writes in, before the `continue` | `committed` or `written` | Set `written`, then submit the `continue`, paused or not. |
| 8, after the `continue` | `written`, `continue` present | The `requestId` returns it. Set `running`. |
| 9, request out, no output yet, or output relayed and retire not committed | `running`, rows | The restarted run's first output retires them; a collapse first carries them once more (step 9, question 15). |
| 10 | no rows, journal present | Delete the journal; retry cleanup. |

**Re-running.** A re-run, after a rollback or a stale T-commit, runs steps 4–7
again from the rows, as a fresh destination:
- In one Brain transaction, give the journal a **new destination id** and set
  it `reserved` again. The attempt id and its carry rows stay; carry
  `requestId`s name the attempt, and each destination is a new store.
- Only then write any destination file. So every destination file on disk is
  named by a `reserved` journal or by none.
- A stop inside a re-run is a stop at 3–5 again: rollback deletes the files
  of the destination the journal names (rule 2 trusts a journal-named file
  only once the journal is `committed`), and the next re-run uses another
  new id. An exclusive create never meets an old file, and a half-made store
  is never reopened.

**Why a rolled-back attempt never recomputes.**

- If the background abort committed before the stop, `unansweredInputs`
  finds nothing: the abort withdrew the inbox (`withdrawAbortedInputs`).
- If the abort had not committed, recomputing would find the same inputs
  again and duplicate them.

The re-run therefore admits from the rows only. The source and whatever it
still has queued are swept.

**Why the re-run never opens the source with Pi.** A Harness on the source
resumes its tasks on the first submit, admit, abort or wait (B.5). A resumed
run could place and answer the inputs the carry rows stand for, and the
destination would then receive them a second time. Steps 2 and 3 have
nothing to do in a re-run: no Harness is open, and the rows exist. The sweep
reads the source read-only (`openNodeSqliteDatabase` with `mode:
"read-only"`, `collapse.ts:213`), and applies the source's unfinished
operation rows itself (step 4). Their Pi writes are never submitted to the
source. The old generation is not resumed, as question 1 says. A person
collapse that was rolled back is re-run the same way, with its `trigger` and
`reason` from the journal.

**(f) Ordinary input** (`submitInput`)

The decision point is Pi's admission (the rule 1 exception).

- **M1.** The Brain inserts the input marker with `requestId`
  `carto.input:<record id>` and the message's `createdAt`.
- **M2.** Pi admits the input with that `requestId` and `entry: carto.user`
  naming the record id, without `onAbort: "keep"`. Under question 4 it is
  not needed: a stop withdraws nothing, and a Cancel withdraws by
  submission whatever `onAbort` says (B.1).
- **M3.** The Brain inserts the Chat record with the text of the admitted
  content (`userText`, from memory in the live process) and deletes the
  marker.

The record is placed at its `createdAt` position among Chat records, not
appended. M2 can start a run whose agent writes a reply Chat record before M3
lands, and the reply must still follow the message.

Recovery runs at startup before anything can resume or Cancel (B.5 step 3).
It looks the `requestId` up read-only:

| Pi's submission | Result |
| --- | --- |
| absent | The message never arrived. Report it, per the decision on question 2. |
| `queued` | M3, with the text from its inbox item. |
| `placed`, `done`, or `unanswered` with an entry | M3, with the text from its entry. |
| `unanswered` without an entry | Withdrawn. This is not expected: a Cancel and a collapse take their turn in the same `admitting` chain as M1–M3 (`app.ts:1858-1862`), so they run after M3, and startup resolves the marker before either can run. If a Cancel record names the submission, it resolves as cancelled, not lost: drop the marker, write no record, and say so. If a carry row names it, M3 uses the carry row's content and binds the row to the record. Otherwise it is reported as not arrived, per question 2. Pi's `aborted` status alone is never read as a Cancel. Submissions store no content (`submissions.js`), so no text can come from Pi. |

With every new-format person input carrying its record id,
`personChatBindings`' text-equality fallback is not needed for new-format
Brains.

**(g) First generation** (`openLiveSession` when no generation is live)

1. In the Brain, insert the generation record in state `creating`, naming
   the new generation and its first revision.
2. W(head revision). Create the store with `FULL` and `fsync` it and the
   directory.
3. In the Brain, set the state to `live`.

A `creating` generation was never opened by a session, so it holds no
messages. Recovery deletes its files and starts again. Only a store that no
record names at all is preserved and reported (rule 2).

**(h) Readers of the head files.** Each of these reads a fixed path today,
and each must resolve the Brain-named revision instead:

| Where | Reads |
| --- | --- |
| `openLiveSession` | markdown at open; sidecar for head ephemera |
| `refreshHeadEphemera` | sidecar |
| `readLiveChatEdit` | sidecar `chat` |
| `applyRecordActionNow` | sidecar `chat` |
| `unansweredInputs` | sidecar `chat` |
| `app.ts` | sidecar in several handlers; projection text |
| `collapse.ts` | `discoverGenerations`, `recoverCollapse`, `rewriteHeadSnapshot` |
| `discoverGenerations` (`collapse.ts:91-93`) | the **mtimes** of store, Markdown and sidecar, to order generations |
| `performCollapse` (`collapse.ts:721`) | Markdown, for the prefix order of the new head |
| `carto-context` section (`carto-extension.ts:479`) | Markdown, at every `prepare` |
| `LiveSession.markdownPath` (`live-session.ts:114`, set at `:238` and `:292`) | a path fixed at open; read by `app.ts:564` and `app.ts:1677` (projection text), and passed by `app.ts:679` to the state block |
| `staleFileHandles` in `carto-extension.ts` | the head's **mtime**, as the freeze time. Reached through `staleMarksFor` (`carto-extension.ts:197, 326`) from the extension's state block and from `app.ts:679` |

The `markdownPath` field and the extension option of that name go. They all
go through one function that returns the named revision's paths, creation
time, verified text, and the Chat selection, part order and head ephemera
ids from the generation record (B.3), so no reader takes those from the
sidecar file. It checks the text against the Brain's SHA-256 (B.5
step 5). That function **fails rather than falls back**. Today's `.catch`
fallbacks do silent damage:

- `applyRecordActionNow` and `unansweredInputs` treat an unreadable sidecar as
  "every Chat id is in the head". That corrupts `personChatBindings` and the
  carry.
- `refreshHeadEphemera` keeps stale handles.

`staleFileHandles` uses the revision's recorded creation time, because a
rewrite's new file must not reset pin-drift detection differently from
today's in-place rewrite.

**(i) Stop and Cancel** (`Ctrl-X`, questions 4 and 8)

- **Stop, the first press.** Today's `interruptRun`, unchanged. Carto
  writes nothing durable. The run's inputs settle `aborted`, queued
  messages stay queued, and no run starts (B.1). While they wait, P's
  writes park (B.4 a, step 3) and an edit is refused (question 8 (ii)).
- **Cancel, the second press.** Per question 8 (i), by state: a press that
  finds no live run and at least one queued input. Presses are serialized
  by the `admitting` chain (`app.ts:2794`), so a quick second press runs
  after the first has stopped the run. If something placed the kept
  messages first, a run is live and the press is a stop again. After a
  failed run left inputs queued (B.1), the first press is already a Cancel.
  1. *C1 (Brain, the decision).* Read the queued inputs from Pi's inbox
     (`InboxDoc`, as `unansweredInputs` does), skipping items with
     `mode: "write"`: a queued write is not a message (B.4 a, step 3). Insert the Cancel record
     (B.3): the generation and their submission ids in inbox order. It
     names no run: per question 8 (iii) a Cancel drops only what is
     queued, and the stopped run's delivered inputs are never dropped. A
     queued state block goes too: it would only restart the run the person
     stopped.
  2. *C2 (Pi).* `abortSubmission` each id in order, on the per-generation
     chain. A withdrawal is never parked and the chain never holds a wait
     (B.4 a, step 3), so C2 cannot wait behind a parked P write. Record each
     outcome. `aborted`: dropped. `already_placed`: it reached the agent
     first, and the person is told. `settled`: already withdrawn.
  3. Parked P writes are released (B.4 a, step 3): the inbox holds no input.
  4. The dropped lines leave `state.pending`, and the status line says how
     many were dropped. Their Chat records stay in the Brain, as after
     today's person-collapse drop (question 8 (iv)).

  The Brain goes first because Pi's record of the withdrawal is `unanswered`
  with reason `aborted`, which a stop and a refusal also give (B.1). Only
  the Cancel record says the person dropped them.
- **A Cancel during a collapse drops nothing** (question 14). Its press
  waits with the other waiting actions (rule 8) and is judged by state
  against the new session. By then the collapse has written every carried
  message as a delivered entry (B.4 e, step 8), which a Cancel never drops
  (question 8 (iii)), and the new inbox holds no input. When a press that
  waited through a collapse that carried messages finds nothing queued and
  no run live, the status line says the collapse already delivered them
  and the person can delete them by hand. A press that finds the carry's
  run live is a stop of that run.

| Stop | State found | Recovery |
| --- | --- | --- |
| before C1 | no record | Nothing happened. The messages are still kept. |
| after C1 | Cancel record, ids without an outcome | B.5 step 8 withdraws them before Carto's first submit. No stored run can place them first: a Cancel is only made when no run is live. |

**UI requirement after a stop (question 8 (v)).** Today a stranded queue
shows as "running" and hides `Ctrl-R` (B.1). Instead:

- The run state comes from Pi, not from submission waits: "running" only
  while `pi.live.run` exists. A sent message's wait (`submission.wait` in
  `runSubmission`, `app.ts:2013`) no longer holds `beginSubmission`; it
  still reports how its run ended.
- With no run live and inputs queued, the header shows a stopped state with
  the number of queued inputs; queued writes are not counted (B.4 a,
  step 3). This holds after a stop and after a failed run, which
  strands the queue the same way (B.1).
- `Ctrl-R` is offered whenever no run is live. With inputs queued it
  delivers them: `resumeSession` admits its state block (`live-session.ts:
  957-976`), and an idle admission with a non-empty inbox places every
  queued input with it and starts one run (B.1). A second `Ctrl-X` drops
  them (above). The person's next message also delivers them, as today.

#### B.5 Startup order, and request enforcement

Pi resumes on the first submit, admit, abort or wait: each calls
`tasks.resume()` (`submissions.js` `#traced`; `harness.js` `abort`,
`waitForIdle`). A run whose request the host cut off restarts as
`interrupted`, then goes `retry`, `prepare`, `request` (`generation.js`). That
path rebuilds the context and asks the model without passing a boundary. A
queued Pi write is placed only at a `postTools` or `final` boundary, or at the
next admission. So "recover, then resume" is impossible, and placement cannot
protect the next request.

Startup order:

1. Run the version check (gate D). Then take the project lock, keyed on the
   **project root's real path**. It is taken before the old-folder check,
   because `.brain` may not exist yet, and so that no second process can reset
   a folder the first is using.
2. Run the old-folder check (§3). Open the Brain with `FULL`.
3. Resolve the input marker (B.4 f) by a read-only look at the live store,
   which starts no task. This step runs only when an input marker exists
   and the Brain names a generation in state `live`; with no generation
   record, or one still `creating` (B.4 g, cleared at step 5), it is
   skipped. Before the read it checks that the live generation's store
   file exists; if it is missing, refuse to open and say so, as step 7
   does.
4. Collapse journal:
   - `reserved`: roll back to `rolled-back` (B.4 e);
   - `committed`: roll forward to step 7 of B.4 e; delivery is step 9 here;
   - `written` or `running`: the destination is live; step 9 finishes it.
5. Head files and the generation record.
   - Delete every revision and `.tmp-*` file the Brain does not name, and any
     `creating` generation (B.4 g).
   - Read the named revision and check its Markdown against the SHA-256 the
     Brain recorded (B.3). This is done on every open, not only after a
     crash.
   - If the named revision is missing, does not parse, or does not match its
     hash, refuse to open and offer the confirmed repair (decision on
     question 3), under one constraint. The repair reuses the latest `pi.system` `carto-context`
     text only if its hash equals the hash the Brain recorded for the named
     revision. Pi appends `pi.system` entries only in `prepare`, so after T1
     the latest entry can still be `R0`, which holds the deleted record.
   - If the hashes differ, the repair rebuilds the head from the Brain, and
     says the prompt prefix is lost.
6. If the journal is `rolled-back`, re-run that collapse now, automatic or
   person (decisions on questions 1 and 7). It runs B.4 e steps 4–7 from its
   rows, **before any Harness opens the source**, so no stored source run
   can resume and answer what the rows carry (B.4 e, "Why the re-run never
   opens the source with Pi"). Its T-commit makes the destination live;
   the steps below open the destination. **If the re-run fails** (a
   corrupt source, a stale check that persists, an I/O error), retrying on
   every start would keep the project closed forever. Per question 12
   Carto refuses to open, says why, and offers only "try again". Nothing
   that touches data is offered: no rebuild without the old store, and no
   return to the old generation. The person fixes the cause outside Carto.
   If it cannot be fixed, a wipe is the way out, as for any project that
   will not open. Carto never repairs silently and never wipes on its own.
7. Open the live Pi store with `FULL`, then run `Harness.open`, `root` and the
   model reconcile. First check that the Brain-named store file exists. A
   writable open would silently create an empty one (B.1), and the missing
   file held the only copy of the generation's messages. If it is missing,
   refuse to open and say so. Only B.4 g creates a store.
8. Finish any unfinished Cancel (B.4 i): `abortSubmission` for each id its
   record lists without an outcome. This does not resume tasks (B.2).
9. Place collapse-committed restores, then carry writes and the `continue`,
   paused or not (B.4 e, step 8), and end the journal if nothing is left
   (step 10). If delivery stops because the inbox is not empty, refuse to
   open and offer only "try again" (step 6's rule). This comes before any operation row's write, so the
   destination's inbox is still empty when the carry is written.
10. For each queued operation row, submit any missing Pi write and attach its
    waiter (B.4 a, step 4), under the parking rule (B.4 a, step 3). This
    may resume a stored run; enforcement below protects it.
11. Call `harness.resume()`, then start the UI or headless loop and retry
    gate A cleanup.

Recovery never aborts a run. Step 8 only finishes a Cancel the person already
made, and withdraws queued inputs, not a run. Today `recoverContextEdit`
refuses to open when a run exists, and this order removes that refusal.

**Effective contribution.** One pure function, shared by the hook, by P's
replacement and by the sweep:

1. Read the entry's raw history through `api.entries` (or the store, for the
   sweep).
2. Take Pi's current contribution by Pi's own rule: the last `omit` /
   `replace` edit for that entry wins (`contribute` in `context.js`).
3. Apply every unfinished operation row of the generation in queue order. For
   a part target, use `omitOneNow`'s part-key logic (`stablePartKeys`, with
   the recorded removals and edits). For a removed `toolCall` part, also
   remove the `toolResult` that answers it. Pi drops an unmatched result only
   when it builds a context; in the outgoing messages its ordering has already
   run, and a provider rejects an orphan result.

**Request enforcement.** A throwing `beforeRequest` hook does **not** fail the
request. `hooks.each` catches it and reports `extension_error` unless the
invocation was aborted (`scheduler.js`). The request then goes out with
`view.messages` (`generation.js`). The same is true of today's pending-edit
throw in `carto-extension.ts`. A hook that throws before it records a
refusal would therefore let a stale request go out. So enforcement has two
parts, and the second **fails closed**: a request goes out only on a
positive approval.

The **hook** always returns messages and never relies on throwing:

- **Head.** It uses the Brain-named revision's text in `separateFrozenHead`,
  whatever Pi's section render produced. The text is the one verified
  against the recorded SHA-256 at open (B.5 step 5) or written by the
  operation that named it, held in memory with its id and hash. Under the
  head lock the hook resolves the Brain-named revision id; if the memory
  holds another id (a T1 committed and its cache update has not run
  yet), it does the file read instead of using memory. A file read takes
  the head lock first, then resolves the Brain-named revision and reads
  it, both inside the lock, and checks it against the hash. Damage is a
  hash mismatch on that read, or a named revision file that is missing
  (`ENOENT`) or unreadable; nothing else is. Resolving
  outside the lock could name `R0` just before B.4 a step 5 unlinks it,
  and report damage that is not there. On a mismatch the hook approves
  nothing, and the damage is reported and leads to the question 3 repair
  at the next open.
- **Placed rows.** For a row whose placed entries it finds, by `op_id` or
  edit `operation`, it does T2.
- **Rebuild, checked against Pi.** The hook first clears any approval left
  from an earlier invocation. It rebuilds the outgoing messages from raw
  history exactly as Pi builds the request's view: the view at the
  request's `cutoff` (`runtime.context(…, { at: cutoff })`,
  `generation.js:141`), the active range from the head marker, the per-entry
  contribution with excluded stop reasons (`contribute`,
  `context.js:212-218`), and tool-result ordering (`orderToolResults`,
  `context.js:264`). With no row applied, the rebuild must equal the
  `messages` the hook received, which are Pi's `view.messages`
  (`generation.js:142-146`). If it does not, the hook approves nothing. So
  a rebuild that drifts from Pi can only refuse, never send stale text; the
  cost of drift is liveness (every request refused), which B.8 checks.
- **Pending rows.** For every other row, it replaces the target's messages
  with the effective contribution. It locates them **by entry order**, not
  by content alone. Inputs placed in one batch share Pi's `now`
  (`applyBoundary`, `inbox.js:65`), so two identical texts give
  byte-identical messages. The hook walks `api.entries` in order and
  rebuilds the contributing messages by Pi's rule. The target is the n-th
  message equal to its contribution, counting equal messages in entry
  order. It takes the n-th equal message of the outgoing list. If the
  numbers of equal messages differ between the two lists, it approves
  nothing.
- **Approval.** The hook reads the generation's removal version (B.3)
  **first**, before it reads any row or head text. Only when every step
  above succeeded does it record an approval in the session state:
  `api.taskId`, a SHA-256 of the exact messages it returns, the `seq`s of
  carried entries (B.4 e, step 9) among them, that first-read version, and
  the id of the head revision whose text it actually used. A T1 that
  commits while the hook runs has bumped the version past the one
  recorded, so the wrapper's check refuses the request; a version read
  last would match the new state while the messages held the old text.
  The hook's own T2s bump nothing (B.3), so reading first costs no
  refusal. Any failure, a throw included, leaves no approval.

Carto's **gated model wrapper** (`freeze.gate`, built in `openLiveSession`)
sees each call's `context.messages` (`stream-freeze.ts:199-207`). Before it
contacts the provider, it computes their SHA-256 and takes the matching
approval, which is used once. Without one, it refuses. On the provider's
first model output it starts the carry retire commit for the approval's
`seq`s, detached and tracked (B.4 e, step 9). It sees that output through
a **relay stream**: today the wrapper returns pi-ai's stream untouched
(`stream-freeze.ts:231`), and an `EventStream` has one consumer
(`pi-ai/dist/utils/event-stream.js:62-77`), Pi's generation. So the
wrapper returns its own `AssistantMessageEventStream`, consumes the inner
one, pushes each event on, and ends with the inner `result()`, as pi-ai's
own `forwardStream` does (`pi-ai/dist/api/lazy.js:25-38`). The first
relayed event that is neither `start` nor `error` triggers the retire,
with two rules:
- **Tracked before it is relayed.** On that event the relay first adds
  the retire to the session's outstanding set, synchronously, and only
  then pushes the event on to Pi. Step 3 awaits that set, so a stop or
  collapse right after the first output can never read the rows before
  the retire is known.
- **`deferred` is not output.** A `done` whose `stopReason` is `deferred`
  means the provider stored the request; the answer is fetched later
  through `fetchDeferred` (`generation.js:197`, `:622-626`), which the
  wrapper does not gate, as it sends no messages. A deferred job can still
  be cancelled with no answer (`generation.js:432, 460`), so counting it
  would retire messages the model never read, against question 15. The
  wrapper keeps the approval's `seq`s by the deferred handle in memory,
  and wraps `fetchDeferred` on the gated object only to observe it: a
  returned answer with content retires them. After a restart that memory
  is gone, and the rows retire at the next relayed output (B.6).
This is adapter-independent: it works the same for the Google adapters,
which call `onResponse` only for failures, for Codex's WebSocket
transport, which never calls `onResponse` or `fetch`, and for Bedrock.

**The relay's contract.** It is the same contract as pi-ai's
`forwardStream`, and Pi depends on it: Pi awaits `events.result()` after
its `for await` (`generation.js:605`), and `end()` with no result never
resolves `result()` (`pi-ai/dist/utils/event-stream.js:51-55`). So the
relay always ends with a result:
- it pushes each inner event on, and ends with the inner `result()`,
  so the message, its `usage` and `durationMs` are the inner stream's;
- the retire trigger runs detached and its errors are caught; an
  exception from it or from any observer never stops the relay;
- if the inner iteration throws or ends without a result, the relay ends
  as `lazyStream`'s `.catch` does (`pi-ai/dist/api/lazy.js:57-65`): an
  `error` event and `end(message)` with an `AssistantMessage` whose
  `stopReason` is `aborted` if the signal has aborted, else `error`.

**Telemetry.** Today the wrapper calls `telemetry.start` for llama-swap
before the inner call, and `telemetry.end` when the stream's `result()`
settles (`stream-freeze.ts:205-206, 228-230`). A refused call must not
leave a progress slot open, nor end one it never opened. The wrapper calls
`telemetry.start` only after the approval check passes, and ties
`telemetry.end` to that same id: a call refused before the check opens no
slot and ends none; a refusal inside `fetch` comes after the start, and
the relay's `result()` always settles, so it ends that slot once.

**Approved but not yet sent.** Between the approval and the network,
pi-ai runs its lazy setup: auth and provider loading (`lazyStream` with
`applyAuth`, `pi-ai/dist/models.js:465-481`), which awaits. A T1 in that
window would supersede what was approved. So the wrapper checks again at
the last moment it reaches: in the per-call `fetch` it already installs
(`stream-freeze.ts:209`), before each real fetch, retries included, it
compares the approval's head revision id and removal version with the
Brain's. A mismatch is a refusal. The `fetch` starts `interruptRun`
detached, as below, waits for the signal to abort, and then throws the
abort; pi-ai's retry loop rethrows an abort whenever the signal has
aborted (`provider-retry.js:86-87`), so the run ends `aborted` the same
way. If `interruptRun` finds no live run, the signal will never abort:
the `fetch` then throws at once, and no run waits to classify the
failure. The check matters most during pi-ai's own retries: they resend
the same payload after a backoff of up to 60 s
(`provider-retry.js:3, 98`) without passing Pi's hook again, so a
removal in that wait would otherwise reach the provider. Because only a
removal bumps the version, and a new head revision is named only when
the head text changes (B.4 a, step 1), a T2, a restore or a write outside
the context never refuses a request (B.6 lists what still does).
Bedrock's SDK client and Codex's WebSocket transport
(`openai-codex-responses.js:195-201`, transport `auto` tries the
WebSocket first) do not send through `options.fetch`; they get the check
only before the inner call, and that gap is the setup's await (B.6). It
wraps `stream`
and `streamSimple` (`stream-freeze.ts:196`). `complete` and `completeSimple`
call `this.stream` and `this.streamSimple` (`pi-ai/dist/models.js:473-486`),
so through the gated object they are gated too, and refused, as they never
have an approval. Carto disables Pi's compaction, their one caller
(`live-session.ts:260`, `compaction.js:133`). `fetchDeferred` is not
gated, only observed for the retire (above). It sends no messages: it fetches the answer to a request already
sent (`generation.js:197`), which cannot be recalled (B.4 a).

**A refusal has one outcome: the run ends `aborted`, as an Interrupt.**
- The wrapper returns a pi-ai `AssistantMessageEventStream` that emits
  nothing until the request's `signal` (`runtime.signal`,
  `generation.js:150`) aborts. It checks `signal.aborted` first: a
  listener added to a signal that has already aborted never fires, so an
  already-aborted signal ends the stream at once. Then it ends the way pi-ai ends an aborted
  stream (`lazyStream`, `pi-ai/dist/api/lazy.js:56-62`): it pushes
  `{ type: "error", reason: "aborted", error: message }`, where `message`
  is an `AssistantMessage` with `stopReason: "aborted"`, and calls
  `end(message)`. The result must be given: Pi reads it with
  `await events.result()` after the `for await` (`generation.js:594-605`),
  and `EventStream.end()` with no argument never resolves `result()`
  (`pi-ai/dist/utils/event-stream.js:46-55`). A stream that only ended
  would leave the run waiting forever, and `abortTask`, which waits for the
  run (`scheduler.js:436`), with it.
- It starts `interruptRun` **detached**. A refused call has no approval, and
  `streamSimple(model, { messages }, options)` carries no task id
  (`generation.js:594`), so the task comes from where `interruptRun` reads
  it: `pi.live.run.taskId` (`live-session.ts:980-984`). The only model
  caller is the run's generation, since Carto disables compaction. Awaiting it inside the wrapper would deadlock: `abortTask`
  waits for the run to finish (`scheduler.js:436`), and the run is waiting
  on this stream.
- When the stream ends, `classify` first calls `throwIfAborted`
  (`generation.js:616`), so no assistant entry, retry or `model_error`
  follows. The abort handler ends the run `unanswered` with reason
  `aborted` (`generation.js:331`). A thrown error or an error stream would
  instead race the abort: `faulted`, or a retry and then `model_error`.
- If `abortTask` fails, the session is failing; the stream ends when the
  Harness closes. If `interruptRun` finds no live run, no run can be
  waiting to classify this stream, and it ends at once.

This is an Interrupt, not a Cancel (SPEC §9): no Cancel record is written,
queued messages stay, and a collapse carries the run's inputs (question 6).
The person is told why. Headless today prints "(the run ended … — nothing
was left to do)" for any unanswered end (`headless.ts:399, 465`).
After a refusal it prints the refusal's reason instead, and that the run is
stopped and `/resume` tries again; the driver learns of the refusal from
the session state the wrapper sets. Nothing stale reaches the provider, because the
wrapper is the last step before the network.

The `carto-context` section also reads the Brain-named revision, so the
`pi.system` entries Pi records track the head actually sent.

**Several operations at once.** Rule 8 queues rows instead of allowing only
one. A second apply-now during a run gets its own row, and its replacement is
computed with the first row applied. P is submitted one at a time per
generation, in queue order (B.4 a, step 3), so queue order is the inbox
order Pi places them in, and the last-edit-wins rule cannot bring a part
back. This keeps what today's serialized `omitQueues` gives, without waiting
for placement.

#### B.6 What the code and dependencies do not settle

- **Settled since the last draft: `interruptRun` withdraws nothing.** Pi
  withdraws queued inputs only on a conversation abort or a cascade below a
  cancelled task (`scheduler.js:488, 891`). A run task's abort settles only
  the run's own inputs (`generation.js:331`). See B.1 and question 4.
- **Settled since the last draft: how a refused call ends.** The wrapper's
  refusal holds its stream until the run's signal aborts, so the run always
  ends `aborted` (B.5). It does not depend on how Pi classifies a failed
  call.
- **Whether Pi stores a withdrawn input's content anywhere else.** A
  withdrawal removes the inbox item (`removeInboxItem`, `inbox.js`), and
  submissions store no content. Whether earlier versions of the `pi.inbox`
  document survive in WAL frames or free pages was not checked. If they do,
  they are the same class of copy as the decision in B.4 a, and go when
  the generation is removed.
- **Where the body goes beyond the wording of the decisions**, for the
  person to see. The decisions' wording stands; these are the body's
  readings of them:
  - Question 6 lists reasons and says "except the person's Cancel
    (`aborted`)". The body carries a run stopped by a single `Ctrl-X`, whose
    reason is also `aborted` (B.1), because question 8 (iii) says delivered
    messages are never dropped and a Cancel names no run. Only what a
    Cancel withdrew is not carried, and it is no longer queued.
  - Question 6 does not list `no_model` and `nothing_to_answer`. The body
    carries every unanswered reason (B.4 e, step 3).
  - Question 6 speaks of an automatic collapse, question 7 of queued
    messages. Under question 7's "one carry path", the body also carries a
    failed or stopped run's inputs at a person collapse.
  - The body leaves out queued state blocks, and records that are deleted,
    archived, or marked for delete or archive (B.4 e, step 3). The wording
    does not mention them. For archive the body reads SPEC §4.1 ("not in
    the head") as "never put back in front of the model".
  - Question 11 says only a crash before the first request keeps a row.
    The body retires a row on the request's first model output (the first
    relayed event other than `start` and `error`), not when the request
    is sent: an HTTP error and a stream that opens with an error (Codex,
    `openai-codex-responses.js:553, 558-571`) both mean the model never
    took the messages. An error after some output does retire.
    Question 15 decides this reading. **Consequence:** any stop, abort or
    collapse before the request's first model output keeps the row,
    however long the request has been out. A slow local prefill can take
    a minute or more; a stream held by a pause relays nothing. A later
    collapse then carries the message once more, and the agent may see it
    twice. The same holds after a `SIGKILL` between the first output and
    the retire commit, then a reopen, and for a retire commit that fails
    (B.4 e, step 9). A `deferred` answer is not output (B.5): its rows
    retire when the polled answer arrives, and after a restart only at the
    next relayed output.
  - Question 10 speaks of `Ctrl-X`, a Cancel and a delete. Rule 8 also
    makes a message send, a pause and a model switch wait, and keeps
    today's refusal for archive, restore, other marks, pins, editors and
    `Ctrl-R`. Today a pause lands at once on the closing session and can
    be lost (rule 8). The archive view's restore, pin, apply-now and
    withdrawal are not refused today; they gain the refusal. A waiting
    delete is parked on `admitting` only and reaches its view's queue
    after the collapse, so it cannot deadlock the collapse's wait on that
    queue (rule 8). Headless `/model`, `/pause` and the held-stream
    `/resume` wait for a collapse pending or in progress, not for
    `exclusive`.
  - Questions 8 (iii) and 10 together give question 14: a Cancel during a
    collapse waits, and by then the collapse has written the carried
    messages as delivered entries, so it drops nothing. The status line
    says so, and the person can delete them by hand (B.4 i).
  - A Chat edit of a record bound to an unretired carry row also replaces
    the row's text (B.4 c). No decision covers it; without it a later
    carry would bring back the old text.
  - Question 2 says no second copy of message content is written. Carry
    rows do hold a second copy of a carried message's text in the Brain,
    until they are retired. Rule 6 allows it, as for a work edit's value:
    until the model has seen the message, the row is what lets the next
    collapse carry it. Retiring deletes it and sets the cleanup marker.
  - Question 3's repair keeps the prompt prefix by reusing the latest
    `pi.system` head text. The body reuses it only when its hash equals
    the hash the Brain recorded for the named revision; otherwise the
    repair rebuilds the head from the Brain and the prefix is lost
    (B.5 step 5). After a crash between a T1 and the next `prepare` that is
    the normal case, because the latest entry still holds `R0`.
  - The wrapper's last check before sending runs in the `fetch` it
    installs. Bedrock's SDK client and Codex's WebSocket transport do not
    send through `options.fetch`; they get the check only before pi-ai's
    lazy setup, so a removal during that await can still be missed for
    them (B.5).
  - A removal during a pi-ai retry backoff stops the run. pi-ai resends the
    same payload without Pi's hook, so the wrapper refuses it if a delete
    or archive of content in the context committed meanwhile (B.5).
    The run ends `aborted` like an Interrupt; headless then stays stopped
    until `/resume`, and the TUI until `Ctrl-R` or a message. Writes that
    remove nothing from the context (a T2, a restore, a mark) never do
    this. A delete of a Ledger or Atlas record in neither the head nor the
    live store usually does not either, but it can: its head rewrite pulls
    in later Brain writes, such as a new pin (B.4 a, step 1), and a
    changed head names a new revision, which the wrapper's check sees.
    That costs only liveness, never correctness. Every delete or archive
    of a Chat record does, even one that
    turns out not to be in the request, because a queued person message
    can be placed between prepare and T1.
  - A delete that waits through a collapse re-resolves its target. When
    the collapse swept the item into the archive, a mark becomes the
    archive's delete mark and a delete-now drops the archive row at once,
    with no second confirmation. No case was found where such a delete is
    lost silently: a target found nowhere is reported as already deleted.
  - When carry delivery finds the destination's inbox not empty, Carto
    exits rather than reopening, and a second failure at startup refuses
    to open with only "try again". No decision covers it; it follows
    question 12's style (B.4 e, step 8).
  - A plain unpin of an item the head shows keeps it visible until the
    next collapse, then archives it, as SPEC §4 step 2 says (B.4 b). That
    is a visible change from today: `ephemeral.unpin` removes the item
    from the Brain, the head is built only from pinned items
    (`projectContext`), and the next same-generation head rewrite drops
    it at once (B.1); after a collapse it goes nowhere. An unpin
    therefore no longer frees head space within the generation.
  - The carried text of a delivered input is its current text: an edit
    made after a stop is carried, not the original (B.4 e, step 3).
  - A state-block `start` row ends its journal once admitted; it is not a
    person message, so question 11's retire rule does not apply to it.
  - Question 9 keeps each message's mode. Written in before the run starts,
    the mode no longer changes when a carried message is read; it is kept
    as data only.
  - Questions 8 (ii) and (v) speak of the state after a stop. A failed run
    strands queued inputs the same way (B.1), so the body applies the same
    edit refusal and the same header state after a failed run.
- **SQLite directory sync.** Whether SQLite `fsync`s the directory when it
  creates a new database file was not checked against SQLite's source.
  Carto `fsync`s the directory itself.
- **Entries appended at reopen.** Whether `harness.root` or a model reconcile
  appends entries at reopen is not known. It matters only to the edit
  conflict test, which is written to tolerate it.
- **Freshness marks.** `refreshFreshness` commits stale marks before the
  collapse transaction. They are idempotent, but they are not part of the
  decision.
- **Rewrites pull in later Brain writes.** Today `rewriteHeadSnapshot` brings
  every Brain write since the collapse into the head. This gate keeps that
  behaviour and does not judge it against SPEC §5.6.
- **No reset concern.** Carto never calls `reset` and never writes
  `head: "self"`, so an earlier worry about reset-shaped requests does not
  apply.

#### B.7 Questions for the person

1. **Stage 1 — decided (person, 2026-12-04): (a).** An automatic collapse
   that stopped before it committed is run again by itself on the next start,
   reusing the attempt's carry rows (never recomputing them) and delivering
   each carried message exactly once to the rebuilt agent. The old generation
   is not resumed and the messages are not returned to it.
2. **Stage 2 — decided (person, 2026-12-04): (a).** A message whose sending
   was interrupted before Pi took it is reported on the next start: the
   person is told one message did not arrive and must be sent again. The
   Brain keeps only the content-free marker; no second copy of message
   content is written.
3. **Stage 3 — decided (person, 2026-12-04): refuse to open, and offer a
   confirmed repair.** Carto never repairs silently. On the person's
   confirmation it recovers the head text from the live store's latest
   `pi.system` entries (keeping the prompt prefix) and rebuilds the sidecar —
   frozen Chat selection, part order for the next collapse, head-ephemera
   handles — from the Brain.
4. **Stage 2 — decided (person, 2026-12-05): the first `Ctrl-X` stops and
   keeps; a second `Ctrl-X` drops queued messages.** (Replaces an earlier
   record that said `Ctrl-X` "stays SPEC §9's Cancel … drops queued person
   messages, as today". That premise was false: today `Ctrl-X`
   (`src/ui/commands.ts:43`) calls `interruptRun`, which aborts only the run
   task (`harness.abortTask`); Pi withdraws queued inputs only when a whole
   conversation is aborted (`withdrawInputs`, `scheduler.js:488, 891`), so
   today queued messages survive `Ctrl-X` and the next run answers them.)
   - The first `Ctrl-X` stops the run and keeps the person's queued messages,
     as today.
   - A second `Ctrl-X` drops the messages still queued. That second press is
     SPEC §9's Cancel; SPEC §9 is to be updated to describe the two presses.
   - A Cancel's withdrawal is an intended outcome. An input marker whose
     message was withdrawn by the person's Cancel resolves as cancelled, not
     as lost. Carto must record that Cancel durably itself; Pi's `aborted`
     status cannot tell it apart from a stop (every `interruptRun` settles
     inputs `unanswered`/`aborted`).
   - SPEC §9's Interrupt (send now) is unchanged.
5. **Stage 3 — decided (person, 2026-12-04): (a).** On storage where
   `fsync` of a directory fails with `EINVAL` or `ENOSYS` (some FUSE-backed
   paths, such as Termux's `/sdcard`), Carto treats it as "not supported",
   continues, and shows a one-time notice that crash safety on this storage
   depends on the platform. Any other error still fails the operation.
6. **Stage 2 — decided (person, 2026-12-05): (a).** An automatic collapse
   carries the inputs of a run that ended unanswered for any reason except the
   person's Cancel (`aborted`): `model_error`, `interrupted`, `restart_limit`,
   `turn_limit`, `faulted` and `orphaned`. This widens today's
   `unansweredInputs`, which carries only `model_error`.
7. **Stage 2 — decided (person, 2026-12-05): a person collapse carries
   queued messages, as an automatic collapse does.**
   - Today a person-started collapse stops the run, drops the person's queued
     messages with a status line ("queued message(s) dropped by the
     collapse", `app.ts:1895-1907`), and carries nothing. That changes: the
     person collapse carries them into the new generation, and the status
     line goes.
   - A person who wants them gone presses `Ctrl-X` twice before collapsing
     (question 4).
   - Both kinds of collapse follow one carry path and one recovery design.
8. **Stage 2 — decided in all five parts (person, 2026-12-05): what
   exactly a second `Ctrl-X` is.** After the first press no run is live,
   and the kept messages wait in Pi's inbox. They stop
   being queued as soon as anything is admitted: the person's next message,
   `Ctrl-R`, a sleep wake or tree read, or one of Carto's own writes (B.1).
   The design already holds P's writes back (B.4 a, step 3). Five parts:
   - **(i) Which press is the Cancel. Decided (person, 2026-12-05): (a), by
     state.**
     - (a) By state: any press that finds no live run and at least one
       queued input. A quick double press works, because presses are
       serialized (`app.ts:2794`). If something placed the kept messages
       first, a new run is answering them, and the next press is a stop
       again; it keeps whatever is queued then. After a failed run that left
       inputs queued (Pi's `afterFailedRun: "keep"`), the first press is
       already a Cancel.
     - (b) Armed, like `Ctrl-C` to leave (`compose.ts`): the first press
       arms for a short window, and a second press inside it is the Cancel,
       whatever the state. After the window a press is a stop again.
     - (c) As (a), and reaching back: if a new run has already placed the
       kept messages, the second press also stops it and omits their
       entries (an apply-now delete in the live store, not a withdrawal).
     - Recommendation: **(a)**. It is the decision's wording, "drops the
       messages still queued", needs no timer, and the status line after
       the first press says what a second press would drop.
   - **(ii) An edit while messages are kept. Decided (person, 2026-12-05):
     (a), refuse it.** An edit is placed at once,
     so it would place them and start a run (B.1).
     - (a) Refuse it, with "N queued messages wait: send one, or `Ctrl-X`
       to drop them".
     - (b) Allow it; the run starts on the kept messages, as today.
     - Recommendation: **(a)**, the same rule as P's writes.
   - **(iii) The inputs of the stopped run. Decided (person, 2026-12-05): (b).
     Delivered messages are never dropped; the person deletes or archives
     them by hand.** A Cancel drops only what is queued and does not name the
     stopped run. (Option (a) below is rejected.) They are in the context, not
     queued. Under question 6 a later collapse carries them.
     - (a) A Cancel also names that run, so a collapse does not carry its
       inputs.
     - (b) A Cancel drops only what is queued; the stopped run's inputs are
       still carried.
     - Recommendation: **(a)**. A second press says the person wants no
       answer now.
   - **(iv) The Chat records of dropped messages. Decided (person,
     2026-12-05): (a), they stay.**
     - (a) They stay in the Brain, as after today's person-collapse drop.
       Deleting them is a separate act.
     - (b) A Cancel deletes them, as a gate A deletion.
     - Recommendation: **(a)**.
   - **(v) After the first press. Decided (person, 2026-12-05): visible
     waiting; `Ctrl-R` delivers.** Today the kept messages are stranded:
     the stop ends the run without placing them (`generation.js:305-333`),
     and the header keeps saying "running" because each queued message's
     delivery wait never settles (`app.ts:2007-2022`, `run-activity.ts`),
     which also disables `Ctrl-R` (`app.ts:2809`). Instead:
     - The header shows a stopped state with the number of queued messages,
       not "running".
     - `Ctrl-R` resume is enabled and delivers the kept messages (it starts
       a run on them). A second `Ctrl-X` drops them. The person's next
       message also delivers them, as today.
     - A queued message's wait no longer holds the "running" state.
9. **Stage 2 — decided (person, 2026-12-05): carried messages are queued
   together as real messages.** Each stays a separate message with its own
   entry, Chat-record binding and mode, and the new generation's first request
   sees all of them. The options offered (first message starts the run; join
   into one input; state block first) were rejected.
   - Why today's code cannot do this: an input admitted to an idle
     conversation starts a run at once (`submissions.js:258-262`), and Pi
     allows one admission per commit (`ReadAfterWrite`, `submissions.js:44-48`;
     README "once per commit"), so admitting inputs one by one starts the run
     on the first.
   - Mechanism (proposed, read in Pi's source, not yet tested): for each
     carry row, one `write` submission whose entry has `model` (a user
     message) and the `carto.user` binding, with `requestId`
     `carto.carry:<attempt>:<seq>`; an idle write with `model` is appended
     without starting a run when the inbox is empty. Then one `continue`
     submission (`requestId` `carto.carry:<attempt>:go`), which starts one run
     on the context, so the first request holds all the messages
     (`submissions.js:200-232`, README "Items a failed run left queued…").
   - Consequences the writer must design: recovery must re-issue the
     `continue` after a crash between the last write and the `continue`
     (the carry rows record "writes done, continue pending"); the carried
     writes settle `done` at once, so anything waiting on a carried
     message's answer waits on the `continue` submission; the run's `first`
     entry is unset (check what Carto's hooks read); the state block is
     unchanged. **Pause — decided (person, 2026-12-05): carried messages are
     delivered even while paused, as today and as SPEC §4 says** ("A paused
     agent is not restarted, but the person's own messages are still
     delivered"; `live-session.ts:1242-1245`). The `continue` is submitted
     while paused. (An earlier line here, "no `continue` while paused", was
     wrong against the code; the design body must drop its hold-until-unpause
     rule.)

10. **Stage 2 — decided (person, 2026-12-05): `Ctrl-X` during a collapse
    keeps today's behaviour.** The press waits until the collapse finishes and
    then acts on the new session (`app.ts:2791-2794`: "a stop pressed during
    replacement targets the newly opened session"). It is not refused. The
    refusal of person actions during a collapse (rule 8) must not cover it;
    where a Cancel or a delete would break the collapse's recovery rules, the
    design makes that action wait, not fail, unless it cannot.

11. **Stage 2 — decided (person, 2026-12-05): (1), a carry row is retired
    once the agent has seen it.** A carry row is retired as soon as the first
    model request of the new generation went out containing its message. After
    that, no later collapse carries it again, even if the run was stopped or
    failed. Only a crash before that first request keeps the row. This
    replaces "retire when a run holding the rows ends answered" (B.4 e step 9,
    B.3, B.6). Chat records are not affected: they stay, as question 8 (iv)
    says.
12. **Stage 2 — decided (person, 2026-12-05): (a), only "try again".** Carto
    refuses to open, says why, and offers nothing that touches data; (b) and (c)
    are not offered. A cause the person cannot fix keeps the project closed,
    and a wipe is then the way out. (Options as asked:) what Carto offers when
    re-running a stopped collapse keeps failing. Question 1 re-runs a collapse that stopped before it
    committed. If the re-run fails every time (a corrupt source store, a
    check that keeps failing, an I/O error), the project never opens. Carto
    refuses to open and says why (B.5 step 6); the question is what it then
    offers, on the person's confirmation:
    - (a) Only "try again". The person fixes the cause outside Carto. No
      data is touched, but a cause the person cannot fix keeps the project
      closed.
    - (b) "Rebuild without the old store": run the collapse with an empty
      sweep. The new head comes from the Brain, the carry rows are
      delivered, and the old store is kept on disk, unnamed, and reported,
      as an unnamed store is today (rule 2). Nothing is deleted, but what
      the old store held that is not in the Brain (unpinned tool output,
      reasoning) is not archived and leaves the model's reach.
    - (c) "Go back to the old generation": drop the attempt and reopen the
      source, admitting the carry rows back into it. This reverses
      question 1's "the old generation is not resumed", and the source may
      be what fails.
    - Recommendation: **(a) and (b) both offered**, (a) first. (b) loses no
      bytes and always lets the project open.
13. **Stage 3 — decided (person, 2026-12-05): (b).** A person collapse keeps
    the pause too, as an automatic one does; a restart still forgets it. (Asked
    as:) does a pause survive a person collapse and a restart? Today the pause is memory-only (B.4 e, "Pause"). A `SIGKILL`
    forgets it, and a person collapse opens the new generation unpaused,
    while an automatic collapse keeps it (`live-session.ts:204, 1241`).
    Carried messages are delivered either way (question 9).
    - (a) Keep today's behaviour.
    - (b) A person collapse keeps the pause too, as an automatic one does; a
      restart still forgets it.
    - (c) Persist it with the project modes (`setProjectModes`, which
      already keeps read-only and file scope), so it survives a restart as
      well.
    - Recommendation: **(b)**. The pause is the person's and should not
      depend on who started the collapse; persisting it across a crash is a
      larger change with less need.

14. **Stage 2 — decided (person, 2026-12-05): a Cancel during a collapse
    drops nothing.** Its presses wait with the other waiting actions
    (question 10) and act on the new session. By then the collapse has written
    the carried messages as delivered entries, which a Cancel never drops
    (question 8 (iii)). The status line says so: the collapse already
    delivered the messages, and the person can delete them by hand. B.6 lists
    this as a consequence of questions 8 (iii) and 10.

15. **Stage 2 — decided (person, 2026-12-05): (1), a carry row is retired at
    the request's first model output.** Question 11's "once the request went
    out" is read as the first real output of that request (the first relayed
    event that is neither `start` nor `error`). A stop or collapse before any
    output (a slow prefill, a held stream) keeps the row, and a later
    collapse carries the message once more. Retiring at send time was
    rejected: a provider that rejects the request as its first event would
    lose the message. B.6 lists this as a case beyond question 11's wording.

#### B.8 Acceptance checks

Each check stops a child Carto process with `SIGKILL` at a named point, using
an injected stop between two steps that only the tests use. It then reopens
and inspects the Brain, the Pi store, the head files and the next model
request **as the provider received it**. A request the hook produced but
the wrapper refused must not appear there. Two kinds of fake provider are
used:

- **A local HTTP server reached through pi-ai's real adapters**, for
  everything that depends on what happens below the stream: status codes,
  pi-ai's retries, error-first streams and the wrapper's `fetch`. It serves
  at least an OpenAI-compatible adapter, one Google adapter, and Codex
  over both SSE and a local WebSocket (the WebSocket shape is not
  reachable over HTTP). The retire checks, the retry checks and the
  approved-but-unsent check run on it; each must fail if the
  output-only retire rule or the `fetch` check is removed.
- **A stream-level fake registered behind `freeze.gate`**, which records
  every call that passed the wrapper's approval check. It is used only for
  what lives above the stream: the hook's rebuild, approvals and how a
  refused stream ends.

- **Record apply-now**: delete and archive, with the record in the frozen
  head and in the body. Stop before T1, after T1, after each P submit, and
  after T2. Repeat each stop with an idle session and with a stored run left
  in `prepare`, `request` and `retry`, and in tools. Each must show:
  - the record is never in a model request after T1;
  - the archive row exists exactly once for archive;
  - there are no unnamed head files;
  - the head bytes before the changed part are identical to `R0`.
- **Deleting a person message that is still queued**, behind a live run and
  after a stop kept it. Stop after T1 and after the withdrawal. Repeat with
  the run's boundary racing the withdrawal. Each must show:
  - the message never placed and never in a request, or, when the
    boundary won (`already_placed`), its entry omitted;
  - no carry row and no carried input for it at a following collapse.
- **Deleting an agent Chat record** whose call result an earlier collapse
  archived: no archive row holds its text after T1, and a collapse never
  archives a `chat` call's result.
- **Apply-now after a stop or a failed run kept messages**: no run starts,
  the row's write is parked, the request hook and the sweep enforce it, and
  P is submitted once a run is live again or after a Cancel. A second
  apply-now parks behind the first, and their writes reach the inbox in
  queue order.
- **Cancel with a parked write**: the Cancel completes at once (no wait
  behind the parked write), the parked write is then released, and the
  person's next message does not place any dropped message. The same for a
  deletion's withdrawal of a queued person message with a parked write in
  front of it.
- **Parking edge cases**: a withdrawal that returns `already_placed` while
  inputs are kept parks its omit, and no run starts; a queued write left by
  a stop is not counted by the header, by C1 or by the parking check; a run
  started between the parking check and the submit is impossible, because
  both are one Pi commit (the test forces a boundary at that point).
- **`R0` after a delete with a parked write**: `R0`'s files are gone right
  after T1, while the row is still parked, and a stop after T1 retries
  their removal first.
- **Ephemeral apply-now, same-generation unpin and plain unpin**, pinned and
  released, in the head and in the body:
  - the item is never in neither place for archive;
  - for delete-now, Pi's raw entry stays until collapse;
  - a released item stays in the head through a later rewrite and is in the
    archive after the next collapse;
  - an item pinned in this generation, brought into the head by a rewrite,
    then unpinned: it becomes a released head ephemeral, the next rewrite
    leaves the head bytes before it unchanged, and the next collapse
    archives it once;
  - a released head ephemeral pinned again, by the person and by the
    agent: one Brain item, pinned, no release; the next collapse carries
    it as pinned and writes no archive row.
- **Edit**, Chat and work. Stop after the Brain commit inside the callback,
  after the Pi commit, and after the row is cleared. Each must show:
  - the edit placed exactly once;
  - a pending row is substituted in requests;
  - no old text in the row;
  - a `!d`-removed sibling part does not reappear;
  - a work edit conflicts with a `carto.apply-now` entry on its target
    appended after the editor opened;
  - an edit is refused while a stop or a failed run left inputs queued.
- **Restore**, collapse-committed and `!r`, including a paired result. Stop
  around each Pi write and before `restore-complete`. Each must show:
  - the item restored once, and its archive row gone once;
  - the gate C case refused at every retry.
- **`!r` unfinished at a collapse**: its write unsubmitted, queued, placed,
  and, for a pair, half placed. Each must show the item restored exactly
  once, in the destination, and never swept as a new archive item.
- **Automatic collapse** with carried inputs. The inputs include two
  identical texts, an image, a `steer` input, a `followUp` input, a queued
  state block, and a failed-run input of each reason, `aborted` by a stop
  included (question 6). Stop at every step 1–10, between every carry
  write, between the last write and the `continue`, and after the
  `continue`. Add an input sent during the collapse, and a stopped run
  followed by a Cancel of what was queued. Each must show:
  - each carried message written exactly once, in order, with its content
    and binding, and the **first** request of the new generation holding
    all of them;
  - exactly one `continue`, and exactly one run started by it;
  - the state block not carried;
  - the stopped run's inputs carried after the Cancel, and the Cancel's
    withdrawn inputs not carried;
  - the head leaving out exactly the carried Chat records;
  - the source present at every stop before 6;
  - a rolled-back attempt re-run from its rows only, before any Harness
    opens the source: with a stored source run left in `request` and with
    queued operation rows, no source task resumes, no Pi write reaches the
    source, and nothing carried is answered in the source;
  - at most one System Chat;
  - while paused: the carried messages written, the `continue` sent and
    its run started, and no `start` row (question 9);
  - `SIGKILL` while paused with the journal `written`: the reopened session
    is unpaused (question 13: a restart forgets the pause), sends the
    `continue` once, and the first request holds every carried message;
  - each carry row retired at the first model output of a request holding
    its message (questions 11 and 15), and not before: a request that
    reached the server but produced no output yet retires nothing, and a
    request the wrapper refused retires nothing. A carry run stopped or
    failed after that output leaves no row, and the next collapse does not
    carry the retired messages;
  - the agent calls `collapse` in the carried run's first answer, so the
    carried messages were seen once and a run ended right after: the next
    collapse carries none of the retired rows;
  - on the HTTP fake, the first carried request is answered 500, then
    429: nothing is retired after either. When retries run out, the
    run fails `model_error` and the next collapse carries every row. When
    a retry succeeds, its first model output retires them;
  - a 200 stream whose first event is an error, on Codex SSE, Codex
    WebSocket and an OpenAI-compatible adapter: nothing is retired;
    output followed by an error retires;
  - a retire commit still outstanding when a collapse starts: T-reserve
    waits for it, and the retired rows are not carried;
  - a retire commit made to fail: it is reported once, no unhandled
    rejection occurs, the rows stay, and the next request retires them;
  - a first response that retires every row before step 8 sets
    `running`: the journal is already gone, and setting `running` changes
    nothing and raises nothing;
  - `SIGKILL` after the first output was relayed and before the retire
    commit, then reopen: the restarted run's first output retires the
    rows. Again with a collapse asked for while that restarted request has
    no output yet: the rows are carried once more, and only once;
  - in a live process, a stop or collapse right after the first output
    is relayed: the retire is already in the outstanding set, T-reserve
    waits for it, and nothing is carried again;
  - a carried run stopped before its first model output, both before its
    first request and while a request is out with no output (slow
    prefill): the next collapse carries the unretired rows once, ahead of
    the rest;
  - a `deferred` answer: the `done` with `stopReason` `deferred` retires
    nothing; the polled answer retires the rows; after a restart between
    the two, the next relayed output retires them;
  - every journal ends: carrying nothing (person collapse, paused automatic
    collapse), only a `start` row, and its last row deleted by an apply-now
    once the collapse returned;
  - a later collapse never carries a `start` row;
  - a queued input or a queued write made to appear in the destination's
    inbox between two carry writes: the next write is not admitted,
    delivery stops and reports, no run starts, and the next start finishes
    delivery in order;
  - a queued write in the source (a P submitted during a run, left by a
    stop) is not carried;
  - with a rest wake or tree read starting a run before the collapse's turn,
    that run stopped by step 2 and its inputs carried;
  - a stop inside a re-run, after the destination head is written and after
    its store is created: the next re-run uses a new destination id, meets
    no existing file, and the old destination's files are deleted;
  - a stale T-commit (a Brain change forced by the test) rolled back and
    re-run from the rows;
  - between step 4's snapshot and T-commit, the test writes bookkeeping
    alone, with no record change: a carry row inserted and retired, an
    operation row inserted and deleted, a journal update and a
    removal-version bump. None trips the stale check.
- **Person collapse**: the same stops and inputs, during a run and after a
  stop kept messages. It must show:
  - queued messages and the stopped run's inputs carried, as question 7
    decides, with no "dropped by the collapse" line;
  - a rolled-back person collapse re-run on the next start with its
    `trigger` and `reason`;
  - no `start` row, and nothing started when nothing is carried;
  - while paused: the destination is paused too (question 13), the carried
    messages are written and the `continue` sent;
  - no run placing an input after T-reserve, with a sleep's rest and a tree
    read live when it starts;
  - from the moment the collapse is asked for until step 8's writes are
    in: a send, a first-press stop, a second-press Cancel, a delete (mark
    and applied now, from the Context view, Atlas, Ledger and the archive
    view), a pause and a model switch each wait and then act on the new
    session, in order; archive, restore, other marks, pins, an editor and
    `Ctrl-R` are refused with "collapsing — hold on", the archive view's
    included;
  - an ephemeral item in the body deleted during a collapse that sweeps
    it, once as a mark and once applied now: after the collapse the
    archive row carries the delete mark, or is dropped; nothing is lost
    silently. The archive view's `d` `d` during a collapse ends in the
    drop. A record the collapse already deleted is reported so;
  - a delete pressed during a collapse, with a context action already
    queued when the collapse began: the collapse completes (no deadlock on
    `contextActionQueue`), then the delete runs. Again with a second
    collapse asked for before the delete's turn: the delete is not
    refused and runs before that collapse's T-reserve;
  - a pause pressed during a collapse, before and after T-reserve: the new
    session ends up paused, the source's `togglePause` never runs, and the
    carry's run is held or interrupted as a pause does;
  - a Cancel pressed during a collapse that carried messages: nothing is
    dropped, the carried entries stay, and the status line says the
    collapse delivered them and they can be deleted by hand (question 14);
  - a first-press stop during a collapse whose carry starts a run: the
    stop acts on that run in the new session, and the carried rows are
    retired or kept by question 11;
  - headless: `/model`, `/pause` and `/resume` during an automatic
    collapse wait for it and act on the new session; neither waits for the
    carried run that follows. Again with the line arriving after the watch
    saw the collapse request and before `settle` got `exclusive`: it still
    waits and never acts on the source. During a live run in which the
    agent called `collapse`, `/pause` acts at once on that run, and the
    collapse starts only after it returns. Again with `/model` still in
    flight (its switch delayed by the test) when the run ends: `settle`
    waits for it, and the switch lands on the source before the collapse
    closes it, never on a closing session.
- **Input marker before a collapse**: an M3 that fails in-process, then a
  collapse. The marker is resolved before T-reserve, its record written,
  and its message carried.
- **Stop and Cancel** (B.4 i). A first press during a run with messages
  queued, then a second. Stop after C1 and between withdrawals. Repeat with
  a boundary racing a withdrawal. Each must show:
  - after the first press: no run, the messages still queued, no Cancel
    record;
  - after the second: the Cancel record, every listed input withdrawn once,
    and `already_placed` reported;
  - a press after something placed the kept messages is a stop, and a
    first press after a failed run left inputs queued is a Cancel
    (question 8 (i));
  - the dropped messages' Chat records still in the Brain;
  - the stopped run's inputs not named by the Cancel record.
- **Header after a stop and after a failed run** (question 8 (v)): no
  "running" while no run is live, the stopped state with the queued count,
  `Ctrl-R` offered and delivering every queued message in one run, and a
  sent message's wait never holding "running".
- **Collapse with unplaced operations**: a delete (person Chat, agent Chat,
  body ephemeral) and an archive-now whose P is still queued when a person
  collapse interrupts. Each must show:
  - the deleted content not in the archive;
  - the archive-now item archived once, its grace and pin unchanged.
- **Deleting or archiving a Chat record bound to a carry row**: it waits
  while delivery runs (delete) or is refused (archive). Once the writes are
  in, either omits the carried entry like any person message and removes
  the row, and a later collapse does not carry it. A record marked for
  archive or delete when a collapse starts is not carried.
- **Editing a Chat record bound to an unretired carry row** (the carry's
  run stopped before its first model output), then a collapse: the carry holds
  the edited text, never the old one.
- **Editing a stopped run's input**: a run stopped with nothing queued,
  the person edits the Chat record of one of its inputs, then a collapse:
  the carried message holds the edited text. The same for an input with
  an image: the image is kept.
- **Delivery that finds the inbox not empty** (forced by the test): Carto
  exits without letting any person action run, the next start finishes
  delivery before the UI, and a second failure there refuses to open with
  only "try again".
- **Request enforcement**: with an unplaced row and a stored run left in
  `request` (restarting as `interrupted`, `retry`, `prepare`), and in tools.
  It must show:
  - the outgoing messages carry the effective contribution;
  - an agent Chat call is removed with its result;
  - a sibling `!d` and an earlier Chat edit are respected;
  - two identical person messages placed in one batch, one deleted:
    exactly the deleted one is removed, and nothing is refused;
  - when the hook cannot match, throws before approving, or returns
    messages another hook then changes, the wrapper sends nothing;
  - a `completeSimple` call without an approval is refused;
  - a refusal always ends the run `aborted`: never `faulted`, a retry or
    `model_error`, and the session does not deadlock;
  - after a refusal, queued messages are still queued and no Cancel record
    exists;
  - a refusal finds its task through `pi.live.run`, and the refused stream
    ends with an aborted `AssistantMessage` as its result: `result()`
    resolves, the run ends `aborted`, and `abortTask` returns (a stream
    that only called `end()` would hang the run);
  - a refusal whose request signal had already aborted before the
    stream was made ends at once;
  - on the HTTP fake, an approved request held by an injected stop in the
    wrapper, between the approval and the real `fetch`, while a delete of
    a record in the head commits its T1: the `fetch` check refuses it,
    nothing reaches the server, and the run ends `aborted`;
  - no self-inflicted refusal: a request whose hook does T2 for a placed
    row, and a waiter's T2 between approval and `fetch`, both go out;
  - on the HTTP fake, a 503 with a retry backoff: a delete of a Ledger
    record outside the head and the live store, a restore and a T2 during
    the backoff leave the retry to go out; a delete of a record in the
    head during the backoff refuses the retry, which never reaches the
    server;
  - a `fetch` refusal when no run is live throws at once and nothing
    hangs;
  - the hook runs between a T1's commit and its in-memory head update: it
    reads the file, reports no damage, and sends `R1`;
  - on the Google adapter, which gives no successful `onResponse`, the
    first model output retires the carried rows;
  - the relay stream: an abort mid-stream through it leaves the partial
    committed and the run `aborted`; its `result()`, `usage` and
    `durationMs` equal the inner stream's; `start` then `done` with no
    content retires; a thinking-only answer retires; an exception thrown
    by the retire trigger or an observer still ends the stream with a
    result; an inner stream that throws or ends without a result still
    ends the relay with one;
  - a stream held by a pause through the relay retires nothing until its
    first output is let through; a collapse while it is held carries the
    rows once more (question 15);
  - a slow prefill (the HTTP fake delays its first byte) stopped before
    any output: the rows stay;
  - llama-swap telemetry: a refused call, before and inside `fetch`,
    leaves no progress slot open, and a call refused before the check
    ends no slot it never opened;
  - the hook with a T1 injected between its row read and its approval:
    the approval holds the version read first, the wrapper refuses, and
    the deleted text never reaches the server;
  - a delete or archive of a Chat record that was queued at prepare and
    placed by a boundary before T1, with a retry backoff pending: the
    version is bumped and the retry is refused;
  - a missing head file at the hook's read is reported as damage;
  - a hook head read racing B.4 a step 5's unlink of `R0`: no damage is
    reported, and the request carries `R1`;
  - headless prints the refusal's reason, not "nothing was left to do";
  - with no row pending, the hook's rebuild equals Pi's `view.messages`
    for every stored run state above, so nothing is refused for drift; a
    deliberately skewed rebuild refuses and sends nothing.
- **Two apply-nows on the same assistant entry during one round**: neither
  part comes back. Submitted concurrently, their writes reach Pi's inbox in
  queue order.
- **Idle apply-now**: the row is cleared without a model request, and a
  second operation is accepted.
- **Ordinary input**: stop between M1, M2 and M3, with and without a queued
  run. Include a reply Chat record written before M3, which must still sort
  after the message. A marker whose submission a Cancel record names must
  resolve as cancelled; one withdrawn with no Cancel record must be
  reported as not arrived, never as cancelled.
- **First generation**: stop between each step of B.4 g. Each reopen
  opens the project with no refusal; in particular a stop after g1, with
  the record `creating` and no store on disk, passes step 3, is cleared at
  step 5, and starts again.
- **Head repair**: a crash after T1 and before the next `prepare`, then a
  damaged named revision. The repair must not reuse the `R0` text, and the
  rebuilt sidecar's Chat selection and part order must equal the generation
  record's.
- **Missing live store**: the Brain-named store deleted. Carto refuses to
  open at startup step 3, before any read, and creates no empty store.
- **Re-prepare after a stale T1** whose file deletion failed: the new
  prepare mints a new `op_id` and never meets `EEXIST`.
- **A re-run that keeps failing** (a corrupt source): Carto refuses to open,
  says why, and offers only "try again" (question 12). Nothing on disk
  changes, no other choice is offered, and a fixed cause lets the next
  try open.
- **Head hash**: a named revision whose bytes no longer match the recorded
  SHA-256 on an ordinary open refuses to open and offers the repair. A
  mismatch found by the hook's read approves nothing.
- **Head readers**: after a rewrite, every reader in B.4 h sees the named
  revision: the state block's pin-drift time is its recorded creation time,
  and generations are ordered by the Brain, not by mtime.
- **Project lock**: a second Carto on the same project, including on an old
  `.brain`, is refused while the first lives, and opens after the first is
  `SIGKILL`ed. An older Carto version is not excluded by the lock; that
  check belongs to gate D and §5.1.
- **I/O failures**, injected through Carto's file helper and by a read-only
  `.brain/context/`:
  - a failed write before a decision changes nothing durable;
  - a failed unlink after a decision leaves the cleanup marker and the
    notice, and never undoes the operation;
  - a Pi storage error tears the session down, and reopening finishes the
    operation.

**What these checks cannot prove.** Killing a process leaves the kernel's page
cache intact, so these checks exercise ordering and idempotency, not
durability. They do not show:

- that `fsync` reached stable storage;
- that the device honours flushes;
- how a filesystem orders a rename, an unlink and a directory entry after
  power loss.

Those depend on the platform: ext4 or btrfs on EndeavourOS; f2fs or ext4
under Termux's app storage on Android 12. A FUSE-backed path such as
`/sdcard` may not honour `fsync` the same way. Fault-injection block devices,
for example Linux `dm-log-writes`, need root and are not available on Termux.

A pass therefore means: correct under process interruption and reported I/O
errors. It means correct under power loss **only to the extent** that SQLite
`FULL`, the `fsync` calls above and the device's flush behaviour are
honoured.

### C. Retained output after a call is deleted

Source inspection found that current collapse can copy an omitted call's full
original message into a surviving result's restore payload; Pi's ordered model
context drops an unmatched result. Specify the representation and lifecycle
that retain the output for archive viewing but do not carry or replay the
deleted call, including already pinned or archived results **created in the new
format** before a later call deletion. Old-format archive migration is not a
requirement. Define and verify a clear restore refusal unless a safe alternative
is established; do not assume a synthetic call or rewritten provider message is
equivalent.

**Decision (person, 2026-12-04): refuse.** Restoring an output whose call was
deleted is refused with an explanation that the call was deleted and the output
remains readable in the archive. No synthetic call and no plain-content
restore in this refactor; a plain-content restore can be added later without
changing the stored representation. The refusal covers every restore path:
restore marking, apply-now restore and automatic retry.

### D. Runtime and operational support

Select a specific Node/SQLite pairing and a practical way to install, verify and
update it on the Linux and Termux targets, including development and installed
launchers. A candidate is Node 24.22.3 with SQLite 3.54.1, but no Carto
compatibility test has established it as the choice. Node's `node:sqlite` API
in that release is labeled release candidate. The dated Termux Node LTS recipe
uses shared SQLite, which can change separately from Node. Verify actual Node
and loaded SQLite, not just the package recipe or compile-time version; address
binary provenance and build options as necessary. Determine how mismatches fail
before Brain data is modified and how security updates are rolled out.

Do not claim either device was tested from this sandbox. Establish what
verification can run here and what must be run on the person's devices or a
representative environment.

**Installed versions (2026-12-03, reported by the person from each device):**

| | EndeavourOS x86_64 | Termux, Android 12 aarch64 |
| --- | --- | --- |
| Node | 26.13.1 (Arch `nodejs`; was 22.23.5 `nodejs-lts-jod` until 2026-12-04) | 26.14.0 (Termux `nodejs`) |
| SQLite loaded by `node:sqlite` | 3.54.1, bundled in Node (no shared `libsqlite3` linked) | 3.54.1, shared: the package depends on `libsqlite` |
| SQLite changes when | Node is updated | any `pkg upgrade` |

Both targets follow rolling package repositories. On Termux, a partial upgrade
left Node unable to start (`libicui18n.so.79` not found) until a full
`pkg upgrade`; held-back packages are not a workable way to fix versions there.

**Decision (person, 2026-12-03): minimum versions, checked at startup — not
pinned exact versions.** Carto states a minimum Node and a minimum SQLite,
reads the versions actually loaded at runtime, and refuses before opening or
modifying the Brain if either is below its minimum. Both devices are updated
through their normal package managers; a new version is verified by running
`npm test` on it. The earlier Node 24.22.3 candidate is dropped: it matches
neither device.

**Minimums (person, 2026-12-04): Node ≥ 26.13.1, SQLite ≥ 3.54.1** — the
lowest of each actually running on a target. Node 22 was rejected as the
minimum because its maintenance support ends in April 2027; the desktop was
moved from Node 22 to the Node 26 line so both targets share it. The
`package.json` `engines` field (`>=22.19.0`) and the startup check are
implementation work and are not yet changed.

**Compiler (person, 2026-12-21): TypeScript 7 on both targets.** This supersedes
the decision below. TypeScript 7.1.2 has an `android-arm64` package. On the phone
(Termux, Node 26.15.1) it built Carto in 1.2 s, and the JavaScript was identical to
the output of 6.0.3.

**Superseded: compiler (person, 2026-12-04): TypeScript 6 on both targets.** TypeScript 7
(the native Go compiler) cannot run on Termux: there is no `android` platform
package, and the `linux-arm64` binary is killed with `SIGSYS` at startup because
its file-watcher `init` calls `fanotify_init`, which Android's seccomp policy
forbids. The project moved to TypeScript 6.0.3 (JavaScript, runs wherever Node
does), and the person raised the `npm test` budget from 10 to 20 seconds to
allow for the slower compiler. (On 2026-12-21 the person let it be raised
"a bit"; it is 25 seconds since then.)

**Target verification (2026-12-04, run by the person):** today's suite passes
on both targets with TypeScript 6.0.3 — EndeavourOS, Node 26.13.1: 301/301,
build ≈1.9s, total under 5s; Termux, Node 26.14.0: 301/301, build 9.30s, tests
12.5s, total 22.12s. The phone cannot meet the 20-second budget, so the person
added `npm test -- --no-limit` for checking on it (AGENTS.md §5). This verifies
today's code on both targets; the new storage format still has to be verified
on both once it exists. Gate D's remaining item is implementation work: the
startup check that refuses Node < 26.13.1 or SQLite < 3.54.1 before the Brain
is opened, and the matching `package.json` `engines` field.

### E. Schema, operations and evidence

Specify the physical schema, indexes, transaction boundaries and operation
contracts only once the above lifecycles are coherent. List the old user-visible
semantics the new format must reproduce rather than attempting old-data
conversion. A unique constraint must correspond to the new format's actual
identity rules, not assumptions borrowed from incomplete old-data validation.

Exercise stale edits, marks, pins, grace, handles, ordering, permissive Atlas
links, cache-prefix/resume behavior and error paths.

### F. Diagnostic option plumbing

Specify the CLI flag and propagation to TUI and headless collapse handling;
`/copy-session` and its palette entry must only be available when logging is
on. Preserve the existing content and fallback behavior when enabled. Normal
copy, UI, errors, Pi persistence and recovery are not gated. Disabled logging
must not clear prior logs. Verify the behavior for each execution path.

## 5. Follow-up investigation: concrete paths and decisions still needed

The findings here are from source inspection, not a reproduced crash or a
runtime/byte-deletion experiment. They narrow the gates above without claiming
that they are closed.

### 5.1 Identifying and resetting an old folder

- `src/cli.ts` obtains `brainDatabasePath(root)` and calls `openBrain` before
  either the TUI or the headless driver starts. `brainDatabasePath` calls
  `ensureBrainDirectory`, which creates `.brain` and writes or appends its
  `.gitignore`. `openBrain` opens with the writable Chord adapter, sets WAL and
  creates tables before it decodes a document. Thus neither is suitable as a
  pre-confirmation, non-destructive format check as currently used.
- The current old format has `brain_document(id, document)` with a JSON
  `version: 1`, alongside archive, counter and journal tables. A Brain that has
  no document row is read as `emptyBrain()`: absence of that row is not by
  itself proof of an incompatible or corrupt folder. The source does not assign
  an application-specific SQLite `application_id` or schema version marker.
  A `version: 1` JSON field or table name alone is not a trustworthy claim of
  ownership of an arbitrary directory.
- The installed Chord adapter offers `mode: "read-only"` and does not itself
  configure or checkpoint that connection. That is useful, but it does **not**
  prove literally no filesystem changes: SQLite documents that a read-only WAL
  database may need its `-wal` and `-shm` present or permission to create them.
  The WAL is part of the database state. Reading only the main file, ignoring a
  hot WAL, or assuming immutable mode is safe could misclassify a folder.
  See [SQLite read-only WAL](https://www.sqlite.org/wal.html#readonly).
- `wipeProjectBrain` rejects a `.brain` symlink and removes a real directory,
  but recursive removal can be interrupted partway. The current wipe is not a
  proven old-format recognition or crash-safe startup-reset protocol. A reset
  confirmation must not be remembered merely in memory if a later restart could
  mistake the partially removed folder for a fresh or unknown one.

**Consequence for the plan.** First define what evidence is sufficient to
recognize a known old Carto folder, including a never-written Brain and hot WAL;
ambiguous or unreadable folders must be left alone. Define pre-confirmation
inspection that respects the WAL and preserves the person's data. Separately
specify fresh-folder creation, a new durable format discriminator, explicit
confirmation, non-interactive refusal, interrupted/failed deletion and retries.
A proposed marker or rename protocol is not yet proof of these properties.

### 5.2 Automatic collapse can strand unanswered inputs

`unansweredInputs` collects failed-run inputs and queued Pi inbox items into the
in-memory `carry` array. The Brain's person Chat is recorded separately as text;
the carried input can also contain non-text content and a `steer`/`followUp`
mode. `performCollapse` creates the destination projection and an initially
empty destination database, commits the Brain/archive handoff, and
`recoverCollapse` removes the old generation. Only after `collapse()` returns
does `collapseLiveSession` open the destination and call `admitInput` for each
carried input. The Brain journal records source, destination, owner and committed
state; it does not store the `carry` array. Carried Chat IDs are deliberately
excluded from the new frozen head so those messages can be admitted in the body.

**Source-derived crash window:** interruption after old-store removal and before
all destination admissions leaves no documented recovery path for the remaining
in-memory inputs. Text may still exist as Brain Chat or an archive item in some
cases, but that is not equivalent to proving the original input, images, mode,
order and unanswered status are delivered to the rebuilt agent. A crash after
some admissions also needs safe retry without duplicates. This has not been
reproduced, and does not mean every automatic collapse loses inputs. Ordinary
`submitInput` also writes person Chat before Pi admission; its own interruption
boundary needs consideration rather than assuming these two stores commit
atomically.

The recovery gate must specify exactly when a destination has durably accepted
**each** carry, how retries identify the same submission across a crash, how the
old source or a durable handoff remains available until then, and how resume is
ordered relative to recovery. Preserve all input content and admission mode,
ordering and exactly-once observable behavior; do not use text equality as
identity. A content-bearing handoff itself becomes a deletion/recovery copy that
must be cleaned up by the established deletion protocol. Exercise before/after
commit, source removal and every admission, including duplicate text and images.

The drafted answer is in gate B: carry rows reserved in the Brain before the
source run is aborted, admitted by `requestId` after the source is removed
(B.4 e), and the Chat-before-admission boundary of `submitInput` reordered
(B.4 f). Carry rows are keyed by collapse attempt, and a rolled-back attempt
reuses them rather than recomputing. Per the decision on gate B question 1,
an interrupted automatic collapse is re-run by itself from those rows. Which
failed-run inputs are carried, and whether a person collapse carries queued
messages, are gate B questions 6 and 7.

### 5.3 A retained tool result can already contain the call

The call/result problem is not limited to a collapse sweep. In `src/ui/app.ts`,
archive-now reads `readGenerationEphemera`, saves the result in the Brain archive,
then omits it from the live context. That result's `ephemeral.model` can already
include the assistant call. If the call is deleted later in the same generation,
filtering new sweep items will not remove the call embedded in this existing
archive row. For a deferred call deletion, `performCollapse` computes all swept
items first and only then filters the marked call ID, so the surviving result can
already contain the call's pairing payload. These are code-path deductions, not
an experiment. `restorePending` and its retry path also require consideration.

`ArchivedItem.ephemeral.text` is independently displayable, but
`archive-editor.ts` currently assumes a result's model is a two-message
call/result pair; `restoreEphemeral` validates and replays that pair. A correct
new representation therefore must cover archive display, full result content
(including images), editing, restore marking, apply-now restore and automatic
retry, not just remove the first message. Do not assume a text summary alone
preserves an image result. The result's own text or image may independently
contain the same words as the call: text matching alone cannot identify
ownership. No new-format representation has been tested.

A separate pin conflict needs the person's decision. A pinned `read` result is
refreshed from the file at collapse: `PinnedEphemeral.entity.path` is derived
from the read call's arguments. If that call is deleted but the output is kept
pinned, retaining the path preserves refresh but retains an argument of the
deleted call; removing it protects that argument but changes the pin to a
non-refreshing saved result.

**Decision (person, 2026-12-04): keep the path.** A pinned `read` result whose
call is deleted keeps `entity.path` and goes on refreshing from the file at
collapse. The path is the one part of the deleted call that is retained; the
rest of the call (its message, ID pairing and other arguments) is not. This is distinct from permissive Atlas links and from an output's own
independently retained contents.

### 5.4 Delete paths have different completion boundaries

The source distinguishes these operations; a single SQL delete cannot stand in
for all of them:

| Action | Current logical path | Copies/recovery the redesign must account for |
| --- | --- | --- |
| Live ephemeral `!d` | Pi context edit omits/replaces a contribution; the old entry remains in the append-only generation. | That generation and its WAL remain until collapse; a pin or previously archived result can be a separate Brain copy. Do not claim immediate byte cleanup or force collapse. |
| Ephemeral delete mark | Brain stores the item ID; collapse excludes the item from `swept` and clears its mark. | The pairing metadata issue above, kept pins, source generation, projection and cleanup failures. |
| Brain record apply-now | Optional matching Chat contribution is omitted; Brain action commits; the same-generation head is rewritten. | Existing generation entries, edit journal, Brain WAL, both snapshot files and temps. A logical commit does not prove those copies are gone. |
| Archive apply-now delete | `applyArchive({ kind: "drop" })` deletes the archive row; the UI currently says it is deleted for good. | Brain WAL and recoverable pending state; any separate retained item is evaluated by identity, not by matching its text. |
| Collapse / archive expiry | Brain/archive changes and committed handoff share a transaction; recovery removes the old generation. | Journal, source DB/WAL/SHM, both snapshots and temps, and any durable content copies introduced for carry/recovery. |

The new completion contract must say which logical action is complete and which
cleanup remains pending, not use today's success message as evidence that bytes
are gone. A pending cleanup representation cannot retain the content being
removed indefinitely, nor destroy content still needed for recovery. The precise
transactional marker, admission blocking/retry and filesystem ordering remain
open; this table is an ownership checklist, not a complete deletion algorithm.
Diagnostic logs and the `--logging` report remain exempt. Gate B (B.4 a, b)
drafts the cross-store ordering for the apply-now rows: one Brain transaction
is the logical removal, and the Pi edit and head files follow it. The sweep
applies unplaced operations, so a collapse cannot archive deleted content.

### 5.5 `--logging` reaches more than one entry point

`collapseLiveSession` currently collects diagnostic snapshot data and calls
`appendCollapseLog` unconditionally after opening the new generation. Both
hosts use the live-session path. In the TUI, `/copy-session` reaches
`copySession` through the slash-command dispatcher as well as the palette;
the help list advertises it separately. `copySession` reads history and calls
`copyWithFallback`. Gating only the palette or only the file write would leave
another path enabled. A future implementation must also gate diagnostic
collection, dispatch and advertisement while leaving `/copy` and recovery
alone, and retain the existing full report and fallback when enabled. No option
plumbing has been implemented or verified here.

## 6. Stages and gates

The following are planning stages, not permission to implement an incomplete
protocol. Each stage's actual edits and verification follow `AGENTS.md`; a
passing existing `npm test` is not evidence for unperformed experiments.

1. **Establish the design and evidence.** Resolve gates A–F and the old-folder
   detection/reset protocol, using source analysis and permitted verification.
   Record findings, exact decisions and limitations. Seek person input only for
   a genuinely product-level decision that cannot be derived from their existing
   instructions. If platform access or a required experiment is unavailable,
   mark the affected gate blocked rather than pretending it passed.
2. **Produce an implementation-ready plan.** Only after the gates are resolved,
   specify schema, operation and recovery state machines, explicit ordering,
   CLI/runtime behavior, acceptance coverage, dependency and file changes, and
   a safe sequence of independently complete implementation stages. Reconcile
   `SPEC.md` with the person's instructions. Obtain any needed decision before
   an implementation stage starts. This stage may result in a revised plan, not
   a claim that implementation is complete.
3. **Implement in separately scoped stages.** Stage boundaries and order are
   deliberately not fixed yet: they depend on the established deletion,
   recovery, runtime and startup protocols. Each must preserve a coherent,
   recoverable product and meet its acceptance criteria. Do not ship a partial
   redesign that silently violates real deletion or destroys the only
   recoverable copy. Include the appropriate SPEC update when behavior changes.

The existing repository process allows only the full `npm test` as the stage
submission test, within its twenty-second guard; it forbids mid-stage tests and
probes. Plan any genuinely necessary investigative probes or measurements in
accordance with `AGENTS.md`, and do not represent a probe as acceptance testing.
Device-specific validation may require explicit access or cooperation.

## 7. Current decision status

The user's requirements and operational scope above are confirmed. The
per-record Chord/SQLite approach is the investigator's recommendation; the
person's question about whether the proposal is solid for intent does not by
itself prove every design mechanism or performance claim. The core goals and
constraints are clear enough to draft this plan. **The proposal and this plan
are not yet implementation-ready** because gates A–F and the old-folder
protocol remain unresolved. The pinned-read-result conflict in §5.3 is decided:
the pin keeps its path and keeps refreshing. The runtime gate's decisions are made and both targets pass
today's suite, leaving only its startup check to implement. Gate B has a
drafted recovery design, revised after two reviews, that has not been
exercised. All fifteen of its questions are decided, as is the handling of
Brain-record bytes in the live generation. Gate A has a drafted deletion and
cleanup design (A.1–A.10), revised after nine reviews and not exercised;
of the seven questions in A.9, six were answered by the person on
2026-12-08 (the answers are written into A.1-A.10, with the "Gaps left
by the answers" still open) and one (question 4) waits for E4. A.6
lists the twenty changes it needs in gate B, two of them (18 and 19)
conditional; the answers add none.

## 8. Separate future work: a lean Brain by practice

Confirmed by the person on 2026-12-04, and **not part of this refactor**. The
Brain should stay lean through how Carto works: record what is currently useful,
drop what is not, and on a large project scope in the part it needs rather than
map everything. Today the person keeps it lean by wiping the Brain and letting
the agent rediscover the project; the goal is for that to become gradually less
necessary as Carto matures, not to engineer it away at once. This is behaviour
(what the agent records, collapse, pins, Atlas scope), not storage. The
refactor's contribution is real deletion: targeted removal that actually removes
can replace a whole-Brain wipe. How today's Atlas and file scope handle a large
project has not been examined.
