# Planned fixes: recovery and deletion findings

**Scope update:** the person has since ruled out migration of old `.brain`
folders and supplied both target architectures. An incompatible old folder is
removed only after warning and confirmation. References below to database
migration or to repairing old-format archived/pinned payloads are superseded;
these recovery and pairing findings still apply to operations and items created
in the new format. See [`database-plan.md`](database-plan.md).

Status: **investigation register, not an implementation-ready plan or
permission to implement**. These findings came from the Brain database research
in [`database-proposal.md`](database-proposal.md). They concern the current
Carto tree independently of whether the Brain moves to per-record rows. The
person suggested tracking general fixes separately; this document records the
problems, boundaries and evidence needed to plan them without presenting an
unverified mechanism as a finished design.

Source observations below are code-reading findings. No power-loss experiment,
raw-byte deletion experiment or reproduction of the stated crash windows has
been performed. Existing passing tests do not establish the outcomes described
here. Fixes may be separate work, but a database migration must account for
these risks and must not assume they have already been fixed.

## 1. Apply-now projection recovery

**Finding.** `applyRecordActionNow` in `src/runtime/live-session.ts` commits a
Brain record's delete/archive action and then calls `rewriteHeadSnapshot`.
There is no journal specifically coordinating that commit and the subsequent
same-generation head replacement. A stop between the two can leave the changed
Brain alongside an old head. `writeSnapshot` in
`src/runtime/projection-files.ts` replaces Markdown and JSON in two separate
renames; interruption between them can leave different generations of the same
snapshot pair. `openLiveSession` reuses existing files without explicitly
repairing this particular interrupted operation. These are source-level crash
windows, not reproduced failures.

**Required outcome.** The Brain, model-visible head and snapshot sidecar recover
to a coherent outcome without reintroducing a deleted/archived record, losing an
unrelated record or guessing identities. Preserve the existing frozen-head Chat
selection, generation identity, ordinary restart behavior and longest reusable
prompt prefix. Apply-now remains apply-now, not a collapse, and does not spend
archive grace. Include the same-generation ephemeral unpin/head rewrite paths.

**Planning and acceptance evidence.** Determine a complete recoverable
same-generation update protocol before implementation. Exercise interruption
before and after the Brain commit and each snapshot write/rename; reopen, inspect
both snapshot files and the Brain, and verify prompt contents and prefix
stability. Ensure ambiguous or damaged state is preserved and reported, not
silently treated as empty. Include cases with pinned ephemera and Chat present in
the old head versus in the live body.

## 2. Collapse handoff durability

**Finding.** The Brain and Pi generation are separate SQLite files. Carto's
collapse journal tracks the handoff; after the Brain transaction marks it
committed, recovery removes the old generation. Chord's current Node adapter
sets WAL `synchronous=NORMAL`. SQLite documents application-crash durability
but possible committed-transaction rollback on a system crash or power loss in
that mode. Separately created destination database and projection files also
need a correctly ordered durability boundary before the old source is removed.
This is a reasoning gap in power-loss guarantees, not a reproduced loss.

**Required outcome.** Do not remove the only recoverable source before the
committed handoff and complete destination are durable under the supported
filesystem/runtime contract. If that cannot be established, preserve and report
rather than guess. Continue using recovery metadata across separate stores;
never pretend independent WAL databases are atomically committed together.
Preserve the archive sweep, pending restores, unanswered input, and normal
cache-prefix behavior. The person's actual deployments include Linux and native
Android/Termux; implementation must not assume the same filesystem or runtime
binary behavior on both.

**Planning and acceptance evidence.** Establish the ordering and failure handling
for SQLite commits, destination files, renames, directory durability and source
removal on the supported platforms. SQLite WAL `FULL` is relevant to the
database but is not by itself proof of filesystem or cross-store durability.
Design application-crash and I/O failure coverage around each transition, and
be explicit about what a test can and cannot establish about power loss.

## 3. Deleted tool call retained by an archived result

**Finding.** `readGenerationEphemera` can copy an omitted tool call's full
original message and path into a surviving result's archive restore payload.
Pi's ordered context drops unmatched tool results; current restoration replays
a paired call and result. Thus replaying that original call can bring deleted
content back, while simply dropping it breaks normal paired restoration.
Details and sources are in database investigation §7.1.

