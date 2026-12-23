# Selecting and copying with the mouse: ways it could break

What the builder expects could go wrong with mouse selection (pi-tui's own, left to
work by every view) and with the clipboard (`src/ui/clipboard.ts`). Nothing here is fixed.

| # | What could break | How likely | Why |
| --- | --- | --- | --- |
| 1 | A pane that wraps with pi-tui's own `wrapTextWithAnsi` instead of `wrapText` is copied with a line break at each wrap | Low, when a view is added | Nothing stops a new view from using it |
| 2 | A terminal ignores OSC 52, or refuses a long one, and the copy is lost without a word | Some terminals | No terminal confirms it; the status names a file that has the text |
| 3 | A click that slips by one cell is a drag: it copies two letters over the clipboard and does not open the card | Low with a mouse, more likely by touch | pi-tui counts any move as a drag |
| 4 | Two quick clicks on a card's header, meant to open and fold it, open it and copy a word over the clipboard | Certain within half a second | The second click is a double click, which selects |
| 5 | A row that has `▌` at the start of its text, where the view does not say where text begins, has a space there when copied | Very low | Rows that do not say where their text begins can begin with the cursor's bar |
| 6 | Inside tmux the text goes to the client tmux thinks is current, which may not be the one the person is at | Low, with two clients attached | tmux chooses |
| 7 | A stale `DISPLAY` makes a native tool wait up to two seconds before the copy | Low | The tools are tried one after another, on the same thread |
| 8 | A later pi-tui has other methods inside, and margins, bars and line breaks are highlighted and copied again | Certain on such an update; the tests fail then | `selectTextOnly` replaces two private methods of pi-tui and calls two more, and `renderMarkdown` replaces one: it has no option for this |
| 9 | Dragging along the top visible row of a pane scrolls the pane while dragging, and takes in more than was meant | Low | pi-tui scrolls a selection at either edge |
| 10 | A drag begun on a border copies across the panes, frames included | Low | There the selection is of the screen and not of a pane, and it stays as pi-tui makes it |
| 11 | Inside tmux "Copied!" can mean the clipboard of the machine Carto runs on, when the person is attached from another | Low | A native tool that worked is reported before tmux's unconfirmed forward |
| 12 | Several copies in a row stack their notices for five seconds each over the top rows | Certain over SSH | pi-tui shows each notice for its own time |
| 13 | Two quick clicks on the first letter of a header open and fold it, and select nothing | Low | pi-tui takes a double click there for a click |
| 14 | While output streams, a selection copies later lines than the ones pointed at | Likely when text arrives fast | The live window slides, and the selection stays on its rows |
| 15 | A selection of rows that say where their text begins, with rows that do not, keeps a few cells of margin on some of them | Low, and small | The two kinds are measured apart |
| 16 | A table is copied with its borders | Certain, on purpose | Without them the columns run together; `y` gives the Markdown |
| 17 | The symbols inside a list row are copied: the branches of the tree, the status mark of a Ledger record | Certain, on purpose | They say something; only what stands before a text is left out |
| 18 | A terminal does something with "primary font" (SGR 10), which marks the rows, or prints it | Very low | It is standard and the font is never another one; seen working in tmux only |
| 19 | More than 12 spaces at the place of a wrap are copied as 12, and a tab there as one space | Very low | The count goes into the mark, and a terminal reads at most 16 values |
| 20 | A line indented with spaces and then a tab, whose first word is longer than the pane, is copied with one space more or less | Very low | The tab is drawn three cells wide |
| 21 | A Chat with more than 300 messages is drawn about a third slower than before the marks | Low: a collapse comes earlier | `renderMarkdown` keeps the rows of 300 texts, and each draw then drops what the next one needs |
