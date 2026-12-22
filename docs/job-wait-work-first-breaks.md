# The agent is sent to other work before it waits for a job — ways it could break (unfixed list)

Feature branch: `feature/job-wait-work-first` (2026-12-21). Why: in the bioreactor session (`~/Projects/test`, Qwen4 35B, generation `gen-20261221T170132Z-b5eeca`) the agent held five turns of 1.5 to 2.5 minutes each on `bash` calls with `wait: 500` to `600` (build, then a check, then `grep`, in one command). Momo wrote "couldn't we be doing something while we wait?"; 34 seconds later the agent sent `bash {job: J224, wait: 400}`. Momo wrote "you're waiting again"; the agent sent a new command with `wait: 900`. Momo wrote "stop calling the bash command with wait so long"; the agent sent `sleep {job: J226, until: "METAB", seconds: 900}`. After a fourth message it worked beside the job for about 4 minutes, then sent `bash "sleep 100; grep …"` with `wait: 150`. The messages arrived and each was obeyed to the letter. The tool descriptions said that waiting is the way ("Wait this way", "To wait for a job, pass `job`…"), and nothing said that a job needs no waiting. Momo asked for the wording change and the soft refusal.

What is true now (SPEC §7 "Work first", §10 "A rest on a job", the §7 `bash` and `sleep` rows):
- The `bash` description says that a call that waits holds the whole turn, to let a long command become a job, and to go on with work that does not need its result. `wait` and `until` are for when nothing else can go on. "Wait this way" is gone.
- The status line of a new command that became a job ends `Go on with work that does not need its result: the state names J<n> when it exits.` A job read does not repeat it.
- A new command that asked for more than the default wait and held the turn 30 s or more (`BASH_HELD_NOTE_SECONDS`) gets one line after its status line: `(this call held your turn for <n> s. Send a long command with no `wait`: …)`. Not when the person's message ended the wait.
- A long wait that only reads a running job (`job`, no `command`, a wait over the default, and an `until` whose text is not already in the unread output, or no unread output) is refused once for that job, when the agent did nothing else since it started: `Not waiting: J<n> keeps running without you, …, send this call again.` A plain result; nothing is read.
- `sleep` with `job` on a running job is refused once for that job, on the same condition: `Not resting: J<n> keeps running without you, …, call sleep again.` A plain result; no rest and no receipt.
- `bash` and `sleep` share the one refusal for a job (`JobTable.waitsRefused`, `refuseJobWaitOnce`). The next wait on that job is made.
- A new command with a long wait is not refused. `feature/job-wait` (docs/job-wait-breaks.md) added the long wait because an agent that cannot wait polls; many builds finish inside their wait, and a refusal before the start would cost a call each time.

Where the code is:
- `src/runtime/jobs.ts`: `JobTable.waitsRefused`, `refuseJobWaitOnce`, `jobWaitRefusal` (the words of both tools).
- `src/runtime/carto-extension.ts`: `bashTool`: the description, the refusal before anything is read, the status line's last sentence, `BASH_HELD_NOTE_SECONDS` and the note.
- `src/runtime/tools.ts`: the `sleep` description, and the refusal inside the commit, after the receipt and after the look at the job.

What each test catches (`test/jobs.test.mjs`):
- "a long wait that only reads a running job is refused once for that job, and the same call again waits": no refusal; a refusal that is an error, waits first, or touches the job; a second refusal for the same job (a loop); one refusal for all jobs; the status line of a new job not sending the agent on, or a job read repeating it.
- "what is not a wait for a job is not refused…": a plain read, a read with output to give, a typed line with `until`, or a read of an exited job refused; any of them spending the job's refusal; a missing job answered with the refusal.
- "a new command whose long wait held the turn says what it cost…": no note; a note on a quick command, on a job read, on a wait the person ended, or below 30 s outside the tests.
- "bash and sleep say in their descriptions…": the old words back; the two figures gone from the description.
- "sleep on a job: the first rest on a running job is refused…": no refusal; a rest or a receipt stored by the refusal (the same run then cannot rest); a watch left on the job; `bash` and `sleep` each refusing the same job; a plain timed rest refused.
- The verifier (2026-12-21) found the build to hold, with three low defects. Two are fixed: `bash` refused an `until` whose text was already in the unread output (`sleep` did not), and the held note said "no `wait`" to a call that had only `until`. The third is item 19.
- `test/01-live-session.test.mjs` `restingOnJob` and three older `jobs.test.mjs` cases spend the refusal first (`waitsRefused.add`): they are about the wait itself.

