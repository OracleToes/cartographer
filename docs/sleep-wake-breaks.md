# `sleep` can wake on a job — ways it could break (unfixed list)

Feature branch: `feature/sleep-wake` (2026-12-19). Why: `sleep` woke only on its seconds or on the person's message, and the `bash` job wait stops at `bashMaxWaitSeconds` (600 s). For any longer wait the agent had to poll, and every poll is a request in which a small model reads the state again and decides again. The VoidRoids run showed the pattern (`sleep 300; cmd` jobs, 13 exited jobs unread). Momo asked for it after seeing an agent set up timed sleeps to check on a job.

What is true now (SPEC §10, §7 `sleep` row):
- `sleep({seconds, job})` rests until the job exits, `seconds` at most. `sleep({seconds, job, until})` rests until one line of the job's output contains that exact text, or the job exits, `seconds` at most. `until: "exit"` or a blank `until` is no `until`. The text is matched with `includes`, as `bash`'s `until` is; there is no pattern.
- Refused (an error, the turn goes on): `until` without `job`; `job` without `seconds`; a handle that names no job (the words of `missingJobMessage`, which list the jobs).
- Already true at the call (the job has exited, or its unread output holds the text): the result is `Not resting: …` with the job to read; nothing is stored, the turn goes on.
- The rest ends at the first of: exit, a line with the text, the seconds, the person's message. A line with the text wins over the exit after it. A typed line (stdin) never matches. No read cursor moves.
- The wake's state opens, inside its tags, with one `woke:` line: `J3 exited (0)`; `J3 exited (1) without printing "…"`; `J3 printed "…" — <line, cut at 300>`; `the 600 seconds passed; J3 has not exited` (`… and has not printed "…"`); `J3 no longer exists (Carto was restarted during the rest); start it again if it is still needed`. A rest without a job, and a rest ended by the person, have no such line.
- A Carto restart loses the job table and keeps the rest. At open, a rest on a job is watched again; a table without the job ends the rest at once with the `no longer exists` line.
- A collapse sweeps the rest and removes its watch; a running job stays.
- No other condition kinds. The description tells the agent to make any other condition a job that ends when it is true, and to rest on that.

Where the code is:
- `src/runtime/jobs.ts` `watchJob(table, handle, until, onEnd)` → cancel; `JobWatchEnd` = exited | seen | gone. It tells once, synchronously when the end is already true, and has no timer.
- `src/runtime/tools.ts` the `sleep` tool: the refusals, the look for "already happened" (a `watchJob` cancelled at once, inside the commit and after the receipt check), the task input `{seconds, tracked, job?, until?}`.
- `src/runtime/sleep-task.ts` the `JobWake` signal (`carto.job-wake`), `createRestWatch(jobs, signal)`, the rest phase (sleeping state with `signals` beside `until`, then `arm`), the wake phase (`disarm`, read the signal, render), `wokeLine`, `withWokeLine`.
- `src/runtime/live-session.ts` sets `state.restWatch`, arms again after `harness.resume()`, and `closeLiveSession` disarms everything. `src/runtime/carto-extension.ts` `renderWake`.
- The early wake itself is pi-durable's: a sleeping state wakes on the first of its clock and its signals.

What each test catches:
- `test/jobs.test.mjs`
  - "watchJob: a job's exit is told once, with its exit code, and output before it ends nothing": a watch for the exit that ends at any output; an end told twice.
  - "watchJob: a line with the text is told with that line while the job runs, wins over the exit, and nothing is read": the text missed when the job exits right after it; the watch moving the read cursor, so the agent never sees the lines.
  - "watchJob: unread output that already holds the text ends the watch at once; a line the agent has read, or one typed into the job, does not": a rest on a text that is already there; a read line or the agent's own typed line ending the rest; an unread prompt (a partial line) not seen.
  - "watchJob: a cancelled watch tells nothing and leaves nothing on the job; a handle with no job is told as gone": a tap or waiter left on the job after a cancel; a missing job that never ends the watch.
  - "sleep on a job: a text without a job, a job without a longest rest, and a job that is not there are refused, and no rest is made": a rest with no cap on a job that never exits; `until` taken without a job; a rest on nothing.
  - "sleep on a job: a running job makes one rest that carries the job and the text; what already happened makes none and the turn goes on": the task input losing `job` or `until`; `"exit"` taken as a text; a handle not normalised; a rest on a job that has already exited; `Not resting` ending the turn; the look leaving a watch on the job; a replay of a rest already made looking at an emptied job table.
  Six mutations of `watchJob` and ten of the tool (`.scratch/carto/mutate-i2.sh`, not in the repository) are each caught.
