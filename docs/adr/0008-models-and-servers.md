# ADR 0008 — Models and servers: configuration, providers, held streams and recovery

Status: accepted. Absorbs the decision-record comments removed from
`src/runtime/config.ts`, `anthropic-model.ts`, `llama-swap-model.ts`,
`model-catalog.ts`, `model-telemetry.ts`, `stream-freeze.ts`,
`backend-recovery.ts` and `versions.ts`. SPEC.md §2.1, §6, §7, §8, §9, §11.1,
§11.2 and §12 carry the normative text. The pointers in the code name the
section here.

## 1. The config file

`~/.carto/config.json` names the model and, for a local server, where it serves
and the window Carto should use. It holds no keys.

`atlasMode` left out stays left out, so the file is not rewritten. Carto's
default, `DEFAULT_ATLAS_MODE`, is applied where the config becomes a session's
options (`atlasModeOf`). A session opened without a mode of its own does not get
it: that one still shows every node whole.

The longest wait of a `bash` call is never below its default wait. So a config
that raises only `bashTimeoutSeconds` still works as it did.

`MAX_BASH_TIMEOUT_SECONDS` is the longest a Node timer can wait: 2^31 - 1
milliseconds.

## 2. The context window

For a local server the configured `contextWindow` always wins. It is a hard
override, not a ceiling, and may raise the server's number. With no pin, the
capacity the server advertises is the truth. The server knows its true capacity
only after it has loaded the model. With neither, the window is 0: unknown. The
screen then says that the window is unknown, and never shows a made-up number.

For an Anthropic model the pin can only lower the window, never raise it past
what the model accepts. A pin is how a person keeps a 1M-token model from filling
(and billing) to 1M before Carto asks for a collapse. The pin is
`anthropicContextWindow`. When that is unset, `contextWindow` is the pin. When it
is 0 there is no pin, whatever `contextWindow` says.

pi's Model requires `maxTokens`, and pi always sends `max_tokens`. pi clamps it to
the room left in the window on every request. Carto adds no cap of its own. pi
treats a window of 0 or less as unclamped and sends the number as it is. For an
unknown window the number is `UNKNOWN_MAX_TOKENS`, the largest int32. It means "as
many tokens as the server's real context allows": llama.cpp generates until it is
done or the context is full.

## 3. A local server

Every provider except `anthropic` is a local server: llama-swap or a bare
llama.cpp server. `llama-swap` is one, and each name in `localProviders` is one
more, for example on another computer. It is the same provider under its own name,
with its own endpoint, window pin and vision list. The name alone tells the two
kinds apart, so no caller needs the config. A local name that the config does not
hold is refused plainly.

**No key.** llama-swap serves llama.cpp without a key. pi's OpenAI client needs a
value that is not empty, so it gets `unused`. The header `authorization: null`
takes the resulting Authorization header off before the request leaves.

**The request.** The endpoint is an OpenAI-compatible `/v1`, spoken to with pi's
openai-completions API. llama.cpp accepts system messages, but not the developer
role, `reasoning_effort` or `store`. The field is `max_tokens`, not
`max_completion_tokens`.

**Usage.** llama.cpp accepts streamed usage: it honours
`stream_options.include_usage` and finishes the stream with a `usage` chunk
(prompt and completion tokens). This was checked against llama.cpp's own server
tests (ggml-org/llama.cpp, `tools/server/tests`) on 2026-11-20. llama-swap passes
that chunk through and pi-ai parses it. The fill line of the state rests on the
last reported input.

## 4. The list of models, and each one's capacity

The list goes through pi's own machinery, not a probe of Carto's. `fetchModels`
maps the server's `/v1/models` listing onto Model objects. pi puts back the last
list it stored before it goes to the network, runs the refresh through
`Models.refresh()`, and publishes the new list as a whole. That store is in memory,
so a list does not outlive the run. When the fetch fails,
the error goes into the result's error map and the previous list stands. That is
pi's design, and the error is not swallowed.

`refreshModelsAuth` is on pi's Provider type, but `createProvider` does not pass
it on. The default (`credential`) is enough: the resolver for a server without a
key always gives a credential, so the network phase runs. There is no OAuth, so no
token can ever be refreshed. Look at this again if pi takes the setting in
`createProvider`.

