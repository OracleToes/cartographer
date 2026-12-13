# Plain-text nudge, final answers only and kept — ways it could break (unfixed list)

Feature branch: `feature/nudge-final-only` (2026-12-13). Why: in `~/Projects/advguild` at 08:24 a nudge fired on a line of narration before a `bash` call, was appended to one request and dropped from the next; the server (hybrid recurrent model, resumes only from checkpoints) re-read 10,461 of 49,373 tokens. Change: the nudge fires only for a reply with plain text and no tool call, once per run, and it is kept inside the continuation `onYield` sends, so every request in a generation extends the one before. SPEC §3, §5.3, §5.7.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the reporter's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | A restart in the middle of a run resets `textNudgeGiven`, `chatCalledThisRun` and `plainTextPending` (memory only): a second nudge in the same run, or a nudge after `chat` was called; unlike before, the wrong nudge is now stored for good | medium-low | builder, verifier |
| 2 | Kept nudges add up until the next collapse, at most one per run, a few dozen tokens each, and old nudges stay visible to the model | medium | builder |
| 3 | `lastStateBlock` is saved before the nudge is added, so `/copy-session` ("last sent to model") and the collapse log show the state text without the nudge line that was sent | low (cosmetic) | verifier |
| 4 | The stored nudge holds the person's name at the time; a later name change leaves old nudges with the old name | low | builder, verifier |
| 5 | If pi-durable replays `onYield` after a crash between the hook and the commit, the flags may be spent and the replayed continuation may lack the nudge or differ from the first attempt | low | builder |
| 6 | The model reads state text and nudge as one user message, not two; its reaction to the nudge may change a little | low | builder |
| 7 | `carriesPlainTextNudge` matches the exact nudge text; changing the wording in only one place silently drops the Context view label | low | builder |
| 8 | A text-only reply cut off at its length limit (not the recoverable case) is still nudged, though it was not a final answer | low | builder, verifier |
| 9 | A continuation dropped because the person's message is already in the inbox spends the flag without delivering the nudge (harmless: the person has spoken) | low | verifier |
| 10 | The byte-extension tests compare pi message objects, not the serialized wire bytes; a serializer change would not be caught | low | verifier |
| 11 | `CartoExtensionOptions.now` (`carto-extension.ts:196`) is now unused | low (dead code) | verifier |
