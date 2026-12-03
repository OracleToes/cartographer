# Brain database: proposal and investigation

Status: **proposal and investigation, not an implementation-ready plan**. The
person requested this document after the investigation in
[`transcript.md`](transcript.md). The transcript includes earlier proposals and
assistant statements that were corrected or superseded; the decisions below
reflect the latest discussion. This document is not a specification or an
authorization to implement. Source-code findings describe the tree at
`3586383` (Carto dependencies as resolved by its lockfile).

The person requires the load-bearing choices of an implementation proposal to
be established before implementation, not discovered by the implementer. This
investigation establishes why the proposed direction is plausible, but it has
**not established the complete deletion, runtime, and migration protocols**.
Those gaps are listed as blockers rather than hidden as implementation details.
No benchmark, crash experiment, raw-byte deletion experiment, or compatibility
test of the proposed runtime was performed for this document.

## 1. What Carto needs

- The Brain is current durable state, not an audit history. Keep Chat, Ledger,
  Atlas, pins, handles, marks, archive, and recovery behavior intact.
- Reduce the cost of ordinary small changes as the Brain grows, without claiming
  a measured performance improvement before there is a measurement.
- A delete must remove the relevant Carto-managed stored content, not just hide
  it from queries. Treat SQLite's journals, Carto recovery copies, generation
  stores, projections, and diagnostic logs as part of the investigation.
- Apply SQLite and filesystem best practices. There is no requirement to burn
  data off SSDs or erase external backups, filesystem snapshots, or model-server
  caches. A separate intentional copy is not automatically the same record.
- Preserve **live ephemeral `!d` / apply-now**: omit the selected contribution
  from the model's view now; the raw entry remains in the append-only Pi store
  until that generation is removed at collapse. This is not a collapse and does
  not spend archive grace (`SPEC.md` §4.1).
- Enable collapse logging and other diagnostics such as the session dump only
  with `--logging`, preserving their existing usefulness when enabled. This is
  the person's later direction and supersedes the earlier metadata-only logging
  recommendation in the transcript.
- Standardize Node and SQLite to consistent, stable versions.
- One person and one agent use a Brain at a time. The person updates it through
  Carto. Support for older Carto versions and multiple simultaneous Brain
  readers or writers is not a design target. Crash recovery remains necessary.
- Preserve cache behavior: stable prompt material stays stable; collapse and
  apply-now change only what they need to. Resumes and ordinary tool rounds must
  not gratuitously reorder or rebuild the prompt. This applies to Strata and
  llama.cpp; the server ultimately controls cache retention.

## 2. Proposed direction

Keep SQLite and the existing one-project Brain/archive transaction boundary.
Use the Chord SQLite adapter (`@earendil-works/chord/sqlite/node`) with
Carto-owned SQL for the Brain. Replace the single JSON Brain row with separately
addressable current records, and change hot callers so they do not need to load
or rewrite the whole Brain for an ordinary one-record operation. Continue using
Pi's separate generation store and Carto's cross-store collapse journal.

The logical data model is:

| Data | Proposed storage | Semantics that must survive |
| --- | --- | --- |
| Chat, Ledger, Atlas | One current row per record; JSON can hold nested values | IDs, full values, explicit order, marks, authors, timestamps and permissive Atlas links/attachments. Deleting a target must not cascade to unrelated references. |
| Pinned ephemeral items and file pins | Individually addressable rows | Existing identity, order, authorship and pin/refresh rules. A file pin is not ownership of the file itself. |
| Handles and allocation counters | Rows keyed by kind/identity plus counters | Current generation's handle values, allocation counters and generation-local stability; rebuild at collapse. |
| Ephemeral deletion marks | Individually addressable identities | Keep mark/apply-now behavior and avoid sweeping chosen items back into the archive. |
| Archive | One row per item, as today; indexed selections as useful | Identity, order, grace counter, pin, mark, source generation and `restorePending` data. |
| Metadata and journals | Schema version, collapse counter, collapse handoff, context-edit and cleanup state | Atomic Brain/archive changes and recovery without silently discarding a sole copy. |

This is a **logical layout**, not a completed physical schema or a claim that a
particular indexing or migration implementation has passed validation. In
particular, array order must be preserved explicitly: relying on SQLite rowid,
primary-key order, or timestamps to reproduce the old arrays is not sufficient.
Retain the original record JSON values and identity semantics; validate any
uniqueness constraints against real legacy data before relying on them.

