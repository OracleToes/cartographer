# Brain database refactor: working plan

**Status: draft, not ready for implementation.** This document begins the plan
requested by the person. It records confirmed requirements, source-derived
constraints, and the work needed to establish a complete implementation plan.
It does not authorize application changes or resolve unverified mechanisms by
assigning them to an implementer. The investigation and its source references
are in [`database-proposal.md`](database-proposal.md); general recovery findings
are tracked in [`planned-fixes.md`](planned-fixes.md). The person's decisions
below supersede conflicting recommendations in those documents. `SPEC.md`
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
  `interrupted`, `restart_limit` or `turn_limit` run are dropped.
  `collapseLiveSession` computes `carry` only for an automatic collapse. A
  person collapse drops queued messages with a status line (`app.ts`).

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
   in `reconcileGenerations`).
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
   refuses to send it if the hook could not make it safe (B.5). The sweep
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
9. **One Carto process per project.** This is enforced by a lock that cannot
   outlive its process, keyed on the project root's real path and taken
   before anything under `.brain` is read (B.5). Pid liveness is not used.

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
    not use `keep` (decision on question 4).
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
  the id, the creation time and a SHA-256 of its Markdown (B.5 step 5). This
  replaces today's mtime ordering in `discoverGenerations`.
- **Operation rows**, a queue per generation (rule 8). Each holds `op_id`,
  queue position, kind, generation and phase. Its targets are held by
  identity: Pi entry id and part key (with the answering `toolResult` for a
  call part), record kind and id, archive item id. It also holds the
  `requestId`s the operation will use.
- **Collapse journal**. It holds today's `source`, `destination` and
  `committed`, plus `trigger`, `reason`, the destination's head revision id,
  and a `state` of `reserved`, `committed`, `rolled-back` or `delivered`.
  `owner_pid` is dropped (rule 9). The row is **not** deleted while it still
  has carry rows: a rolled-back journal row keeps its carry rows for the
  retried collapse (B.4 e).
- **Carry rows**, keyed by the collapse journal's attempt id, not by a
  destination. Each row holds:
  - `seq`;
  - the source submission id;
  - the `whenBusy` mode;
  - the bound Chat record id, if any;
  - the input content as Pi holds it (`UserInput`, images included).

  Deleting the bound Chat record deletes the row in the same transaction
  (B.4 a), so a carry can never deliver deleted text.

  One extra row of kind `start` stands for the state-block start that an
  unpaused automatic collapse owes when it carries nothing.
- **Released head ephemera**: an item pinned in an earlier generation and
  unpinned in this one, so it is still in the current head. It keeps its
  handle and text, has no pin, and is swept by the next collapse (B.4 b).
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

The head revision's sidecar is not only derived data. Its `chat` list is the
frozen-head selection, and its part order is the prefix basis. Its
`ephemeralItems` and the released head ephemera above carry what the head
shows. The head Markdown can sometimes be recovered from the latest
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
   - Find the Pi targets: the person entry bound by `chatRecordId`, or the
     agent's `chat` call part by its call id. A call part's target includes
     its `toolResult`.
   - Find any carry row bound to the record (B.3).
   - Mint `op_id` and W(`R1` files).
2. *T1, the decision (Brain, `FULL`).*
   - Run the stale check against `B0` (rule 8).
   - Apply the delete, or the move into the archive.
   - For a delete, also delete every carry row bound to the record.
   - Name `R1` as the head revision, with its Markdown hash and creation time.
   - Append the operation row to the generation's queue, with its targets and
     `requestId`s `carto.op:<op_id>:<n>`.
   - Insert the cleanup marker for `R0` and for the Brain's own pages.
3. *P (Pi, `FULL`).* Submit each target's `carto.apply-now` omit or replace
   with its `requestId`. The replacement is computed from the **effective
   contribution** (B.5): Pi's current contribution with every earlier
   unfinished row applied in queue order, then `omitOneNow`'s part-key logic.
   Do not block the caller on placement. A target whose effective
   contribution is already empty counts as done.
