# ADR 0006 — The live session: opening, running, resting, editing, closing, headless and the project lock

Status: accepted. Absorbs the decision-record comments removed from
`src/runtime/live-session.ts`, `sleep-task.ts`, `line-queue.ts`, `run-end.ts`,
`project-lock.ts` and `headless.ts`, and from `src/cli.ts`. SPEC.md §2.3, §3, §4,
§5.3, §5.4, §5.7, §6, §8, §9, §10 and §11 carry the normative text. The pointers
in the code name the section here. ADR 0001 has the scratch folder and ADR 0002
the jobs.

## 1. Opening a session

There is one pi-durable store for each generation, under `.brain/context/`, and
one Brain for each project. The live store is discovered at every open. Nobody
points at it by hand. The session's state is one explicit value, and behaviour is
functions over it. That state holds the present: the list of writes, the last
report of the provider, the modes. The Brain holds the durable past. The caller
opens and closes the Brain; the session only reads it and writes to it.

**Which generation.** The live one is used again, so a crash reopens the identical
bytes. When there is none, a new one is built from the Brain, because the Brain is
authoritative. A head without a store is the rest of a crash: it is removed. A
store without its head may hold the only copy of live messages, so the open
stops, and every file stays. The open also stops when an edit that was not
finished (§6) belongs to a generation that is gone.

**What the generation fixed about itself** when it was built (its facts) comes
from its sidecar, never from the settings of now. The tools and the prompt then
stay the same bytes after a restart.

**The pinned items of the head.** The sidecar lists them with their handles. An
older sidecar does not. Then the handles are read from the head's own Pinned part,
and never from a scan of the raw text: a line of a pinned file or of a Chat
record could look the same.

**The model.** pi's `harness.root` does not configure a store that exists already.
The model stored there would stay the previous one. So the stored model is
compared with the configured one at every open. A change in `config.json` or a
`--model` then works after a restart, without a collapse.

**The figures.** The latest answer is in pi's stored context, with the usage the
provider reported. It is read again at a reopen, so the bar does not start from
an estimate that has nothing to do with it.

**The footer's baseline.** It is the newest of two: a tool result that carries a
footer, and a block or delta that was kept. The search goes back from the end. A
block has its snapshot in the data of its entry. A continuation that `onYield`
makes cannot carry data, so it has no snapshot. The search then ends without a
baseline, and the next footer says once that the baseline was reset. That is
honest. To gather the state again would not be the same: it would describe now,
and not that block.

**The end of the open.** An edit that was not finished is recovered first (§6).
Then the harness goes on with what was running, a rest on a job is watched again
(§4), and the restores of the last collapse are placed (§7).

## 2. How an input goes in

`admitInput` is the way in for a message of the person, for a message carried over
a collapse, and for a start without a message. It does not treat the input as the
person's new word: `submitInput` does that (§3). A wake (§4) goes in through its
own task, and a skill's page is a write.

**One at a time.** The admissions of a session run in the order of the calls. A
delta is rendered against the baseline that the admission before it set. Two
messages sent together must not be rendered, or land, out of order.

**What goes with it.** SPEC.md §5.3 says which input gets a full block, which a
delta, and which nothing. The reasons:

- The block is real text in the body, so every later request sends the same bytes.
- At a start with no message the block is the input. `STATE_BLOCK_MARKER` only
  asks for one.
- A block or delta that comes with a message is a text part of that same entry, in
  front of the person's words. They are then placed together. As an entry of its
  own it could land rounds before the message. The Chat record does not hold that
  part, and whoever reads the person's words skips it.
- A message that arrives during a run brings none. The run has a block already,
  and the footers keep the model current to the last round. That is as fresh as a
  block rendered now.

**The stamp.** The person's message carries the handle of its Chat record, in the
form the head uses for that record. It is written once, as a part of the stored
entry. The model knows from the start what to call the message, and every later
request repeats the same bytes. Whoever reads the person's words skips it.

**A failure never keeps a message out.** A render that fails gives a block that
says the state is unavailable. When the Brain cannot be read for the stamp, the
message goes in without one.

**What waits goes in together.** Messages that were queued land as one batch at
the next boundary, and not one at a time, which is pi's default. The person
decided this on 2026-11-20. pi reads the setting at each use, so it holds for
steers and for follow-ups.

## 3. The person's new word

`submitInput` is for what the person says now. Whatever the agent was caught in,
this is a new direction. So before the message goes in:

