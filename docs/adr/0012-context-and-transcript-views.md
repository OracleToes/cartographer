# ADR 0012 — The Context view and the transcript: one prompt, shown two ways

Status: accepted. Absorbs the decision-record comments removed from
`src/ui/context-view.ts`, `src/ui/transcript.ts` and `src/ui/prompt-handles.ts`.
SPEC.md §2.3, §3.1, §3.2, §4.1, §5.1, §5.4, §5.5 and §8 carry the normative text.
The pointers in the code name the section here.

## 1. One prompt, two views

The Context view is the prompt the model reads, in the order it reads it. It is
not a browser for the Brain and not a debug dump. It is the prefill itself, with
a fold tree over it.

- The **head** is fixed: the system prompt, the tool definitions, then the frozen
  projection (the Brain and the pinned material).
- The **body** is the live context in the order it occurred: the person's
  messages, reasoning, tool calls and their results, one entry at a time.
- A **tail** appears only in a stand-alone frame: a preview or a test that gives
  no kept state messages. A live context keeps its state blocks and deltas in the
  body, where they were placed.

The transcript is everything the agent does, as one document read from top to
bottom. Its order is the context's order, not arrival order: frozen Chat and
pinned items first, in the head's order, then the live body. A line that is
submitted but not yet placed sits at the end, faint and labelled, until the run
reaches a boundary. Swept or archived content is not kept as history.

Nothing in the transcript is data. The workspace rebuilds the landed list from
the session and the Brain at every drain, and pushes the round in flight
separately.

## 2. Handles

A Brain record has its handle from the Brain's own table (`A`, `L`, `C`).
Everything else in the prompt is ephemeral and has no record to hold a handle:
reasoning, the agent's plain text, tool calls and their results. Each one is
numbered once, when it lands, from the generation's log (`HandleNumbering`). `X`
is one ephemeral item and `R` is a call's result. A `bash` result is `S`, because
it is quoted far more than it is cited.

A number is never moved or reused. Removing an item leaves every other handle
where it was. So the handle of a landed item is the same in the transcript, in the
Context view and in the agent's own prompt. `promptHandles` only reads the
numbers: it counts nothing, and nothing moves when an item goes.

`wireOrdered` drops the entries that send nothing: an entry the person omitted
whole, or a reply that was interrupted or failed. Their numbers stay taken, so the
handles are read from the whole log and never from the entries that are left.
`contextPrompt` gives the Context view the entries and their handles from one log.
Until 2026-12-24 the app numbered the entries that were left. When a dropped entry
had `X` numbers, every later `X` was then too low, and the agent could keep the
wrong item.

`promptItemsOf` feeds the numbering every entry it is given, in log order, an
omitted one included: the numbers of an omitted entry stay taken. This holds only
when it is given the whole log, not a list that `wireOrdered` made.

The handle is also written on the item. A pin made from the item then keeps the
number it landed with.