4. *T2.* Delete the row as soon as every write it submitted is placed. Each of
   these does it, whichever comes first:
   - the waiter Carto attaches to each submission (`submission.wait`, not
     awaited by the caller; an idle conversation places a write at once);
   - the request hook (B.5);
   - the next collapse (step e.6).
5. *Cleanup (gate A).*
   - Take the session's head lock, the same one the `carto-context` section
     takes for its read.
   - D(`R0` files).
   - Release the lock.
   - Checkpoint the Brain.
   - The marker then waits for the live generation's removal at collapse
     (decision below).

| Stop | State found | Recovery |
| --- | --- | --- |
| before T1 | `R1` files not named | Delete them. The record is untouched and nothing was reported. |
| after T1, before or during P | operation row | Submit any missing write by `requestId`, and attach its waiter. The hook enforces the decision on every request until T2. |
| after P, before T2 | operation row, writes submitted | Resubmits are deduplicated. T2 follows the first placement observed. |
| after T2 | cleanup marker | Retry the file cleanup. The marker resolves at the next collapse. |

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

- **Pinned in an earlier generation, so it is in the current head.** The
  unpin turns it into a **released head ephemeral** in the same commit, and
  does not remove it:
  - `reconcileHandles` keeps its head handle;
  - later head rewrites keep it in place, so the head keeps showing it and
    the prefix does not move;
  - the next collapse sweeps it into the archive as an incoming item, or
    deletes it if it carries a delete mark;
  - archive-now and delete-now act on it as on any head item.
- **Pinned in this generation.** The head is frozen, so the item is not in
  it. The unpin removes the pin as today, and the sweep finds the item in the
  store.

An item can therefore not be both released and a body entry of the same
generation: head items come from earlier generations' pins, and their ids
name those generations (`ephemeralItemId`). As a guard anyway, the sweep
inserts an archive id only if it is absent and never upserts. Today's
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
is placed at once and T2 follows immediately. The row's content changes:

- **`before` is replaced** by the target entry id and the tail entry id taken
  when the editor opened. The conflict test becomes: the target exists, and no
  edit entry targeting it was appended after that tail.
- **A Chat edit's row holds no text.** The replacement is recomputed the way
  `editLiveChat` builds it: from the entry's **effective contribution**
  (B.5), with the new text from the Brain record T1 updated. It is never
  rebuilt from `entry.model`, which would bring back parts removed with `!d`.
- **A work edit's row keeps `messages` / `partJson`**, because until Pi takes
  it the new value exists nowhere else (rule 6).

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
- Restoring a Brain record is one Brain transaction and is not cross-store.

**(e) Collapse**

1. *Hold input.* Carto's own input path waits for the collapse: `submitInput`
   and the hosts' send actions. SPEC §4 already says a message sent during
   the rebuild waits for the new session.
2. *Stop the run.*
   - **Person collapse:** `interruptRun` first, as `app.ts` does today, so a
     queued edit cannot deadlock the collapse. Today a person collapse also
     drops queued messages with a status line (`app.ts`, "queued message(s)
     dropped by the collapse"). It acts as a Cancel for them, and carries
     nothing (`collapseLiveSession` computes `carry` only when automatic).
     Whether that stays is **question 7**.
   - **Automatic collapse:** the run that asked for the collapse has already
     ended.

   No live run can now place or answer an input before T-reserve.
3. *T-reserve (Brain).*
   - Compute `carry` with `unansweredInputs` from the stopped source. Which
     failure reasons count is **question 6**.
   - In one transaction, insert the collapse journal (`reserved`) with a new
     attempt id and destination id, and the carry rows in order.
   - A `start` row is written only if the session is not paused.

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
   - Released head ephemera become incoming items.
   - The automatic-collapse System Chat is one of the sweep's writes, with id
     `chat:system-collapse:<destination>`.
   - The head leaves out carried Chat records by id only.
   - The order is taken from the source's named head revision.
5. *Files.* W(destination head revision). Then create the destination store:
   open it writable, set `FULL`, close it, and `fsync` the database file and
   the directory.
6. *T-commit (Brain, the decision).*
   - Today's `applyCollapse`: sweep, marks, grace and `restorePending` rows.
   - The live generation and head revision become the destination's, with the
     revision's hash and creation time.
   - Delete the source's operation rows. Their effect is in the sweep and the
     head, and the source is going away.
   - The journal state becomes `committed`.
   - Insert the cleanup marker for the source. The markers that waited for
     this generation (the decision in (a)) resolve once step 7 completes.
7. *Remove the source.*
   - Verify the destination as `recoverCollapse` does.
   - D(source `.sqlite`, `-wal`, `-shm`, head files).
8. *Deliver.*
   - Open the destination (`FULL`) and place restores (d).
   - For each carry row in `seq` order, in its own commit:
     - check `tx.submissionByRequest` for `carto.carry:<attempt id>:<seq>`;
     - if there is none, admit the row's content with its mode and
       `entry: carto.user` naming its `chatRecordId`.
   - Classify an existing submission by its real status, not by the
     deduplicated answer:
     - `queued`, `placed` or `done`, or `unanswered` with an entry: delivered.
     - `unanswered` without an entry: withdrawn by the person's Cancel (SPEC
       §9). Recovery never aborts and nothing else withdraws in the
       destination, so this resolves as cancelled and is not admitted again.
   - A `start` row admits the state block under the same rule.

   Carry admissions do **not** use `onAbort: "keep"`. A Cancel in the new
   generation drops them like any queued message, which matches the person's
   `Ctrl-X` decision. Nothing in this design needs them to survive an abort.
