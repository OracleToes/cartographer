# Selecting and copying with the mouse: ways it could break

What the builder expects could go wrong with mouse selection (pi-tui's own, left to
work by every view) and with the clipboard (`src/ui/clipboard.ts`). Nothing here is fixed.

| # | What could break | How likely | Why |
| --- | --- | --- | --- |
| 1 | A paragraph the view wrapped is copied with a line break at each wrap | Certain | The selection is cut from the drawn lines, which do not say why they end; `y` copies the original text |
| 2 | A terminal ignores OSC 52, or refuses a long one, and the copy is lost without a word | Some terminals | No terminal confirms it; the status names a file that has the text |
| 3 | A click that slips by one cell is a drag: it copies two letters over the clipboard and does not open the card | Low with a mouse, more likely by touch | pi-tui counts any move as a drag |
| 4 | Two quick clicks on a card's header, meant to open and fold it, open it and copy a word over the clipboard | Certain within half a second | The second click is a double click, which selects |
| 5 | Text that has `▌` at the start of a line loses it when copied | Very low | It is taken for the bar beside a block |
| 6 | Inside tmux the text goes to the client tmux thinks is current, which may not be the one the person is at | Low, with two clients attached | tmux chooses |
| 7 | A stale `DISPLAY` makes a native tool wait up to two seconds before the copy | Low | The tools are tried one after another, on the same thread |
| 8 | A later pi-tui keeps the selection's start somewhere else, and copies are less tidy: the bar goes, the gutter and the margin stay | Certain on such an update; the tests fail then | `selectionSource` reads two private methods of pi-tui, because it hands a copier the text only |
| 9 | Dragging along the top visible row of a pane scrolls the pane while dragging, and takes in more than was meant | Low | pi-tui scrolls a selection at either edge |
| 10 | A drag begun on a border copies across the panes, frames included | Low | There the selection is of the screen and not of a pane |
| 11 | Inside tmux "Copied!" can mean the clipboard of the machine Carto runs on, when the person is attached from another | Low | A native tool that worked is reported before tmux's unconfirmed forward |
| 12 | Several copies in a row stack their notices for five seconds each over the top rows | Certain over SSH | pi-tui shows each notice for its own time |
| 13 | Two quick clicks on the first letter of a header open and fold it, and select nothing | Low | pi-tui takes a double click there for a click |
| 14 | While output streams, a selection copies later lines than the ones pointed at | Likely when text arrives fast | The live window slides, and the selection stays on its rows |
| 15 | A selection of unlike rows keeps a few cells of margin on some of them (Skills with the cursor on a heading; a card's header with its body under the `esc` cursor) | Certain, and small | Rows with a bar and rows without are measured apart |
