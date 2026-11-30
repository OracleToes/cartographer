# SPEC.md

Carto is an agent for one person and one project.

It works in small, atomic steps, and it treats its own working context as an
explicit object it maintains: what the context holds can be written, pinned,
swept, rebuilt, and deleted for good.

It is lightweight, and what it shows the person is information rather than
chrome. What makes it different is that the context is maintained as a real
object rather than left to accumulate.

The Brain persists across restarts and collapses. The live context does not.

## 1. Scope

Carto has three defining properties:

1. **Context gardening.** A full suite of context engineering and surgery over
   the agent's own working context.
2. **Ephemeral context around a persistent Brain.** The working context is
   disposable; the Brain is what the agent brings forward.
3. **Scoped tasking.** The agent works in small, atomic steps.

The governing idea is that a model only needs what it needs to act now. Carto
curates the context to be exactly that, which is why it is short and why what is
in it carries so much weight.

**Permissive first, and the prompt is trusted.** Carto places no limit on the
agent that the person has not defined: no turn limit, no maximum length on a name
or an entry, no read limit on a file, and no defensive gate that exists because a
limit seemed prudent. A limit the person has not asked for slows the agent down
and teaches it to work around the tool instead of using it.

Where behaviour matters, the answer is the prompt, not a mechanism. The agent is
told what to do and trusted to do it. Anything that could go wrong is corrected by
saying so, not by building something that stops it.

The one exception is a capability the person turns off deliberately (§6.1). That
is not a limit on the agent; it is the person deciding what it has.

Where a bound is part of how a tool works, it is said so in that tool's own
description and nowhere else. This rule governs every place a limit could be
added later: it is not there unless the person put it there.

Carto is built on the `pi` packages and adds only what they do not provide
(§12).

## 2. The Brain

The Brain is the persistent record. It survives restarts and collapses, and a
live context can always be rebuilt from it alone — after a crash as well as at a
collapse, and a crash during a collapse cannot lose Brain state.

On initialization Carto creates `.brain/.gitignore` with a rule ignoring all
contents of `.brain`, including the ignore file itself, without changing the
project's `.gitignore`. Existing rules are preserved and the ignore-all rule is
appended when needed. A symlink or non-directory `.brain`, or a symlink or
non-file `.brain/.gitignore`, is refused rather than followed. Git ignore rules
do not remove files already tracked, and forced adds can bypass them.

It holds three kinds of record: **Atlas**, **Ledger**, and **Chat**.

### 2.1 Atlas

An Atlas node is a name and a text entry.

- A node may link to other nodes.
- A node may attach to any other reference in Carto.
- There are no typed edges, no source requirement, and no evidence
  requirement.
- Nothing requires a node to connect to anything. A node, or a whole
  sub-graph, may float free of the rest of the Atlas and of the project tree.

A file is not an Atlas node. A file appears in the Atlas only when a node is
attached to it. The project tree is where the Atlas may attach; it is not what
the Atlas contains.

The Atlas is not scored. Attention is a consequence of a small context, not a
value the system computes.

The Brain is the agent's attention, not its history. Atlas and Ledger tell it
what it is focused on and what it is working on, and it follows them rather than
re-deriving what it already decided. Nothing in the Brain is kept because it
happened; it is kept because it is still what the agent is acting on.

The Atlas tools do not validate connectivity.

What is in the Brain is what is in focus. The agent decides when a record has
stopped earning its place and deletes it, or moves it to a more permanent Atlas
entry. Nothing removes a record on the agent's behalf, and nothing scores it.

Atlas also holds the agent's loose task/plan graph: larger goals linked to
smaller steps down to atomic leaves, attached to the files they touch, with
leaves worked before stems and no forced order beyond that. As leaves finish,
the agent updates them in place, retires completed task nodes via `mark`, or
folds lasting understanding into permanent Atlas notes.

### 2.2 Ledger

The Ledger is the agent's lightweight active working state: current focus and
active leaf, open questions, what has been solved, and live progress through a
problem. Updating existing Atlas and Ledger handles in place as changes happen
keeps the Brain ready for a collapse at any moment — even mid-step — without
losing the agent's way or piling up bookkeeping records.

### 2.3 Chat

Chat is deliberate dialogue, recorded.

- **Agent Chat** is written through the `chat` tool, or via the required `message` field of `collapse`.
- **Person Chat** is the person's own message, recorded as it is sent.
- **System Chat** is written when a forced automatic collapse happens (context overflow, declined compaction, or recoverable length stop), so both the person and the rebuilt agent see why the context reset.

Chat is not plain model output. Reasoning, plain model text, and tool calls are
never Chat, and are never recorded as Chat.

A Chat record appears in the context exactly once, in exactly one place. It is
never duplicated and never displayed twice.

### 2.4 Ownership

The agent modifies everything in its Brain without approval. There is no
approval queue, no change-request record, and no state machine between the
agent and its own housekeeping.

The person can perform the same operations. Neither party needs the other's
consent to work on the Brain.

### 2.5 Deletion and length

Deleting a Brain record is one step and has no undo. A deleted record is not
archived and does not become an archive entry. Marking a record for archive is a
different action, and the two are never confused (§3.3).

The prompt asks the agent to size its own entries. Under §1 there is no schema
length limit to size them against.

## 3. Context

The context is what the model reads on a request. It has two layers: the **live
context** and the **archive**.

### 3.1 Ephemeral material

Most of what the agent works with is ephemeral: tool calls, reasoning, read
calls, other non-Chat model output, and the model transcript. None of it is
kept.

An ephemeral item survives only if it is pinned on the live context layer.
Otherwise it is swept to the archive at collapse, unless the person has chosen
to delete it at that collapse (§4.1).

Brain records are not ephemeral. They stay in the Brain until they are deleted,
or until they are marked for archive and a collapse moves them out (§4.1).

**Only Chat is a conversation.** Inside a generation the person's message is
already in the body, where it was said, and the agent's Chat reaches the model as
the `chat` tool's result; the head does not repeat either until a collapse ends
that body. Both are Chat records in the Brain, so they stay until someone deletes
them, and the collapse places them in the head (§3.2, §5.1): the conversation
goes on across a collapse, and the transcript and the Context view are two views
of the same records. New person messages carry their Chat identity in the live
entry, including when carried across an automatic collapse. Applying a Chat
record action now removes its corresponding live contribution as well as the
record; unrelated identical messages and sibling tool calls remain. Legacy
entries without an identity are matched only when there is one live occurrence
and one available record with that text; ambiguous lines remain separately
actionable as live contributions, without guessing which Brain record they are.
Chat is swept like every Brain record: only a delete or an
archive mark removes one, and an archived record moves out as the record, never
also as a swept line. A rebuild in the middle of a generation (an apply-now)
keeps to the Chat the head held at the freeze, and a message handed on as the new
generation's first turn is left out of that head; either way each record is read
once, and joins the head at the next collapse. The Context view lists a record
once: in the head when it is frozen there, and for the person's words said since,
as the live row, which marks the record.

### 3.2 Pins

A pin is a boolean on an entry, for the layer that entry is in. It is not an
entry, carries no reason, and has no bookkeeping beyond its author: the person
or the agent.

- An entry pinned on the live context layer never falls to the archive.
- An entry pinned on the archive layer is never deleted. It stays in the archive
  until it is unpinned or restored.

A pin only stops a sweep. So it exists only where something is swept:

- Ephemeral items and files, on the live context layer. An ephemeral item is
  swept by default and a pin is how it stays; a file is pin-only.
- Any item in the archive, a Brain record that was archived included, where the
  pin stops its grace running out.

**A Brain record (Atlas, Ledger, Chat) on the context layer has no pin.** The
Brain is not swept: a record leaves it only by a mark (§4.1). A pin on one would
hold nothing back, so there is no way to place one, for the person or the agent,
in any view. A Brain entry can be pinned once it is in the archive, in the archive
layer.

The person may pin or unpin any entry that can carry a pin. The agent may pin a
file or an ephemeral item and may unpin only its own pins; it may not remove a pin
the person placed. The agent has no handle on the archive, so it never pins
there.

A pin renders inline on the entry it marks. It is not a record of its own and
takes no place in the prefill's order.

The state block lists every pinned entry and its author.

### 3.3 The archive

The archive is Carto's own database under `.brain/`. It is the destination for
everything a collapse sweeps and for ephemeral entries the person archives
immediately (§4.1).

- It holds swept ephemeral items and Brain records marked for archive.
- It holds unpinned items for one collapse period. An item archived during a
  collapse or between collapses is deleted for good at the next collapse, unless
  it is pinned or restored.
- A pinned item in the archive remains until it is unpinned or restored.

Restoring puts an entry back where it came from, as its original type: a Brain
record returns to the Brain and so to the head, and an ephemeral item returns to
the live context. It does not also pin; a pin is a separate action either party
can take. A restored attachment that no longer resolves is marked stale.
For an ephemeral restore, the archive copy remains until Pi's placed entries
and active contributions match the restored item. Pi's request-ID retry alone
does not prove the content matches. The archive acknowledgement also compares
the exact item that was restored: an intervening edit, pin or mark change
preserves the newer copy rather than deleting it by ID. These checks do not lock
context or archive writers across the two stores; a conflict can leave both
copies for recovery.

Restoring is a person action, and the person's alone. The agent does not know
the archive exists. Anything swept is, to the agent, gone forever: it has no
handle for it, no way to address it, and no belief that it is retrievable. The
archive is invisible to the agent in every view, every listing, and every result
it can reach.

**The person reaches the archive by a toggle.** It swaps their view between the
context layer and the archive layer, and the person then works the UI as they
would anywhere else: pin, unpin, and restore from there. There is no separate
recovery screen and no mode of its own. The archive is the same UI over a
different layer, which is why a pin means the same thing on both (§3.2).
The person can filter the archive, navigate or click its items, and open the
complete stored item, including its original content and metadata. The list
shows a bounded page around the selection rather than drawing the entire
archive on every frame. `r` marks a restore, `!r` restores now, `d` marks a
delete and a second `d` deletes now; `u` withdraws a mark.

### 3.4 Deleted text is really gone

Deleting removes text from storage rather than masking it. The context keeps no
audit trail of earlier values.

This covers both kinds of removal: a sweep at collapse is a real deletion of the
previous context, and a delete is a real deletion of a Brain record.

The live context is built on a store that is append-only: an entry, once
committed, cannot be removed from it. A collapse therefore builds a new context
in a new store, with only what survives the collapse in it. The previous store
is deleted as a whole, so everything it held is gone rather than hidden. This is
what makes a real deletion possible at all; it is not an optimisation.

The head is written first in the new store, in its fixed order, byte for byte as
it stood before. Keeping it identical is what lets the provider's cached prefix
survive a collapse, so a collapse pays for the body and the tail and never for
the head again. Anything that would change a head byte between generations must
be paid for at the collapse instead.

**Nothing outside a collapse removes text.** A deletion is not carried out in
place, and no mechanism that hides an entry from the context is a substitute for
one. Hiding leaves the bytes where they were, and this section would then be
false. The only two ways text goes are a store deleted whole at a collapse, and a
delete applied at a collapse.

Inside a generation, text leaves the context by being swept into the archive,
which is a move, not a deletion. It is deleted for good when the archive drops
it.

## 4. Collapse

