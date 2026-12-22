# One Carto on a project at a time: possible breaks (unfixed)

Branch `feature/one-carto-per-project` (2026-12-22). A second Carto on a project is refused. The lock is an exclusive
SQLite transaction on `.brain/open.lock`; `.brain/open.json` only says who holds it. Several people steering one Carto
was discussed and put off; a second Carto that connects to the first would start at this same refusal.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | A Carto from before this change takes no lock, so it is not seen, and it does not see one | certain until every running Carto is new | builder |
| 2 | A person who only wants to look at a project that is being worked on cannot open it | medium, by design for now | builder |
| 3 | A Carto stopped with ctrl+z, or one that hangs, keeps the project until it is ended | low | builder |
| 4 | File locks do not work on some network folders: then a second one is not refused, or the first cannot start | low | builder |
| 5 | In the moment between a wipe deleting `.brain` and the new lock, a Carto that starts can take the project; the one that wiped then ends with the refusal. Never both | very low | builder |
| 6 | `.brain` copied or renamed while Carto runs: the copy has a lock of its own | very low | builder |
| 7 | The lock is tried again without a limit while its file keeps changing identity; on an unusual file system that could go on without end | very low | verifier |