- the chain of stalled collapses ends (§9). A collapse after it is not judged
  against the stall before it, and a later stall may drop the agent's pins again;
- the plain-text nudge may be given again. It is given once in a run, and a used
  one is not carried over;
- the work that a pause had cut off is not started by the end of the pause any
  more: the run of this message takes it up;
- text the agent wrote before is no answer to this message, so the count of unsent
  text starts at zero, and so does the one refusal of a rest (SPEC.md §10);
- for a steer, a `bash` call that waits minutes for a job returns (ADR 0002 §8).
  The message is then read at the next boundary and not after the wait.

The message is recorded as Chat when it is sent. The message itself still goes in
as the turn that the agent answers. A message carried over a collapse does not
pass here, so it is recorded once.

**A skill for one message.** The page goes in first, as an entry of its own, and
then the message. Carto does not wait until the page is placed. pi places every
queued write before the queued messages, and it refuses only a write that moves
the head, so the page is always read before its message. Until 2026-12-24 Carto
waited for it. A page is placed at a step of a run. So when the run was stopped,
nothing placed it, and every later message waited behind it.

## 4. A rest

SPEC.md §10 says what a rest does. This is how.

**It lives in the store.** A rest must survive a restart, so the wait is a task
that commits a real sleep on itself, and no timer of the host. A harness that is
opened again wakes it with everything intact. A test proves this with timers of
its own (`setTimer`), because it cannot wait the real seconds.

**It belongs to the conversation and not to the run that asked for it.** A run
that waited for its own rest could not hear the person until the rest was over.
So the run ends, the conversation is idle, and the rest sleeps beside it. The task
is a background task, so waiting for the end of the runs (`waitForRunEnd`) does
not wait for it.

**One rest may start the conversation again.** `RestDoc` names it. A person's
message is admitted in the same commit that ends the rest. Whichever comes first,
the wake or the message, wins. A crash cannot leave the message beside an old wake
that may still start a run. After that commit the sleeping task is stopped, only to
free it: if this is cut off, the commit still keeps it from starting a run.

At the wake, the next turn and the end of the task are one commit too. A crash or a
retry cannot commit one without the other.

`sleep` has a durable receipt (`RestCallDoc`). A call that is replayed makes no
second rest.

**Rests from before `RestDoc`.** A session made by an older version may still hold
a sleeping rest that no document names. `legacyAllowed` lets it wake, until
the next input or the next rest. The next input also finds those tasks and stops them.

**The wake's block is rendered at the wake**, never earlier, so a late wake is not
stale. A task definition is static. So each session builds its own, with a renderer
that knows the session (`createSleepTask`). A stored task has only its name and
version. That is why `sleep` can create `SleepTask`, which has no renderer, and the
session's own instance runs. Without a renderer the wake admits
`STATE_BLOCK_MARKER`, which is stripped from every payload.

**A rest on a job.** The rest is in the store and the job table is in memory. The
bridge is `RestWatch`: it watches the job for the task, and signals the store once.
The task sleeps on that signal beside its clock. A rest waits for one job, so one
key is enough. The harness is there before the watches are, so the task asks for
them when it runs.

- The watch is set after the sleep is committed. A job that ended in between is
  told at once, and the store keeps a signal until a sleep on its key wakes on it.
  So neither order loses the wake.
- When the end is already true, `watchJob` tells before it returns. Its cancel then
  does nothing, and the wake drops it.
- The rest may be over when the watch tells: its seconds passed, the person wrote,
  or a collapse closed the store. Then there is nobody to tell, and no error.
- After a restart a sleeping rest on a job has no watch, so the open sets it again.
  A restart emptied the job table, which answers `gone` at once. The rest wakes and
  says so, and does not wait out its seconds.

**The line that says why.** The state beside it says what the job is now. The line
says which end of the rest came first, so the agent need not work it out. It stands
inside the tags of the block or delta. A reader that takes the block as Carto's own
then takes the line with it. A long line of the job is cut at `WOKE_LINE_LIMIT`: the
whole line is in the job's output.

## 5. Pause, go on, stop, start

SPEC.md §9 says what a pause is, and ADR 0008 §9 how a reply is held.

There are two real pauses. `held`: a reply was on its way, and the same reply goes
on later, token for token. `interrupted`: there was nothing to hold, so the pause
lands on the round of tool calls and ends the run. That one does cost the work in
flight, and the person is told so plainly. With no run at
all there is nothing to end.

