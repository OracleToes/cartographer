# Brain database: proposal and investigation

**Later decisions supersede parts of this historical investigation.** The
person has since ruled out old-Brain migration: an incompatible old `.brain`
is deleted only after warning and confirmation, rather than converted. The
actual targets are EndeavourOS Linux x86_64 and Android 12 aarch64 with Termux;
`/copy-session` is available only with `--logging`. References below to migration
requirements, unknown CPU architectures, or preserving old-format pending
journals and archived payloads are superseded. See the working
[`database-plan.md`](database-plan.md) for current scope. Recovery and tool-call
handling still matter for data created in the new format.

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
test of the proposed runtime was performed for this document. The follow-up
source investigation in §7 and the person's answers in §8 do not make this an
implementation-ready plan.

## 1. What Carto needs

- The Brain is current durable state, not an audit history. Keep Chat, Ledger,
  Atlas, pins, handles, marks, archive, and recovery behavior intact.
- Reduce the cost of ordinary small changes as the Brain grows, without claiming
  a measured performance improvement before there is a measurement.
- A delete must remove relevant Carto-managed working and recovery content, not
  just hide it from queries. Include SQLite journals, recovery copies, generation
  stores and projections. **Diagnostic logs and `--logging` diagnostics are
  exempt** from deletion, validation and related interference by the person's
  explicit decision; logs can retain content after its working copy is deleted.
- Apply SQLite and filesystem best practices. There is no requirement to burn
  data off SSDs or erase external backups, filesystem snapshots, or model-server
  caches. A separate intentional copy is not automatically the same record.
- Preserve **live ephemeral `!d` / apply-now**: omit the selected contribution
  from the model's view now; the raw entry remains in the append-only Pi store
  until that generation is removed at collapse. This is not a collapse and does
  not spend archive grace (`SPEC.md` §4.1).
- Enable collapse logging and other diagnostics such as the session dump only
  with `--logging`, preserving their existing usefulness when enabled. They are
  exempt from deletion/validation and must not be scrubbed, cleared or altered
  in response to a record deletion. This supersedes the earlier metadata-only
  logging and deletion-driven log-clearing recommendations.
- Standardize Node and SQLite to consistent, stable versions across the person's
  Linux Lenovo laptop and Android device running Termux. CPU architectures and
  exact runtime provisioning remain to be established, not guessed.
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
itself. The person's decision is to keep the output readable, without silently
reintroducing the deleted call; ordinary paired restore may be refused with an
explanation until a safe alternative is established (§8).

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
dumps, preserving their content and utility when enabled. The person explicitly
exempted logging from deletion, validation and related interference: existing
and future logs are not scrubbed or cleared when a record is deleted. They may
retain deleted text, by design. The design must specify TUI command/palette,
headless collapse logging, disabled behavior and restart semantics. The existing
file is best-effort and bounded, not a deletion journal.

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
   fallback according to the person's answer: preserve the readable output
   without keeping or replaying the deleted call; explain any restore limitation.
   Define crash states, checked SQLite cleanup, what is reported pending, and
   when a deletion can truthfully be called complete.
2. **Opt-in diagnostics:** gate collapse logging and session dumps with
   `--logging` while keeping their existing usefulness. The person has resolved
   the retention policy: diagnostic logs and logging are exempt from record
   deletion and validation; do not scrub or clear them on deletion. Work out the
   option plumbing without treating log content as a deletion-cleanup target.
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

## 7. Follow-up investigation: further derivable facts

This section records source-level analysis, not a test of the proposed redesign.
It separates what can be derived from the project from product choices in §8.

### 7.1 Tool-result restoration and omitted calls

The exact data flow in `src/runtime/collapse.ts` is:

1. `readGenerationEphemera` reads the live entries and overlays Pi's recorded
   omit/replace edits for the item contributions that will be swept.
2. It separately scans **original** assistant messages and saves each complete
   original tool-call part as a possible result-pairing message. Effective calls
   replace that fallback when available. For a `read` call, the path is also
   extracted into the result's `ephemeral.data`.
3. When a tool-result entry is swept, its archive row can contain both the
   result and that saved assistant call in `ephemeral.model`, plus call ID,
   tool name and possibly path in `ephemeral.data`. Thus an omitted call's
   arguments and path can survive inside the result's record even after the
   original generation is deleted.
4. `restoreEphemeral` expects a result's saved model to contain a matching
   assistant call and tool result; it gives the pair a fresh call ID and submits
   both to Pi. The existing `work restores retain their actual Pi messages and
   tool result pairing` test covers the normal pair, not the deleted-call case.

Pi's installed `harness/context.js` `orderToolResults` explicitly drops an
unmatched tool result from the model's ordered context and synthesizes a missing
result for an unmatched call. Consequently simply restoring the original result
alone does not reproduce the current model-visible behavior. Replaying the
original call would reintroduce the thing the person deleted. Inventing a dummy
call or converting the result into another message is a change in meaning and
has not been established as equivalent or portable across providers. A result
can also contain text copied from its input, which is a separate content issue;
matching identical substrings does not reliably establish item ownership.

