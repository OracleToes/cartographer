# Exited jobs leave at a collapse — ways it could break (unfixed list)

Feature branch: `feature/exited-jobs-collapse` (2026-12-14). Why: `proc` jobs live in host memory and an exited one stayed until `proc stop`; in a long VoidRoids session 192 jobs had piled up, 191 exited, listed in every state block and cleaned by hand in the jobs view. `bash` keeps its 10 s limit (owner: a synchronous call that runs longer stalls the agent), so one-shot builds and tests still run as jobs. Rule (owner decisions): running jobs survive every collapse; at every collapse (agent, person, automatic, headless) an exited job whose output the agent has read leaves with its output; an exited job with unread output is spared once and leaves at the following collapse, read or not; a `J` in the agent's `collapse` `keep` skips one sweep; a missing `J` fails the collapse and the error lists the jobs. Only the agent's `read`, `start` and `send` count as reading. SPEC §4 step 6, §5.3, tool rows.

Open, not built: a `proc` command that finishes during its start wait could return its output like `bash` and keep no job (proposed; owner has not decided).

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the reporter's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | Nothing tells the agent a spared job leaves at the next collapse; the state shows only `exited · N unread`, so an agent that puts off reading loses the output | medium | verifiers |
| 2 | The agent writes `next` as "read J5's results" without putting J5 in `keep`; after the second collapse `proc read J5` fails | medium | verifier |
| 3 | A job exits during the collapse, after the sweep, and stays up to two more collapses; the agent may see a fresh `exited` line just after a collapse | medium (by design) | builder |
| 4 | One late byte (a trailing partial line or a flush at close) after the agent's last read keeps a job unread, so it stays one more collapse than the agent expects | medium | builder |
| 5 | The person is reading an exited job in the jobs view when a collapse removes it; the selection jumps with no status line saying jobs were swept | medium-low | builder, verifier |
| 6 | A job that keeps running with unread output is never spared; its grace starts only when it exits | medium | builder |
| 7 | `tools.ts:830` "(one with unread output, at the next)" can be read as applying to a listed `J` | low | verifier |
| 8 | The person's typing and signals in the jobs view count as unread for the agent, so typing into a job buys it one more collapse | low | verifier |
| 9 | `keep` on an unread job not yet spared does not use up its grace: kept, then spared, then removed (two collapses after the keep) | low | builder, verifier |
| 10 | The person's collapse can pick up a pending agent `keep` list; if `collapse()` throws, `collapseKeepJobs` can linger on that session (one sweep only) | low | builder, verifiers |
| 11 | A project file literally named `J1` can no longer be kept by its bare name (`./J1` works); `J01` is accepted as job syntax | low | builder, verifier |
| 12 | The missing-`J` error lists exited jobs under "Active jobs" (`proc`'s existing wording) | low | builder |
| 13 | `child.on("error")` marks a job exited; if that fires for a live process, the sweep drops its handle and the process can no longer be stopped | low (existing) | verifier |
| 14 | A failed collapse does not sweep; no test covers that, the stall refusal clearing `keep`, or headless specifically | low | verifier |
| 15 | `unreadExitedJob` in the tests assumes no output arrives before `startJob(waitMs: 0)` reads; a very fast spawn could make it fail | low (test flake) | verifier |
| 16 | SPEC `collapse` row says `keep` is what the agent has pinned and in the same sentence that a `J` keeps a job (not a pin) | low (wording) | verifier |
