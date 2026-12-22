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
| 5 | Carto starts, or returns from an editor, in a window that is not in use: it is lit until the next report | low; tmux may report the state at once | Terminals differ in whether they report when asked to begin |
| 6 | The underline is hard to see on an empty cell in some fonts | low | Taste; the border and the row change as well |
| 7 | The highlighted row in the lists of a popup (the palette, the model picker) keeps its colour; its border and cursor change | certain | pi-tui's list has one style for it |
