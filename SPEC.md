# SPEC.md

Carto is an agent for one person and one project.

Cartographer is the name of the project and the harness. Carto is the agent
within it. This spec says Cartographer for the harness and the product, and
Carto for the agent.

It works in small, atomic steps, and it treats its own working context as an
explicit object it maintains: what the context holds can be written, pinned,
swept, rebuilt, and deleted.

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

**Permissive first, and the prompt is trusted.** Cartographer places no limit on the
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

Cartographer is built on the `pi` packages and adds only what they do not provide
(§12).

## 2. The Brain

The Brain is the persistent record. It survives restarts and collapses, and a
live context can always be rebuilt from it alone — after a crash as well as at a
collapse, and a crash during a collapse cannot lose Brain state.

On initialization Cartographer creates `.brain/.gitignore` with a rule ignoring all
contents of `.brain`, including the ignore file itself, without changing the
project's `.gitignore`. Existing rules are preserved and the ignore-all rule is
appended when needed. A symlink or non-directory `.brain`, or a symlink or
non-file `.brain/.gitignore`, is refused rather than followed. Git ignore rules
do not remove files already tracked, and forced adds can bypass them.

When Cartographer starts it also prepares a working folder for the agent's throwaway
files (§6.4). If `.scratch/` at the project root is absent Cartographer creates it;
if it is a real directory it is left as it is, since it may be the project's own.
Inside it Cartographer creates the fixed-named folder `.scratch/carto/`, holding a
`.gitignore` whose rule is `*`, which ignores everything inside it; the project's
`.gitignore` is not changed, and no ignore file is written at the `.scratch/` root.
The fixed names are what make the folder Carto's: Cartographer writes only inside
`.scratch/carto/`, never decides ownership from a folder's contents, never follows a
symlink when deleting, and touches nothing else in `.scratch/`; `.scratch/` itself is
never removed. A person's own folder of that name becomes Carto's and is removed by a
wipe, the accepted cost of fixed names. If `.scratch` is a symlink or not a directory,
or `.scratch/carto/` cannot be made, the session runs without scratch; a failure to
prepare scratch never prevents a session from opening.

It holds three kinds of record: **Atlas**, **Ledger**, and **Chat**.

### 2.1 Atlas

An Atlas node is a name and a text entry.

- A node may link to other nodes.
- A node may attach to any other reference in Cartographer.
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
the agent updates them in place, retires completed task nodes in `collapse`'s `archive`, or
folds lasting understanding into permanent Atlas notes.

**The head holds the Atlas as an index, or whole.** The global config's
`atlasMode` is `"index"` (the default, and what an absent setting means) or
`"full"`. Carto does not write the default into the config file. In full
mode the head holds every node's whole text. In index mode the head holds, for
each node, its header, the first line of its text and how large the node is
(§5.1), and the agent reads the rest on demand: `read` with the node's handle
returns the whole node (§7). A node that is pinned (§3.2) is held whole. The
mode changes what the head shows and nothing else: the Brain's records, the
archive and every write are the same in both. It exists because a large Atlas
held whole fills a small context before any work is done; the first line of a
node is then what earns it a read, so a node should begin with one line that
says what it holds. The mode is read when Carto starts and holds for the
session; every head the session builds, forecasts or rewrites is built in it. A
session in full mode has the system prompt and the tool descriptions it would
have had if the index did not exist, byte for byte.

### 2.2 Ledger

The Ledger is the agent's lightweight active working state: current focus and
active leaf, open questions, what has been solved, and live progress through a
problem. Updating existing Atlas and Ledger handles in place as changes happen
keeps the Brain ready for a collapse at any moment — even mid-step — without
losing the agent's way or piling up bookkeeping records.

The Brain records judgment, not just state, and the recording habits carry no
new record kinds. When the agent adopts, rejects, or retracts something, the
reason folds into the record the choice affects, in the same turn — there is
no decision log beside it. A dead end keeps a revisit condition: what was
ruled out, why, and what would make the agent revisit it. A correction is
recorded as the wrong assumption, what is true instead, and the reason, because
a bare fact invites the same wrong assumption with confidence. What the person
states, the agent records in the person's words; the agent's inference of it is
the agent's own draft. Insight is recorded at discovery, not at collapse:
reasoning is never recorded by itself, and a record that waits for a boundary
is a record that dies.

### 2.3 Chat

Chat is deliberate dialogue, recorded.

