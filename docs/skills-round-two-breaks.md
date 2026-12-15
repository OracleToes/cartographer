# Skills round two (last30days, delete-comments pointers, running-apps): possible breaks (unfixed)

Found by the builder and two checkers; not fixed.

| # | Break | Likelihood | Source |
|---|-------|------------|--------|
| 1 | last30days: "Every run also prints `[Planner] No --plan passed`" is false when LAW 7 fires (Carto started from a Claude Code shell); the LAW 7 section covers recovery | medium (low impact) | checker 2 |
| 2 | last30days: the planner line itself says to pass `--plan`, against the page's "never"; a small model may be pulled both ways | low–medium | checker 2, builder |
| 3 | last30days: the model may type the literal `<the same options as before>`, or put the variable after the command | medium–low | builder |
| 4 | last30days: "Missing: YouTube … install yt-dlp" may lead the model to install tools itself | low | checker 2 |
| 5 | running-apps: a bare project name in `pgrep -af` (e.g. `mygame`) also matches the source folder open in an editor | medium | builder |
| 6 | running-apps: "ask and wait for the answer" stalls a task when the person is away (intended) | medium | builder, checker 2 |
| 7 | running-apps: `wait` 5 at start is too short for a slow build; compiler output may be read as app output | medium | builder, checker 1 |
| 8 | running-apps: no guidance when the state shows `scratch: off — …`, or when the project's screenshot command takes no output path | low | checker 2, builder |
| 9 | running-apps: "Check with `pgrep`" for leftover background programs invites a generic search (killing is still forbidden) | low | checker 2 |
| 10 | Carto bug, not a page: jobs whose children start their own session (headless browsers, daemons, `docker -d`) survive Carto's exit and `^C`; orphaned chrome-headless-shell processes from an advguild session were found alive after 33 h | medium | checker 1 |
| 11 | delete-comments: checking only the identifier's last name stays green after it moves module; a path with a space or a reason containing ` -- ` makes the grammar ambiguous | low | checker 1, builder |
| 12 | delete-comments: only full-line comments are banned; trailing comments escape the ban (pre-existing) | low | checker 1 |
| 13 | Pages are over the ~400-word target (last30days ~483, running-apps ~479) | low | builder |
