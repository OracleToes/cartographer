# A bash call can wait for a job — ways it could break (unfixed list)

Feature branch: `feature/job-wait` (2026-12-18). Why: in the VoidRoids run (Qwen4 35B, 5 days) `bash` was 421 of about 670 tool calls and about 74 results were `still running`. The agent could not wait longer than 10 s, so it started `sleep 300; cmd` jobs and read jobs again and again; one state block listed 13 exited jobs with unread output. `bash` with `job` and no `command` (the natural way to read a job) was refused by the schema 4 times.

What is true now (SPEC §7):
- `command` is optional. `job` alone reads the job's new output. Neither is an error that names both.
- Two waits. `bashTimeoutSeconds` (10 s) is the default wait, as before. `bashMaxWaitSeconds` (600 s, never below the default) is the most a call may ask for with `wait`.
- `until`: the call returns when the output it returns contains that text on one line, or, for `until: "exit"`, when the process ends; also at an exit or at the wait. With `until` and no `wait`, the wait is the longest wait. The status line says what `until` came to.
- A wait longer than the default ends when the person sends a steering message (`endLongWaits`, called from `submitInput` and `submitSkillInput` with `steer`). The process stays a job.

Owner note: `exited-jobs-collapse` recorded "bash keeps its 10 s limit (a synchronous call that runs longer stalls the agent)". The default is still 10 s; only a call that asks waits longer, and the person's message ends it. Momo was told in Chat (C7) and may lower `bashMaxWaitSeconds` to the default to get the old behaviour.

What each test catches:
- `jobs.test.mjs` "a job is read with `job` alone…": `command` required again (the read is refused), or a call with neither starting a process.
- `jobs.test.mjs` "`wait` may ask for more than the default…": `wait` capped at the default again; no cap at the longest wait; the description not naming both figures.
- `jobs.test.mjs` "a job read with a long `wait` that comes back at the first output…": the status line silent when `{job, wait: 30}` returns at once on a talking job, so the agent reports the lines as what came "after 30 seconds" (seen with Qwen); the note shown on a plain read.
- `jobs.test.mjs` "`until` on a job waits past quiet output…": `until` returning at the first quiet output; a missing text reading as success; a passed wait killing the process; `until: "exit"` not returning at the exit.
- `jobs.test.mjs` "a new command with `until`…": `until` with no `wait` using the default wait; a server killed or not kept as a job; an exit without the text reading as success; a prompt without a newline not seen.
- `jobs.test.mjs` "the person's steering message ends a long wait…": a long wait deaf to the person; a default wait cut short.
- `01-live-session.test.mjs` "a steering message ends a bash call's long wait…": `submitInput` not ending the wait, so a steer is held for up to 600 s; the next request not carrying the message.
- `01-live-session.test.mjs` "a bash call still running at the limit…": `bashMaxWaitSeconds` not reaching the tool from the session's options.
- `02-r4-config.test.mjs` "the longest bash wait is validated…": the key dropped at load or at a model change; a longest wait below the default.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the builder's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | An `until` text that never comes (a typo, or a program that prints something else) with no `wait` holds the agent for 600 s. Only wall time is lost, the status line says the text did not appear, and a steering message ends it; an "after run" message does not | medium | builder |
| 2 | The agent uses `until` for a text that was in output it already received: a typed line and a new command match only output from now on, so the call waits to the end | medium | builder |
| 3 | The agent writes a regular expression or a multi-line text in `until`; it is matched as plain text on one line and never matches | medium | builder |
| 4 | The agent keeps using `sleep` commands anyway; the description says not to, nothing refuses it | medium | builder |
| 5 | Headless: a line typed during a long wait is sent as "after run", so it does not end the wait | medium (by design) | builder |
| 6 | The person's own typing in the jobs view (shown as `> text`) can match `until` while a call waits | low | builder |
| 7 | A stderr line is matched with its `[stderr] ` prefix, so an `until` that starts with `[stderr]` matches and one that expects the bare line start still matches as a part; a text split between stdout and stderr never matches | low | builder |
| 8 | A pending partial line that the agent already read (a prompt) can match `until` at once on a later call | low | builder |
| 9 | A call with `wait` above the default and no `until` whose output settled just as the person's message came still says `The wait ended early: a new message arrived.` | low | builder |
| 10 | A steering message that arrives when two long waits are open (parallel tool calls) ends both | low (intended) | builder |
| 11 | `AbortSignal.any` holds listeners on the run's abort signal for each long call; a run with thousands of long calls keeps them until the run's signal is collected | low | builder |
| 12 | A config with `bashMaxWaitSeconds` below `bashTimeoutSeconds` is accepted and silently raised to the default | low | builder |
| 14 | There is still no call that means "wait N seconds, then read": `{job, wait: N}` returns at the first new output (the status line now says so) and `until: "exit"` on a server waits the whole time but reads as a wait for the end. With the sleep tool off the agent has only that | medium | builder, Qwen run |
| 15 | The early-return note is decided by time (returned in under half the wait), so a read that returns at 60% of the wait gets no note | low | builder |
| 16 | A job that prints more often than the quiet a read waits for (150 ms) never settles, so `{job, wait: N}` on it waits all N seconds and returns everything; on a job that prints every few seconds the same call returns at once. Two behaviours for one call shape | medium | builder (found by a test) |
| 13 | The state's job line still says "`bash` job J3 with an empty command reads it"; both shapes work, but the wording is the one that led Qwen to omit `command` | low | builder |
