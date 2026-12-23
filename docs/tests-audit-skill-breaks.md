# The tests-audit skill: possible breaks (unfixed)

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
