# ADR 0007 — Carto's extension to pi, the agent's tools and the skills

Status: accepted. Absorbs the decision-record comments removed from
`src/runtime/carto-extension.ts`, `tools.ts`, `skills.ts` and `error-text.ts`.
SPEC.md §2, §3.2, §4, §5, §6.1, §7, §9 and §10 carry the normative text. Jobs are
in ADR 0002, the scratch folder in ADR 0001, the state block, the footer and the head
in ADR 0004, path scope and file handles in ADR 0009. The pointers in the code name
the section here.

## 1. What the extension adds

`createCartoExtension` gives pi-durable three things: the system prompt and the
frozen head as two sections, the product tools, and the hooks that carry the state.

The state is not added to each request. It is rendered where a run starts and kept in
the body as real text, so the beginning of the prompt never changes. `onYield`
continues an answer that called no tool with fresh state, so a turn that ends in
silence still starts the next one. A person's message, a resume, the start after a
collapse and the wake of a rest each bring their own (`live-session.ts`,
`sleep-task.ts`). Kept state is swept with the generation's store at a collapse. The
short marker that an older store holds is still taken out of every payload.

**One job table.** `bash`, the other tools and the state block share one job table.
An extension that is given none makes its own, because a host without one still runs
commands.

**Tasks.** A rest is durable, so its task is part of what the extension installs:
`sleep` creates one and the harness runs it. `TreeReadTask` is not started any more,
because there is no `tree` tool. A stored session may still hold an unfinished one,
and pi-durable blocks a task whose definition is missing. So it stays installed.

**Compaction.** It is always declined. The context is gardened by collapse, not by pi
rewriting the transcript. The collapse asked for instead is the same rebuild from the
Brain that the agent's `collapse` asks for.

## 2. The two sections, and the order of the request

The instructions are a section of this extension, and stand first. pi puts an agent's
own `instructions` after every section of an extension, which would place them after
the head.

The head is the text of the snapshot file (ADR 0004 §13), read for every request.
There is no fallback when that read fails. A new projection from the live Brain
would drift as the agent writes, so a passing error would change the head. Instead
the read throws, and pi keeps the text the section already had, so the head stays the
same byte for byte. The file is written to a temporary file and
renamed (ADR 0004 §13), so it is never half written. A failure here is a real problem, and
not one to hide by changing the prompt.

pi keeps the head as a durable section of the system message. Only the outgoing
request moves it (`separateFrozenHead`). The constant instructions and tools then stay
alone in the leading system message, so a server can checkpoint that boundary even
when the Brain changes. The head goes to the front of the first user turn, when that
turn starts the body.

A body may start with something else: a start with only a marker leaves no durable user
turn. The head then becomes a user turn of its own before the body. In a generation
that works alone the first real user turn may come much later, after many assistant
and tool messages. Put here, the head keeps its place even if the person speaks at
last.

The cast of the messages that `beforeRequest` returns (`asPiMessages`) only widens what
the compiler can prove, never what is sent: pi builds the provider's body from
whatever comes back, and a kept block is a plain user message.

## 3. The sleep setting inside a generation

SPEC.md §10 says that everything the model is sent in a generation follows the
snapshot, never the live setting. The extension reads the snapshot once, when it is
created.

All tools are built with `sleep`, and the generation's own list is filtered. So the
forecast of the next generation can count either list (`systemTokensFor`). When the
person has changed the setting, the forecast counts the prompt and the tool list of the
next generation in place of this one's.

`createTools` can leave `sleep` out by itself too. The Context view uses that to show
the list this generation was given.

## 4. Gathering the state

`gatherStateInput` reads the Brain, the session, the pinned files and the system's facts
about files and jobs. It scans no tree. It fires no callback. It writes one field of the
session, `collapseBesideHeadTokens` (below).

**Stale.** The three kinds of drift are gathered in one place, `staleMarksFor`: an Atlas
note whose attached file moved on, a pinned file that is gone or changed since the head
was frozen, and a pinned `read` result that is older than its file. A path that cannot be
reached, or is out of scope, is stale. It is not a crash. The state block and the views
ask the disk each time, not a stored mark; the collapse stores the same fact on the
entries.