**Person's decision.** Keep the separately selected output readable in the
archive. Do not silently delete it or replay the deleted call. Refuse ordinary
paired restoration, explaining the limitation, unless a safe alternative that
does not reintroduce the call is established. Do not change live `!now`: its
original generation-store bytes remain until collapse.

**Planning and acceptance evidence.** Establish a safe representation for the
surviving output, including existing archived/pinned result payloads as well as
future sweeps, without retaining the deleted call through the result's pairing
metadata. Preserve unrelated outputs and separately retained content. Verify
both omit-now and deferred deletion paths, archive viewing, restore refusal or a
proven safe alternative, and crash recovery. Pi provider messages and signed
content must not be modified under an unproven assumption of equivalence.
Diagnostic logs are explicitly exempt from deletion and validation and must not
be scrubbed as part of this work.

## 4. Discarded generation and temporary-file cleanup

**Finding.** The main `recoverCollapse` path checks removal of the discarded
store, WAL/SHM and main snapshot files before clearing its journal. A separate
incomplete-generation cleanup path omits explicit WAL/SHM cleanup, and its
unlink helper catches all errors. Interrupted snapshot writes can leave
`.tmp-<pid>` files not included in the main recovery check. The normal editor
handoff uses an OS temporary directory and removes it in `finally`, which a
process crash can bypass. Reported scratch copies, recovery drafts and
clipboard fallback files are distinct from unreported internal working files.

**Required outcome.** Recover or remove known internal abandoned artifacts
without deleting a live/hot SQLite WAL, guessing ownership, losing an only
recoverable copy or reporting cleanup as complete after a real failure.
Preserve the journal until its required work succeeds. Do not sweep diagnostic
logs: the person explicitly exempted `--logging` logs and diagnostics from
record deletion and validation. Do not treat person-visible files outside the
project as disposable without an established ownership policy.

**Planning and acceptance evidence.** Trace each call site and crash state,
including partially written snapshots, closed versus live databases, missing
files versus permission errors, and temporary-file ownership. Verify that
reopening keeps the correct generation and retries failed cleanup. The existing
incomplete-generation path must not report removal while relevant files remain.

## 5. Automatic-collapse input handoff

**Finding.** `collapseLiveSession` collects unanswered inputs into an in-memory
array before closing the old generation. `performCollapse` commits the Brain
handoff and removes that generation before `collapseLiveSession` admits the
carried inputs to the new live session. The journal does not persist the array,
and the frozen head omits the carried Chat IDs. A process interruption in this
window, or between admissions, has no explicit recovery path for the outstanding
inputs. Person Chat may retain text, but not necessarily the full input, mode,
ordering or pending-delivery state. This is a source-derived crash window, not a
reproduced loss; see [`database-plan.md` §5.2](database-plan.md#52-automatic-collapse-can-strand-unanswered-inputs).

**Required outcome.** Preserve complete unanswered inputs in order, including
non-text content and admission mode, until the destination has durably accepted
them; retries must not duplicate delivery. Preserve the old source or a proven
durable handoff until safe, and account for any new content-bearing recovery copy
in deletion cleanup. Also inspect the separate Chat-before-Pi-admission boundary.

**Planning and acceptance evidence.** Specify the cross-store recovery protocol
before implementation. Exercise interruption around Brain commit, source removal,
each admission and acknowledgement, as well as repeated identical messages,
images and restarts. Today's automatic-collapse tests do not reproduce this crash
window.

## Scope and dependencies

- These are separate fixes to investigate and plan, not a backlog of authorized
  implementations. Their sequencing relative to the database redesign has not
  been decided. A redesign that changes the same paths must incorporate their
  constraints rather than declare them unrelated.
- One person and one agent use a Brain; supporting older Carto versions or
  simultaneous independent Brain writers/readers is not required for this work.
- `--logging` gates collapse logging and the diagnostic session dump; logging
  and diagnostic log content are exempt from deletion/validation as the person
  directed. No existing log should be scrubbed in response to a record delete.
- Standardizing and validating Node/SQLite across Linux and Termux remains part
  of the database investigation, not a confirmed version or installer design.
- Any completed implementation needs focused regression coverage as part of the
  repository's whole `npm test` gate and must update `SPEC.md` when behavior or
  guarantees change. Passing today’s tests alone is not evidence that these
  proposed repairs work.
