# Small-agent skills (lean-reading, proof-before-done): possible breaks (unfixed)

Found by the builder and two checkers; not fixed.

| # | Break | Likelihood | Source |
|---|-------|------------|--------|
| 1 | Carto bug, not the skill: a pinned read result (R) of a slice is re-read WHOLE at collapse (collapse.ts ~716-723; the entity never stores offset/limit), against SPEC §5.5's "the context holds the text the agent actually read". The skill warns around it; if the code is fixed, that skill line becomes wrong | high when a model pins a slice of a big file | builder, checker 1 |
| 2 | The `bash` tool description says not to use bash to read project files; the skill allows `rg -n`/`wc -l`. A literal model may refuse rg, or take it as licence for `cat`/`sed` | medium | checker 1 |
| 3 | Line ranges written in the Ledger/`next` go stale after edits above them | medium | builder |
| 4 | "~300 lines" is a proxy for tokens; a short file with long lines can still be large | low | builder |
| 5 | The descriptions overlap ordinary work; the model may read lean-reading before every `read` (~550 tokens each time, kept until the next collapse) | low–medium | builder |
| 6 | "Find the build and test commands" may lead to a guessed command, or a slow full suite run many times | low–medium | builder, checker 1 |
| 7 | `tail -n 40` can cut the early failure detail; the page does not point to the spilled full output | low | checker 2 |
| 8 | `bash -o pipefail -c '...'`: a test command with single quotes breaks the quoting; no bash installed fails the command (the page falls back on pass/fail counts) | low | builder |
| 9 | A silent `| tail` job makes each read wait the full `wait` (10 s default); several reads per run | low (by design) | builder |
| 10 | Screenshots cannot be pinned, so a screenshot read leaves at the next collapse | low | builder |
| 11 | Each page is ~420–440 words (~550–600 tokens), a little above the other skills | low | builder |
| 12 | The skills test checks names and descriptions only, not the body or the SPEC list | — | checker 1 |
