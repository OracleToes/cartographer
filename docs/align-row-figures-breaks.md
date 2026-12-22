# Counts in columns: ways they could break

What the builder expects could go wrong with the counts at the right of a folded
round (`figureColumns` in `src/ui/transcript.ts`). Nothing here is fixed.

| # | What could break | How likely | Why |
| --- | --- | --- | --- |
| 1 | The columns of every row move by a cell when a round is the first with one digit more, or the first with two results | Certain, and small | The columns are as wide as the widest count in the transcript |
| 2 | One round with a very long result (100,000 lines) leaves a gap in every other row and shortens their names on a narrow terminal | Low | The same |
| 3 | On a pane too narrow for the columns the counts follow the names and do not line up | Certain at that width | The names are kept before the columns |
