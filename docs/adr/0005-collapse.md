# ADR 0005 — Collapse: one store for each generation, and what moves when it ends

Status: accepted. Absorbs the decision-record comments removed from
`src/runtime/collapse.ts`, `collapse-log.ts`, `head-limit.ts`,
`tree-read-task.ts` and `round-terminate-task.ts`. SPEC.md §3, §4 and §5 carry the
normative text. The pointers in the code name the section here.

## 1. One store for each generation

There is one Pi store per generation. A collapse ends the live context, creates a
fresh store for the new generation, and moves what is leaving into the archive. The
archive is in Carto's own database under `.brain/`, not in the old store. The old
store is then deleted whole. That is what makes the sweep a real deletion of the
previous context and not of a copy (SPEC.md §3.4). The archive's rows are the record
of what was swept.

A generation is its store and the two files of its frozen head (ADR 0004 §13). It
exists only when its store does. Its name starts with a timestamp, so where two
generations have the same file time, the name says which is newer.

One process runs one collapse of a project at a time.

## 2. The steps of a collapse

1. An edit of the context that waits for recovery stops the collapse. A collapse
   that was cut off earlier is recovered first (§3).
2. The stale marks of the Atlas nodes are brought up to date. A file attachment that
   drifted marks its node stale, and a fresh one clears the mark. This runs before the
   head is rendered, so that the head shows the marks as they are now. Each mark is a
   write of its own, before the transaction.
3. The live generation must be the only one with a store, and must have its head.
   The person's sleep setting is read here (SPEC.md §10). So a bad settings file stops
   the collapse before it has changed anything but those stale marks.
4. The writes are worked out (§10), the old store is read (§5), and the new head is
   made from the Brain as it will be. The marks are applied, so a record that is
   archived or deleted is not in the head it was swept out of. Records with a restore
   mark are in it: the same transaction commits them. The same writes go into the
   transaction, so what is rendered and what is committed are the same Brain.
5. The journal gets its entry (§3).
6. The new head is written to disk. No store exists for the new generation until its
   bytes are frozen there.
7. An empty, valid database becomes the new store. Recovery (§3) keeps a committed
   generation only when its store is there, so without it the collapse could not
   finish. Pi creates its tables at the first open.
8. One transaction writes the Brain, takes the sweep into the archive, drops the
   archive items whose grace ran out, and commits the journal (SPEC.md §2). So a crash
   cannot leave a Brain that lost a record which the archive never took, or an archive
   with something the Brain still has. The transaction fails when the Brain or the
   archive changed since it was read.
9. The recovery of §3 deletes the old store, whether the collapse goes on to its end
   or a crash comes first.

A message handed on to the new generation is in its body, so its Chat record is left
out of the head. The record is found by its exact id. `carriedTexts` is for a caller
that has no ids: the newest record of the person with that text is taken.

A restored Brain record goes back inside the transaction. A restored ephemeral item
has no home in the Brain. It stays in the archive, marked `restorePending`, and is
placed when the new generation is opened. `restored` in the report lists both, for the
status line.

## 3. Recovery

Three databases take part: the Brain with the archive and the journal, the old store,
and the new store. The journal says which two generations take part. Its entry is
written before any file of the new generation. It is committed in the same
transaction as the Brain and the archive. So recovery can tell a partial new
generation from a committed sweep, wherever the process stopped.

- Not committed: the old generation is kept, and what there is of the new one goes.
- Committed: the new generation is kept. The old store may go only because the
  archive has what it held.

Success is never inferred from timestamps. Recovery stops, and keeps the files and the
journal, when:

- the process that began the collapse may still be running, or its id is not valid;
- the journal names something that is not a generation, or the same one twice;
- the generation to keep lacks its store or a file of its head, or its store fails
  SQLite's check.

It deletes the store first and then the rest. A failed delete is not an error by
itself: recovery checks afterwards that the files are gone, and if they are not, its
journal remains for the next try.

At an open, recovery comes first. After it, a store with no head stops the open, and so
does a second store. Such remainders, from before the journal, are ambiguous: a newer
store may have been created before its sweep was committed, and a store whose head is
missing may still hold the only copy of live messages. Nothing is guessed, and all
files are kept. A head with no store is deleted.

## 4. What is swept

Only the ephemeral items of SPEC.md §3.1 are swept from a store. A Brain record leaves
by its own mark (SPEC.md §4.1).

A pinned item is not swept: it is in the Brain, and the new head is built from the
Brain. So a pin outlives the store it was placed in, and the item is not read out of
the old store. Everything else that the store held is swept, except what the person
chose to delete.

The sweep and the pin must give an item the same id, because a pin is a promise only
if it names the thing that is swept. So `ephemeralItemId` is the one place that makes
it.

Each item is kept as what it was, so that a restore can put it back as that:

- The bookkeeping that an entry can also carry (a marker, a reset, a diagnostics
  payload) gives no item. Nobody could have been reading it.
- A `chat` call gives no item.
- A result is one item, `[image]` standing for its images. The result of a `read` is a
  kind of its own, because a collapse reads a pinned one again.
