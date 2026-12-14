# Collapse head limit: possible breaks (unfixed)

The agent's `collapse` is refused when the new head would start above `collapseHeadLimitPercent` (default 75%) of the window. Found by the builder and the verifier; not fixed.

| # | Break | Likelihood | Source |
|---|-------|------------|--------|
| 1 | The agent will not let go of records it values and calls `collapse` again and again; each refusal costs a round and nothing stops the loop (the person's collapse still works) | medium | builder |
| 2 | Small windows (8–16k): system, tools and state take ~4.8k, so a head over ~1.2k is refused at 8k; the agent is pushed to archive useful Atlas notes or drop pins | medium (small windows), low (32k+) | verifier |
| 3 | The tool uses "system + tools + state" from the last state render, not one recomputed at the call | medium | builder |
| 4 | The state line forecasts without the archive, the tool with it: archived records the person marked for restore count toward the limit only, so "after collapse ~70%" can still be refused | low | verifier |
| 5 | The forecast runs ~2% low: it skips `refreshFreshness` ("[stale: …]" suffix on drifted Atlas notes) and F handles; a collapse just under the limit can freeze a head just over it | low | verifier |
| 6 | The forecast does not count the person's queued messages, so it can be slightly off near the limit | low–medium | builder |
| 7 | Every state block and footer now runs the forecast, re-reading pinned `read`-result files without the stat cache and parsing `.brain/settings.json` per item | low | builder, verifier |
| 8 | A file pinned without an F handle shows as a long absolute path in the refusal list | low–medium | builder |
| 9 | The escape is all-or-nothing: with the floor at 74% and the limit at 75%, the agent must remove almost everything else | low | builder |
| 10 | Values below 10 are clamped to 10 without a warning | low | builder |
| 11 | A refused call does not record the agent's collapse message, so the person does not see it until a later call succeeds | low | builder |
| 12 | Test gaps: no end-to-end test of a configured limit (e.g. 60); no test of the after-collapse line change; no test that a successful agent collapse writes the same head bytes as main (checked once by a probe); no auto-path test | — | verifier |
