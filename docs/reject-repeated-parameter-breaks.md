# A call that repeats a parameter is refused — ways it could break (unfixed list)

Feature branch: `feature/reject-repeated-parameter` (2026-12-18). Why: in the VoidRoids run (Qwen4 35B, 5 days) three `chat` calls reached the Brain with one message written several times, the copies joined by `\n</parameter>\n<parameter=text>\n`. The model wrote the `text` parameter more than once and the server's parser kept everything up to the last closing tag as one string. One record (14,421 characters, the message 7 times, about 4.3k tokens) stayed in the head and was shown to Momo; in another the second copy was only `noop`, so the copies are not always the same and the first one cannot be taken as what the model meant.

What is true now (SPEC §7):
- Every tool the agent has is wrapped by `refusingRepeatedParameters` (`src/runtime/tools.ts`): the tools from `createTools`, and `bash` where the extension lists the tools.
- Before the tool runs, every string in its arguments (inside lists and objects too) is matched against `</parameter>`, optional white space, then `<parameter=` or `<parameter name=`. A match is an error: "This `chat` call was malformed: `text` holds the markup `</parameter><parameter=text>`, so the parameter `text` was written more than once. Nothing was done. Send the call again with each parameter written once."
- Nothing is written to the Brain and nothing runs.
- Not checked: `read`, `edit`, `create` (file text) and `bash`'s `command` (a shell line). `bash`'s `job` and `until` are checked.

What the test catches:
- `01-live-session.test.mjs` "a call whose argument repeats a parameter is refused and writes nothing…": the guard removed from `createTools`; a refused call that still writes a Chat, Ledger or Atlas record or requests the collapse; the seam missed inside a list or in the `<parameter name="…">` form; the two tags apart in prose refused; `create` content or a `bash` command refused; a `bash` argument other than `command` not checked; a refused call reaching the tool.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the builder's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | The model answers the refusal with the same malformed call, again and again: the repeat comes from its sampling, not from a choice, and the refusal cannot change that. Each round costs the whole message once more in the transcript | medium | builder |
| 2 | An agent working on a tool-call parser (or on this harness) cannot write the seam in `chat`, `atlas` or `ledger` text; it must describe it or put a character between the tags. The error does not say this | low | builder |
| 3 | Other degenerate forms pass: a parameter repeated in another server's markup (`<arg_value>`, `<|tool_call|>`, JSON with a doubled key, where the parser keeps the last), a value that ends with a stray `</parameter>` and no opening tag, the text repeated with no markup between the copies | medium | builder |
| 4 | A file written with `create` or `edit` whose content is a repeated parameter is written as sent: the exemption that lets file text hold markup also lets the fault through there | medium | builder |
| 5 | `bash` is wrapped where the extension lists its tools, not inside `bashTool`. A host that builds `bashTool` by itself gets it unguarded | low | builder |
| 6 | A tool added later and listed beside `bash` without the wrapper is unguarded; nothing fails to tell the builder | low | builder |
| 7 | The message names the top-level argument, not the place inside a list (`archive`, not its third entry) | low | builder |
