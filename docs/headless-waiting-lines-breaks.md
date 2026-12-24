# Headless names the lines that wait: possible breaks (unfixed)

Branch `feature/headless-waiting-lines` (2026-12-24). Why: in VESSEL two plain messages waited for more than 80 minutes
behind a long run, and nothing said so; the sender believed that they were lost. Now headless says that a line waits,
and `/waiting` lists the lines, takes them back and sends one as a steer (SPEC §9, ADR 0006 §13 and §14).

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | A script that reads the output strictly meets new lines: one for each line that waits, `/quit` too | medium, on purpose | builder |
| 2 | The sender does not read the output, only writes to the pipe: nothing changes for them | certain | builder |
| 3 | A line sent in the few milliseconds after a run ended, before Carto has heard of the end, is said to wait and then goes out at once | low, harmless | builder |
| 4 | A message behind the agent's own run is said to wait "until the run has ended", and a collapse in that run delivers it earlier, because a collapse carries over what the session has stored | low, harmless | builder |
| 5 | `/waiting drop all` takes back a waiting `/quit` too: a script that relies on it then keeps Carto open until the input ends | low, on purpose | builder |
| 6 | `/waiting`, like any other line, cancels a `/wipe` that was not confirmed yet, also when the person only wanted to see what a wipe drops | low, on purpose | builder |
| 7 | A `/use` message that the session holds already is taken back, and its skill page stays in the context: the page is a write of its own. `/use` waits outside the session as a rule, so this needs a run that starts in that moment | very low | builder |
| 8 | A line of the queue that `/waiting steer` sends, while the store refuses the write: the line has left the queue and is lost, as with `/steer` | very low | builder |
| 9 | Carto is killed between the end of the submission and the removal of its Chat record: the agent never got the message as a turn, and the record stays in Chat | very low | builder |
| 10 | During a long collapse, or while `/model` asks a slow server, `/waiting` answers only when that is over, as `/pause` does | low | builder |
| 11 | After a restart the numbers begin at 1 again. A message that the session still held gets its number when it is first listed, and is not told | low | builder |
| 12 | `/waiting steer` refuses `/use` and `/rule` lines: they can be taken back and sent again, but not with their page or their pin as a steer | certain, on purpose | builder |
| 13 | A message to the agent that begins with the word `/waiting` is answered with the usage line and not sent | very low | builder |
| 14 | Lines typed in the workspace have none of this: there a queued message cannot be listed by number or taken back alone | certain, not asked for | builder |