Collapse is the gardening operation. It is the only thing that rebuilds the
context, and either party may trigger it. It needs no approval.

A collapse:

1. ends the live context;
2. sweeps every unpinned ephemeral item not chosen for deletion, and every Brain
   record marked for archive, into the archive;
3. deletes ephemeral items chosen for deletion, every Brain record marked for
   delete, and every unpinned archive item past its grace period;
4. places every record the Brain holds into the new context's head (§5.1), in
   order, clustered by type, and returns every entry marked for restore to its
   place in the context;
5. places pinned ephemera and pinned files into the head, after Chat.

Brain records not marked for archive are never moved. No Brain record is deleted
by a collapse; only a delete deletes.

The system prompt carries one standing line: the context may collapse at any time,
and a collapse rebuilds the agent's context from the Brain.

A collapse rebuilds the context, and everything unrecorded is gone.

A collapse must not lose live content because it was interrupted. Before creating
its new generation, it records the intended handoff; the handoff becomes committed
in the same transaction as the Brain and archive changes. Recovery keeps the old
store if that transaction did not commit, and keeps the new generation if it did.
When missing or ambiguous files prevent a safe decision, recovery preserves the
stores and reports the problem instead of guessing which one to delete. Before
removing an uncommitted destination, recovery also refuses one with observed
SQLite schema objects, nonzero application or user version, or SQLite sidecars;
it preserves the journal and both generations. A committed recovery also
preserves the journal and remaining generation files when the source database
is missing but SQLite sidecars remain, or when a source rollback journal is
present. Startup discovers orphaned SQLite sidecars even without projections
and refuses to remove or bypass them. A dangling SQLite path is not treated as absent.
These checks do not fence writers, prove an apparently empty destination is unused,
or recover content already removed.

**The agent collapses when it is appropriate**, and what makes it appropriate is
that it has finished a piece of work and put what it needs into its Brain. A
short run ends that way: the work is done, the Brain is current, and a collapse
carries the result forward cleanly.

A long piece of work collapses *before* it starts. If a problem needs a lot known
about the project, the agent pins what it needs to know, arranges its context so
nothing in it is a distraction, collapses, and then begins — so it works inside a
context built for the problem rather than one it accumulated on the way there.

Either side may collapse at any moment. At an estimated 75% context fill by
default (adjustable in config), the state block warns the agent to prepare the
Brain and collapse before it runs out of room. The percentage is an estimate,
not a guarantee of available output.

**The agent keeps itself small, and nobody un-sticks it.** The agent is long
running, so a collapse it asks for, or one the model's limits force, is carried
out and the agent goes on by itself: the context is rebuilt from the Brain and
the new generation starts on a state block, with no message from the person.
This holds for every host and for a run that nothing of the person's started,
such as a timed rest waking.

- **The warning.** At an estimated fill reaching the configured collapse warning
  percentage (default 75%) of a known window the state block says
  `[COLLAPSE NEEDED]` on every request until the context is rebuilt: write what
  you need to continue to the Brain, mark what is obsolete, then collapse. An
  unknown window is reported as unknown; no percentage is invented.
- **Limits are the other trigger.** Carto uses the signals pi already provides
  and adds no threshold of its own. A recognised provider overflow error, and a
  `length` stop that pi's own check calls recoverable — the response ended below
  the output limit that was intended, so the cause may be the context — ask for
  one collapse. A `length` stop is not proof the context is full; a response that
  ended at the intended limit is an ordinary stop and continues as any answer.
- **Bounded.** A generation that was itself rebuilt automatically and then asks
  to collapse again having done no work, or having started already at the warning
  fill, is not collapsed a third time. The host says plainly that the rebuild got
  nowhere (the head may be too large for the window) and waits for the person.
- **Nothing the person said is lost.** Messages queued when the collapse runs,
  and a message whose run the model's limit killed before it was answered, are
  carried into the new generation and are what it starts on. A message sent while
  the rebuild is under way waits for the new session. A paused agent is not
  restarted, but the person's own messages are still delivered.
- **Collapse communication.** When the agent calls `collapse`, it passes a required `message` recorded into Chat so the person and the rebuilt agent know why it collapsed and what comes next. When a forced automatic collapse happens (overflow, declined compaction, or recoverable length limit), Carto records a System Chat notice before freezing the new head so both sides see that an automatic collapse occurred.
- **The cost is accepted.** A collapse forced by a limit loses whatever the agent
  had not written to the Brain. Nothing removes unmarked Brain records.

### 4.1 Archive, restore, and delete are marks

Archive, restore, and delete are three separate actions, and each is a mark by
default. Marking applies the action at the next collapse, and the mark can be
changed or withdrawn until then.

- **Marked for archive** leaves the entry in the context for now. It is not in
  the head, not pinned, and it does not stay. The next collapse sweeps it.
- **Marked for delete** leaves the entry visible for now and removes it at the
  next collapse.
- **Marked for restore**, for an entry in the archive, leaves it in the archive
  for now and returns it to the context at the next collapse.

For ephemeral content in Context, sweeping to the archive is already the default.
The person's `d` instead chooses deletion at the next collapse and shows that
choice on the entry; it does not sweep the entry to the archive. `!d` removes it
from the model's view immediately; its bytes remain in the append-only live store
until that store is removed at collapse. The first `a` highlights the ephemeral
entry in red to confirm the action; the second `a` archives it immediately.
The highlight is a confirmation, not an archive mark waiting for collapse.

The person and the agent can both create, edit, delete, reorder, and mark records
of every type the Brain knows, from the workspace as much as from a tool. A record
the person made is a record of its type, in every respect: the agent does not know
the difference, and does not know the person made, deleted, or moved anything. To
the agent, the Brain is simply itself.

Each action can also be **applied now**. Applying an action now changes the
context immediately, which forces a rebuild at that point: the prefill runs
again from the changed entry through the tail. The head is untouched, so
applying an action now costs the body and the tail, never the head. A Brain
record is in the head, so applying an action on one now rebuilds the head from
that entry: the bytes before it are untouched, and the rest is paid for again.

Marks are visible in the state block. A mark also carries its author, and only
the person may withdraw a mark the agent placed.

A deletion happens for real only at a collapse. Applying a delete now removes
the entry from the context, but the store it was committed to still holds it
(§3.4), so the text is gone from the model's view before it is gone from disk.

**Archiving a Brain record moves it out of the Brain.** The record is not
duplicated and does not stay behind carrying a mark: it is a Brain record while
it is in the Brain and an archived record while it is in the archive. The Brain
holds no archived state, and a record kind has no field to hold one. When it is
restored it is a Brain record again, of its original type.

That is what makes the archive a destination rather than a flag. It also keeps
the Brain's promise intact: everything in it is live, and a live context can be
rebuilt from the Brain alone (§2) without any of it being hidden from the rebuild
by a mark.

## 5. The prefill

The prefill is what the model reads. It has three regions, in this order:
**head**, **body**, **tail**.

### 5.1 Head

The head is fixed, clustered by type, and in one order:

```text
system prompt → tool definitions and schemas → atlas entries → ledger entries
→ chat entries → pinned files → pinned ephemera
```

Every position is stable. The head appears in this order on every request and
does not change between collapses. Its composition changes only when the Brain
changes, never because of new activity.

**Pinned files and pinned ephemera stand for their source, not for a copy of a
read.** A pinned file is the file at the moment of collapse: it is read again and
placed in the head as the file now stands, so the head holds the file, not a
quotation of it and not a stale snapshot. Pinned ephemera is held the same way,
each item under its own handle. This is why the head stays byte-stable across a
collapse while the files it carries change (§5.5).

### 5.2 Body

Everything outside the head is the body, and the body has no ordering scheme. It
is the live context in the order it actually occurred, one entry at a time:

- regular ephemera (tool calls, reasoning, read calls, plain model text),
- Brain records written since the last collapse,
- new Chat,
- tool results,
- the person's messages.

A Brain record written since the last collapse appears here, at the point it was
written, as `E`. It reaches the head at the next collapse, not before (§5.6).

Body entries are never gathered into clusters, never sorted by kind, and never
listed by type. They appear where they actually are.

### 5.3 Tail: the state block

The last thing in the prefill is the **state block**. It is the agent's
dashboard about its Brain and the project, and it reports:

- **Context fullness** — the server's input and output count for the last
  response, plus estimated tool work added since. When the window is known,
  report estimated percentage and warn `[COLLAPSE NEEDED]` at the configured
  collapse warning percentage (default 75%); when it is unknown, do not invent
  a percentage.
- **Space breakdown** — by Brain part (Ledger, Atlas, Chat), separately from
  tool work and from the stable system and tool prompts.
- **Session-observed writes** — selected agent tool writes held in memory, named
  by handle where possible. This is not an exhaustive history: it resets on
  collapse or reopening, and does not capture every person action or file change.
- **Stale entries** — live mtime-based indicators for Atlas file attachments,
  file pins relative to the frozen head, and pinned read results relative to
  their read time (§5.5). Newer or inaccessible files are signals, not proof of
  a content change. Guidance distinguishes reading from refreshing the head;
  file pins in the live Brain need not yet be in the frozen head.
- **Persistent jobs** — when persistent piped processes exist, one compact
  status line per `J` handle (label, running/exited status, unread line count,
  quiet/active indicator); never scrollback buffers, and omitted when none exist.
- **The project tree** — as described in §6.3.
- **Pinned entries** — every pinned entry, with its author.
- **Marks** — every entry carrying a mark, with its action and its author (§4.1).
- **The mode** — `[READ ONLY MODE]` or `[EDIT MODE]` (§6.1).
- **Vision** — whether image input is enabled for the active model, or unknown
  when its model is unavailable. This is configuration, not a guarantee that
  the server/model is actually capable.
- **Condition-based guidance** — near the relevant facts, suggest inspecting
  drift or unread job output when appropriate. Report Pi's `isError` results
  from the latest completed visible tool round, matching call IDs and naming a
  result handle only when it can be matched reliably. A failure is an
  observation, not a claim about task failure or whether it is resolved. No
  count-based Brain scoring, shell-command guessing, or static flow checklist.
  Conditions remain visible while true; rendering and previews consume nothing.

The block is identified by shape, not by announcement. It uses the same
delimiters every time, and the system prompt describes that shape once. Nothing
in it says that it is not the person's text. It is tagged so it is never mistaken
for Chat and never becomes a Chat record.

### 5.4 Handles

Everything the agent sees carries a short, type-prefixed, generation-local
handle. Everything, without exception: the system prompt, the tool schemas, each
Brain record, each Chat record, each tool call, each piece of reasoning, each tool
result, each `bash` result, each file in the project, each ephemeral item, and the
state block itself. There is no item in the context that has no handle.

Handles are what the tools address. A tool names its target by handle; an agent
that wants to pin a tool call, a piece of its own reasoning, or a file does so by
handle. The handles are also why the context can be talked about at all: a handle
is how one item refers to another.

**Files are handled by the tree.** The project tree gives a handle to every file
and directory on its current page. Ancestors repeated only for context have no handle. A file's handle comes from the tree, not from a separate
inventory, so a file the tree does not show has no handle — which is why the tree
is rendered for a whole project and not only for what the agent happens to
mention.

- Brain handles are stable within a live generation and are rebuilt at collapse.
  Tree file and directory handles refer to the displayed page and request; they
  can change when the tree anchor, page, or contents change.