- **Agent Chat** is written through the `chat` tool, or via the required `message` field of `collapse`.
- **Person Chat** is the person's own message, recorded as it is sent. The message
  carries its record's handle: at admission it gets one stamp, written once, as a
  text part of its own ahead of the person's words and after a leading block or
  delta part if there is one: `C3 [<person>] — <ISO ts>`, the header the head
  uses for the record. The stamp is Carto's, not the person's words: readers
  strip it wherever the text is reused. The message keeps that `C` in the head
  and in every view, so there is no separate handle for a person's message, and
  `mark C3` works in the generation it was said in. A message with no record to
  name (an older session's, or one whose record is already gone) carries no stamp.
- **System Chat** is written when a forced automatic collapse happens (context overflow, declined compaction, or recoverable length stop), so both the person and the rebuilt agent see why the context reset.

Chat is not plain model output. Reasoning, plain model text, and tool calls are
never Chat, and are never recorded as Chat.

The one exception is person-initiated: the person may promote a landed plain-text
card to Chat from the transcript. It is recorded as an Agent Chat record and is
the one way plain text becomes Chat.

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

Under §1 there is no schema length limit on entries, and the prompt does not ask
the agent to size them.

Recording pairs with retiring. A reason earns its place only while it governs
a live choice; when it stops governing one, the agent folds it into a record
that keeps it or deletes it. The habits govern what enters the Brain; this
section governs what leaves it, and neither works without the other.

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

Removing a pin does not delete the item. Whoever removes it (an item left out of `collapse`'s `keep`, a lean rebuild, or the person), the
item is unpinned from then on and the next collapse sweeps it to the archive,
once, where the person can restore it. Until that collapse it stays where the
model reads it: in the body if this generation pinned it, and in the frozen head
if an earlier one did, where an apply-now rebuild (§4.1) keeps it in place. An item pinned in an earlier generation
has no store left, so the Brain holds it, unpinned, until that collapse, which
archives it from its pin; a person's message whose Chat record holds the same
words is not archived again as a line. A person's delete mark still wins: the
item is deleted, not archived. An item the person archives or deletes now leaves
at once and is not archived again at the collapse; one archived now from its pin
can be restored like any other.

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

A pin stops a sweep, or the agent's hand. So it exists only here:

- Ephemeral items and files, on the live context layer. An ephemeral item is
  swept by default and a pin is how it stays; a file is pin-only.
- Any item in the archive, a Brain record that was archived included, where the
  pin stops its grace running out (an archived Chat record has none, §3.3).
- A Chat record, on the live context layer, pinned by the person (below).
- An Atlas node, on the live context layer (below).

**A Ledger record on the context layer has no pin.** The Brain is not swept: a
record leaves it only by a mark (§4.1). A pin on a Ledger record would hold
nothing back, so there is no way to place one, for the person or the agent, in
any view. A Brain entry can be pinned once it is in the archive, in the archive
layer.

**An Atlas node may be pinned on the context layer.** The pin has two effects,
and which one it has depends on its author.

- Either author's pin makes an index head (§2.1) hold the node whole. The head
  is frozen (§5.6), so this shows from the next collapse on. In full mode every
  node is whole already and this effect is nothing.
- The person's pin also holds the node against the agent, in both modes, as it
  does for a Chat record: the agent cannot mark the node for archive or delete,
  in `collapse`'s `archive` or `delete`; pinning withdraws the agent's pending
  mark; the agent cannot remove or replace the pin. The agent may still rewrite
  the node's text. The person's own marks still work, and a node the person
  archives carries the pin into the archive. The person places and removes it
  with `p` on the node's row in the Context view, or on a read of the node (§8).
- The agent pins a node by naming its `A` handle, or the handle of a read of
  the node, in `collapse`'s `keep`. It follows the one rule for the agent's pins: a `collapse`
  call removes it unless `keep` lists the node (§4). So the agent holds whole
  only what the next step needs, and the index does not grow back into the full
  Atlas. A collapse the person or the host starts has no `keep` and removes no
  pin. In full mode a node in `keep` writes nothing: the head already holds every
  node whole. The agent's pin does not stop its own
  mark, and the person's pin replaces it.

An update of a node keeps its pin. A pinned node's bytes in the head do not
name the pin: the node is whole, and the state lists the pin with its author
(§5.3); the line of a pin the person placed ends ` · you cannot archive or
delete it`, as a Chat pin's does.

**The person may pin a Chat record on the context layer.** The pin holds the
record against the agent: the agent cannot mark it for archive or delete, in
`collapse`'s `archive` or `delete`, and the tool's error names the handle and
says the person pinned it. Only the person places or removes this pin; a
`C` in `keep` is an error. A pin wins over the agent's pending mark:
pinning withdraws that mark. The person's own marks still work on a pinned
record, with no unpin first; a pinned record the person archives carries its pin
into the archive.

**The person may send a message already pinned: a rule.** `/rule <message>`, in
the workspace's input or in headless, sends `<message>` as any other message,
and its Chat record is written with the person's pin in the same write, so the
agent has no moment in which to mark it. The record holds the message without
the command word. It is for an instruction that must outlast the task at hand:
the record stays in the head's Chat through every collapse until the person
unpins or retires it. Nothing else differs from a Chat record pinned later: the
head does not show the pin, and the state the message arrives with lists it.
The person reads one line naming the record's handle. `/rule` with no message
sends nothing and says how it is used.

The person may pin or unpin any entry that can carry a pin. The agent may pin a
file, an ephemeral item or an Atlas node and may unpin only its own pins; it may
not remove a pin the person placed, and it never pins a Chat record. The agent has no handle on
the archive, so it never pins there.

A pin renders inline on the entry it marks. It is not a record of its own and
takes no place in the prefill's order. A Chat record's pin is the exception: it
is never in the head. The head keeps Chat in conversation order (§5.1), so a pin
in a Chat record's bytes would change that record and move every later one at
the next collapse. A Chat unit's bytes do not depend on its pin. The agent
learns of the pin from the state instead: the full block at a generation's
start lists every Chat pin, a footer or delta lists a pin placed or removed
since the last state (a Chat pin's line ends ` · you cannot archive or delete
it`, so it is not read as an ephemeral pin), and the tool's error names the pin when the agent tries
to archive or delete the record. Kept state is never rendered again.

The state lists every pinned entry and its author (the full block lists them all, a footer reports a change, §5.3).

### 3.3 The archive

The archive is Cartographer's own database under `.brain/`. It is the destination for
everything a collapse sweeps and for ephemeral entries the person archives
immediately (§4.1).

- It holds swept ephemeral items and Brain records marked for archive.
- It holds unpinned items for one collapse period. An item archived during a
  collapse or between collapses is deleted at the next collapse, unless
  it is pinned, restored, or a Chat record (see the next bullet).
- An archived Chat record, the person's or the agent's, has no grace period. It
  remains until the person deletes it or restores it.
- A pinned item in the archive remains until it is unpinned or restored.

Restoring puts an entry back where it came from, as its original type: a Brain
record returns to the Brain and so to the head, and an ephemeral item returns to
the live context. It does not also pin; a pin is a separate action either party
can take. A restored attachment that no longer resolves is marked stale.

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

A new generation starts with the stable instructions and tool definitions,
followed by a fresh projection of the Brain. The parts of the projection that
did not change go first, in the order the previous head held them; the parts
that changed or are new go after them (§5.1). Changed and deleted content cannot
remain in the old prefix. A provider can reuse only
an identical token prefix it still has cached, so even unchanged material after
the first difference may need to be read again. A marker-only start or resume
keeps the frozen projection before the body even when no persistent user message
precedes the agent's work. Ordinary tool rounds and later messages must not move
it or rewrite the already-landed body. State reaches the model only in kept forms that
are never stripped or re-rendered (§5.3), so each request extends the previous one byte for byte,
except for the deliberate rebuilds of a collapse or an apply-now (§4.1). The one-shot plain-text
nudge is no exception: it is kept in the body where it was sent (§5.7).
Cache retention is the server's, not a promise Cartographer can make.

**Nothing outside a collapse removes text.** A deletion is not carried out in
place, and no mechanism that hides an entry from the context is a substitute for
one. Hiding leaves the bytes where they were, and this section would then be
false. The only two ways text goes are a store deleted whole at a collapse, and a
delete applied at a collapse.

Inside a generation, text leaves the context by being swept into the archive,
which is a move, not a deletion. It is deleted when the archive drops it.

While the cleanup of a deletion you or the agent asked for is pending, Cartographer
shows a persistent indicator in the header and a status-line message each time
its state changes; headless prints one line on stderr per change. Archive
expiry and an edit of a record are routine: they show nothing unless their
cleanup is blocked or fails. A collapse that applies a delete mark shows the
notice for the mark, even if an expiry shares it.

## 4. Collapse

Collapse is the gardening operation. It is the only thing that rebuilds the
context, and either party may trigger it. It needs no approval.

A collapse:

1. ends the live context;
2. sweeps every unpinned ephemeral item not chosen for deletion, and every Brain
   record marked for archive, into the archive;
3. deletes ephemeral items chosen for deletion, every Brain record marked for
   delete, and every unpinned archive item past its grace period;
4. places every record the Brain holds into the new context's head, in the
   order §5.1 gives, and returns every entry marked for restore to its place in
   the context;
5. places pinned files and pinned ephemera into the head, in the same order
   (§5.1);
6. removes every exited persistent job (`J`) and its buffered output, unless
   the agent's `collapse` named it in `keep`. An exited job whose output the
   agent has not read (no `bash` call returned it) is spared once and leaves at
   the next collapse, read or not (§5.3). Running jobs stay.

Brain records not marked for archive are never moved. No Brain record is deleted
by a collapse; only a delete deletes.

The system prompt carries the standing facts: the context is short, and a collapse
rebuilds it from the Brain and the pinned items.

A collapse rebuilds the context, and everything unrecorded is gone.

A collapse must not lose live content because it was interrupted. Before creating
its new generation, it records the intended handoff; the handoff becomes committed
in the same transaction as the Brain and archive changes. Recovery keeps the old
store if that transaction did not commit, and keeps the new generation if it did.
When missing or ambiguous files prevent a safe decision, recovery preserves the
stores and reports the problem instead of guessing which one to delete.

**The agent collapses when it is appropriate**, and what makes it appropriate is
that it has finished a piece of work and put what it needs into its Brain. A
short run ends that way: the work is done, the Brain is current, and a collapse
carries the result forward cleanly.

A long piece of work collapses *before* it starts. If a problem needs a lot known
about the project, the agent names what it needs to know in `collapse`'s `keep`,
arranges its context so nothing in it is a distraction, collapses, and then begins — so it works inside a
context built for the problem rather than one it accumulated on the way there.

Either side may collapse at any moment. At an estimated 75% context fill by
default (adjustable in config), the state (a fill line in the footers and blocks from then on, §5.3) warns the agent to prepare the
Brain and collapse before it runs out of room. The percentage is an estimate,
not a guarantee of available output. Below that level the agent is shown no
fullness numbers at all: it collapses at step boundaries, not by how full the
context is, and the numbers return with the warning.

**The agent keeps itself small, and nobody un-sticks it.** The agent is long
running, so a collapse it asks for, or one the model's limits force, is carried
out and the agent goes on by itself: the context is rebuilt from the Brain and
the new generation starts on a state block, with no message from the person.
This holds for every host and for a run that nothing of the person's started,
such as a timed rest waking.

- **The warning.** At an estimated fill reaching the configured collapse warning
  percentage (default 75%) of a known window the fill line says
  `[COLLAPSE NEEDED]` (`[CONTEXT WARNING]` where collapse is not available), in every footer and delta (§5.3) until the context is rebuilt: write what
  you need to continue to the Brain, mark what is obsolete, then collapse. An
  unknown window gets no percentage and so no warning; the fill lines stay
  hidden. When a collapse now would not help — the after-collapse forecast is
  itself above the head limit below, and the agent could change that — the
  fill line says `[COLLAPSE WOULD NOT HELP]` instead, with the forecast, the
  limit and that `collapse` will refuse it. The next line names the largest
  pins the agent placed and says to leave them out of `keep` (reading the lines
  needed instead) and to list finished records in `archive`, then collapse
  (§5.3). An order to collapse there would loop: the new head
  would trip the warning again at once.
- **Limits are the other trigger.** Cartographer uses the signals pi already provides
  and adds no threshold of its own. A recognised provider overflow error, and a
  `length` stop that pi's own check calls recoverable — the response ended below
  the output limit that was intended, so the cause may be the context — ask for
  one collapse. A `length` stop is not proof the context is full; a response that
  ended at the intended limit is an ordinary stop and continues as any answer.
- **Bounded.** A generation that was itself rebuilt automatically and then asks
  to collapse again having done no work, or having started already at the warning
  fill, got nowhere. Collapsing again as usual would build the same head. The
  usual cause is a head too large for the window: whole files the agent pinned,
  read again at every collapse. So Carto does a **lean rebuild** once: an
  automatic collapse that also removes every pin the agent placed. The removal
  and the System Chat record below are written in the collapse's own Brain
  transaction: if the collapse fails, the Brain is as it was, and the failed
  collapse is written to the collapse log. The pins are removed from the Brain,
  so no later collapse brings them back. A removed item goes to the archive like
  any swept item (§3.1), and the person can restore it; an item pinned in an
  earlier generation, which only the Brain held, is archived from its pin. The
  person's pins and the Brain's records (Atlas, Ledger, Chat) stay. The agent
  goes on by itself, as after any automatic collapse, and queued messages of the
  person are carried. A System Chat record in the new head tells the agent that
  Carto removed its pins because the rebuilt context got nowhere, and names each
  removed pin by its handle or path with its size in tokens (or "size unknown"
  when the forecast cannot count it). When a file pin was removed it tells the
  agent to read only the lines it needs instead of pinning whole files; when an
  item was removed, to keep pinned only what the next step needs.

  If the lean generation also gets nowhere, or the agent had no pin to remove,
  Carto does not collapse again. The host says plainly that the rebuild got
  nowhere, names the largest items left in the head with their sizes, and waits
  for the person. What is left is the person's pins, the Brain records, and any
  pin the agent placed again in the lean generation: Carto drops the agent's
  pins only once in a chain.

  A chain is the run of automatic rebuilds that got nowhere. It ends, and the
  next stall may have its own lean rebuild, when the person sends a message,
  when the person starts the agent, when a generation makes progress before it
  asks to collapse, when the person collapses by hand, or when Carto restarts
  (the chain is not kept on disk). A person's message that arrives while Carto
  is judging a stall ends the chain at once: the stalled request is dropped, and
  neither a lean rebuild nor a stop follows from it. The session makes this
  decision, so the terminal UI and headless behave the same. The `J` handles a
  withdrawn request's `keep` exempted are withdrawn with it, for a lean rebuild
  and for a stop. Every lean rebuild, every stop and every failed collapse is
  written to the collapse log (`.brain/collapse-log.jsonl`), with the pins
  removed or the largest items left.
- **Nothing the person said is lost.** Messages queued when the collapse runs,
  and a message whose run the model's limit killed before it was answered, are
  carried into the new generation and are what it starts on. A message sent while
  the rebuild is under way waits for the new session. A paused agent is not
  restarted, but the person's own messages are still delivered.
- **The agent's collapse decides what carries.** `collapse` also takes three required fields, so these decisions are made at the moment of collapsing. `next` names the next step of the plan, or that the work is done; Carto writes it into one Ledger `progress` record that `next` owns, updated in place at every collapse, so it keeps its `L` handle; the `ledger` tool, `archive` and `delete` cannot change it, and the context labels it as set by `collapse`. `keep` lists what the next step needs: after the call exactly these are pinned by the agent; a listed item not yet pinned is pinned, and every pin the agent placed that is not listed is removed; an item whose pin is removed goes to the archive at this collapse (§3.1). A pin the person placed is never removed (§2.4, §3.2). A `J` in `keep` is not pinned: it only keeps that exited job through this one collapse; a running one is unaffected. An exited job with unread output is spared one collapse without it. `archive` lists Brain records (`A`, `L`, `C`) to mark for archive, and the optional `delete` lists records to mark for delete; the collapse the call requests applies them (§4.1). A record in `delete` that is also in `archive` or `keep` is an error, because a deletion cannot be undone. A record the person marked keeps the person's mark, and the reply says so. Every handle is checked first: if any is wrong, the call writes nothing, does not collapse, and its error lists each bad handle and why. A collapse Carto forces has none of these fields.
- **The head limit.** When the agent calls `collapse`, Carto forecasts the head the
  collapse would build — the Brain after this call's `archive` and `keep` and the
  collapse's own marks, pinned files read fresh — plus system, tools and a state
  block, the same sum as the after-collapse line (§5.3). The head limit is 10
  percentage points under the collapse warning (60% for a 70% warning, 65% for
  the default 75%), so the agent has room to work after the collapse; it is never
  below 20% of the window. If the sum would start the next context above the
  limit, the call is refused: it writes nothing and does not collapse. Its error
  gives the forecast percentage and the limit as relative to the warning, the largest items of the head with their handles and estimated
  tokens (each pinned file with its path), the size of each part, and what to do:
  leave out of `keep` the files not needed whole, archive finished records, keep
  fewer, then call `collapse` again. What the person pinned is counted but cannot
  be removed by the agent. The limit is not checked when the window is unknown,
  before any state was rendered, or when what the agent cannot remove (system,
  tools, the state, the person's pins, `next` and the call's own message) is
  itself above the limit, so the agent is never left with no collapse at all. A
  collapse by the person and a collapse Carto forces are never refused.
- **Collapse communication.** When the agent calls `collapse`, it passes a required `message` recorded into Chat so the person and the rebuilt agent know why it collapsed and what comes next. When a forced automatic collapse happens (overflow, declined compaction, or recoverable length limit), Cartographer records a System Chat notice before freezing the new head so both sides see that an automatic collapse occurred.
- **The cost is accepted.** A collapse forced by a limit loses whatever the agent
  had not written to the Brain. Nothing removes unmarked Brain records.

### 4.1 Archive, restore, and delete are marks

Archive, restore, and delete are three separate actions, and each is a mark by
default. Marking applies the action at the next collapse, and the mark can be
changed or withdrawn until then. The agent marks only in
`collapse`, with its `archive` and `delete` fields, which the collapse that call
requests applies.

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
An omit never shifts a handle: the item's `X`, `R` or `S` stays taken and is
reported once on the footer's `gone items:` line (§5.4). The agent has no mark on
an ephemeral item: `archive` and `delete` refuse an `X`, `R` or `S` and say that
this collapse sweeps what is not in `keep` (§5.4).

The person and the agent can both create, edit, delete, reorder, and mark records
of every type the Brain knows, from the workspace as much as from a tool. A record
the person made is a record of its type, in every respect: the agent does not know
the difference, and does not know the person made, deleted, or moved anything. To
the agent, the Brain is simply itself.

Each action can also be **applied now**. Applying an action now changes the
context immediately, which forces a rebuild at that point: the prefill runs
again from the changed entry to the end of the context. The head is untouched, so
applying an action now costs the body, never the head. A Brain
record is in the head, so applying an action on one now rebuilds the head from
that entry: the bytes before it are untouched, and the rest is paid for again.

Marks are visible in the state (§5.3). A mark also carries its author, and only
the person may withdraw a mark the agent placed. An update of a marked record keeps
the person's mark and drops the agent's own.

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

The prefill is what the model reads. It has two regions, in this order:
**head**, **body**. There is no tail: the state the agent sees is kept in the body, where
it landed (§5.3).

### 5.1 Head

The head starts with the system instructions and tool definitions, then the
Brain projection. The projection has five groups: Atlas, Ledger, Chat, pinned
files and pinned ephemera. The default order is that group order, each group in
its own order. The unit of the head is one record: an Atlas note, a Ledger
record, a Chat record, a pinned file or a pinned item. At collapse, a unit whose
rendered bytes are identical to the previous head's goes first, in the previous
head's order; changed and new units go after all of them, in the default order.
So one new Chat record or the collapse's own `next` Ledger record does not move
the rest of its group. A group can therefore be split into several runs. A run
of units of one group sits under the group's title; a later run of the same
group has the title `<group> — continued` (for example `Chat — continued`).

Chat is always in conversation order. Its stable units are the longest leading
run of Chat records that are unchanged and still in conversation order. From the
first Chat record that changed, was removed or was inserted, every later Chat
record goes after the stable units, in conversation order. An edited message is
therefore never read after the messages that followed it. A new record at the end
of the conversation leaves all older Chat stable.

A unit's bytes do not depend on its position, on a count or on another unit. A
unit changes when its record changes, and also when what it shows is read again
at the collapse: a pinned file's text and a pinned `read` result follow the file
on disk, and an Atlas note's stale mark follows its files. This order is frozen
for the generation. For the local
OpenAI-compatible providers, the instructions and tools form the system turn;
the projection is prefixed to the first user turn, so servers can checkpoint the
stable system independently. The projection is context, not a person's message.
The chat template determines the exact order of instructions and tool schemas.

**In index mode (§2.1) an Atlas unit is an index entry.** The Atlas group's
title is then `Atlas — index of what you understand about the project; read a
node by its handle for its text`, so the head itself says what it holds. An
entry is the node's header line as in a full head; the first line of its text,
cut after 200 characters with ` …` when it is longer; one line `… N lines, ~T
tokens in all: read A12`, which says how much the node holds and how to read
it; then the node's link and attach lines. A link or a record attachment whose
target no longer exists (`(gone)` in a full head) is left out of an entry: the
reader of an index cannot follow it, and a read of the node still shows it. A
node whose whole text is one line of at most 200 characters has nothing left
out, so its unit is the full unit, the same bytes in both modes. A pinned node
(§3.2) is the full unit too. An entry's bytes depend on the node alone, as any
unit's do, so the stable-first order above works on an index head unchanged; a
node that changes from entry to whole, or back, is a changed unit at that
collapse.

**Pinned files and pinned ephemera stand for their source, not for a copy of a
read.** A pinned file is the file at the moment of collapse: it is read again and
placed in the head as the file now stands, so the head holds the file, not a
quotation of it and not a stale snapshot. Pinned ephemera is held the same way,
each item under the handle it landed with (`X7`, `R3`, `S2`). A changed file therefore changes the projection
at collapse and may invalidate the cached suffix (§5.5).

**A file's text and a Chat record's text are in the head exactly as written**:
no indent, no line numbers, no quoting, so a line the agent copies from the head
is a line of the file. Each sits under its header line after one length line.
A pinned file's header is `F12 src/a.ts · pinned by …`: its `F` handle, then the
path. It is the bare path when the file has no live handle: a stale pin, a file
that could not be read at the collapse, a file outside the project, or the
project root itself. A Chat record's header is its handle line. The length line is `⟂ N lines` (`⟂ 1 line`
for one), where N is the number of lines of text that follow it. The reader takes
exactly N lines and never scans the text, so a line in it that looks like a
header, a region title, a blank gap or a length line is only text. A file the collapse could not read has
its placeholder line and no length line. A head frozen before the length line
existed is read as it was written, its indented text with the indent removed;
the next collapse rebuilds it in the current form.

### 5.2 Body

Everything outside the head is the body, and the body has no ordering scheme. It
is the live context in the order it actually occurred, one entry at a time:

- regular ephemera (tool calls, reasoning, read calls, plain model text),
- Brain records written since the last collapse,
- new Chat,
- tool results, each led by its stamp (§5.4),
- the person's messages, each led by its Chat stamp (§5.4).

A Brain record written since the last collapse appears here, at the point it was
written. It is shown under its own `A`, `L` or `C` handle, and reaches the head at
the next collapse, not before (§5.6).

Body entries are never gathered into clusters, never sorted by kind, and never
listed by type. They appear where they actually are.

### 5.3 State: the block, the footer and the delta

The state is the agent's dashboard about its Brain and the project. It is **kept**,
never re-rendered per request: each piece is real text in the body, and every
later request sends it unchanged, so each request extends the previous payload
byte for byte (§5.6). State is never re-rendered or stripped from what was sent, and
nothing is appended for a single request; only a collapse or apply-now rebuilds, by design.
It takes three forms:

- **The full block**, `<carto-state>`, rendered only where a generation starts
  (after a collapse), on a start or resume with no person message, and when there
  is no earlier snapshot to compare against. It reports everything listed below
  except the tree, and lists pins as `P <handle> · placed by <author>`: a pinned file by its `F`
  handle when the project's table has one for it, else by path, and a pinned item by its own handle.
- **The footer**, `<carto-state-delta>`, appended once to the last tool result of
  each round and never changed afterwards. While the collapse warning holds it
  carries the context-fill line with the `[COLLAPSE NEEDED]` warning and the
  after-collapse line; below the warning it carries neither. While a collapse
  would not help (§4) the fill line says `[COLLAPSE WOULD NOT HELP]`, and the
  line naming the largest pins comes again only when it changed. Then attention
  lines, and only what changed since the previous footer or block: stale
  entries, jobs, marks, pins, writes, mode, file scope, vision, skills, scratch,
  and `gone items:`, the handles that went away (a result the person omitted
  included). While a job runs, the footer adds one line each time its running
  time passes a mark (every 5 minutes; `jobReminderMinutes` in the global
  config): `J12 "<label>" running 17 min`, with the whole minutes it has run and not the
  mark. Nothing stops a job on its own, and
  nothing wakes a resting agent for it. The footer also names the agent's own output once, on a line
  `your output: X7 reasoning · X8 text · X9 call read → R3`: every `X` above
  what an earlier footer or block already named, each call with the handle of
  its result. A final plain-text turn has no footer and is named by the next
  delta. A message Carto added (a `/use` skill page or a restored
  message) takes an `X` and goes on its own `added by Carto:` line, not the
  agent's output. The `skill` tool's page is a tool result and takes an `R`, like
  any other. There is no positional
  `new items:` list: a result names itself by its stamp, and nothing is
  renumbered, so only what went away needs saying.
  Stale files and pinned files are named by project-relative path, so a handle
  assigned during the round never shows as a change; a path outside the project stays absolute. With no
  baseline it says so. A round gets no footer for a nested or task-made call, an
  abort, or the restart limit, and a near-limit result is cut first (with a
  `truncated` warning) so the footer still fits. The snapshot is stored in the
  result's details (`cartoFooter`), or in a kept entry's data; a reopened session
  walks back to the newest footer-carrying result or kept block or delta entry
  for its baseline. A continuation entry cannot carry data, so a reopen right
  after one starts with a baseline-reset line.
- **The delta turn**: the same compact delta as a user message, for a plain-text
  continuation (§5.7), a sleep wake (§10), and as a leading text part of the
  person's message only when that message finds the agent idle (the Chat record
  never holds it). A message that arrives during a run brings none, since the
  footers already keep the agent current to the last round. A message carried
  across a collapse starts the new generation with a full block (no baseline); a
  message into a reopened session gets a delta. Admissions are
  handled one at a time, in order, because each delta compares against the
  baseline the previous one set. Where no baseline exists, a full block stands
  in for the delta.

The newest block or delta is current; older ones are history. Where a tool
result's text is reused as content (a pin or the head, collapse's archive and
restore, the editor, dumps, the views), its footer is stripped; a result whose
details carry no footer snapshot is never cut. A footer with nothing to say
still comes, empty between its delimiters, since it carries the snapshot. The full block reports:

- **Context fullness** — the server's input and output count for the last
  response, plus estimated tool work added since, and the estimated
  percentage with `[COLLAPSE NEEDED]`, or `[COLLAPSE WOULD NOT HELP]` and a
  line naming the largest pins (handle, path, estimated tokens, largest first)
  when the after-collapse fill is above the head limit (§4). These lines live
  only in the state block and its footers, never in the frozen head. These lines (`context:`, `context fill:`
  and the after-collapse line) appear only when the window is known and the
  estimate reaches the configured collapse warning percentage (default 75%).
  Below it, and while the window is unknown, the model sees none of them: the
  agent collapses at step boundaries, not by fullness, so it is given no
  number to judge fullness by. The person's views show fullness at all times.
- **After-collapse fill** — the percentage the context would occupy if a
  collapse ran now: system and tools, the Brain projection with pinned files
  re-read and records marked for archive or delete left out, and a fresh block.
  The agent's `collapse` checks its head limit (10 points under the warning)
  against the same sum (§4); above it, the fill line's order to collapse
  becomes `[COLLAPSE WOULD NOT HELP]`. Shown beside the fill it predicts, only with the
  warning and only where collapse is available.
- **Tool declarations** — the tools the model is offered are sent beside the
  messages. Their estimated size (name, description and schema as the provider
  receives them) is counted in the system and tools figure, so the fill, the
  after-collapse forecast and the head limit include them.
- **Space breakdown** — by Brain part (Ledger, Atlas, Chat), separately from
  tool work, from the stable system and tool prompts, and from the frozen head
  (the Brain projection and the pinned files' text), which is named rather than
  folded into the system figure.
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
  An exited job is removed at the next collapse, before the new generation's
  state block, unless its `J` is in `collapse`'s `keep` (§4). If the agent has
  not read all its output, that collapse spares it once, like the archive's one
  collapse of grace, and the following collapse removes it, read or not. Output
  is read when a `bash` call returns it to the agent. The person viewing it in
  the `jobs` view does not count as reading it. A job is a `bash` command still
  running at the end of its call's wait, or a command the person started in the
  `jobs` view; a command that exits within its wait leaves no job.
  A job that was started before the agent's last successful `edit` or `create`
  says so at the end of its line while it runs or holds unread output:
  `started before your last edit to <path>`, the path as the agent named the
  file. Its process and that output come from the files as they were before
  the edit. The line states this fact only: it does not say the job uses the
  file. A job started after the edit carries no clause, a refused write marks
  nothing, and an exited job whose output is all read loses the clause. Only
  the last edit is named. The state delta says it once per job, without the
  path, so a second edit adds no line. Writes made through `bash` are not seen.
- **Skills** — when the person has turned skills on for this project (§7), one
  line per skill with its name and description; omitted when none is on.
- **No tree.** The project tree is not in the state, and no tool returns it: it is the person's view (§6.3).
- **Scratch** — one line when it is off (`scratch: off`, with the reason), and one line when the folder holds anything: its path. Omitted when it is on and empty. Whether the folder holds anything is one directory read that stops at the first entry other than Carto's own `.gitignore` and `spills/`, so there is no scan and no cap; the line never carries a count or a size.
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
- **The channel line** — one always-present line stating that all text the agent
  wants the person to see must go through chat, and that plain text is for
  problem solving, metacognition, and self-steering. It is the block's only
  static steering and a deliberate rarity, and it appears only in full blocks, at
  a generation start or resume. It is never in a footer or a delta (owner
  decision), which are for change and attention.

A block or delta is identified by shape, not by announcement. Each uses the same
delimiters every time, and the system prompt names only `<carto-state>`. A
failed render becomes a block that says state is unavailable, so a run still starts. Nothing
in it says that it is not the person's text. It is tagged so it is never mistaken
for Chat and never becomes a Chat record.

### 5.4 Handles

Everything the agent sees carries a short, type-prefixed handle, because an item
whose handle the agent cannot see may as well not exist to it: each Brain record
(`A`, `L`, `C`), each file (`F`) and directory (`D`) in the project, each
persistent job (`J`), and each ephemeral item (`X`, `R`, `S`). A handle is given
once and never moves or is reused. The agent's own output (reasoning, text,
calls) and the messages Carto adds (`/use` skill pages, restored messages) cannot
be stamped without breaking the cache, so they carry their handle by being named
once on the footer's `your output:` or `added by Carto:` line (or the next delta,
§5.3). There is no item in the context without a handle, except these accepted
cases:

- `H` (the system prompt), `Y` (a tool's definition) and `B` (a kept state block
  or delta) are names in the legend that no tool addresses.
- `P` is a label for a pin, not a handle.
- A person's message with no Chat record (an older session's, or one whose
  record is gone) has no stamp.
- The stand-in shown for an omitted result has no handle.
- A pinned file in the head with no live handle (below) is named by its path.

A file the agent has not yet been given a handle for is not an item in the
context; see below.

Handles are what the tools address. A tool names its target by handle; an agent
that wants to pin a tool call, a piece of its own reasoning, or a file does so by
handle. A handle is also how one item refers to another, and how the person and
the agent talk about the context.

**Files are handled by the project's handle table.** Every file and directory
that has been discovered (below) has an `F` (file) or `D` (directory) handle
in a persistent table kept per project in the Brain database
(`.brain/brain.sqlite`; `src/runtime/tree-handles.ts`), shared by every chat and
session of the project. An entry gets its handle once, when it is first
discovered, and the handle never changes. Two things discover a file: the
agent's `read`, `edit` or `create` of it by path (the reply mentions the handle),
and the person's pin on it in the Tree. Browsing, searching and reading in the Tree
discover nothing: the Tree shows a handle on a file that has one, and gives none
(owner decision, 2026-12-22). A file nothing has discovered has no
handle; the agent reaches it by path, and a file is not part of the context until
a result or pin brings it in. Some paths are never given a handle: one outside
the project, anything under `.brain` or `.git`, one that is not on the disk, and
the target of a `read`, `edit` or `create` that failed to find or make it.

- A Brain record's handle (`A`, `L`, `C`) is assigned when the record is first
  seen, from counters that only grow: the number survives a collapse with the
  record, and a number a deleted record held is not given out again. Tree `F` and
  `D` handles are numbered once for the project, in a table of their own, so they
  survive a collapse, a restart and a new chat. A handle
  works as soon as the call that assigned it has finished (in the same round, after that call's result, since calls of one round run in no guaranteed order), and in every later round. Numbers are
  never reused: a path found missing is retired, together with everything under a
  directory, and a path made again later gets a fresh number. A move or rename is
  a delete plus a new file, so the file has a new handle. A path is found missing
  lazily, never on a timer: when a handle is used and its path is gone from the
  disk, when the person deletes it in the Tree, or when the Tree view shows a
  directory whole, does not find a known child there, and the child is also gone
  from the disk (a gitignored child that still exists stays active). A file deleted and
  made again before anyone noticed keeps its handle; "a recreated path gets a fresh
  number" holds once the deletion was noticed. Gaps in the numbering are normal:
  other chats, pins and retired numbers all take numbers. Handles from sessions
  before this table existed are not migrated; they start fresh.
- The agent never sees a database key or a storage-level identifier.
- A tool parameter that names an item takes a handle. An unknown handle is an
  explicit error. For an `F` or `D` handle the text is neutral (a typo, or a handle
  from an older session, which no longer resolves) and says to give
  a path. A retired handle errors too, naming the path it last had; a stale pin of
  the agent's goes at the next `collapse` that does not list it.
- **A path is a fallback, not an alternative.** `read` and `edit` take a handle
  first and a file path second, and `create` takes a path because the file does
  not exist yet and has no handle to give. A resolved path is the same file its
  handle names, and using a path discovers the file, so the reply mentions its
  handle. `collapse`'s `keep` likewise accepts a project path. A real file named like a handle (`F3`) is still
  read by that name when the table has no active handle of that name.

Every durable ID line carries an ISO 8601 UTC timestamp, so the agent can see
when something changed.

**The prefixes.**

| Prefix | Names |
| --- | --- |
| `A` | Atlas node |
| `L` | Ledger entry |
| `C` | Chat record |
| `F` | a file |
| `D` | a directory |
| `X` | an ephemeral item the agent produced (reasoning, plain text, a tool call), or a restored or skill message; pinned or not |
| `R` | the result of a tool call |
| `S` | the result of `bash` |
| `J` | a persistent piped process: a `bash` command still running at its wait |

A Brain record (`A`, `L`, `C`) is marked, and an ephemeral item (`X`, `R`, `S`)
is pinned, never marked (below). Only the person pins a `C`; the agent never
pins a Brain record (§3.2). Three names appear in the
prompt's legend and the Context view and are not handles: `H`
(the system prompt), `Y` (a tool's definition and schema) and `B` (a kept state
block or delta; a footer belongs to its result), which no tool addresses and
nothing prints as a numbered handle. `P` is a label, not a handle: the state
block's `P <handle>` names a pin by the handle of the entry it marks, and no tool
takes a `P`. A Brain entry written since the last collapse has no letter of its
own: it shows under its real `A`, `L` or `C`.

Nothing mints a `T` handle: the project tree is the person's view, not an item, so
it has no prefix. A file has one handle and one letter whether the tree is rendering it, a pinned
copy is sitting in the head, or a tool is being pointed at it. Pinning a file does
not give it a second name.

`S` is a subdivision of `R`: a `bash` result is a tool result, and the shell
deserves its own letter because it is quoted and discussed far more than it is
cited.

**`X`, `R` and `S` are stable, and the transcript and the Context view use one
numbering.** An ephemeral item has no record to hold a number, so each one is
numbered once, from the generation's raw, append-only log, and keeps it:

- An assistant entry numbers its parts `X` (reasoning, plain text and calls, in
  order), then reserves `R` (or `S` for `bash`) for each call's result, in call
  order, however the calls finish. A result's handle is therefore known before
  the result exists.
- A restored message or a `/use` skill page takes an `X` of its own. A restored
  call and its result take an `X` and an `R` or `S`, and the result is stamped.
  The `skill` tool's page is an ordinary result (`R`, stamped). A person's
  message is not numbered here: it is its Chat record (§2.3).
- An omit (the person's edit, §4.1) never touches the log, so it never shifts a
  number. A collapse hands the next generation counters above every number the
  generation used, and a pinned item keeps the handle it landed with into the
  head and through every collapse after, so a number is never reused and the head
  has no separate `X` range.
- The numbers are a function of the log, so a live session, a reopened one and
  the collapse agree. An item pinned before handles were stable has no handle of
  its own and is lettered `X` by the Brain's table.

**A result carries its handle as a stamp.** Its first text part is
`R3 [read] — answers call X9` (the handle, the tool, the call it answers),
written once when the result is stored and never re-rendered, so each request
still extends the previous one byte for byte (§5.6). This covers a failed
result, an aborted one and a restored one. A result cut off by an abort or the
restart limit is stamped, without a footer, when the hook runs; pi-durable may
not run hooks at the restart limit, in which case that result is unstamped. The agent's own output cannot carry a stamp (changing its bytes would
break the server's cache), so the footer names it once instead (§5.3).

**The person's message carries its Chat stamp** (§2.3), after a leading block or
delta part if there is one.

Readers strip the stamps wherever text is reused, as they strip a footer: a pin,
the head, collapse's archive and restore, the editor, dumps and the transcript.
The Context view does the opposite on purpose: it counts the stamps in its token
figures and shows them in its model view, because the model receives them.

The full block lists live ephemeral items by handle and type only, and footers
say which went away, so the agent can select an item without rewriting the
cached prompt body.

**The agent removes ephemera by collapsing, which is an owner decision.** A
collapse sweeps every ephemeral item that is not pinned, and `keep` keeps one.
`archive` and `delete` take only Brain records: an `X`, `R` or `S` there is an
error that says so. `U` handles no longer exist, and `collapse` gives a clear
error for one. Only the person pins a Chat record (§3.2), and a `C` in `keep`
says so.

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

**A pinned read result goes stale when its file changes.** The state says
so, by handle (a file's path in a footer), from the moment the change is seen.

**An Atlas node attached to a file goes stale the same way.** When a file under
an attachment changes, the node is reported stale in the state and is
written back as stale at the next collapse, stored on the entry like a pin.
Staleness is a gentle signal: it blocks nothing, deletes nothing, and asks for
nothing. Its whole effect is that the agent is told its note about that file may
no longer be true.
Only an attachment does this, so the prompt's look step and the `atlas`
description ask the agent to attach a node to the files it describes.

**At collapse, a pinned read result is made true.** The file is read again, and
the result becomes what the file now holds. A pinned slice stays a slice: a read
that took an `offset` or a `limit` is read again with the same `offset` and
`limit`, so the result holds those lines of the file as it now stands, not the
whole file. This is what a pin means here: the
agent keeps its view of that file from being silently out of date, and pays for
it in a fresh read at every collapse rather than in a stale quotation.


### 5.6 Freeze

The prefill is built at collapse and is frozen until the next one. It is never
patched in between.

A Brain write between collapses does not enter the head. It exists as the write
tool's own result in the body, and as a pending write in the state (a footer's `write:` line).

The freeze binds the projection, and only the projection. One exemption, and one
thing that is not a break:

- **Applying an action now** (§4.1) rebuilds the prefill from the changed entry
  to the end. That is a rebuild, not a patch, and the head is untouched.
- **State is prefix-stable.** Kept state (§5.3) is added to the end of the context
  and never rewritten, so it is not a break in the freeze: what is already sent
  stays as sent.

The prohibition that does hold without exception: the frozen region is never
edited in place. No entry already in the context is rewritten, masked, omitted,
or replaced by an overlay. Anything that would have to change there is done at
the next collapse or by an apply-now rebuild.

### 5.7 The state is the continuation

There is no separate nudge and no "you are not done" message. A reply with no
tool call does not end the run: Carto continues it with a state message as the
next turn, and the agent reads the current state and acts. The agent ends its
own run only with `sleep` or `collapse`. A collapse ends the run, but the rebuilt
generation starts again on its own (§4), so only `sleep` (§10) makes the agent
stop and wait. In a round that mixes calls, the run ends only if a call really
asked to end it: a `sleep` or `collapse` that failed, or was not offered, asks
for nothing.

- It arrives as a user-role message. A system message cannot start a turn.
- A plain-text continuation carries the compact delta (§5.3), a full block only
  when there is no baseline. A generation start after a collapse, and a start or
  resume with no person message, carry the full block.
- It is kept, not removed after use: the agent sees each one where it landed, and
  the newest is current, so nothing is re-rendered per request.
- One line may follow the state text: the one-shot plain-text nudge. It is not a
  message of its own. When a final answer is plain text and calls no tool, in a run
  that has not called `chat`, its continuation carries this line. The line says
  the person cannot see plain text, so call `chat` or sleep. In a generation
  without `sleep` (§10) it says only to call `chat`. Text beside a tool call is
  mid-run work and is never nudged; when it was an answer, the rest until the person
  writes catches it instead (§10, "A rest that would leave an answer unseen"). The
  nudge is given at most once per run. It is part
  of the continuation's kept message, so it stays where it was sent, and every later
  request carries it unchanged.
- It guides rather than coerces: condition-triggered guidance reflects
  observed live state without blocking tool calls or imposing rigid phases (§1).
  Available actions are capability-aware; future task roles must supply their
  own context and warning lifecycle rather than inherit direct Cartographer's collapse.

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
do the same. The state reports the current scope to the agent. This is not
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
`.brain` wall as text reads. Image input is enabled per llama-swap model from
either of two signals: the server's `/v1/models` listing entry advertising
`architecture.input_modalities` containing `"image"` (the OpenAI-compatible
field; a top-level `input_modalities` also counts), or the model's exact ID
(not `llama-swap/` prefix) listed in `visionModels` in `~/.carto/config.json`,
for example `"visionModels": ["my-vision-model"]`. A server in `localProviders`
(§11.2) has a `visionModels` list of its own. Either signal alone enables
image input; the allowlist keeps working for servers that advertise nothing.
Models with neither signal are treated as text-only; this is not proof they
lack vision. The person is responsible for selecting a vision-capable model and
configuring its server correctly. Model switches, catalog refreshes, and restarts
preserve this mapping. The state reports the current model's enabled/disabled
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

### One Carto on a project at a time

A project has one Carto. Starting a second one on it, in the workspace or
headless, is refused before anything of the project is read or changed: the
error says that Carto is already open there, names the process and since when,
and the exit code is 1. The first one is not disturbed. A Carto that is just
closing gets a second to finish. When Carto ends in any way, a crash included,
the project is free at once. After a wipe the project still belongs to the Carto
that wiped it, and one that tried to start meanwhile is refused. The reason: a store has one writer, and a second Carto takes over
the unfinished run, answers it too, and makes the first one fail.

Closing does not wait for the agent's work, whether the person closes Carto or a
signal ends it (the terminal window was closed, say). A command that still runs is stopped
with the jobs, and when Carto is opened again the agent reads that the call was
interrupted and may have partly run.

### Wiping a project session

The person may permanently wipe all Cartographer state for this project using the
workspace palette or `/wipe`, or `/wipe` in headless mode. The workspace asks
them to type `WIPE`; headless asks for `/wipe confirm` as the next nonempty
line. Cancelling or an unarmed confirmation does nothing. The warning names
`.brain` and the scratch folder `.scratch/carto/` and the scope of deletion. The
live run, jobs, generation store and Brain are closed before the host removes the
project's entire `.brain` directory,
including the Brain, archive, all generations, project settings and the project's
tree-handle table (so `F`/`D` numbering restarts from 1 afterwards), and removes the
scratch folder `.scratch/carto/` (its `spills/` subtree included; `.scratch/` itself
stays, possibly empty). The two removals are independent — neither needs the other
to succeed first — and the order is not atomic: a failed removal of `.brain` leaves
the scratch folder already gone. Scratch entries that cannot be removed are left in
place and their paths are reported in the wipe's error; nothing is thrown for them,
and `.brain` is removed anyway. A missing scratch folder counts as success. A
`.brain` the wipe would refuse — a symlink or non-directory — leaves the scratch
folder untouched too. Cartographer stays
open and starts a fresh session with default project modes and a fresh scratch
folder. No old conversation, archive, queued input, job or transient UI state is
carried across. Project files and
global configuration outside `.brain` and the folder Carto made at `.scratch/carto/`
are not touched. A symlink or non-directory
`.brain` is refused, and failures are reported rather than reported as success.
Deletion is not a guarantee of secure erasure from backups or storage media.

The person may also clear only the agent's scratch folder — a workspace palette
entry, or `/scratch clear` in headless mode, confirmed like a wipe: everything
in `.scratch/carto/` is removed and the folder is recreated empty, and the
running session is unaffected.

### 6.1 Read only mode and edit mode

Cartographer is always in one of two modes. A toggle in the workspace switches between
them; headless `/mode read-only` and `/mode edit` set them. The person sets it;
nothing else does. Read-only/edit and strict/relaxed are independent and are
stored in that project's `.brain/settings.json`, surviving restart and collapse.
New projects default to edit and strict. The same file holds the enabled skills
(below) and the sleep setting (§10); each is written only when it differs from
its default, so a project that changes none keeps the file it always had. A failed settings write leaves the live
mode unchanged; malformed settings are reported rather than silently discarded.

- **Edit mode** is the default. The harness enforces nothing, and the agent edits
  as it works.
- **Read only mode** means the agent makes no destructive change to the project.
  The harness enforces this at `create` and `edit`, except for paths inside
  the scratch folder (§6.4), and nowhere else.

**The tools stay offered in both modes.** Withholding them would mean
re-defining the schema between collapses, and the head is frozen (§5.1, §5.6):
the schema changing is a head byte changing, which forces the whole prefill to be
paid again. So `create` and `edit` remain in the tool set, and in read only mode
they return an error telling the agent not to make edits or any other destructive
change while the mode is on, unless the path is inside the scratch folder.

**The mode is stated in the state**, as `[READ ONLY MODE]` or
`[EDIT MODE]`: in the full block, and a change in the next footer or delta as a
`mode:` line, so the mode costs almost nothing to report and nothing is broken by it changing.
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

The project tree is a file browser for the person: they find any file of the
project in it, read it, open it in their editor, pin it, or delete it. It marks
which files an Atlas node is attached to, so it is also a map of what the agent
understands. It is not in the state block, and the agent has no tool for it. The agent
lists files with `bash` (`rg --files`, `ls`) and names them by path. (Owner decision,
2026-12-21: a model that works well in a shell does not need a second way to list
files.) The keys are in §8.

**The first screen.** Every entry of the folder the tree starts at has a row. The
folders among them are then opened a little in turn, until the pane is full. A folder
that is cut short ends with a row that says how many entries are left out, and a
closed folder shows how many it holds. `enter` opens the folder under the cursor
whole, in place. There is no limit on depth, on the entries of a folder or on the
entries of the project, and there are no pages, so every listed file can be reached.
`>` starts the tree at the folder under the cursor, or at the folder of the file under
it; `<` goes one folder up, never above the root, and the cursor stays on the folder it
came from. The place is kept until Carto ends, through a collapse too. When
the folder the tree starts at is deleted, the tree starts at the nearest folder above
it that exists.

**What is listed.** Entries git ignores are left out until `i` shows them. `.brain`
and `.git` are never listed. A symbolic link is a leaf. The size of a folder, and the
number of files in it, count what is listed; a size prefixed `>=` is a lower
bound, because something in the folder could not be read. A row also shows what git
says of the file.

**Search.** `/` searches the paths of the whole project, wherever the tree starts. A
path matches when it holds every word as typed; only when none does are the letters
matched loosely, in order. The matches are shown in the tree, under their folders, with
the cursor on the best one. The best 500 are shown, and the header says how many there are.

**Reading.** The detail shows the facts of the entry, then the file's text, up to
256 KiB. A file that is not text says so, and a text cut short says so. Control
characters and escape sequences in a file are never sent to the terminal.

**Deleting.** The first `d` changes nothing on the disk: it asks, and says what will
happen. The second `d` deletes. It counts only when the question has stood for 0.7 s with no
`d` pressed, and no other `d` follows within 150 ms: a held key repeats, and few
terminals say so. The panel says when the question can be answered. A `d` that comes too
early puts the question again, so one long press and quick presses in a row delete
nothing. Any other key, a click in the list or a moved cursor takes the question back.
The entry goes to the trash through `gio trash`. When there is no trash, the
question says that the delete is for good. When the trash refuses, nothing is
deleted, and the person is asked again, this time about a delete for good; that question
must stand for 2.5 s before a `d` answers it. An entry that is on its way to the trash is
not deleted a second time. A folder is
counted again when the question is put: until that is done it says "everything in it",
then how many files are in it, and whether it holds ignored entries, a `.git` or a
`.brain`, which the tree does not list. The project itself, `.brain`,
`.git`, and anything outside the project, also through a link, cannot be deleted
here. Of a symbolic link the link is deleted, not its target. The deleted entry's
handle is retired, and its pins are removed, the person's and the agent's: with a folder,
the pins of every file in it. A second status line says so, or why a pin stays. (Owner decision, 2026-12-22.)

**Handles.** The tree reads the project's handle table (§5.4) and shows a handle on an
entry that has one. Only a pin assigns one. A folder shown whole retires the
handles of its missing children, on the two-condition test of §5.4; a folder cut
short, a search and the pinned files do not. When the table cannot be read, the tree is
shown without handles and the status line says so.

**The walk.** Folders on screen are read when they are shown. Everything else is read by a walk in
the background, which works in slices of about 8 ms, so keys and drawing do not
wait for it. Search, the pinned files and the figures of a closed folder use what
the walk has found, and fill in as it goes on. It runs once at startup, and
again as the Tree is used; the sidebar shows `—` until its figures are known. Git
is asked in the background too.

### 6.4 Scratch

The scratch folder, `.scratch/carto/`, is inside the project and outside the `.brain`
wall: the agent's `read`, `edit` and `create` reach it like any project path, in
either file scope. A read result of one of its files can be pinned. It is for what
the agent makes to find something out and does not keep: probes, one-off scripts,
captured output. Everything in it is the agent's, and survives collapses, restarts,
crashes and power loss; it is removed only by a wipe. Wipe removes the whole folder;
`.scratch/` itself stays, possibly empty. Nothing of the Brain lives in it. The
scratch folder's own `.gitignore` of `*` hides its contents from git; the project's
`.gitignore` is not changed. Cartographer does not track copies of deleted text the
agent makes in scratch or the project; scratch's own bound is a wipe. In this
section "scratch" is the agent's folder; the person's temporary edit files are
"scratch copies" (§8).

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

It is also where the things that cannot be enforced are said: the person sees
only what the agent sends through `chat` and its plain text is private; the agent
writes a thing down when it learns it;
and it works in a six-step loop (look, plan, build, use it, record, tidy), with a
collapse after planning and after each tidy, where `collapse` names the next step,
what to keep, and what to archive. It repeats steps 3
to 6 for each step of the plan, and after a collapse resumes from the Ledger, not
from step 1. It never skips a step of the loop, not even to be more efficient.
The loop is for work the person asks for: the prompt says a question is not
work, so the agent answers it in `chat` and changes nothing unless asked, and
that line comes after the no-skipping line so it is the last word on the loop.
The record step asks for evidence beside each claim: what is done, how the agent
knows (the command and what it printed), what it did not check, and what might
break; an untested cause is called a guess. Before that, it asks the agent to take
its own throwaway code out of the project and to delete the large copies it made
in scratch and no longer needs, but to keep the tests, its one tool, and anything
it is not sure is its own. It also asks for a check to be run again before its
result is quoted, when the code or the check changed after it ran. The clean-up
comes first because it is a change too. A record outlives the run it came
from, and a later generation reads it as a fact. The tidy step asks the agent to
correct in `chat` what it said wrongly there, and to archive the wrong record with `collapse`,
because a Chat record stays in the head until someone archives it. Before the
agent says the work is done, it reads what the person asked for again, in the
person's own words and not in its notes, and names each point it did not check
or did not meet.
The record step also asks the agent to commit what the step changed when the
project is a git repository. The prompt asks
the agent to split the work into steps it can build and check one at a time, and
to build only the next step. It says a step is one part, such as one function or
one section, also when every part goes in the same file. It asks a new file to
start as a skeleton and grow by one step per `edit`, and gives the reason: a
long write comes out with mistakes. It names no number for a step, and it leaves
the advice on when and why to use a tool out of the tool descriptions.

In index mode (§2.1), and only then, the prompt has one more paragraph, after
the one on handles: the Atlas in the context is an index that shows each node's
title and first line; the agent reads a node by its handle before it relies on
it or rewrites it; and it starts each node with one line that says what the
node holds. No tool description can say this, because it is about what the head
shows, not about a call.

**A tool names its target by handle** (§5.4). That is the addressing scheme every
tool shares, and it is why every item in the context carries one. A file may also
be named by path: `read` and `edit` prefer the handle and fall back to the path,
and `create` takes a path because the file it makes has no handle yet. `read`,
`edit` and `create` by path mention the file's handle in their reply, and
the handle works once that call has finished.

| Tool | Does |
| --- | --- |
| `chat` | Writes one Agent Chat record: something declared person-facing. Headless prints it on stdout as soon as it is said, also while the run goes on; when whoever reads stdout has gone, the run goes on without them. |
| `atlas` | Creates or updates one Atlas node, optionally linked to other nodes and attached to a reference. A new node needs `title` and `text`. An update (with `handle`) keeps everything the call leaves out: title, text, links, attachments; `links` or `attachments`, when given, is the complete new set, and an empty list clears it. `append` adds a line after the existing text; `text` and `append` together are an error. A call with `handle` and nothing else writes nothing and returns the node, as `read` with that handle does. In index mode (§2.1) the description also says that the index shows a node's title and first line, so that line should say what the node holds, and that `text` replaces the whole text, so the node is read first. |
| `ledger` | Writes to the Ledger: a goal, note, question, instruction, or progress. A new record needs `kind` and `text` and is open unless `status` says otherwise. An update (with `handle`) keeps everything the call leaves out: kind, text, status, answer; `answer` with no `status` makes the record answered. `append` works as in `atlas`. |
| `read` | Reads a file by handle, or by path, from a start line, for a number of lines; the reply mentions the file's handle. An Atlas handle returns that node: the unit a full head holds, with its whole text, links and attachments, in both modes (§2.1). A file that really has that name is still the file; an `A` handle no node has is an error that says so. `offset` and `limit` do not apply to a node. Only in index mode does the description name Atlas handles. |
| `edit` | Applies ordered text replacements to an existing file, named by handle or by path; the reply mentions its handle. Never creates, never replaces a file whole. Errors in read only mode, except in the scratch folder. |
| `create` | Writes a new file, at a path; the reply mentions its new handle. Refuses a path that already exists. Errors in read only mode, except in the scratch folder. |
| `bash` | Runs a command inside the project, or types a line into a running job (`J`); with `job` and no `command`, reads the job's new output. `wait` asks for a longer wait, and `until` waits for a text in the output or for the process to end. A long wait that only reads a running job is refused once for that job, when the agent did nothing else since it started (§7 "Work first"). A command still running at its wait is not killed: it becomes a job, lives in host memory, and is shared live in the `jobs` view. Running jobs survive collapse; an exited job leaves at the next collapse (the one after, if its output is unread), unless its `J` is in `collapse`'s `keep`. |
| `skill` | Returns the page of one skill the person has turned on, by name. |
| `collapse` | Ends the context here and rebuilds it from the Brain, recording a required Chat `message` to the person. Also requires `next` (the next step, kept in one Ledger record that nothing else the agent has can change), `keep` (exactly what the agent has pinned after it, an Atlas node by its `A` handle included (§3.2); the person's pins stay; a `J` keeps that exited job through this collapse; an exited job with unread output is spared one collapse anyway) and `archive` (`A`, `L`, `C` records archived at this collapse, not a Chat record the person pinned); either list may be empty. The optional `delete` lists records to remove for good at this collapse, under the same rules; the agent says in `message` what it deletes, and a record that `archive` or `keep` names too is an error. The next-step record named in `archive` or `delete` is left out, not refused: this collapse writes it again. A bad handle in any list writes nothing and is listed in the error (§4). A collapse whose new head would start above the head limit (10 points under the collapse warning, never below 20% of the window) writes nothing, and the error lists what takes the space (§4). |
| `sleep` | Waits: forever, for a number of seconds, or, with `job`, until that job exits or (with `until`) prints a line that contains a text, `seconds` at most (§10). With no argument it is refused once in a run when the person's last message has no chat reply and the agent wrote plain text (§10). With `job` it is refused once for that job, when the agent did nothing else since it started (§10). Offered only in a generation whose snapshot of the sleep setting is on (§10). |

`read` and `edit` are taken from the durable package. Cartographer supplies
their descriptions and scopes file access according to the person’s selected
mode; it does not write a file layer beside them. `bash` is Cartographer's own,
because the package's shell kills a command at its timeout.

**There is no `pin`, `mark` or `tree` tool** (owner decision, 2026-12-21). `keep`
pins, `archive` and `delete` mark, and `bash` lists files, so the three were
second ways to do one thing. In 48 logged generations of the main local model
they were 45 of 2,130 calls. The person's own pins, marks and Tree view are
unchanged. The agent therefore pins and marks only at a collapse; a pin it has
stays through a collapse that Carto forces.

**`bash` may read and change project files.** Its description used to forbid it.
A capable model makes one change across several files with one script, which
costs one round instead of one per file. `edit` stays the safer tool for an exact
change in one file, and only `read` shows an image. A change made through `bash`
is not checked by read only mode (as before), and does not set a job's
note that it started before the last edit (§5.3), which only `edit` and `create` set.

**A call that repeats a parameter is refused.** A model sometimes writes one
parameter twice in a call, and the server's parser keeps both as one string with
the markup between them (`</parameter>` then `<parameter=text>`). A call whose
argument holds that seam is an error that names the argument and asks for the
call again with each parameter once; nothing is written or run. File text and a
shell line may hold any markup, so `read`, `edit`, `create` and `bash`'s
`command` are not checked.

- **`read`** takes a file's handle, or its path, and optional `offset` and
  `limit`.
- **`edit`** takes a file's handle, or its path, and a list of `oldText`/`newText`
  replacements, each matched against the original file, not against the result of
  the one before. The package applies them all or nothing and refuses a file that
  does not exist. Editing an existing file is the only thing it does. Cartographer adds
  the handle: it resolves the handle to the path before the package sees it.
- **`bash`** takes `command`, and optionally `job` and `wait`. Without `job`,
  `command` starts a new process in the project root, in the project's
  environment (`TMPDIR` is the scratch folder when there is one). Its stdin is
  an open pipe, so a command that reads input when given no file (`rg pattern`
  with no path) waits for it.
  With `job`, `command` is typed into that job's stdin as one line; an empty
  `command` types nothing and only waits for new output; exactly `^C` sends
  SIGINT to the job's process tree (a `^C` right after the agent's last `^C`,
  no typed line or `^D` between, sends SIGTERM, then SIGKILL); exactly `^D`
  closes its stdin. A job's process tree is its process group and every
  descendant that left it for its own session or group (headless Chrome, a
  daemon), by that descendant's group; the descendants are read before any
  signal, and ones seen once are remembered with their start time, so one
  whose parent has died is still reached and a reused pid is not. Every
  command is also spawned with `CARTO_JOB` in its environment, a tag of this
  Carto run (its pid and a random part) and of the command, which every
  descendant inherits; on Linux and Android a scan of the person's own
  processes' `/proc/<pid>/environ` finds each process carrying the job's tag,
  one reparented to PID 1 included. Where the person's systemd (254 or newer) can make groups
  (looked for at the first command, again when they are gone, and again a minute
  after none were found), every command also runs in a group of its
  own, `carto-<tag>.scope`, and each process in that group is found too. When a
  machine runs out of memory, the kernel ends the largest program and systemd the rest
  of its group: the command goes down alone, and not the terminal pane with Carto in
  it (VoidRoids, 2026-12-22). A command that ran for a second or more and ended so has a
  last line that says it, whatever its exit code. Carto sets no memory
  limit itself, and has systemd forget the group of a command that failed so or was
  stopped.
  Without systemd (a phone, macOS) commands run as they did. A process found only by the
  tag, the group or by a
  remembered link is never signalled when it, or a process under it, has a
  controlling terminal (a tmux or screen server, an editor); the running
  job's own group and its live tree are signalled as they are. Stopping a
  running job sends SIGTERM, then SIGKILL after 250 ms while it still runs;
  if it exits within that grace, only what left its group gets the SIGKILL.
  An exited job that left programs running (by its tag or a remembered link,
  without a terminal, and neither a running job's process nor above one) is
  not removed by the collapse: it stays, its line in the state and the
  `jobs` view says `N programs left` (one per process group), counted at each collapse sweep and
  when the `jobs` view opens, never on a timer. Stopping it (`^C` to it, or
  deleting it in the `jobs` view) sends them SIGTERM, then SIGKILL after
  250 ms; once none is left, the usual collapse rules apply. Carto's end
  sends SIGTERM, then SIGKILL after 200 ms, to every running job's tree and
  to every process still carrying a tag of its run (one left by a command
  that exited within its wait included), except one holding a terminal. A
  process tagged by an earlier Carto run is never matched. A program that a
  separate daemon owns (`docker run -d`) is not in the tree and stays. The
  tree comes from `/proc` on Linux and Android, from `ps` elsewhere, where
  there is no tag scan and only parent links are followed; where neither
  works (Windows), only the group is signalled.
  `wait` is how long the call waits, in seconds. A call that names none waits
  the default wait: 10 seconds, `bashTimeoutSeconds` in the global config. A
  call may ask for more, up to the longest wait: 600 seconds,
  `bashMaxWaitSeconds` in the global config, never below the default wait. The
  default stays short because a call that waits stalls the agent; the longest
  wait exists because an agent that cannot wait for a build or a server polls
  the job again and again, or starts `sleep` commands to pass the time.
  *Work first.* A wait is for when nothing else can go on. An agent that
  waits for every long command does one thing at a time, and the person
  watches it do nothing (2026-12-21: Qwen4 held five turns of 1.5 to 2.5
  minutes on one check, and after "couldn't we be doing something while we
  wait?" waited on the job, then rested on it). So four things send it to
  other work. The description says that a call that waits holds the whole
  turn, and to let a long command become a job and go on with work that does
  not need its result. The status line of a new command that became a job
  ends `Go on with work that does not need its result: the state names J<n>
  when it exits.` A new command that asked for more than the default wait
  and held the turn 30 seconds or more gets one more line after its status
  line: `(this call held your turn for <n> s. Send a long command with no
  `wait` and no `until`: …)`; not when the person's message ended the wait. And a long wait
  that only reads a running job is refused once for that job, when the agent did nothing
  else since the job started: a call with
  `job`, no `command`, a wait longer than the default, and either an `until`
  whose text is not already in the unread output, or no unread output, answers `Not waiting: J<n> keeps running without you,
  and the state names it when it exits. First do work that does not need its
  result. Do not read J<n> again and again, and do not start a command to
  pass the time. If nothing else can go on until J<n> ends, send this call
  again.` It is a plain result, not an error; nothing is read and the job is
  not touched. The next wait on that job is made, by `bash` or by `sleep`
  (§10), which share the one refusal, so it cannot loop and an agent with
  nothing else to do loses one call. Any tool call made since the job started counts as
  other work, except a call into a job, `sleep`, `chat` and a command that begins with
  `sleep`. A call sent in the same message as the start does not count when it begins before
  the command has become a job. An agent that has done the other work is not asked to do it (2026-12-22: Qwen4 was
  refused six times in an hour, four of them after other work, and took it that waits were
  not allowed). Not refused: a new command with any
  wait (the note is its only cost), a read at the default wait, a read with
  unread output and no `until`, or with an `until` whose text that output
  already holds (both return at once), a line typed into a job, a read of an exited job. The refusals are held in the job table, in
  memory, and end with the Carto process. A
  `wait` below 0.5 seconds counts as 0.5 (or the default wait, if that is
  shorter), so even `wait: 0` gives a command a moment to finish. A new
  command returns when it exits or at the wait; a call into a job returns when
  new output settles (quiet for 150 ms), when the job exits, or at the wait.
  `command` is optional with `job`: a call with `job` alone types nothing and
  returns the job's new output, as an empty `command` does. A call with neither
  a `command` nor a `job` is an error that names both.
  `until` makes the call wait for one thing: a text, or the end of the process
  (`until: "exit"`). The text is matched exactly, as a part of one line of the
  output the call returns (a line not yet ended counts; for a job read, the
  unread output counts). With `until`, quiet output does not end the call, and
  a call that names no `wait` waits the longest wait. The call returns when
  the text is seen (and the output then goes quiet for 150 ms, so the rest of a
  burst comes with it), when the process exits, or at the wait. A new command
  that returns at its text is still running, so it is a job. The status line
  says what `until` came to: `The output contains "<text>".`, `"<text>" did
  not appear within the <n> s wait.`, `It did not exit within the <n> s wait.`,
  or, after an exit without the text, `exited (<code>); "<text>" did not appear
  in the output`. A wait that ended without its text never reads as success.
  A job read that asked for a wait longer than the default with no `until`,
  and came back at the first new output in under half that wait, says so
  (`This returned as soon as there was new output, not after <n> s: …`), so
  the agent does not take the time as passed.
  A wait longer than the default ends when the person sends a steering
  message: the call returns what it has, the status line adds `The wait ended
  early: a new message arrived.`, and the process stays a job. A call at the
  default wait is not cut short. The result is the output the agent has
  not yet seen, then one status line: `exited (<code>)`, or `still running as
  J<n>` with how to continue. When the process is still running and silent (a
  new command printed nothing since it started, or a job printed nothing since
  the line the agent typed), that line adds `no output yet` (or `no output
  since your input`, when the job printed before) and that it may be waiting for input:
  type into it, or `^D` closes its input. When the command ends in a pipe into `tail`, `sort` or
  `wc`, the line says instead, at the start, after a missed `until` and at a read that finds
  nothing, that what goes through it shows only at the end and that `until` cannot see a text in
  it. Of such a pipe in the middle of a command it says so of a part, and only while the job has
  printed nothing. For a new command it adds that an exit code of 0 (or a `$?` asked for after the
  pipe) will be that program's. Not counted:
  `tail -f`, `tail -n +2`, a pipe in quotes (but for `sh -c '…'`), in `$(…)` or in the body of a here-document, and one whose
  result goes to a file while the command goes on. When such a job exits with 0, the line adds whose code it is: `exited (0) (the exit code of `tail`, not of the command before it)`.
  The description says not to pipe a long command through `tail`.
  When a pipe in the command ends in `head`, and the call returns at least as many lines
  as that `head` lets through, the result says so on a line before the output:
  `(`head` may have cut this at <n> lines: something you do not see here can still be
  there)`. With several, it names the smallest that can have cut. Not counted: `head -c`,
  `head -n -5`, a `head` whose output goes to a file or into another pipe, and the
  exceptions for `tail` above, a count that is not a plain number (`head -$N`), and a pipeline of
  only searches and listings (`rg`, `ls`, `git`, …), where a few lines were wanted. The cut leaves no trace of its own (VoidRoids, 2026-12-22:
  ten passed test files hid the one that failed, and "it passes now" was reported twice).
  The description says not to pipe a build or a test run through `head`.
  A process still running at the wait is never
  killed: it is spawned into the job table and stays there as its `J`; one
  that exits within the wait is removed at once and leaves no job. A job that
  does not exist is an error that lists the jobs; with a `command` that is not `^C` or `^D`, it adds that
  nothing was run and that a new command leaves `job` out. An empty `command` reads an
  exited job like a running one: its unread output, then its exit. Typing a
  line into an exited job is an error that lists the jobs; its unread output
  comes with it. Output beyond the result's bounds
  is cut to its end and spilled whole to a file whose path is reported; a job
  buffers its last 2000 lines. The name is the one an agent that has used a
  coding tool before already knows.

**Skills are pages the person turns on.** A skill is a folder holding a
`SKILL.md` in the Agent Skills format: frontmatter with a `name` and a
`description`, then a page that teaches the agent a tool or a way of working.
Cartographer looks for them under `~/.carto/skills/` (to a depth of five folders, so a
cloned repository of skills works as it is) and in the `skills/` folder it ships
with; when two have the same name, the person's is used. The person turns a
skill on or off per project, from the palette or with `/skill <name>` in
headless; the names are kept in the project settings. A skill that is on has one
line in the full block and a change is a line in the next footer (§5.3); the agent reads its page with `skill`. The system prompt tells it to look at
the skills before it starts a step, because a list alone does not say when to use it.
Nothing about a skill is in the frozen head, so a toggle takes effect at the
agent's next request and rebuilds nothing. A skill's page is an ordinary tool
result in the context. The agent cannot turn a skill on or off.

**A skill can also be called once.** The person sends a message with a skill:
`/use <skill> <message>`, or `u` on a skill in the skills view, which arms it for
the next message sent. Cartographer places the skill's page in the context as an entry
of its own, under one line saying what it is, and the person's message follows as
a separate entry. The page is an ephemeral item like any other (§3.1): it takes an `X` (named on the footer's `added by Carto:` line, §5.3), it has a
handle, it can be pinned, archived or deleted, and a collapse sweeps it unless it
is pinned. Nothing goes in the head and the skill is not turned on. If the page
cannot be placed, the message is not sent.

**The skills view** (§8) lists every skill found, grouped by the repository it
came in (`owner/repo`, the first two folders under `~/.carto/skills/`), with the
selected skill's page below the list. `space` turns the selected skill on or off
and `u` arms it for one message. The sidebar row shows how many skills are on
out of how many were found.

Cartographer ships these skills in `skills/`:

- `last30days` describes the `last30days` research command; the command itself
  is installed by the person.
- `delete-comments` is a procedure to sort code comments, delete or move them,
  keep the one-line ones that say what a declaration promises, and keep other new
  ones out with a lint rule.
- `running-apps` teaches a small model to run one instance of an app at a time,
  to read its output, and to stop it.
- `lean-reading` teaches a small model to find code with `rg -n` and read only
  the line range it needs, instead of pinning or keeping whole large files.
- `proof-before-done` teaches a small model to run the build and tests, and quote
  the result, before it tells the person that work is done, and says what a
  result proves and what it does not.
- `cli-tools` names the command-line tools to use in `bash` for searching, for
  one change in many files, for data files, timing and Rust tests, each with an
  example and the plain tool to use when it is not installed.
- `tests-audit` teaches a small model to go through a project's tests one part at
  a time, to keep each test that catches a real break, and to remove or merge the
  rest without losing the only guard for one.

**Creation is separate from editing.** `create` writes a file that must not
exist and refuses a path that already does. The package's own `write` tool
creates *or* overwrites, and overwriting is the capability Cartographer does not offer.
A whole-file replacement is a rewrite, not a step toward a goal, and it discards
text the agent never read. Because `create` refuses an existing path, editing
again means `edit`, whose replacements must match the file exactly, so with
these two tools a file's old contents pass through the agent's context before
they are replaced. A script in `bash` has no such guard.

**Replacement is not the same as deletion.** `edit` is what refuses to replace a
file whole; nothing stops the agent from deleting one. `bash` runs commands,
including whatever removes files. So a file can be deleted and recreated, and its
previous contents then exist only in git.

The filesystem rule is therefore about what the tools are *for* — creation is one
call, the narrowing of a file is another — not a boundary the filesystem
enforces against `bash`.

**Atomic is an intention, not a mechanism.** Nothing enforces it, and no tool
refuses a change for being too large. It is what the agent is asked to aim at:
the prompt asks the agent to split the work into steps it can build and check
one at a time, and to build only the next step. It says a step is one part,
such as one function or one section, also when every part goes in the same file,
and that a new file starts as a skeleton and grows by one step per `edit`,
because a long write comes out with mistakes. It names no number for a step,
because a step the agent can check on its own is one it can describe, verify,
and undo, and a larger one is not.

Because it is an intention, it is checked by reading the work, not by the tools.
Neither the spec nor the runtime supplies a size limit to enforce in its place.

## 8. Workspace

**The screen is panels on black.** Every region (each group of the sidebar, the
open view, its detail, the message box, the context bar, an overlay) is one kind
of thing: a true black panel with a thin rounded border. The border carries what
the panel says about itself, so no view spends rows on a header: what it is and
any filter at the top left, a figure or a state at the top right, something about
to happen (such as an armed `!`) at the bottom left, and keys that work in it at the bottom
right. When a top border is too short, the title is cut first and then the figure
goes; in a bottom border what is about to happen is shown in full, and of the keys
only as many as fit, each whole.

**One border is lit: the panel that has the keys.** The right border is also the
scrollbar: its thumb shows only when there is something to scroll. Only three
things are filled: an entry's header row in the transcript and context views, the
selected row, and a small chip such as a transient notice. Every cell of the
frame is painted, and a panel shorter than its room is filled to its foot, never
left to show the terminal's own background. Text runs on a three-step ramp (body,
dim, faint) and a saturated colour always means something. None of this changes
what a view shows or what a key does.

**No border is lit while the keys go elsewhere.** When the terminal reports that its
window, or its pane in tmux, has lost the focus, the lit border takes the colour of the
others, the selected row takes its quieter tint, and the text cursor becomes a line under
its character. It is the same in every view and in an open popup. No text moves or loses
its colour, so the screen can still be read. When the focus comes back, or a key is pressed, all of it is lit
again. A terminal that does not report the focus stays lit. (Owner request, 2026-12-22.)

From top to bottom the screen is one header row, the sidebar and the open view,
the context bar, and the footer. The header names the project, the mode, the
model, its window and whether the agent is working; on a narrow terminal the
model goes first and the window next, never the mode or the state. The footer
lists the keys that work where the cursor is, whole or not at all, the plain keys
first and each key once, for the command it runs. The shortcuts, the palette and
the jump keep their place at its right end; on a phone's width only the shortcuts
do.

**The terminal bell rings once when Carto goes from working to waiting for the
person.** The workspace writes the bell character (BEL) to the terminal, so that a
terminal, or tmux in its list of windows, can mark the window that needs the
person. It rings when the agent has worked, the work has ended, and nothing will
start the agent again until the person acts:

- the agent called `sleep` with no argument (§10);
- a run failed (§9);
- Carto stopped a collapse that would only repeat itself (§4), or an automatic
  collapse failed, and the agent was not started again;
- a run ended in any other way that leaves the agent stopped;
- the session failed (§9).

It does not ring:

- for a rest that ends by itself, with seconds or on a job (§10);
- for a collapse of the agent or an automatic one, after which the agent starts
  again on its own (§4);
- when a message of the person is queued behind the run and starts the next run;
- for what the person does at the keyboard: a pause that ends the run, letting it
  go on, a stop, an interrupt, a collapse by hand (also one that fails, and one
  asked right behind a message), a wipe, opening another view, leaving. The work
  that follows such an act rings when it ends, as any work does: the agent's
  answer to a message sent during a pause, or to one that a stop sent on;
- for the state Carto opens in: an agent that already rests, or a session that
  has already failed, rings nothing when Carto starts.

One change rings one bell. Drawing the screen again rings nothing, and nothing
rings while Carto keeps waiting: the next bell comes after the agent has worked
again. The bell also rings while an external editor has the terminal. There is no
setting for it: whether a bell is heard, shown or ignored is the terminal's to
decide. Headless Carto (§9) rings no bell, because a program reads its output.
(Owner request, 2026-12-24.)

**A list's columns line up.** What rows have in common (a handle, a Ledger kind, a
token cost, a skill's `on` or `off`, a job's state) stands in one column as wide as
its widest entry on show, so the text after it starts in the same place on every row.
The exceptions are a row with a pending mark, which comes before the name; a file
named by its path; a row whose own text would otherwise be cut; and one entry so long
that a column as wide as it would cut the other rows.

**The width decides the arrangement.** A terminal of 72 columns or more opens with
the sidebar; a narrower one opens without it, and `ctrl+h` shows or hides it at any
width. Atlas, Ledger, Jobs, the Tree and Skills are a list and a detail: side by side
when the view has 72 columns beside the sidebar, and the list above the detail when
it has less. Keys, scrolling and the mouse are the same in both. The Context view
has its detail beside the list from 92 columns, and is one fold tree below that. On a terminal under 26 rows the context bar gives
up its box and takes two rows instead of three.

**The Context view is the real prompt**, in the order the model sees it, with a
fold tree. A tool result and a person's message are drawn with the stamp the
model receives (§5.4), counted in the row's token cost and shown in its model
view, and a person's message wears its Chat `C` handle. Every entry is collapsible, and every entry starts collapsed: a row
is its handle, its name, a one-line summary, and its estimated token cost until
it is opened (when the token cost stays on its header). Each tool gets one
collapsible entry in its own sub-tree. Schema-shaped content has a
human-readable view and a real view. A row that trails off is readable in full
somewhere.

**The Context view is a list and a detail on a wide screen**, as the books are:
the list is one line an entry, and the detail is the entry under the cursor in
full, with its own scrolling. `enter` or `l` gives the detail the keys; `h` or
`esc` gives them back. On a narrow screen it is one pane, and an entry opens
under its own row. In both, `j`/`k` walk the entries, `ctrl+d`/`ctrl+u` move half
a pane, `[` and `]` move to a section heading, and `{` and `}` move to the
person's messages. A heading shows how many entries its section holds and what
they cost, and `enter` on it closes the section to that one line. `/` filters:
an entry is shown when it holds every word typed, in its handle, kind, name or
text, and while `/` takes text every key is a letter of it. `s` puts the largest
entry first. A filter, a closed section and the size order are ways to look at
the prompt; none of them changes it (§5.2), and the border names the one that is
on. A row spends its cells on what tells entries apart: an Atlas or Ledger row is
its title, a result says how many lines it is, and of the state rows only the
current one is marked, the older ones drawn faint.

**The Context view shows what the model receives, as it is now, and nothing in
its place.** There is no placeholder and no sentence describing a row instead of
being it. A head row is the frozen head's own lines: a record, a pinned item, and
a pinned file with the text the collapse read, each as written there (a file's
and a Chat record's text after their length line, §5.1), in both views. The
head is listed from the frozen bytes, so a record or a pin that has left the
Brain since the freeze is still shown, marked as leaving at the next collapse,
because the model still reads it. **Nothing the head does not hold is
listed in the head**, not with a note and not in a row of its own: a record
written, or a file or an item pinned, since the freeze is not in the context
yet, and a view of the context does not show it where it is not. A pending change
is shown where it really is, on a row that exists: a pinned item's body row is
highlighted as `pin on collapse`, the way a row marked for delete is highlighted,
and the state, which is where the pins and the marks are listed (§5.3),
carries the highlight for a pin that has no other row, such as a file. The Atlas,
the Ledger, the transcript and the Tree are where a pending record or pin is
read and changed. The body holds every message the model receives, the agent's `chat`
calls and its plain text included; each kept state block or delta is a body row, where it sits. The
head lists the instructions and registered tools first, followed by the frozen
projection in its actual order. The model's
chat template may place tool definitions before the instructions on the wire.
The token count covers what is shown.

**An edit made there is an edit to the source of truth.** A Brain-backed entry is
edited in the Brain, and the change is everywhere that record appears: the
record, the pending write in the state, and the next collapse. It is never a
private annotation layer over what the model sees. Anything not kept stays
ephemeral, and a staged change takes effect at the next collapse unless the person
applies it now (§4.1).

**The person has the same controls in every view of the Brain** (§3.2, §4.1).
`p` pins or unpins the entry under the cursor where something can carry a pin
(§3.2): an ephemeral item in the Context view or a transcript card, a Chat
record in the Context view or a transcript Chat block, an item in
the archive, and a file in the Tree, where the head holds a
pinned file as it stands, read again at every collapse. The agent's own Chat
said since the freeze is a `chat` call row in the Context view; once the call
wrote its Chat record, the row is that record: `p` pins the record, the row
shows the record's pin, and `a`, `d` and `u` mark it. When the call has no Chat
record (not written yet, failed, or gone), `p` there says so and pins nothing.
The row's pin badge names the record's `C` handle. The transcript's agent Chat
block does the same. A person's line with no Chat record (a restored message) is
its ephemeral `X` (§5.4): in the Context view and the transcript alike, `p` pins
that item, and the row shows its pin. On an Atlas row of the Context view `p`
places the person's pin on the node, and a second press removes it (§3.2); it
replaces the agent's pin, and the row shows the pin and its author. `p` on a
read of an Atlas node pins the node, not the read: a read kept as an ephemeral
pin would be a copy that goes stale. The status line says what the pin does in
the session's mode, and that the head shows it after the next collapse. Ledger
records have no pin outside the archive, so `p` is not theirs. The person's press
unpins a pin whoever placed it, and the file's pin is keyed by the same path the
agent's `keep` writes, so one file is one pin. In the Context view, Atlas, and
Ledger, `a` marks the record for archive, `d` marks it for delete, `u` withdraws
the person's mark, and `!` arms the next mark to apply at once; the books route
these into the same code as the Context view, and the border says when `!` is
armed. In the books `d` and `u` mark and withdraw in the detail pane too, and
the detail pages with `ctrl+d` and `ctrl+u`. `c` collapses from the Context view,
Atlas, Ledger, and the Tree, where the marks are applied. While `/` takes a
filter, every one of these keys is a letter of it. A file carries a pin and no
mark: marks are for Brain records, and `d` in the Tree deletes the file itself (§6.3). These keys are commands in the same
list as everything else, so the footer, `f1`, and the palette show them.
In the Chat prompt, `tab` completes a file or directory path relative to the
project root using pi-tui; arrow keys select a suggestion, `tab` accepts it,
and `escape` dismisses it. Completion inserts text only, not file contents.
Pi-tui treats a leading `/` as a slash command, so an absolute path at the
start of a line needs preceding text or a relative alternative.

**The keys of the Tree** (§6.3). `j` and `k` move the cursor. `enter` or `l` opens the
folder under it, or gives the keys to the text of the file under it. `h` closes the folder; on
a file, or a folder already closed, it closes the folder around it and goes there. While the text has the keys,
`j`, `k`, `g`, `G`, `ctrl+d` and `ctrl+u` scroll it, `h` or `esc` gives the keys back,
and on a narrow terminal the text takes the whole view. `/` searches, `enter` keeps the search, and `f`
shows only the pinned files. `t` shows the Atlas node attached to the file. `e` opens the file in the external editor at once,
`p` pins, `d` twice deletes, `i` shows ignored entries, and `>` and `<` move where the tree starts.

**`esc` undoes the smallest thing first.** In the Tree it takes back the delete question,
leaves the text, or clears the search, and does nothing else on that press; only
when there is none of these does it leave the view. In Atlas and Ledger it ends the filter being typed, or
leaves the detail, before it leaves the view.

In Chat, `escape` leaves the prompt and selects a block (the last one); `j`/`k`
(or the arrows) walk the Chat blocks, the person's and the agent's, and the cards;
`g` and `G` go to the first and last; and `a`, `d`, `u`, `!` and `p` do what
they do everywhere else, through the same handlers as the Context view's rows: a Chat block
is its Brain record, a card is the ephemeral item it renders (a tool row is its
result), and an ephemeral card asks before it archives. `escape` (or `ctrl+c`)
returns to the prompt; `enter` or `space` opens or folds the selected block — a
turn, a Chat block, or a card. A streaming card or a message without a durable identity may be
selected for copying, but cannot be pinned or marked until it has a target. A
click folds a card; it never pins or marks.

`ctrl+g` opens the message composer in the external editor while the transcript
is in message mode. In Atlas and Ledger, and on their Context rows, it edits the
selected record as JSON. Archived Brain records are edited the same way. The id,
creation time, pending mark and Chat author stay unchanged; invalid JSON and
concurrent edits are rejected and the draft is saved in a private temporary file.
The frozen head is not rewritten; Brain changes appear there on collapse.
On a file in the Tree it opens the file at once, as `e` does. On a Context file row,
and on Cartographer's system prompt or Cartographer-defined tool descriptions, it
confirms before opening the source file.
Editing Cartographer source may require a rebuild or reinstall and restart. The state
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

**Text is selected with the mouse everywhere but in the sidebar.** Dragging selects and copies on
release, in Chat, on cards and rounds, and in every list and detail; a double click
selects a word and a triple click a line. A click that does not move still opens,
folds or moves the cursor; on such a row a second click at once
selects a word. Only text is highlighted and copied, not what Carto draws around it:
margins, bars, gutters, carets, rules and scrollbars. A line the view wrapped is copied as one
line. The text's own line breaks stay, and lines keep their indentation relative to each other.
A table is copied as it is drawn, with its borders. `y` copies the text as it was written,
Markdown marks included.

Without tmux, over SSH or where no native clipboard tool works, a copy is written to
the terminal as OSC 52, so it lands on the machine the person sits at. The status
says that it was sent, because a terminal does not confirm it.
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

**A quiet session is not loaded again.** Everything that reads the live session
(the views, the round's footer, a reopen) shares one read of it, loaded from the
store only when an entry was committed since; the newest entry decides that,
because a committed entry never changes and an apply-now edit is an entry of its
own. The slow timer compares what the views are built from (the session's
entries, the Brain, the frozen head's files, the queued messages and the run's
figures) and rebuilds only when one of them changed.

The sidebar also has a single vertical, token-weighted map of the occupied
prompt, using the Context view's ordered entries and their type colours: frozen
head at the top and the live body in occurrence order, kept state blocks and deltas
included where they sit. It does not show unused capacity. Hovering a row shows its region,
entry and estimated size; a row shared by several entries says so. Clicking a
row provides the same detail when mouse motion is unavailable. Beside the
strip each stretch is named by its kind. On short screens the map yields to
navigation. Hovering or clicking it does not change focus.

**The transcript renders everything the model does.** The Chat the head holds is
drawn first, in the head's order, before anything the generation did — after a
reload as before it, and whatever the entries' timestamps say; Chat written since
sits where it was written. The person's lines land
where the context places them. The agent's Chat words render as Chat. Its
reasoning, plain model text, and tool calls render as foldable cards: dimmer than
Chat, in their own hues, never mistaken for Chat. A card streams while the run is
in flight inside a limited-height window, and folds to a one-line header at the
boundary. Consecutive work of one model round folds into a **turn card**: one
header row naming what the round called, each name in its own hue,
with the results counted at the row's right edge, in columns that line up from row to row where a row has the room; consecutive folded rounds
stack with no row between them. Any Chat the round wrote sits under its row,
open by default and foldable like a card, and an open round indents its cards
under its header. A click anywhere on a folded turn card opens it; a header click folds or opens a
card; a click on a long card's body or
hidden-lines indicator toggles between the preview and full content. A toggle
folds or opens every card in view, and the wheel scrolls the transcript. Chat remains the only channel
that addresses the person. The transcript shows the Chat and ephemera the model
actually sees, in the frozen head's order followed by the live body; it does not
retain a separate historical transcript. After collapse, archived or deleted
Chat and swept work disappear, while Chat and pinned work in the new head remain.
Session notifications are transient UI notices, not transcript messages.

**The context bar spans the whole bottom of the application and is always
visible.** Usage, progress and speeds are set into its top border, above the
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
requests keep their figures in the quieter ink. A new request retains the last
speeds for the same model and endpoint, marked `*` until each is measured again;
those earlier speeds are not used to estimate the current prefill ETA. When the
server has not supplied a progress or speed figure, it is unknown, not zero or
an invented live measurement. When supplied by the server, the status also shows
the request's cached-token count; missing cache data remains unknown. On narrow
terminals the bar may shorten its labels; its title and the cached-token count give
way before the remaining time and the speeds do.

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
not a cancel. Where there is no stream to hold (a round of tool calls, the wait
for a reply to begin or for a failed request to be tried again), the pause ends
the run, and unpausing sends what the person had queued behind it, or, with
nothing queued, starts the agent again from a fresh state block. A message sent
during the pause takes up the work instead, and a run the person stops stays
stopped.

**Send while paused** ends the pause, and is then as if the run had not been paused:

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

**Headless** reads its lines while the agent works. `/pause`, `/pause on` and
`/pause off` act when they are read, and `/steer <message>` sends the message to
the run as a steer; with nothing running it starts one, after the lines written
before it. Every other line, `/quit`
too, waits until the run that a line or a steer started has ended, and the lines
are carried out in the order they were written: a script can send a message and
`/quit` and still get its answer. A run that the agent went on with by itself,
after a restart or a timed rest, does not hold `/quit` back; it goes on at the
next start. What waited when a pause came, and a steer sent during it, waits
until the pause ends. `/pause off` lets a held reply go on, and where the pause
ended the run it starts the agent again; what waited follows. A message,
`/collapse`, `/quit` or the end of the input
ends the pause: a held reply is dropped, and what waited is sent. `/resume` ends
it too, and starts the agent also when nothing was cut off. A line that is not for the agent, such as `/jobs`
or `/mode`, is carried out at once and leaves the pause as it is. A wipe during
a pause drops what waited, and says so. Headless rings no terminal bell (§8).

On a long piece of work that wait can last for hours: a collapse the agent asked
for does not end it, because the agent goes on after it. So headless says at once
that a line waits for the run, once for each line, and gives it a number.
`/waiting` lists all that the agent has not read yet, in the order in which it
gets it: also a steer that waits for the next step or for the end of a pause, and
a message that the session has already stored. `/waiting drop <number>` takes one
back and `/waiting drop all` takes back all of them, `/quit` too; a message that
is taken back leaves Chat as well, because the agent never got it. `/waiting steer
<number>` sends a plain message now, as `/steer` does. These act when they are
read, do not end a pause, and, like any other line, cancel a wipe that was not
confirmed yet. A number is not used twice. When the line was sent just before,
the answer says that it does not wait any more. A `/wipe confirm` whose `/wipe`
was taken back wipes nothing.

**A run that fails** (the server is off, the key is refused, the model is gone)
says why in the transcript, in the place where it failed, and the line stays
there until Carto closes or the context collapses. It is for the person: it is not in Chat, and
the agent does not get it. A message that was queued behind the failed run is
sent at once and starts the next run; nothing is sent again without a new
message. When the context ran out, the collapse comes first and carries the
message over (§5.7).

**A session that fails** (its store cannot be read or written) runs nothing more
until Carto is started again; what was committed is kept, and the run goes on
from there. In headless Carto then ends by itself with exit code 1, also when
the agent was working on its own, when a collapse closed the old session and could
not open the next, and when something still holds the input open:
whoever drives it from outside sees that it ended. The last lines on stderr
name the first error and where it was thrown (a store that is already broken when
Carto starts gives the error alone), because "storage error" alone does
not say what to repair (VESSEL, 2026-12-22: a failed session sat silent for 12
minutes, and its cause was lost).
The workspace stays open so the person can read it: the header says `● session
failed` instead of `● working`, the transcript ends with the reason and what to
do, and a message sent then is not sent but stays in the input box. Every view
still opens, the context view on what it last showed, and a wipe still works. Leaving
prints the same lines on stderr, and the exit code is 1.

## 10. Sleep

`sleep` is a tool call that ends the current turn with nothing to say, and it is
the only way the agent stops working. `collapse` also ends the run, but the
rebuilt generation starts again on its own (§4, §5.7), so it is not a stop.

- **`sleep` with no argument** stops and stays stopped. The agent rests until the
  person sends it a message.
- **`sleep` with a whole number above zero** stops and rests for that many
  seconds, then starts again on its own.
- **`sleep` with `seconds` and `job`** stops and rests until that job exits,
  `seconds` at most. With `until` as well, it rests until one line of the job's
  output contains that exact text, or the job exits, `seconds` at most. The
  text is matched as the `bash` tool's `until` matches it (§7): contained in
  one line, no pattern; `until: "exit"` is the same as no `until`.

**A rest on a job.** It exists so that a wait longer than the longest `bash`
wait (§7) needs no polling: every poll is a request in which the agent reads
the state again and decides again. There is one condition kind, a job. Anything
else the agent can wait for is a job that ends when it is true (such as
`until test -f out.txt; do sleep 5; done`), and the tool's description says so.

- *Refused, and the turn does not end:* `until` without `job`; `job` without
  `seconds` (the job may never exit and the text may never come, so the rest
  needs a longest time); a `job` handle that names no job (the error lists the
  jobs there are).
- *Work first, so no rest the first time:* the first rest asked on a running
  job, when the agent did nothing else since it started (§7), answers `Not resting: J<n> keeps running without you, and the state
  names it when it exits. First do work that does not need its result. Do not
  read J<n> again and again, and do not start a command to pass the time. If
  nothing else can go on until J<n> ends, call sleep again.` It is a plain
  result, not an error; no rest and no receipt is stored, and the turn goes
  on. The same call again rests. It is once for each job, and one refusal
  with the `bash` wait on that job (§7 "Work first"). A job that has exited,
  or a text already in its unread output, gets the answer below instead and
  spends no refusal; a replay of a rest already made is not refused. The
  tool's description says that a rest does no work, and to do the work that
  does not need the job's result first.
- *Already happened, so no rest:* when the job has already exited, or output
  of it that the agent has not read already contains the text, the call
  answers `Not resting: …`, names the job to read with `bash`, stores nothing,
  and the turn goes on. It is a plain result, not an error. Output the agent
  has already read does not count, before the rest or during it.
- *The wake.* The rest ends at the first of: the job exits, a line with the
  text arrives, the seconds pass, the person writes. A line with the text wins
  over the exit that follows it. A line the agent or the person typed into the
  job is not output and never matches. The rest moves no read cursor: the
  job's lines are still unread at the wake.
- *What the wake says.* The state the agent receives opens, inside its tags,
  with one line that says what ended the rest:
  `woke: J3 exited (0)`;
  `woke: J3 exited (1) without printing "listening on"`;
  `woke: J3 printed "listening on" — <the line>` (the line cut at 300
  characters);
  `woke: the 600 seconds passed; J3 has not exited` (with a text:
  `… and has not printed "listening on"`);
  `woke: J3 no longer exists (Carto was restarted during the rest); start it again if it is still needed`.
  A rest without a job has no such line, and neither has a rest the person's
  message ended: its bytes are what they were.
- *A restart.* The rest is durable, the job table is not: jobs are held in
  the memory of the Carto process and end with it. When Carto opens a generation that holds a rest on a job,
  it watches the job again; a job table that no longer has the job ends the
  rest at once, and the agent wakes to the `no longer exists` line rather than
  resting out its seconds on nothing.

**A rest that would leave an answer unseen.** The person sees only Chat (§2.3).
A small model at times writes its answer as plain text in a message that also
calls a tool, rests, and believes it has answered. The turn-end nudge (§5.7)
does not fire there, because the message called a tool. So `sleep` with no
argument looks before it rests.

- *When it is refused.* Both of these hold. The newest Chat record written by
  the person or the agent is the person's: their last message has no chat
  reply (a system notice is neither a message nor a reply). And since that
  message the agent wrote a plain-text part of 50 characters or more. The
  length is that of the longest single part, without the spaces around it;
  parts are not added up, so lines of narration before tool calls never amount
  to an answer. The text of the message that carries the `sleep` counts. So
  does text of an earlier run since that message: an answer written beside a
  timed `sleep` is still unsent when the agent wakes and then rests for good.
- *What it answers.* `Not resting: momo's last message has no reply in chat,
  and momo cannot see the plain text you wrote. Send what is for them with
  `chat`, then sleep. If none of it is for them, call sleep again.` (with the
  person's name). It is a plain result, not an error; nothing is stored as a
  rest, and the turn goes on. The words are a stored tool result, so no later
  request changes (the rule the nudge follows, §5.7).
- *Once per message of the person.* The next `sleep` rests, whatever was
  written, so it cannot loop. Only a message from the person starts the count
  and the one refusal again: text written before a message is not an answer
  to it. The end of a run does not.
- *What it leaves alone.* `sleep` with `seconds`, with or without a job, is
  never refused for this. A `chat` call does not clear the text: a call that
  worked is a reply in Chat, which ends the first condition, and a call that
  failed sent nothing. The refusal and the turn-end nudge are independent, and
  one run can meet both. A generation without `sleep` has only the nudge.
- *Why not length alone.* A closing remark beside the `sleep` ("task complete,
  the person is informed, resting") is often longer than a real answer. What
  tells them apart is the missing reply; the least length only skips a bare
  "Done." (docs/rest-unsent-answer-breaks.md has the counts).

Resuming is always the same thing: the agent receives the state as its next
turn (a full block on a start or resume with no person message, a compact delta on a wake) and acts on what it says. A timed sleep is not a different kind of event with
different handling — the agent starts again by receiving the state, exactly
as it would after any turn that carried no tool call.

A message from the person ends a rest early, whether the rest had a time or not,
and starts the same way. A rest that is over is over: there is nothing left
pending, and no second start.

The wait is durable: the agent rests across a restart, and the time is an argument
to the call.

**The person can turn sleep off, per project.** A toggle in the workspace (the
palette's `Sleep: off` / `Sleep: on`) sets it. It is stored as `sleep` in the
project's `.brain/settings.json` (§6.1). The default is on, and on is not written
to the file; a file without the key reads as on. Any value but a boolean is
refused as malformed settings.

**A generation takes a snapshot of the setting when it is built**: at a start
with no live generation, and at every collapse. The snapshot is kept in the
generation's sidecar (`<generation>.projection.json`, key `sleep`) with its other
frozen facts. Everything the agent is sent in that generation follows the
snapshot, not the setting. The head must stay byte-stable within a generation
(§5.1, §5.6), so a toggle changes nothing the model is sent until the next
collapse. A restart or resume of a generation reads its snapshot back from the
sidecar; a sidecar without the key reads as on. Re-freezing the head in place
(§4.1) keeps the snapshot.

**In a generation whose snapshot is off, the agent is told nothing of sleep**:

- the `sleep` tool is not in the tool list, so a call to it fails as a call to
  a tool that was not offered, and nothing rests;
- the system prompt leaves out the line "When nothing is left to do, `sleep`."
  and puts nothing in its place;
- the plain-text nudge (§5.7) ends at "call chat now", without "else sleep".

Nothing else Carto sends names sleep. Carto removes only its own text: what the
Brain already holds (Atlas, Ledger, the `next` record, Chat), written while sleep
was on, may still mention sleep, and it stays until the agent or the person
changes it.

With sleep off the agent cannot stop itself: a reply with no tool call is
continued (§5.7). The agent's own `collapse` and an automatic collapse start
the rebuilt generation again on their own, so the work goes on. A collapse the
person starts by hand does not restart the agent, so it is one more way the
person stops it. The automatic-collapse bound (§4, "Bounded") can also stop the
run and wait for the person, once a lean rebuild has not helped or there was no
pin of the agent to remove. The run ends only when the person pauses or stops
it, or when it fails. A timed rest
already running when the person turns sleep off is left alone, and wakes as
usual. A pending timed rest lives in its generation's store, so any collapse,
one the person starts by hand included, sweeps it away with the store: the agent
does not wake from it. A rest on a job is swept the same way; its watch on the
job is removed and a running job itself stays, as at any collapse (§4).

Headless sets the setting with `/mode sleep-off` and `/mode sleep-on`; like the
palette, it says the agent loses or gets sleep at the next collapse.

The after-collapse estimate and the head limit (§4, §5.3) count the system prompt
and tool list the next generation will have, which follow the current setting,
not this generation's snapshot. The header shows `NO SLEEP` while the generation
has no `sleep`, and says when that changes at the next collapse.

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

### 11.1 A failed llama-swap model is unloaded

A request to a llama-swap model can fail because the server behind llama-swap
failed: a 5xx answer, a dropped connection, a stream cut short. `pi-durable`
retries such a request. The retry helps only when it reaches a new server
process. A server that ends when it crashes is replaced by llama-swap on the
next request. A server that stays up while its engine is gone is not: llama-swap
sees a healthy process, and the retries are spent in seconds against it.

So after such a failure Carto asks llama-swap to unload that model
(`POST /api/models/unload/<model>`). The next request to llama-swap waits until
the unload has answered, at most 15 seconds. llama-swap then loads the model
again and holds the request until the server is ready: a new process, with no
cache or state of the old one. Carto does not retry by itself; the retry and its
limits stay `pi-durable`'s.

A server can also report the failure inside a stream it already began: an error
object in place of the next chunk, as a Strata server does when its engine dies
while it answers. `pi-ai` reports that object's text alone, with no status, and
`pi-durable` decides from the text whether to retry: it would end the run. Carto
recognises such a text by its words (the engine stopped, ended, restarted or is
unavailable; a fatal GPU error; non-finite output) and, in the hook that runs
before the message is classified, puts `llama-swap server error: ` before it.
The run is then retried as for any other server failure, and the model is
unloaded as above.

Carto does not unload for a context overflow (a collapse answers that), for an
error pi does not retry, or for an answer that says to wait: a 429, a rate
limit, a server that says it is starting. A failed unload is ignored. A model
of Anthropic is never touched. Every local server (§11.2) is treated this way,
each at its own address; a request to one never waits for an unload on another.

### 11.2 More than one local server

`llamaSwapEndpoint` is the server named `llama-swap`. `localProviders` in the
config names more servers of the same kind, each with its own `endpoint` and
optional `contextWindow` and `visionModels`. A model on one is `name/modelId`.
The names `llama-swap` and `anthropic` are not allowed there. The top-level
`contextWindow` and `visionModels` do not apply to a named server.

A run registers every server, so the person can switch between them. A server
that does not list its models within 5 seconds is reported and skipped: a
computer that is asleep must not hold the start of a run or the model picker.
`--endpoint` and `--context-window` apply to the server of the model that the
run starts on, for that run only, unless the config is being created.

## 12. Dependencies

Cartographer is built on three `pi` packages and does not rebuild them:

- `@earendil-works/pi-tui` — rendering, layout, focus, editors, scrolling,
  overlays, key parsing.
- `@earendil-works/pi-durable` — conversations, tasks, tool calls, sleeps,
  retries, SQLite storage.
- `@earendil-works/pi-ai` — models, providers, tool validation, streams, usage,
  provider errors.

Cartographer adds only the Brain and its records, the prefill and its handles, the
product tools (including `create`, whose existence check the package's write tool
does not offer, and `bash`, whose commands outlive their call as jobs, which the
package's shell does not offer), and the workspace. It does not implement a provider layer, a
stream parser, a tool validator, a scheduler, a timer queue, a SQLite adapter, a
terminal editor, or a transcript compactor.

Carto needs Node 26.13.1 and SQLite 3.54.1, or later. It reads the versions that
are loaded when it starts. If one is older, it names both versions and exits
with code 1, before it writes the config file or opens the Brain. `--help` works
on any version.

The model is always given the whole context. Cartographer does not rely on a provider
keeping conversation state on its own side, and no swept text is presumed to be
retained there.
