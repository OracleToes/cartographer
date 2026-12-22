# Columns that line up: ways they could break

What the builder expects could go wrong with the counts at the right of a folded
round (`figureColumns` in `src/ui/transcript.ts`) and with the shared columns of
the lists (`columnWidth` in `src/ui/tokens.ts`). Nothing here is fixed.

| # | What could break | How likely | Why |
| --- | --- | --- | --- |
| 1 | The columns of every row move by a cell when a round is the first with one digit more, or the first with two results | Certain, and small | The columns are as wide as the widest count in the transcript |
| 2 | One round with a very long result (100,000 lines) leaves a gap in every other row and shortens their names on a narrow terminal | Low | The same |
| 3 | A folded round whose name or mark leaves too little room keeps its own short count and drops out of the columns, while its neighbours stay in them | Certain on a phone | Decided for each row, so that its name keeps the room it had before |
| 4 | A list's titles move by a cell when a longer handle appears, or when a filter hides the longest one | Certain, and small | The column is as wide as the longest handle shown |
| 5 | One long handle (`X79772`) takes three cells from every title in the Context list, which shows on a phone | Certain | The same column serves the whole list |
| 6 | A pinned file without a handle is named by its path, and its row runs over the column | Certain, and rare | Only handles are measured, or one path would push every row |
| 7 | A pending mark (`◆ archive`) still moves the rest of its own row | Certain | The mark is put before the name so that it survives a narrow pane |
| 8 | A job ended by a signal (`○ signal SIGTERM`) starts its state further left than the others | Certain, and small | A state wider than 6 cells is left out of the measure, or it would cut every job's label |
| 9 | The armed skill's `on` leaves the column when the pane has no room for `next message` | Certain beside the page | What the armed skill says comes before its place in the column |
| 10 | In the model picker a provider wider than 12 cells, or an unknown window, runs over its column | Low | The figures must fit beside a 40-character model name; there the word `active` is cut too, and the `●` still marks that row |
| 11 | In the command palette the keys do not line up, because group names differ in length | Certain, and small | With the group column padded, the key of a long command would be cut |
| 12 | Every figure of the sidebar moves left by 2 to 4 cells when the first mark appears, and back when the last one goes | Certain, and small | The figures leave room for the widest marks on show |