- The agent never sees a database key or a storage-level identifier.
- A tool parameter that names an item takes a handle. An unknown handle is an
  explicit error.
- **A path is a fallback, not an alternative.** `read` and `edit` take a handle
  first and a file path second, and `create` takes a path because the file does
  not exist yet and has no handle to give. A resolved path is the same file its
  handle names.

Every durable ID line carries an ISO 8601 UTC timestamp, so the agent can see
when something changed.

**The prefixes.**

| Prefix | Names |
| --- | --- |
| `A` | Atlas node |
| `L` | Ledger entry |
| `C` | Chat record |
| `T` | the project tree |
| `F` | a file |
| `D` | a directory |
| `H` | the system prompt |
| `Y` | a tool's definition and schema |
| `B` | the state block |
| `P` | a pin, named by the handle of the entry it marks |
| `X` | an ephemeral item, pinned or not |
| `R` | the result of a tool call |
| `S` | the result of `bash` |
| `J` | a persistent piped process (`proc`) |
| `E` | a Brain entry written since the last collapse, seen in the body |
| `U` | the person's message |

A file has one handle and one letter whether the tree is rendering it, a pinned
copy is sitting in the head, or a tool is being pointed at it. Pinning a file does
not give it a second name.

`S` is a subdivision of `R`: a `bash` result is a tool result, and the shell
deserves its own letter because it is quoted and discussed far more than it is
cited.

**`X`, `U`, `R`, and `S` are numbered in prompt order, and the transcript and
the Context view use one numbering.** A Brain record's handle is the Brain's, and
survives a collapse with the record. An ephemeral item has no record to hold one,
so its number comes from where it sits: `X3` is the third ephemeral item in the
prompt in both views, because a handle is only useful if it names the same thing
wherever the person reads it.

The state block lists live ephemeral items by handle and type only, without
repeating their content, so the agent can select an item without rewriting the
cached prompt body. Pinned items already in the frozen head keep their `X`
handles; live `X` numbering starts after those handles.

A tool row in the transcript is one row — the call's arguments and its result —
so it wears the result's handle, `R` or `S`, which is the text a person quotes
and the item a pin holds (§5.5). The call keeps its own `X` handle in the Context
view, where both are drawn.

### 5.5 Read results and staleness

A `read` produces a tool result in the body, and that result carries a handle
like any other.

Pinning it pins the result, not the file. From then on the context holds the text
the agent actually read, attributable and citable, rather than a live view of a
path.

**A pinned read result goes stale when its file changes.** The state block says
so, by handle, from the moment the change is seen.

**An Atlas node attached to a file goes stale the same way.** When a file under
an attachment changes, the node is reported stale in the state block and is
written back as stale at the next collapse, stored on the entry like a pin.
Staleness is a gentle signal: it blocks nothing, deletes nothing, and asks for
nothing. Its whole effect is that the agent is told its note about that file may
no longer be true.

**At collapse, a pinned read result is made true.** The file is read again, and
the result becomes what the file now holds. This is what a pin means here: the
agent keeps its view of that file from being silently out of date, and pays for
it in a fresh read at every collapse rather than in a stale quotation.


### 5.6 Freeze

The prefill is built at collapse and is frozen until the next one. It is never
patched in between.

A Brain write between collapses does not enter the head. It exists as the write
tool's own result in the body, and as a pending line in the state block.

The freeze binds the projection, and only the projection. Two exemptions:

- **Applying an action now** (§4.1) rebuilds the prefill from the changed entry
  through the tail. That is a rebuild, not a patch, and the head is untouched.
- **The tail is always current.** The state block changes on every request by
  design; that is not a break in the freeze.

The prohibition that does hold without exception: the frozen region is never
edited in place. No entry already in the context is rewritten, masked, omitted,
or replaced by an overlay. Anything that would have to change there is done at
the next collapse or by an apply-now rebuild.

### 5.7 The state block is the continuation

There is no separate nudge and no "you are not done" message. A run ends when a
reply carries no tool call. To continue the agent's work, the state block is
delivered as the next turn, and the agent reads the current state and acts.

- The block arrives as a user-role message. A system message cannot start a turn.
- The block is rendered fresh at the tail of every request and is removed after
  use. Because the model never sees prior blocks, it never accumulates and
  every request sees the tail fresh at its attention peak.
- It guides rather than coerces: condition-triggered guidance reflects
  observed live state without blocking tool calls or imposing rigid phases (§1).
  Available actions are capability-aware; future task roles must supply their
  own context and warning lifecycle rather than inherit direct Carto's collapse.

## 6. Project files

File scope is a person-controlled, per-project setting. **Strict** is the default:
`read`, `edit`, `create`, and the other path tools stay inside the selected
project root, including resolved symlink targets. **Relaxed** allows `read` and
`edit` to access paths outside it; `create` and other path tools remain scoped.
The `.brain` wall still applies in either scope, including through symlinks.
A file pin names an entry in the project tree, and may follow a symlink to a
file outside the project in either mode. It checks that the target is a readable
regular file when placed and reads it again into each new head. The `.brain`
wall still applies to its target. A missing, inaccessible or forbidden target is
retained as a stale pin. A symlinked project root is treated as the same project
as its real directory. The scope mode still controls the agent's file tools.
The workspace palette toggles scope; headless `/mode strict` and `/mode relaxed`
do the same. The state block reports the current scope to the agent. This is not
a shell sandbox: `bash` remains trusted.

The agent's ideal edit is small, atomic, and scoped: one function, one value
changed, one chunk removed, one small file added, or the minimum scaffolding that
makes the next step possible. It does not need to remember how a change was made;
it needs the report it wrote and the current state of the project.

Atomic here is an intention (§7). Nothing refuses a large change, and nothing
counts lines. What keeps changes small is the prompt and the agent's willingness
to stop. That is deliberate: a mechanism that refused large changes would be the
prompt not being trusted (§1).

### Image reads

Pi's `read` accepts image files by path or tree handle, using the same scope and
`.brain` wall as text reads. Image input is enabled per llama-swap model by
listing its exact model ID (not `llama-swap/` prefix) in `visionModels` in
`~/.carto/config.json`, for example `"visionModels": ["my-vision-model"]`.
Models not listed are treated as text-only; this is not proof they lack vision.
The person is responsible for selecting a vision-capable model and configuring
its server correctly. Model switches, catalog refreshes, and restarts preserve
this mapping. The state block reports the current model's enabled/disabled
status. A text-only model gets a clear error rather than a fake image reading.

Pi handles PNG, JPEG, GIF and WebP up to its default dimension and encoded-byte
limits; no image processor is configured, so images above those limits are
refused rather than resized. An image consumes model-dependent context and the
reported estimate is approximate. Image results live in Pi's current context;
the Context and transcript views label them without rendering their bytes.
The sweep archives the original image result and its paired call, subject to
normal archive grace. Image files and image results cannot be pinned into the
text-only frozen head. If an existing pinned text file becomes an image, it is
not decoded as text into a future head.

### Wiping a project session

The person may permanently wipe all Carto state for this project using the
workspace palette or `/wipe`, or `/wipe` in headless mode. The workspace asks
them to type `WIPE`; headless asks for `/wipe confirm` as the next nonempty
line. Cancelling or an unarmed confirmation does nothing. The warning names
`.brain`, the scope of deletion, and asks the person to close older Carto
instances on the same project first. Updated CLI processes hold a cooperative
SQLite project lock before opening the Brain and throughout the session and wipe.
A competing updated CLI or cooperating wipe is refused. The live run, jobs,
generation store and Brain are closed before the host removes project data,
including the Brain, archive, all generations and project settings. The `.brain`
directory and data-free lock inode and its SQLite sidecars remain so another
process cannot acquire a replacement lock during wipe; its ignore file is
recreated. The lock is released on process exit, including a crash. Carto stays
open and starts a fresh session with default project modes. No old conversation,
archive, queued input, job or transient UI state is carried across. Project files
and global configuration outside `.brain` are not touched. A symlink or
non-directory `.brain` and unsafe lock paths are refused, and failures are
reported rather than reported as success. The lock only coordinates updated
CLI processes and cooperating wipe callers: old versions, direct runtime API
users, nonparticipating filesystem writers and path replacement remain outside
its guarantee. It does not authorize multi-conversation source deletion.
Deletion is not a guarantee of secure erasure from backups or storage media.

### Orchestration foundation

Direct execution remains Carto's only available execution mode until the
orchestration runtime is implemented. Project settings reserve a separate
`executionMode` value, `direct` or `orchestration`; older settings without it
mean `direct`. The value is project-local and survives restart and collapse,
independent of read-only and file-scope settings. A `/wipe` removes these
settings with the rest of `.brain`.

There is not yet a person-facing control to select orchestration. If settings
already request `orchestration`, Carto refuses to open the session with a clear
error that identifies the unfinished safe return and specification parsing,
rather than silently running in direct mode or claiming orchestration is
active. This storage foundation does not implement delegation, capture, a project
specification format, or the rest of regenerative coding. The person selected
the Python ***plain reference parser as the preferred direction, conditional on
remaining safety and feasibility checks. If adopted, orchestration requires
Python 3.11+ and fails closed when the parser is unavailable; direct mode does not
require it. This choice does not transition this specification or enable
orchestration.

A dormant handoff-record foundation uses a Pi Durable conversation document in
the main generation's store. It can record one prepared task, its transition to
running, and its return as either a delegate-authored report, a person-ended
reason (which may be blank), or a failure with no report. A second task or an
invalid transition is refused without replacing the recorded task. Once a
returned handoff has been admitted to main and answered, a checked
acknowledgement can clear the active slot for another task; an unacknowledged or
unanswered return stays recorded.

