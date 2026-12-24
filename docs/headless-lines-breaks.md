# Headless reads lines during a run: possible breaks (unfixed)

Branch `fix/headless-reads-during-run` (2026-12-22). Why: headless took the next line only when the whole run had ended,
so in VESSEL three messages and a `/pause` had no effect for about 40 minutes. Now lines are read at once; `/pause` and
`/steer` act during the run, and every other line waits its turn (`src/runtime/line-queue.ts`).

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | A script that pipes a message and `/pause` together pauses the run at its start. Before, the pause came after the run | low, on purpose | builder |
| 2 | `/steer` is read at the next step: while the model writes one very long reply, the message waits for its end | medium, by design of a steer | builder |
| 3 | A message sent without `/steer` still waits for the whole run. Since 2026-12-24 Carto says so, and `/waiting` lists it and takes it back (`docs/headless-waiting-lines-breaks.md`) | medium | builder |
| 4 | A pause between two steps ends the run, and the end of the pause starts the agent again from a fresh state block: the reply or command that was cut off is done again, not continued | medium, by design | builder |
| 5 | `/quit` right after a restart cuts off the run that the agent went on with; it goes on at the next start. The same before this branch | low, on purpose | verifier |
| 6 | A message and a steer whose two runs both fail: only one reason is printed | very low | builder |
| 7 | `/steer` takes no skill and makes no rule: `/steer /rule …` sends the words as they are | low | builder |
| 8 | In the terminal, a message sent while a reply is held breaks off only the stream, not the run. Whether the model is then asked twice was not checked | unknown | builder |
| 9 | A message sent while the agent works by itself has gone to the session already: when a pause ends that run, `/pause off` sends it together with the work that goes on, not after it. The same in the terminal | low, low harm | builder |
| 10 | During a pause `/model` asks the server for its models at once; with a slow server the lines behind it, `/pause off` too, wait for the answer | low | builder |
| 11 | A steer read in the few milliseconds before Carto learns that the agent started a run by itself waits until that news comes (`lines.notify()` in `watchSession`). No test covers that moment | very low | builder |
| 12 | With a server that is slow to list its models, a steer sent just after a run ended, with a message waiting, holds back a `/pause` behind it for up to about 10 seconds. No run is active then | low, low harm | verifier |
| 13 | A `/use` line sent while the agent works by itself is kept in memory until that run ends, so it is lost when Carto is killed before that; `/pause` could not act otherwise. A message without `/use` is stored at once | low | builder |
| 14 | `/use` with a skill name that does not exist, sent while the agent works by itself, gives its error only when that run ends, and the lines behind it wait until then | low, low harm | verifier |
| 15 | A pause that comes in the very moment a run ends by itself: the end of the pause starts nothing, because that work is over (`cutByPause` takes the answer of `interruptRun`). No test covers that moment | very low | verifier |
| 16 | A run that the end of a pause started in the terminal and that fails says why in the transcript only; ctrl+r also shows a short note | low, low harm | verifier |
| 17 | In the terminal, ctrl+v and ctrl+r in one burst while a command runs: the ctrl+r is dropped and the agent stays paused | very low | verifier |
| 18 | `/wipe` sent during a run shows its question only when the run ends. A person who types `/wipe confirm` at once has confirmed before the warning is shown | medium | verifier |
| 19 | A wipe that is confirmed during a run waits for the run to end, and no later line calls it off, except `/waiting drop` (since 2026-12-24) | low | verifier |
| 20 | No test covers `/resume` between `/wipe` and `/wipe confirm` in a run that the agent started itself. The verifier saw it cancel the wipe | low | verifier |
| 21 | The test "`/pause` acts at once behind a `/use` line sent during a run the agent started itself" failed once, after 14 s, on code that was broken on purpose elsewhere. The cause is not known | low | verifier |
