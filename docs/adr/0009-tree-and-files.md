# ADR 0009 — The project's files and the Tree view

Status: accepted. Absorbs the decision-record comments removed from
`src/runtime/project-files.ts`, `gitignore.ts`, `tree-handles.ts`,
`workspace.ts` and `paths.ts`, and from `src/ui/tree-view.ts`, `tree-rows.ts`
and `tree-actions.ts`. SPEC.md §2, §5.4, §6, §6.1, §6.2, §6.3 and §8 carry the
normative text. What `paths.ts` does for the scratch folder is in ADR 0001.
The pointers in the code name the section here.

## 1. What Carto keeps, and where

The Brain is the only durable storage, and it lives under `.brain/` inside the
project. The agent holds no path into it: the runtime computes the paths, and no
tool takes a `.brain` path.

Outside the project Carto keeps one file for all projects,
`~/.carto/config.json`. It also reads the person's skills from
`~/.carto/skills/`. `CARTO_HOME` overrides the directory, for tests, for scripts
and for installs side by side.

`.brain` is prepared before any session file is made. Its `.gitignore` is created
exclusively (`wx`), which does not overwrite an existing file or follow a link.
Rules that are there already are kept. The last rule in force must be the one that
ignores all contents, this file included, so `*` is added at the end when it is
not there. Opening the project again adds nothing.

A wipe asked for in the workspace happens in the CLI. `runTui` returns
`WIPE_REQUESTED`, and the CLI wipes only after all session stores are closed.

## 2. Two walls

Every tool that names a path has it resolved against the project root, and `.brain` is refused
before pi's file tools see the path. That is a limit of scope, not a gate of
trust. The shell cannot be scoped this way: it starts in the root, and the wall
is what the other tools enforce. `refuseBrainPath` keeps the wall in one place,
and every file tool passes through it.

A path has one identity under a project root. A path inside the real root comes
back as the root as given plus the relative part, so a linked root and its
real directory name one file the same way. Only the root is made canonical: two
links to one file stay two identities. The pins of `collapse` and the handle
table share this rule (`canonicalUnderRoot`).

The person's side has a wall of its own, `insideProject`, which also refuses
`.git`. The Tree reads no folder and deletes nothing that it refuses.

## 3. The path a file tool takes

`assertFileScope` guards the path that pi's tool will really use, the targets of
existing links included. For a file still to be made it resolves the closest
parent that exists. A link that leads to nothing is refused.

pi's `read` and `edit` take the first spelling of a path that exists: the path as
written, its macOS variants (a narrow space before AM or PM, decomposed accents,
a curly apostrophe), then the same with Unicode spaces as plain ones. Carto looks
for the same spellings in the same order, so that it checks and names the file
that pi serves. Each spelling is guarded before it is looked for. Only the given
path is varied, never the root. A malformed `file://` URL is an ordinary path, as
it is for pi.

A leading `@` belongs to the name. A read saved before pi-durable 1.11 may carry
one that the tool dropped then, so for a saved read the path without it is tried
last.

A pin is checked when it is placed: a regular file, readable, no image. It is
checked again when the head is built, because the file may change later. The
contents of a file, not its extension, decide whether it is an image.

## 4. Project settings

The settings in `.brain/settings.json` are the person's. They are kept outside
the part of the Brain that the agent is shown.

A change is merged into the file, and the file is replaced in one step: a
temporary file is written and renamed. That comes before the live state is
updated, so a failed write never changes the mode in silence.

## 5. Git's ignore rules

These files are read: the project root's `.gitignore`, `.git/info/exclude` below
the project root, and the `.gitignore` of each folder below the root.

These rules are known: comments, blank lines, negation (`!`), rules for folders
only (a `/` at the end), anchored rules (a `/` at the start or inside), rules for
a name (no slash), `**`, `*`, `?` and `[...]` classes. A pattern with a slash is
anchored at the folder of its `.gitignore`, as in git; one in
`.git/info/exclude`, at the root. `**/` stands for zero or more leading folders,
and `**` elsewhere for any text, slashes included.
`*` and `?` stay inside one segment. A class is passed on to the RegExp, with
`!` as its negation. A `[` that nothing closes is an ordinary character.

Deeper files win. Within a file, later lines win. The last rule that matches
decides, and a negation includes the entry again.

An ignored folder is not entered. It is not filtered out afterwards. Git cannot
include a file again when its folder is excluded, so neither can this, and this
is where the saving comes from. When the person asks for ignored files, an
ignored folder is listed and walked like any other, and all of it counts as
ignored.

Different from git on purpose:

- The global excludes file and `core.excludesfile` are not read.
- `.ignore` files are not read.
- The rules apply outside a git repository too. A `.gitignore` in the root is the
  project's own statement of what is generated, and the odd cases at the edge of
  a repository are not something a map of the project should inherit.

A caller that has already listed a folder can give `deeperIgnoreChain` the names
in it, which saves a look at the disk.

## 6. The handle table

SPEC.md §5.4 says when a file gets a handle and when it loses it. One thing there
is not so: it says "never on a timer". While the Tree is open, a timer in `app.ts`
refreshes it, and each refresh retires the handles of files that are gone from a
folder shown whole.

