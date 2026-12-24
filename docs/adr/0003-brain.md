# ADR 0003 — The Brain: records, writes, handles, the archive and the store

Status: accepted. Absorbs the decision-record comments removed from
`src/domain/brain.ts`, `records.ts`, `archive.ts`, `archive-editor.ts`,
`record-editor.ts`, `chat-identity.ts`, `handles.ts`, `item-handles.ts`,
`person.ts`, `dump.ts`, `estimate.ts` and `freshness.ts`, and from
`src/runtime/brain-store.ts`. SPEC.md §2 to §5 and §11 carry the normative text.
The pointers in the code name the section here.

## 1. A value, and writes that are pure

`records.ts` holds values and no behaviour. Every transformation of the Brain is in `brain.ts`
and `handles.ts`, except one: `brain-store.ts` itself puts in place the person's edit of a
pinned item's text. Nothing in `records.ts`, `brain.ts` or `handles.ts` reads a clock, a file
or a model.

`applyWrite(brain, write, now)` gives the next Brain, or throws a `BrainError` with a
message a person can read. The store applies a write inside one transaction, so a part of
a write never gets out.

A write that needs a record throws when the id names none: setting a mark, deleting,
changing the text of a Chat record, pinning a Chat record or an Atlas node, and the stale
mark of a node. A write that only clears something then changes nothing: clearing a mark,
unpinning an item or a file, and the stale mark of a file.

There is one Brain document per project, with the current state only. It keeps no audit
trail of old values. A delete is a single step, with no pending state and no undo. The
mark that asks for a delete is another thing (§2).

A field that is not set has no key. `mark: undefined` or `pinned: undefined` would lie
around and say something that is not there. So a cleared mark, pin or stale mark deletes
the key.

## 2. Marks

SPEC.md §4.1 says what the marks do. A mark is a marker on the entry, like a pin, and not
a state: it says what the next collapse does, and the collapse is what does it. The
author goes with the mark.

A Brain record can have two marks, archive and delete. `restore` belongs to an entry in
the archive. So `mark.set` refuses it and does not store it on a record that is in the
Brain.

Only the person withdraws a mark the person placed. The person may withdraw the agent's mark
too. `mark.clear` lets the agent withdraw its own mark, though nothing does that today, and
SPEC.md §4.1 gives it to the person only. `mark.clear` with no author is no withdrawal by
either of them: a collapse, or an action applied now, clears the mark that it is applying.

`mark.set` does not check whose mark it replaces. `collapse` in `tools.ts` does, and leaves a
record that the person marked as it is.

An update of a Ledger record or an Atlas node keeps the person's mark and drops the
agent's own, because an update says that the record is still worth having. An edit that the
person makes in the editor carries the mark along, so there either mark stays.

## 3. Pins

SPEC.md §3.2 says who may pin what. A pin is a boolean on an entry. So there is one entry
for each pinned item or file, and pinning again replaces the pin and its author.

The person's pin on a Chat record or an Atlas node wins over the agent's pending mark:
pinning withdraws that mark. The person's own mark stays, because the person may still
retire the record.

The agent cannot mark a record the person pinned. The tools refuse first, with the handle
in the message. The check in `mark.set` is the rule underneath. The agent also cannot
replace or remove the person's pin on an item or a node, and cannot pin an item that the
person marked for deletion.

Two writes do not check who asks, so their callers do. `chat.pin` has no author, because
only the person writes it. `file.pin` puts or removes the pin whoever had placed it.

A pin on an Atlas node is no part of what an update writes. So an update keeps it, and
only `atlas.pin` places or removes one.

## 4. The Atlas: links, attachments and the stale mark

Links and attachments are stored as written. The Atlas is the agent's garden and permissive
by intent: a node that floats free, or one that links a target that is gone, is the
agent's to tend and not the runtime's to validate away. For the same reason a delete does
not cascade. Links and attachments that name the deleted node stay as they are. A dead
reference is something the agent can see and repair, not something to hide.

