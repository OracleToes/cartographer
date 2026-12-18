# Context view navigation — ways it could break (unfixed list)

Feature branch: `context-view-navigation` (started 2026-12-17). Change: the Context view is a list and a detail on a screen of 120 columns or more, as the books are, and one pane below that. New keys: `ctrl+d`/`ctrl+u`, `[`/`]`, `{`/`}`, `/` filter, `s` largest first, `h`/`l`, and `enter` on a section heading folds the section.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the builder's estimates. No separate verifier read this work: Momo asked for no subagents in this session.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | The split was never driven in a real terminal. The tests call the panes directly with a recorded scroll view; the mount in `app.ts` (`bookSplit` at 120 columns, focus, mouse routing, scrollbar gutter) is checked by reading only | medium | builder |
| 2 | The view learns which form is on screen from which of its render methods ran last (`split`). A layout pass that renders a hidden pane would flip it, and `enter` would then fold instead of focusing the detail, or the reverse. pi-tui 1.5.2 filters hidden entries before layout | low, breaks on a pi-tui change | builder |
| 3 | Between 120 and about 130 columns the detail pane is near its 30-column floor, and with the sidebar the list can shrink below 52: previews are cut to a few cells | medium, low severity | builder |
| 4 | One pane (under 120 columns): an open entry taller than the pane still cannot be read by keyboard, only by the wheel. The reveal now shows its first line, not its last | certain, known limit | builder |
| 5 | One pane: after a fold, a filter or `s`, the reveal uses the line offsets of the frame before, so the cursor can sit off screen until the next key | medium, low severity | builder |
| 6 | Split: the refresh on a timer keeps the detail's scroll position. If the selected entry's text changed length (a result still arriving), the position can be past the end for one frame | low | builder |
| 7 | The filter is a plain substring match on handle, kind, name, pin, mark and body. It is not the fuzzy match of the books, so `/rd` finds nothing where the Atlas would; a word such as `result` also matches bodies that hold it | medium, by design | builder |
| 8 | The filter lower-cases every entry's body once per refresh. On a context near a 1M window, the first key of a filter can stall | low | builder |
| 9 | A result's line count splits its body once per refresh per result. Same cost concern as 8 | low | builder |
| 10 | `esc` in the Context view now undoes the detail's focus, then a kept filter, then leaves. A person who learned "esc is always the transcript" needs up to three presses | medium, by design | builder |
| 11 | In Atlas and Ledger the `back` command still takes `esc` first, so `esc` while typing a filter or from the detail leaves the book. This change did not touch it; the Context view now differs from them | certain, older than this change | builder |
| 12 | `s` (largest first) ignores closed sections and shows every entry. A person who closed the head to hide it sees its entries again | medium, low severity | builder |
| 13 | A closed section stays closed across a collapse, by title. After a collapse the body is new, and a body closed before it opens closed | medium, low severity | builder |
| 14 | A handle of four characters or more (`X100`, `F1000`) has no space before the name; three now do | medium in long sessions, cosmetic | builder |
| 15 | In the split's list a mark is cut to its first word (`◆ archive`, `◆ gone`, `◆ unpinned`) and a pin to `P`. The first word of a new mark text may not say enough | low | builder |
| 16 | `shift+e` means two things: in one pane it opens or closes every entry's body, in the split it closes or opens every section | low, by design | builder |
| 17 | A click on a heading in either form folds the section. A person who only wanted to select it has no other way but `[` and `]` | low | builder |
| 18 | The detail's wrapped lines are kept per entry object. A refresh builds new objects, so a 5,000-line entry is wrapped again every refresh while it is selected | low, cost only | builder |
| 19 | `page` uses ten entries when there is no viewport (one pane). On a short terminal ten rows is more than a pane, and rows are skipped unseen | low | builder |
| 20 | The tests for the commands' gating (`contextIsOpen`, `back` with `holdsEscape`) are on the view's methods, not on the registry in `app.ts`: a command re-added without the gate would not fail a test | medium | builder |
