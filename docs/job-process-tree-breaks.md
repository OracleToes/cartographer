# Job process tree and leftovers: possible breaks (unfixed)

Jobs are signalled through their whole process tree plus an env tag (`CARTO_JOB=<run>-<n>`, Linux/Android via /proc environ). Collapse never kills: an exited job with live leftovers stays as `exited(0) · N programs left`; stopping it stops them. Tagged strays that hold a terminal (or have a terminal holder below them), and processes a running job descends from, are never stopped through the tag. Found by the builder and three checks; not fixed.

| # | Break | Likelihood | Source |
|---|-------|------------|--------|
| 1 | A tmux server started by a job carries the tag into every pane, also panes the person opens later; a terminal-less daemon started inside such a pane (gpg-agent, ssh-agent, gradle, `emacs --daemon`) is a leftover of the job and dies at Carto's end or when the job is stopped. Panes and the server survive (terminal rule). Idea: skip tagged processes whose `TMUX` env differs from Carto's own | low (needs a job to start the tmux server); medium–high once it has | checker 3 |
| 2 | The running-job guard follows parent links only; a daemon a running job uses through a socket (Gradle) shows as a leftover, and an explicit stop of the exited job kills it | medium (JVM projects) | builder |
| 3 | A daemon started on purpose keeps its exited job's line in the state forever, which may nudge the agent to `^C` it | medium | builder |
| 4 | Stop timing: a job counts as exited only when every holder of its stdout/stderr closes it, so a group member that shuts down cleanly but holds the job's output still gets SIGKILL at 250 ms (same as main) | high when it happens | checker 3 |
| 5 | The leftover count is only refreshed at sweep, jobs-view open and after a stop; it can be stale either way | low–medium | builder |
| 6 | A runaway that holds a terminal (expect, `ssh -t`, a runner wrapped in `script`, a REPL in a pty) survives everything, Carto's end included; if all leftovers hold a terminal the job is swept with no notice and they are untracked | low–medium | builder, checker 3 |
| 7 | Deliberate daemons a quick command started (tmux new -d without a terminal holder, gradle, ssh-agent) die at Carto's end; before this branch they survived | medium | builder |
| 8 | A scan (~10–40 ms at ~700 processes) runs synchronously at each `^C`, stop, sweep with exited jobs, jobs-view open and twice at exit | low | builder, checkers |
| 9 | A program that clears its environment (`env -i`, `sudo`, `systemd-run`) loses the tag; another uid is skipped on purpose; where commands have a systemd group (2026-12-22) a stop finds an `env -i` program by its group; `hidepid`/containers hide processes | low | builder |
| 10 | Orphans of a crashed or SIGKILLed Carto run are never reaped; nothing looks for them at startup | low | builder |
| 11 | macOS: no tag scan; the root start time is adopted at the first `ps` scan (1 s resolution), so a reused pid could be adopted as root | low | builder, checker 3 |
| 12 | Stopping running job A stops A's tagged daemon even when another running job depends on it (guard applies to exited jobs only); the guard is per table | low | checker 3 |
| 13 | The "N programs left running: holds a terminal, or a running job uses it" line goes to the result, not the live card, and repeats on each `^C`; counts are per process group (`script` + child = 2) | low (cosmetic) | checker 3 |
| 14 | Carried from one-bash #23/#24: a second signal within the grace, or a host `process.exit` before the timer, skips the SIGKILL step | low | builder |
| 15 | Test gaps: no test for SIGKILL of escaped leftovers after a quick exit (mutation passed 545/545); the old "Carto's end ends a SIGTERM-ignoring job" tests are now Linux-only; tests need util-linux `setsid` and `script` | — | checker 3, builder |
| 16 | The abort-timing test (jobs.test.mjs ~579, aborts at 100 ms) is load-fragile; flaked twice under load; judged pre-existing | low–medium under load | builder, checker 3 |
