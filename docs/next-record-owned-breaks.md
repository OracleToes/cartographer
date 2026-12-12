# Next record owned by collapse — ways it could break (unfixed list)

Feature branch: `feature/next-record-owned` (started 2026-12-12). Why: in tally run 7 the model wrote its own progress notes into the next-step record (L2) with the `ledger` tool, so every collapse overwrote them, and it tried twice to archive L2. Owner decision: `ledger` and `mark` refuse that record with a message saying where notes and the next step go, and the head labels it `next (set by collapse)`.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the reporter's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | A small model sees the label and still calls `ledger` or `mark` on L2, maybe more than once; each call gets a clear error | low | builder |
| 2 | The person can still edit or mark the record from the UI; the next collapse overwrites an edit, and a person's mark is kept across collapses | low–medium | builder, verifier |
| 3 | The person's Ledger view (`src/ui/ledger-view.ts`) still shows `[progress · open]` for it, unlike the model's head | low (cosmetic) | builder, verifier |
| 4 | Anything that parses the `[kind · status]` shape of Ledger lines does not match the new label; none found today | low | builder, verifier |
| 5 | `mark … none` is refused too; harmless, since nobody can mark the record | low | builder |
| 6 | The label is chosen by id; an older Brain with the record under another id would not get it | low | builder |
| 7 | The test pins the refusal text exactly and does not pin that other records render as before | low | builder, verifier |