A returned handoff crosses a full collapse: its exact source document is copied
into a temporary Brain transfer record in the same transaction as the collapse
sweep, verified against the source before deletion, then restored to the new
main conversation before the transfer is acknowledged. Until conversation-aware
sweep and recovery are implemented, any source with an additional Pi conversation
refuses ordinary collapse, even without a delegation record; committed recovery
also refuses to delete such a source from an older sweep. A live-session preflight
refuses before interrupting it, and collapse checks again after closing it. The
source and any journal remain available for recovery. The refusal reports that
protection against older Carto versions and unrelated source writers has not
been established. The person requires source
protection against older Carto versions and unrelated writers, not only updated
cooperating CLI processes. Keep this guard until that protection is established;
if it cannot be established, preserve the source and report the block. The lease
and digests alone do not establish it. The final guard requires stopped source
writers and does not repair a source already deleted by an older version. A dormant
capture helper can obtain each non-forked conversation's active entries and
edited contributions from Pi's own context view, checking conversation bounds
before and after the reads. It retains conversation and entry identities and
refuses forks instead of guessing how to archive shared history. A separate
dormant conversion prepares Carto archive items from those views using the
existing part identities and per-conversation tool-call pairing, attaching
versioned source generation, conversation and entry provenance to each
prospective archive item. Existing archive storage and editing retain that
provenance if a prepared item is written. Legacy items have no provenance;
a restore to main refuses a child source or malformed provenance, leaving it
in the archive. A dormant child-restore helper can place a committed pending
child item in a separate ownerless passive Pi conversation, mapped durably by
source generation and conversation. It reuses Pi request IDs and checks actual
entries, active contributions, the mapping and the exact archive snapshot before
acknowledging; retries after interrupted acknowledgement reuse the destination.
Restoring a conversation-aware item also stores its original archive metadata,
including source entry data and any remapped tool-call ID, in the Pi entry; a
retry whose old placement omitted that metadata is refused instead of deleting
the only remaining copy. The model payload stays in the Pi messages. It does
not resume the original delegate, seal writers, or run automatically on
startup. A composed destination helper places pending main and child restores
before staging checkpoint inputs and admitting the return; unresolved restores
block admission, and restores appearing after staging block rather than being
inserted out of order. It compares the archive snapshot at acknowledgement and
requires the host to seal writers and install the barrier. The multi-conversation
collapse guard still applies to destinations, and legacy items cannot be
distinguished from rows whose provenance was lost. The conversion rejects
ambiguous calls, unsupported multi-message contributions and active parts the
archive splitter cannot represent, including blank or opaque redacted thinking;
it does not silently drop them. When splitting an assistant message into
restorable parts, its original stop reason is retained in source metadata even
though each model-facing part uses a suitable normalized stop reason. Image-only user
inputs are prepared as a single person-message item with an `[image]` display
label and their complete Pi message retained for restoration. The archive editor
shows their actual text, not that display label. Checkpoint reconciliation keeps
an active image-only input for replay rather than also sweeping it. Direct sweep
is unchanged. A dormant preparation step excludes a main person contribution only
when its explicit, unique Chat identity and text match one Brain Chat record
and the contribution contains no non-text parts. It retains child input,
attachments and ambiguous or legacy text matches; it also recognizes a proven
latest Carto Chat edit on a legacy entry. Unlike the direct sweep, return
preparation includes Chat tool calls from each conversation. It identifies a
main call as a duplicate only when its call ID and text match a unique agent
Chat record and the call has no extra arguments or metadata. Child calls,
nonmatching or richer calls, and tool results remain; candidate duplicates
retain their full parts for later mark reconciliation. A dormant mark planner
classifies those parts using the Brain's existing collapse deletion writes:
deletion wins over pins and Chat duplicates. It refuses to carry child pins into
main or trust unknown pins; older main pins require identities verified against
the source head, and current main pins must match their captured kind and text
and cannot discard images. This is not a commit. End-to-end checkpoint
reconciliation, pin refresh and child-restore routing remain unfinished. A dormant source-head
capture reads both projection files, compares the markdown to Pi's replayed
main `carto-context` section, checks sidecar pin rows against the rendered
pinned section, and returns a digest of both files. A prospective planner can
consume these captured Chat IDs and pin items, but the visible markdown does
not authenticate their hidden IDs or read-call metadata. The digest detects
later byte changes; it is not a lock or proof of original authenticity. The
host must independently establish that provenance, seal all writers and
recheck the files before any eventual commit. Missing, malformed or inconsistent
heads block the prospective plan. Prospective pin refresh also compares every
retained frozen item's kind, text, creation time and entity metadata with the
Brain, while allowing its pin author to change. A frozen item that has been
unpinned is still visible in the head but is absent from the Pi body; until it
can be safely archived, the planner refuses it rather than silently losing it.
An explicit deletion still wins. This check does not authenticate the sidecar
or change direct collapse. A dormant record planner now reuses ordinary
collapse's Brain mark writes and archive restore logic to prepare archived or
deleted records and a prospective Brain. It rejects conflicting archive IDs and
record restores rather than overwriting existing data, and separately reports
ephemeral restores that still need destinations. Input inspection rescans the
complete Pi conversation set in its transaction and refuses a captured view
that omits any conversation or was captured before another appeared. This is not
a lock or proof of the supplied contributions. The composed prospective plan
also prepares ordinary Atlas freshness writes before record marks and renders
the next head with the ordinary projection, excluding checkpointed Chat IDs.
For a delegate-authored report it prepares the report's exact required main
message as one agent Chat record in the same prospective sweep writes, with an
identity derived from source generation and handoff. A missing-report failure
instead prepares a system Chat notice containing the quoted recorded failure
detail, asking main to inspect partial work and determine a safe continuation.
It does not invent a report or findings; a person-ended return invents no
message. Conflicting Brain or archived Chat identities block rather than being
overwritten. The Brain collapse transaction can optionally bind this report or
notice to the transferred handoff: it checks the source, message, identity,
existing records and exactly one matching write, and commits the Chat, transfer
and journal together. Recovery refuses cleanup if that committed Chat changed
or disappeared, and a bound transfer without the required Chat is invalid. This
opt-in binding is not a proof of a complete sweep, source authenticity or
permission to delete a multi-conversation source; it is not yet used by an
orchestration host. End-to-end delivery remains unfinished. The plan uses
the original Brain as the expected commit snapshot and does not write freshness separately. These filesystem reads are not atomic or locked; archived
Atlas restores retain ordinary collapse's existing freshness ordering. The plan
neither advances archive grace nor commits; writer sealing, child restore and
journal integration remain unfinished. A dormant source write-fence uses Chord's
SQLite `BEGIN IMMEDIATE` transaction to exclude other SQLite writers while it
checks the named source fingerprint and runs an inspection callback. It refuses
changed files or a mismatched fingerprint and releases the lock on failure.
It does not seal the filesystem, Brain or scheduler, protect against path ABA,
stop future admissions, or authorize an irreversible transition or source
removal. A dormant capture wrapper obtains this
plan between logical Pi-store fingerprints, compares the Pi handoff, checkpoint
and barrier with their stored revisions, and rechecks the projection and Brain
snapshots. Its final recheck uses the source write-fence, which is released before
returning the plan and does not protect a later commit. The capture also returns
a digest over the source seal, source-head digest, stored handoff and input
checkpoint, expected Brain and archive, planned writes and incoming items,
destination projection, and capture time. An optional Brain sweep binding
recomputes that digest from the actual transaction inputs and checks that the
destination bytes match the captured projection. It commits the binding and
destination receipt atomically with the sweep; recovery refuses conflicting
receipts or changed destination bytes. This digest detects a mismatched plan; it
is not a signature, a source-authentication mechanism or a writer lease, and an
untrusted caller can recompute it. A dormant assembler converts the captured
plan into the existing Brain collapse change and exact destination snapshot
bytes, rejecting a changed plan and detaching its data. It does not reserve or
commit a journal, write files, seal writers or authorize cleanup. The captured plan also binds exact unanswered
Pi submission records, including terminal writes and continues and their reason
and detail. Pi may already have discarded a withdrawn write's payload; this
inventory does not reconstruct it. The Brain now retains nonempty inventories
as separate pending operational evidence in the same transaction as the sweep,
independent of the temporary handoff transfer and archive grace. Recovery and
transfer acknowledgement refuse missing or changed evidence; it survives
acknowledgement, later collapses and reopening. Collapse reservation and commit
refuse to reuse a generation named by pending evidence as either source or
destination. Recovery also refuses to invoke cleanup when its discarded
source or destination has pending evidence, including for an older journal
without a matching transfer. Startup generation reconciliation holds the Brain
write transaction, checks for a newly reserved journal and refuses to select or
remove any discovered generation named by pending evidence, including an
orphaned projection. This does not lock filesystem writers or other processes
that do not use the Brain transaction. The person can run
`carto --inspect-delegate-evidence --root <project>` to print validated evidence
as JSON using a read-only Brain connection, without starting a session, running
recovery or requiring model configuration. The output can contain private
information and does not reconstruct missing payloads. Inspection does not
resolve the evidence or authorize cleanup; there is not yet a person-facing
resolution or deletion flow. Because the source may contain additional
recoverable payload, recovery still must not remove it while the inventory is
nonempty. Experimental committed transfers without matching evidence
fail closed. The guard remains unconditional and the host does not yet use this binding. It also requires a source-local receipt matching both projection
files, checked through the Harness and the named SQLite store. A new direct
session records this receipt from the projection its creator rendered, not by
trusting a later file read. An ordinary collapse commits the creator's
projection-byte digest in the Brain with the sweep; opening its destination
installs a Pi receipt only when the bytes still match. Missing receipts, changed
bytes and legacy or rewritten snapshots block prospective return capture; they
are not silently attested on reopen. A receipt depends on a trusted creator and
sealed writers, and does not protect against copied stores, forgery or path
replacement. Direct collapse behavior and the multi-conversation guard are
unchanged. Before taking the source fingerprint, the wrapper writes a fresh challenge to
a source-local Pi document and checks the same challenge in the named SQLite
store. An unrelated Harness is refused; once written, the challenge remains in
whichever Harness received it even if capture fails. This is not proof against a copied
or replaced store, a later path swap, or a relay. The host must still ensure the
backing-store relationship and seal writers. The wrapper returns the snapshots
for later commit; Pi inspection rejects unfinished source tasks or submissions,
including background tasks and queued writes, before and after capture. The
wrapper also reuses Pi's unanswered-submission scan to check the existing
checkpoint for main and the owned child; an uncheckpointed unanswered input or
a failed scan blocks capture. It also scans every other captured conversation
and refuses any unanswered input there, without assuming its content was saved
or that it was the delegate's initial instruction. Before and after the scan,
Pi's Storage document
API must return the same fresh capture challenge and document identity as the
named source; an accidentally unrelated scan storage is refused. For each
conversation, the unanswered input records returned by Pi's scan must also match
the named SQLite source's submission records, including reasons and details;
inconsistent row identities or a missing, extra or changed scanned input block
capture. This is a read-only point-in-time comparison, not a lock. The caller
must still supply the Harness's actual storage: copies, replacement, relays or
path swaps can defeat source identity checks, and a scan cannot reconstruct
withdrawn content. The capture now inventories unanswered context writes and
continues as well as inputs, checks those records against the named source, and
binds them to the sweep transfer and separate pending Brain evidence; handling
them in Pi, person-facing resolution and potentially lost write payloads
remain unresolved. These
point-in-time scan and inspection checks do not stop scheduling or establish a
lock. The head receipt depends on the creator and writer-sealing assumptions
above; project-file observations and ABA changes remain unprotected. A caller may also
commit the captured projection digest with the source seal in the transfer and
Brain journal. Committed recovery checks both projection files against that
digest while the source store remains; missing or changed files preserve the
source, destination and journal. It cannot check files already removed by a
previous cleanup, prove their original authenticity or prevent later writes.
The multi-conversation guard remains in force, and the orchestration host does
not yet use this optional receipt. The return path
does not use or persist these prepared items, detect every kind of concurrent
write, or replace the guard: its caller must seal all writers throughout capture
and subsequent handling. Restart retries this
placement without replacing a conflicting document. An empty acknowledged
handoff needs no transfer. A returned handoff with unknown or missing fields
at the record, handoff, input, result or report level is unsupported: collapse
and transfer refuse it rather than dropping data during placement. An
unfinished, retired, ambiguous or unsupported handoff prevents collapse; its
source is preserved. These checks assume
the existing collapse lifecycle: the caller has
stopped writers to the generation; they are not a cross-process writer lock.
A separate, dormant transaction helper can attach a prepared handoff to a
new task-owned Pi conversation, setting an explicit model, working directory
and focused instructions, with no extensions or tools unless explicitly selected. Creation,
configuration and the transition to running commit together. A retry by the
same owning task reuses the recorded child, including after that child has
reported; mismatched ownership or ambiguous children are refused. A separate
report tool can commit a structured delegate-authored report directly to the
owning handoff and end the child's run. Replaying the identical report is
idempotent; a conflicting or person-ended handoff is not overwritten. The
child receives only explicitly selected extensions and tools. A dormant return
admission helper uses Pi's transactional input and request-ID deduplication to
put a clearly attributed return into main's context. It retains the handoff
until the corresponding input is answered; a retry reuses that input and an
unanswered input cannot clear the handoff. Pi deduplicates a request by ID and
type without comparing content, so an unmarked existing request blocks a new
admission. A marked retry and acknowledgement verify its indexed submission,
original Pi entry, return text and provenance instead of trusting the ID alone.
This does not prove the model received an unmodified return: the host must seal
context writers and control request hooks. The caller is responsible for the
required preceding collapse and for handling unanswered inputs. These
foundations do not yet drive delegation or return presentation in the product
and are not exposed as an orchestration feature. They do not imply isolation
from external side effects or recovery of them.

