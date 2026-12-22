# Fewer tools: ways it could break (unfixed list)

Feature branch: `feature/fewer-tools` (2026-12-21). Why: a talk (Philipp Schmid, "I deleted 90% of my harness") reports the same scores at about half the cost with only `bash` and an image reader, for a model that writes one script for many edits. In our logs `pin`, `mark` and `tree` were 45 of 2,130 calls of the main local model. Owner decisions: the agent loses `pin`, `mark` and `tree`; the person can still pin anything; the `bash` description no longer forbids reading and changing project files; a `bash` write in read only mode is accepted, because the state's `[READ ONLY MODE]` has been enough.

What replaced them: `collapse` `keep` pins, `collapse` `archive` and the new optional `delete` mark, `bash` lists files. The Tree view got `+` `-` `>` `<`, because only the agent's `tree` calls used to move it: without them the person could not reach, or pin, a file below depth 2.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the reporter's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | A file changed through `bash` does not mark running jobs as started before the edit: the agent tests an old server and believes the result. Fix idea: compare file times after each command | medium | builder |
| 2 | A small model's scripted edit replaces nothing (`sed` with no match exits 0) or too much, and it goes on without looking; `edit` would have refused | medium | builder |
| 3 | `cat` of a large file through `bash` fills the context; `read` had offsets, `bash` only cuts at its output limit | medium | builder |
| 4 | A collapse that Carto forces comes before the agent pinned anything new: what it would have pinned with `pin` during the work is swept to the archive | medium | builder |
| 5 | A `bash` write replaces a whole file, which `create` and `edit` refuse to do | low to medium | builder |
| 6 | The agent deletes a record that should have been archived; the text is gone for good. Before, `mark delete` could be withdrawn until the collapse | low | builder |
| 7 | The model calls `pin`, `mark` or `tree` from habit (old Chat or Atlas text names them) and loses a round to an unknown-tool error | low | builder |
| 8 | Fewer files have an `F` handle, so the agent names more files by path, and long paths cost more tokens than handles | low | builder |
| 9 | A Tree view depth of many levels in a large project stops at the 2,000 entry budget; a file past it is reached only by moving the anchor with `>` | low | builder |
| 10 | Whether the change saves tokens or time on Qwen4 and Glimmer is not measured. Compare this branch with the `main` before it on tasks that change several existing files | open question | builder |
| 11 | The agent reads a file with `sed` in `bash` and keeps that result (S). Its text is frozen, unlike a `read` slice (R), which is read again at the collapse, so the agent may trust old lines | medium | verifier |
| 12 | `keep` of a directory is refused with the name in capitals ("SRC is not a file path"), which may confuse a small model | low | verifier |
| 13 | A directory with more than 2,000 direct entries: the files past the budget cannot be reached or pinned from the Tree view | low | verifier |
| 14 | A filter stays on after `>`: filter `deep`, Enter, `>` on `deep/` shows "Nothing here matches". `/` then Enter clears it | medium, reproduced | verifier |
| 15 | A stored session calls `pin`, `mark` or `tree` again and gets "Tool pin is not available", which names no replacement | low | verifier |
| 16 | On a narrow pane (80 columns) the Tree header shows none of the new keys; `f1` lists all four | medium | verifier |
| 17 | The agent lists a record the person marked, and does not see the reply "keeps the mark": the collapse sweeps that result. Its `message` in Chat may wrongly say the record was deleted. The state does show the mark before the collapse. Fix idea: carry the line into the next state | medium, reproduced | verifier |
| 18 | `-` at depth 1 goes back to the first page; `<` at the root and `>` on a file directly in the anchor move the cursor to the top | low, cosmetic | verifier |
| 19 | No test covers the two lines in `src/ui/app.ts` that carry the Tree view's place over a collapse, or the guarded `loadTreeView` | open gap | verifier |
| 20 | Esc while typing a Tree filter goes to the transcript and leaves the filter open. Older than this branch | medium, reproduced | verifier |
| 21 | Tests, not the product, and older than this branch: job tests in `test/jobs.test.mjs` with fixed short waits can fail on a busy machine. Seen at load 41: "a job read with a long `wait` that comes back at the first output…" and "the person's steering message ends a long wait…". Fix idea: wait for the output or a gate file, as the four repaired tests do | medium on a busy machine, seen once in three runs | builder |