An attachment has no type, kind or digest beyond what it points at: a file, or any other
Brain record by its id. The `atlas` tool refuses a path outside the project root. The file
may not exist yet; the stale mark is what notices.

A node is stale when a file attached to it is missing or out of reach, or when the file's modification time
is newer than the time the node was written. This gently tells the agent to update its
Brain. It blocks nothing and deletes nothing. An attachment that is no file gives no signal
and is never checked: the agent tends the Brain, not the runtime. The mark holds no reason.

There are two checks. `liveStaleMarks` in `carto-extension.ts` looks at the disk whenever
the state or a view asks, and does not read the stored mark. A collapse asks
`staleAtlasNodeIds` and stores the answer on the node, so that the frozen head has the
truth of that moment. `atlas.stale` is written at a collapse only.

An update of a node asserts its text and its attachments again, so it clears the stored
mark. The live check finds new drift from `updatedAt`.

## 5. Pinned items, and released ones

A pin is the one thing that keeps an ephemeral item through a collapse. The store of the
old generation is deleted whole. An unpinned item goes to the archive, and a pinned one
goes into the head. It is no Brain record: it has no place in the Atlas or the Ledger, and
no mark on itself. It is what was kept in front of the agent. The person's wish to delete an
ephemeral item at the next collapse is held beside the items, in `ephemeralDeletes`.

`PinnedEphemeral` is also the shape of an item of the live context that nobody pinned. Its
`pinned` field then means nothing: a pin made from the item sets it.

`entity` is how the item survives a rebuild as itself: the id that the model gave the tool
call, or the id of the call that a result answers. A result also has the path that its call was
given, if there was one. When the agent pins a `read` that named a file by its handle, the pin
holds the path behind the handle. For a `read` result that path matters, because a pin on one
is a promise about that file, and the collapse reads it again (SPEC.md §5.5). A `read` of a
slice also carries its `offset` and `limit`, as the agent passed them, so that the collapse
reads that slice again and not the whole file. A pin stored before these fields existed has
neither, and is read whole.

A pin holds text only. A result with an image in it cannot be carried by one.

A pinned item keeps the handle it had where it landed, into the head and through every
collapse after (SPEC.md §5.4).

Restoring puts nothing here. A restored item goes back to the live context, which is its
home, and it is pinned only if somebody pins it after that.

**Released.** An unpinned item leaves the pinned list and waits in `releasedEphemera`, as it
stood when its pin was removed. It is not pinned and not in the next head. The next collapse
archives it (SPEC.md §3.1) and empties the list. An item that was pinned in an earlier
generation is only here once it is unpinned, because its original messages left with their
store. An item that is pinned again before the collapse leaves the list: it is carried, not
swept. A Brain written before the list existed has none. That reads as empty, and an empty
list is stored the same way, as no field.

An unpin with `drop` releases nothing. It is for an item that the person deleted, or one
that is already in the archive.

## 6. Pinned files

A file is no Brain record (SPEC.md §2.1). `PinnedFile` is not a record of the file either: it
is the pin on it, which the head needs somewhere to live. Every collapse reads the file
again, and its text goes into the head as the file then stands. So the head holds the file
and not a quotation of a read. The file keeps the handle that the tree gave it: a pin does
not rename a file.

The stored stale mark says that a collapse could not read the file: it is gone or out of
reach, cannot be opened, is no regular file, or is an image. A file that only changed since the head was
built is not marked. The state finds that on the disk each time.

## 7. The handles of records

SPEC.md §5.4 has the rules. A handle is short, has the letter of its type, and is assigned
once. Its number survives a collapse and is never reused, because the counters only grow.
The agent and the person name a record by its handle. The id behind it is never shown to the
agent. `findByHandle` never guesses: it gives nothing for a handle it does not know, and the
tool that was called with it answers with an error.

`reconcileHandles` runs after every write and at every read. It brings the table in step
with the records and does not number again what already has a handle. A record that is gone
drops out. A new one takes the next free number of its letter. A record that comes back from
the archive is a new one here, and gets a new number.

