# The interface look: ways it could break

What the builder expects could go wrong with the panels (`SPEC.md` §8, branch
`feature/interface-look`). Nothing here is fixed; each line says how likely it is.

| What could break | How likely | Why |
| --- | --- | --- |
| The arrangement by width (sidebar from 72 columns, a split from 72 or 92 beside it) has no test. A split in too little room runs off the right edge; this happened during the build at 80 columns. | Medium, when someone changes a list's width | The rule lives in `src/ui/app.ts`, which only the PTY test runs, at 100 columns |
| Hues are close to each other on a 256-colour terminal, and borders may look like the faint text. | Medium on such a terminal | The palette was chosen in true colour, and pi-tui picks the nearest of 256 |
| `■`, `□` or the rounded corners are two cells wide or missing in some fonts, so the bar or a corner looks wrong. | Low to medium, by font; higher with East Asian width settings | Drawn as one cell by pi-tui's own measure |
| The transient notice relies on how pi-tui draws a flash (reverse video, then the text). A pi-tui update could show it plainly or in the wrong colours. | Low, at a pi-tui update | pi-tui has no style option for it |
| The notice covers the state at the right of the header while it shows; on a phone it covers the whole header. | Certain, for a few seconds each time | pi-tui places it; it was the same before |
| In the Context view the list has three signs for one row (cursor, tint, bold), and a marked row adds a fourth. A marked row under the cursor may read as only selected. | Low | The mark's words stay in the row |
| A click on a panel's border does nothing, also on the title. | Certain, and harmless | The border is not part of the content |