A person's message is its Chat record, so its handle is that record's `C`. The
handle is stamped on the message when it is admitted, and read back from there.
An older entry has no stamp: the record it is bound to names it. A message that
is not a Chat record (a restored item, a skill's page) is an ephemeral item like
any other and takes an `X`.

A result is its own item with its own handle. It arrives as a message of its own,
and pinning it pins the result, not the call that asked for it.

A pin has no number of its own. It is named by the entry it marks: `P A3`. It is
the same pin in the block, in the head and over an archived item, and the name
says which entry without a second table to look it up in.

An item that has not landed yet is numbered ahead (`HandleNumbering.ahead`): the
parts of a reply that streams get the numbers they will have when it lands,
counted by the same rules over the same log. The card of a running tool shows the
`X` of its call, which has landed already. When the result lands, the row shows
the handle of the result. When the log cannot be read, a card shows no handle.

A Context view that is given no numbering counts its rows itself. That is right
for a frame that stands alone. When a numbering is given, a row that the numbering
does not know shows no handle.

## 3. The order of the request

pi-durable's own `orderToolResults` decides the order in which the messages are
sent. The package does not export it, so `wireOrdered` mirrors it for entries.
Handles, the Context view and its payload all read this order.

- An entry's first message stands for the entry. An entry whose list of messages
  is empty is left out: any entry that was omitted whole, and a reply that was
  interrupted or failed.
- The results of an assistant message are taken from anywhere before the next
  assistant message, and put directly after it, in call order.
- A call with no result gets the "unavailable" result that pi-durable makes up.
  Here that is a stand-in entry with a negative id.
- A duplicate or unmatched result is dropped.

A result that is in the log but was omitted is gone, not pending. The stand-in
that the prompt writes for it is no item, and `promptItemsOf` gives it no handle.
Its row in the Context view shows no handle either. The stand-in for a call that
still runs shows the handle its result will have.

## 4. Results

One result is one item: its text parts are one message to the model.

The stamp a result carries is what the agent was shown, so the stamp gives the
handle. A result without a stamp takes the number reserved for it at its call,
which is the same number.

A result names only the id of the call it answers. The call names the tool and
the path it was pointed at. So the calls are walked first: that is how the sweep,
and a pin, know that a result is a `read`'s, and of what file.

The state footer rides on a result, and the model receives it. In the Context
view the footer is a row of its own directly under the result. A result sorts
last in its entry, and only its footer sorts after it.

## 5. Reading the frozen head

The projection is prefixed to the first user turn on the wire. `parseProjection`
splits it back into its entries. That is a read of those bytes, never a render of
the Brain. Only a frame that is given no frozen bytes renders the Brain, the same
way a collapse does.

A record or a pinned item is found by its handle. A Chat record and a pinned file
are found by their header, then the length line that follows it (`⟂ 4 lines`),
then exactly that many lines. Their text sits in the head as written, so it can
hold any line, and only the count says where it stops. The text is never scanned:
a line in it that looks like a header, a region title, a blank gap or a length
line is just text.

A head written before the length line existed has none. Its text is read as
indented lines, and the indentation is removed.

Between entries of the files part, an empty line is the gap before the next part.
The blank line that separates two parts belongs to neither.

The handles of the working items in the head are read from its Pinned part only.

## 6. The rows of the head

The head is frozen, so it can hold what the Brain no longer holds, or holds
differently. The model still reads it, so it has a row. When the Brain no longer
holds the record, or the pin was taken off, the row says that it leaves at the
next collapse.

Nothing is listed in the head that the head does not hold. A record or a pin that
waits for the next collapse has no row there. It shows where it really is: a
pinned item on its body row, any pin in the text of the state.

A pinned file's row is the lines the collapse read, in both ways of reading the
row. A file the head holds can be acted on whether or not it is still pinned: `p`
unpins it, and on a row that says it is leaving, `p` pins it again, so the head
keeps it.

A file is named by the handle that the project's table gave it. Numbering files
here again would let the two disagree.

## 7. The rows of the body

The body is never sorted by kind. It is ordered by context entry, then by the
place within the entry. The order is never parsed from an id: a message's id can
be a composite (`"7-0"`), and a work item's id is a sweep key, stamped with the
generation, that carries no order of its own. A caller that leaves the entry out
gets its lists in their own order, the person's messages first.

A block carried by a person's message precedes that message. A person's message
precedes the work that its entry produced.

A Chat record is in the context once. One in the frozen head is listed there. The
person's words said since the freeze are live body rows, which act on the record.
The agent's own words since then are in the body as their `chat` call. Neither is
in the head until the next collapse, so neither is listed there. A live line
whose record is not named is matched to a record with the same text, in the order
said. `null` says that it cannot be matched safely, and then it is not matched.

A kept block or delta is a row where it sits. The newest one is the current
report; older ones are history. A continuation that carries the plain-text nudge
says so, because the nudge is part of the row's kept text. Nothing is added per
request, so with kept state messages there is no tail.

A pin placed since the freeze is not in the head and has no row there. The item it
pins is a body row now, so that row carries the pin and says that it waits for the
collapse, the way a row marked for delete says so. A person's line with no Chat
record shows the pin only.

A file pinned since the freeze has no other row. In a stand-alone frame the state
block at the tail lists every pin, so the tail carries the highlight for the file,
and for the waiting items too, and names them. In the app no row shows it yet;
SPEC.md §8 says that the state row does.

## 8. List, detail and fold

The Context view has two forms, as the books have. On a wide screen it is a list
and a detail, each in its own scroll view, so reading a long entry never moves
the list. On a narrow screen, in a stand-alone frame and in a test it is one pane
(`render`), and an entry's body opens under its own row. The view knows which form
is on screen by which of them was drawn last.

Every entry has a fold in the single pane, and none starts open. The prompt is
long, and its shape is the first thing to read. A call's arguments, a result, the
person's own message: all fold the same way, so there is one class of row and not
two. The split has no fold on an entry, because the detail is the body. A section
closes to its heading in both forms, which is how a long head becomes one line.

`toggleAll` is the counterpart to the fold of one row, for when the person wants
the shape of the prompt back and not a page of prose. In the split the same act
closes every section to its heading, or opens them all.

`tab` swaps the two ways of reading an entry that has two: as a person reads it,
and as the model receives it.

`h` goes from an entry to its heading, and on a heading it closes the section. It
does not close an open entry; `enter` does.

## 9. The cursor

The app refreshes the Context view on a timer while a run is going. The cursor
stays on its entry, by id, across a refresh. Going back to the top each time is
what made the cursor look as if it jumped while scrolling. When the entry is gone,
the cursor goes to the nearest surviving entry before it, then to the next one
after it. Deleting the last entry therefore moves up, and not to the top. A cursor
on a heading stays on that heading.

`j` and `k` walk the entries and pass over a heading. A heading is reached with
`[`, `]`, `h` or a click, so a walk down the prompt never stops on a row with
nothing to mark. Half a page from a heading counts from the entry under it.

The view lives in a scroll pane, and only the pane can scroll, so a cursor that
moves below the fold must be brought into view. In the split the list is one line
a row, so the line is known without a render, one row stays in sight either side
of the cursor, and the detail goes back to its top for the new entry. In the
single pane the line numbers come from the last render, which is the only place
they exist. A view that has not rendered yet has nothing to reveal.

`esc` undoes one thing at a time: the filter being typed, then the detail's keys,
then a filter that was kept, then the view.

## 10. The filter and the size order

A closed section, the filter and the size order are ways to look at the prompt.
None of them changes it. The filter hides the entries that do not match. The size
order drops the headings and puts the largest entry first, so a cursor on a
heading moves to an entry.

An entry is shown when it holds every word of the filter. The match is on plain
substrings, not the fuzzy match the books use: an entry can be a whole file, and
letters in any order are found in every long text.

## 11. What a Context row shows

- The handle's letter already says what kind of thing an entry is, so the name
  column holds its name: `read`, `bash`, `thinking`.
- An Atlas or Ledger record has no name but its own title, so it has no name
  column, and the title starts where a name would. Only a row in a later part of
  its group has the word `continued` there. The time the record was written is left
  out: the detail has it.
- The name of a state row is its form. `current` is a badge, and a row that is
  history is drawn faint, so the one report that is current stands out.
- A result says how many lines it is before its first line, when it has more than
  one.
- The pending action comes before the name and the preview, so it survives a
  narrow pane.
- In the split's list a row is always one line. Its mark and pin are cut to a
  word: the detail beside it says them in full.
- Token costs are aligned at the right edge so they can be scanned down a column.
  The column is as wide as the dearest entry, so every preview ends in the same
  place. A row with no room for a preview gives its cost only its own cells.
- The pin badge names who placed the pin. A view with no person of its own says
  `you`, which is what a stand-alone frame means.

An entry's label and summary are not changed for this. `shapeOf` only decides how
the row spends its cells.

An open body is a paragraph: never a preview and never clipped. `BODY_INSET` is
the exact visible width of the gutter, the `│` and its space included. A wrapped
line then lands inside the pane, and not one column past it, where `padLine`
would clip it.

The wrapped detail is kept between frames, because an entry can be a whole file.
What the view keeps is keyed by the entry, and the wrapped detail by its width and
display mode too, so `invalidate` has nothing to drop.

## 12. Pins and marks from a row or a block

A block of the transcript is named in the Context view's own terms (`part`, `id`).
A key pressed there is the same act as the key on that view's row: a Chat block is
its Brain record, a card is the ephemeral item it renders.

The keys and the palette call the same functions, so they cannot drift apart.
The marks are the same in the list and in the detail, as they are in the books.

A person's live line that is bound to a Chat record acts on that record. So a mark
placed on the live line lands on the record.

The agent's own Chat since the freeze is its `chat` call. Once the call wrote its
Chat record, the row is that record: `p` pins the record, and `a`, `d` and `u` mark
it. Pinning the call item instead would not hold the words against the agent, and
would carry them twice into the next head. Before the record exists, or when it is
gone, `p` says so and pins nothing.

A person's line with no Chat record (a restored message, a skill's page) is an
ephemeral `X`. `p` pins that item in both views, and the row wears the item's pin.