New records are numbered in the order they were created, and by id when the times are equal.
That makes the result the same every time. The order is a convention and no requirement of
the product.

A pinned item is ephemeral material in the head, so it keeps the letter that ephemera have
everywhere. What makes it addressable is that it is carried, not that it has a letter of its
own. It keeps the handle it landed with. The numbering of its generation gave that number
(§8) and not the counters of this table, so this table does not move its counters for it. The
collapse raises them, with `handles.advance`. An item pinned before handles were stable has
no handle of its own, and gets an `X` from this table.

## 8. The handles of the items of one generation

SPEC.md §5.4 says which item gets an `X`, an `R` or an `S`. Each number is given once, when
the item lands. Numbers only grow, so a removal never shifts the ones after it. A collapse
hands the next generation a base (`HandleBase`) that is not below any number this one used.

The numbers are not stored anywhere of their own. They follow from two things only: the raw,
append-only log of the generation, and its base. So a live session, a reopened one and the
collapse's count agree by construction. Leaving out an item (the person's edit) never touches
the raw log, so it never moves a number. That is why the numbering reads an entry's original
model and never the edited one.

The parts of an entry are numbered the moment it lands. So are the results of its calls, in
call order and not in the order they finish. A result's handle is therefore known before the
result exists: it is reserved.

A part that is not reasoning, text or a well-formed call has a key but no handle. So a
damaged part takes no number. Part keys are spelled the way the sweep spells them, so that
an item has one identity on every side.

`HandleNumbering` is fed the entries in the order of the log. An entry that is fed twice is
ignored. The log is append-only, so a number that was given is never taken back.

## 9. The stamp on a result

A result carries its handle on itself, as the first text part: its own handle, the tool, and
the `X` of the call it answers. The agent sees it with the result, in the round it arrived
in. The stamp is written once, when the result is stored, and never rendered again, so every
later request repeats the same bytes. It ends in a newline. A provider that joins the text
parts of a result then still puts the body on a line of its own.

The exact text of the stamp is also in the result's details, under `STAMP_DETAILS_KEY`. A
text part is taken for a stamp only when it equals that text. So a tool's output that only
looks like a stamp stays whole. The footer has the same kind of gate (ADR-0004 §8). A result
without a stamp, from an older session, gives none.

## 10. Whose words a message holds

A person's message may carry the block or the delta that started its run, as a separate text
part in front. The two are one entry, so they can never be placed apart. After that part
comes the stamp with the message's Chat handle (SPEC.md §2.3). Both are Carto's and not the
person's, so every reading of the person's words skips them. A message that is only a block,
in one part or as a string, is a block message.

A message without a stamp comes from an older session, is a restored one or a skill's page,
or had no record that could be named when it was sent.

`personChatBindings` finds the Chat record of each message of the person in the live context. A
new message carries the id of its record on its entry. A message without one can only be
matched by its text, and only when that text occurs once among the messages without an id and
fits one record that is still free. A record in the head is not free, and neither is one that
another message names. Repeated text cannot prove an order, so it is not matched.

## 11. The name of the person

The agent reads a name, not a role. The strings the model sees say who it is talking to: the
account that launched Carto, or the configured name (`userName`, or `--user`), for a machine
whose login name is not what someone wants to be called while working. "The person" and "the
user" are placeholders that stand where somebody's actual name belongs, so what the agent
reads should use neither.

The OS is asked first, because it knows the account that really ran the process. Then comes
the environment (`USER`, `LOGNAME`, `USERNAME`), which is all that a bare uid leaves: a uid
with no passwd entry makes the OS lookup throw. When nothing names the person, the name is
`someone`. A configured name of only spaces is no name.

The function that asks the OS is a parameter, so a test can exercise the fallback and it is
not taken on faith.

## 12. The archive

SPEC.md §3.3 and §4.1 carry the rules. The archive holds two kinds of thing and nothing
else: a Brain record that was archived, typed as it was, so that a restore can put it back
as that type; and an ephemeral item that a collapse swept or the person archived.