A dormant delegation tool composes these pieces using Pi's task ownership and
request-ID replay: it prepares one handoff, creates or reuses its child, submits
the focused request once, and records a missing-report failure if the child
finishes without reporting. If Pi settles the delegate input unanswered, that
failure retains Pi's reason and any provided detail, including a provider's
context-overflow error, rather than replacing it with a fabricated report. This
does not itself enforce a near-limit report or detect every overflow. A separate
dormant context-limit extension can estimate a child's request using Pi's token
estimator and a host-supplied model window and reserve. At the threshold it
commits a handoff, generation-task and request-cutoff marker before asking the
model to report. Retries of that request receive the same guidance; a later
request is held until the host aborts it. A tool hook blocks new non-report
calls after the marker. The estimate is approximate, a large result can already
overshoot, and the model may not report. Pi can replay a tool with an already
recorded intent without rerunning the hook, so this is not a universal tool
execution guard. If the child settles without a report after the marker, the
dormant delegation tool checks its handoff, owner, generation and cutoff entry
before identifying the estimated reporting threshold in the failure; it still
retains Pi's unanswered reason and detail when present. An inconsistent marker
is not used to invent a result. A dormant system-stop path can record a distinct
context-limit ending intent for a verified later request, checkpoint main and
child inputs, scan for earlier unanswered main and child inputs, and only then abort the
child and record a missing-report failure. Recovery handles that intent before
scheduling resumes, retaining the checkpoint; a person's explicit end takes
precedence and keeps person provenance. A failed checkpoint or scan preserves
the intent and does not abort. The host must supply the actual storage, seal
input admission, invoke this path only for its held-request notification, and
handle return collapse and replay. The transaction cannot itself prove the hook
is still holding the request or lock external writers. The host must select and retain the extension, ensure no other
hook removes its guidance, supply the correct model/window/reserve, stop and
reconcile held or recovered work, and preserve person inputs. It is not wired
into orchestration and does not guarantee a report or safe return. Both delegation and delegate report require a
sole model-issued tool call in their round, checked against Pi's durable task
and assistant entry before making the handoff. Mixed or nested calls cannot
start delegation or commit a report. Other calls in a rejected mixed round
retain their normal semantics. The initial delegate input is admitted in a Pi
transaction that checks the same running handoff and its task-owned child; if
the handoff has already returned, no new child input is admitted. A receipt
binding the owner, handoff and Pi submission is committed with the first input;
replays reuse that identity. An existing request ID without its matching receipt
blocks rather than being mistaken for the instruction. Input checkpoint and
unanswered scans exempt only that verified child submission, not a matching
request ID alone. Old or conflicting source data without the receipt is preserved
for recovery. This admission check does not itself stop a child whose
input was already admitted. The report extension also installs a dormant
child-only request barrier: an explicitly identified task-owned child may
request the model only while its matching main handoff is running. After the
handoff returns or begins ending, a later queued child run is held until abort;
a failed identity or handoff read also holds rather than sending. The child
identity is committed with creation and checked on reuse. The host must keep
the extension registered and selected, abort held work and preserve any
unanswered child inputs before deleting the source generation. The barrier is
not an atomic cancellation of a request that already passed it, and does not
implement person-input routing. A dormant immediate-end control records the person's
reason (including a blank one) as a durable ending intent before aborting the
child's ordinary Pi work. With admissions sealed, it checkpoints pending main and
child inputs before that abort; a checkpoint failure leaves the ending intent
and inputs in place instead of withdrawing them. It commits a person-ended return
only after that work has stopped; a report racing the ending intent cannot replace it. Recovery of
an ending intent requires a paused Pi scheduler and aborts the owning main run
before scheduling resumes, preserving its unanswered input for the host to
handle. It does not roll back project changes or stop independent background
jobs. Before restart recovery aborts that main run, a dormant Pi transaction
records the active main and delegate run inputs and queued inputs, including
their submission and source-conversation identities, full input content and entry metadata, in a
source-generation checkpoint. An older nonempty checkpoint without conversation
identities can be upgraded during ending recovery, before a returned-handoff
collapse can be journaled: Pi submission ownership is checked against main and
the owned child, surviving placed or queued content must match, and withdrawn
queued content remains unverifiable. Missing or conflicting records block and
preserve the checkpoint. Returned or transferred legacy checkpoints remain
preserved and refused rather than guessed. The delegate's own initial task instruction is
not a person input and is not carried. A running delegate must have a verified
task owner and child identity. Repeating capture for the same handoff retains
the original copy but checks current active and queued inputs against it; a new
or changed input blocks rather than being withdrawn without a copy. A missing
or inconsistent input, a previously failed run
whose inputs were not captured, or a queued context write stops capture rather
than silently dropping it. The host must stop new input admission to both
conversations while capturing and keep it stopped through recovery; the
checkpoint is not an admission lock. Separate dormant helpers can scan Pi's
main and child submission records for earlier unanswered inputs, excluding the
delegate's own initial task input. Pi may already have discarded a withdrawn
queued input's content, so this detection does not recover it. Pi's storage-level
scan is outside its transaction API. The dormant immediate-end and restart-recovery
paths scan after checkpointing and before abort, then recheck the handoff,
checkpoint, live runs, inboxes and scanned records in a Pi transaction. An unanswered main or child
input absent from the checkpoint, a scan failure or conflicting data prevents
further abort; any checkpointed inputs and ending intent remain for recovery.
This conservative scan also blocks on older unanswered main inputs even if they
were separately handled, because it has no durable proof of that handling. A
previously checkpointed input that later becomes unanswered is not mistaken for missing.
The host must pass the actual storage backing that Harness and seal admissions
through checkpoint, scan and abort; these checks are not a lock, and the lower-level
checkpoint helper alone does not do this scan. A retry of an existing checkpoint
keeps its pre-abort copy. A separate dormant normal-return helper now validates
the returned handoff, owner and source barrier, checkpoints main and child
inputs, and performs the same unanswered-input scan before any host abort. It
rechecks the returned handoff, barrier, owner and checkpoint around the scan;
a failure retains the checkpoint and does not abort. The report's initial child
run must have settled first. The host must seal admissions, withdrawals and
source work, supply the actual storage, and handle abort, collapse and replay;
this helper is neither a lock nor an integration of the return path. These
helpers do not yet route person controls.
A dormant, explicit collapse path can transfer the checkpoint together with its
matching returned handoff through the existing Brain journal. It verifies the
source handoff, checkpoint and source barrier before deleting the old store,
and places the handoff and checkpoint together in the destination before
acknowledging the transfer. Conflicts and interrupted transfers preserve the
remaining copies. The source must have no concurrent writers. An ordinary
collapse still refuses an outstanding checkpoint, and ordinary session opening
refuses one. A dormant staging helper can place main-conversation checkpointed inputs in
submission order as separate user-context entries in the idle destination before
admitting the delegate return. The person chose to keep an unanswered message
addressed to a returning or ended delegate with that delegate's archived work,
without delivering it to main. A dormant planner prepares separate task-archive
candidates from inspected checkpoint inputs, retaining submission and conversation
identity, placement, queue mode, content including images, and whether Pi still
verified that content. A queued input has no invented entry ID. The prospective
bound sweep includes these candidates and moves any identified child Chat record
from the Brain into the archive in the same transaction. Its assembler and Brain
transaction reject missing or changed candidates, conflicting Chat moves and
terminal evidence. Brain computes a receipt over the committed child input and
identified Chat archive contents in that transaction; committed-journal recovery
and transfer acknowledgement recheck those contents and refuse a missing or
changed receipt. Older child transfers without a receipt remain preserved. This
receipt is a change detector, not proof of destination placement, producer
authenticity or writer sealing. When the caller acknowledges a placed transfer,
Brain atomically retains a payload-free disposition binding its source,
destination, returned-handoff digest, checkpoint digest and archive digest. A
separate check can compare the disposition to the destination checkpoint and
current archive; it does not itself prove Pi placement or seal writers. A
dormant helper can record the disposition in a destination Pi document while
holding the Brain write lock and checking the matching handoff, complete
checkpoint, barrier and idle state. It retains the checkpoint, is retryable,
and is not by itself permission to stage or acknowledge inputs: the archive can
change after the lock is released. An explicit dormant staging helper rechecks
the disposition and pending restores under the Brain write lock for every Pi
write, then stages only the main inputs in their original relative order. The
full checkpoint, child marker and disposition remain; the child inputs never go
to main. Staging is retryable. An explicit dormant admission helper can then
recheck the archive and pending restores while holding the Brain write lock,
verify every staged main input in Pi's derived context, and admit the matching
return once. It retains the handoff and checkpoint, and retries compare Pi's
request and entry. A separate dormant answer-evidence helper rechecks the
archive, pending restores, staged context, return submission and its done status
under the Brain lock, then records a matching Pi marker. The helper also requires
an idle main run and empty inbox, and verifies that both the return input and its
actual Pi answer remain unedited in the derived context, rechecking context bounds
and submission identities on the commit line. Pi can mark an input done while
its after-run work is still running, so done alone is not enough. A retry after
a Pi commit rechecks these facts, and conflicting evidence blocks. It retains the handoff,
checkpoint, replay and child markers and Brain disposition; it does not
acknowledge the answer or authorize cleanup. A separate dormant helper can retain
the checked answer's submission ID in that Brain disposition, after rechecking
Pi's answer marker, staged context, answer, idle state, archive and pending
restores while holding the Brain writer lock. Pi markers continue to bind the
unchanged disposition fields. A retry after the Brain commit rechecks the same
evidence; a conflicting submission blocks. A further dormant helper can retain
an independent recovery copy of the full checkpoint, returned handoff and main
replay receipt in a private Brain column on the same disposition row. It checks
Brain's recorded answer and archive and Pi's staged and answered contexts under
the Brain writer lock, compares existing copies on retry and rejects conflicts.
The receipt contains only a digest of that copy; receipt inspection does not
expose its person content. A dormant recovery-only helper can restore the
handoff, checkpoint and main replay receipt atomically in Pi from the checked
Brain copy, even if archive content or derived context is unavailable. It holds
the Brain writer lock across the Pi commit. If at most one of the Pi answer,
child marker and barrier is exactly empty, it may restore that marker in the same
commit provided the other two match; two missing markers or any conflict block
all writes. Targets and backups must be empty or identical. It retains the Brain
copy and all protections; a retry checks the same evidence. The host
must provide the actual generation and seal destination writers. Because the
stores are independent, a Pi commit may survive a later Brain failure. The copy
and restoration are recovery data, not model context, final acknowledgement,
proof that replayed inputs remain valid, or a cleanup permit, and remain protected
until a future safe resolution. A separate dormant point-in-time verification
checks that the retained Brain copy matches Pi's restored checkpoint, handoff and
replay, while rechecking the Brain archive, recorded answer and pending restores
and Pi's staged and answered contexts under the Brain writer lock. It refuses a
pending journal or transfer and conflicting or missing copies; it does not itself
restore, consume or change evidence. Its result expires when the lock is released,
so it is neither final acknowledgement nor a cleanup permit. The host must still
seal Pi writers and prevent request-hook mutation. A dormant Pi transition can then
move the full checkpoint atomically into the answer-evidence document, after
rechecking Brain's recorded answer, archive and pending restores and Pi's staged
and answered contexts. A retry after a Pi commit verifies the backup and contexts
again. The handoff, barrier, replay and child marker stay in place, and the
answer evidence continues to block ordinary operations; this is a recoverable
checkpoint move, not final acknowledgement or a cleanup permit. A dormant rollback
can atomically restore that backup to the checkpoint while retaining the handoff,
answer evidence, replay, child marker and Brain disposition. It checks the checkpoint against the retained Pi receipts, handoff and markers,
and retries safely after a Pi commit; it does not require archive availability,
unchanged context or an empty restore queue, since those can
necessitate recovery. A subsequent dormant transition can move the returned
handoff into the same Pi answer evidence after checking Brain's recorded answer,
archive and pending restores, and both Pi contexts. It retains the barrier,
replay, child marker, checkpoint backup and Brain disposition. A retry first
restores the handoff and then repeats all forward checks; if those checks fail,
the handoff remains restored. A separate Pi-only rollback restores it even if
the archive or context changed, refusing to overwrite a conflicting handoff.
A combined Pi-only rollback can instead restore the handoff and checkpoint in
one atomic transaction, including after an interrupted partial rollback; a retry
checks the restored copies. It checks both targets before changing either and
refuses conflicts, even if the archive is missing or restores are pending.
Neither transition acknowledges the return or releases protections. Forward
acknowledgement still rechecks both. Archived rows and generation protections
remain. The host must provide the real backing store, seal Pi admissions and context
writers through the answer and check, prevent request-hook changes, and never call
Brain from a Brain-locked callback. Older dispositions lacking the handoff digest stay preserved and cannot
install this marker. A pending child marker or answer-evidence document, even
without its companion checkpoint or marker, blocks ordinary session opening,
transfer placement, ordinary staging, ordinary return admission and collapse.
Mixed-checkpoint retries also reject an answer marker that conflicts with its
archive disposition or admitted, completed submission. Both named generations are
protected from collapse and startup file reconciliation while the disposition
is pending, including legacy journals. New dispositions retain the sorted archive
row identities computed from the verified checkpoint. Cooperating Brain operations
check their current contents against the archive digest before allowing other
archive content changes, and refuse edits, immediate deletion, restoration or
replacement of the identified rows. Older dispositions without identities instead
protect their entire destination sweep and block new archive rows. While a mixed
transfer awaits placement, its destination sweep and checkpoint identities are
protected. Pins and marks may still be set; they cannot be applied while
protected. Any collapse is blocked while a child disposition is pending, including
a previously reserved unrelated collapse, because archive grace and marks could
otherwise remove its evidence. This is not a lock on old versions or external
writers. The pending disposition has no
automatic resolution yet and can be inspected with `--inspect-delegate-child-archive`.
When safe resolution permits explicit child restoration, it must place them
into an isolated passive child destination, never main. Until checkpoint acknowledgement is implemented safely, a checkpoint
containing child inputs blocks ordinary staging and acknowledgement; the explicit
mixed-input helper stages only proven main inputs. The multi-conversation
source-deletion guard remains. Main staging preserves content, including images,
and entry kinds and data; the saved queue modes remain checkpoint provenance,
not new Pi steering submissions. It uses transactional Pi write admissions and
request identities, so retries do not duplicate entries. Return admission refuses
an incomplete or inconsistent staging; admission and acknowledgement also check
Pi's derived active context for each staged contribution and recheck its bounds
and receipt on the transaction line. Answer acknowledgement also requires main
to be idle with an empty inbox, and verifies that the return input and its Pi
answer are still present and unedited in the derived context. Omitted or changed
content blocks the operation. Only an answered return clears the checkpoint and staging receipt
together. A dormant destination preparation
composes transfer placement, resumable staging and return admission in that
order; a retry reuses an admitted request, and it does not acknowledge an
unanswered return. A separate dormant mixed-checkpoint preparation composes
transfer placement, verified child-archive marking, pending restores, main-only
staging and checked return admission in that order. It refuses a new pending
restore after staging begins, retries durable Pi work, and leaves the handoff
and evidence intact. Each staging write and the admission recheck the archive
under the Brain lock; the host remains responsible for routing child restores
to a passive child and for sealing Pi writers. Direct session opening shares the transfer placement but
still refuses an outstanding checkpoint. The host must install the main barrier,
seal other admissions, context writers and unrelated work from staging through
answer and acknowledgement, prevent other request hooks changing the inputs,
and integrate the ordering with person controls before exposing orchestration. Pi's transactional staging can enable
scheduling, so a paused scheduler alone does not provide that seal. A separate dormant source-checkpoint inspection resolves saved
submission identities against the matching returned handoff, owner, child and
source barrier, checking captured view bounds and placed entries and their active
contributions. Queued inputs are checked against Pi's inbox when present; when
abort has withdrawn one, the result explicitly says that its checkpoint content
cannot be independently verified. Pi submission status is reported without
assuming a completed run means the delegation was fully answered. The caller
must keep all source writers sealed; inspection itself does not decide archival
or replay. A further dormant planner combines that inspection with the return
sweep's mark and Chat checks: checkpointed inputs remain destined for replay,
even when Pi says done, and an active placed input's exact entry is excluded
from archive candidates. It identifies pending Chat records only by explicit,
unique identity and matching text, returning those IDs for exclusion from the
new head. An ambiguous or marked pending Chat, or a pin or deletion mark on a
checkpointed source entry, blocks the plan instead of overriding the person's
action or replaying deleted data. A withdrawn queued input remains dependent on
the checkpoint as its only content copy. This plan does not commit a sweep or
permit deletion; source and Brain writers must remain sealed through its use.
An additional dormant planner combines that reconciliation with the ordinary
collapse's file-pin and pinned-read refresh, producing prospective file texts
and Brain writes without mutating the snapshot. Missing pinned files are marked
stale, missing pinned reads retain their last text, and deletion wins over
refresh. Before reading pinned results, this planner checks each read's call,
tool and exact path against the captured main result or an item from the source
head. Unproven path aliases and transient handles are refused rather than
resolved from today's tree. The caller must supply the actual verified frozen
head items; the lower-level marks planner alone still checks only identities and
text. Files, settings, Pi, the frozen sidecar and Brain writers must be sealed;
the reads are not atomic and the plan is not bound to a journal or source seal.
It does not authorize deletion. A dormant logical source seal can hash the stopped Pi store's schema and rows
in one read-only SQLite snapshot, including committed WAL changes; unsupported
schemas are refused. A seal may be stored with the delegation transfer in the
Brain sweep transaction and is validated on write and read. If a committed
transfer carries a seal and its source still exists, recovery compares it and
preserves the journal and generation files on mismatch or read failure. Transfers
without seals retain their previous recovery behavior; if cleanup already
removed the source before a crash, recovery cannot check it and continues the
existing idempotent cleanup. The seal is only a change detector, not a lock or
proof that the captured context and archive plan match; it does not cover the
projection files or Brain and cannot authorize removing a multi-conversation
source. The actual return collapse remains guarded. A dormant main-conversation
generation hook holds an old generation's
model request while a handoff is active, including a queued main input after
the delegate tool terminates. The block lasts until the request is aborted for
collapse; it cannot be released by admitting the return in the source
generation. After collapse, return admission records a checked marker in the
new generation, and only the run containing that exact return submission may
request the model while the handoff awaits acknowledgement. A subsequent queued
run remains held even when its context contains the earlier return. A failed barrier read holds rather
than silently sending a request. The host must install this hook only in main,
abort blocked work, route controls, preserve unanswered and queued inputs,
perform return collapse and complete recovery before exposing this. It is not
a cross-process or deferred-provider lease. Capture's selected tools are
restricted to read/search names and the report tool; this is not a sandbox.

