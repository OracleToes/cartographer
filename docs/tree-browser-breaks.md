# The Tree as a file browser: ways it could break (unfixed list)

Feature branch: `feature/tree-browser` (2026-12-22). What it does is in SPEC §6.3 and §8; why is in
`docs/tree-browser-plan.md`.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the
builder's estimates. None of these was tried, unless the row says so.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | A held `d` counts as two presses in a terminal that does not report key repeats (no Kitty keyboard protocol; tmux by default). The file goes to the trash, or for good where there is no trash. A short time limit does not help, because the first repeat comes after 200 to 600 ms. Fix idea: act on the second `d` only when no third follows within about 100 ms | medium | builder |
| 2 | A pinned file is deleted in the Tree and its pin stays in the Brain, naming a file that is gone | medium | builder |
| 3 | A folder on a slow or hung network filesystem: each folder is opened and read with synchronous calls, so one slow call blocks the screen however short the slices are | low on a local disk, high on a hung mount | builder |
| 4 | Search uses what the last walk found. A file made a few seconds ago can be missing until the next walk ends | medium, short-lived | builder |
| 5 | A folder is deleted while an agent's job is writing in it: the trash takes part of it, or the job makes the folder again | low | builder |
| 6 | The folder changes between the two presses of `d`: the count in the question is then old, and the delete takes what is there now | low | builder |
| 7 | A folder that holds a `.git` further down is deleted whole. The question says so once the walk has reached it; before that it says "and everything in it" | low | builder |
| 8 | A delete for good that fails halfway (a folder without write permission inside) leaves part of the folder gone; the status line gives the error | low | builder |
| 9 | `gio trash` waits (a slow mount, a session bus that does not answer): the status says nothing until it ends or its time limit stops it | low | builder |
| 10 | A UTF-16 text is shown as "not text", and a Latin-1 text with replacement signs | low | builder |
| 11 | A file of one very long line, or of many short ones, near the 256 KiB limit takes 50 to 85 ms to wrap at the first draw and again after a change of width (measured 2026-12-22). A phone is slower | medium on the phone | builder |
| 12 | One folder of 40,000 entries takes about 20 ms to open and a search key up to about 28 ms on the desktop (measured). A phone is slower | medium on the phone | builder |
| 13 | Copying by dragging far beyond the screen in a list of more than 600 rows gives blank lines for rows that were not painted | low | builder |
| 14 | A filesystem that does not say what kind of entry it lists (some FUSE and network mounts) may show folders as files | low | builder |
| 15 | A repository with very many untracked files makes `git status` slow; the marks come late | low | builder |
| 16 | In Atlas and Ledger `esc` leaves the view while a filter that was kept with `enter` is still on, so the filter is there on return. The Tree clears its search first | medium, seen in the code | builder |
| 17 | The best 500 matches are shown. A search of one letter in a large project may leave out the wanted file; the header gives the full number | low | builder |
| 18 | On a phone's width the footer has no room for every key; `f1` lists them | medium, seen at 50 columns | builder |
| 19 | An editor that returns at once and keeps its window open (`code` without `--wait`): Carto reads the text again before the person has saved | medium with such an editor | builder |
| 20 | No test covers the lines of `src/ui/app.ts` that start the walk, ask git and put the editor's result back. They were seen working in the real app only | open gap | builder |
