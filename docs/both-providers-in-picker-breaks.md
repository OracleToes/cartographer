# Both providers in one run — ways it could break (unfixed list)

Feature branch: `both-providers-in-picker` (started 2026-12-18). Change: a run registers the llama-swap provider and the Anthropic provider together, so the model picker and `/model` list both and can switch between them. llama-swap is registered when the config has `llamaSwapEndpoint`; Anthropic when the environment holds a credential, or when the run starts on an `anthropic/` model. New config key `anthropicContextWindow`: the window pin for Anthropic models. `--context-window` pins the provider of the model the run starts on.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the builder's estimates. No separate verifier read this work: Momo asked for no subagents in this session.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | A switch between providers in the middle of a conversation sends a history written by one API to the other (tool calls, tool results, thinking). pi-ai converts it; Carto adds nothing. One short switch each way was driven by hand, a long history with many tool calls was not | medium | builder |
| 2 | The credential check looks only for a value in the environment. A key that is set but wrong lists the Anthropic models, and the first request fails | certain, by design | builder |
| 3 | The check knows the names pi-ai 1.7.0 reads. A later pi-ai that reads another name, or a stored credential, would not list Anthropic on a llama-swap start | low, breaks on a pi-ai change | builder |
| 4 | The picker saves the chosen model as the default. After a switch to a Claude model, the next plain `carto` in a shell without the key starts on Claude and fails at the first request | medium | builder |
| 5 | With `contextWindow` set for a local model and no `anthropicContextWindow`, Claude models are pinned to the local number (for example 35,000). It is the cheap direction, but a surprise | medium | builder |
| 6 | `--context-window` on an Anthropic start no longer pins llama-swap models. A person who relied on the flag for both, then switches to a local model, gets the server's advertised window or `window unknown` | low | builder |
| 7 | A first run that creates the config for an `anthropic/` model now writes `anthropicContextWindow`. An older Carto build that reads this file ignores the key and runs Claude unpinned | low | builder |
| 8 | A run that starts on Claude has no llama-swap baseline model. The local models appear only after the server answers `/v1/models`; with the server down the picker shows a refresh error and no local model | certain, by design | builder |
| 9 | A bare `llama-server` (one GGUF entry) on a Claude start is listed under its file name only. The route name is mirrored only for the active llama-swap model, so a route name that the server does not list cannot be chosen | medium for bare servers | builder |
| 10 | After a switch from Claude to a local model whose window is unknown, the window is learned by the refresh on the first response. The refresh now runs whenever the config has an endpoint; the path from a Claude start was driven once by hand, not by a test | low | builder |
| 11 | The closure in `cli.ts` that gives the provider no active id while a Claude model is active is not under a unit test; the tests pass their own closure | low | builder |
| 12 | The provider of `--context-window` is decided by the text prefix `anthropic/` of the model. A third provider would fall to `contextWindow` | low, none today | builder |
| 13 | The picker sorts by provider name, so with a key in the environment eighteen Claude models are listed above the local ones | certain, cosmetic | builder |