A dormant evidence helper can fingerprint an explicit list of regular files and
recheck those fingerprints using Carto's file-scope rules. It distinguishes
changed inputs from unavailable or invalid evidence, detects content changes
even when timestamps are restored, and notices a symlink target change. It
retains no file contents. A matching check means only that the listed inputs
matched at the time they were checked: it does not establish that they were
actually assessed, that the dependency list is complete, or that behavior
conforms. Missing, inaccessible, out-of-scope or unstable reads are unknown,
not proof of conformance. The reads are not an atomic filesystem snapshot;
callers must recheck before relying on evidence and handle concurrent changes.
This helper is not yet an evidence store or an orchestration workflow.

A session-local inference admission gate serializes Pi's `stream`,
`streamSimple` and `streamDeferred` calls across conversations in that session;
the corresponding `complete`, `completeSimple` and `fetchDeferred` convenience
calls use the same gate. A request aborted while waiting is not sent to the
provider; errors release the next request. Deferred cancellation remains
available without waiting for the gate so it can stop a pending response.

This is a building block, not yet the full orchestration lease: a provider may
continue deferred inference between the submission and later polls, when this
gate is not held. Other processes and other sessions are not covered either.
Orchestration must not be enabled until all its inference paths, including
recovery and any provider-side deferred work, are covered and person-facing
task controls are implemented.

### 6.1 Read only mode and edit mode

Carto is always in one of two modes. A toggle in the workspace switches between
them; headless `/mode read-only` and `/mode edit` set them. The person sets it;
nothing else does. Read-only/edit and strict/relaxed are independent and are
stored in that project's `.brain/settings.json`, surviving restart and collapse.
New projects default to edit and strict. A failed settings write leaves the live
mode unchanged; malformed settings are reported rather than silently discarded.

- **Edit mode** is the default. The harness enforces nothing, and the agent edits
  as it works.
- **Read only mode** means the agent makes no destructive change to the project.
  The harness enforces this at `create` and `edit`, and nowhere else.

**The tools stay offered in both modes.** Withholding them would mean
re-defining the schema between collapses, and the head is frozen (§5.1, §5.6):
the schema changing is a head byte changing, which forces the whole prefill to be
paid again. So `create` and `edit` remain in the tool set, and in read only mode
they return an error telling the agent not to make edits or any other destructive
change while the mode is on.

**The mode is stated in the state block**, as `[READ ONLY MODE]` or
`[EDIT MODE]`. The state block is the tail, which is rebuilt every request
anyway, so the mode costs nothing to report and nothing is broken by it changing.
The system prompt defines what the two modes mean, once, because no tool
description can say what the mode is rather than what one tool does.

