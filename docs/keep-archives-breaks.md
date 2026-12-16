# Unpinned items reach the archive: possible breaks (unfixed)

Removing a pin no longer deletes an item pinned in an earlier generation. `ephemeral.unpin` moves it to the Brain's `releasedEphemera` list; it stays where the model reads it (frozen head or body, kept across apply-now rebuilds) until the next collapse, which archives it once (from the store with its own messages, or rebuilt from the pin by `archivedPinOf`) in the collapse's transaction. A delete mark wins. The person's archive-now / delete-now / pin toggle decisions moved from app.ts into `applyEphemeralActionNow` and `togglePersonEphemeralPin`. Found by the builder and two checks; not fixed.

| # | Break | Likelihood | Source |
|---|-------|------------|--------|
| 1 | SPEC §3.3 grace (as on main): an item archived during or between collapses is deleted at the next collapse unless pinned, restored or a Chat record. So an item the person archives *now* lives shorter than one simply unpinned and swept; "can be restored like any other" holds only until that collapse | medium (by spec, may surprise) | builder, checker |
| 2 | Regression from the move: delete-now from the live body returns "no longer in the live context" for rows `readGenerationEphemera` does not list (`chat` calls, whitespace-only thinking/text, empty tool results); before, `applyOmitNow` took any id. Not confirmed that the UI offers these rows | low | checker |
| 3 | As on main: an apply-now projects every pinned `brain.ephemera` item into the head, so an item pinned this generation is read twice (head and body); after a later unpin it stays in the head as released | medium (pin + apply-now in one generation) | checker |
| 4 | A pinned tool *result*'s bash command is not stored, so its rebuilt restore shows a bash call with `{}` arguments; a `toolCall` pin from before the entity field defaults to `bash` | low | builder, checker |
| 5 | Rebuilt payloads carry the model active at collapse/archive time and zero usage; thinking from another model is dropped by pi-ai on send, so a reasoning item restored after a model switch comes back empty; `api: "unknown"` if the model is not in the catalog | low | builder, checker |
| 6 | Restoring a pinned result whose text already starts with a result stamp may show two stamps (unchecked) | medium-low | builder |
| 7 | A sidecar without `ephemeralItems` (frozen before that field) still loses released items from the head at an apply-now; they are still archived at the collapse | low | builder, checker |
| 8 | Recorded person messages are matched by exact text (multiset, shared with the store sweep): a pin whose text differs from its Chat record is archived too; a restored/skill message with the same words as a Chat record is not | low | builder, checker |
| 9 | Released items keep their full text in the Brain until the collapse (an unpin does not free space or remove secrets at once, §3.4) | low | builder |
| 10 | `inStore` depends on stable store ids; a re-id would archive an item twice under different ids | low | builder |
| 11 | A future write path that edits `ephemera` directly or uses `drop: true` by mistake skips the archive | medium-low | builder |
| 12 | The app.ts glue (which source it passes, `frozenItemsOf`, the live candidate lookup, status lines) is untested; two new status lines on the head path ("archived the item now", "deleted the item now") | low | builder, checker |
| 13 | `openBrain` checks only that `releasedEphemera` is an array, not its entries; an older Carto would silently drop the list | low | checker |
