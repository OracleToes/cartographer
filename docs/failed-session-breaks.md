# A failed session ends headless Carto: possible breaks (unfixed)

Branch `fix/failed-session-ends` (2026-12-22). Why: in VESSEL a headless Carto failed with "Session failed after a
storage error", did not say why, and stayed alive and silent for 12 minutes; `/quit` did nothing. Now it prints the
first error with its stack and ends with exit code 1.

What most likely broke it: a second Carto opened on the same project (refused since
`feature/one-carto-per-project`). It takes over the unfinished
run and writes to the same store, and the first Carto fails at its next write (`ID 12 already belongs to entry`; seen in
two probes out of two). In VESSEL the store shows the run cut off and requested again at 15:51:42, the first Carto's
error at 15:51:59 and writes until 15:52:16; a tmux pane was open from 15:51:31 to 15:52:21. That the pane ran Carto is
not confirmed.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | Another program that holds a write lock on the generation's store for more than 5 seconds fails the session (seen in a probe); nothing retries | low | builder |
| 2 | While the lock is waited for, Carto is frozen for the 5 seconds, twice in the probe | low | builder |
| 3 | pi closes a failed session only when running tools have returned; a tool that ignores its abort delays the end | low | builder |
| 4 | In the terminal UI a message that was already on its way when the session failed is not put back in the input box | low | builder |
| 5 | A reader that takes nothing for 10 seconds loses what was not read yet when Carto ends | very low | builder |
| 6 | A script that starts Carto again whenever it ends will loop while the store stays broken | low | builder |
| 7 | `/quit` and `/exit` wait until the whole run has ended; with a model that never finishes Carto does not end. On purpose, so that a script gets its answer: `/pause on` and then `/quit` ends it at once | medium | verifier |
| 8 | A `/collapse` that fails before the old session is closed ends headless Carto, though the session still works. The same before this branch | low | verifier |
| 10 | The catch for a key that still asks a failed session (`askedTheDead` in `app.ts`) has no test: each of about 15 keys tried after a failure gives its own note, and none reached the catch | low | tests audit |
| 11 | No test starts Carto again on a store that is already broken; it was tried by hand and ends with the error alone | low | tests audit |
| 12 | A session that fails while a person's message is being answered in the workspace has no test of its own any more; the test uses a run the agent started itself. Three separate places end the workspace in that case, and only a break of all three together would go unseen | very low | tests audit |
