# One `bash` tool — ways it could break (unfixed list)

Feature branch: `feature/one-bash` (2026-12-14). Why: the agent used `proc` jobs as throwaways (192 piled up in one session), and two tools for running commands confused the split. Owner's design: one tool, `bash { command, job?, wait? }`. A job is a command that has not finished; talking to it is another command typed into it. Without `job`, `command` starts a process with an open stdin pipe; if it exits within `wait` (0.5 s to `bashTimeoutSeconds`, default 10 s) it returns output and `exited (code)` and leaves no job; otherwise it is not killed and becomes `J<n>` (`still running as J<n> (not an error…)`, plus "no output yet / no output since your input: it may be waiting for input — type into it, or ^D closes its input" when silent). With `job`, `command` is typed in; empty reads new output (also on an exited job); `^C` escalates SIGINT → SIGTERM → SIGKILL on consecutive `^C`s; `^D` closes stdin. The exited-job collapse rules are unchanged. A running job adds a footer line at each `jobReminderMinutes` mark (default 5); nothing stops it automatically. `proc` is gone. Owner decisions: keep the 10 s limit (a synchronous wait stalls the agent); keep stdin open (option B) with the hint; no backward compatibility for old sessions.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the reporter's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | A command that reads stdin when given no file (`rg pattern` with no path, `cat`, `sort`, `jq .`) waits the full limit, then becomes a silent job; only the hint helps (owner's choice) | high | verifiers, builder |
| 2 | A slow start that prints just after the wait, or a long silent build, gets the "may be waiting for input" hint wrongly; a small model may type into a build or send `^D` | medium | builder |
| 3 | After the person interrupts a run, the agent sees the output from before the interrupt twice (in the aborted result and again when it reads the job); the aborted result itself has no `still running` line, only the next delta names the job | medium | builder, verifier |
| 4 | A command that starts a background child holding stdout (`server &`) never reports `exited`; it becomes a job | medium | builder |
| 5 | Output that arrives between calls goes only to the job's 2000-line buffer, not a spill file; a chatty job loses older lines (the result says how many) | medium | builder |
| 6 | The person cannot see or stop a command in the jobs view while it is still inside its call (up to the limit) | medium | builder |
| 7 | Two `^C`s in a row from the agent terminate a REPL that survives SIGINT | medium (accepted) | builder |
| 8 | On SIGTERM/SIGHUP/SIGINT with a job running, Carto takes 200 ms longer to die; a second signal in that window starts a second grace | medium | builder |
| 9 | A test that interrupts or aborts a long command without `stopAllJobs` keeps its file's process alive until the command ends; only suite time shows it (it happened twice on this branch). A guard could fail a file that ends with running jobs | medium | builder |
| 10 | J numbers jump: every quick command uses one up | low | builder |
| 11 | `closeLiveSession` does not stop jobs; app and headless call `stopAllJobs`, other callers might not | low | builder |
| 12 | On the `exit` path (no `stopAllJobs`, e.g. an uncaught error) the main thread blocks 200 ms when a job runs, then sends SIGKILL to the group without re-checking it; a pid reused within 200 ms could be a stranger's group | low | builder |
| 13 | If another SIGINT/SIGTERM listener is installed, Carto's handler ends the jobs but does not exit, and clears its table list; jobs in old tables are not ended at exit unless a new spawn re-adds their table | low | verifier |
| 14 | `undoReads` entries can leak if `afterTool` never runs for a call | low | verifier |
| 15 | A process killed with SIGKILL (Carto itself) still orphans its jobs | low | builder |
| 16 | The spill sink holds everything in memory until the file is created; with scratch off there is no spill file, the output is only cut to its end | low | builder |
| 17 | stdout and stderr order is not guaranteed for output that arrives in the same instant | low | builder |
| 18 | The `bash` schema has no minimum for `wait` (out-of-range values are moved inside instead of rejected); a provider that relied on the schema bound sees it only in the description | low | builder |
| 19 | The hook-only path that undoes a read after an abort is not tested on its own | low | builder |
| 20 | Background children of a quick command (`cmd >/dev/null &`) are never killed (as before) | low | verifier |
| 21 | The sidebar's unread dot lags up to 100 ms (job updates are coalesced) | low | builder |
| 22 | Timing-based tests (`^C` deaths, the exited-read test's 0.05 s wait against `sleep 0.6`) could flake if the event loop stalls under heavy load | low | builder, verifier |
| 23 | A second signal to Carto within the 200 ms grace finds the job list already cleared and exits at once; the pending SIGKILL never fires, so a job that ignores SIGTERM survives (impatient double Ctrl-C or kill). Fix idea: keep the jobs listed until after the kill, or SIGKILL from the `exit` hook any job already sent SIGTERM | low–medium | final checker |
| 24 | When another listener owns the signal, the SIGKILL runs on a 200 ms timer; a host `process.exit` before it fires skips the kill, so SIGTERM-ignoring jobs survive (as before this branch) | low | final checker |
