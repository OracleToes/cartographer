# The head can hold the Atlas as an index — ways it could break (unfixed list)

Feature branch: `feature/atlas-index` (2026-12-18). Why: in the VoidRoids run (Qwen4 35B, 5 days, 811 collapses) the head was about 27,000 of 131,072 tokens and the Atlas about 21,000 of that, in 18 nodes; each context started 20–46% full before any work. The agent archived nodes to make room, and 222 of 240 nodes are gone.

What is true now (SPEC §2.1, §3.2, §5.1, §7, §8):
- Global config `atlasMode`: `"full"` or `"index"`; anything else is refused by name. When this feature was merged the default, also when absent, was `"full"`; since 2026-12-19 it is `"index"` (`docs/atlas-index-default-breaks.md`). It is read at start and holds for the session. Every head is built in it: the first head, the collapse's head, the collapse tool's head limit, the state's after-collapse forecast, and a head rewritten in the middle of a context.
- An index entry (`atlasIndexLines`, `src/domain/projection.ts`): the header line; the first text line, cut at 200 characters; `… N lines, ~T tokens in all: read A12`; the link and attach lines that still name something. A node of one short line, and a pinned node, is the full unit. The group title says it is an index.
- `read A12` returns the whole node in both modes; `atlas({handle})` with nothing else returns it and writes nothing (`src/runtime/tools.ts`).
- An Atlas node can be pinned. The agent: `pin A12` or `pin` on a read of it; a `collapse` call removes the pin unless `keep` lists it; in full mode it writes nothing. The person: `p` on the node's row in the Context view, or on a read of it; in both modes it holds the node against the agent's archive and delete.
- Words only in index mode: one paragraph in the system prompt (`cartoInstructions`), and additions to the `atlas`, `read`, `pin` and `collapse` descriptions. In full mode the prompt and every tool description are byte for byte what they were.
- Measured on a copy of the VoidRoids Brain: head 30,745 → 11,748 tokens, Atlas 21,061 → 2,064. Chat (8,338) is then the largest part.

What each test catches:
- `test/projection.test.mjs`
  - "a head built without an Atlas mode, or in full mode, has the bytes it always had": the index work changing a full head.
  - "an index head holds each Atlas node's header, first line, size and links, and a short node whole": an entry that carries later lines (no saving), drops the way to read it, or changes a node that needs no cut.
  - "an index entry leaves out a link to a record that is gone; a read of the node and a full head still show it": a line per dead link in the index; the fix reaching the full unit.
  - "an index head parses back into its Atlas entries, and a node's later lines cannot pose as a header or a part title": the Context view losing the Atlas of an index head.
- `test/02-r4-config.test.mjs`
  - "atlasMode is \"full\" or \"index\", anything else is refused by name, and it survives loading and model changes": a typo read as a mode; the setting lost when the model is switched.
  - "with atlasMode index, the first head, the collapse tool's head limit and the head after a collapse are all the index": the mode reaching one head and not another; the mode reaching the head but not the prompt and the `atlas` words.
  - "with atlasMode index, the state's after-collapse forecast is the index head's size": the agent told a collapse would not help, because the forecast costed the full Atlas.
  - "without atlasMode the head holds every line of every Atlas node": the index tests passing because the head is not sent at all; index words in a full session.
  - the head-rewrite test after it: one key press by the person putting the whole Atlas back until the next collapse.
- `test/01-live-session.test.mjs` "read with an Atlas handle returns the node; an unknown or deleted handle says so; only an index head's description names it": `read A2` failing as a missing file; a real file named `A2` shadowed; the index words leaking into full-mode tools; an index `keep` that never says it takes a node.
- `test/person.test.mjs` "only an index session's instructions say the Atlas is an index to read from": no word that entries are cut; the paragraph in a full-mode prompt.
- `test/03-collapse.test.mjs` "an index head holds a pinned Atlas node whole; `keep` keeps the agent's pin, a collapse without it removes it, and the person's pin stays" and "an Atlas pin survives an update, yields to the person's pin, comes off with unpin, is not written under a full head, and only the person's moves to the archive": a pinned node still shown as an entry; a `collapse` keeping a pin `keep` did not list, or dropping one it did; the agent removing the person's pin; an update dropping the pin.
- `test/state-block.test.mjs` "Atlas pins reach the agent through the state…": the state not listing the pin, or not saying the person's cannot be retired.
- `test/ui-views.test.mjs` "the person's `p` on an Atlas node: pins it over the agent's pin and mark, shows on the Context row, and `p` on a read of the node pins the node, not the read": the person's `p` writing a read pin that goes stale; the row not showing the pin. (In the Atlas and Ledger books `p` still does nothing; the pin is placed from the Context view.) Fifteen mutations of the built code are each caught (`.scratch/carto/mutate-h4.sh`, not in the repository).

