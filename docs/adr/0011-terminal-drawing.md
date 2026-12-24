# ADR 0011 — How the terminal is drawn

Status: accepted. Absorbs the decision-record comments removed from
`src/ui/frame.ts`, `src/ui/chrome.ts`, `src/ui/screen.ts`, `src/ui/selection.ts`,
`src/ui/clipboard.ts`, `src/ui/tokens.ts`, `src/ui/preview.ts`,
`src/ui/context-bar.ts`, `src/ui/sidebar.ts` and `src/ui/jump.ts`.
SPEC.md §3.3, §4.1, §6.1, §8, §9 and §10 carry the normative text.
The pointers in the code name the section here.

What is said of pi-tui was read in version 1.11.0.

## 1. Panels

Every region of the screen is one kind of thing: a black panel with a thin
rounded border. What the region is, how much it holds and which way of looking at
it is on are written into the border, and so are the keys that work there. The
header and the footer are the two rows that are not panels.

pi-tui has no bordered container: its `Box` is padding and a background. So the
border is built here from pi-tui's stacks.

The left border is a box of its own and not a part of the content, because text
the person selects with the mouse is cut from the content.

pi-tui paints only the cells a component renders, so below a short list the
terminal would show through. A panel's floor paints the rest. The floor and the
left border are as tall as the screen, and the layout cuts them to the room there
is. A body that fills its panel paints all of it, and then there is no floor.

A whole panel can also be made as lines (`boxed`). That is for what is drawn in
one piece: an overlay, the input of a job, or a preview.

## 2. The text in a border

SPEC.md §8 says what stands in each corner and what gives way. In a top border
the title is cut to make room for the figure, but not below `MIN_TITLE` cells, or
its own width when it is shorter. When it would have to go below that, the figure
is dropped and the title has the room.

In a bottom border the first key is the most useful one. Keys that do not fit are
left out whole, from the end. A way of looking that is on (`mode`) takes the place
of the keys. When it does not fit, the keys stand there after all.

## 3. The right border is the scrollbar

The right border is the scroll view's own scrollbar column. The track is the
border, and the thumb is a heavier piece of it. So a panel needs no box for that
side. pi-tui does the geometry, the hover, the click on the track and the drag.

The column is always reserved (`scrollbar: "always"`), so text does not reflow
when the content outgrows the panel. pi-tui then draws a thumb also when there is
nothing to scroll. Such a thumb is drawn here as plain border.

## 4. Stacks that measure as nothing

`Row` and `Column` are pi-tui's stacks with a `render` that returns no lines.

pi-tui's layout measures every entry of an `HStack` by calling its `render`. A
stack's own `render` is the flattened path without a layout: it renders and
composites every child, row by row. Nested around a long transcript, that is the
whole transcript composited again at every level, on every frame. A frame is
requested for every chunk the model streams. So the context bar lagged behind the
stream. The commit that brought these stacks in (2026-11-23) says about fifty
times slower, and not how that was measured. A probe on 2026-12-24 with 5,000
lines took 23 ms a frame against 0.7 ms.

The measurement is not needed. Every stack here sits in a parent that gives it a
definite height, and children are stretched to it. So these stacks measure as
nothing. A stack that needs its natural height must not be one of them.

## 5. A list and a detail

Both arrangements of a view, side by side and one above the other, hold the same
two scroll views. So the cursor is followed and the detail scrolls the same way at
every width. The Context view is the exception: when narrow it is one pane of its
own (SPEC.md §8).

Stacked, the list and the detail grow as 1 to 2. pi-tui hands out what is left in
rounds, so this comes to about 43 and 57 in a hundred.

A scroll view takes the height of its content, up to the room there is, and the
floor fills the rest. A list that must learn how much room there is has the whole
panel instead, however few rows it holds (`listFills`), and paints the empty rows
itself. The Tree is such a list.

`detailAlone` gives a stacked detail the list's room as well: for reading in a
narrow terminal.

## 6. The colours

The model is Posting's. A theme is a named set of role colours: background,
surfaces, text, and a few accents that mean something. A part of the interface
takes its colour from a role, never from a hex of its own. The raw values are in
`src/ui/tokens.ts` and nowhere else.

Every hue exists because something in the product is that kind of thing: a person,
the agent's voice, its reasoning, a tool, a pin, each book of the Brain, and the
quantities in the context bar. A pin and a warning have the same gold, because
both mean "look here".

The page is true black. On an OLED screen an empty cell is then an unlit one.
Regions are told apart by thin borders and not by fills.