The person answered Q1: keep the separately selected output readable in the
archive rather than delete it, and do not replay the deleted call. Refuse its
ordinary paired restore unless a safe way to restore it without the deleted call
is established, explaining the limitation. Existing pinned and archived results
may already carry the old paired call; fixing only future sweeps is not enough.
The exact safe implementation still requires investigation and validation.

### 7.2 Projection replacement is not a single atomic pair

`writeSnapshot` writes two temporary files, then renames Markdown and JSON in
separate calls. Its comment describes the pair as atomic, but those two renames
are not one filesystem transaction: interruption between them can leave a new
Markdown file alongside an old JSON sidecar. This is especially significant
when rewriting an **existing** generation, because both old final files already
exist. The current collapse journal covers source/destination generations, not
this same-generation snapshot replacement.

The apply-now Brain path in `applyRecordActionNow` first commits the Brain
record's removal or archive move, then calls `rewriteHeadSnapshot`. If the
process stops after the database commit and before the snapshot is fully
replaced, the existing path has no specific journal for completing that head
rewrite. On reopening, `openLiveSession` reads the existing projection files;
it does not infer that they must be rebuilt from the just-applied action. This
is a source-level crash window, not a claim that a crash was reproduced. A
recovery design must preserve the frozen head's selection and byte-prefix
behavior while ensuring that a deleted record is not silently resurrected from
an old head. Similar same-generation unpin/head-rewrite paths must be covered.

### 7.3 Crash versus power-loss durability of the handoff

The Brain and live generation use different SQLite files. Carto's journal
coordinates them logically, but the installed adapter sets WAL
`synchronous=NORMAL`. SQLite states that such commits survive an application
crash but may roll back after a system crash or power loss; WAL `FULL` adds a
sync on each transaction commit. In the current collapse, the Brain transaction
marks the handoff committed and recovery then unlinks the old generation. Thus
application-crash tests alone do not establish that the committed handoff and
new destination survive a sudden power loss before the old source is removed.
This is a durability reasoning gap, not a reproduced loss.

