# No skipping — ways it could break (unfixed list)

Feature branch: `feature/no-skipping` (started 2026-12-12). Why: in tally run 6 the model reasoned "collapsing consumes a turn ... to be efficient, I can build ... in this turn" and built six plan steps without a collapse. Owner decision: one prompt line names the pattern — "Never skip a step of the loop, and never reason your way around one, even when skipping looks faster or more efficient." The "a collapse costs nothing" fact and "archive the step you just finished" were left out on purpose, so this run tests the rule alone.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the reporter's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | The model still believes a collapse costs a turn and finds a justification the line does not name (for example "the step is trivial") | medium | orchestrator |
| 2 | Finished step nodes still go unarchived (`archive: []`); this line does not address it | medium | orchestrator |
| 3 | SPEC.md:1111 is longer than the file's usual line width | low (cosmetic) | verifier |