The colours come from the person's own drawing, `RGBerries`: cream text,
blue-grey labels, and the deep teal of its outline as every border. Four of its
colours are too dark to read as text on black. The palette keeps their hue and
raises their lightness; those say `lifted` in the code.

The hex of a text colour is parsed once, when the module loads. The hex of a fill
is parsed at every use, because it depends on what the terminal can show. That is
asked at every use.

**A terminal with 256 colours** has no dark teal. The nearest colour to the
selected row is a full green that its text cannot be read on, and the nearest to a
header band is black. There these fills, and the quiet selected row, are greys
(`greyFills`).

The context bar's colours stand for a state (occupied, estimated, read, still to
read) and not for what is in the context.

## 7. Painting a row

A line of a pane is filled to the pane's width and painted edge to edge. A child's
own colour resets the background when it ends. So the background is set again
after every reset the child leaves behind. Otherwise a coloured fragment would
punch a hole in the page, and the terminal's own background would show in the
middle of a row. `ESC[0m` clears the background as well. pi-tui's
`truncateToWidth` puts one on each side of the `…` where it cuts a text, and the
rest of that row would fall back to the terminal's colour.

## 8. Columns, and text from a file

A text wider than the limit of its column is left out when the column is measured.
So one long entry runs over its column and does not widen every row.

A column of handles is at least three cells (`F40`) and grows with the project
(`C1018`). A pinned file that is named by its path has no handle there, so its row
runs over.

Text from outside may hold anything: a file or its name, the output of a command,
what the model writes, what the person pastes. What goes through `plainText` has
no escape sequence, no control character but the tab and the line break, and none
of the characters that override, embed or isolate a writing direction, because
they can reorder a line. The tab stays, so that a selection copies it (§12).
`drawable`, for the Tree and the notices, makes four spaces of it, and
`drawableName` puts a name on one row.

`plainText` reads the sequences by their own grammar and does not use pi-tui's
`stripTerminalSequences`. That one knows only some endings of a sequence, so it
also takes the text behind `ESC[?25l`, up to the next `m`. A sequence that never
ends loses its start and keeps its text. A character that a backspace and another
character follow is dropped, because a manual prints a bold `N` as `N`, a
backspace and `N`.

The views clean such text where they draw it, and all Markdown does. So a row
keeps its width, and no colour runs on. A colour that a command prints is not
shown either: Carto runs commands through pipes, and there a program prints colour
only when it is told to. What the person copies with `y`, what the model reads and
what a token count counts is the text as it was.

`safeLine` is the net under that, for a line that no view has cleaned. `Screen`
passes every line through it as the last step before the terminal. Only colours,
links and pi-tui's cursor mark stay. A command's output can otherwise blank the
screen, change the window's title or fill tmux's paste buffer. The net cannot mend
a row's width, so it does not replace the cleaning in a view.

## 9. Markdown

pi-tui wraps a block of Markdown after it has drawn it. That wrap leaves no mark
for a selection (§12). So each block is wrapped at once, to the same width, by
`wrapText`, and pi-tui's own wrap then finds nothing to do. A list and a quote are
left alone: they are made of blocks that were wrapped already. This replaces
`renderToken`, a private method of pi-tui's `Markdown`. In a version without it,
the text is wrapped by pi-tui and its wrapped rows have no marks.

pi-tui pads each row with spaces. They are taken off, so that a caller can indent
the row and paint the surface edge to edge.

A Chat is drawn again at every change of its last message, so the rows of the
`MOST_DRAWN` texts drawn last are kept. That is more messages than a Chat has
between two collapses, as a rule. The key holds the ink as it comes out, because
that differs by the colour and by what the terminal can show.

## 10. Whether the terminal has the keys

A terminal can say when its window, or its pane in tmux, gets the keys and when it
loses them. pi-tui asks for these reports, uses them to end a drag, and tells
nobody else. Carto shows them (SPEC.md §8). The colours read the answer in
`src/ui/tokens.ts`, so a view has nothing to do for it. There is one screen, so
there is one answer.

The reports are heard at the terminal's `start`. pi-tui's own input listener is the
first one, and it keeps them: a listener added later never sees one.

A report can be lost. A key can only be pressed where the keys go, so a pressed key
lights the screen again. Letting go of a key is no such sign: the key that led away
is let go after it. `parseKey` has no name for `é` or `日`, so whatever does not
begin with an escape was typed.

A terminal that never reports the focus stays lit, and so does one that Carto comes
back to from an editor.