- Whether there is a run is read from the store, because that is where a run is.
  Stopping a run reads the same. So the host has no second answer to "is it
  working".
- When the run ended by itself at that moment, nothing was cut off, and the end of
  the pause does not start the agent.
- Pauses take turns. A second press can come before the first has stopped the run.
- A pause does not stop the clock of a rest. The rest is a durable task with its
  own timer, and nothing checks the pause when it wakes. So today the agent works
  during the pause, although the person was told that it "starts nothing of its
  own". SPEC.md does not say what should happen, and nobody has decided it
  (`docs/failed-run-breaks.md`, row 13).

**The end of a pause.** A held reply goes on. Where the pause ended the run, what
the person sent behind it goes out, because it would otherwise wait for their next
message. With nothing queued, the work goes on from a fresh state block, as after a
restart.

**A message sent during a pause** ends it (`sendAndGoOn`). With a held reply the
message goes in first and the reply goes on after it, so the message joins that run
and does not start another. When nothing is held, the message starts the run, and pi
places what is queued with it. So the pause ends without sending the queue on: that
would start a run of its own, and the message would wait for its end. The message
takes up the work that the pause cut off, so no state block is sent for it. When the
message cannot be sent, the pause stays. A pause that is still stopping the run is
waited for.

**What is queued behind a run that was stopped or failed.** pi ends the run and
leaves the queue as it was. Nothing places a queued message until the next input.
So a message sent while the agent was busy once stayed stuck after a stop, until a
restart admitted something. A `continue` places what is queued first, and starts
the run that answers it. When a run is active already it places the messages
itself. When the release after a failed run does not work, because the session is
closing, the message stays queued and is not lost.

**Stopping a run.** The abort waits for the running call of the model, and a held
reply can be waiting at the gate. So the abort is started first, then the gate lets
go, and only then is the end awaited. The other order would wait for ever.

**Starting without a message** (`resumeSession`). A held reply just goes on: a
state block would break it. While a run is active nothing happens. In every other
case (idle, resting, stopped, paused while idle) the pause and the chain of stalls
end, a sleeping rest ends (§4), and a state block starts the agent. No Chat record
is written.

## 6. Changing the live context

SPEC.md §4.1 and §8 say what the person may change. The text goes in as a pi
context edit. The entry stays in the store, and the head is not touched, so the
frozen part keeps its bytes. It is a rebuild and no collapse: nothing is swept, the
generation stays, and no grace is spent.

**Edits take turns** (`omitQueues`). pi queues a write to the context while a run
is active. Two quick actions would both start from the same old value, and the
second would bring back what the first removed. So each one waits until the one
before has landed.

**One part of a message.** pi edits a whole entry, and a row can be one part of an
assistant message. So the entry is replaced by its other parts, unchanged. Each
part keeps the key it had in the original entry.

**What a view shows.** The raw entries stay on the disk after an edit. The views
must show what pi really sends, and not the old raw messages.

**An edit in the external editor.** The exact contribution of pi is remembered
before the editor opens (`expected`, `before`). An edit is refused when the
contribution or the pin changed meanwhile, or when an entry lands while the edit is
being made. The editor never
shows a result's stamp or its footer. Both are put back where they were: the stamp
first, the footer last. The parts Carto put in front of a person's message stay
too.

**An edit that touches two stores.** A Chat record is in the Brain, and the live
text is in pi's store. The change is written to a journal in the Brain first and
placed in pi's store after that. After an interruption the journal finishes the
edit. When the context no longer has the text from before, recovery stops, and
neither copy is thrown away. A `chat` call that is selected in the live context is
edited through its Chat record, and not through a pin on a copy.

**A head that was written again.** An action applied now can freeze the head again
(ADR 0004 §13). The session takes over the new list of pinned items at the next
request, and never halfway through the call before it. When the sidecar cannot be
read, the old list stays.

**A Brain record, now.** The Chat text in the live context goes first, then the
record, then the head is written again. The model's view must change with the Brain,
and a record is in the head. That rewrite is the whole cost of acting now. A record
that was already gone is no error: the person may have acted on it a moment ago.

## 7. Restoring an item to the live context

An item goes back as the kind it was, as a passive entry in the store of the
conversation, where it came from. It does not go into the Brain, which never held
it. It is not pinned: the next collapse sweeps it again, and its grace starts again.