**A move.** An archived record is in the archive and not in the Brain any more. Nothing in the
Brain carries an archived state. The sweep, too, is a move and not a copy: the store of the
old generation is deleted after the sweep is committed. An archived record keeps its id, so
a list of all Chat shows it once.

**Without its mark and pin.** The mark is what is being applied, and an archived record is a
record, not a decision about one. A pin is on the layer its entry is in. So the person's pin
moves from the record onto the archived item, and a restore brings the record back without
one, because restoring does not also pin. The agent's pin on an Atlas node does not move: it
says how the head shows the node, and ends with the node's time in the Brain.

**Grace.** Grace is one collapse period, counted in collapses. An item that collapse N swept
in stays through N, and collapse N+1 drops it. An item archived between two collapses is
stamped with the last one, so the next one drops it. `dropExpired` is the one place that
decides this. Three things have no grace that runs out:

- An item with a pin, until it is unpinned.
- An archived Chat record: the person's words and the agent's stay until the person deletes
  them. Swept ephemera are no Chat records and keep their grace, a person's message among
  them.
- An item with a mark, because somebody has decided something about it. A collapse applies
  the marks first, so what still has one here is an ephemeral item whose restore is not
  confirmed yet (§14).

A delete mark is what drops an item before its grace has run.

**Marks.** The rule about the author is the one in the Brain: the agent may not withdraw the
person's mark, and the person may withdraw either. Here too, setting a mark does not check
whose mark it replaces. An unknown id is no error, because the person may have restored the
item in another window a moment ago. When a mark is applied, the key goes: `mark: undefined`
would be a mark that lies.

**The agent cannot reach any of it.** No part of it is rendered for the agent, no handle names
an archived item, and no tool accepts one. These are the person's operations on the store.

## 13. The database

There is one database per project, under `.brain/`. The Brain document and the rows of the
archive are both in it, so a move between them is one transaction. The Brain is one row that
is overwritten in place. The project's file handles are in the same file (ADR-0009 §6).

The archive is rows and not one document. An item has to be deletable on its own when its
grace has run, and one document would make every drop a rewrite of everything. Grace is
counted from `swept_at_collapse`. The number of collapses is stored too, so the count goes on
after a restart.

**A damaged Brain throws.** It must never silently read as an empty one: that would overwrite
the person's memory with nothing. A list that did not exist yet when the document was
written (`ephemera`, `releasedEphemera`) is not damage. It is the earlier shape of the same
document, and reads as empty.

**What pi gives.** The store uses `openNodeSqliteDatabase` from
`@earendil-works/chord/sqlite/node`: `node:sqlite` on a file, WAL, `synchronous = NORMAL`, a
busy timeout of 5,000 ms, transactions that roll back, a cache of prepared statements, and a
WAL checkpoint with truncation at close. Carto keeps all of that and adds `secure_delete`,
which pi does not set, because deleted text must really be gone (SPEC.md §3.4). `compact`
truncates the WAL and runs `VACUUM`; no part of Carto called it on 2026-12-24. All of this is
a best effort on the local disk. It is no guarantee against wear levelling or backups.

**What pi has and the Brain does not use** (decided on 2026-11-20). pi-durable's documents were
considered. The reason given was that a singleton document keeps every revision and that
retiring it leaves a tombstone, so history accumulates, while the Brain keeps none and deletes
in one step. chord's `store`, with its commit numbers and its outbox, was turned down as the
same story one layer down. In pi-durable 1.11.0 a session document always keeps only its
current state, and a conversation document does with `history: "latest"`. Changes are stored
until the next full copy, so old text can stay until then. Retiring one deletes its content and
leaves a row that says when it was retired. So the first part of the reason no longer holds as
it was given. Look at it again before you rely on it.

## 14. A collapse, and acting now