**Pins.** The state lists every pin with its author.

- A pinned item is listed under its handle.
- A pin on a Chat record is never in the head, so the state is where the agent learns of
  it. The full block lists every one. A footer or a delta lists one placed or removed
  since.
- The agent's pin on an Atlas node is listed like its other pins. The person's pin also
  holds the node against the agent.
- A pinned file is listed under its handle, or under its path when it has none. Footers
  compare it by path, so a handle that is given meanwhile is no change.

**A result named in an attention line** gets a handle only when that is safe: the call and
its result each occur once in the visible payload, the item agrees about the tool, and no
second item claims the same call.

**After a collapse.** The forecast is the system prompt and tools, the projection with
the pinned files read as the collapse reads them, and a fresh block. The size of the
block comes from a first rendering without the `after collapse:` line. That line costs
a few tokens more, which is less than any error in the estimate.

The part beside the head is kept on the session (`collapseBesideHeadTokens`). The
`collapse` tool adds it to the head it forecasts, so its head limit and the
`after collapse:` line are one sum. The advice on what to remove takes its units from the
same forecast, and names them as the refusal of `collapse` does.

The texts of the pinned files are kept with their stat (`pinnedCache`), so the forecast
does not read unchanged files again every round.

**The tool list.** The declarations are counted as the model receives them. pi-durable
writes them into the leading system message (`toolsAdded`), where pi-ai's estimate
counts them.

## 5. State where a run starts

The committed context is read, because no request exists yet. The committed context may
hold no system message. Then a message stands in for it, made of the prompt, the
head and the tool declarations. Without it a fresh start would report an empty window.
Without the declarations the fill and the forecast would be several thousand tokens
low, and the head limit with them.

The same input gives the baseline of the next footer, so the first footer reports what
changed since the kept text.

**A failed rendering** must not stop a run from starting. A person's word, the restart
after a collapse and a wake all depend on it. So the caller gets a short block that says
the state is unavailable. It has no snapshot, because it reports nothing to compare
against.

**A wake.** A rest on a job opens its turn with why the rest ended; a plain rest gets the
turn as it is. That line is added after the rendering, so a state that could not be read
still says why.

## 6. Handles of what is not in the log yet

The generation's numbering (ADR 0012 §2) is read from its log as the log grows. The log
only grows, and a number never changes once it is given, so what was read stays true. Reads
take turns, so that tool tasks that run in parallel feed the numbering in order.

**The answer `onYield` is handed** is not in the log yet. Its parts get the numbers the
log will give them: the next ones, in the order of the parts. So the delta that
continues the run can name them. This is skipped when the log already holds that
answer.

**A call whose result has not landed** still has its result in the list of items: the
prompt puts a stand-in there, under the handle reserved for it. So the results of a
round can be named before they are committed.

A person's message that is a Chat record is named by its `C`, and is not in this list.

## 7. The footer and the stamp on a result

**One footer for a round.** It goes on the result of the last call in call order. Calls
run in parallel, so other calls may still be running when the last one settles: what
they change shows in the next footer. A nested call, or a call that a task made, is no
call of the model and gets neither a footer nor a stamp.

**A result that was cut off** is one that the harness replaced (aborted, abandoned,
interrupted, or at the restart limit), or one returned while the call was being
aborted. It gets no footer, because the hook must be quick there. It still gets its
stamp: the handle was reserved for it, and a footer names it. A failure to stamp there
never gets in the way of the abort. A `bash` result that the agent will not see leaves
its output unread (ADR 0002 §2): the hook undoes the read of a call whose result was cut
off after the call itself had returned.

**The stamp.** The handle of a result is reserved when the message of its round lands, in
call order, whichever call finishes first. It is written on the result once, as the
first text part.

**Which context the footer describes.** The newest assistant message in the log is the
round's own: only its results come after it. The committed context then holds that
message, and an invented result ("history ends before this call completed") for each
call that is not committed yet. An invented result is an error that never happened. So the footer is made
from the context before this round, and an attention line speaks of the round before.
The list of items does hold this round, so the agent can name what the round made.