Do not normalize Atlas's permissive links into foreign keys that delete or reject
dangling references. Full Brain snapshots remain appropriate for projection,
collapse and any other operation that needs them. Record-level operations must
preserve existing domain validation and stale-edit checks; changing the database
schema alone leaves the `brain.read()` and whole-state-return costs in place.

### Why this, rather than Chord tables or a different engine?

Carto already uses Chord's SQLite database interface and transaction callback;
SQLite gives atomic changes and recovery within one database. This direction
reuses that dependency instead of building a database engine. The Brain needs
control over migration, journals and checked cleanup, so direct SQL is the
simpler proposed integration; it is not a claim that Chord tables cannot fit.

The installed Chord 1.7 table implementation stages actual SQL `INSERT OR
REPLACE`, `UPDATE` and `DELETE`. Its outbox is optional and off for a new store;
when enabled, it records writes and is relevant to retention. Its documents are
a different API with revision semantics. The blanket statement in the current
`brain-store.ts` comment that Chord tables inherently have row history is
incorrect. Chord table transaction `get` overlays its own staged writes;
`page` and `rows` read committed rows without those staged writes. Sources:
`node_modules/@earendil-works/chord/dist/store/table-writes.js`, `store.d.ts`,
and `documents/transaction.d.ts`.

A per-record representation should avoid serializing the entire Brain for a
single-record write **only if the calling path is changed too**. No Carto
benchmark proves how much it matters today, and this document does not claim a
speedup or select indexes from an unmeasured workload.

## 3. Investigation: what exists today

### Brain and archive

`src/runtime/brain-store.ts` stores the whole Brain in `brain_document.document`.
Most `apply` calls read and parse it, run `applyWrite`, serialize the result and
replace the row inside a transaction. The archive uses individual `archive_item`
rows, though some paths load and rewrite the collection. The database also holds
`archive_counter`, `collapse_journal`, and `chat_edit_journal`.

`src/domain/brain.ts`, `records.ts`, `archive.ts`, and `handles.ts` define the
semantics to preserve. A user or agent can mark records; archive grace is one
collapse period, with pins and marks affecting expiry. Restoring an archived
ephemeral item retains a `restorePending` source until the separate Pi live
store accepts it. A collapse journal records intent and is marked committed in
the same Brain transaction as the sweep; recovery must keep the old store if
the transaction did not commit and the new generation if it did.

### SQLite cleanup is not a production deletion guarantee today

Chord's installed Node adapter uses `node:sqlite`, WAL, `synchronous=NORMAL`, a
busy timeout and `BEGIN IMMEDIATE`; the Brain asks for `secure_delete=ON`.
`BrainStore.compact()` asks for `wal_checkpoint(TRUNCATE)` then `VACUUM`, but
its only caller is a test: ordinary production deletion and collapse do not
call it. It does not check the checkpoint result. The adapter also requests a
truncate checkpoint on close without checking its result.

