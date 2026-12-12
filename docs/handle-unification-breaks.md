# Handle unification — ways it could break (unfixed list)

Feature branch: `feature/handle-unification` (started 2026-12-11). Owner decisions: the person's message is its Chat record, `C` everywhere, stamped on at admission; `X`/`R`/`S` handles stable and stamped on; the agent removes ephemera by collapsing, not `mark`; SPEC §5.4's prefix table trimmed to what is real.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the reporter's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | The stamp is written once, so after the person changes their name old stamps say `[old]` while the head says `[new]` (the C number still matches) | medium, by design | person-C verifier |
| 2 | An unstamped old multi-part message whose first part looks exactly like a stamp is read as a stamp | low | person-C verifier |
| 3 | An old pinned `personMessage` (from the U era) still renders in the head as `X` and can't be re-pinned | low | person-C verifier |
| 4 | If the person's Chat record is gone at admission, or the Brain can't be read, the message goes in unstamped and silently has no handle | low | person-C builder |
| 5 | The `app.ts` transcript wiring (stamped C, else bound C, else none) has no unit test; only the renderers are covered | ~20% | person-C builder |
| 6 | A stamp goes stale if its Chat record is deleted mid-generation (the entry is never re-rendered) | by design | person-C builder |
| 7 | The streaming card in the TUI numbers from the visible items, so with the newest item omitted it can show a number already taken (preview label only) | low | stable-handles verifier |
| 8 | `readGenerationHandleTotals` skips entries before the newest head row while live numbering counts all; a future mid-generation head reset could let a number be reused | low | stable-handles verifier |
| 9 | A pin without a `handle` (pre-change data, re-pinned by the person) is re-lettered from the Brain counters and could collide with a live X | low, old data | stable-handles verifier |
| 10 | An old live generation reopened under the new code re-derives handles from call order, so numbers told under the positional scheme may change once | low, at upgrade | stable-handles verifier |
| 11 | Per-result log scan: in-memory, rebuilt from scratch after a reopen; adds ~7% at round 300 of a long generation (the per-round growth itself is older) | medium, small | stable-handles builder/verifier |
| 12 | Collapse assumes Brain X/R/S counters are unchanged mid-generation; a future writer bumping them would break never-reused | unlikely | stable-handles builder |
| 13 | An omitted result leaves pi-durable's stand-in ("Tool result unavailable…") with no handle; its call stays and an earlier footer still reads `X3 call bash → S1` (S1 is in `gone items`) | likely when omitting a result alone, wording only | stable-handles verifier (2nd) |
| 14 | A restored call without its result gets the same unstamped stand-in, while its reserved handle stays live and an attention line says `bash failed (S4)` | low | stable-handles verifier (2nd) |
| 15 | `restart_limit` results stay unstamped (pi-durable stops hooks there); untested | low | stable-handles builder |
| 16 | The footer baseline now advances in afterTool; a footer hook replayed after a crash before commit would already have advanced it | unlikely | stable-handles builder |
| 17 | A pin added after a collapse shows as a bare path in a re-frozen head while the views show its F; the next collapse adds `F# ` and rewrites the cached prefix from the files part once | ~50% for such pins, one-time cost | pinned-F verifier |
| 18 | A stale pin is a bare path in the head but labelled with its F in the state block and Context view | ~40%, small | pinned-F verifier |
| 19 | `rewriteHeadSnapshot` recovers pin handles by parsing the head text; a pinned file whose text has an `F\d+ path · pinned by` line first, or a path containing " · pinned by ", could mislead it | ~2% | pinned-F verifier |
| 20 | The after-collapse token estimate projects without file handles (~2 tokens per pin short) | certain, negligible | pinned-F builder |
| 21 | A collapse assigns F handles before it commits; a failed collapse leaves unused handles | ~3%, harmless | pinned-F verifier |