**The baseline** moves as soon as a footer is made. What the footer says is delivered once it
is committed, also when the run is cut off before `afterTools` could say so. `afterTools` then
sets the baseline from what was committed: the last result of the round that carries a footer.
The results come in call order, and all are committed by then. A round without a footer leaves
the baseline where it was.

**Room for them.** pi-durable cuts the text of a result after the hook, to 50 KB and 2,000
lines, and keeps the beginning. That would cut the footer off a long result. So when the footer
or the stamp does not fit, `withFooterText` cuts the body first, by the same rule and with the
same `truncated` warning. For `bash` it keeps the end of the body. A cut never takes the stamp.
The limits are pi-durable's defaults, because a hook sees the call and not the definition of
the tool. No tool of Carto has other sizes; `bash` only keeps the end. When a body has several
text parts, their text is joined and cut as one. It stands in the place of the first part, or
of the last for `bash`, and the other text parts go, as pi-durable does it. `bash` says itself
when it cut its output, so only a cut made here is reported.

## 8. Ending a round that mixes calls

pi ends a run only when every call of the round asked to terminate. A round that mixes
`sleep` or `collapse` with another tool would go on at once, although the first promised
a stop. When all calls asked, or none did, pi's rule is right. For the mixed round
`afterTools` asks for `RoundTerminateTask`, which ends the run as if all had asked.

A call counts only when it really asked: `control.terminate`, the same field pi reads.
`afterTool` records it in the details of the result (`cartoTerminates`), so it is
committed with the result and never sent to the model. A `sleep` that failed (bad
arguments, or a generation without the tool) and a refused `collapse` asked for nothing,
so neither can end the run beside another call. A nested call, or a result that was
cut off, gets no mark.

## 9. What a request and its answer change

**The request.** Only a real request moves the baseline of the token count
(`toolWorkAtLastRequest`). A preview in the interface renders the state block too, and
must not change the count of a request that is under way.

**The answer.** `markServerFailure` runs before pi classifies the answer: SPEC.md §11.1. pi
reports cached tokens apart from input. All of them fill the context, so they are added
up.

**An overflow.** pi never tries an overflow again when compaction is off, and it ends the
run before `onYield`. The provider's own error is the signal, so the collapse is asked for
in `afterResponse`, where the failure is still seen.

**A `length` stop.** One below the output limit pi meant to allow may come from a full
context. One collapse is then the bounded retry, and the host stops when the rebuilt
context does no better. A stop at the limit is ordinary: the model wrote that much, and
goes on as after any answer.

**Plain text.** The nudge (SPEC.md §5.7) is for a final answer: text, and no tool call.
Text beside a tool call is said in the middle of a run and never sets it, so plain text
stays free for solving problems. The nudge is kept in the message that continues the
answer, so later requests extend that message byte for byte.

**Unsent text** is what `sleep` checks (§14). It is counted before the tools of the round
run, so a `sleep` sees the text of its own message.

**The end of a run** resets what belongs to the nudge, whatever ended the run. It does not
reset the unsent text and its one refusal. They belong to the person's message and not to
the run: an answer written beside a timed `sleep` ends its run, and the bare `sleep` that
would lose it comes in the run that the wake starts.

**A run that failed** says why in the transcript. It must not keep waiting what the person
sent meanwhile: pi leaves that queued until the next input. pi's own setting
`afterFailedRun: "continue"` does not fit. It would also start a run on a context that
overflowed, before the collapse that must come first. Not noted as failures: a run the
person stopped, which is handled where they stop it, a run that had nothing to answer, and
a run after which a collapse was asked for.

## 10. What the session remembers about collapses

SPEC.md §4 ("Bounded") has the rule. These fields of the session carry it.

- `work` counts what the generation has done. A step is an answer that ended by itself or
  with tool calls. An answer that calls `collapse` is no step, whatever else it calls.
- A generation has made progress when it did a step and did not start at or above the
  warning.
- `rebuiltAutomatically` and `rebuiltLean` say how the generation was made. If it made no
  progress, collapsing again would only repeat itself. A message of the person clears both,
  and so does starting the agent.
- `collapseLean` is set and cleared by the session's review of a request, and taken by the
  collapse. So no host has to carry it.

Pausing is never told to the agent, so nothing in the state block mentions it. The flag
`paused` is on the session because the interface and the driver both read it there.

