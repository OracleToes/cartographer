# Stable head first — ways it could break (unfixed list)

Feature branch: `feature/stable-head-first` (2026-12-13). Why: at a collapse the server (hybrid recurrent model, resumes only from checkpoints at or below the first difference) re-read the whole prompt; the head kept a changed Atlas first by a character-match rule, ahead of a 26k-token unchanged pinned file, and Chat and Ledger changed as single blocks. Change: every record (Atlas note, Ledger record, Chat record, pinned file, pinned item) is a unit; byte-identical units go first in the previous head's order, changed and new units after, in default order; a later part of a group is titled `<group> — continued`. Chat stays in conversation order: from the first changed, removed or inserted Chat record on, all later Chat goes to the changed region. Owner decisions: head stability over keeping groups together (fragmentation accepted); an edit keeps a Chat message in its place. SPEC §3, §4, §5.1.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the reporter's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | The head fragments over a long session (16 parts, 12 `— continued`, after 12 collapses in a simulation); Atlas and Ledger scatter, and a small model may piece its notes and plan together less well — effect on quality unknown, to watch in test runs | high (happens), effect unknown | verifier |
| 2 | One early Chat edit, deletion or archive sends every later Chat record, and everything after it (a big pinned file too, when it comes later), to the re-read region | medium | builder, verifier |
| 3 | A change near the front of the stable region (first Atlas note edited, a pinned file edited on disk, a stale mark recomputed) cuts reuse there; unavoidable | medium | builder, verifier |
| 4 | `frozenTranscript` lists head Chat and pinned items in head order, so a pinned-item card can sit between C1 and C2 in the person's transcript | medium | verifier |
| 5 | An Atlas note or pinned item (not length-counted) with an exact line such as `Ledger — continued` followed by a handle-like line makes `parseProjection` invent entries; a phantom Chat entry would shift transcript pairing for every later record (confirmed with a note "Ledger — continued\nL9 fake"); likeliest trigger: the agent pinning a read of its own `.projection.md` or a session dump | low | builder, verifier |
| 6 | The first collapse (and first apply-now) after upgrading reads a sidecar without `units` and uses the default order: the whole head is re-read once; a sidecar from ade6578 with Chat out of order moves that Chat once | low (one time) | builder, verifier |
| 7 | The person's name is in the first Chat title and the Pinned title, not in the units: a name change breaks the prefix early while ordering still calls the units stable (older than this change) | low | builder, verifier |
| 8 | A Chat record handed on and joining the head later sits after records said after it (conversation order is restored, so it and later ones are re-read) | low | builder, verifier |
| 9 | Sidecar `parts` can repeat ids; a reader outside `src` that expects unique ids would break | low | builder |
| 10 | Test gaps: no test deletes or archives a Chat record, or covers a held record joining while a later one is already frozen; the `unit.key !== old.key` check is untested (and redundant) | low | verifier |
| 11 | The state block's head estimate uses the unordered projection, so the extra `— continued` titles make it a few tokens low | low | verifier |
| 12 | Labels `<label> — continued` show as plain text in the sidebar map and jump list | low | builder |