- `test/01-live-session.test.mjs` (whole sessions: faux model, fake clock, a real job driven by typing)
  - "a rest on a job ends when the job exits, long before its seconds, and the agent goes on": the rest sleeping out its seconds; the signal never sent; the wake's first line not `woke: J1 exited (3)`; `lastStateBlock` without the line.
  - "a rest on a job with `until` ends at the line with the text, while the job runs on": the text dropped on the way to the watch; the line not quoted.
  - "a rest on a job whose seconds pass first wakes then and leaves no watch on the job": the cap not working; a watch left after the wake; the cap line not naming the text.
  - "a message ends a rest on a job: one turn, the rest is aborted, and the job is no longer watched": two turns for one message; a watch left after an abort; a `woke:` line on the person's turn.
  - "a rest on a job wakes at once when Carto is reopened without the job": after a restart the agent resting out its seconds on a job that is gone; a watch left on the old table at close.
  - (removed on 2026-12-22: it used mocks; the "a rest on a job…" tests with a real session catch the same) the wake not reading the signal; a plain timed rest reading one.
  - "the wake's reason line: each ending in its own words, a long line cut, and placed inside the block's tags": the words of each ending; "1 seconds"; a long job line filling the turn; the line placed before the opening tag, where the collapse and the UI would take it for the person's text.
  - "a timed rest is durable: it sleeps in the store, survives a reopen, and the agent goes on" gained: no `woke:` line anywhere in a plain rest's request.
  Ten mutations of the wiring (`mutate-i3.sh`) and nine of the words (`mutate-i4.sh`) are each caught.

Checked with Qwen4 35B (headless, the dev build, a throwaway project in its own git with a 40-second `build.sh` and a `server.sh` that prints `listening on port …` after a slow start), 2026-12-19, two sessions:
- Before the `woke:` line existed. "Start ./build.sh as a job, sleep until it is done, then tell me its last line.": `bash`, then `sleep {"job":"J1"}`, which was refused; then `sleep {"job":"J1","seconds":600}`; it woke at the job's exit about 25 seconds later, read the job and answered with the right line. "Start the server as a job and sleep until it says it is listening": `sleep {"job":"J4","until":"listening","seconds":60}` at the first try; it woke at the line while the job ran on.
- With the final code, one message asking for both: `sleep {"job":"J1","until":"listening","seconds":120}` and `sleep {"job":"J2","seconds":300}`, both right at the first try. The turns it woke to began `woke: J1 printed "listening" — listening on port 47113` and `woke: J2 exited (0)`; after each it read the job with `bash` and answered by `chat` with the right line. One wrong call, not to `sleep`: `bash {"command":"sh ./server.sh","job":"true"}` (it took `job` for "run as a job"); the error put it right in one call.
In both sessions the messages named sleeping. Whether Qwen rests on a job unasked, instead of polling, is not shown.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the reporter's estimates.

| # | Way it could break | Likelihood |
|---|---|---|
| 1 | A text the agent has already read never counts. "Sleep until it says listening" after the agent read that line rests until the job exits or the seconds pass. The words `without printing` and `has not printed` are about unread lines only | medium |
| 2 | Jobs do not survive a Carto restart, so a long rest on a job ends at the restart with `no longer exists`, and the work the job did is lost with it. The rest is durable; what it waits on is not | medium (by design) |
| 3 | The person sees nothing of what the agent rests on. Neither the workspace nor headless shows a rest at all; only the tool card's result says `Resting until J1 exits, or 600 seconds at most` | medium |
| 4 | A small model sleeps on a text that never comes, with a very long `seconds`. The cap is required but not bounded; the job's exit and the person's message still end it | medium |
| 5 | The agent gives a pattern as `until` (`listening.*port`, `error\|failed`). It is matched as plain text and never found. The parameter says "exact text"; nothing detects a pattern | medium |
| 6 | When the person's message is already waiting at the call, no rest is made, but the result still says `Resting until …`. A plain timed rest always did the same | low |
| 7 | The tool's look for "already happened" and the rest phase's arming are two looks. A job that ends between them is caught by the arming (told at once, the rest wakes), written so, but no test puts an exit in that gap | low |
| 8 | `has not exited` on the cap wake is what the watch knew, not a fresh look. The `job:` line of the same state is the fresh one; the two can disagree in the instant the timer fires | low |
| 9 | The quoted line is not escaped. A job line that contains `</carto-state-delta>` sits inside the block. No reader splits a user turn on the closing tag; not tested | low |
| 10 | A `woke:` line on the `unavailable` state (the state could not be rendered at the wake) is covered only by the unit test of `withWokeLine`, not by a session whose render fails | low |
| 11 | An unread line that left the job's 2,000-line buffer before the rest began is not found by the look at the start. From then on the watch sees every line as it arrives | low |
| 12 | The watch tells a line by looking at the last line `pushLine` appended before it called the taps. A change of that order in `jobs.ts` would make typed lines match or output lines be skipped; a comment there says so, and the typed-line test catches the first | low |
| 13 | The session tests give a rest 3 seconds of real time to end after the job is driven. Under a heavy load one could fail without a fault | low |
| 14 | A reopen in one process with the same job table arms the watch again on the live job. Written, not tested: a collapse sweeps the rest, so there is no real case | low |
| 15 | A watch whose end was told at arming stays in the map, as a no-op, until the wake phase disarms it | low |
| 16 | One job per rest. "Wake when either of two jobs ends" needs a third job that waits on both | low |
| 17 | With sleep off the tool is not offered, so the project that showed the polling (VoidRoids: sleep off, a pinned rule against sleeping) gains nothing; there the `bash` wait of up to 600 seconds is what serves | medium (by design) |
| 18 | Qwen once called `bash` with `"job":"true"` to mean "run as a job", in a session whose message asked it to start a job and sleep on it. The error corrected it in one call. Seen once; the cause is not known | low |
| 19 | Qwen was only checked with messages that named sleeping. An agent that keeps polling with `bash` waits or timed sleeps gets nothing from this; only the tool description points it here | medium |