pi-tui draws its cursor in reverse video, between two marks it does not export.
`renderFakeCursor` puts them around a text, so they are read from there. Without the
keys they become an underline.

## 11. Messages

An agent can go on for an hour while the person's editor has the terminal. pi-tui
drops the messages it holds when it stops and when it starts. So messages wait in
`Screen`, and only the newest `MOST_WAITING` are shown on the way back.

pi-tui draws a message in reverse video. `toast` turns that off after the first
cell, which is left as the message's bright edge, and puts the message on the chip
colour.

## 12. What a mouse selection takes

Only the text is highlighted and copied, and nothing Carto drew around it
(SPEC.md §8). The selection is pi-tui's, and it works on the rows as they are
drawn. A row does not say where its text begins, or that it ends only because the
pane did. So the views say it, with marks in the row that a terminal ignores:
"primary font" (SGR 10), said more than once in one sequence. No program prints
that.

| Times said | Meaning |
| --- | --- |
| 2 (`TEXT_START`) | the text begins here; before it is a margin, a bar, a gutter or a caret |
| 3 (`TEXT_END`) | the text is over; what follows is a scrollbar, or a rule on a row without text |
| 4 (`CODE_START`) | the two spaces before this set a line of code off; the ones before those belong to the text |
| 5 and more | the line goes on in the next row; what is above 5 is the number of spaces the wrap dropped |

A terminal may limit the values it takes in one sequence. An older comment gives
sixteen as the least; that is not checked. So the number of spaces stops at
`MOST_SPACES`, and the longest mark has seventeen values. tmux 3.8 takes it
without harm (seen 2026-12-24).

pi-tui has no option for any of this. Its own methods are replaced
(`selectTextOnly`). When a later version has others, the selection is pi-tui's
again. A selection that did not begin in a pane crosses all of them and stays as
pi-tui makes it.

In Markdown, the two spaces before a line of code and the bar before a quote are
not text, so the theme sets the marks there.

## 13. The selected rows as text

A line the pane wrapped is one line again. A line of the text's own stays a line.

Lines keep their indentation relative to each other, so selected code is still
code. The first line is measured as it is drawn, also when the selection starts
after its indentation. Rows that say where their text begins and rows that do not
are measured apart.

A row that does not say where its text begins can begin with the cursor's bar
(`▌`), in the place of a space. It counts as a space.

A word longer than the pane is drawn under an empty row that has only the spaces
the wrap dropped from its line. Those spaces belong to the word's row then. Such an
empty row can also stand inside a line, after a row that was full. It is no line of
its own: its spaces are added to those of the row above it.

## 14. The clipboard

Every way to copy shares `writeClipboard`, pi-tui's mouse selection included.

- **Native tools** can reach a local display. They are tried in order, and the
  first that works is used.
- **Inside tmux** the text is also loaded into tmux's paste buffer, and tmux is
  asked to forward it to the attached terminal (`load-buffer -w`). `-w` arrived in
  tmux 3.2; with an older one the buffer can still be pasted. tmux's `load-buffer`
  silently ignores an empty stdin, even with `-w`, so an empty text is reported as
  an error: the old buffer is still there.
- **OSC 52** writes the text to the terminal itself, so it lands where the person
  sits and not on the machine Carto runs on. It is used only outside tmux, and
  there over SSH or when no native tool works.

tmux and the native tools are tried independently; neither implies the other.
Neither tmux's forward nor OSC 52 is confirmed by the terminal, so the status says
what was sent and not that it arrived.

pi-tui takes `true` from its copier for a confirmed copy, and shows any text as a
message. So only a native copy that needed no OSC 52 is `true`. The message names
the fallback file before its folder: on a narrow terminal the end is cut.

A mouse selection of nothing but space is not copied, and the message says so. A
copy is made also when the fallback file cannot be written. The programs and the
terminal can be handed in (`ClipboardOptions`), so that a test needs no desktop and
no tmux server.

## 15. The header and the footer

```text
carto  project  9d40c1        READ ONLY        model · 32,768 · ● working
…the panels…
^g edit  p pin  a archive                 f1 shortcuts  ^p palette  ^o jump
```

The header has three zones: the mark and the project on the left, the mode in the
middle, the model and its window on the right. So a long project name never pushes
the figures around: the left zone is cut to fit, and nothing overlaps. What goes on
a narrow terminal is in SPEC.md §8. The header states the mode in the spec's own
words (SPEC.md §6.1). It does not name the view: its panel's border does.

