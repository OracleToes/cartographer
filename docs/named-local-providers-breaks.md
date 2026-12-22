# Named local servers — ways it could break (unfixed list)

Feature branch: `feature/named-local-providers` (started 2026-12-21). Change: `localProviders` in the config names more llama-swap or llama.cpp servers. Every server is registered in a run, under its own name. Listing a server's models has a limit of 5 seconds.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | `--model laptop/X --endpoint URL` with an existing config is for one run. If the person then picks another model of `laptop`, the picker saves it, and the next plain `carto` fails: `No provider named "laptop"`. The message says how to fix it | medium | builder |
| 2 | Every provider except `anthropic` counts as local. A future hosted provider would get unload requests and llama.cpp request fields until `isLocalProvider` is changed | certain on that change | builder |
| 3 | A server that is slow but alive (a weak mobile connection) and needs more than 5 seconds to list its models is reported as not answering. The model the run starts on stays usable; its window may stay unknown | low | builder |
| 4 | With a server switched off, the picker shows the final list only after 5 seconds, and `/model` in the line driver waits 5 seconds | certain, by design | builder |
| 5 | A generation prepared on one server and reopened after a switch to another server still asks for the first server's model: the lookup in `stream-freeze.ts` corrects the model only within one provider. The same was true between llama-swap and Anthropic | low | builder |
| 6 | A key that is misspelt inside a server's entry (`contextwindow`) is ignored without a word, as at the top level | medium | builder |
| 7 | An older Carto that saves the config drops `localProviders` | low | builder |
| 8 | Two names with the same address are two providers. An unload under one name is awaited by the other, because the wait is kept by address | low, harmless | builder |
| 9 | No key is supported. A server that requires one answers 401 | certain, by design | builder |