- A row in the archive has the original messages of pi. A result goes back with its
  call, because pi drops a result that has no call.
- The call gets a new id, made from the item's own id, so it cannot meet the old one.
- An older or damaged row may lack what pi needs (the provider, the model, the
  usage, the time). It is refused, and so stays in the archive. Of rows without
  messages only a message of the person can be made again from its text.
- A result gets the stamp it would have if it had landed now: the next numbers of
  the generation's log.
- The call and the result are two entries, so each is an ordinary item for the
  Context view and the sweep. Their request ids are fixed, so a retry after half of
  the work is safe.
- A conversation that does not take the write leaves the item in the archive.

**At the open of a session** the restores that a collapse has committed are placed,
and each is taken out of the archive only after that. The collapse therefore does
not place the items of its own report: that would be a second time. An ordinary
archive mark still waits for a collapse. An active run puts the restores off. Their
source stays marked and safe, and the next open tries again.

## 8. The person's action on one ephemeral item

The runtime decides, and the host only says what was done.

Deleting at the collapse is a mark. Acting now takes the item out of the model's
view, out of its pin and out of the list of released items. The collapse then
neither carries it nor archives it again. To archive is always now.

**Copy first, then remove.** A write to the live context that is cut off may leave
a duplicate. It never destroys the only copy.

An item that was pinned in an earlier generation is only in the Brain. It is
archived from its pin and stamped with the active model, so the person can restore
it.

**A pin.** To unpin releases the item, whoever pinned it, and the next collapse
archives it. To pin keeps the item as the head or the live context shows it, and
takes it out of the released list.

**A read of an Atlas node quotes a Brain record and not a file.** A pin on that text
would be read again at the collapse as a file named `A3`, found missing, and called
stale. So the person's pin goes on the node, as `collapse`'s `keep` does it. A
second press takes it off.

## 9. The bound on automatic collapse

SPEC.md §4 ("Bounded") has the rules. The session applies them
(`reviewCollapseRequest`), so every host behaves the same, and a stop is written to
the collapse log here.

- The request is taken before the first `await`. A second call that comes while the
  Brain is read finds nothing asked, so one request is judged once.
- The person can speak while the Brain is read. That ends the chain, and their own
  run is what happens next. So the state is looked at again after each read. What
  the review needs of the old state is read before it.
- Whether the agent has pins to drop is read from the Brain itself. A forecast that
  fails then cannot hide a pin. A Brain that cannot be read counts as no pins.
- The removed pins come from the forecast, with their sizes. When the forecast
  fails or misses one, they are named from the Brain with the size unknown. So the
  list is not empty while pins are removed, unless the Brain cannot be read at
  that moment.
- When the head cannot be worked out, the largest items are not named. Neither the
  collapse nor the stop fails for it.
- The verdict stays with the session (`collapseLean`). A host that passes on the
  reason and the trigger needs nothing more.

## 10. Collapsing the live session

SPEC.md §4 says what a collapse does. The order here matters:

1. The unanswered messages are read before anything is withdrawn. The abort settles
   what is queued, and the sweep removes the store that holds the rest.
2. The size of the later tool work is read too: the context that holds it goes.
3. The run ends and the session is closed.
4. For a forced collapse, the System Chat notice is written before the head is
   frozen, so that the rebuilt agent sees why the context was reset. For a lean
   rebuild nothing is written here. The collapse removes the pins and writes the
   notice in its own transaction, so a failed collapse leaves the Brain as it was.
5. The collapse runs. The new head is built from the Brain as it is after the marks
   were applied. It names the same person as every other text, and a pin that is
   archived is stamped with the model in use.
6. The exited jobs are swept after the collapse has committed, so a failed collapse
   removes none. It is before the next generation opens, so its first block and the
   jobs view do not list them.
7. The next session opens on the new generation.

A failed collapse is written to the collapse log too, so a stuck run can be read
afterwards.

**What is carried.** Only an automatic collapse carries messages: those still queued,
and those of a run that ended with a model error. pi settles the second kind without
an answer and the sweep archives them, so the rebuilt agent would never see what it
was asked. The block of a queued wake is Carto's own and is not carried. The block
that a carried message had is left off, and a fresh one is made: the first carried
message starts the run, so it brings it. The page of a skill that is still queued goes
in before the messages.