Not built: a durable place for a standing instruction. It exists: `/rule <message>` pins the Chat record (docs/pinned-instruction-breaks.md). Momo's four messages were plain lines; one of them (C46) is marked for archive.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the builder's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | The agent learns the ritual: every wait is sent twice, and it works on nothing between. Seen on 2026-12-22 in VoidRoids (4 of 6 refusals). Since then a wait after other work is not refused (SPEC §7); one right after the start still is | medium | builder, session |
| 2 | The agent goes round the refusal with a new command: `sleep 100; grep … out.txt` with `wait: 150` (seen in the session, before this change), or `tail -f`, or a `while` loop. A new command is never refused; it gets only the note, and only at 30 s held | high | builder |
| 3 | The agent goes back to polling: reads at the default wait, again and again. `feature/job-wait` was built to stop that. The refusal's words forbid it; nothing enforces it | medium | builder |
| 4 | The long command is the only work there is (a first build, one test run). The refusal costs one request and tells the agent to do work that does not exist; a small model may invent work (an edit nobody asked for) to obey | medium | builder |
| 5 | "Other work" changes a file the running job reads, or starts a second `cargo build` that waits on the first one's lock. The state marks a job `started before your last edit`, but the result of the job is then of the old code | medium | builder |
| 6 | The agent goes on to other work and never reads the job: the state names the exit only in the next tool result's delta, and a model that does not look at the delta misses it. An exited job with unread output leaves at the second collapse | medium | builder |
| 7 | The agent ends its turn (no tool call, or `sleep {}`) while the job runs, because it was told not to wait. Nothing wakes it when the job exits: only a rest on the job does | medium | builder |
| 8 | A server start: `bash {command, until: "listening on"}` is a new command and is not refused, but the same wait as a job read (`{job, until: "listening on"}`) is refused once, though the agent truly cannot go on before the server is up | medium | builder |
| 9 | The refusal is once for each job for the life of the Carto process. After a collapse the agent no longer has the refusal in its context and waits on the same job at the first call | medium | builder |
| 10 | Carto restarts: the job table and `waitsRefused` are new, and handles start at J1 again. No job survives a restart, so a stale refusal cannot meet a new job; a wait asked right after a restart on a job that is gone gets the `gone` answer, not the refusal | low | builder |
| 11 | The note counts the whole held time, also when the command itself was the only thing to do. It tells the agent to send long commands with no `wait` even then, and the agent may then poll (item 3) | medium | builder |
| 12 | The note's threshold is 30 s by the wall clock of the call. A machine under load makes a 20 s build a 31 s one; the note appears on some runs and not on others | low | builder |
| 13 | `sleep`'s commit body runs twice (a transaction that is retried): the second run must not rest. The `workFirst` flag holds the answer; nothing tests a retried commit | low | builder |
| 14 | A crash between the refusal and its stored result, in the same process: the call is replayed (`replay: "safe"`), the refusal is spent, and the replay rests without the agent having seen the words | low | builder |
| 15 | A read with unread output and no `until` is not refused, and returns at once. With `wait: 400` the agent then sends the same read again; now there is no unread output, and it is refused. The order of the two answers may confuse | low | builder |
| 16 | The refusal names the state as the place that tells of the exit. In a generation with no `bash` capability, or a headless run that prints no state, that is not true in the same way | low | builder |
| 17 | The longer `bash` and `sleep` descriptions are in the frozen head of every generation: about 60 more words for each request's prefix, and every session's first request after the update reads the head again | low | builder |
| 18 | Benchmarks made before this change (docs/atlas-index-benchmark.md) counted requests and rests; the refusal adds a request for each job waited on, so counts before and after are not comparable | low | builder |
| 19 | A `command` of only spaces with `job` and a long `wait` is not an empty command: it is not refused, holds the whole wait, and types a blank line into the job. Confirmed by the verifier | low | verifier |
| 20 | "Long" is any wait over the default: with the default of 10 s, `{job, wait: 15}` is refused like `{job, wait: 400}` | medium | verifier |
| 21 | The refusal is spent when its result never reaches the agent: the person interrupts the run at that moment, and the next wait on the job is made with no words seen | low | verifier |
| 22 | No test sends the refusal through a live session: `restingOnJob` spends it first, and the `sleep` refusal is tested with a stand-in for `api.commit`. The path is the one the `already exited` answer takes | low | verifier |
| 23 | A line with no newline (a prompt, `Password: `) that the agent has already read, then `{job, until: "Password"}`: the look does not count a partial line already read, the read does, so the call is refused once though it would return at once. Confirmed by the verifier | low | verifier |
| 24 | Any other tool call counts as other work, also a pointless one (`ls`), or one that waits by another name (`while …; do sleep`, `tail -f`): the refusal is then not given | medium | builder |
| 25 | A job started by the person in the `jobs` view, or before a collapse, is marked by the agent's next call: a wait on it is seldom refused | low | builder |
| 26 | A pipe into `tail`, `sort` or `wc` is found in the command's text. Output held back in another way (`grep` or Python into a pipe, a script that uses `tail` inside, `ssh h "… \| tail"`, `R=$(… \| tail)`, a comment with an apostrophe before the pipe) is not found; the line then says "it may be waiting for input" | medium | builder |
| 27 | `cmd \| tail` without `2>&1`, where the errors print live after a silent start: the line said that `until` cannot see a text "in it", and the agent may take that for the errors too | low | verifier |
| 28 | The state line, `woke:` and "already exited" still show a bare `exited(0)` for a failed `… \| tail`; the next `bash` read says whose code it is. A command that ends within its first wait says nothing about it either | medium | verifier |
| 29 | Two jobs started in one message are each refused once. A line typed into another job (a REPL) is real work and does not count | low | verifier |
| 30 | `make \| tail -5 && echo OK \|\| echo FAILED` always prints OK: `&&` tests the exit code of `tail`. Only the general sentence in the description warns of it | medium | verifier |
| 31 | A server in the background, then `… \| tail -3`: the pipe is over while the job runs on, and a missed `until` still names it | low | verifier |
