# ADR 0004 — State and projection: what the agent reads about itself, and the head

Status: accepted. Absorbs the decision-record comments removed from
`src/domain/state-block.ts`, `state-footer.ts`, `state-engine.ts` and
`projection.ts`, and from `src/runtime/projection-files.ts` and
`session-view.ts`. SPEC.md §2, §3.2, §4, §5 and §10 carry the normative text.
The pointers in the code name the section here.

## 1. The state block

The block is kept in the body as real text, so every later request sends the
same bytes. What changes afterwards is in the footers. The block reports current
observations and gives guidance that fits a condition. It is not a static
workflow checklist.

The block is plain text, in this order:

    <carto-state>
    [EDIT MODE]
    vision: not enabled for this model; image reads cannot be seen
    file scope: strict (read/edit/create stay inside the project)
    context: ~25,720 / 32,768 tokens · the provider counted 22,841 input, 310 output, tool work since +2,569
    context fill: ~78% · [COLLAPSE NEEDED] Write down what you need to continue, then collapse with obsolete records in `archive`.
    after collapse: ~12% · what the context would hold if you collapsed now
    space: system and tools ~5,900 · frozen head ~3,100 · transcript ~3,800 · tool work ~12,700 · atlas ~1,200 · ledger ~640 · chat ~980
    session-observed writes (not exhaustive):
      A3 · written
      C12 · said to Momo
    stale:
      A5 · an attached file is newer, missing, or inaccessible; this note may be stale; inspect the attachment before relying on this note
    jobs:
      J2 "build" · exited(1) · 14 unread lines · `bash` job J2 with an empty command reads it
    skills (read a page with `skill`):
      last30days · Research what people said about a topic in the last 30 days
    scratch: /project/.scratch/carto
    live items:
      X7 · toolCall
    pins:
      P C3 · placed by Momo · you cannot archive or delete it
      P F2 · placed by you
    file pins: the frozen head may differ from live pins; collapse refreshes it
    marks:
      L4 · delete at the next collapse · marked by Momo
    attention:
      - Last completed tool round: `read` failed (R1). Inspect the result before relying on that operation.
    channel: all text response you want Momo to see must go through chat; ...
    </carto-state>

Every item that names a record names it by handle, and a line adds only what the
handle does not already say: a write's line does not repeat the kind that the
letter gives. A durable id is never shown. A write whose record has no handle
says `handle unavailable`.

Writes, stale entries, pins and marks say `none` or `nothing` when they are
empty, rather than lying by omission. Jobs, skills, scratch, live items, file
pins and attention are left out when there is nothing to say. Guidance is
attached only to observations that call for it.

The block names the person: the configured name, or the account that launched
Carto. So it names somebody rather than a role.

`STATE_BLOCK_MARKER` (`<carto-state/>`) is a request for a block. At a start with
no message of the person, the session gives it to `admitInput`, which stores a
rendered block in its place. Older sessions stored the marker itself. A wake with
no renderer and the retired tree-read task still store it. It must never reach
the model as a literal, so it is stripped from every outgoing payload.

## 2. The fill lines, and a collapse that would not help

There are three fill lines: `context:`, `context fill:` and `after collapse:`. The
block and the footer take them from one computation, `contextFillLines`, so the
two cannot drift. The footer leaves out `context:`.

The agent sees them only at or above the collapse warning percentage of a known
window. The agent collapses at step boundaries, not by fullness, so below the
warning it gets no numbers to judge fullness by. The numbers return with the
warning. The person's views compute fullness on their own and do not read these
lines.

The provider's own count is the only number that is not an estimate. A window
that no server advertised is unknown, and gets no made-up figure and no invented
percentage.

`after collapse:` is a prediction: what the context would hold if a collapse ran
now. It is shown beside the fill it predicts, and only where a collapse is
possible.

