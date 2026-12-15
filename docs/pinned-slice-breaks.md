# Pinned read slice stays a slice: possible breaks (unfixed)

A pinned `read` result keeps its `offset`/`limit` and is re-read as that range at each collapse. Found by the builder and two checkers; not fixed.

| # | Break | Likelihood | Source |
|---|-------|------------|--------|
| 1 | Line drift: the slice is held by line numbers; lines added or removed above it make the same R show other code (by design; lean-reading says so) | high | builder |
| 2 | Sliced pins stored before this change have no slice fields and stay whole-file until pinned again | medium | builder |
| 3 | The stale check is mtime-only per path: an edit outside the slice still marks the pin stale | medium–low | builder, checker 1 |
| 4 | A file that shrank below the offset keeps the pin in the head as an error note until unpinned | low–medium | builder |
| 5 | The archive records `{callId, tool, path}` without the slice; a restore does not pin, so a later pin recaptures it from the call | low | checker 1 |
| 6 | `ContextWorkItem.payload` types carry no slice; a future pin path built from them would lose it | low | builder, checker 1 |
| 7 | Coercion uses the package `read` schema; if Carto's `read` gets its own schema, `readSliceOf` coerces with the wrong one | low | builder |
| 8 | Args that fail the schema are used raw (a string offset is dropped); such reads most likely failed anyway | low | builder, checker 2 |
| 9 | The re-read slice does not repeat Carto's `(F12)` handle note or stamps (as for unsliced pins on main) | low (cosmetic) | checker 1 |
| 10 | Person UI pin of an R whose read named the file by an F handle stores `path:"F12"`, which `resolveReadReference` does not resolve, so it reads as stale (pre-existing) | low | checker 1 |
| 11 | The `pin` tool description changed, so system/tool bytes change once (one prompt-cache miss) | low | builder |
| 12 | Suite wall time is near the 20 s budget under heavy load (16.7–20.0 s at load ~23; 13.2 s otherwise) | medium (under load) | builder, checker 2 |
| 13 | The negative-limit change has no test | low | builder |
