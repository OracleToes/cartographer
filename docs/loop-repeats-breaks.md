# Loop repeats — ways it could break (unfixed list)

Feature branch: `feature/loop-repeats` (started 2026-12-12). Why: in a second dice-roller run the model collapsed once after planning, then started the loop again at step 1, wrote the whole product in one call and never collapsed again. Owner decisions: each plan step is its own Atlas node; the Ledger names the next step; step 3 builds only the next step of the plan; the prompt says to repeat steps 3 to 6 per plan step and to resume from the Ledger after a collapse.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the reporter's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | "Mark finished and stale records" does not say `archive`: the agent may mark a finished step `delete` (which needs a chat first), or not mark at all. No tool sets a "done" flag on an Atlas node | medium | verifier |
| 2 | Unmarked plan-step nodes and closed Ledger records stay in the head after every collapse and cost context | medium | verifier |
| 3 | Nothing says how small a step is; it depends on how the plan was split. A model can still plan one step and build everything in it | medium | verifier |
| 4 | "One small change" is gone from step 3, so a single build may grow larger | medium | verifier |
| 5 | No Ledger field names a step; the agent must write the step's handle in the text (for example "Next: A5") | low | verifier |
| 6 | "Read the Ledger" after a collapse needs no tool (the Ledger is in the head), but an agent may look for a tool to call | low | verifier |
| 7 | "Repeat steps 3 to 6" does not say what to do after the last step; the agent sleeps or waits | low | verifier |
| 8 | If the agent skips the Ledger write in step 2, "go on from where it says" has nothing to point at | low | verifier |
| 9 | "Not when the context is full" is no longer said anywhere in the prompt; only the hidden fill lines keep fullness out of the decision | low | builder |
| 10 | The new test pins the paragraph with the person name the test uses; a change to that fixture name needs a matching edit | low | verifier |
