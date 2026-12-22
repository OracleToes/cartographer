# The interface look: ways it could break

What the builder expects could go wrong with the panels (`SPEC.md` §8, branch
`feature/interface-look`). Nothing here is fixed; each line says how likely it is.

| What could break | How likely | Why |
| --- | --- | --- |
| `src/ui/app.ts` wires the panels: which view is lit, the message box's click column, the divider above the completions. No test guards that wiring; only the panels themselves are tested. | Medium, when someone changes the wiring | Only the PTY test runs that file, and it reads words, not colours |
| The model picker's click row has no test; its header is one row taller than the palette's. | Medium, when someone adds a row above its list | The row is a constant beside the drawing code |
| On a short terminal a stacked list has few rows: about 7 at 80x24, about 4 at 48x16 (3 while a job takes input). | Certain at that size | The detail gets a little more than half |
| At 100 columns the detail beside a list is 36 wide, so its border drops the date, and a Ledger record's status word. | Certain at that width; the mark in the list still shows the status | The title is kept before the figure |
| After the window shrinks, the cursor's row can be off screen until the next key. | Medium; the same as before the panels | A list scrolls when the cursor moves, not when the room changes |
| Dragging over a list or a detail pane does not select text; it does in the Chat of the transcript. | Certain; the same as before the panels | Those panes take the mouse press for focus |
| Amber (pins, warnings) and sand (the Ledger) are the two closest hues, and they meet in a Ledger row. Someone may not tell them apart. | Low to medium, by screen and by eyesight | Both come from the person's drawing; a pin also has its own sign |
| On a 256-colour terminal hues are close to each other, and borders may look like the faint text. The selected row and the header bands are greys there, not teal. | Certain on such a terminal; `ssh` often gives one, because it does not pass `COLORTERM` on | The palette was chosen in true colour, and pi-tui picks the nearest of 256, which has no dark teal |
| The empty context bar is a dark version of the filled part's colour, so at a glance it may look full. | Low | The two have a contrast of 3.9 to 1 |
| `■`, `□` or the rounded corners are two cells wide or missing in some fonts, so the bar or a corner looks wrong. | Low to medium, by font; higher with East Asian width settings | Drawn as one cell by pi-tui's own measure |
| The transient notice relies on how pi-tui draws a flash (reverse video, then the text). A pi-tui update could show it plainly or in the wrong colours. | Low, at a pi-tui update | pi-tui has no style option for it |
| The notice covers the state at the right of the header while it shows; on a phone it covers the whole header and the first panel's top border. | Certain, for a few seconds each time | pi-tui places it; it was the same before |
| In the Context view the list has three signs for one row (cursor, tint, bold), and a marked row adds a fourth. A marked row under the cursor may read as only selected. | Low | The mark's words stay in the row |
| A click on a panel's border does nothing, also on the title. | Certain, and harmless | The border is not part of the content |
