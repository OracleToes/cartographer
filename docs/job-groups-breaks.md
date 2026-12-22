# A systemd group for each command: ways it could break (unfixed list)

Feature branch: `feature/job-groups` (2026-12-22). Why: a VoidRoids test filled the memory twice. The kernel ended
the test, and systemd then ended the rest of its group, which was the tmux pane with Carto in it. What Carto does now
is in SPEC §7 (`carto-<tag>.scope`); the code is `src/runtime/job-group.ts`.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the builder's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | The person's systemd or its bus goes away while Carto runs: `systemd-run` then fails, and the command is not run. The result shows systemd-run's error. Carto looks for systemd once only | low | builder |
| 2 | The memory runs out and the kernel picks another program than the one that filled it: Carto itself, or the model server | low: the largest goes first | builder |
| 3 | One small program in a job is ended for its memory, and systemd ends the whole job with it, a server beside it included | low | builder |
| 4 | A program that a finished command left behind fills the memory later: its group goes down, and nobody tells the agent | low | builder |
| 5 | Every command writes a line `Started Carto command.` to the person's journal. The command itself is not in it | certain, harmless | builder |
| 6 | A command sees one more variable, `INVOCATION_ID`. A program that takes it as a sign of running as a service could behave differently | very low | builder |
| 7 | A command stopped in the first milliseconds, before its group is ready, says nothing of the program it would have run | low, harmless | builder |
| 8 | Carto is killed (`kill -9`): its jobs go on, as before, but they are no longer in the pane's group, so closing the pane's group does not end them | low | builder |
| 9 | No test covers a real end for memory: a test that fills memory could hit the terminal it runs in. It was seen working by hand, in groups with a limit of 50 to 150 MB | open gap | builder |
| 10 | `systemctl` is asked after every command of a second or more, and gives its answer late on a machine that is short of memory: the command's end is then reported up to 2 s later | low | builder |
