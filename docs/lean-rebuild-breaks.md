# Lean rebuild on a stalled collapse: possible breaks (unfixed)

When a generation rebuilt by an automatic collapse asks to collapse again without progress, Carto no longer stops at once. It collapses once more without the agent's pins (files, items and read slices; person pins and Brain records stay), archives the removed items, and tells the agent in a System Chat line what was removed and how large it was. Only a second stall in the same chain, or a stall with no agent pin to drop, stops and waits for the person, naming the largest items left. The lean writes share the collapse's SQLite transaction; lean rebuilds, stops and failed collapses are in `.brain/collapse-log.jsonl`. Found by the builder and two checks; not fixed.

| # | Break | Likelihood | Source |
|---|-------|------------|--------|
| 1 | A head that is large because of big Atlas, Ledger or Chat records (not pins) still stalls: the lean rebuild drops the small pins for nothing, then stops and names the records | medium | builder |
| 2 | On main, an agent item pinned in an earlier generation and left out of `keep` is deleted, not archived, against SPEC §3.1 ("swept to the archive at collapse"). The lean path archives; the `keep` path does not (pre-existing, separate fix) | medium | builder, checker |
| 3 | A person message that arrives in the first milliseconds of the stall review can lose the race: `submitInput` clears the chain flags only after its own Brain read, the review returns lean first, and the lean collapse carries the message into a generation already marked lean. One unwanted lean rebuild; a later stall in that chain stops. SPEC's "ends the chain at once" holds reliably only on the stop path | low | checker |
| 4 | A restored earlier-generation item carries a rebuilt call: a bash result has arguments `{}` (no command), a legacy pin without an entity becomes a `bash` call, reasoning becomes an unsigned thinking block for the active model (visible text for Anthropic); zero usage and the current model's api/provider, `unknown` api if the model is not in the catalog — a provider switched since may reject it | low–medium | builder, checker |
| 5 | One delete-marked agent pin makes the forecast and the Brain disagree on the count, so every removed pin shows "size unknown" and the delete-marked one is listed as removed (cosmetic) | low | checker |
| 6 | The forecast-failure fallback ("size unknown") has no test; an agent-pinned file missing on disk may also fall back | low | builder, checker |
| 7 | The chain state (`rebuiltAutomatically`, `rebuiltLean`, `collapseLean`) is in memory only; a restart starts the chain fresh | low | builder |
| 8 | A lean System Chat record stays in the Brain like other automatic-collapse records, so heads collect them until someone deletes them; stop and failed entries also use the 20-entry log cap | low | builder, checker |
| 9 | The TUI path (`serviceCollapseRequest`, now async, with its shutdown re-check) is driven by no test; a shutdown can still start between the re-check and `runCollapse` (also on main) | low–medium | builder, checker |
| 10 | "The Brain is as it was" after a failed collapse overstates: `refreshFreshness` stale marks and the non-lean automatic System Chat are still written before the transaction (as on main) | low | checker |
| 11 | If the Brain changes between the removed-pin read and the transaction, the stale-Brain check fails the whole collapse (logged, Brain unchanged); the agent then waits | low | builder |
| 12 | Older tooling matching the stop text: the first sentence differs after a lean rebuild, and the explanation is now several lines | low | builder |
| 13 | Archive ids from rebuilt payloads could in principle collide, and the upsert would overwrite | very low | checker |
| 14 | Existing flaky test: "bash: a call cut off by an abort leaves its output unread" failed once under load | low | builder |
