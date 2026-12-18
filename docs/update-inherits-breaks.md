# An update keeps what it leaves out — ways it could break (unfixed list)

Feature branch: `feature/update-inherits` (2026-12-18). Why: in the VoidRoids run (Qwen4 35B, 5 days) a `ledger` update without `kind` was refused twice, every small change to a record meant typing the whole text again, an `atlas` update that left `links` out cleared them (live nodes lost their links), and a `collapse` that named the next-step record in `archive` was refused three times, each time costing the whole call again.

What is true now (SPEC §7):
- `atlas`: a new node needs `title` and `text`. With `handle`, title, text, links and attachments that the call leaves out stay as they are. `links` or `attachments`, when given, is the complete new set; `[]` clears it.
- `ledger`: a new record needs `kind` and `text` and is open unless `status` is given. With `handle`, kind, text, status and answer that the call leaves out stay as they are. `answer` with no `status` makes the record answered.
- `append` (both tools, only with `handle`): one line added after the existing text. `text` and `append` together are an error, and so is `append` without `handle`.
- A missing field of a new record is refused by the tool, by name ("A new Ledger record needs `kind`…"), not by the schema.
- `collapse`: the next-step record named in `archive` is left out and the collapse goes ahead. The other handles are still checked.

Owner notes:
- Commit 50f7152 "Clarify Atlas update requirements" made the descriptions say "Required on every call, including updates" and "omitting either clears that set". This branch reverses both: the same mistake (an update that leaves a field out) now does what the agent meant, where before it was explained and refused.
- `next-record-owned` decided that `ledger` and `mark` refuse the next-step record. Both still refuse. Only `collapse`'s `archive` list is softened, because a refusal there costs a second copy of `message`, `next`, `keep` and `archive`.

What each test catches:
- `01-live-session.test.mjs` "an atlas update keeps the title, text, links and attachments it leaves out…": `title` or `text` required by the schema again; an update that clears links or attachments it did not name; `[]` not clearing; `append` replacing the text or joining without a line break; `text` with `append` writing something; a create without `title` or `text` writing a node.
- `01-live-session.test.mjs` "a ledger update keeps the kind, text, status and answer it leaves out…": `kind` or `status` required by the schema again (the VoidRoids refusal); a status-only update changing the text or kind; a new record that is not open; an update writing a second record; an answer that does not mark the question answered; a later update dropping the answer.
- `03-collapse.test.mjs` "collapse `archive` naming the next-step record leaves it out and still collapses": the collapse refused for that handle; the next-step record marked for archive; the other handle in the list not archived.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the builder's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | The agent means a new record but passes a `handle` it sees (for example copies `"handle":"L3"` from the description's example), and overwrites a field of a live record. Before, the same call replaced the whole record, so this is not new, but an update is now cheaper to send by mistake | medium | builder |
| 2 | The agent uses `append` for everything and a node grows into a diary (seen in VoidRoids without `append`: "Friction #16 step 2 DONE (515f2d5) …"). Nothing limits a record's size except the head limit at collapse | medium | builder |
| 3 | The agent sends `text` holding only the new line, expecting it to be added; the record's text is replaced by that line. The descriptions say `text` is the complete text and `append` adds | medium | builder |
| 4 | A call with only `handle` is accepted: it changes nothing but `updatedAt`, clears the node's stale marker and drops a pending mark (as every update did before). An agent may use it as "confirm" without having checked anything | low | builder |
| 5 | An update still drops the record's pending mark, the person's too (`ledger.upsert` and `atlas.upsert` write the record without it). Not changed here; cheaper updates make it more frequent | low | builder |
| 6 | `answer` on a record that is not a question sets it answered | low | builder |
| 7 | A missing `kind`/`title`/`text` on a new record is no longer a schema error. A client that reads the schema to decide what to ask the model for (grammar-constrained decoding) no longer forces those fields | low | builder |
| 8 | The note "L5 was not archived…" is in the result of a call that ends the context, so the agent never reads it; only the person's view shows it. The agent may list the next-step record in `archive` at every collapse. Harmless, but the habit is not corrected | medium | builder |
| 9 | `append` joins with one line break. Text that needs a blank line before it (a new markdown section) has to carry its own leading line break | low | builder |
| 10 | Not tested with a model in the loop beyond one headless Qwen run per kind of call (see the merge note in Chat) | — | builder |
