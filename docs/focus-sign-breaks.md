# The sign that Carto has the keys: ways it could break (unfixed list)

Feature branch: `feature/focus-sign` (2026-12-22). What it does is in SPEC §8.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the
builder's estimates.

| # | Way it could break | Likelihood | Why |
|---|---|---|---|
| 1 | tmux with `focus-events off` (its default) reports nothing: Carto stays lit in a pane that lost the keys | certain with that setting; it is on here and on the phone | tmux passes the reports on only when asked |
| 2 | A terminal that reports nothing at all: Carto stays lit | certain there | Nothing else tells |
| 3 | A terminal that reports the loss and not the return: Carto stays quiet until a key is pressed | low | A pressed key is taken as a sign; mouse and paste are not |
| 4 | Text sent to a pane that is not in use (`tmux send-keys`, synchronized panes) lights it until the next report | low | It cannot be told from typing |
| 5 | Carto starts, or returns from an editor that closed by itself, in a pane that is not in use: it stays lit until the person comes back and leaves again | certain in tmux 3.8, seen | tmux sends no report when a program begins to ask for them, and nothing else tells |
| 6 | The underline is hard to see on an empty cell in some fonts | low | Taste; the border and the row change as well |
| 7 | The highlighted row in pi-tui's own lists (the palette, the model picker, the prompt's path completion) keeps its colour; the border and the cursor change | certain, seen | pi-tui's list has one style for it |
| 8 | A focus report split across a slow line arrives as an escape and text | very low, seen when split on purpose | pi-tui's reading of its input |
| 9 | No test covers that `app.ts` uses `Screen`; the declared type of `tui` stops the build when it does not | open gap | `app.ts` has no test that starts it |
