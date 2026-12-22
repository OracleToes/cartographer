# What a failed run leaves: ways it could break (unfixed list)

Branch: `fix/failed-run` (2026-12-22). The reason a run failed stays in the transcript, and what the person sent
meanwhile is sent when the run has failed (SPEC §9). The code: `onRunEnd` in `src/runtime/carto-extension.ts`,
`releaseQueuedInputs` in `src/runtime/live-session.ts`, `failures` in `src/ui/app.ts`.

Items are for the breaking phase, which runs only when Momo asks. Likelihoods are the builder's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | The reason is kept in memory: after a restart of Carto or a collapse it is gone | certain, by design | builder |
| 2 | With the server off, a message sent behind a failing run fails as well, after its own retries (about 14 s) | certain, by design | builder |
| 3 | A model that wrote something before the error leaves two lines: `stopped: error` in its turn, and the reason | medium, harmless | builder |
| 4 | A run that fails without a new message of the person (a timed rest wakes it) shows its reason in the transcript only, and at the next redraw if it left no entry | low | builder |
| 5 | A long error is cut after 300 characters | medium, by design | builder |