When the head that a collapse would build is itself over the head limit, an order
to collapse would loop: the warning would fire again at once. The order is then
replaced by `[COLLAPSE WOULD NOT HELP]`, and one more line says what to remove
first: the largest pins that the agent can remove. It also says to list finished
or stale records in `archive`. When there is no such pin, it says only that.
`collapse` pins exactly what `keep` lists, so the way to drop a pin is to leave it
out of `keep`, as the refusal of `collapse` says. Where nothing the agent can
remove would bring the head under the limit, the order to collapse stays.

## 3. What is counted, and where

The system message is counted as the prompt the model sees: its content, its
named sections and the tool declarations. The frozen head is in it, as the
`carto-context` section. It is split out as `frozenHeadTokens`, which is a part of
`systemTokens`. The space line then names the head and does not hide it inside
"system and tools". The after-collapse prediction adds a fresh head, so it takes
the old one off first and does not count the head twice.

An assistant message that has a tool call counts as tool work, and so does every
tool result. Everything else is transcript. A message is counted whole on one
side, so the parts add up.

The sizes of the Brain are what it holds now, not what it held at the freeze.
`pinned ~N` is meant to be on the space line only when something is pinned: a cost
of zero is not worth a clause on a line that is already long.

## 4. Stale entries, pins and jobs

What has drifted may be an Atlas note with an attached file that is newer or
missing, a pinned file that is gone or changed, or a pinned `read` result whose
file is newer or missing. The reason belongs to the entry, so the block does not
put one sentence on three different facts. Staleness is a fact about the note, not
about the file: the file moved on after the note was written.

A pin on an ephemeral item keeps the item in front of the agent. The person's pin
on a Chat record holds the record against the agent, and so does the person's pin
on an Atlas node. The line of such a pin says so (`CHAT_PIN_CLAUSE`).

A job's line says `started before your last edit` when what the job shows may be
older than that edit: it started before the edit and is still running, or it has
exited with output not yet read. An exited job whose output was read has nothing
left to mistake for a result of the edit.

## 5. Guidance comes from what was observed

`state-engine.ts` is pure functions. They work only on observations already in
the context, and interpret only fields that pi's own messages have.

`latestToolFailures` reports the failures of the latest tool round that is
complete and visible. It does not report unresolved problems: a later round
without a failure ends the line. Nothing is guessed:

- A round with a result missing is passed over, and the round before it counts.
- A result with no call in the current round is ignored.
- A round with a malformed call, or with the same call id twice, is passed over.
- When a call id comes back in a later message, or a call has two results, nothing
  is reported at all.

## 6. The footer compares snapshots

The footer is appended once, to the last tool result of a round, and never
rendered again. So every later request shares its prefix byte for byte. The
module is pure functions; the hook that appends the footer is in
`carto-extension.ts`. An example:

    <carto-state-delta>
    context fill: ~78% · [COLLAPSE NEEDED] Write down what you need to continue, ...
    after collapse: ~12% · what the context would hold if you collapsed now
    attention:
      - Last completed tool round: `read` failed (R1). Inspect the result before relying on that operation.
    stale cleared: A5
    job: J2 "build" · exited(1) · 14 unread lines
    J3 "npm run dev" running 17 min
    your output: X8 reasoning · X9 call read → R4
    </carto-state-delta>

First come the fill lines, while the collapse warning holds. Then the attention
cues: they are said again in every footer while they hold. Then what changed since
the previous snapshot, and last the names of new output. A round with nothing to
say still gets the footer, empty between its delimiters, because it carries the
snapshot. There is deliberately no channel line (SPEC.md §5.3).

A snapshot is plain JSON, with no functions and no Maps, because it is stored in a
result's details or in a kept entry's data. Two entries are the same when their
JSON text is the same, so `buildSnapshot` fixes the order of the keys. A stored
snapshot of another version or shape is no baseline.

Some fields have their form so that the footer does not say too much:

- A stale file and a pinned file are named by path. A handle that the file got
  meanwhile is then no change.
- `predatesEdit` is a flag and not the file's path. A second edit to another file
  is no new fact about the job, so it must print no second line.