Checked with Qwen4 35B (headless, `atlasMode: "index"`, a small Python project in its own git, 2026-12-18), five sessions in all:
- Read path, before the prompt paragraph existed (one session): asked to go on with a step whose details were below the node's first line, Qwen called `read A2` and built from it.
- Pin path (two sessions): told to pin the step node and collapse, Qwen called `pin A2` and `collapse` with `keep: ["A2"]`; the next head held A2 whole; it built every detail without a read. In one of them, with no collapse forced, it called `pin A2` and `read A2` in one round.
- With the final words (two sessions). The plain task (add two functions with tests): one collapse, the context began 3.9% full, no tool error, and no Atlas read because no node was cut. The prepared case (the message was only "Go on with the next step."; the function names and behaviour were below A2's first line): the first two calls were `read A2` and `read A1`; all four hidden details were built right; it noted the result on A2 with `append`, not `text`. One tool error, not from this feature: it tried to close the collapse's next-step record.
This shows the paths work on a task with two nodes. It does not show how the index holds up over many collapses or with many nodes; the benchmark against full mode is for that.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the reporter's estimates.

| # | Way it could break | Likelihood |
|---|---|---|
| 1 | The index is only as good as a node's first line. Nodes written before the index often begin with a line that says nothing about the content (VoidRoids: "Standing order (momo C374): keep this map current…"). The agent then reads many nodes to find one, or reads none | high |
| 2 | The agent rewrites a node with `text` from its index entry alone and loses the rest. Nothing refuses it; only the prompt and the `atlas` description say to read first, and `append` is the safe path | medium |
| 3 | The agent acts on a first line as if it were the node, without a read | medium |
| 4 | A person's or an automatic collapse has no `keep`, so it never removes the agent's Atlas pins; many such collapses in a row let the index head grow | low |
| 5 | The agent may rewrite the text of a node the person pinned; the pin holds only against archive and delete | medium |
| 6 | The person's pin shows in the head only after the next collapse (the head is frozen); the status line says so, the Context row shows the pin at once | low (by design) |
| 7 | The person's pin replaces the agent's; when the person unpins, the agent's pin does not come back | low |
| 8 | A session reopened on a live generation keeps its frozen head's mode until the next collapse or head rewrite. A config change needs a restart of Carto | low |
| 9 | In full mode an agent pin left from an index session stays on the node (unseen) until a `collapse` call's `keep` drops it | low |
| 10 | An old Brain with a stray `pinned` field on an Atlas node would show it whole, and hold it against the agent if the value is `"user"`. The VoidRoids Brain has none | low |
| 11 | `offset` and `limit` with an A handle are ignored without a word; a very large node is returned whole | low |
| 12 | `atlas({handle, title: <the same title>})` is still a write and moves the node's date, so its unit changes at the next collapse | low |
| 13 | The first line is cut by code points, not grapheme clusters: a cut can fall inside a composed character | low |
| 14 | Only a cut entry drops `(gone)` lines; a one-line node keeps them, so the two forms differ | low |
| 15 | `p` on an Atlas row now pins in full mode too (before: a status line that said there was nothing to pin). A person who presses it by habit holds a node against the agent without meaning to | low |
| 16 | A read of an Atlas node that the person pinned before this branch is still a stale read pin, not a node pin | low |
| 17 | The person's key press is tested through `toggleAtlasPin` and the Context view's key routing, not in a live terminal | medium |
| 18 | Qwen lists one-line nodes in `keep` (seen twice). The pin is harmless: the node is whole anyway | low |
| 19 | With the Atlas small, Chat is the largest part of the head (VoidRoids: 8,338 of 11,748). The index does nothing for it | medium (not this feature's) |