The middle zone holds the states that change what the agent may do: read only,
relaxed, no sleep, and the pause (SPEC.md §9). A pause holds the run where it is, so
the header says so. `working` would imply progress that is not happening.

The footer puts the keys that work where the cursor is on the left, because they are
what changes. The three that work everywhere are on the right, where they never
move. On a phone's width only the first of the three stays, the shortcuts: it lists
all the others, and the row is for the keys of the open view. A key whose verb is
cut off says nothing, so a hint is drawn whole or not at all.

## 16. The sidebar

Four small panels stand down the left, in btop's manner: the workspace's views, the
Brain's books, the layer, and a map of the prompt. The figures are right-aligned in
one column, so they can be read down. A row leaves room for the marks that another
row has, when it can. The row of the view you are in is lit.

On the archive layer no view is lit. The layer covers the workspace, so a lit row
would say you are somewhere you are not. The layer is not a book: it is the other
half of the same workspace (SPEC.md §3.3), so it has a panel of its own.

The Tree has two figures, the folders and the files, because a tree is two things.

The sidebar is `sidebarWidth` cells: wide enough inside its border for `transcript`
and its figure with room to spare. A pane that truncates its own labels looks
broken.

A short terminal loses the map first, and then the borders between the groups. The
rows themselves are always there. With fewer than `BOXED_ROWS` rows one border
holds them all. Without a height (a preview) every panel is drawn and the map is
not.

## 17. The map of the prompt

SPEC.md §8 says what the map shows. It takes the rows the other panels leave. It
needs its two edges and three rows to say anything; without them the last panel
runs to the foot.

A row of the map stands for an equal share of the prompt's tokens. It keeps every
entry that has a part in it, and has the colour of the entry with the largest
part. Entries of one kind are not added up.

pi-tui sends the pointer's motion to the pane under the pointer, and not to the one
it left. So the app tells the sidebar where the pointer is (`pointerMoved`), and the
hover also ends when the pointer goes to another pane.

## 18. The context bar

SPEC.md §8 says what the bar shows and where the figures come from.

The figures are set into the top edge, so they take no columns from the track. On
a narrow screen the title gives way first: the time left and the two speeds are
what the person watches, and the track already shows the share. While a time left
is shown, the cached count goes first and then the unit of the speeds. Otherwise
the progress is shortened before the cached count goes. The unit always goes
before the speeds.

The track is btop's meter: a row of squares, lit up to the figure. An estimate is
hollow, so it never passes for a measurement.

A short terminal needs its lines for the work. With fewer than `BAR_BOX_FROM` rows
the bar is two rows without its box.

A prompt that is being read overlays only its uncached tail; the rest of the bar
stays as it was. The cached prefix that the server reports is occupied already, also
when no earlier usage is known, so it is never painted as progress. Without a known
window the progress is drawn against the prompt's own length.

Only the figures of the current phase are lit. Figures of an earlier request and of
a lost server stay quiet, and nothing suggests progress while a stream is held
paused.

## 19. Jumping

This is Posting's jump mode, the fastest way around a screen you already know. One
key shows a letter for every place you can go, and one more key lands you there. The
letters are stable: the same letter is the same place every time, so they become
muscle memory. The alphabet is fixed. A view's letter is its key in
`ctrl+o <letter>`, so the overlay is a reminder of the keys and not a second scheme
to learn.

## 20. Previews

A terminal program has no screenshot, and a design that cannot be looked at cannot
be judged. So `src/ui/preview.ts` draws the workspace as text, for `npm run ui` and
for the tests. It is not a mock: it has the palette and the components of the app,
and gives them the state a session would. The commands are written out in the file,
without their effects, and are only a few of the app's.

- A line that is not the frame's width would lie about the layout.
- The bands are in the order the app stacks them: the header, the panes (the sidebar
  beside the working area, with the prompt in it), the context bar and the footer.
- The Context view has its list beside its detail from 120 columns. The app decides
  by the view's own width, and 120 is that width with the sidebar.
- The Tree reads the disk, so a drawn fixture would not be the tree the app shows.
  The preview makes a small project in a temporary folder, with notes on two files
  and two pinned files, and removes it. The pinned files have a handle, as the
  handle table would say; a file nobody used has none. The cursor goes to the first
  file, so that the detail shows a pin and a note.
- The archive has one item with a mark that waits for the collapse. The row says
  what will happen and who decided it, because a mark nobody can see reads as
  nothing.
- An input draws a cursor marker. A frame of text has no cursor, so it is taken out.
