# Head limit below the warning: possible breaks (unfixed)

The agent's `collapse` is refused when the new head would start above max(20, warning − 10)% of the window; the state shows `[COLLAPSE WOULD NOT HELP]` with the largest removable pins instead of `[COLLAPSE NEEDED]` when a collapse cannot get under that limit. Found by the builder and two checkers; not fixed.

| # | Break | Likelihood | Source |
|---|-------|------------|--------|
| 1 | At the default 75% warning the limit drops from 75% to 65%; agents that collapsed with big pins before are now refused | medium | builder |
| 2 | The escape fires more often with a low warning on a small window; then the limit does nothing, `[COLLAPSE NEEDED]` stays and the loop can come back | medium (small windows) | builder |
| 3 | The escape is all-or-nothing: when person pins plus overhead exceed the limit (~78.6k at 131k/70%), the agent's own big pins also pass unchecked | low | checker 1 |
| 4 | The state forecast omits this call's `next` record and message and archive restores; the tool counts them. In a ~0.2–0.8-point band the state says `[COLLAPSE NEEDED]` and the tool refuses (one extra round) | low | builder, checker 1 |
| 5 | The advice line carries `~N tokens`; every edit of a pinned file re-shows it in the next footer | high (low impact) | builder, checker 1 |
| 6 | After a refusal the agent may unpin, read again, and pin again; nothing counts these attempts | low–medium | builder |
| 7 | A pinned file with no F handle shows as a long absolute path in the state line and the refusal | low–medium | builder |
| 8 | The advice names only pins; when Atlas/Ledger fill the head it says only "archive records" | low | builder |
| 9 | The tag rounds the forecast up and `after collapse:` rounds down, so they can differ by 1 point | low (cosmetic) | checker 2 |
| 10 | With a warning of 21–29 the tag says "N points under the warning" but the refusal says "the lowest limit" | very low (cosmetic) | checker 2 |
| 11 | The advice offers C records for `archive`, but person-pinned Chat cannot be archived (one retry) | very low | checker 2 |
| 12 | Start-of-generation fills now read 3–4k higher (tools counted); more first blocks show `[COLLAPSE WOULD NOT HELP]` | low–medium | builder |
| 13 | The tool estimate counts only Carto's own tool declarations; tools pi-durable adds itself are not counted, and if pi-durable stops carrying `toolsAdded` footers lose the tools | low | builder |
| 14 | A leftover `collapseHeadLimitPercent` key is ignored without a message | low | builder |
| 15 | Old footer snapshots lack `blocked`; the first footer after an upgrade re-shows the advice once | low | builder |
| 16 | Test gaps: no test catches a stand-in system message double-counting tools at turn-start footers or later blocks (a mutation passed all tests); no end-to-end live-session test with a configured warning | — | checker 2, builder |
