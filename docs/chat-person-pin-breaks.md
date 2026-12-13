# Person pins on Chat — ways it could break (unfixed list)

Feature branch: `feature/chat-person-pin` (2026-12-13). Owner's request: "allow the user to pin chat entries, which prevent the agent from marking them for archive". Built: only the person pins or unpins a live Chat record (`p` in the Context view and transcript); the agent cannot archive or delete it (`mark`, `collapse`'s `archive` list, a Brain-level guard); pinning withdraws a pending agent mark; the person's own marks still work; an archived pinned record carries the pin, and a restore returns it unpinned. The pin is never in the head (head byte stability, owner principle): the agent learns of it from the state, `P C2 · placed by <person> · you cannot archive or delete it`, and from the tool error. SPEC §3.2, §5.4, tool table, the person's controls.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the reporter's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | A small model ignores the state clause and lists a pinned `C` in `collapse`'s `archive`: the whole collapse fails ("Nothing was written"); near the context limit the lost round can push it into a forced collapse | medium | verifier, builder |
| 2 | The person pins between `collapse`'s archive check and its writes (`tools.ts` ~887): the Brain guard throws partway, after the Chat message and earlier archive marks may already be written | low–medium | builder, verifiers |
| 3 | Same race on `mark`: the Brain guard refuses with a generic message that names no handle | low | builder |
| 4 | The person pins a line's `X` (no Chat record), then the line gains a record: the row switches to the record's pin and the old `X` pin stays orphaned | low–medium | verifier |
| 5 | A `chat` call item pinned as an ephemeral pin before this change stays pinned; its row now shows the record's pin, so the person cannot unpin it there, and its words go twice into the next head | low | builder, verifier |
| 6 | Just after a `chat` call finishes, the Context view binds the row to the record before the transcript rebuilds; `a`/`d` on the still-unbound transcript block reach a call target the Context view no longer has | low | verifier |
| 7 | A person's line whose ephemeral item was swept: `p` calls `toggleEphemeralPin` on a missing item (handling not traced) | low | verifier |
| 8 | Head Chat rows in the Context view show the live pin badge, though the head bytes never carry it; the person may think the model sees the pin in the head | low | builder |
| 9 | Quick pin then unpin: the agent's withdrawn mark does not come back (by design, may surprise) | low | builder |
| 10 | The first footer after upgrading reports `pin changed: C… · you cannot archive or delete it` once per existing Chat pin (old snapshot has no `chat` flag) | low (harmless) | builder, verifier |
| 11 | A person row pinned from the Context view shows `P` without the "applies at next collapse" note | low (cosmetic) | builder |
| 12 | `onPinRefused` / the `"transcript"` refusal routing in `app.ts` and the `chat.pin` handler wiring have no test (`toggleChatPin` is tested alone) | low | builder, verifiers |
| 13 | Test gaps: no test that ephemeral/file pin lines lack the clause, that an unchanged Chat pin gives no footer line, that a Chat-bound person row routes `p` to the record, or the clause on `pin changed:` | low | verifier |
| 14 | `unboundChat` and the binding rely on the target being `tool-work` and the record id being `chat:<callId>`; a change to either silently drops the guard | low | builder |
| 15 | Old Brain documents and archive items without `pinned` read as unpinned (correct, untested) | low | builder |
| 16 | `state-block.ts` ~180-185: the "Who placed a pin or a mark…" doc comment is orphaned above the wrong export | low (cosmetic) | verifier |