Using `FULL` for the relevant SQLite commits is a documented way to strengthen
the database side, but is not by itself proof that separately created
projection files, the new generation database, renames and directory entries
are durable in the required order on every supported platform. Those ordering
and error cases still need an explicit, platform-appropriate protocol and
validation. Do not solve them by removing the generation journal or treating
multiple WAL databases as one atomic transaction. Sources:
[SQLite synchronous](https://www.sqlite.org/pragma.html#pragma_synchronous),
[WAL](https://www.sqlite.org/wal.html), and
[SQLite temporary files / multi-database transactions](https://www.sqlite.org/tempfiles.html).

### 7.4 Existing identities and order limit what can be inferred

- New person inputs include `chatRecordId` in their Pi entry. Legacy entries
  without it are matched only where a text has a single unmatched live entry
  and a single matching Brain record (`personChatBindings`). Ambiguous repeated
  text deliberately does not establish identity. Diagnostic `flattenEntry`
  stores one flattened entry ID and one body, but not stable IDs for every
  assistant part or reliable Brain-record provenance. Whole-entry flattening and
  truncation further limit retrospective identification. Text search cannot
  reliably scrub just one old item while preserving unrelated identical text.
- `chat.record` appends without an explicit duplicate-ID guard, whereas Atlas
  and Ledger upserts replace matching IDs. `decode` validates the Brain version
  and several array shapes but does not validate all IDs as unique. This does
  **not** establish that the person's actual Brain contains duplicates. It
  establishes that a migration cannot silently assume a unique-key constraint
  was enforced on all legacy input. Detect any ambiguity and preserve the
  source rather than discarding data or inventing identities.
- Brain arrays have observable order, archive reads use `ORDER BY rowid`,
  `readChat` sorts by creation time then ID, and handle reconciliation uses
  existing entries/counters and creation order for newcomers. They are not one
  interchangeable ordering rule. Migration and record operations must preserve
  each relevant behavior, including handles and old array order; an index on
  timestamp alone is not equivalent.

### 7.5 Logging and exported copies: current scope

The only automatic, content-bearing diagnostic file found in the Carto source
is the bounded collapse JSONL file. `/copy-session` is a TUI diagnostic action
and palette command, not a headless dump command; when used it calls
`copyWithFallback`, which attempts a clipboard copy **and always attempts** a
mode-0600 fallback file in the OS temporary directory, even when clipboard copy
succeeds. `/copy` and selection copying use related facilities but are ordinary
explicit copy operations, not automatic collapse logging. Normal UI transcript,
error/status output, Pi persistence, and recovery state are functional behavior,
not diagnostic logging. `onReport` is an optional session callback passed to
Pi, not evidence of a second automatically written Carto log.

`--logging` must reach both TUI and headless session options so collapse logging
is consistently gated; the existing session dump entry points must be gated
without disabling normal `/copy`, status/error output, or crash recovery. The
CLI flag naturally applies to that invocation; no persistent configuration was
requested. Disabling new collection is not deletion of an existing log. The
person explicitly exempted logging and logs from deletion/validation: do not
scrub, delete or validate diagnostic log content as part of a record deletion.
A full diagnostic dump or its fallback can already have been copied elsewhere;
see the clarification in §8.

### 7.6 Runtime evidence and scope

The Node 24.22.3 release is an LTS security release, and its tagged SQLite header
and changelog identify SQLite 3.54.1 (§4). The tagged `node:sqlite` documentation
calls the API **release candidate**, not fully stable. Node's tagged
`src/node_metadata.cc` sets its reported SQLite version from the
`SQLITE_VERSION` compile-time header. For an independently built or dynamically
linked binary, relying only on `process.versions.sqlite` therefore is not proof
of the actually loaded library; query `SELECT sqlite_version()` as well and
compare the actual results before touching Brain data. A matching version number
alone is not proof of identical compile options or binary provenance.

The repository has a shell installer and a Node installer and an `env node`
launcher. The person uses a Linux Lenovo laptop and Android through Termux;
CPU architectures are not yet known. Do not assume a Linux x64 binary also runs
in native Termux. The Termux `nodejs-lts` build recipe at the 2026-11-11
[security-release commit](https://github.com/termux/termux-packages/blob/a224e5d63071c6ddc4de3d81163441779c6cc8d7/packages/nodejs-lts/build.sh)
selects Node 24.22.3, targets Android and uses `--shared-sqlite`; at that commit
[Termux libsqlite](https://github.com/termux/termux-packages/blob/a224e5d63071c6ddc4de3d81163441779c6cc8d7/packages/libsqlite/build.sh)
is 3.54.1. This proves what those recipes specified, not what is installed on
the person's device, package availability, or tested Carto compatibility. The
shared library can be updated independently of Node. The runtime design must
verify both actual versions and support both environments; the particular LTS
version, installation method and tested security-update procedure remain
engineering decisions, not a request for the person to choose a version number.

### 7.7 Recovering migration and cleanup: requirements we can derive

The existing startup opens the Brain before `openLiveSession`; live opening then
reconciles a pending collapse, validates the pending edit's generation, opens
Pi, recovers the edit, and retries acknowledged-pending restores. A migration
must either preserve the exact old journal records for this order or resolve
them through a proven sequence; it cannot assume a clean shutdown. In
particular, a context-edit journal contains original/replacement content and its
Pi generation and must not be dropped simply because the format changes.

The existing `SqliteDatabase.get` can retrieve the result row of a checkpoint,
where `exec` discards it. A checked `TRUNCATE` must run outside a transaction;
SQLite's successful truncate completes with a zero-length WAL, while busy or
errors cannot be described as completion. For an interruption-safe cleanup, a
non-content-bearing pending marker written in the **same transaction as the
delete** can distinguish work to retry after reopen; the marker may be cleared
only after the required cleanup has actually succeeded. That is a design
candidate, not a proven complete state machine: interactions with subsequent
writes, projections, live-generation deferral, filesystem durability and power
loss need to be resolved and validated. If cleanup cannot complete, Carto must
not claim completion or destroy recovery data. This conclusion follows from the
person's real-deletion requirement and does not require asking them to choose a
SQLite pragma or a retry algorithm.

## 8. Answers and clarification

These answers supersede the earlier unanswered questions and investigator
recommendations. No change to live ephemeral `!now`, support for older Carto
versions, or a multi-writer scenario is being proposed.

**Q1 — Output whose tool call was deleted: answered yes.** Preserve the
separately selected output as readable archive data; do not silently delete it
or replay its deleted call. Refuse ordinary paired restore until a safe way to
restore without the deleted call is established, and explain the limitation.

**Q2 — Diagnostic history: answered no.** Logs and `--logging` diagnostics are
exempt from deletion, validation and related interference. Leave them intact
and retain their use as-is when enabled; do not scrub or clear them because a
record is deleted. Logs can retain content that no longer exists in working
storage. This reverses the investigator's recommendation to clear affected
logs; that recommendation is withdrawn.

**Q3 — Explicitly requested exports: clarification, not a separate answer.**
`/copy-session` assembles a diagnostic report and attempts to copy it to the
clipboard. It also attempts to save a copy as a text file in the operating
system's temporary directory and reports that path, even if the clipboard copy
succeeds. The question was whether deleting a Brain item should also reach back
and remove such previously saved reports. The person said they did not understand
the question. Their Q2 answer already exempts `--logging` diagnostics from
deletion and validation; do not treat the earlier Q3 recommendation as a separate
confirmed decision or ask to scrub those reports. Normal, non-diagnostic copy
and editor paths are distinct from `--logging` and retain their existing behavior
unless separately directed.

**Q4 — Runtime deployment targets: answered.** The person runs Carto on a Linux
Lenovo laptop and Android through Termux. Exact CPU architectures and installed
versions have not been supplied and must not be guessed. The investigator must
choose and verify a consistent Node/SQLite strategy for both environments.

The separate recovery findings are tracked in
[`planned-fixes.md`](planned-fixes.md); that document is an issue register, not
an implementation-ready plan or permission to implement the fixes.
