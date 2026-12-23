# Prompt: question and commit — ways it could break (unfixed list)

Feature branch: `feature/prompt-question-and-commit` (started 2026-12-18). Why: (1) the prompt said "Never skip a step of the loop" and, one paragraph later, "If Momo asks a question, answer it. Change nothing unless asked", without saying which wins; an agent asked a question has to decide by itself whether the loop (look, plan, collapse) applies. (2) In the VoidRoids run (Qwen4 35B, five days) the agent made no git commit in the first three days: the prompt never named git.

What is true now: the last paragraph begins "The loop is for work Momo asks for. A question is not work: answer it in `chat`, and change nothing unless asked." Step 5 reads "Record: in the Ledger, write what is done and what might break. If the project is a git repository, commit what the step changed."

## What each test catches

| Test | Break it catches |
|---|---|
| `person.test.mjs` "the instructions name the person, and never the old words" | the agreed text of step 5, of the repeat paragraph and of the last three lines changes by accident |
| `person.test.mjs` "the instructions name the person, and never the old words" (it took over the checks of a second test on 2026-12-22) | the question rule is moved in front of the no-skipping line (so no-skipping is read last and wins); the rule stops naming the loop; the commit is asked for without the git condition, or in more than one place |
| `sleep-toggle.test.mjs` "the tool list and prompt the Context view shows follow the snapshot it is given" and "off: nothing the model is sent names sleep, and a no-tool answer still continues the run" | with sleep off, the question line and the read-only line are no longer adjacent |

## Unfixed

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the reporter's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | WITHDRAWN (2026-12-18): this row said Carto writes no `.gitignore`, so `git add -A` would commit `.brain/` and `.scratch/`. That was false and had not been checked. Carto writes `.brain/.gitignore` and `.scratch/carto/.gitignore`, each ignoring everything inside (SPEC §2; `ensureBrainDirectory`, `prepareScratch` in `src/runtime/paths.ts`); in a used project `git add -A -n` adds neither folder. What stays true is what the SPEC already says: files already tracked stay tracked, and a forced add bypasses the rule | none | builder |
| 2 | A message that is half question, half request ("why does X fail? fix it") — the agent answers and changes nothing, or plans without answering. "Unless asked" is the only guide | medium | builder |
| 3 | An answer that needs a long investigation gets no Atlas note, because "change nothing" is read as covering the Brain too; the understanding is lost at the next collapse | medium | builder |
| 4 | "A question is not work" is read as "spend no effort": the agent answers from memory without reading the code | low–medium | builder |
| 5 | The commit is made in step 5, before step 6 tidies: nothing is lost (the Brain is not in git), but a step that fails "use it" and is recorded as broken is committed anyway | low | builder |
| 6 | The agent commits in read-only mode: the read-only line names project files, not the repository; with nothing changed there is normally nothing to commit | low | builder |
| 7 | The agent cannot tell whether the project is a git repository without a command, and runs `git status` every step | low, cheap | builder |
| 8 | A repository with a dirty tree from the person's own work: the agent's commit sweeps the person's changes in with its own | low–medium | builder |
| 9 | The project root is a folder inside a larger repository: the agent finds the outer repository (Qwen ran `cd "$(git rev-parse --show-toplevel)"` before each git command in the headless check) and commits there | low–medium | headless check |
| 10 | Even with "answer it in `chat`", Qwen first answered a question in plain text and called `chat` only after the plain-text nudge (one sample) | medium, cheap | headless check |
| 11 | The commit message convention of the project is not looked up; the prompt gives none | low | builder |