9. *T-done (Brain).* Delete the carry rows and the journal row (`delivered`),
   and set the cleanup marker for the carry rows.
10. Pi is already running, from step 8's admissions (B.5).

| Stop | State found | Recovery |
| --- | --- | --- |
| before 3 | no journal | Nothing durable changed. The source still holds its inputs, and the retry computes `carry` afresh. |
| 3–5 | journal `reserved`, carry rows | Delete the destination files and keep the source. Set the journal to `rolled-back` and **keep it with its carry rows**. Per the decision on question 1, re-run the collapse on the next start: it reuses these rows and never calls `unansweredInputs` again. |
| 6–7 | `committed` | Verify the destination and delete the source. |
| 8, between admissions | `committed`, carry rows | Apply the step 8 rule to every row. The prefix already admitted is not repeated, and order holds. |
| 9 | cleanup marker | Retry cleanup. |

**Why a rolled-back attempt never recomputes.**

- If the background abort committed before the stop, `unansweredInputs`
  finds nothing: the abort withdrew the inbox (`withdrawAbortedInputs`).
- If the abort had not committed, recomputing would find the same inputs
  again and duplicate them.

The re-run therefore admits from the rows only. The source and whatever it
still has queued are swept.

**(f) Ordinary input** (`submitInput`)

The decision point is Pi's admission (the rule 1 exception).

- **M1.** The Brain inserts the input marker with `requestId`
  `carto.input:<record id>` and the message's `createdAt`.
- **M2.** Pi admits the input with that `requestId` and `entry: carto.user`
  naming the record id. Per the person's `Ctrl-X` decision, there is no
  `onAbort: "keep"`.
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
| `unanswered` without an entry | The person's Cancel withdrew it. It resolves as cancelled, not lost: drop the marker, write no record, and say so. Submissions store no content (`submissions.js`), so no text could be recovered anyway. |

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
| `staleFileHandles` in `carto-extension.ts` | the head's **mtime**, as the freeze time |

They all go through one function that returns the named revision's paths and
creation time. That function **fails rather than falls back**. Today's
`.catch` fallbacks do silent damage:

- `applyRecordActionNow` and `unansweredInputs` treat an unreadable sidecar as
  "every Chat id is in the head". That corrupts `personChatBindings` and the
  carry.
- `refreshHeadEphemera` keeps stale handles.

`staleFileHandles` uses the revision's recorded creation time, because a
rewrite's new file must not reset pin-drift detection differently from
today's in-place rewrite.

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
   which starts no task.
4. Collapse journal:
   - `reserved`: roll back to `rolled-back` (B.4 e);
   - `committed`: roll forward.