**When.** The list is refreshed once before the session opens and after every
settled run. The model picker and a typed model name ask for it too (§7). It is
also refreshed when a server first answers while the window is unknown. Once
llama.cpp has loaded a model, its true capacity goes with the next request.
Anthropic's catalog is fixed, so a refresh has nothing to learn there.

**The time limit.** A computer that is asleep or off the network drops the
connection attempt in silence. Without `LIST_TIMEOUT_MS`, the start of a run and
the model picker would wait on it for minutes.

**The starting model.** The model a run starts on is in the list before the server
has listed anything. A server the run does not start on has no such model: its
list is then the server's own.

**Which field.** The capacity is read from `context_length`, then
`context_window`, then `meta.n_ctx` (older llama.cpp), then `n_ctx`.

**A bare llama-server.** It lists its GGUF file name in `/v1/models`, and answers
requests for the name the config gives. So when the active model's id is not in
the list and the only entry is owned by `llamacpp`, that entry is also listed
under the active id. When the active model is on another provider, the list stands
as the server gave it. `activeModelId` says which model is active, because the
person can switch in the middle of a session.

**`/props`.** When there is no pin and the list gives no capacity for the active
model, llama.cpp's `/props` is asked, as a last try. A proxy can route `/props` to
a model and may load it as a side effect. So the request names the model and
forbids that (`autoload=false`): finding a capacity must never swap models, least
of all while another request is streaming.

## 5. Anthropic

pi-ai ships the whole provider: the Messages API, the model catalog (ids, windows,
output limits, image input, prices) and the authentication. Carto uses
`anthropicProvider()` as it is, and adds only the window pin (§2). pi-ai's own
resolver reads the credential from the environment, for example
`ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`. No key is ever written to Carto's
config.

pi-ai's provider is a plain object of closures. A shallow copy therefore keeps
authentication, streaming and refresh exactly pi-ai's own, and only the reads of
the catalog change.

One run registers both kinds of provider, so the person can switch between them.
Anthropic is registered when the run starts on an Anthropic model, or when the
environment holds a credential (`anthropicCredentialInEnvironment`). That function
looks for the names that pi-ai's resolver reads, in `providers/anthropic`, and for
one more: `ANTHROPIC_IDENTITY_TOKEN`, which pi-ai 1.11.0 does not read.

## 6. The command line, and saving a model

An override from the command line applies in memory, for this run. It is written to
disk only when the file is being created. `--endpoint` and `--context-window` go
to the provider of the model the run starts on:

- a server from `localProviders`, or a new name given with `--endpoint`: its own
  `endpoint` and `contextWindow`;
- an `anthropic/` model: `llamaSwapEndpoint` and `anthropicContextWindow`;
- a `llama-swap/` model: `llamaSwapEndpoint` and the top-level `contextWindow`.

A server named on the command line is checked by the same rules as one in the
file.

When the person switches models, only `model` is saved. What is written back is
what the file says, not what was read from it. So a key this version does not
know, or a misspelt one, stays.

A server given with `--endpoint` is known to this run only. Saved as the model of
a file that does not name that server, it would stop the next start, so it is
refused. The same holds for llama-swap, unless the file is on llama-swap without
an address already.

## 7. Finding the model a person typed

A typed name is `provider/modelId` or a bare `modelId`. An exact `provider/modelId`
is tried first. A model id may itself hold a `/`, as in `org/model`, so a name with
a `/` that matches no listed model that way is then tried as a bare id. Last, both forms are
tried without regard to case. A bare id that is on more than one server means the
one on the active provider, and nothing when it is not there.

Only the server that matters is asked for its list: the one the model is known to
be on, or the one the name starts with. All are asked only when neither is known.
So a computer that is asleep does not hold up a switch to another one. A known
model is returned without asking, unless the caller sets `refreshKnown`. When a
server cannot be reached, the caller still gets the models that are known.

## 8. When the server behind a model fails

SPEC.md §11.1 says what Carto does. These are the details behind it.

A llama.cpp server that crashes ends its process, and llama-swap starts another on
the next request. A Strata server stays up while its engine is gone. It restarts
the engine itself and answers 503 meanwhile, or refuses after a few deaths.
llama-swap sees a healthy process and never replaces it. Its cache and its state
are also the ones the fault left behind.