## 11. The `bash` tool

SPEC.md §7 has the rules, and ADR 0002 has the jobs behind them. These are the reasons for
what the tool says.

**A `job` that does not exist.** A model that wants a job makes up the handle it expects to
get: nine times in 20 generations of VoidRoids. So the error says that nothing was run and
that a new command leaves `job` out.

**A long wait on a running job** holds the turn for a result that comes anyway. It is refused
(ADR 0002 §8) before anything is read. Typing into a job is no wait for it. A read returns
at once when there is unread output and no `until`, and also when the unread output already
holds the text, so neither is refused. The look for that text leaves no watch behind.

**What the status line says**, so that a result is not misread:

- What `until` came to: a wait that ended without the text must not read as success.
- That a read came back early, at the first new output. Otherwise the caller believes that
  the time has passed.
- That the command holds its own output back (ADR 0002 §10). Silence then says nothing about
  the job.
- Whose exit code a 0 is. The line shows only the number, and 0 from `tail` reads as success.
  Another code gets no such note, because it is seldom `tail`'s: a build before the pipe
  failed, or `timeout` ended it.
- That the call held the turn. This is said once the cost is known.

**Cuts.** One note covers both: lines the job's buffer no longer held, and what the bounds of
the result left out. The status line and the notes always have room at the end. The lines
compared with the limit of a `head` include blank ones, as `head` counts them, and the
lines the buffer dropped, but not the lines from stderr.

**Errors.** A new command that failed is an error, as pi's own shell tool makes it. A job that
ended with a failure is not. A line typed into a job that has exited is refused, and that is an
error.

**An interrupted call** does not kill its command. The process stays a job with its output
unread, so the next state names it.

**The full output.** Lines are held in memory up to the bounds of a result. After that all of
them go to a spill file (ADR 0001 §8), as pi's own shell tool does it. Without an environment
that can make the file, the output is only cut to its end.

## 12. The file tools

They are pi's (SPEC.md §7), and no layer beside them. Carto adds the wall around `.brain`, the
names by handle, and the check in `create` that the path is free. pi's `write` does not have
that check. The descriptions of `read` and `edit` keep pi's own sentence, because it states
the bounds of the tool. Carto adds how a file is named, how to keep a read small, and read
only mode. The sentence about Atlas handles is there only in index mode: a full head holds
every node whole.

**Where the scope is checked.** pi's tools work out the final path themselves: they normalize it
and try other spellings. So the check sits at the file operations of the environment
(`fileToolApi`), on the path pi really uses. In read only mode the write itself is judged
there again, because pi may have found the file under another spelling. The shell is not
touched by this.

**Names.** A handle names its path through the project's table (ADR 0009 §6). The walls and the
scope are checked on that path as on a typed one. A name shaped like a handle that is also a
real file is still that file, when the table has no active handle of that name. For an Atlas
handle the file always wins: a real file named `A3` is the file, also when a node has that
handle. A name that is shaped like an Atlas handle and names no node is an error that says so.
pi's "no such file" would send the agent looking for a file. An archived or deleted node has no
handle any more, so it is unknown too.

**A handle in the reply.** A path that is not on the disk gets none: there is nothing to name.

**Jobs are told of a write** only after it succeeded, so a refused `edit` or `create` marks
nothing (ADR 0002 §9).

**Read only mode** is enforced at `create` and `edit` and nowhere else. The tools stay offered:
SPEC.md §6.1 says why. So the refusal is what the agent meets.

## 13. The Brain tools and `collapse`

**No limit on length.** The person set none, so no tool refuses a text for its length. How much
to write is the agent's own business, and the prompt asks it to size its work.

**The name of the person.** A tool description is something the agent reads, so it names the
person and not a role.

**`U` handles** are gone: a person's message is its Chat record, with a `C`. The error says so,
because an older Brain or note may still name one.

**A call to `atlas` with only a handle** changes nothing. It is how a model asks for the text of
a node, so it gets the text, and not "is written".

**An update** keeps what the call leaves out, and `append` adds a line. So a small change does not
mean typing the whole record again. A new record has nothing to keep, so the error names
what is missing.

**An attached file** need not exist. The stale mark is what notices it.