5. Head files and the generation record.
   - Delete every revision and `.tmp-*` file the Brain does not name, and any
     `creating` generation (B.4 g).
   - If the named revision is missing or does not parse, refuse to open and
     offer the confirmed repair (decision on question 3), under one
     constraint. The repair reuses the latest `pi.system` `carto-context`
     text only if its hash equals the hash the Brain recorded for the named
     revision. Pi appends `pi.system` entries only in `prepare`, so after T1
     the latest entry can still be `R0`, which holds the deleted record.
   - If the hashes differ, the repair rebuilds the head from the Brain, and
     says the prompt prefix is lost.
6. Open the live Pi store with `FULL`, then run `Harness.open`, `root` and the
   model reconcile.
7. For each queued operation row, submit any missing Pi write and attach its
   waiter (B.4 a, step 4). This may resume a stored run; enforcement below
   protects it.
8. Place collapse-committed restores, then carry rows (B.4 e, step 8).
9. If the journal is `rolled-back`, re-run the automatic collapse from its
   rows (decision on question 1).
10. Call `harness.resume()`, then start the UI or headless loop and retry
    gate A cleanup.

Recovery never aborts a run. Today `recoverContextEdit` refuses to open when a
run exists, and this order removes that refusal.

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
throw in `carto-extension.ts`. So enforcement has two parts.

The **hook** always returns messages and never relies on throwing:

- **Head.** It reads the Brain-named revision under the head lock and uses
  that text in `separateFrozenHead`, whatever Pi's section render produced.
- **Placed rows.** For a row whose placed entries it finds, by `op_id` or
  edit `operation`, it does T2.
- **Pending rows.** For every other row, it replaces the target's messages
  with the effective contribution. It locates them by comparing complete
  serialized messages, timestamps and tool-call ids included, against the
  contribution computed from the target entry's own history. If it cannot
  produce exactly one safe result, it sets a refusal for this request in the
  session state.

Carto's **gated model wrapper** (`freeze.gate`, built in `openLiveSession`
around every model call) checks that refusal, and the hook's head read,
before contacting the provider. On a refusal it sends nothing and fails the
call, and Carto interrupts the run with `interruptRun`. That is an Interrupt,
not a Cancel (SPEC §9). The person is told why. Nothing stale reaches the
provider, because the wrapper is the last step before the network.

The `carto-context` section also reads the Brain-named revision, so the
`pi.system` entries Pi records track the head actually sent.

**Several operations at once.** Rule 8 queues rows instead of allowing only
one. A second apply-now during a run gets its own row, and its replacement is
computed with the first row applied. Queue order is the inbox order Pi
places them in, so the last-edit-wins rule cannot bring a part back. This
keeps what today's serialized `omitQueues` gives, without waiting for
placement.

#### B.6 What the code and dependencies do not settle

- **Whether `interruptRun` (`abortTask` on the run) withdraws queued
  inputs.** `withdrawAbortedInputs` is documented for `Conversation.abort()`
  and "abort cascades" (`inbox.js`). Whether a run task's abort is such a
  cascade was not traced. It decides what a person collapse and the
  wrapper's refusal do to queued messages (question 7).
