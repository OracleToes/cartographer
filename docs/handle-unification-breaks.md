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
