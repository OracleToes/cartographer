# Columns that line up: ways they could break

What the builder expects could go wrong with the counts at the right of a folded
round (`figureColumns` in `src/ui/transcript.ts`) and with the shared columns of
the lists (`columnWidth` in `src/ui/tokens.ts`). Nothing here is fixed.

| # | What could break | How likely | Why |
| --- | --- | --- | --- |
| 1 | The columns of every row move by a cell when a round is the first with one digit more, or the first with two results | Certain, and small | The columns are as wide as the widest count in the transcript |
| 2 | One round with a very long result (100,000 lines) leaves a gap in every other row and shortens their names on a narrow terminal | Low | The same |
| 3 | On a pane too narrow for the columns the counts follow the names and do not line up | Certain at that width | Such a row keeps its short count, so its name keeps the room it had before |
| 4 | A list's titles move by a cell when a longer handle appears, or when a filter hides the longest one | Certain, and small | The column is as wide as the longest handle shown |
| 5 | One long handle (`X79772`) takes three cells from every title in the Context list, which shows on a phone | Certain | The same column serves the whole list |
| 6 | A pinned file without a handle is named by its path, and its row runs over the column | Certain, and rare | A name wider than 8 cells is left out of the measure, or it would push every row |
| 7 | A pending mark (`◆ archive`) still moves the rest of its own row | Certain | The mark is put before the name so that it survives a narrow pane |
