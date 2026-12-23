# A config with no `atlasMode` runs in index mode — ways it could break (unfixed list)

Feature branch: `feature/atlas-index-default` (2026-12-19). Why: the benchmark of the two Atlas modes (`docs/atlas-index-benchmark.md`; Qwen4 35B, 42 headless sessions) found the same knowledge and the same builds in both, and with a large Atlas half the evaluated tokens and about 15 points more room per context in index mode. The report recommended the index as the default. Momo agreed.

What is true now (SPEC §2.1):
- A Carto started with a global config that has no `atlasMode` runs in index mode. `"atlasMode": "full"` is the setting to go back; `"atlasMode": "index"` says the same as leaving it out.
- The default is not written into the config file. A config that never named a mode follows the default, also if the default changes again.
- The default is the product's, not the session's. It is applied in one place, where the cli turns the config into session options. Below that nothing changed: a session, a head build or a collapse that is given no mode still means full. Carto's cli now always names one, so that meaning is reached only by code that opens a session itself, which is the tests.
- The words of each mode did not move. A session in full mode has the system prompt and tool descriptions it had before the index existed; a session in index mode has the ones `feature/atlas-index` gave it.
- `parseConfig` still refuses anything but the two modes by name, and its message now marks `"index"` as the default. `carto --help` says the same.

Where the code is:
- `src/runtime/config.ts`: `DEFAULT_ATLAS_MODE` (`"index"`), `atlasModeOf(config)` (the config's mode, or the default), the `GlobalConfig.atlasMode` comment, the words of the `parseAtlasMode` error.
- `src/cli.ts`: `common()` passes `atlasMode: atlasModeOf(config)` to every session it opens, workspace and headless; the help line.
- `src/runtime/live-session.ts`: the comment on `LiveSessionOptions.atlasMode`.

What each test catches (`test/02-r4-config.test.mjs`):
- "every setting survives loading, an override for one run, and a model change", and the command line test "started with a config that has no atlasMode…": the default set back to full; the default overriding a mode the person wrote.
- "started with a config that has no atlasMode, the first head is the Atlas index; with \"full\" it is every line" (starts the real `bin/carto.mjs --headless` twice on a project with one Atlas node on disk, types `/quit`, reads the head Carto wrote; no model is called): the cli not applying the default, which no unit test of the config can see; the cli dropping the mode; the cli naming the index whatever the config says; the default written into the person's config file.

Each was proven by breaking the built code (`dist/cli.js`, `dist/runtime/config.js`) and running the two tests: the cli put back to its line from before this branch, the cli passing no mode, the default `"full"`, the default winning over a written mode, the cli always passing `"index"`. All five were caught.

Checked with Qwen4 35B (one headless session of the dev build on a throwaway project; its config names no `atlasMode`; the Brain was seeded with a project node, a step node whose exact function names are below its first line, and a next step that names the step node):
- The head Carto wrote at the start is the index: its Atlas title is the index title, and the step node shows its first line and its size.
- The agent's first call was `read A2`. It then built the two functions and the two tests with the names the node's body gives, ran the tests (4 pass), committed, told the person by `chat` and collapsed. 9 requests, the context started 4.1% full, one tool error (it tried to close the collapse's next-step record, a known habit, and went on).
- This is the same result the index gave on this task when the mode was written in the config (`docs/atlas-index-breaks.md`). One session shows that the default reaches a real run; it does not measure anything new about the index.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the reporter's estimates.

| # | Way it could break | Likelihood |
|---|---|---|
| 1 | The benchmark's longest session was 15 minutes and four collapses. What index mode does to an Atlas over days and hundreds of collapses is not measured: nodes rewritten or archived on the strength of their first line, first lines that say little. Every project now runs in the mode with that open question | medium |
| 2 | A session reopened on a live generation keeps the head that generation was built with. A project last run in full mode therefore shows the whole Atlas until its next collapse, while the system prompt and tool words are already the index's. `read` with an A handle works in both modes, so the agent can do nothing wrong; it may read a node it already has in its head | low |
| 3 | An Atlas written in full mode has nodes whose first line was never meant to stand alone ("Asked by momo in C1…"). In the index those nodes show a line that does not say what they hold, until the agent rewrites them. The VoidRoids Brain is such an Atlas; the benchmark ran on a copy of it and the model read the nodes it needed | medium |
| 4 | Below the cli, "no mode given" still means full. Code that opens a session without going through `common()` gets full mode without saying so. Today that is only the tests | low |
| 5 | Most of the suite opens sessions with no mode and so still tests full-mode heads. Index mode, now what every person runs, is covered by the tests of `feature/atlas-index` and the two above, not by the bulk of the suite | medium |
| 6 | The end-to-end test starts two Carto processes. The suite takes about 15 s of the guard's 20 s, and a slow machine can run into the guard without a fault in the code | medium |
| 7 | A person who wants full mode has to write `"atlasMode": "full"` by hand; no command in the workspace or headless changes the mode, and a change needs a restart of Carto | low |
| 8 | With the index, Chat is the largest part of a long project's head (VoidRoids: about 8,300 of 11,700 tokens). The default change does nothing for that | low |
