# The tests-audit skill, and the audit of the other skills: possible breaks (unfixed)

Branch `feature/tests-audit-skill` (2026-12-22). The skill is `docs/testsAudit.md` made general: for any project, as
steps of Carto's loop, for a small model. `docs/testsAudit.md` stays the brief for this repository.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | The agent judges a test by its name and removes the only guard. The page asks it to name the test that still catches the break; nothing enforces that | medium, high harm | builder |
| 2 | A deliberate break stays in the code when the run is stopped between breaking and undoing | low, high harm | builder |
| 3 | The agent stops after a few parts and reports the audit as done | medium | builder |
| 4 | "Exact words nobody relies on": the agent removes a check of wording that the person chose | medium | builder |
| 5 | In a project with one large test file, "one part" is still too much to read | medium | builder |
| 6 | The page is longer than the other skills, about 700 words, and stays in the context until the next collapse; the agent has to read it again after each one | medium | builder |

## The other skills

Branch `feature/skills-audit` (2026-12-22). Each page was compared with Carto's tools and prompt as they are now.
`delete-comments` was rewritten: it asked for issues, a pull request and a new skill, which are not how Carto works.
Every example command of `cli-tools` was run, and every option in `last30days` exists; `cli-tools` did not change.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 7 | `delete-comments` leaves tool comments and doc comments in place. The first version said every comment; the person may want doc comments gone too | medium | builder |
| 8 | The one Ledger note with all hacks grows long and stays in the head | low–medium | builder |
| 9 | The lint rule that the agent writes is added to a command nobody runs. In this repository `npm run lint:comments` has failed for a long time without anyone seeing it | medium | builder |
| 10 | `tests-audit` and `proof-before-done` are about 760 words each, the longest pages | medium, low harm | builder |
| 11 | The page's handle is left out of one `keep`, and the rules are gone from there on. A kept page costs about 1,000 tokens in every head | medium | builder |
| 12 | `delete-comments` goes back to posts by Lauren Tan (poteto) and Matt Pocock. One second-hand report, not checked, says agents broke a workaround more often once its comment was gone (13 of 25 runs against 2 of 25). The page therefore moves such a comment to an ADR and leaves a pointer; whether a pointer is enough is not known | medium | builder |
| 13 | No model has read the new pages yet: whether a small one follows them is not measured | — | builder |
