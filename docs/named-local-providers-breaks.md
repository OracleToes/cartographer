# Named local servers — ways it could break (unfixed list)

Feature branch: `feature/named-local-providers` (started 2026-12-21). Change: `localProviders` in the config names more llama-swap or llama.cpp servers. Every server is registered in a run, under its own name. Listing a server's models has a limit of 5 seconds.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | A server given with `--endpoint` and not in the config is for one run. Its models are not saved as the default (the switch says so), so the next plain `carto` starts on the old default | certain, by design | verifier, then fixed from a failed start |
| 2 | Every provider except `anthropic` counts as local. A future hosted provider would get unload requests and llama.cpp request fields until `isLocalProvider` is changed | certain on that change | builder |
| 3 | A server that is slow but alive (a weak mobile connection) and needs more than 5 seconds to list its models is reported as not answering. The model the run starts on stays usable; its window may stay unknown | low | builder |
| 4 | With a server switched off, the picker shows the final list only after 5 seconds, and `/model` in the line driver waits 5 seconds | certain, by design | builder |
| 5 | A generation prepared on one server and reopened after a switch to another server still asks for the first server's model: the lookup in `stream-freeze.ts` corrects the model only within one provider. The same was true between llama-swap and Anthropic | low | builder |
| 6 | A misspelt key (`localProvider`, or `contextwindow` inside an entry) is ignored without a word. Fixed 2026-12-22: a saved model change no longer removes it from the file | medium | builder, verifier |
| 7 | An older Carto that saves the config drops `localProviders` | low | builder |
| 8 | Two names with the same address are two providers. An unload under one name is awaited by the other, because the wait is kept by address | low, harmless | builder |
| 9 | No key is supported. A server that requires one answers 401 | certain, by design | builder |
| 10 | A run on a server that is off ends after about 14 s. Fixed 2026-12-22: it said only "unanswered", and now gives the error | high | verifier |
| 11 | `carto --endpoint URL` without `--model` applies to the server of the saved model, which can be `desktop` after a switch | medium | verifier |
| 12 | A misspelt provider on the first run with `--endpoint` (`llama-swp/A`) makes a provider of that name | low | verifier |
| 13 | A bare `llama-server` may use a file path as the model id, so the model is `phone//sd/x.gguf` | medium for bare servers | verifier |
| 14 | A small window (4,096) leaves almost no room: Carto's own prompt and tools are about 4,500 tokens | certain at that size | verifier |
| 15 | In the workspace, `/model laptop/Z` for a sleeping laptop takes about 10 s: it is asked once for the name and again when the picker opens, and the picker does not show the first reason. The same for a wrong name while any server is asleep | medium | verifier |
| 16 | After a switch during a slow refresh, a new model whose window is unknown is asked for it only at its next response or run | low | builder |
| 17 | On a narrow screen (60 columns) the line that says a model could not be saved is cut before "this run only" and the remedy. The switch itself is right and the saved default is untouched | certain at that width | verifier |
| 18 | The reason a run failed is a status line: it is on the screen for 3 s, after about 14 s of retries, and at 60 columns it is cut. Nothing remains of it. Fixed 2026-12-22: the reason stays in the transcript, whole | high, seen | verifier |
| 19 | A second message sent while a run is failing stays queued. The screen says "working" and no request goes out, until `^x` sends it. Older behaviour, seen on `main` too. Fixed 2026-12-22: it is sent when the run has failed | medium with a server off, seen | verifier |