**`bash` is still offered in read only mode, and still trusted.** The mode is not
a sandbox. The shell can write, replace, and delete files, and the person knows
it and relies on the agent not to use it that way. Read only mode takes away the
agent's stated intent to change the project, not its hands.

There is no propose, approve, or apply queue, in either mode. A proposal is not a
capability, and the gate is on the capability.

The gate is on what each tool is *for*, never on whether a particular change
looks destructive. There is no definition of a destructive change to test
against, because nothing tests for one.

### 6.2 `.brain` is outside the agent

The agent does not read or write `.brain` directly. This scopes its capability;
it is not a permission gate. Direct access would fill the agent's context with
duplicated or stale copies of its own state.

`.brain` never renders. It is skipped in every listing, excluded from aggregated
sizes, and rejected as a tree anchor at any depth, including through symlinked
ancestors. Tree symlink entries are leaves; they are not traversed as directories.

### 6.3 The project tree

The state block carries the project tree, rendered in the block itself. It shows
files, directories, and their sizes, and marks which files an Atlas node is
attached to, so the tree is a map of what the agent understands rather than a
listing.

The tree is anchored at the project root by default, at a depth of two. The `tree`
tool sets the anchor, depth, and page offset, all optional: the anchor defaults to the
project root, and the depth defaults to two. A depth of one is the anchor and its
immediate contents; anything below one renders the same as one, because there is
no useful rendering of an anchor with nothing under it. The tool does not return the tree:
it is already in the state block, which every request carries, and the tool's
result is only that the block will be rendered at the new anchor.

**`tree` ends the turn immediately.** The state block renders as the next turn, so
the agent sets where it is attending and sees the tree it just asked for at once,
rather than reading a second rendering of it in a tool result.

The state block displays at most `treePageSize` scanned entries per page,
configured in `~/.carto/config.json` (integer 1–2,000; default 100). This is an
entry limit, not an exact tokenizer limit. The block states the number of scanned
entries before and after the page and the next zero-based `tree` offset. Pages
follow depth-first tree order; ancestors needed for context are repeated without
handles. Changing anchor or depth resets the offset unless one is supplied. The
Tree view shows the same page and uses `[` and `]` to move between pages. Only
entries on the page receive handles; agent tools continue to resolve against the
last state block sent. Counts do not claim to include entries the scan never saw.

The scan itself stops at the requested display depth (at most 64 levels) and
a budget of 2,000 encountered entries, including ignored entries. Directories
at the depth boundary are not opened. A directory size prefixed `>=` is the
exact count of bytes found, a lower bound rather than a full subtree size;
ancestors inherit incompleteness. A listing cut short by the budget or an
unreadable entry says entries were omitted. The tree view signals partial data
as well. Ignored entries, `.brain`, and `.git` never contribute to sizes.
The filesystem result is shared briefly across the sidebar, view, and block,
and is eligible for refresh after one second; Brain annotations are projected afresh. Tree
handles used by agent tools resolve against the last block sent to the agent,
not a later scan that might have renumbered them.

The anchor stays inside the project.

## 7. Tools

The agent's tools are scoped, unique, and permissive. A tool's own description is
the authority on what it does; the system prompt carries only what no single
description can say.

The prompt is short as a consequence of that rule, not as a target. There is no
word count to hit and none to stay under: a prompt that carries only what nothing
else can say is short because so little qualifies.

**The system prompt teaches, it does not prohibit.** It is the first thing the
agent reads and the thing it follows: how to read its environment, how to use its
tools well, and what pattern of thinking to hold to. It guides the agent into the
way of working rather than fencing off mistakes, because the context it sits over
is short enough that guidance is not competing with noise.

It is also where the things that cannot be enforced are said: the agent keeps
small, atomic steps; it does not know when the world changes and trusts its map
and what it kept; it declares to the person through `chat` and treats its plain
text as its own reasoning.

**A tool names its target by handle** (§5.4). That is the addressing scheme every
tool shares, and it is why every item in the context carries one. A file may also
be named by path: `read` and `edit` prefer the handle and fall back to the path,
and `create` takes a path because the file it makes has no handle yet.

| Tool | Does |
| --- | --- |
| `chat` | Writes one Agent Chat record: something declared person-facing. |
| `atlas` | Creates or updates one Atlas node, optionally linked to other nodes and attached to a reference. |
| `ledger` | Writes to the Ledger: a goal, note, question, instruction, or progress. |
| `pin` | Sets or clears the pin on one file from the tree or one live ephemeral item by handle; the agent cannot remove the person's pin. |
| `mark` | Marks one Brain record for archive or delete, or withdraws a mark the agent placed. Applies at the next collapse. |
| `read` | Reads a file by handle, or by path, from a start line, for a number of lines. |
| `edit` | Applies ordered text replacements to an existing file, named by handle or by path. Never creates, never replaces a file whole. Errors in read only mode. |
| `create` | Writes a new file, at a path. Refuses a path that already exists. Errors in read only mode. |
| `bash` | Runs a command inside the project. |
| `proc` | Starts, drives, reads, and stops persistent piped processes (`J` handles) that live in host memory, survive collapse, and are shared live in the `jobs` view. |
| `tree` | Sets the project tree's anchor, depth, and page offset. The tree renders in the state block. |
| `collapse` | Ends the context here and rebuilds it from the Brain, recording a required Chat `message` to the person. |
| `sleep` | Waits: forever, or for a number of seconds. |

`read`, `edit`, and `bash` are taken from the durable package. Carto supplies
their descriptions and scopes file access according to the person’s selected
mode; it does not write a file or command layer beside them.

- **`read`** takes a file's handle, or its path, and optional `offset` and
  `limit`.
- **`edit`** takes a file's handle, or its path, and a list of `oldText`/`newText`
  replacements, each matched against the original file, not against the result of
  the one before. The package applies them all or nothing and refuses a file that
  does not exist. Editing an existing file is the only thing it does. Carto adds
  the handle: it resolves the handle to the path before the package sees it.
- **`bash`** runs a command through the project's environment. The name is the
  package's, and it is what an agent that has used a coding tool before already
  knows.

**Creation is separate from editing.** `create` writes a file that must not
exist and refuses a path that already does. The package's own `write` tool
creates *or* overwrites, and overwriting is the capability Carto does not offer.
A whole-file replacement is a rewrite, not a step toward a goal, and it discards
text the agent never read. Because `create` refuses an existing path, editing
again means `edit`, whose replacements must match the file exactly — so a file's
old contents have to pass through the agent's context before they can be
replaced.

**Replacement is not the same as deletion.** `edit` is what refuses to replace a
file whole; nothing stops the agent from deleting one. `bash` runs commands,
including whatever removes files. So a file can be deleted and recreated, and its
previous contents then exist only in git.

The filesystem rule is therefore about what the tools are *for* — creation is one
call, the narrowing of a file is another — not a boundary the filesystem
enforces against `bash`.

**Atomic is an intention, not a mechanism.** Nothing enforces it, and no tool
refuses a change for being too large. It is what the agent is asked to aim at:
one function, one value changed, one chunk removed, one small file added, or the
smallest scaffolding that makes the next step possible. The prompt asks for it
because a small change is one the agent can describe, verify, and undo, and a
large one is not.

Because it is an intention, it is checked by reading the work, not by the tools.
Neither the spec nor the runtime supplies a size limit to enforce in its place.

## 8. Workspace

**The screen is surfaces, darkest outermost.** The chrome (the margin round the
frame, the header row, the key bar and the context bar) sits on the deepest tone;
the sidebar and the working area are raised out of it, each on its own step;
the prompt, entry headers in the transcript and context views, and a selected
row are raised again. The frame has a margin of two
cells and one row, one cell on a narrow terminal and none on a very small one,
with a breathing row between the bands only when the terminal has rows to
spare. Every cell of the frame is painted: a pane that is shorter than its room
is filled to its foot, never left to show the terminal's own background. Text
runs on a three-step ramp (body, dim, faint) and a saturated colour always means
something. None of this changes what a view shows or what a key does.

**The Context view is the real prompt**, in the order the model sees it, with a
fold tree. Every entry is collapsible, and every entry starts collapsed: a row
is its handle, its name, a one-line summary, and its estimated token cost until
it is opened (when the token cost stays on its header). Each tool gets one
collapsible entry in its own sub-tree. Schema-shaped content has a
human-readable view and a real view. A row that trails off is readable in full
somewhere.

**The Context view shows what the model receives, as it is now, and nothing in
its place.** There is no placeholder and no sentence describing a row instead of
being it. A head row is the frozen head's own lines: a record, a pinned item, and
a pinned file with the text the collapse read, each as written there, in both
views. The head is listed from the frozen bytes, so a record or a pin that has
left the Brain since the freeze is still shown, marked as leaving at the next
collapse, because the model still reads it. **Nothing the head does not hold is
listed in the head**, not with a note and not in a row of its own: a record
written, or a file or an item pinned, since the freeze is not in the context
yet, and a view of the context does not show it where it is not. A pending change
is shown where it really is, on a row that exists: a pinned item's body row is
highlighted as `pin on collapse`, the way a row marked for delete is highlighted,
and the tail, which is where the state block lists the pins and the marks,
carries the highlight for a pin that has no other row, such as a file. The Atlas,
the Ledger, the transcript and the Tree are where a pending record or pin is
read and changed. The body holds every message the model receives, the agent's `chat`
calls and its plain text included; the tail is the state block as sent. The
head is listed in §5.1's order, the system prompt first (it is the first
section of the system message, ahead of the projection); the tools are shown as
registered, `bash` with Carto's sentence. The token count covers what is shown.

**An edit made there is an edit to the source of truth.** A Brain-backed entry is
edited in the Brain, and the change is everywhere that record appears: the
record, the pending line in the state block, and the next collapse. It is never a
private annotation layer over what the model sees. Anything not kept stays
ephemeral, and a staged change takes effect at the next collapse unless the person
applies it now (§4.1).

**The person has the same controls in every view of the Brain** (§3.2, §4.1).
`p` pins or unpins the entry under the cursor where something can carry a pin
(§3.2): an ephemeral item in the Context view or a transcript card, an item in
the archive, and a file in the Tree, where the head holds a
pinned file as it stands, read again at every collapse. Atlas, Ledger and Chat
records have no pin outside the archive, so `p` is not theirs. The person's press
unpins a pin whoever placed it, and the file's pin is keyed by the same path the
agent's `pin` writes, so one file is one pin. In the Context view, Atlas, and
Ledger, `a` marks the record for archive, `d` marks it for delete, `u` withdraws
the person's mark, and `!` arms the next mark to apply at once; the books route
these into the same code as the Context view, and the header says when `!` is
armed. In the books `d` and `u` mark and withdraw in the detail pane too, and
the detail pages with `ctrl+d` and `ctrl+u`. `c` collapses from the Context view,
Atlas, Ledger, and the Tree, where the marks are applied. While `/` takes a
filter, every one of these keys is a letter of it. A file carries a pin and no
mark: the `mark` tool is for Brain records. These keys are commands in the same
list as everything else, so the footer, `f1`, and the palette show them.
In the Chat prompt, `tab` completes a file or directory path relative to the
project root using pi-tui; arrow keys select a suggestion, `tab` accepts it,
and `escape` dismisses it. Completion inserts text only, not file contents.
Pi-tui treats a leading `/` as a slash command, so an absolute path at the
start of a line needs preceding text or a relative alternative.