**A pause outlives an automatic collapse.** It is the person's. A state block is
the agent starting by itself, so it waits for the end of the pause. The person's
own words are never held back by it. After a collapse by the person the next
session is not paused. The person decided on 2026-12-05 that it should be
(`docs/database-plan.md`, question 13); that is not built.

**The fill** in the log is the figure of the state block: the last report of the
provider, input and output, and the tool work since. The reported input already
holds the tool work from before (`toolWorkAtLastReport`), so that is taken off and
never added.

## 11. Switching the model

The model is changed in pi's agent document. A stream in flight is not disturbed,
and the next request uses the new model. ADR 0008 §10 says how a request that was
prepared for the old model is handled.

## 12. Closing and wiping

`closeWithJobs` starts two things together: the session closes and the jobs are
stopped. The session closes first, so the agent starts nothing more. It then waits
for the commands that still run, and stopping the jobs ends those. The job table can
outlive a store, at a collapse. The watches of its rests do not.

**A wipe** runs after the live generation and the jobs are closed, in both hosts.
`cli.ts` owns the Brain that is in use, and replaces it before a new session opens.

In headless, `closing` is set first. Nothing that watches the session may then
start another collapse while the work of the old session is stopped. A watch that was
being set at that moment is stopped in a second pass. A step in progress is waited
for, so that step itself does not wait for the wipe. A line that waits for an answer
of the old session is let go, because the answer will not come. What waited behind a
pause was meant for the old session, and goes with it.

## 13. Headless: when a line acts

SPEC.md §9 ("Headless") says what the person can count on. To read and to work are
two things: a run can last for hours, and `/pause` and `/steer` must reach it.

**The queue** (`line-queue.ts`). Every other line waits there, and one worker
carries the lines out in the order they were written. `next` only shows a line, and
`take` removes it at the moment it is carried out. So a pause that comes while the
worker waits for a run also holds that line, and a wipe drops it. Showing a line and
marking the worker busy is one synchronous step. A line read right behind it sees
that the worker is busy.

**Turns.** A line for the agent, and the collapse a run ended in, run one at a time
(`exclusive`). `/pause` and `/steer` act beside them (`beside`). They wait only while
a line is half handed over or a collapse replaces the session. In the step that sees
the way clear they also start, so nothing comes between. A replacement of the session
waits for them in turn. A line that is not for the agent (`COMMAND`) takes no turn
in `exclusive`.

- A steer with no run to steer does not overtake the line that is about to go out.
  It joins the run which that line starts.
- `/use` waits until the runs have ended before its line is taken from the queue.
  Until 2026-12-24 a page had to be waited for (§3), and `/pause` could not act until
  then. That reason is gone; the wait is still there.
- `/resume` while a run is active is dropped at once, so that it does not wait for
  that run and then start another.

**During a pause.** The lines are held before the pause acts: the pause can end the
run, and the next line would go out. The worker takes nothing then, so a line that is
not for the agent is carried out as it is read. Steers wait. At the end:

- With a held reply, the steers go in before the reply goes on, so they join its run.
- Without one, the steers start the agent, and the cut-off work is not started
  a second time.
- A line that ends the pause is what comes next, so the cut-off work is not started
  either. The run is stopped and not only its stream: pi asks again for a stream that
  breaks off.
- At the end of the input a pause ends too. Nobody is left to end it.

**What waits, and taking it back** (`/waiting`). A line that the agent has not read
is in one of three places: in the queue, among the steers of a pause, or, when it was
sent behind a run that the agent started itself, in pi's inbox of the session. The
last is stored at once, so that it is not lost when Carto is killed. `waitingItems`
reads all three in the order in which the agent gets them.

- `/waiting` acts beside the worker, as `/steer` does, and the worker waits for it
  before it takes a line. Who was first is decided in one step: `remove` and `take`
  for a line of the queue, one commit of the store for a message in the inbox. The
  loser is told that the line does not wait any more.
- A message in the inbox is taken back with its Chat record. Otherwise the next head
  would show the agent an order that the person withdrew. To send it now, only its
  mode changes, so its record, its stamp and a rule's pin stay.
- A number is given when a line is first told or listed, and never again. A command
  that comes late can therefore miss, but not reach another line. The number goes
  with the message into the session. It hangs on the Chat record there, which a
  collapse carries over.
- Only a plain message can become a steer. `/use` and `/rule` bring more than their
  words, and the other lines act on the session.
