# Tree wheel scroll — ways it could break (unfixed list)

Feature branch: `feature/tree-wheel-scroll` (started 2026-12-12). Bug: the wheel did not scroll the tree pane, because the cursor hook (`onCursorLine`) ran on every render and pulled the pane back to the selected row. Fix: a one-shot `revealCursor` flag in `TreeView` and `SkillsView`. The hook fires only after a key, a row click, `activate()`, or a refresh that changes the selected entry.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the reporter's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | A terminal resize, a pane narrower than 72 columns, or showing/hiding the sidebar moves the cursor row, and nothing reveals it: the cursor can sit off screen until the next key | medium, low severity | builder, verifier |
| 2 | Narrow layout: the detail above the list changes height with the selection. `scrollTo` clamps against last frame's content height, so `G` or `j` onto the last rows can leave the cursor a few rows below the pane | medium in narrow panes, low severity | verifier |
| 3 | A refresh that inserts or removes entries above the cursor but keeps the same path shifts the cursor row without a reveal | medium | builder |
| 4 | Selection is kept by index, so an agent refresh that shifts entries lands the cursor on a new path, sets the flag, and the pane jumps back while the person wheels | medium | verifier |
| 5 | The reveal is spent on a frame with `viewportHeight` 0 (first frame, hidden pane); harmless on first open because the cursor is at the top | medium, mostly harmless | builder, verifier |
| 6 | Every key reveals the cursor, including keys that do not move it (`p`, `t`, `f`, `/`); after a wheel scroll, `p` jumps back | low, by design | builder, verifier |
| 7 | Esc out of the tree or skills leaves the flag set, so returning to the view snaps to the cursor instead of keeping the wheel position | low, benign | verifier |
| 8 | A resize while the view is hidden with the flag set: the first reveal on return uses the old viewport height and can land a few rows off | low | verifier |
| 9 | `[`/`]` paging: if the same path sits at the same index on the new page, there is no second reveal | low | builder |
| 10 | Skills `setData` that changes content above the selection but keeps the selected row shifts the cursor without a reveal | low | builder |
| 11 | A future caller that moves the selection outside `handleInput`, `handleMouse` or `activate` will not reveal the cursor | low | builder |
| 12 | The tests copy the app's `onCursorLine` handler (`app.ts` 491-506) instead of using it, skip the real Column measure pass, and do not cover click, `onPage`, or a refresh that changes the selected path | low | builder, verifier |
| 13 | Only the first line of the selected row is revealed; `renderRow` returns one line today | low, older than this fix | verifier |