**One transaction.** The Brain writes of a collapse, what moves into the archive and what the
archive drops are committed together. Nothing half done survives a crash (SPEC.md §4). The
order inside is fixed:

1. The writes are applied to the Brain.
2. What leaves the Brain and the old store is swept into the archive.
3. The marks of the archive are applied: a restore goes back, a delete is gone for good.
4. Grace is counted. So an item that is marked for this collapse is not also dropped by it.

The collapse gives the store the Brain and the archive that it built the new head from. When
the store holds something else by then, it throws: a head that was built from an older state
is never committed.

**Restoring a Brain record.** It goes back in the same transaction. There is no moment in
which it is in neither place.

**Restoring an ephemeral item.** Its home is the live context, which is another database, so
this cannot be one transaction. The archive keeps the item, with `restorePending`, until the
live store confirms that it has durably taken it. Then `restore-complete` lets it go. This
holds for a restore now as well: `restore` on an ephemeral item changes nothing and hands the
item back, and the caller places it in the live store first. `writeBackOf` gives no write
for such an item: the Brain has nothing to do with it, and it is not pinned.

**Acting now.** A mark waits for the next collapse. `restore` and `drop` of `applyArchive`,
and `applyRecordAction`, do the same at once. An archived record leaves the Brain and enters
the archive in one transaction. A deleted one leaves the Brain and goes nowhere. The mark is
spent by being applied. This is no collapse: the count of collapses does not move and no
grace is spent. A record that is not in the Brain is no error, because the person may have
acted on it in another window a moment ago.

`archiveEphemeral` copies an item into the archive before it is removed from the live store.
After an interruption it may run again. An item that is already in the archive is then left
alone: a second write would start its grace again or overwrite a pin.

## 15. The two journals

Two kinds of work touch the Brain's database and a live store together. Each writes its
intent into the Brain's database first, as a row of its own, and can be finished after a
crash.

**A collapse.** The journal names the generation that ends and the one that is built. It is
written before any file of the new generation exists, and marked as committed in the same
transaction as the sweep. So recovery can prove whether the old store was archived before it
removes that store. Recovery holds SQLite's write lock while it puts the files right.
Otherwise two recoveries could delete files after one of them had cleared the journal and a
new collapse had written its own. The journal is cleared only when that work succeeded.

**An edit of the live context.** The person's edit of a Chat record, or of an item of the live
context, changes the Brain (the record, and the pin if the item has one) and pi's log. The row
is written with the Brain's half, and removed when pi has the other half. Until then the edit
can be recovered, and the store refuses other writes to the Brain, a new collapse, and the
person's pin, mark, restore or drop of an archived item. An edit of an archived item, and a
copy into the archive, still go through. A journal of a Chat edit has no `kind`; one of a work
edit has `work`, and no `recordId`.

## 16. Editing a record or an archived item

An edit is parsed and checked before the store is touched. The person edits the content.
Identity and bookkeeping stay with the entry: the id, the time it was made, its mark, and for
a Chat record its author and its pin. The mark and the pin have controls of their own.

Every edit compares the stored value with the one the editor was opened on. When it changed in
between, the edit is refused and nothing is written.

An edit of an archived ephemeral item changes two things together: the text that is shown, and
the messages that a restore puts back. Content that is no text, such as an image, stays.
Reasoning that is signed or redacted, and a call that is signed, cannot be edited. An archived item whose restore
is not confirmed yet cannot be edited either.

## 17. Text for a dump, and estimates

`dump.ts` turns context entries into plain text, for the session dump and the collapse log.
It is a pure transformation: it reads no file and knows no UI. A tool result is dumped as the
tool returned it. The state footer that the model also saw is named and not repeated. A system
message is dumped with each of its sections under the section's name. The frozen head is
one of them, word for word, because those are the bytes the model sees.

`truncateDumpText` shortens one entry that is too big, such as a huge raw file that was read.
It keeps the head and the tail, so the log stays small enough to copy and still shows the
structure and an error at the end.

Token estimates are pi-ai's own, 3.5 characters for a token.
