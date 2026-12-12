# Stable tree handles — ways it could break (unfixed list)

Feature branch: `feature/stable-tree-handles` (started 2026-12-11). Design (owner decisions): F/D handles are per project, assigned once when first discovered (agent `tree`, read/edit by path, the person's Tree view), retired when the path is found missing and never reused; a move is a delete plus a new file; old per-call handles start fresh.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the reporter's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | A second connection to `.brain/brain.sqlite` in the same process can deadlock for 5 s (node:sqlite is synchronous); the table deliberately shares the store's connection | low, real if someone adds one | table builder |
| 2 | `wipeProjectBrain` resets numbering: old handles in notes can point at different files | certain, probably intended | table builder |
| 3 | Retired rows grow without bound in a churning, non-ignored folder (build output) | low, small | table builder |
| 4 | Symlinked directories count as `dir` and dangling links as `file`; if the scanner classifies links differently, every scan retires and renumbers them | low | table builder |
| 5 | Case-insensitive filesystems: `A.ts` and `a.ts` get two handles | low | table builder |
| 6 | Retirement is lazy (on resolve, or for entries a scan should have shown); a deleted file keeps an active handle until then, and a per-entry stat on every tree call costs O(entries) | medium for task 2 | table builder |
| 7 | Cross-process uniqueness rests on `BEGIN IMMEDIATE` and the 5 s busy timeout; no multi-process test | unlikely | table builder |
| 8 | The table is bound to the store's one connection: a second `openBrain` on the same database in one process throws "database is locked" under concurrent writes; a `TreeHandles` cached past `store.close()` throws | low (only cli.ts opens it today) | table verifier |
| 9 | A store left open across `wipeProjectBrain` keeps writing to the deleted file silently | unlikely (the CLI closes first) | table verifier |
| 10 | `assign` doesn't check the path exists, so callers must only assign what they found; a caller that declares a symlinked directory as `file` gets it retired on the next lazy check | low | table verifier |