- `jobMarks` is apart from `jobs`, so a new reminder mark is one reminder line and
  not a changed job. A mark is the job's running time rounded down to the reminder
  interval. A job has none before the first interval has passed. `ran` is the
  whole minutes it had run when the mark was taken. The line says `ran`; it is no
  part of the comparison. With an interval that is not a whole number, `minutes`
  and `ran` need not be whole.
- `blocked` is the line that says what to remove before a collapse can help. The
  footer shows it when it differs from the previous one, not in every round.
- `jobMarks`, its `ran`, and `blocked` are optional, because they were added while
  the version stayed the same. A stored snapshot from before them has none and is
  still a baseline.

## 7. What a footer names once

The model's own output cannot carry a stamp: changing its bytes would break the
server's cache. So the footer names it, in the round it appeared in: every `X` item
numbered above what an earlier footer or block already named. A final plain-text
turn has no footer, so the next one names it. The line does not go by position and
has no cap: each handle is named once. A message that Carto added (a skill's page, a
restored message) is not the agent's output and gets a line of its own.

`named` is the highest number among the `X` items alive when the snapshot was
taken. A block lists every item, and a footer names the output since, so the
agent has been told of all of them.

`gone items:` has the handles that were live at the last snapshot and are not any
more, because the person omitted them. Handles are stable and never reused, so
such a handle is simply no longer there, and nothing else is renumbered. What is
new is not listed there: a result carries its own handle.

## 8. Taking the footer off again

A reader that uses a result's text again gets it as the tool returned it. The
footer ends one text part and never the joined text, so it is taken off part by
part. A part that was only the footer is dropped.

A reader passes the result's `details`. Then only a result whose details hold a
footer snapshot is cut, so a tool's output that only looks like a footer stays
whole. The result's stamp is Carto's too: it goes the same way and has the same
kind of gate. Without `details`, the shape alone decides, and a stamp stays.

A result that is kept or shown apart from the live context also loses the snapshot
in its details. A copy with one would pass as the newest result that carries a
footer, and become the baseline of the next footer.

## 9. The head holds everything

The head (the frozen projection) has the structure, the handles and the state of
the Brain, and every Chat record the Brain holds: the person's, the agent's and
the system's, in the order they were said. While a generation lives, a Chat record
is in the body where it was said. A collapse ends that body, so the record reaches
the head there, once, and the conversation goes on across the collapse. A message
that is handed on to the new body is left out of the head. At a collapse, a record
that was deleted, or marked for archive, has left the Brain before the head is
built.

There is no context budget and no list of what was left out: the person never
confirmed one, and a limit the agent cannot measure is worse than no limit. The
head limit (SPEC.md §4) can refuse a collapse; it never shortens a head.

In index mode (SPEC.md §2.1) a longer Atlas note that is not pinned is an index
entry, which says how much the note holds.

The line that holds the handle of an Atlas, Ledger or Chat record also has an ISO
8601 UTC timestamp. In a Ledger record it comes after the text, so with a text of
several lines it is on the last of them. A link or an attachment that names a
record which no longer exists is shown as `(gone)`. The agent tends its graph, and
the head does not hide a dead reference. An index entry is the exception (SPEC.md
§5.1).

## 10. Units and parts

A unit is one record as it is rendered: an Atlas note, a Ledger record, a Chat
record, a pinned file or a pinned item. A collapse compares each unit with the
previous head and moves it. A part is a run of units of one kind under one title
line. Units join with one newline, parts with a blank line.

A unit holds nothing that changes from one collapse to the next unless the record
itself changed, or what it shows is read again at the collapse: no position, no
fill, no count of other records. A link, or an attachment that names a record, is
the one tie to another record: it becomes `(gone)` when its target is gone. A new
name for the person or a change of `atlasMode` also changes units and titles.
Otherwise a title depends only on whether an earlier part of the same kind exists.
So the same units in the same order give the same bytes at every collapse.

`chatIds` is in the order in which the head holds the records, because a reader pairs
the head's Chat entries with these ids by position.

## 11. Pinned files, pinned items and names

