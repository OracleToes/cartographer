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