**"Wait" is not "broken".** A full queue, a rate limit, a server that is starting
and a card that another program holds all say to wait. An unload would only start
the load again.

**An engine that dies during an answer.** The Strata server then writes an error
object into the stream it already began. pi reports that object's text alone, with
no status. Nothing in it reads as a server error to pi, so the words are the only
sign.

**An overflow** is the request's fault, and a collapse answers it.

**Who waits.** The wait is kept for each address, in the session's own copy of the
registry (`withBackendRecovery`). Every later request of that session to the same
address waits for an unload that is still under way. A request to another server
does not wait, and neither does a session opened later, for example after a
collapse. An unload that fails is ignored, and the request goes on as it
would have: llama-swap may be gone, the unload may take too long, or a bare
llama-server has no such route. The retry is still pi's.

## 9. A pause holds the response body

pi-ai starts to read from the network as soon as the provider is called, and
buffers events in memory. Not pulling from its event stream would therefore only
buffer the whole reply. So the gate sits at the response body. The `fetch` that pi
hands the provider is wrapped, and the provider gets a body whose `pull()` waits
while the gate is closed. Nothing then reads the socket: the kernel's buffers
fill, TCP pushes back, and the server stops in the middle of a token. This, and
only this, is the pause. Opening the gate lets the same `pull()` go on with the
same HTTP response, token for token. There is no second request, and nothing is
replayed.

`options.fetch` is pi's own request option for this
(`ProviderRequestOptions.fetch`). Nothing about the request changes on its
account, only the body that comes back.

**Nothing to hold.** When no body is in flight, `freeze` changes nothing. The pause
then lands on the round of tool calls: it ends the run (SPEC.md §9), and the agent
starts nothing of its own.

**Letting go.** `abandon` is not a pause. It lets go of every body. It does not
stop the run. The run ends aborted only when it is stopped as well. With `abandon`
alone pi sees a broken stream: with llama-swap it sends the request again, and
Carto asks the server to unload the model; with an Anthropic model the reply
fails. So it is only for the paths that stop the run: a line sent in the mode
`now`, `^x`, and a collapse. They abort the run first (`interruptRun`). The error
has the name of an abort, but pi calls a reply aborted only when the run was
stopped. The server may be gone already when a body is let go of, and that is no
error.

**A chunk that was being read.** A read already in flight when the pause lands
comes back with the server's next token. Handed on at once, it would let the reply
creep one token past the pause. So a chunk is kept (`held`), and is handed on only
after the gate is seen open. After that `pull` returns: the consumer pulls again
when it wants more, and to loop instead would go on reading upstream.

**A waiter registers first and then checks the gate again.** The gate can open
between the check in `pull` and the registration. A waiter registered after its
signal was used up would sleep forever. To resolve early is safe: `pull` loops
back, and waits again if the gate is still closed.

**Where it sits.** There is one gate for each session. It covers every conversation
the session serves, because the registry the harness gets is gated once: the
agent, its tasks and its hooks all pass through it. It is not on the provider
object, because every session shares that one (`configuredModels` builds it once).
A wrapper there would outlive the session that froze it, and would wrap twice
after a collapse. Authentication, the list of models and the refresh stay the
registry's own.

## 10. A reopened request goes to the model of now

A generation can be reopened after its preparation was committed and before its
request started. Its checkpoint still names the old model, even though the agent
document has been updated. So a lookup of a model on the provider of the current
selection gives the current selection, with its capacity and endpoint, and not the
stale id of the checkpoint. This is for each session, and never changes a stream
already in flight. A checkpoint that names another provider is not changed.

## 11. The figures of a request

The rate of reading a prompt counts only the tokens that were computed. Without a
cache count from the server, cached tokens cannot be told from freshly computed
ones, so that split is neither drawn nor timed.

## 12. The oldest Node and SQLite

Both are checked before a Brain is opened. SQLite is asked for its own version: on
Termux, Node loads a shared library that changes without Node, so the version Node
was built with proves nothing. `node:sqlite` is loaded only after the check of
Node, because an older Node may not have that module.