- **How a refused model call is classified.** It is not established whether
  a failure from the gated wrapper is treated as a retryable model error.
  The design does not depend on it, because Carto interrupts the run.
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
7. **Stage 2. A person collapse and queued messages.**
   - Today a person-started collapse stops the run, drops the person's queued
     messages with a status line ("queued message(s) dropped by the
     collapse", `app.ts`), and carries nothing. It acts as a Cancel for them.
     SPEC §4's "Messages queued when the collapse runs … are carried into the
     new generation" is written under automatic collapse.
   - Should a person collapse:
     - (a) keep dropping queued messages, as a Cancel does, with the status
       line; or
     - (b) carry them into the new generation, as an automatic collapse does?
   - **Recommendation: (a).** A person collapse is the person's own act, like
     `Ctrl-X`, and it matches the decision on question 4. Choose (b) if
     collapsing should never cost a message.

#### B.8 Acceptance checks

Each check stops a child Carto process with `SIGKILL` at a named point, using
an injected stop between two steps that only the tests use. It then reopens
and inspects the Brain, the Pi store, the head files and the next model
request as the hook produced it.

- **Record apply-now**: delete and archive, with the record in the frozen
  head and in the body. Stop before T1, after T1, after each P submit, and
  after T2. Repeat each stop with an idle session and with a stored run left
  in `prepare`, `request` and `retry`, and in tools. Each must show:
  - the record is never in a model request after T1;
  - the archive row exists exactly once for archive;
  - there are no unnamed head files;
  - the head bytes before the changed part are identical to `R0`.
- **Ephemeral apply-now, same-generation unpin and plain unpin**, pinned and
  released, in the head and in the body:
  - the item is never in neither place for archive;
  - for delete-now, Pi's raw entry stays until collapse;
  - a released item stays in the head through a later rewrite and is in the
    archive after the next collapse.
- **Edit**, Chat and work. Stop after the Brain commit inside the callback,
  after the Pi commit, and after the row is cleared. Each must show:
  - the edit placed exactly once;
  - a pending row is substituted in requests;
  - no old text in the row;
  - a `!d`-removed sibling part does not reappear.
- **Restore**, collapse-committed and `!r`, including a paired result. Stop
  around each Pi write and before `restore-complete`. Each must show:
  - the item restored once, and its archive row gone once;
  - the gate C case refused at every retry.
- **Automatic collapse** with carried inputs. The inputs include two
  identical texts, an image, a `steer` input, a `followUp` input and a
  failed-run input (of each reason question 6 includes). Stop at every step
  1–10 and between every admission. Add an input sent during the collapse,
  and a carry input cancelled with `Ctrl-X` before T-done. Each must show:
  - each input delivered exactly once, in order, with its content and mode;
  - the cancelled one never re-admitted;
  - the head leaving out exactly the carried Chat records;
  - the source present at every stop before 6;
  - a rolled-back attempt re-run from its rows only;
  - at most one System Chat.
- **Person collapse**: the same stops. It must show queued messages handled
  as question 7 decides, and no live run placing an input after T-reserve.
- **Collapse with unplaced operations**: a delete (person Chat, agent Chat,
  body ephemeral) and an archive-now whose P is still queued when a person
  collapse interrupts. Each must show:
  - the deleted content not in the archive;
  - the archive-now item archived once, its grace and pin unchanged.
- **Deleting a Chat record bound to a pending carry row** (a failing
  delivery retried): it must show the row gone and the text never delivered.
- **Request enforcement**: with an unplaced row and a stored run left in
  `request` (restarting as `interrupted`, `retry`, `prepare`), and in tools.
  It must show:
  - the outgoing messages carry the effective contribution;
  - an agent Chat call is removed with its result;
  - a sibling `!d` and an earlier Chat edit are respected;
  - when the hook cannot match, the wrapper sends nothing and the run is
    interrupted.
- **Two apply-nows on the same assistant entry during one round**: neither
  part comes back.
- **Idle apply-now**: the row is cleared without a model request, and a
  second operation is accepted.
- **Ordinary input**: stop between M1, M2 and M3, with and without a queued
  run. Include a reply Chat record written before M3, which must still sort
  after the message, and a queued message cancelled with `Ctrl-X`, which
  must resolve as cancelled.
- **First generation**: stop between each step of B.4 g.
- **Head repair**: a crash after T1 and before the next `prepare`, then a
  damaged named revision. The repair must not reuse the `R0` text.
- **Project lock**: a second Carto on the same project, including on an old
  `.brain`, is refused while the first lives, and opens after the first is
  `SIGKILL`ed.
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

**Compiler (person, 2026-12-04): TypeScript 6 on both targets.** TypeScript 7
(the native Go compiler) cannot run on Termux: there is no `android` platform
package, and the `linux-arm64` binary is killed with `SIGSYS` at startup because
its file-watcher `init` calls `fanotify_init`, which Android's seccomp policy
forbids. The project moved to TypeScript 6.0.3 (JavaScript, runs wherever Node
does), and the person raised the `npm test` budget from 10 to 20 seconds to
allow for the slower compiler.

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
submission test, within its ten-second guard; it forbids mid-stage tests and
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
exercised. Questions 1–5 are decided, as is the handling of Brain-record bytes
in the live generation. Questions 6 and 7 are open.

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