The projection is a pure transformation (SPEC.md §11): it reads no file and looks
up no file handle. The collapse reads each pinned file and hands the text in, and the
caller looks up the file handles. When a file could not be read, the head says so in
its place and does not quietly drop the pin: a pin that vanishes looks like the
file did.

A pinned file has the handle the tree gave it, `F12 src/a.ts`, with the path
beside it: a pin does not rename a file. A stale pin has no live handle, so it
keeps the bare path, as does a file outside the project, a file that could not be
read, and the project root. The text is what the file held when the head was
built. It changes at a collapse, and also when an action applied now writes the
head again (§13), because `rewriteHeadSnapshot` reads the files again.

Pinned items are what was kept in front of the agent, each under its own handle.
They are no Brain records, so they are in no Atlas or Ledger part. They are the
whole content of their own part, and their size is reported as `ephemera`.

The head calls the person by the session's name. A caller that renders a head
outside a session (a test, a preview) gives none, and the account that launched
Carto is still the honest answer.

## 12. The order of the head

SPEC.md §5.1 says how a collapse orders the head: unchanged units first, so that
the server can use the identical beginning again. An unchanged unit is therefore
never placed behind a changed one, except in Chat.

What is compared is a hash of the bytes as they were rendered. A record's timestamp
is not used, and nothing is assumed to be stable. The sidecar has each unit in order
with its hash. A sidecar from before units existed has none, and the default order
is used. An unreadable sidecar does the same.

Chat is compared position by position: the Chat units of the previous head and the
current ones, in conversation order, must name the same record with the same bytes.
The first mismatch ends the stable run. So an edited record is never read after the
messages that followed it.

## 13. The snapshot files

A generation has two files in `.brain/context/`: `<generation>.projection.md`, the
head, and `<generation>.projection.json`, its sidecar. They are written when the
generation is built and deleted with it. A crash reopens the identical bytes. The one
exception is an action applied now on a Brain record or on a pinned item:
`rewriteHeadSnapshot` writes both files again, in place.

Each file is written to a temporary file and renamed, so it is never half written.
The two renames are two steps, the head first. A crash between them leaves a new
generation with a head and no sidecar, so a reader checks for both. At a rebuild in
place it leaves the new head beside the old sidecar.

A rebuild in the middle of a generation renders the Brain as it is now. So a note,
a Ledger record, a file pin or a pinned item that is newer than the freeze enters
the head too, and every pinned file is read again.

These stay as the frozen head has them:

- The list of Chat records: only those that the sidecar lists are in the head. A
  message said since is in the body, and the model would read it twice.
- An item unpinned since the freeze, with its handle and its bytes, unless the
  action is on that item. It leaves at the collapse, which archives it (SPEC.md
  §3.1). `released` has these items.
- The `F` handle of a pinned file. A file pinned since the freeze has its bare
  path until the collapse.
- The generation's facts, which are described below.

The sidecar also has the pinned items with the handles the head shows
(`ephemeralItems`). With them, an item of the head can be pinned again after it was
unpinned, also after a restart.

The generation's facts (SPEC.md §10) are in the sidecar too. A sidecar from before a
fact existed, or one that cannot be read, gives the default: sleep on, which every
generation had before the setting existed.

## 14. One read of the live session

pi's `conversation.context()` loads and parses the whole session at every call. pi
uses its last read again only for its own runs, and does not export that. The
terminal views, the round hooks and a reopen all want the same view. So Carto keeps
the last view of each conversation and asks pi only whether something is newer.

The newest entry decides whether a kept view is current. pi never changes a
committed entry, and an edit applied now is an entry of its own. A new session has no
entry yet: then any entry is a newer one. pi still does all the deriving; nothing in
Carto's reader interprets an entry.

Reads take turns, so each one looks for entries after it was asked for. The view is
frozen, because every reader shares it: a change to it is then an error at that
place, and not a wrong row somewhere else.

`whenChanged` runs a refresh only when something it draws from differs from the last
refresh that succeeded. The values are compared one by one, by identity. They are
read before the refresh, so a change that lands during one is seen by the next call,
and a refresh that failed is tried again.
