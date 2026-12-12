# State footer — ways it could break (unfixed list)

Feature branch: `feature/state-footer` (started 2026-12-11, merged to `main` 2026-12-11 at 2c38d26). Design: a compact `<carto-state-delta>` footer appended to each round's last tool result and kept in place; the same compact delta on continuations, wakes and the person's message to an idle agent; the full `<carto-state>` block only at generation start and resume, kept as a body entry. No channel line in footers or deltas (owner decision). The head step was dropped. SPEC §5.3–5.7 describes it as built.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the planner's estimates unless noted.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | A `tree` call or anchor change: a delta line cannot carry a whole new tree page, so handles drift from what the model sees | ~70% | planner |
| 2 | Parallel tool calls: the footer goes on the last call in order, but siblings may finish later, so their effects show one round late | ~30% (harmless) | planner |
| 3 | The footer leaks into pins, edits, archives, collapse-log, failure detection or the UI when one reader isn't switched to stripFooter | ~50% | planner |
| 4 | A later change to the footer format leaves old stored footers in the old format (no cache harm) | ~10% | planner |
| 5 | A queued follow-up block is rendered at admit time, so it can be minutes stale when it fires | ~40% | planner |
| 6 | Reopening without a persisted snapshot gives wrong deltas (baseline reset) | ~20% | planner |
| 7 | The plain-text nudge is still a trailing user message: it breaks the cache once per leak and may drop reasoning on Qwen-style templates | ~30%, minor | planner |
| 8 | The head grows with the environment part, so the after-collapse prediction drifts | ~25% | planner |
| 9 | Old sessions with stored markers break if the legacy marker strip is removed | ~15% | planner |
| 10 | Plain-text leaks mid-run without a per-round channel reminder: the nudge is one-shot per run | 30–40% on small local models | planner |
| 11 | The chat template drops earlier reasoning when any user-role message trails, so the cache breaks anyway on continuation turns. Measure in the llama.cpp log | unknown | orchestrator |
| 12 | splitFooter is fooled when a result body ends with a literal tag pair, or when footer content (an attention line, job label, skill description or filename) contains `<carto-state-delta>`; it then cuts real content or splits inside the footer | low | task-1 verifier |
| 13 | Duplicate handles collapse in diffByHandle: two stale entries on one handle are reported wrongly | medium-low | task-1 verifier |
| 14 | hasFilePins, live items and sizes are never diffed, so their changes don't show in footers | medium | task-1 builder + verifier |
| 15 | A chatty job produces a `job:` line in every footer, so footers keep growing during long runs | medium | task-1 verifier |
| 16 | A `[COLLAPSE NEEDED]` stays frozen in old footers and can mislead after a collapse elsewhere | low | task-1 verifier |
| 17 | Capabilities changing mid-session make every stale entry show as "changed", because the guidance is baked in | low | task-1 builder |
| 18 | Each footer's gather re-reads every pinned file in full and rescans the tree and skills, so a long run with big pins adds latency every round. Must be handled in task 4 | high if not handled | task-2 verifier |
| 19 | The tree-scan cache (1 s TTL) can make footer-time and request-time handles differ | low | task-2 verifier |
| 20 | Tree handle renumbering is invisible: one new file can shift every later F/D number, but only added entries show their handle, so the model keeps stale handles. Ties into #1; task 3/4 must decide where tree handles come from once the tree is in the head | moderate–high | task-1 builder |
| 21 | Tree paging (`tree offset N`) shows as a burst of +/- lines instead of a "page changed" line | likely when paging | task-1 builder |
| 22 | A renamed directory shows every descendant removed and added (capped at 20 each way) | moderate | task-1 builder |
| 23 | Filenames containing two consecutive spaces are truncated in the parsed path | very low | task-1 builder |
| 24 | Paged tree with an unchanged range: an insert near the top pushes entries off the page edge, and they are reported as `tree -` though they still exist. A bulk change fills the 20+20 cap | moderate on large projects | task-1 verifier (3rd) |
| 25 | A depth change skips the entry diff, so file changes that happen in the same step go unreported once | low | task-1 verifier (3rd) |
| 26 | If the tree renderer's column format changes, parseTree silently sees no entries and the footer reports no tree changes | low | task-1 verifier (3rd) |
| 27 | An apply-now context edit that omits a footer-carrying result: the model no longer sees that footer, but the baseline still diffs against it, so later deltas assume knowledge the model lost | ~15% | task-4 builder |
| 28 | Per-round gather cost with a big Brain or many skills: about 7 ms with 6 MB of pins after caching, plus a context read and a skills rescan | ~20% | task-4 builder |
| 29 | The current round's own result is not counted in the footer's size estimates (a few tokens) | low | task-4 builder |
| 30 | A crash between the footer result and afterTools leaves the in-memory baseline stale until reopen, giving a repeated diff line | low | task-4 builder |
| 31 | Error/interrupted last results still carry a footer (intended, but untested in a real run); image-only footer untested end to end | likely occurs | task-4 builder |
| 32 | Per-round state work roughly doubles while both the footer and the per-request block exist (context read, tree walk, estimate). Should shrink when task 5 removes the per-request block | likely | task-4 verifier |
| 33 | The footer's fill estimate differs slightly from the request-time block's, because it reads `conversation.context` without the current round | certain, minor | task-4 verifier |
| 34 | Pinned-file estimate cache goes stale on a same-size edit within the same mtime tick, or an mtime-preserving write (`touch -r`, rsync -t, checkout) | rare | task-4 verifier |
| 35 | Footers stay in the transcript, so collapse archives and summaries carry them (not investigated) | unknown | task-4 verifier |
| 36 | Steering/follow-up input arriving mid-round, a second assistant message, an aborted last call: all untested | unknown | task-4 verifier |
| 37 | Large bash output gets two truncation warnings (a generic "earlier output dropped" and the pre-cut's small count); the model may read the small count as the whole loss | likely, mild | task-4 verifier (2nd) |
| 38 | Scratch off: the restated warning says "see the full output path above" but no path exists | low | task-4 verifier (2nd) |
| 39 | If the call id isn't found in the committed context, the hook falls back to the whole context, which brings back false "failed" lines | very unlikely | task-4 verifier (2nd) |
| 40 | Paged tree: handles from page 1 stop resolving after a `tree offset` call (the map is replaced) | medium | tree verifier |
| 41 | A D handle passed to read/edit is taken as a path, giving a plain file-not-found | low | tree verifier |
| 42 | A `tree` call and a `read Fn` in the same parallel round: the read may resolve against the old map (documented, not prevented) | medium | tree verifier |

Note (2026-12-11, corrected): the agent DOES make parallel tool calls; the owner just doesn't run several Carto sessions at once. #2, #42, #57 and the same-round tree races are real (medium). Multi-session concurrency is low.
| 43 | A pinned read of a real file named like a handle (`F3`) may later pin the wrong file after a `tree` call maps F3 elsewhere (inferred, unconfirmed) | low | tree verifier (2nd) |
| 44 | A handle silently wins over a real file of the same name; the `./F3` escape is mentioned only in the error | low | tree verifier (2nd) |
| 45 | Whitespace-padded real file name (`" F3"`) is stat-checked trimmed but read untrimmed, so the read fails | very low | tree verifier (2nd) |
| 46 | The agent's `tree()` resets the person's Tree-view page to 0 mid-paging | medium, cosmetic | tree verifier (2nd) |
| 47 | A person message starting with `<carto-state>` (e.g. a pasted block) is treated as a block: no Chat record, no U handle, hidden in views, still sent | low | task-5 verifier |
| 48 | A wake that loses the race to a person's message still renders and overwrites footerBaseline/lastStateBlock/startFill for a few ms; the next footer omits a few changes | low | task-5 verifier |
| 49 | startFill is estimated at render time without tool schemas or the person's message, so the stall guard may be too lenient | low | task-5 verifier |
| 50 | Collapse rebuilds item handles from 1; if the first footer after collapse diffs against an old baseline it lists a mass of new/gone items (should be rebaselined by the start block, unverified) | likely if not rebaselined | live-items builder |
| 51 | A removal mid-prompt shifts later handles, so the footer lists shifted items as new plus the top one as gone (noisy but correct) | likely | live-items builder |
| 52 | Channel line no longer at the tail of any per-round or continuation turn: more plain-text leaks, more nudges | medium (owner's choice) | task-5 verifier |
| 53 | A multi-part person message whose own first text part begins with `<carto-state>` has that part stripped from every reader | low | task-5 verifier (2nd) |
| 54 | A reopen right after an onYield delta resets the baseline once, because pi's continue can't carry entry data | occasional | task-5 builder + verifier |
| 55 | The admitInput idle check is separate from the admit commit, so a block can ride a message that lands mid-run (harmless) | rare | task-5 verifier (2nd) |
| 56 | Render-failure fallbacks (renderBlock/renderTurnStart/wake) are not exercised by failure injection end to end | unknown | task-5 verifier (2nd) |
| 57 | Several same-letter calls in one round (bash A, B, C) where an earlier call finishes last: the footer gives the last call's own result too low a handle (S1 instead of S3), so a pin or forget hits the wrong result. Not fixed: needs parallel calls, which the owner doesn't use | low for the owner (medium in general) | task-5 verifier (3rd) |
| 58 | User content is now an array of text parts (block + person text). A llama.cpp chat template that rejects or mis-joins arrays would fail; check once against the real server | low–medium | task-5 verifier (3rd) |
| 59 | editLiveWork merges all text into the first text slot, so a text+image+footer result becomes [text+footer, image] and the footer no longer sits after the image | ~5% | task-6 verifier |
| 60 | Archives written on earlier commits of this branch may hold a footed restore payload with cartoFooter; restoring one makes it a footer baseline on reopen | ~3% | task-6 verifier |
| 61 | A future caller that omits `known` details gets shape-only stripping again; a future hook that writes a footer without `cartoFooter` would never be stripped | ~2% | task-6 verifier (2nd) |
| 62 | The TUI renumbers handles mid-round: with a slow first sibling, landed results show as S1/S2, then shift when it lands; the model's handles stay right | high for slow siblings, low impact | parallel verifier |
| 63 | Repeated call ids across rounds (a server reusing ids, or empty ids) make liveItemsOf drop earlier results, shifting handles | unlikely | parallel verifier |
| 64 | A wrong handle in a footer is never corrected later, because the diff is keyed by handle | low | parallel verifier |
| 65 | Stand-in "Tool result unavailable" rows can be pinned (pointless pin in the head) or delete-marked (a stray mark that never matches) | low / very low | parallel verifier (2nd) |
| 66 | Mid-round, the Context view shows a stand-in row for each still-running sibling | high while open, cosmetic | parallel verifier (2nd) |
| 67 | Stand-in ids come from one shared counter, so a forgotten result earlier in history shifts later stand-in ids and their pins | very low | parallel verifier (2nd) |
| 68 | Transcript rows and /copy-session dump still list results in commit order under the heading "what the model sees" | high, cosmetic | parallel verifier (2nd) |
| 69 | Context view rendering with stand-in rows is verified by reading only; no harness drives it | unknown | parallel verifier (2nd) |
| 70 | Restart between a finished `tree` call and a sibling read: the replayed read may resolve against the new map instead of the pre-round one; with two tree calls live may commit the earlier one | low / very low | tree verifier (3rd) |
| 71 | treePending entries from aborted rounds linger until the next tree round commits | negligible | tree verifier (3rd) |
| 72 | beforeRequest re-derives the tree map from request.messages; a future compaction that drops `details` from the request would silently lose the Stop recovery | low | tree verifier (4th) |
| 73 | Footer pin/stale lines show absolute paths: long and token-heavy | certain, cosmetic (queued fix) | tree verifier (5th) |
| 74 | A pin named by path in a footer can't be unpinned by that path; the pin tool needs a current F handle | low–medium (queued fix) | tree verifier (5th) |
| 75 | A pinned file whose relative path equals another pin's handle (a root file named `L2` or `X1`) collides in the footer pin diff | very low | tree verifier (6th) |
| 76 | Off-page pins: the footer names them by relative path, the full block by absolute path | certain, low impact | tree verifier (6th) |
| 77 | Item handles win over paths: a real file named `X1`/`R3` can't be pinned by bare name while that item exists | low | tree verifier (6th) |
| 78 | Pins stored in realpath form by an intermediate build under a symlinked root: the Tree view's `p` doesn't canonicalise, so it adds a second pin | low, transitional | tree verifier (7th) |
| 79 | A mistyped item handle that looks like an outside-root path (`../x`) reports the path wall, not "unknown handle" | very low | tree verifier (7th) |
| 80 | Admission queue: a hung or very slow render holds every later person message behind it | low | person-delta verifier |
| 81 | After a long idle, the agent sees only a diff on your message; pins and marks lists live in earlier blocks, so a lost delta would leave a stale picture | low | person-delta verifier |
| 82 | Context view: a result marked delete-on-collapse or pinned leaves its footer row unmarked (the footer has no target); the person may wonder what happens to it | medium, confusing | footer-row verifier |
| 83 | Several state rows all show handle `B` (not unique) and "state footer · current" may read as the full state | low, cosmetic | footer-row verifier |
| 84 | `npm test` with a TypeScript build error printed no pass/fail lines; a mutation run can look green if an older output is read | medium for agents | orchestrator |
