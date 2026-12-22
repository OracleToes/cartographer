# What a failed run leaves: ways it could break (unfixed list)

Branch: `fix/failed-run` (2026-12-22). The reason a run failed stays in the transcript, and what the person sent
meanwhile is sent when the run has failed (SPEC §9). The code: `onRunEnd` in `src/runtime/carto-extension.ts`,
`releaseQueuedInputs` in `src/runtime/live-session.ts`, `failures` in `src/ui/app.ts`.

Items are for the breaking phase, which runs only when Momo asks. Likelihoods are the builder's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | The reason is kept in memory: after a restart of Carto or a collapse it is gone | certain, by design | builder |
| 2 | With the server off, a message sent behind a failing run fails as well, after its own retries (about 14 s) | certain, by design | builder |
| 3 | A model that wrote something before the error may leave two lines: `stopped: error` in its turn, and the reason. Not seen when a reply broke in the middle on all four attempts | low, harmless | builder, verifier |
| 4 | A run that fails without a new message of the person (a timed rest wakes it) shows its reason in the transcript only, and at the next redraw if it left no entry. The line driver prints nothing for it | low | builder |
| 5 | A long error is cut after 300 characters | medium, by design | builder |
| 6 | `^v` (hold) in the wait between two retries, with a second message queued, then `^v` again: the message stays queued and the screen says "working", until `^x`. Letting go started nothing, because the hold had ended the run. Older behaviour, fixed 2026-12-22: letting go sends it | low to medium with a server off, seen | verifier |
| 7 | After "Collapse stopped", a second message that was queued stays so until the next message. The screen says idle. Older behaviour | low, seen | verifier |
| 8 | No test draws the workspace: without the failure lines in `src/ui/app.ts` every test passes. Seen working by hand at 60 to 120 columns | open gap | verifier |
| 9 | The error of a context that overflowed is not cleaned of control codes: with a plain-text body that holds them, "Collapse stopped" and the collapse's own line break the frame. Older behaviour, seen on `main` too | very low | verifier |
| 10 | An emoji at the 300th character is cut in half, and of some rare control sequences the harmless rest is shown | very low | verifier |
| 11 | A pause that ended a run with nothing queued behind it: `^v` again says "the agent may work again", and nothing starts until the person writes or presses `^r` | medium, older behaviour | builder |
| 12 | Two `^v` that arrive in one read (a lagging ssh connection): the second looks for queued messages while the first is still ending the run, and finds a live run. The message stays queued until `^x` or the next message. Never seen with two separate presses, 0 to 300 ms apart | very low by hand | verifier |
| 13 | A timed rest that ends during a pause wakes the agent, and a request goes out while the screen says "paused". Older behaviour, seen on `main` too | low, seen | verifier |
| 14 | Line driver: `/pause` typed while a line is being answered is read only after the answer. Older behaviour | medium there | verifier |
