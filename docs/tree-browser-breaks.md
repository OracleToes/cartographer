# The Tree as a file browser: ways it could break (list; fixed rows say so)

Feature branch: `feature/tree-browser` (2026-12-22). What it does is in SPEC §6.3 and §8; why is in
`docs/tree-browser-plan.md`.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the
builder's estimates. None of these was tried, unless the row says so.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | A held `d` counts as two presses when its first repeat comes more than 0.7 s after the press, and it is let go within 150 ms of that repeat (a keyboard set very slow). The same when the line or the machine stalls for that long between the two | very low | builder, verifier |
| 2 | Fixed 2026-12-22: a delete removes the pins of what it deleted. Left: a file deleted outside Carto keeps its pin | medium | builder |
| 3 | A folder on a slow or hung network filesystem: each folder is opened and read with synchronous calls, so one slow call blocks the screen however short the slices are | low on a local disk, high on a hung mount | builder |
| 4 | Search uses what the last walk found. A file made a few seconds ago can be missing until the next walk ends | medium, short-lived | builder |
| 5 | A folder is deleted while an agent's job is writing in it: the trash takes part of it, or the job makes the folder again | low | builder |
| 6 | A folder changes after it was counted for the question: the count is then a moment old, and the delete takes what is there now. The same for the whole-project figures in the sidebar and the header, which are up to about 30 s old | low | builder, verifier |
| 7 | A folder that holds a `.git` further down is deleted whole. The question says so once the walk has reached it; before that it says "and everything in it" | low | builder |
| 8 | A delete for good that fails halfway (a folder without write permission inside) leaves part of the folder gone, and the pins of the files that went stay; the status line gives the error | low | builder |
| 9 | `gio trash` waits (a slow mount, a session bus that does not answer): the status says "moving to the trash" for 3 s and then nothing until it ends or its time limit stops it. Fixed 2026-12-22: a second `d` meanwhile does not start another delete | low | builder, verifier |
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
| 21 | A name that is not valid UTF-8 can be neither read, pinned, edited nor deleted by itself. Fixed 2026-12-22: `e` on it makes no new file, and such a folder is listed as a folder, so the question about the folder above it says "and everything in it" | low, seen | verifier |
| 22 | A person who presses `dd` quickly, as in vim, sees nothing deleted. The panel says "one moment, then d" | medium, seen | verifier |
| 23 | U+2028 and U+200F in a file's text reach the terminal | very low | verifier |
| 24 | The trash refuses, and the person goes on pressing `d`. Fixed 2026-12-22: the question about a delete for good must stand 2.5 s. One who presses `d` more slowly than that still answers it | very low | verifier |
| 25 | After a delete, "moving to the trash" and "moved to the trash" stand together for about 3 s, with the line about the pin when there was one, and cover part of the detail's title, or the first rows of the list at 50 columns | certain, cosmetic | verifier |
| 26 | A pin on a path that reaches the deleted file through a link elsewhere is not found, and stays | very low | builder |
| 27 | A folder is deleted while a file in it is still on its way to the trash: the trash program runs for both. Both ended well when tried | low, seen | verifier |
| 28 | A message sent while the editor is open waits for the way back, and only the newest three are shown (until 2026-12-22 all were lost, "Editor closed" too) | low | builder |
