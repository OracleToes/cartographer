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

No proposed runtime, schema, deletion protocol, crash protocol, benchmark, or
physical-byte deletion experiment has been verified as part of this draft. The
existing test suite checks today's code, not this plan.

## 1. Agreed boundaries and intent

These are the person's expressed requirements, not a claim that they have
approved every proposed engineering choice:

- Make deletion real at the application level, using best practices, and make
  recovery safe. **Speed is not a goal** (person, 2026-12-04): Carto is for
  local models on modest projects, so the refactor is not justified by, and
  does not need, a measured speedup. Do not claim one, or an erasure guarantee beyond the supported storage contract. SSD
  wear-leveling, external backups, filesystem snapshots and material outside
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
whole snapshot. Speed is not a goal (§1); record-level access is chosen where
it makes deletion and recovery simpler, not to win a benchmark.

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

No small-versus-large timing comparison is required (person, 2026-12-04: speed
is not a goal). The suite's existing budget, and the phone run with
`--no-limit`, are enough to catch a regression that matters. Exercise stale edits, marks, pins, grace, handles, ordering, permissive Atlas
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
Diagnostic logs and the `--logging` report remain exempt.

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
today's suite, leaving only its startup check to implement.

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
