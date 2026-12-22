# Dependency update: ways it could break

The update of 2026-12-21: chord, pi-ai, pi-durable and pi-schema 1.7.0 → 1.11.0, pi-tui 1.5.2 → 1.11.0, `@types/node` 22.15.3 → 22.20.8. Not fixed; listed for the breaking phase.

TypeScript stayed on 6.0.3 in this update and moved to 7.1.2 later the same day, by the person's decision, after a trial on the phone (`docs/database-plan.md`, "Compiler"). It comes as one native binary per platform: a platform without a package cannot build Carto, and an install without optional packages has no compiler.

`@types/node` stays on 22 while `engines` says Node 22.19. The person chose Node 26.13.1 as the minimum on 2026-12-04 (`docs/database-plan.md`, "Minimums"); the types follow when `engines` and the startup check do.

| # | What could break | Likelihood | Expected by |
| --- | --- | --- | --- |
| 1 | The first start on a project changes its session store (`live_` tables, schema 3). An older Carto cannot open that store afterwards. `brain.sqlite` keeps its own schema and is not changed. Going back to the old version needs a copy of `.brain` made before | certain when going back, otherwise harmless | builder |
| 2 | Two Cartos of different versions on one project (the installed `~/.carto` and this checkout): the old one fails to open the store once the new one has opened it | medium until `~/.carto` is installed again | builder |
| 3 | A model copies `@src/x.ts` from the person's message into `read` or `edit`: the call now fails with "no such file", where the `@` was dropped before. `create` makes a folder named `@src` | medium, the model can correct it | builder |
| 4 | A saved read of `@a/x` that is deleted while `a/x` exists shows `a/x` after a collapse, because the old meaning of `@` is tried last for saved reads | low | builder |
| 5 | A config that names a Claude model the catalog dropped (`claude-sonnet-4-5`, `claude-sonnet-4-5-20250929`) starts normally, and then a message only gives "the run ended unanswered". The real reason (`no_model`) is in the store alone | certain for those two models | verifier |
| 6 | pi-tui reuses the last output of every component on a frame that only scrolls. A future Carto `render()` that reads a scroll position would show old text until the next change | low today: no `render()` does | builder |
| 7 | pi-tui spaces out frames when they are expensive, so a very long transcript can refresh less often while the model streams | low | builder |
| 8 | Carto resolves spellings with its own copy of the package's rule (`workspace.ts`); the package does not export its own. The two can drift apart at the next update, as they did at this one | medium at the next update | builder |
| 9 | Job tests with short waits (`test/jobs.test.mjs`) fail now and then on a busy machine. `main` did so before the update too. Reworked later the same day: `docs/job-test-timing-breaks.md` | medium under load | builder |
| 10 | Read only mode is switched on while an `edit` or `create` is already running: that one write can still land. `main` did so before the update too | very low | verifier |
| 11 | TypeScript 7 is a native binary per platform. On a platform without a package, or after an install with `--omit=optional`, the build fails and says so | low, certain in those cases | builder, verifier |
| 12 | TypeScript 7 refuses to start when its platform package belongs to another user than the one who runs it, for example after an `npm install` as another account. Read in its launcher, not reproduced | very low | verifier |