A card in flight can be copied, but only a landed card can be marked or pinned.

An armed `!` means a rebuild in place, not a collapse, and the Context view's
border says so. A key that turns out to be the most expensive operation there is
would be worse than no key at all.

The cursor in the transcript is a bar in the margin. It is red while the next `a`
archives.

## 13. Blocks, cards and rounds

**Blocks.** A person's line is a block with a cyan spine, the word `you` and the
text in body ink. It is never folded and never cut. An agent's Chat is the same
block in the agent's green. Chat is the only channel that addresses the person, so
it is the only thing at full weight other than the person's own words. The spine
runs the whole height of the block, so a long reply reads as one object, and the
person's words and the agent's are told apart by the bar beside them, not only by
the label at the top.

**Cards.** Everything else is a card: reasoning, plain text, tool calls and their
results. It has its own hue and is quieter than Chat. A card has three states, and
openness is not a boolean: a long result needs a page, a short one does not, and
neither needs to push the transcript off the screen.

- *Folded* is the header only.
- *Open* is a window on the body. It is generous, because an open card is read, not
  skimmed.
- *Full* is the whole body and no window.

A card in flight opens by itself, because the person watches it arrive. Its window
is on the end, where the new words are, so the rule that counts the hidden lines
sits above them. A landed card starts folded, because the transcript is read for
what it said, not for every argument it passed. Its window is on the start, and the
rule sits under the last shown line, where the reader arrives at it. Either way
the rule is the control that shows the hidden lines, so the count is never a dead
end.