In Chat, `escape` leaves the prompt and selects a block (the last one); `j`/`k`
(or the arrows) walk the Chat blocks, the person's and the agent's, and the cards;
`g` and `G` go to the first and last; and `a`, `d`, `u` and `!` (and `p`, on a
card) do what they do everywhere else, through the same handlers as the Context view's rows: a Chat block
is its Brain record, a card is the ephemeral item it renders (a tool row is its
result), and an ephemeral card asks before it archives. `escape` or `enter` returns
to the prompt. A streaming card or a message without a durable identity may be
selected for copying, but cannot be pinned or marked until it has a target. A
click folds a card; it never pins or marks.

`ctrl+g` opens the message composer in the external editor while the transcript
is in message mode. In Atlas and Ledger, and on their Context rows, it edits the
selected record as JSON. Archived Brain records are edited the same way. The id,
creation time, pending mark and Chat author stay unchanged; invalid JSON and
concurrent edits are rejected and the draft is saved in a private temporary file.
The frozen head is not rewritten; Brain changes appear there on collapse.
On project files (Tree or a Context file row), and on Carto's system prompt or
Carto-defined tool descriptions, it confirms before opening their source file.
Editing Carto source may require a rebuild or reinstall and restart. The state
block, job output and directory selections open as scratch files; the path is
reported and the original is unchanged. Archived ephemeral items can be edited:
text edits update the saved restore payload too, including preserving images;
tool-call arguments are edited as JSON. Signed model content and items already
pending restore open as scratch copies, because they cannot safely be changed.
Landed live tool-work and restored person messages can be edited from Chat or
Context: text and reasoning as text, tool-call arguments as JSON, and tool results
without losing images or their call pairing. These edits replace the live
contribution and update any matching pin, not the frozen head; concurrent changes
are rejected with the draft saved, and the agent must not be running. A frozen
pinned work item edits its Brain pin, with the change entering the head at
collapse. A pinned read result with a file path opens that source after
confirmation because collapse re-reads it.
Frozen Chat records edit the Brain as JSON and likewise change on collapse. A
live Chat record edits its Brain record and its identified live contribution
together, preserving other parts and any pin; a journal recovers an interrupted
cross-store edit. A running agent or queued input must settle first. If the live
contribution cannot be identified safely, it opens a scratch copy instead. Other
selections with no safe writable source, including streaming and signed live
content, also open scratch copies.

`y` copies the selected item in Chat, Context, Atlas, Ledger, Tree, Jobs, or the
archive. Chat selection starts with `escape`; elsewhere the cursor selects a
row. The complete item is copied even when folded or offscreen; Context uses
its current human/model display mode, Tree copies the selected project-relative
path without reading the file, and Jobs copies its retained output. Archive
records include their stored fields. When a filter or job input is taking text,
`y` remains a letter. Copy uses the same system clipboard and temporary-file
fallback as transcript copying, and reports the fallback path. `ctrl+y` still
copies the complete transcript, and `/copy-session` still copies the dump.
`/copy` copies the transcript too. Mouse selection uses the same copy backend.
Inside tmux every copy also loads its paste buffer and, on tmux 3.2 or newer,
requests forwarding to the attached terminal's clipboard. A loaded tmux buffer
is not proof that the terminal accepted it: the status says forwarding was
requested, not that it succeeded. With older tmux the buffer is still usable
with the tmux paste command. Terminal clipboard forwarding needs compatible tmux
and terminal configuration; native clipboard tools are also tried. A temporary
file is left as a fallback and its path is reported when the clipboard cannot
be verified.

**The open book follows the Brain.** The drain that rebuilds the transcript, on
every run boundary, on a throttled live-watch tick and on a slow timer, also
redraws the open Atlas or Ledger when the Brain's records changed, and the
sidebar's counts with it, judged by a digest of what the books show so a quiet
Brain costs a read and a comparison, not a redraw. The Context view and the Tree
follow on the same drain.

The sidebar also has a single vertical, token-weighted map of the occupied
prompt, using the Context view's ordered entries and their type colours: frozen
head at the top, live body in occurrence order, and state-block tail at the
bottom. It does not show unused capacity. Hovering a row shows its region,
entry and estimated size; a row shared by several entries says so. Clicking a
row provides the same detail when mouse motion is unavailable. On short screens
the map yields to navigation. Hovering or clicking it does not change focus.

**The transcript renders everything the model does.** The Chat the head holds is
drawn first, in the head's order, before anything the generation did — after a
reload as before it, and whatever the entries' timestamps say; Chat written since
sits where it was written. The person's lines land
where the context places them. The agent's Chat words render as Chat. Its
reasoning, plain model text, and tool calls render as foldable cards: dimmer than
Chat, in their own hues, never mistaken for Chat. A card streams while the run is
in flight inside a limited-height window, and folds to a one-line header at the
boundary. A header click folds or opens a card; a click on a long card's body or
hidden-lines indicator toggles between the preview and full content. A toggle
folds or opens every card in view, and the wheel scrolls the transcript. Chat remains the only channel
that addresses the person. The transcript shows the Chat and ephemera the model
actually sees, in the frozen head's order followed by the live body; it does not
retain a separate historical transcript. After collapse, archived or deleted
Chat and swept work disappear, while Chat and pinned work in the new head remain.
Session notifications are transient UI notices, not transcript messages.

**The context bar spans the whole bottom of the application and is always
visible.** Usage, progress and speeds occupy a separate status row above the
full-width track, so the figures never take space from the track or shift it.
The track's width is the server's own context capacity: the total the server
reports for its `-c` setting. Filling it is a picture of the context, not a
gauge with a budget mark.

It shows three quantities, each in its own colour:

- **Fill** — how much of the context is occupied, in one colour regardless of
  content type. It is restored from the session's last measured response after
  reopening. During a prompt read, the cached prefix keeps its position and fill
  colour, as does the prior fill beyond the prompt's extent.
- **Prefilled** — during a prompt read, the newly processed part of the uncached
  tail is shown in a second colour; the cached prefix is not recoloured.
- **To prefill** — the remainder of that tail is shown in a third colour. With
  an unknown context window, the progress bar scales to the prompt. The bar's
  width does not change as progress labels, speeds or ETA change.

The bar also shows prefill and decode speeds in tokens per second. During an
active prompt read, the prefill speed and remaining-time estimate are highlighted;
during generation, the decode speed is highlighted. Paused, finished, or lost
requests keep their figures in the quieter ink. When the server has not supplied
a progress or speed figure, it is unknown, not zero or an invented live
measurement. On narrow terminals the bar may shorten its labels.

The two prefill quantities are the point of the bar. Prefill is the slow half of
a long context, and a bar that shows how far along the read is tells the person
which part of the context is being paid for and how much of it is breaking when
something invalidates the head.

**The figures come from llama.cpp.** The server's count for the last request plus
what the tool calls have added since; its tokens per second for generation and
for prompt reading; and whether a prompt is still being read or generation has
begun. None of it is inferred from a provider's response headers.

**Before the first measured request** the bar shows an estimate in a different
glyph and colour, and says that it is one. The estimate is not a fixed
characters-per-token constant: it is re-learned from the server's replies — the
size of a request against the prompt tokens the server reports for it — as a
moving average, clamped so one odd reply cannot swing it.

**When the server is not there**, the bar changes but does not disappear:

- **On a new start with no measurement yet**, the whole bar is empty. Nothing has
  been measured and there is nothing to draw.
- **When a server that was reporting stops** — a lost connection, or the server
  dying — the last known values stay where they are, greyed. The person can still
  see where the context stood, and the grey says it is no longer live.

The endpoints and field names the figures are read from are the runtime's, not the
spec's (§12). What the spec fixes is what the bar knows and where it comes from.

The glyphs and the exact colours are the build's to choose. What the spec fixes is
what the bar represents: capacity across the bottom, three quantities, three
colours, and an estimate that announces itself.

## 9. Turn control

The person's input box is live while the agent works. Typing never affects the
run, and nothing is sent until the person sends it.

**Pause** stops the run where it is without breaking the stream of generation.
The person types in the input box normally, unpauses, and the run continues
unaffected. Nothing is committed or discarded by a pause, and the agent is not
told it happened. A pause that is never released leaves the run stopped; it is
not a cancel.

**Send while paused** behaves as if the run had not been paused:

- **Steer** sends the message to the run as a steer and the stream is not
  broken. It is placed at the next tool boundary and joins the work in progress.
- **Follow-up** sends the message as a follow-up. It arrives after the run
  answers and starts the next run.
- **Interrupt** breaks the stream and delivers the person's message immediately.

An interrupt is the only one of the three that costs work, and what it costs is
fixed:

- A **Chat call that was mid-send is sent.** What the agent had already written
  reaches the person. A half-written declaration is still a declaration.
- **Every other tool call in flight is aborted.** Its result is written as
  partially completed, and stays in the context so the agent can see what it had
  done and what it had not. An aborted tool call is visible, not erased.
- The person's message is read at once, and the run restarts from it.

If the person unpauses while text is in the input box, nothing special happens.
The run resumes, the stream continues, and the text stays where it is until it is
sent.

**Cancel** is an interrupt plus dropping what was queued.

## 10. Sleep

`sleep` is a tool call that ends the current turn with nothing to say, and it is
the only way the agent stops working.

- **`sleep` with no argument** stops and stays stopped. The agent rests until the
  person sends it a message.
- **`sleep` with a whole number above zero** stops and rests for that many
  seconds, then starts again on its own.

Resuming is always the same thing: the agent receives the state block as its next
turn and acts on what it says. A timed sleep is not a different kind of event with
different handling — the agent starts again by receiving the state block, exactly
as it would after any turn that carried no tool call.

A message from the person ends a rest early, whether the rest had a time or not,
and starts the same way. A rest that is over is over: there is nothing left
pending, and no second start.

The wait is durable: the agent rests across a restart, and the time is an argument
to the call.

## 11. Runtime shape

Product decisions are pure transformations over explicit records:

```text
decide(brain, command)          -> decision
projectContext(brain, liveInput) -> projection
```

Neither reads the filesystem, reads a clock, calls a model, renders, or writes
storage. Runtime adapters supply time, commits, filesystem access, cleanup, and UI
effects.

**Procedural first.** Modules of functions that take what they need and return
what they produce. No object owns state and exposes methods over it. State is one
explicit value; behaviour is functions over that value.

## 12. Dependencies

Carto is built on three `pi` packages and does not rebuild them:

- `@earendil-works/pi-tui` — rendering, layout, focus, editors, scrolling,
  overlays, key parsing.
- `@earendil-works/pi-durable` — conversations, tasks, tool calls, sleeps,
  retries, SQLite storage.
- `@earendil-works/pi-ai` — models, providers, tool validation, streams, usage,
  provider errors.

Carto adds only the Brain and its records, the prefill and its handles, the
product tools (including `create`, whose existence check the package's write tool
does not offer), and the workspace. It does not implement a provider layer, a
stream parser, a tool validator, a scheduler, a timer queue, a SQLite adapter, a
terminal editor, or a transcript compactor.

The model is always given the whole context. Carto does not rely on a provider
keeping conversation state on its own side, and no swept text is presumed to be
retained there.