- A person's message is somebody's words and not the model's own, so its kind is
  `personMessage`, not `plainText`. It can hold several text blocks, but it is one item:
  their text is joined.
- A kept state block is Carto's own message and is made anew in the next store. In the
  archive it would only bury real items. A block that a person's message carries as its
  first part is Carto's too, so the person's words are taken without it.

A person's message is Chat once it is sent. Chat is swept like any Brain record: only
when it is marked for archive, and then as the record. Its copy in the old store is
the same words, so it is not swept a second time. Copies are matched to records by
text, one for one. A line with no record behind it is swept. The same holds for a
person's message that was pinned and is now archived from its pin (§8).

## 5. Reading the old store

The items are read from the store's own table `live_entries`, which has one JSON
`record` per row, before the store is deleted. A store that cannot be read stops the
collapse: a damaged database treated as an empty one would lose the only copy. A new
store is an empty SQLite file until Pi opens it, so a store with no tables at all is
empty. One that has other tables but no entries is not that state, and is an error.

Only what is still in the context is swept. A head marker in the log starts a new
context, and everything before it is out of the model's view already. The newest
marker is the whole of it. Compaction is declined and a collapse builds a new store,
so there is no later cut to look for.

Pi's edits of the context supersede what an entry first gave the model. So an item
deleted now does not come back in the archive when the old store is swept.

A restore needs more than the text of an item:

- The call of a result is kept with it, also when an edit removed the call. Otherwise
  the result could not be put back, and would be silently lost. The call as it is in
  the context now is preferred, and the original is the fallback for an omitted one.
- `data` holds the id of the call that a result answers, its tool and its path. What a
  `read` was a read of is only in the call's arguments, and the call is the last place
  that has it once the store is gone. A result says only what came back.
- A person's message is restored without the state block it once carried: that was a
  past state.

## 6. The identity of a part after an edit

A part of an assistant message keeps its original key when Carto removes or edits a
part beside it. The original entry stays in Pi's append-only log. Carto records the
exact key that it removed, and the exact new value of a part that it edited. From these,
`stablePartKeys` finds the original key of each part that is left.

It never guesses. When another writer changed the message, or an old edit does not fit,
it throws. A guess could delete or pin a different part with the same content.

## 7. Pinned files and pinned reads

A pinned file is read again at the collapse, so the head holds the file as it now is
and not a quotation of an earlier read. A file that cannot be read gets a stale mark,
and the head says so in its place.

A pinned `read` result is read again too, in the same slice (SPEC.md §5.5). A pin that
silently kept the old bytes would be the stale quotation that the pin is there to
prevent. When its file cannot be read, the item keeps its text. The collapse writes no
mark for that; the state reports the item as stale. The path is found as a `read` finds
it, in the project's file scope.

**The slice.** `renderReadSlice` gives the text that a fresh `read` with that `offset`
and `limit` would give: the lines, then the harness notes that the tool adds, as
pi-durable renders them. The limits (2,000 lines, 50 KB), the way lines are counted and
the way sizes are written are those of pi-durable's `read`. The package does not export
them, so they are copied. A last newline adds no line. When the first line alone is
over the byte limit, its start is given, cut on a character. It is used only for a read
that took a slice. A whole-file pin keeps the file's text as it is, and so does a pin
stored before reads kept their slice.

`readSliceOf` takes `offset` and `limit` as the harness does before `read` runs: with
the tool's own schema. So `"10"` from a small model is the 10 that the read used.
Arguments that fail the schema are taken as they are, and only finite numbers are kept.

**The handles.** Before the pure projection runs, each pinned file that the collapse
could read gets its `F` handle, a new one if it had none. A file that could not be read
is stale and gets none. A file outside the project, and the project root, are named by
path.

**The cache.** The state asks for the texts of the pinned files every round.
`pinnedFileTextsCached` gives the same texts, but a file with the same path, time and
size is only looked at and not read again.

## 8. An item archived from its pin

An item that was unpinned since the last collapse is released, not forgotten, whether
the agent, the person or a lean rebuild removed the pin (SPEC.md §3.1). If the old
store holds it, it is swept from there, and only there. If not, it was pinned in an
earlier generation and only the Brain has it, so it is archived from its pin. The
person's delete mark wins: the item is then deleted. The list of released items is
emptied in the same transaction, so each is archived once.

The original messages of such an item left with their store. So the messages that a
restore needs are made again from the pin: the call and its result, or the one message
that the item was. The usage is zero, because the original's is gone, and the message
is stamped with the model in use. The text of a pinned call is the call itself, `name
{arguments}`, so its arguments come back, a `bash` command among them. When the text
does not have that form, the pin's entity is all there is. A pinned result has only its
output and its entity: its command is not stored anywhere.

A lean rebuild (SPEC.md §4) removes the agent's pins on items and files, and writes its
System Chat record, in the collapse's own transaction, before the other writes. The plan
is worked out on the Brain without those pins. So a pinned read is not read back in, and
a removed item is swept like any unpinned one. The agent's pins on Atlas nodes stay,
although SPEC.md §4 says that every pin of the agent goes.

