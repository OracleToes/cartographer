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
| 11 | The 1 s tree-scan cache: a file deleted or moved within a second of a same-argument `tree` call is still shown with its old handle (reading it then errors as retired) | medium | tools builder |
| 12 | Descendants of a deleted directory stay active until touched; `tree` retires only direct children of fully listed directories | medium | tools builder |
| 13 | A real file named like a handle (`F3`) read by name gets its own handle, and later a handle `F3` can shadow the name | low | tools builder |
| 14 | `activeChildren` uses an escaped LIKE query; directory names with `%` or `_` are untested | low | tools builder |
| 15 | Footers key pins by path, so a handle assignment is not a pin change — tested at the state-input level only, not through footer rendering | low | tools builder |
| 16 | Old-session safety rests on nothing reading `cartoTree` any more; tested through tool errors, not a reopen of a stored old session | low | tools builder |
| 17 | Display mirror (`handleMirror`) is empty after a reopen until a tree/read/state gather fills it, so views show paths meanwhile (task 2b replaces it) | medium until 2b | tools builder |
| 18 | The Tree/Context view mirror is never cleared on retire or wipe, so it can show a retired handle beside a recreated file; it misses other chats' handles and is empty after a restart (task 2b replaces it with table reads) | low–medium until 2b | tools verifier |
| 19 | The handle note is a separate text part after the file text (`hello` then `(F1)`); a model could read it as part of the file | low | tools verifier |
| 20 | Performance: `activeChildren` at the root loads every active row; one query per scanned directory per tree; one `handleOfPath` per pinned file per footer | low | tools verifier |
| 21 | Preview (`preview.ts`) still uses the old per-view numbering, so its handles differ from the table | certain, cosmetic (demo only) | tree-view verifier |
| 22 | A file deleted and recreated before any tree/Tree-view refresh or handle resolve keeps its old active handle (lazy retirement) | medium | tree-view builder |
| 23 | Another chat's new handles reach the Tree view on the next refresh, up to 1.5 s later | low–medium | tree-view builder |
| 24 | With a filter on, a hidden parent directory gets no handle, so the detail pane's `tree <parent>` hint falls back to a path | certain while filtering, cosmetic | tree-view verifier (2nd) |
| 25 | Coalesced Tree-view refreshes: a caller awaiting an earlier refresh waits for the final run | low, a few ms | tree-view verifier (2nd) |
| 26 | A newly unfolded row can render one frame without its handle (the fill after a key is async) | low, cosmetic | tree-view builder |