WAL can contain earlier page images after a SQL delete. SQLite's checked
`wal_checkpoint(TRUNCATE)` reports whether it was blocked. `secure_delete` is
connection-specific and should be verified on each Brain-writing connection;
its documented promise concerns ordinary SQLite content, not every possible
virtual table or external copy. `VACUUM` rebuilds through temporary storage and
can generate journal/WAL writes; it is not a substitute for handling those
files. SQLite recovery needs its hot WAL/journal: never unlink a live or hot WAL
as a shortcut. See [secure_delete](https://www.sqlite.org/pragma.html#pragma_secure_delete),
[checkpoint](https://www.sqlite.org/pragma.html#pragma_wal_checkpoint),
[WAL](https://www.sqlite.org/wal.html), [VACUUM](https://www.sqlite.org/lang_vacuum.html),
[temporary files](https://www.sqlite.org/tempfiles.html), and
[SQLite corruption cautions](https://www.sqlite.org/howtocorrupt.html).

A completed cleanup must not be reported based only on a successful SQL delete
or an unchecked pragma. A failure or interruption needs a recoverable state and
an honest status. The precise crash-safe protocol and its behavior alongside
other retained copies remain blockers in §6.

### Pi, collapse, and the meaning of `compact`

`BrainStore.compact()` is a database-maintenance helper, not a user-visible
context feature. Pi's separate context-summarizing compaction is disabled and
Carto declines it in favor of Carto's specified collapse. These must not be
confused.

`src/runtime/live-session.ts` applies a live omission using a Pi context edit.
The raw Pi entry remains until the generation store is removed. Pi's supported
per-conversation permanent deletion request remains an open upstream issue:
[earendil-works/pi #11026](https://github.com/earendil-works/pi/issues/11026).
This investigation did not establish safe immediate in-place deletion of an
active Pi entry, and the person did not request a new mechanism for it.

Brain-record apply-now is a distinct route: it logically removes or archives the
Brain record and rewrites the head, and may also omit the matching live Chat
contribution. Neither logical removal nor that status proves that an earlier
copy is gone from the WAL, log, projection temp, or live generation. `SPEC.md`
§3.4's general wording that real deletion occurs only at collapse and the
implemented immediate Brain/archive row paths need to be reconciled without
changing the explicitly specified live omission behavior.

### Collapse and cross-store recovery

`src/runtime/collapse.ts` journals a source/destination handoff, validates the
kept generation, and in the main recovery path checks removal of the discarded
store, its WAL/SHM, and the main snapshot files before clearing the journal.
The separate incomplete-generation cleanup path does not explicitly remove
WAL/SHM, and its unlink helper swallows errors. Projection writes use
`.tmp-<pid>` files, which are not covered by the main recovery check. The
recovery design must distinguish missing files from unlink failure and avoid
clearing its durable intent while required cleanup remains incomplete.

**Additional deletion-sensitive finding:** `readGenerationEphemera` retains an
original tool-call message as fallback pairing metadata for a tool result if
the call has been omitted from the visible context. The archive's restore
payload can therefore retain the omitted call as part of a different item's
saved model messages. This is not solved merely by filtering the omitted call
itself. The interaction between real deletion and preserving a restorable tool
result must be resolved before claiming complete deletion; silently breaking the
result's restoration or reintroducing the deleted call is not acceptable.

### Diagnostic logs and other copies

`src/runtime/collapse-log.ts` writes `.brain/collapse-log.jsonl`, retaining up
to 20 recent collapse entries with body text and the last state block. It
captures the effective transcript before the collapse. An already applied
omission is reflected there, but material merely marked for that upcoming
collapse can still be captured; earlier log entries can outlive later deletions.
`/copy-session` in `src/ui/app.ts` assembles the collapse history, live
transcript, model context and archive summary, and writes a clipboard fallback
file. `/copy` is a separate person-requested transcript copy. The normal
transcript UI, status/error messages, and actual recovery journals are not
merely diagnostic logging and should not be disabled as a side effect.

The requested `--logging` is to gate collapse logging and diagnostic session
dumps, preserving their content and utility when enabled. The design must
specify both TUI command/palette and any headless paths, disabled behavior,
restart semantics, and treatment of existing logs; it must not silently delete
the person's existing diagnostic history. Logging is an independent retained
copy: enabling it alone does not prove a later delete removed it. Exact
identity/provenance, deletion from prior logs, and explicit exported copies are
unresolved (§6). The existing file is best-effort and bounded, not a deletion
journal.

Other content-bearing places include projection Markdown and JSON sidecars,
crash-left projection temp files, the Brain's context-edit journal (`before` and
`messages`), and Pi generation SQLite/WAL/SHM files. `src/ui/compose.ts`
normally removes its temporary editor directory; a crash can leave it behind.
`src/ui/app.ts` deliberately saves recovery drafts and scratch files, and
`src/ui/clipboard.ts` deliberately saves fallback files in the OS temp directory.
Those reported, person-visible exports must be distinguished from internal
Carto-managed temporary artifacts. External editor backups, system clipboard,
project files, model servers, filesystem snapshots, and backups are not copies
Carto can reliably find and retract.

## 4. Runtime direction

`package.json` currently says Node `>=22.19.0`; `bin/carto.mjs` uses
`#!/usr/bin/env node`, so the executable selected from PATH determines the
runtime. `install.sh` and `scripts/install-home.mjs` do not currently pin the
Node binary or separately enforce the SQLite version.

A concrete candidate is the official **Node 24.22.3 LTS** release, published
2026-11-11, whose tagged source declares bundled **SQLite 3.54.1**:
[Node release](https://github.com/nodejs/node/releases/tag/v24.22.3),
[tagged SQLite header](https://github.com/nodejs/node/blob/v24.22.3/deps/sqlite/sqlite3.h),
[Node 24 changelog](https://github.com/nodejs/node/blob/v24.22.3/doc/changelogs/CHANGELOG_V24.md).
The Node/SQLite pair is evidenced by tagged source; it is **not yet verified
against Carto's build, tests, installer, supported platforms, or a custom Node
build dynamically linked to another SQLite**. Checking only the Node version is
not enough to enforce the SQLite version. A runtime plan must specify the actual
binary provenance, startup/install checks of both versions, update policy, and
how development and installed Carto use the same pair. Do not label the
candidate an established supported runtime until those checks pass. The sandbox
used for earlier inspection reported Node 22.22.3 / SQLite 3.51.3, which is not
proof of consistency across installations.

## 5. Migration direction and limits

Chord's `SqliteDatabase.transaction` supplies a transaction handle for
asynchronous reads and writes; its Node adapter begins an immediate SQLite
transaction and commits or rolls back when the callback settles. A Carto-owned
migration can therefore read and split the old JSON using JavaScript within a
single database transaction. Chord's generic `applySqliteMigrations` accepts SQL
statement lists, not JavaScript conversion callbacks; it does not by itself
perform that split.

The intended migration retains the old document until the same transaction has
inserted and validated the replacement data and updated schema state. Preserve
legacy order, optional fields, counters, handles, archive rows, and any pending
journals, and reject malformed or unrepresentable data rather than replacing it
with an empty Brain. The old-versus-new outcome must be recoverable after a
crash, and cleanup of old JSON page/WAL content is separate from logical
migration. SQLite WAL transactions do not make separate Brain and Pi database
files jointly atomic; retain the cross-store journal rather than assuming they
are.

This is not a complete migration procedure: interaction with pending collapse or
context-edit recovery, cleanup state, schema validation, and runtime upgrades
has not yet been established end to end. Older Carto compatibility and
concurrent independent writers are not requirements for this migration.

## 6. Blockers before an implementation-ready plan

These are unresolved design/feasibility issues, not instructions to leave
load-bearing choices to the implementation stage:

1. **Deletion identity and recovery:** establish the exact lifecycle of Brain,
   archive, Pi, projection, temporary and journal copies across delete,
   archive, restore, edit and collapse. Resolve the omitted-call/tool-result
   fallback above without losing restorable content or keeping a deleted call.
   Define crash states, checked SQLite cleanup, what is reported pending, and
   when a deletion can truthfully be called complete.
2. **Opt-in diagnostic retention:** reconcile useful full `--logging` history
   with real deletion, including existing logs, later deletions, marked content
   captured before collapse, and prior session-dump exports. Do not silently
   remove existing logs or assume content can always be matched to an item.
   Establish an explicit policy before presenting a complete design.
3. **Node/SQLite:** verify the candidate runtime and SQLite on supported paths,
   choose the exact installation/enforcement/update mechanism, and prove Carto
   and its dependencies work with it. The tagged source is evidence of bundled
   versions, not a successful Carto compatibility test.
4. **Migration and recovery:** specify and verify conversion, legacy validation,
   pending-journal recovery and old-page/WAL cleanup as one coherent lifecycle.
   Keep the sole-user assumption; do not add unsupported-old-version or
   multi-writer requirements back in.
5. **Evidence and cost:** compare representative small and larger Brains for
   single-record writes/reads, projection, collapse, archive behavior, database
   and WAL size, and checked cleanup. Exercise interruptions and inspect actual
   Carto-managed files for distinctive markers. A test that merely checks that
   an API no longer returns a row does not establish local cleanup. No such
   benchmark or deletion experiment has yet been performed here.

Once these are settled, an implementation plan must specify the physical
schema, operation boundaries, migration and cleanup state machines, logging
contract, runtime enforcement, acceptance tests and any necessary SPEC changes.
Until then, the per-record SQLite layout is a recommendation and the findings
above are the investigation—not an approved, implementation-ready design.
