# A failed session ends headless Carto: possible breaks (unfixed)

Branch `fix/failed-session-ends` (2026-12-22). Why: in VESSEL a headless Carto failed with "Session failed after a
storage error", did not say why, and stayed alive and silent for 12 minutes; `/quit` did nothing. Now it prints the
first error with its stack and ends with exit code 1.

What most likely broke it: a second Carto opened on the same project. Nothing stops one. It takes over the unfinished
run and writes to the same store, and the first Carto fails at its next write (`ID 12 already belongs to entry`; seen in
two probes out of two). In VESSEL the store shows the run cut off and requested again at 15:51:42, the first Carto's
error at 15:51:59 and writes until 15:52:16; a tmux pane was open from 15:51:31 to 15:52:21. That the pane ran Carto is
not confirmed.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | Another program that holds a write lock on the generation's store for more than 5 seconds fails the session (seen in a probe); nothing retries | low | builder |
| 2 | While the lock is waited for, Carto is frozen for the 5 seconds, twice in the probe | low | builder |
| 3 | pi closes a failed session only when running tools have returned; a tool that ignores its abort delays the end | low | builder |
| 4 | The terminal UI: after the failure it goes on showing "● working" and says nothing until the next message is sent; ctrl+c twice then leaves with exit code 0. The same before this branch | medium | verifier |
| 5 | Ending at once can cut other last lines off when stderr or stdout is slow to take them | low | builder |
| 6 | A script that starts Carto again whenever it ends will loop while the store stays broken | low | builder |
| 7 | Two Cartos on one project: the first fails as above; when neither fails, both answer the same run and both write (seen in a probe) | high whenever a second one is opened | builder |
