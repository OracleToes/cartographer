# Evidence with claims: possible breaks (unfixed)

Branch `feature/evidence-with-claims` (2026-12-22). Why: in VoidRoids, Carto reported that a failing test "passes
now". `| head` had cut the failure off; the sentence stayed in Chat after a later run showed the failure, and it was
reported again at the end of WP-7 from a run that leaves that test out. Changes: a note on a result that `head` can
have cut; an error that says how to start a new command when `job` is made up; prompt words that ask for evidence
beside a claim, for the request to be read again before "done", and for a wrong Chat record to be archived; a reason
to attach Atlas nodes to files; more on what a result proves in `proof-before-done`.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | A search cut by `head` (`rg … \| head`) says nothing, so "there is no other use" can still be wrong. On purpose: with searches the note would have come on 196 of 695 logged commands | medium | builder |
| 2 | The note is about line counts. Exactly N lines of real output get it too, and with several pipes a `head` that cut less than the smallest limit's worth is not seen | medium, low harm | builder |
| 3 | The exit code after `a \| head` is `head`'s, and nothing says so, as it does for `tail` | medium | builder |
| 4 | Ledger records grow longer with commands and output | medium | builder |
| 5 | The agent reads the whole plan again before every step's report, not only at the end of the work | low–medium | builder |
| 6 | Archiving a Chat record from the middle of Chat moves every later Chat record in the head, so the server reads them again once | low, by design of the head order | builder |
| 7 | A node attached to a file that changes all the time is always marked stale, and the mark stops meaning anything | medium | builder |
| 8 | Existing nodes with no attachment stay without one until the agent rewrites them | high | builder |
| 9 | The agent still types a harmless word (`true`) into a running job to read it: ten times in the log. The word reaches the program | medium | builder |
| 10 | Nothing enforces any of the prompt words. Whether they change what Carto reports is not measured | — | builder |
| 11 | Lines from another part of the command are counted: `bash t.sh \| head -20; seq 30` gets the note though `head` cut nothing, and a job can get it again on a later read | medium, low harm | verifier |
| 12 | A look-up not in the list (`npm ls`, `cargo tree`, `tar tf`), one sent through a formatter (`cat f.json \| python3 -m json.tool \| head`) or one in a loop or a group (`for …; done \| head`) gets the note | medium, low harm | verifier |
| 13 | `OUT=$(cargo test \| head -30); echo "$OUT"` gets no note | low | verifier |
| 14 | A quoted option value after a wrapper is taken for the program, so a look-up gets the note: `xargs -d '\n' rg bar \| head`, `timeout "$T" ls \| head`; `xargs -I {} rg … \| head` too | low, harmless | verifier |
| 15 | A pipe inside a comment: `# show \| head`, then `ls` on the next line, gets the note; `cargo test \| head -30 # a \| b` gets none | low | verifier |
| 16 | `head -qn30` gets no note | low | verifier |

## Fresh evidence and leftovers

Branch `feature/fresh-evidence-and-tidy` (2026-12-22). Why: in VESSEL (WP-7c), Carto changed dots from 1.5 px to
2 px and still quoted the count of a probe that looked for 1.5 px dots. It also left throwaway probes in the code and a
clone of the project in `.scratch`. Changes: three sentences in the record step and one point in `proof-before-done`.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 17 | The agent deletes a test, or a file of the person's, as "throwaway code". After a collapse it may not know what it made. The words say to keep the tests and anything it is not sure is its own; nothing enforces them | low, high harm | builder |
| 18 | Leftovers from before the last collapse stay: the agent no longer knows that it made them | medium | builder |
| 19 | A slow suite runs twice in each step: once in "use it" and again after the clean-up | medium | builder |
| 20 | A copy made with `git worktree add` is deleted as a folder, and git keeps an entry for it until `git worktree prune` | low | builder |
| 21 | A copy that a later step needs is deleted and has to be made again | low | builder |
| 22 | The check is run again but still looks for the old value, as the 1.5 px probe did. Only the skill warns of that, and only when the agent loads it | medium | verifier |
