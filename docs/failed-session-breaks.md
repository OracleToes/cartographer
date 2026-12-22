# A failed session ends headless Carto: possible breaks (unfixed)

Branch `fix/failed-session-ends` (2026-12-22). Why: in VESSEL a headless Carto failed with "Session failed after a
storage error", did not say why, and stayed alive and silent for 12 minutes; `/quit` did nothing. Now it prints the
first error with its stack and ends with exit code 1. What broke the store that day is not known.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | Another program that holds a write lock on the generation's store for more than 5 seconds fails the session (seen in a probe). It may be what happened in VESSEL; nothing retries | low–medium | builder |
| 2 | While the lock is waited for, Carto is frozen for the 5 seconds, twice in the probe | low | builder |
| 3 | pi closes a failed session only when running tools have returned; a tool that ignores its abort delays the end | low | builder |
| 4 | The terminal UI was not tried with a failed session | medium | builder |
| 5 | Ending at once can cut other last lines off when stderr or stdout is slow to take them | low | builder |
| 6 | A script that starts Carto again whenever it ends will loop while the store stays broken | low | builder |