**`collapse` plans first.** Every handle is checked before anything is written, so a wrong one
costs one more try and leaves the Brain, the pins and the run as they were. Then every write
is worked out on a copy of the Brain. So the head this collapse would build can be checked
too, and a refused collapse writes nothing.

- The record that holds `next` is left out of `archive` and `delete`, not refused. This call
  writes it again, and a refusal would cost the whole call a second time for a handle that
  changes nothing.
- A record the person marked keeps their mark, which this collapse applies.
- A record in `delete` that is also in `archive` or `keep` is an error. A deletion cannot be
  undone, so nothing is guessed.
- When the call is replayed, it finds its Chat record by the id of the call and does not write
  it twice.
- The marks are applied by the collapse this call asks for: it reads the Brain when it runs.

**What a `keep` handle names:**

- *An item* is the exact one that was shown in the request, not whatever took its number after a
  later edit. An item of the body that is no longer visible is refused.
- *A `read` of a file* is pinned with the path of the file, also when the call named the file by
  its `F` handle. The collapse reads the file again, and the path is the identity of the pin.
- *A `read` of an Atlas node* quotes a Brain record. A pin on the quotation would be read again
  as a file named `A3`, be found missing, and be called stale. So the pin goes on the node.
- *An Atlas node* is pinned in index mode only. In a full head every node is whole, so a pin would
  change nothing. A pin that is there already stays as it is. The agent's pin goes at the next
  `collapse` that does not list it, so the index does not grow back.
- *A path* works too, because footers name pinned files by path. It must name a file that can
  be pinned now, or a file the person has pinned. The agent's own pin on a file that is gone is
  refused. Pins are compared by real path, because a linked root is the same project as its
  real directory. A new pin is stored under the root as it was given, the form the Tree and the
  person's pins use. Two links to one file stay two pins (ADR 0009 §2).
- *A pin the person placed* counts as held.
- *A `J`* is not pinned. It only keeps an exited job through this one collapse.

**The head limit** (SPEC.md §4) is checked on the same forecast as the `after collapse:` line, for
the Brain as this call would leave it.
When what the agent cannot remove is alone above the limit, no change of the agent could get under
it, and a refusal would only repeat. So that collapse goes on.

## 14. The `sleep` tool

**A rest needs a longest time when it waits for a job.** A small model sleeps on a text that never
comes.

**The rest that is refused** because the person's last message has no reply: SPEC.md §10. The
refusal is a stored tool result, so no later request changes. It also sets the count of unsent text
back to 0. The shortest text that counts,
`REST_UNSENT_TEXT_MIN`, only skips an empty closing word ("Done."), and a one-sentence answer is
longer. Length does not tell an answer from a closing remark. What does is the missing reply:
`docs/rest-unsent-answer-breaks.md` has the counts.

**The receipt.** The receipt of the call and the task of the rest are committed together, so a
replay after a crash cannot make a second rest. A rest that a job made needless, or that is sent
to other work first, stores no receipt. The job table is asked after the receipt: a replay of a
rest that was already made must not look at a table that a restart has emptied. The body of the
commit can run a second time, so the answer "work first" is remembered outside it.

**Input that is already queued** starts or continues a turn, so it ends the rest before it
starts. It is not judged by its content: a person's text may equal the marker. An item of mode
`write` is no such input.

**A rest that is not needed**, because the job has already ended or the text is already there, is
a result and not an error. The turn goes on.

## 15. Skills

SPEC.md §7 says what a skill is, where it is looked for and how it is turned on. A name in
the settings with no page behind it is passed over.

A `SKILL.md` need not be complete. Without a `name` the folder's name is used. A folder with a
`SKILL.md` is one skill and is not searched further. In the frontmatter a value of `>` or `|` has
its text on the indented lines below it. The lines are joined with spaces in both cases.

The page of a skill that was called once stands under one line that says what it is and why it is
there. So the agent does not read it as something the person typed.

## 16. Errors on stderr

The message of a failed session says only that storage failed. The first error, and where it was
thrown, is in its `cause`. That is all there is to find the fault by afterwards. So
`errorWithCauses` prints the whole chain, each cause with its stack. The transcript shows only the
message of the first error (`firstCause`).
