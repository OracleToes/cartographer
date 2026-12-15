# Sleep toggle: possible breaks (unfixed)

`sleep` is a per-project setting (`.brain/settings.json`, default on, stored only when off). Each generation snapshots it in its sidecar (`.brain/context/<generation>.projection.json`, key `sleep`); the tool, the system-prompt line and the nudge's "else sleep" follow the snapshot, so a toggle reaches the agent at the next collapse. A mixed round now ends the run only on calls whose result asked to terminate (`cartoTerminates` mark), not on tool names. Found by the builder and two checks; not fixed.

| # | Break | Likelihood | Source |
|---|-------|------------|--------|
| 1 | With sleep off the agent cannot stop itself: a model that keeps answering with no tool call loops (a state delta each time, the nudge once per run) until the person pauses or stops it, collapses by hand, the stall bound stops it, or a model error ends the run. Costs model calls while the person is away; a headless script waiting for the run to end waits for the person | high (by design) | builder |
| 2 | Atlas, Ledger, `next` and Chat text written in earlier generations ("then sleep") stays in the head after a toggle off; Carto removes only its own text | high in a project that ran with sleep on | checker |
| 3 | A toggle reaches the agent only at the next collapse; until then it can still call `sleep`. Only the header flag (and palette hint) tells the person | medium | builder |
| 4 | Any collapse, a manual one included, drops a pending timed rest with the old store; the agent does not wake from it | medium (stated in SPEC §10) | builder, checker |
| 5 | An unreadable sidecar on open, or during an apply-now re-freeze, reads as on and can bring sleep back in a generation that had it off; a re-freeze then also leaves a sidecar that disagrees with the store's system entries | low–medium | builder, checker |
| 6 | An older Carto that rewrites settings (e.g. toggling read-only) drops the `sleep` key, silently turning sleep back on | low | checker |
| 7 | A malformed `settings.json` now fails every collapse at its start (automatic ones included); open already failed on it. Nothing moves before the read | low | builder, checker |
| 8 | The `collapse` tool's head-limit check uses the beside-head cost from the last request; a toggle between that request and a `collapse` call uses the old forecast | low | checker |
| 9 | The forecast's tool-list correction is an estimate on a stand-in message, not on the real system entries; off by a few tokens | low | builder |
| 10 | The person's name is read at every open and appears in the prompt and tool descriptions; a name change between restarts changes them mid-generation (pre-existing) | low | builder |
| 11 | A round committed by an older build and finished after an upgrade has no `cartoTerminates` marks: a valid `sleep`/`collapse` beside another call goes on once instead of ending | very low | builder, checker |
| 12 | A crash between a result's commit and its mark is covered by pi running `afterTool` before the commit; a non-safe replay gets an interrupted result with no mark, which pi's own rule also does not count. A valid `sleep` whose result returns during an abort gets no mark (run ends anyway) | very low | builder, checker |
| 13 | The `cartoTerminates` key stays in stored result details and in archive/restore copies; never sent to the model, a few tokens in estimates | low (harmless) | builder, checker |
| 14 | No test covers a round where every call terminates (e.g. `sleep` + `collapse`); it is left to pi's every-call rule as before | low | checker |
| 15 | A legacy timed rest that wakes in a sleep-off generation works and admits a block with no sleep in it; a rest whose task predates `createSleepTask` stays installed as on main | low | builder |