A retired handle keeps its row, so that it reads as retired and not as unknown. A
path that is now of the other kind, such as a file replaced by a folder, retires
its handle and takes a fresh number. What was inside a folder is retired with it.

The table lives in the Brain's own database file, in two tables of its own, for
three reasons. The project already has exactly one persistent store. A wipe
removes the whole `.brain` folder, so the table goes with the Brain it belongs
to. And the file is already ignored by git.

It is not part of the Brain document. That document is the agent's memory and is
rewritten as one value. This table is bookkeeping about the files on the disk,
and is updated row by row.

It uses the store's own connection, never a second one. `node:sqlite` is
synchronous. A second connection in this process that waits for a lock held
across an `await` would block the very event loop that the holder needs, and time
out. One connection queues its transactions instead.

The counters are rows, and a number is taken inside a `BEGIN IMMEDIATE`
transaction. So a number is unique across processes as well as within one: a
second process, with its own connection, waits for the first writer, up to the
busy timeout, and does not overwrite it.

The write lock is taken only when something changes. The tables are created once
for each connection, because each statement that creates one takes the lock. When
every path asked about is known, the answer comes from a read alone.

An entry is stored under its path from the root, with `/` as separator and `.`
for the root itself, in the identity that `canonicalUnderRoot` gives. What is
under a folder is found as a range of keys, `src/` up to `src0`: that uses the
index on the path and never a pattern match, and it takes `src/a` but never
`srcx`.

A link counts as what it points at. A dangling link is still an entry, a file.

## 7. Reading folders and walking the project

`ProjectFiles` reads one folder when the view shows it, and walks the whole
project in the background for search and folder sizes. Both work in short slices,
so a large project never holds up the screen. The first `FIRST_STEPS` steps of a
read run at once: a small folder opens on the key press. `readNow` and `walkNow`
do not give the thread back. The app uses `readNow` only when the handle table
cannot be had; else both are for a preview and for tests.