## 9. Writing a frozen head again

`rewriteHeadSnapshot` is the one exception to a frozen head. An action applied now is a
rebuild at that point. The head is the projection of the Brain, so a record that left
the Brain has to leave the head in the same step. Otherwise the person would be shown a
prompt that the model no longer reads.

The server reads again from the first byte that changed, and the UI says that it
rebuilds before the key is pressed. SPEC.md §4.1 promises that the bytes before the
changed entry stay. The code does not keep that yet: every pinned file is read again,
and notes, Ledger records, file pins and pinned items newer than the freeze enter the
head (ADR 0004 §13).

The generation stays, the store stays, nothing is swept and no grace is spent, because
this is not a collapse.

ADR 0004 §13 says what a rebuild keeps from the frozen head. A head from before Chat was
in the head lists no Chat, so its rebuild holds none. When the sidecar cannot be read at
all, the rebuilt head holds every Chat record of the Brain. The model then reads the
messages that are in the body twice.

The handles of the pinned files are read from the head that is being replaced. The
collapse gave them, and this function is synchronous and does not ask the table again.
They are found by a scan of the head's text, so a line in a pinned file or a message
that looks like such a header can give a wrong handle.

The caller gives the Atlas mode, and the session has it from the config at its start. So
after a restart with another `atlasMode`, an action applied now changes the whole Atlas
part of the head. The sidecar does not keep the mode.

## 10. The forecast

`forecastCollapse` makes the head that a collapse on this Brain would freeze, and
writes nothing. The collapse and the forecast use one plan, `planCollapseWrites`, which
is worked out from the Brain and the pinned files alone. So the two cannot disagree on
what leaves the Brain or on what the pinned files hold.

The state's after-collapse line, the head limit of `collapse`, and the stop and the lean
rebuild of an automatic collapse all use it. It is costed in the Atlas mode that the
head will be built in, because an index head is far smaller than a full one. Given the
archive, it also counts the Brain records that are marked for restore.

It leaves out the order of the head and the messages that are handed on: they move
bytes, not size. It also makes no new stale mark on an Atlas node and gives no `F`
handle.

## 11. The head limit

SPEC.md §4 has the rule. `headCosts` lists what takes the space in a forecast head, unit
by unit. The refusal of `collapse`, the state's lines when a collapse would not help,
and the stop and the lean rebuild all name items from this one listing, so they cannot
drift. When the forecast fails, the lean rebuild names the pins from the Brain, without
sizes (ADR 0006 §9).

The limit has a floor of 20% of the window. System, tools and a state block take about
5k tokens, about 15% of a 32k window. Under 20% there would be almost no room for a
head. A low collapse warning would then make nearly every collapse refuse, or the
escape would let every one through.

The escape: what no change by the agent can remove is what sits beside the head, and
each unit with a `fixed` reason. When that alone is above the limit, no collapse by the
agent can get under it, so the limit is not applied. Without the escape the agent would
be in a deadlock.

## 12. The collapse log

`.brain/collapse-log.jsonl` is for diagnosis: `/copy-session` prints it. It is the
host's, and strictly outside the Brain and the model's context. The stores of old
generations are deleted, so without it a session with several collapses could not be
diagnosed. It also survives a restart. It holds the newest 20 entries (collapses, stops and
failures together), so its size stays bounded.

Writing it is best effort. It must never get in the way of a collapse, and a bad line in
it must never block a dump.

A "failed" entry does not prove that the Brain is as it was. The stale marks of Atlas
nodes, and the notice of an automatic collapse that is not lean, are written before the
transaction. When only the last recovery fails, the whole collapse is committed.

An entry holds the body of the generation that ended, without its system messages and
its kept state blocks. A block that a person's message carried is Carto's, so it is
taken off as well.

**The fill.** `toolWorkAtLastReport` is a baseline: the tool work that the reported
input already holds. Entries from before the output and the later tool work were logged
have a stored `fillPercent` that added this baseline to the input. So a window that was
80% full was logged as 133%. The history therefore works the figure out from the parts
of an entry and does not read `fillPercent`. For such an old entry only the reported
input is left, which is the part of it that is true.

## 13. The tasks for a round

**`carto.terminate-round`.** `sleep` and `collapse` each return `terminate: true`, but
pi-durable ends a run only when every call of the round asked for that. A round that
mixes one of them with another tool, such as `chat`, would go on at once, although the
output of the call promised a stop: `sleep` would commit a rest that the run never
honoured. pi-durable's way out is an `afterTools` hook that asks for a task. When the
task completes with `terminate: true`, the run ends as if every call had asked. This
task is that request. The hook in `carto-extension.ts` asks for it exactly when a round
mixes calls that asked to end the run with calls that did not. A task that is aborted
does not complete, so the request is dropped and the conversation goes on.

**`carto.tree-read`.** It retired with the `tree` tool, and nothing starts it. Its
definition stays installed because a stored session may hold an unfinished one, and
pi-durable blocks a task whose definition is missing. It can go once no such session is
expected. It queues the continuation and ends in one commit: a restart cannot queue the
continuation twice, or lose it after the task was marked complete.