- A question and its confirmation wait as two lines. When the question is taken back,
  it counts as called off, so the confirmation left behind does nothing.

**A question** (`/wipe`, `/scratch clear`) is confirmed only by the next nonempty line
that is read (SPEC.md §6). So the lines are compared as they are read (`questionOf`),
and not as they act. `/pause` and `/steer` act at once, while a `/wipe` written before
them can still wait for a run. The queue keeps the question with its line. A question
that a later line has already called off is still shown, with "cancelled" under it.

**A terminal as input.** `readline` then handles the terminal: the echo and the line
editing. Without that, a person could sit at a screen with no prompt and no way to
type. Piped input stays plain.

## 14. Headless: what is told, and when

- The agent also runs without a line: a timed rest wakes it. So headless watches the
  live run. That is how its chat is heard, and how its collapse is carried out. A
  line in progress handles its own runs, so the watch acts only in an idle moment.
- `chat` is printed when the agent speaks, and not at the end of the run. A run can
  last many minutes.
- That a line waits is said when a run is known to be in its way, and not when the
  line is read: a line written right behind another cannot know yet whether that one
  starts a run. So it is looked at whenever a line is added and whenever the worker
  or the run changes. A `/collapse` stops a run that the agent went on with by
  itself, so it is not said to wait, unless a collapse of that run has the turn.
- A turn in which the agent says nothing gets no remark. Silence is a real answer.
- A message and a steer can end in the same failed run. The reason is said once. A
  run that ended because the context ran out is not "nothing left to do": the
  collapse that follows is the answer.
- The review of a collapse reads the Brain, and headless may have begun to close
  meanwhile. So that is looked at again.
- A session that failed runs nothing more. Headless then ends, also when the agent
  was working by itself and no line waits. Once a collapse has closed the old session
  there is none to go back to, so a collapse that fails after that is a failed
  session. The first error is the one that is told: what a failed session says about
  its closing is not.

**The window.** The active window follows the provider's catalog (ADR 0008 §2 and
§4). A refresh that fails says nothing, and the last known window stands. The
person may switch models while a slow server is asked. The answer is then about the
earlier model, and is dropped.

**Why a run ended.** The words are the same in the transcript, in the status line and
in headless (`runEndText`). A server's own error text can hold anything: a control
code in it would clear the screen it is drawn on, so it is made safe. Some servers
answer with a whole page, so it is cut at `RUN_ERROR_MAX`.

## 15. The lock on a project

SPEC.md §6 ("One Carto on a project at a time") has the rule. pi lets one process
write a store and has no lock of its own. A second Carto took over the unfinished
run, and the first one failed at its next write (VESSEL, 2026-12-22).

The lock is an open SQLite transaction on a file of its own (`open.lock`). The
operating system drops it when the process ends, however it ends. So a crash leaves
nothing to clean up, and a pid that is used again means nothing. The note beside it
(`open.json`) only gives the words for the person. The lock itself decides.

- The open connection is referenced (`held`) for as long as it is the lock. A
  connection that is garbage collected would drop it.
- The file is made before it is opened, so its identity can be compared. A wipe can
  take the file away while a second Carto waits for it. That one would then hold a
  file that is no longer at the path, so it tries again.
- After a wipe the new `.brain` needs a lock of its own (`renew`). The new one is
  taken before the old one is let go. When the wipe left the file, nothing is done:
  this process still holds it, and would wait for itself.

## 16. The start and the end of the program

- A terminal gets the workspace. Anything else, such as piped input or CI, gets the
  line driver, and `--headless` forces it.
- The versions of Node and SQLite are checked before the config file or the Brain is
  touched.
- The person's name is decided once, in `cli.ts`. The workspace, the line driver, the
  tool descriptions and the state then name the same person, and nothing guesses a
  second time.
- Help and a mistake in the config do not need the store, the providers or the
  terminal interface. These are loaded only when a session is asked for.
- Only a local server says its capacity while it runs. The person can switch to one
  later in a run, so the config decides whether the window is refreshed, and not the
  model of the start.
- When whoever read the output has gone (EPIPE), the agent goes on. Its work does not
  depend on the output.

**The end.** Headless, at `/quit` or at the end of its input, and an error end the
process with `endWith`, and not only with an exit code. An input pipe that
somebody holds open, or work that a failure left behind, would keep the process
alive with nobody reading it. What was written must reach its reader first. A
reader that takes nothing for `DRAIN_MS` is not waited for any more.
