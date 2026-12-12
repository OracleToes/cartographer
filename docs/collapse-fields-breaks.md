# Collapse fields — ways it could break (unfixed list)

Feature branch: `feature/collapse-fields` (started 2026-12-12). Why: across five dice-roller runs the small model filled required tool fields every time but skipped prompt advice: it never marked finished records, never unpinned a 34 KB file, and skipped collapses it was asked for. Owner decisions: `collapse` takes required `next` (one Ledger record, `ledger:collapse-next`, updated in place), `keep` (exactly the agent's pins after the collapse; the person's pins stay) and `archive` (A/L/C archived at this collapse; no delete). Bad handles fail the call and change nothing. The prompt drops the sentences these replace and the collapse between build and use; the test tool goes in scratch.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the reporter's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | An automatic (overflow) collapse does not update the next record; it still names the step being built or one already done, and the prompt says to resume from the Ledger, so the agent may redo a finished step | medium | verifier |
| 2 | A small model passes `keep: []` by reflex and loses pins it still needs | medium | builder, verifier |
| 3 | The person's (or the agent's own) archive/delete mark on the next record survives the upsert, so the new next step is removed at the very collapse that writes it, with no warning | medium–low | verifier |
| 4 | `archive` overwrites the person's delete mark with the agent's archive mark (as `mark` already does), against §4.1; a list of finished records makes it more likely | medium–low | builder, verifier |
| 5 | A replay after a crash cannot resolve live X/R/S handles (`liveEphemera` is set only at a request boundary), so it fails validation after the first run already wrote Chat, marks, pins and next, and says "nothing was written"; the retry sends the person a second Chat message | low | builder, verifier |
| 6 | Restoring an old archived next record overwrites the current next step (fixed id); archiving it twice overwrites the first archive row | low | builder, verifier |
| 7 | A pinned file that was deleted or moved makes `keep` fail when listed; one retry, and leaving it out unpins it | low–medium | verifier |
| 8 | SPEC §4 (~414) says "exactly these are pinned by the agent"; a person-pinned item listed in `keep` stays the person's pin, and the replay case (#5) can write partially | low (wording) | verifier |
| 9 | Step 4 sends the tool to the scratch folder, which may not exist for a project | low | verifier |
| 10 | Without a collapse after each build, a long build-use-record stretch can reach the context warning before tidy | low | builder |
| 11 | Archive error text from `resolveKnown` says "leave the handle out to create a new record", which does not fit `archive` | low | builder |
| 12 | A `keep` path that is not a file gets an upper-cased name in the error (as `pin` does) | low | builder |
| 13 | Duplicates in `keep` (F handle and path) or `archive` pin twice or add two pending lines; harmless | low | builder, verifier |
| 14 | The person unpins between validation and write, and the planned write pins it again for the agent | low | builder |
| 15 | Untested: F handles and X/R/S items in `keep`, dropping agent ephemeral pins, person-pinned items in `keep`, `archive` refusing the next record, replay with the same call id, a person's mark on the next record, the removed pin sentence and step 4's "in the scratch folder" | low | builder, verifier |
