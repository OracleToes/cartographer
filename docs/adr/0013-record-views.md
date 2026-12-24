# ADR 0013 — The record views: Atlas, Ledger, archive, skills and jobs

Status: accepted. Absorbs the decision-record comments removed from
`src/ui/atlas-view.ts`, `ledger-view.ts`, `archive-view.ts`, `skills-view.ts`,
`jobs-view.ts` and `record-controls.ts`. SPEC.md §3.3, §4.1, §7 and §8 carry the
normative text. The pointers in the code name the section here.

## 1. A list and a detail

Atlas, Ledger, skills and jobs are each a list and a detail. A view gives the two as
`listPane` and `detailPane`, and the app mounts each in a scroll view of its own. So no
view keeps a scroll offset by hand or caps its lines. In Atlas, Ledger and jobs the app
hands the scroll views back with `attachScrolls`, and the keys then scroll the real
viewport. The app lays the panes out for the width it has (SPEC.md §8).

`render` gives the two panes as one column. That is a stand-alone frame, for a test or
a caller that does not lay the panes out itself.

The archive is one pane (§5).

## 2. The keys of Atlas and Ledger

The keys are vim's: `j` and `k`, `g` and `G`, `/` to filter. `l`, the right arrow or
`enter` gives the detail the keys. `h`, the left arrow or `esc` gives them back to the
list. `esc` in the list goes to Chat. In the detail the same keys scroll the detail's
own scroll view.

## 3. The marks in the two books

The person has the same four acts on a record of the two books (Atlas and Ledger) as on
a row of the Context view: `a` marks for archive, `d` marks for delete, `u` withdraws,
and `!` arms the next mark to apply now. `RecordControls` holds the acts for both
books, so neither can read the keys in its own way. The app routes its callbacks into
the functions that the Context view uses.

The keys mean the same in the list and in the detail. So the detail pages with `ctrl+d`
and `ctrl+u`, and not with `d` and `u`.

The next mark spends the arming, and a withdrawal ends it.

## 4. The rows of the Ledger

The status comes first, as one mark in a column of its own: which records are open is
what the list is read for.

## 5. The archive

The archive is the person's, not the agent's. Nothing here renders in the context,
nothing here has a handle that the agent can name, and no tool reaches this view. The
panel's title says whose it is, so the person always knows which layer they look at.

**The palette.** The archive is a layer over the same UI, and the palette is part of that
UI. A command that worked only from a key press would be half a layer. So the view offers
the selected item and one method for each act, and the palette does what the key does.

**Deleting.** `d` takes two presses, as it does for a file in the Tree. An
archived item is one that the person already lost once, and the second press is what makes
the loss deliberate. The first press marks the item, the second applies that mark now.
`!` does not replace the second press. Any other act, a move or a new filter disarms it.
The row says `d again: delete now`, because a key that does nothing visible the first
time looks broken.

**Applying now.** `!` arms the next `r`: the item is then restored now and not at the next
collapse. It costs work, so it is armed explicitly every time, and it clears itself.

**A refresh.** The archive is read again while it is shown. The same item stays selected,
with its arming and its open detail. When that item is gone, the cursor stays near its
place in the list.

**The page.** The list draws a bounded page around the selection. The line of the
selected row on its page is known only when it is drawn, so the next render tells the app
which line to bring into view.

**A row.**

- A mark is a decision that waits for a collapse. The row says which one and who made
  it, because a mark that nobody can see looks as if nothing had happened. It comes before
  the kind and the pin, so it can still be seen when those are long.
- The result of a `read` is not just text: restoring it says something about a file. So
  its row names the path, when the store recorded one.
- A pin is named `P` and the last part of the item's id. An archived record has no Brain
  handle here. The type `ArchivedItem` has no field for one. SPEC.md §5.4 names a pin by
  the handle of its entry. The view does not do that yet, so two rows can show the same
  name, such as `P x0`. `handleOfRow` still looks for a handle that nothing writes.

**The full item.** It shows the text, and then the stored item as JSON. JSON keeps every
field of the record and of the ephemeral payload, not only what the summary shows. The
wrapped lines are kept between frames. They belong to one item and one width, so
`invalidate` has nothing to drop.

## 6. Skills

The list shows every skill that Carto found, grouped by the repository it came in. The
detail is the page of the selected one. The person turns a skill on or off for this
project, or arms one for a single call. A skill that is on is the agent's to read whenever
it wants. An armed one is read once: its page goes in front of the next message the person
sends.

A fresh view does not open on a heading when there is a skill under it.

The view does not scroll itself. It tells the app the line of the cursor, only on the
render after the cursor may have moved. Other renders leave the scroll alone, so the wheel
can move the cursor off the screen.

`on` and `off` stand in a column of their own (SPEC.md §8), and the column stays inside the
pane however long a name is. The row of an armed skill also says `next message`. When it
does not fit, the column gives way: that a skill is armed is worth more than its place in
the column.

## 7. Jobs

The view is the live console of the jobs, and the person and the agent share it. Every
line that the agent sends to a job is shown here (`> …`). Every line that the person types
here goes to the child's stdin. The agent sees it at its next `bash` call into that job,
and in the unread count of the state.

The view has the shape of Atlas and Ledger, and one more panel for the line being typed:
input for a job, or a new command.

## 8. The mouse

A press is not handled. pi-tui starts a text selection from it, and a press that does not
move comes back as a click. In a detail nothing is handled: pi-tui selects text there, by
drag, double click and triple click.