The handle follows the label, as it does on a voice block (`you C1`). So every
card's caret stands in the same column, with a handle or without.

A call's arguments that are not complete JSON yet are shown as they are.

**Rounds.** One completed model round folds into one row: a turn card. The row
names what the round called, each name in its own hue. A name that repeats in a row
is counted, not repeated. The results are counted at the right edge, in columns
where numbers end and words start in one place from row to row. The word that is
the same on every round is left out, so the eye lands on what differs.

- In a narrow pane the names are cut, and the count follows them on the same row.
  Where the columns leave no readable name, the row keeps its own short count.
- Folded rounds without Chat stack with no row between them, so a run of work reads
  as a table.
- Chat inside a round sits under the row, drawn as Chat is drawn everywhere, open
  by default and foldable. A stop-reason line shows only when the round is open.
- An open round indents its cards one step. Opening a round opens its cards, except
  one whose state the person already chose. So a manual fold survives the round
  being folded and opened again.
- The cursor walks the round before its children. A round copies whole, folded or
  not.

`ctrl+e` folds everything when a card or a round is open, else it opens everything:
one key for "show me the working", pressed again to put it back. A card inside a
folded round is not on screen, so it does not count as open.

**The page.** Every line has a left margin, and the page's own colour runs to the
pane's right edge. So the transcript reads as a surface, not as glyphs that float
on whatever the terminal had. A header sits one step above the body, so the start
of each entry is seen at a glance.

## 14. The stage

The stage is the rows at the tail of the transcript that are reserved for the
round in flight while a run is on. Its height is fixed. Without that, a round that
streams open and then lands as one folded row would push the landed transcript up
and drop it back down, every round. With it, the landed rows move by one row for
each landed round, and the work in flight plays inside the stage.

The stage is a rule, then a window on the rows of the round in flight. It is blank
but for one line while the next round has not started. The window follows the tail,
because a card in flight is read at its end, until the person scrolls it. A new
round follows its tail again.

The wheel over the stage scrolls the stage, and the page stays put. At either edge
the wheel is handed on, so a flick past the stage's top or tail scrolls the page.
While the window is off the tail, the rule is the page's own "jump to latest"
control. The stage has its own scrollbar down its right edge, a proportional thumb
on a hairline track, as the page has.

The cards are drawn as usual and then cut to the window. Everything they recorded
about their rows moves with the window, and rows outside it go.

## 15. The mouse

A press is not handled in either view. pi-tui starts a text selection from it, and
a press that does not move comes back as a click. In the detail nothing is handled
at all: pi-tui selects text there, by drag, double click and triple click.

A click that does nothing is not handled either, so a double click selects a word
there.

In the transcript:

- A click on a header folds or opens the card.
- A folded round is one object: a click on its row opens it. Chat under it has its
  own header: a click there folds or opens the Chat, and a click on the Chat's
  text does nothing. An open round is a container of cards, so only its header
  folds it again.
- When the body is longer than its window, a click on the body or on the rule shows
  it in full, and another returns to the window. A short body already shows
  everything: there is no full view to go to, and a click on it must not fold it.
- A click never pins or marks. Those are keys, on a selected block.
- The wheel belongs to the page, except over the stage (§14).
