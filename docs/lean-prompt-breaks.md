# Lean prompt — ways it could break (unfixed list)

Feature branch: `feature/lean-prompt` (started 2026-12-12). Owner decisions: the system prompt is a short agreed text (6413 → about 1700 characters) with a six-step loop (look, plan and collapse, build and collapse, use it, record, tidy and collapse); the long handle explanation and the question/statement/assertion nuance are dropped on purpose; tool descriptions lose advice on when, why and how fast to work, and keep facts and rules.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the reporter's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | A small model reads `<carto-frozen-context>`, placed in front of the first user message, as a new request from the person: the sentence saying it is the Brain projection was cut | medium | verifier |
| 2 | A model acts on an older `<carto-state>` block or delta (old mode, old `[COLLAPSE NEEDED]`): nothing now says the newest one is current | medium | verifier |
| 3 | A small model reads the `C3 [person]` stamp or the `⟂ N lines` count as part of the text; only the generic "lines Carto adds are not part of the text" covers them | medium | builder |
| 4 | The loop asks for about two collapses per plan step; each needs a `message`, so the person gets many chat lines and each costs a full prefill. The stall bound does not trigger, because any step counts as progress | medium, owner's choice | builder, verifier |
| 5 | SPEC §2.1 (Atlas leaf graph) and §2.2 (Ledger "record judgment" habits) describe habits the prompt no longer teaches | medium | verifier |
| 6 | `bash` or `proc` writes into `.brain`: the file tools wall it off, but the prompt no longer says to leave it alone | low | verifier |
| 7 | The agent no longer learns that it sees outside changes only when it reads a file or a stale notice | low–medium | builder, verifier |
| 8 | The agent chats on quiet turns: "No call is needed on quiet working turns" was cut from `chat` | low | verifier |
| 9 | Without "keep it light", Ledger records grow bulky | low | builder |
| 10 | The footer's `your output:` X handles are no longer explained | low | verifier |
| 11 | Some advice stays in descriptions (`collapse`: "Update Atlas/Ledger before calling"; `bash`: "keep calls short", "check state before retrying"; `read`: offset/limit), so the cut is not fully consistent | low, harmless | builder, verifier |
| 12 | `test/04-auto-collapse.test.mjs` windows are sized to the prompt; the configured-10% test starts only about 11–19% full, so the next prompt cut may flip it, and nothing asserts the fill stays under 75% | low | builder, verifier |
| 13 | Tool description text has no exact-text test, so a later grammar slip from a cut goes unnoticed | very low | fix verifier |
| 14 | SPEC lines 9, 27 and 885–891 ("small, atomic steps"; "what keeps changes small is the prompt") lean on the old wording | low | verifier |
