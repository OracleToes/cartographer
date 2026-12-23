# A failed llama-swap model is unloaded — ways it could break (unfixed list)

Feature branch: `feature/llama-swap-crash-unload` (2026-12-21). Why: Momo runs `Swift-Qwen4-35B-A3B-JB-IQ4_XS` on the JetBrains Strata fork behind llama-swap. Its engine dies often. Carto recovered from a crashed llama.cpp model, but not from a crashed fork model.

## What was found (read from the logs and the fork's source, 2026-12-21)

- A llama.cpp server ends its process when it crashes. llama-swap starts a new process on the next request and holds that request until the server is ready. pi's retry therefore reaches a new server.
- The fork's server (`runtime/server/strata_server.py`) stays up when its engine process (`strata --serve`) dies. llama-swap sees a healthy process and does nothing. The fork starts the engine again itself. Meanwhile it answers:
  - `503 the engine stopped unexpectedly …; the next request restarts it` to the request that was running (or it cuts the stream, which pi reports as `Stream ended without finish_reason`);
  - `503 the engine is starting (a minute or two); try again shortly` to a request that arrives during the start;
  - `503 The engine stopped 3 times in 10 minutes, so it is not started again for now` after three deaths in ten minutes (`CRASH_LOOP_MAX`, `FATAL_GPU_MAX`), for the rest of the ten minutes.
- pi-durable's default retry policy is 3 retries after 2, 4 and 8 seconds: 14 seconds in total. The last two answers above outlast that. The run then fails.
- The kernel log of the same hours has NVIDIA Xid lines at the times of the engine deaths (00:03, 00:05, 00:06, 00:26, 00:39, 00:42 on 2026-12-21), and the fork logged `the engine's logits became non-finite before the first token (#879)`. This is the same class of GPU fault as in `docs/glimmer-investigation-summary.md`. This feature contains the fault; it does not remove it.

## What is true now (SPEC §11.1)

- `src/runtime/backend-recovery.ts`: `withBackendRecovery(models)` wraps the registry's `stream` and `streamSimple`. When a request to a `llama-swap` model ends in a server failure (`backendFailed`), Carto sends `POST <endpoint without /v1>/api/models/unload/<model>`. Every later llama-swap request of that session waits for an unload that is still under way (at most 15 s), then goes out. llama-swap loads the model again in a new process.
- `backendFailed` is true for an error that pi would retry (`isRetryableAssistantError`), except a context overflow and except an answer that says to wait (429, rate limit, "is starting", "try again shortly / in a moment", "in use by another program").
- `src/runtime/live-session.ts`: the wrapper sits under the stream gate, one per session.
- Carto does not retry by itself. The number of retries and the delays are pi-durable's.

## What each test catches (`test/backend-recovery.test.mjs`, loaded by `test/fast-suite.mjs`)

- "a failure of the server is told from an overflow, a wait answer, an abort and an answer": an unload for a "starting" answer, a 429, an overflow, a 400, an abort or a good answer; no unload for a dead engine, a cut stream, a dropped connection or the crash-loop refusal. Broken on purpose (the wait-answer check removed): the test failed.
- "the unload address is llama-swap's, beside the /v1 endpoint": the address built from the model's endpoint.
- "after a server failure the model is unloaded, and the next request waits for the unload": no unload sent; the retry sent before the unload answered. Broken on purpose (the wait removed): the test failed.
- "no unload for an answer, an overflow, a model of another provider, and a failed unload does not stop the next request": another provider's request changed; a failed unload blocking the next request.

No test talks to a real llama-swap. The check against the running one has not been made: it would unload the model Momo is working with.

## Second part, 2026-12-21 (`feature/llama-swap-stream-error-retry`)

The first part did not help in Momo's use. Read from llama-swap's log of that morning: six stream cuts, one engine death, and no unload. Replayed through the installed Carto with a fake server:

- When the engine dies before the answer starts, the fork answers HTTP 503. pi reports `503: {...}`, retries, and Carto unloads. This worked.
- When the engine dies while the answer streams (the usual case), the fork writes `data: {"error": {"type": "server_error", "message": "the engine stopped unexpectedly (...); the next request restarts it"}}` into the stream. pi reports the message text alone. Nothing in it matches pi's list of retryable errors, so pi ended the run, and `backendFailed` (which asked pi's list) said no: no retry and no unload.

