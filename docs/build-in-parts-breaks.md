# Build in parts — ways it could break (unfixed list)

Feature branch: `feature/build-in-parts` (started 2026-12-12). Why: in a third dice-roller run the model planned six steps, then wrote the whole 34 KB file in one `create` ("it's one deliverable", "more efficient"); the write came out corrupted and was written again. Under the old prompt, which advised a skeleton first, the same model built in parts. Owner decisions: no size cap; step 2 says a step is one part even when every part goes in one file; step 3 says to start a new file as a skeleton, add one step per `edit`, and that a long write comes out with mistakes.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the reporter's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | A skeleton with repeated placeholders (`// TODO`, identical stub bodies) makes `edit` fail on uniqueness; the agent recovers by adding context, at the cost of retries | medium | verifier |
| 2 | The agent still writes a new file whole in one `create`; nothing enforces the advice | medium | verifier |
| 3 | The agent makes a skeleton for a tiny file and adds needless edits | medium, harmless | verifier |
| 4 | After a collapse the file text is gone; the agent must read it again before each `edit` (step 3 says so) | low–medium | verifier |
| 5 | The agent calls `create` on a skeleton that already exists after a collapse; the error points to `edit` | low | verifier |
| 6 | A weak model reads "also when every part goes in the same file" as making the file the step | low | verifier |
| 7 | The step 2 assertion in `test/person.test.mjs` was checked by reading, not by breaking step 2 | low | builder |
