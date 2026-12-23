# A systemd group for each command: ways it could break (unfixed list)

Feature branch: `feature/job-groups` (2026-12-22). Why: a VoidRoids test filled the memory twice. The kernel ended
the test, and systemd then ended the rest of its group, which was the tmux pane with Carto in it. What Carto does now
is in SPEC §7 (`carto-<tag>.scope`); the code is `src/runtime/job-group.ts`.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the builder's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | The person's systemd goes away in the moment between Carto's check and the command: the command is not run, and its result shows systemd-run's error. Fixed 2026-12-22: Carto looked once only, so every later command failed. It still does when systemd lives but cannot be reached: Carto checks that the groups' folder is there, no more | very low | builder, verifier |
| 2 | The memory runs out and the kernel picks another program than the one that filled it: Carto itself, or the model server | low: the largest goes first | builder |
| 3 | One small program in a job is ended for its memory, and systemd ends the whole job with it, a server beside it included | low | builder |
| 4 | A program that a finished command left behind fills the memory later: its group goes down, and nobody tells the agent | low | builder |
| 5 | Every command writes a line `Started Carto command.` to the person's journal. The command itself is not in it | certain, harmless | builder |
| 6 | A command sees one more variable, `INVOCATION_ID`. A program that takes it as a sign of running as a service could behave differently | very low | builder |
| 7 | A command stopped in the first milliseconds, before its group is ready, says nothing of the program it would have run | low, harmless | builder |
| 8 | Carto is killed (`kill -9`): its jobs go on, as before, but they are no longer in the pane's group, so closing the pane's group does not end them | low | builder |
| 9 | No test covers a real end for memory: a test that fills memory could hit the terminal it runs in. It was seen working by hand, in groups with a limit of 50 to 150 MB | open gap | builder |
| 10 | `systemctl` is asked after every command of a second or more, and answers late on a machine that is short of memory: the command's end is then reported up to 10 s later. After 10 s without an answer the group is cleared, but the agent is not told about the memory. Leaving Carto with a running job can then take 10 s as well | low | builder, verifier |
| 11 | Carto ends in the first milliseconds of a command, on a loaded machine: an empty group stays in systemd until the person logs out (9 of 20 with ten at once, 0 of 11 one at a time, 0 of 5 for a normal quit) | low, harmless | verifier |
| 12 | The first look for systemd takes over 2 s: Carto's screen stands still for that time, and commands have no group of their own for the next minute. While systemd stays slow this comes back with the first command after each minute | low | verifier |
| 13 | A command that runs out of memory within its first second, and does not end by a signal, is not asked about: the agent is not told, and the failed group stays in systemd | low | verifier |
| 14 | systemd older than 254 has no `--expand-environment`: no groups there, and nobody says so | low | verifier |
| 15 | A root program that a job started with `sudo` counts as part of the job, and `^C` cannot stop it: the job then stays in the list | low, read only | verifier |
| 16 | Over ssh without lingering, a logout ends the person's systemd and the jobs in it, also when Carto itself lives on in `screen` | low, not tested | verifier |
| 17 | No test covers a late or missing answer from `systemctl` (#10): it would cost seconds of the time limit. Both were seen working by hand | open gap | verifier |
| 18 | The process that calls off a late start has two guards no test covers: `detached`, and its check that the group's folder is still missing | open gap | verifier |
| 19 | No test presses ctrl+c twice in a terminal while a command runs; the closing itself (`closeWithJobs`) has one | open gap | builder |
| 20 | A command that is asked to stop at closing gets 250 ms before it is killed: one that needs longer to clean up is cut off, as a job is | low, by design | builder |
| 21 | No test covers a signal that arrives while the very first command is being started (it once left 3 of 240 commands running; 0 of 300 since the signals are listened to first) | open gap: it needs hundreds of tries to show | builder |