What is true now:
- `backendFailed` is also true for a text that says the engine is gone (`ENGINE_DOWN_PATTERN`: the engine stopped / ended / exited / restarted / is unavailable / is not running / did not answer / could not be started / is not started again; "GPU reported a fatal error"; "non-finite"; "server failed while answering").
- `markServerFailure(message)` puts `llama-swap server error: ` before such a text when pi would not retry it. `src/runtime/carto-extension.ts` calls it first in `afterResponse`, the hook pi-durable runs before it classifies the message. pi then retries it like a 5xx.

What each new test catches:
- "an engine death reported inside a stream is a server failure, and is marked so pi retries it": the words not recognised; the mark missing, put on another provider's message, or put on an overflow or an ordinary error.
- "an engine death in the middle of a stream is unloaded and retried, and the run goes on" (a session in the test's own process, over real HTTP, against a fake llama-swap whose first answer breaks off with the fork's error object): no retry, no unload, or the retry before the unload. Broken on purpose (the hook call removed): the test failed.

More ways it could break (unfixed):

11. **The words change.** Likely over time. The engine-death texts are the fork's own (`runtime/server/serve/server.py`, `engines.py`). A new release that words them differently is not recognised when it reports inside a stream; the 503 path does not depend on the words.
12. **Another server's stream error.** Possible. A llama.cpp server that writes an error object into a stream without ending its process is not recognised unless pi already retries its text.
13. **The mark changes the stored error text.** Certain, by design. The conversation shows `llama-swap server error: ` before the server's words.

## Ways it could break (unfixed)

1. **A fresh fork server may answer "starting" before its engine is ready.** Likely unknown. After the unload, llama-swap waits for `/health`. The fork answers `/health` with 200 as soon as its HTTP server is up. If the engine is still loading then, requests get `503 … is starting`, Carto does not unload for that (by design), and the remaining retries (4 s, 8 s) may run out. The first load of the day goes the same way and works for Momo, which suggests the engine is ready first; this was not read to the end in the fork's source.
2. **llama-swap's unload may answer before the old process is gone.** Unlikely to matter. The next request then reaches llama-swap while it stops the process; llama-swap serializes swaps, so the request should wait. Not verified on this version (`/usr/bin/llama-swap`; the route `POST /api/models/unload/{model...}` is in its binary).
3. **The unload takes longer than 15 seconds.** Unlikely. The retry then goes out while the old server is still stopping, and may fail once more. That failure asks for another unload.
4. **The error is the model's own, not the server's, but looks like one.** Possible. Any 5xx text or "internal error" from a llama-swap model counts. A server that answers 500 for one bad request (a template error, a grammar error) is unloaded and loaded again each time: a minute or two lost per retry, no data lost. pi stops after 3 retries.
5. **Nothing tells the person.** Certain. Carto shows no line for the unload or for pi's retries. The person sees a long pause while the model loads again. `withBackendRecovery` has an `onUnload` callback that nothing uses yet.
6. **A second session on the same model.** Possible when two Carto sessions (or another client) share the model: the unload ends the other session's running request. That request fails with a dropped connection, which is itself a server failure, so the other session unloads once more. With two sessions that both fail, the model can be loaded twice in a row; it does not loop without a new failure.
7. **The reload does not help.** Likely with a hardware fault. If the new process dies again, each retry costs a full model load, and after 3 retries the run fails as before. The fork's own counter of deaths starts at zero in the new process, so its "not started again for now" refusal no longer protects the card from a tight crash loop; pi's limit of 3 retries is what bounds it.
8. **A `length` stop after non-finite logits is not a failure.** Certain. When the fork's logits go non-finite after some tokens, it ends the answer as `length` and drops its own cache. Carto sees an answer, not an error, and does not unload. Carto's existing rule for a `length` stop with room left asks for a collapse.
9. **A bare llama-server with no llama-swap.** Harmless. The unload address answers 404, which is ignored.
10. **The older timing test `bash: a call cut off by an abort…` (`test/jobs.test.mjs`).** It failed in 3 of 7 suite runs while the new test file ran as its own worker, and in 0 of 3 runs without the change. The machine's load average was 17 at the time. The new test now loads in the grouped worker (no extra process): 5 of 5 runs passed. The bash test aborts after 100 ms and is sensitive to load; it is not fixed.