Reading folders and walking never go into `.brain` (the Brain's own storage),
`.git` (the repository) or what a link points to. A link is listed, never entered.

The names of a folder are compared by a key that is made once for each.
`localeCompare` on a folder of 40,000 files holds the thread for most of a
second.

The first walk is of use while it runs: what it has found is known at once, and
`progress` is called now and then. A later walk replaces the known project when
it has finished. So `forget` changes the list of entries in place: a first walk
that is still running adds to that same array.

When `showIgnored` is called while folders are being read, that reading is
dropped: it answers a question that nobody asks any more.

A stopped walk ends its generator with `return`, which closes the folder it was
reading.

The walk is breadth first. Its loop goes over a queue that grows while it is
walked. Children come after their folder, so going backwards every total is ready
when its folder needs it.

An entry may be gone by the time it is looked at, and is then no entry any more.
But a name that is not UTF-8 cannot be asked for either, and that entry is there.
It is shown, with no size and no date, and nothing can be done with it. Such a
folder cannot be read, so whatever holds it is not counted as if it were known
whole.

## 8. One file: its text, and what git says of it

`readFileText` asks what a path is before it opens it: opening a pipe or a device
can wait for ever. When the text is cut at the limit, the decoder runs with
`stream`, which keeps back a character that the limit cut in two.

Git runs without optional locks (`GIT_OPTIONAL_LOCKS=0`). It runs while the agent
commits, and must not hold the index against it.

Git names paths from the repository, with links resolved. The Tree names them
from the root as it was given, so each path is translated. `-z` brings a path
with a space or a newline through whole. All untracked files are asked for, so
that each new file has its own name and not only its folder's. The source of a
rename or a copy is the next field, not a record of its own.

## 9. Search

SPEC.md §6.3 says what matches. The looser match (pi's fuzzy match, the letters
in order) is tried only when no path has all the words, so that an exact word is
not lost among paths that merely contain its letters.

The matches come from the walk, which can be minutes old. So a refresh takes out
the ones that are gone from the disk. `/` asks for a new walk when the last one
finished more than five seconds ago, or when there was none, unless one is
running.

While the walk goes on, the cursor moves to a better match that it finds. The up
or down key ends this, and so does any key that reaches the view once `enter` has
kept the search. A click does not, and neither does a command key, which the
registry takes first. `esc` while typing puts the cursor back where it was when
the search began.

## 10. Deleting

SPEC.md §6.3 says what may be deleted and what happens to it. A path is checked
twice: by its name, and by the real place of its folder, which may be reached
through a link that leaves the project.

A slow trash leaves the entry on the screen, and a second delete of it could meet
a new file of the same name. So a path that is being deleted is not deleted
again. The app looks whether the entry is there first, and says so when no file
is found under the name.

The line about removed pins is a notice of its own. At the end of the notice
about the delete, a long path would push it off a narrow screen.

## 11. The rows

There are two pictures. **Browsing**: every entry of the folder the tree starts
at, and each folder below it opened whole, opened a little, or closed.
**Matching** (a search, or the pinned files): the matches and the folders above
them, in tree order.

Opening the first screen a little, in turn, is broot's idea: a project is read at
a glance when no one folder can push the others off the screen. The rows are
filled level by level, one entry of each folder in turn. More folders than rows
cannot all have a turn, so the rest need not be read. The first entry of a folder
brings the `N more` row with it, and the last one takes that row's place. `1 more`
is never shown: it would take the row of the entry it stands for.

The first screen is made to fill the rows of the pane, and made again when their
number changes, until the person opens or closes a folder.

A folder is `cut` when only some of its entries are on screen. Among matches a
folder above a match is `cut` even when every entry in it matches; it is `open`
when the person opened it. A folder that was opened and not read yet is `open`.

## 12. The view

The list is the project as a tree. The detail is the file under the cursor: what
Carto knows of it, then its text.

The figures are the ones Carto uses. A pinned file is marked because a collapse
reads it again, and an attached Atlas node because it names the file. Whether
a note is stale comes from the list the state block uses. The Tree gives no
handle, so browsing a project does not number it. The size of a folder is there
once the whole project has been read, and is marked when a part could not be. The
tree cannot show a file outside the project, so an attachment there is left out.
A pinned file is shown also when git ignores it or its folder has not been read.

**The cursor is kept by path, never by row number.** Files come and go while a
run works, and the row under the cursor must stay the same file. When its entry
is gone, the cursor takes the row that comes to its place. On an `N more` row that
is opened, it goes on to the first entry the row stood for. When `f` shows
everything again, closed folders stay closed, and the cursor goes to the nearest
folder above the file that has a row. When a search is cleared the folders above
the file are opened, but one whose share of the first screen shows the row
already stays as short as it was.

**The view does not scroll itself.** It tells the app the line of the cursor on
the render after the cursor may have moved: a key, a click, a new selection after a
refresh. It is silent on other renders, so the wheel can scroll the cursor off
the screen. A list that has just grown is scrolled no further than its height at the
last layout, so the cursor can still be off screen. Then the app is told once
more, on the next frame.

**What the view asks of the app.** It asks for a redraw when the picture changed
and no key given to the view says so: a command, or something that arrived (a
handle, a folder, the text of a file). It asks for a new walk when a search would
use old findings, when ignored files are shown or hidden, after a delete, and for
the delete question about a folder. A folder small enough to be read at once
opens on the key press.

A refresh that finishes late never replaces a newer one. When the table of handles
cannot be read, the tree is still shown and the app says why. The handles read
before stay on their rows; a row with none read has none.

The folder the tree starts at may go away: a clean build must not strand the
view, so the tree starts at the nearest folder above it.

**Commands and pins.** The Tree's commands are apart from `app.ts`, so that a test
can press a key the way the app takes it: through the registry first, and only
then through the view. The person may take off any pin, the agent's too. A pin
is stored under the absolute path the Tree names, which is also what `keep` of
`collapse` writes. So one file is one pin, whichever side placed it.

## 13. The delete question

SPEC.md §6.3 has the times. Few terminals tell a held key from one pressed again.
So a `d` answers only a question that has stood a moment, longer than a held key
takes to repeat, and only when no other `d` follows it. One long press, and
presses in a row, then ask and never delete. The time is longer for a question
that took the place of another: the trash refused, and the same key now deletes
for good.

While the view waits to see that the key is not held, another key, a click or a
refresh may take the question back, or another `d` may put it again. The delete
then does not happen.

The registry takes the key before the view does, so nothing else draws. The view
asks for a redraw itself, because a question that nobody sees is no question.

Any key but `d` answers the question with no, whichever command the key goes on to
run. `esc` is left to the view, which takes it as the answer and does nothing
else. The mouse and the release of a key are no answer here; a click in the list
takes the question back in the view.

The figures may be from before the agent's last work, so a question about a
folder walks the project again, once the first walk has finished. They also leave out what is not listed, which the
delete takes all the same, so the question names it.

## 14. Drawing and the mouse

One column holds the handles of every row, so `F9` and `F1234` line up. A row
without a handle keeps the space. The branch that leads to a row is drawn the way
broot draws it. Marks stand beside the name, one of each kind, in the order they matter:
what the head is holding, what has drifted, what the repository says. The sizes
are right-aligned in a column of their own, so they are read down and not scanned
along, as in the sidebar.

In a narrow pane the marks keep their place, and the name is cut last. First the
padding of the size is given up, then the far columns of the branch, so that
short names stay readable in a deep tree.

In a long list every row has its line, but only the rows near the viewport or the
cursor are painted.

The lines of the detail are wrapped, not cut: the end of a line here is often the
part that warns. A pin can be newer than the frozen head. It promises that the
file is read again at a collapse, not that the present head holds it. The detail
names the notes attached to the file and whether each still matches it. This is
what the agent acts on: a note whose file changed after it is the stale mark.

A press in the list is not handled: pi-tui starts a text selection from it, and a
press that does not move still comes back as a click. In the text nothing is
handled, because pi-tui selects text there by drag, double and triple click. A
press on the text gives it the keys, except where that would also give it the
whole pane: the text would then move under the pointer.
