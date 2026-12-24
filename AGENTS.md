# AGENTS.md

How to work in this repository, for coding agents that work on Carto from outside.
The person is `OracleToes`, also `Momo`; the git history has both names. They own
the project.

Carto, the agent this project builds, does not use this file: its context is
short by design. If you are Carto and you have read it, record in your Atlas that
it is not to be read, then collapse to remove it.

## 1. Authority

1. **The person, in conversation.** What they say outranks every document here.
2. **`SPEC.md`.** Earlier agents wrote it as their interpretation of what the
   person wants, and the code is built against it. Use it to learn what Carto
   should do today. Do not quote it as the person's own word: where it seems to
   miss their intent, say so. When a decision of theirs changes what Carto does,
   change the spec, the code and the tests together.
3. **This file.** How to work.
4. **Other `docs/`.** Plans, notes and breaks lists. A plan is a proposal. Mark an
   overtaken plan as superseded.

## 2. Links and dependencies

| Source | Given by | Why it is here | In use |
| --- | --- | --- | --- |
| [pi — `packages/tui`](https://github.com/earendil-works/pi/tree/main/packages/tui) | person | Terminal rendering, layout, focus, editors, scrolling, overlays, key parsing | `@earendil-works/pi-tui` 1.11.0 |
| [pi — `packages/durable`](https://github.com/earendil-works/pi/tree/main/packages/durable) | person | Durable conversations, tasks, tool calls, sleeps, resumes, retries, SQLite storage | `@earendil-works/pi-durable` 1.11.0 |
| [pi — `packages/ai`](https://github.com/earendil-works/pi/tree/main/packages/ai) | person | Models, providers, tool validation, streams, usage, provider errors | `@earendil-works/pi-ai` 1.11.0 |
| [pi — `packages/chord`](https://github.com/earendil-works/pi/tree/main/packages/chord) | agent | pi-durable's own substrate — documents, store, SQLite facade (`sqlite/node`) the Brain store is built on | `@earendil-works/chord` 1.11.0 |
| [pi — `packages/schema`](https://github.com/earendil-works/pi/tree/main/packages/schema) | agent | Tool parameter validation for the product tools (`defineTool` arguments) | `@earendil-works/pi-schema` 1.11.0 |
| [darrenburns/posting](https://github.com/darrenburns/posting) | person | Inspiration for the terminal layout only: keybinding bar, action registry, overlays. Not a dependency and not a port target | reference only |
| [canop/broot](https://github.com/canop/broot) | person | Inspiration for the tree view only: how a whole hierarchy is made readable in one pane. Not a dependency and not a port target | reference only |
| [eliaskg/pi-prefill](https://github.com/eliaskg/pi-prefill) | person | Reference for live prefill progress (`return_progress`, `prompt_progress`, delta-based rate and ETA). Not a dependency and not a port target | reference only |
| [dimk90/pi-context-view](https://github.com/dimk90/pi-context-view) | person | Inspiration for a sidebar context visualization; the person requested a vertical stack, not its grid. Not a dependency or a port target | reference only |
| [tomooshi/condensed-milk-pi](https://github.com/tomooshi/condensed-milk-pi) | person | Evaluated for context compression and bash output filtering; not adopted (retroactive masking conflicts with Carto's short-generation collapse model) | reference only (not adopted) |
| [dense-analysis/ale](https://github.com/dense-analysis/ale) | person | Reference for asynchronous linting and diagnostics in projects Carto works on | reference only |
| [turri-oss/turri](https://github.com/turri-oss/turri) | person | Reference for regenerative coding, ***plain specifications, and orchestration | reference only |
| [Biome](https://biomejs.dev) | agent | Lint rules for TypeScript, JavaScript and JSON: `npm run lint`, and in an editor that runs Biome. Its formatter is off, because the code is formatted by hand (`biome.jsonc` says why) | `@biomejs/biome` 2.6.12 (dev) |

- When the person gives a link, record it here in the same turn. A link that is
  only in a chat gets lost.
- `Given by` is factual: `person` means they supplied it, `agent` means an agent
  found it.
- Before you write behaviour, look for it in `node_modules/@earendil-works`. If a
  package has it, use it. If one nearly has it, say why it does not fit. An earlier
  hand-built terminal layer duplicated `pi-tui`; this rule prevents a repeat.

### Model references

- [nokeepai Inkling-2-Mini-Unbound GGUF](https://huggingface.co/bartowski/nokeepai_Inkling-2-Mini-Unbound-GGUF) — person; model under investigation for a llama.cpp grammar-stack error. This is a reference, not a project dependency.
- [Mythos-nano](https://huggingface.co/squ11z1/Mythos-nano) — person; model for discussion of tool-free reasoning alongside Carto. This is a reference, not a project dependency.
- [Pack of Pups](https://loyal.ai/packofpups) — person; 35B ternary mixture-of-experts model, run on the phone (Termux) as a local server for Carto. Measured there on 2026-12-21: reads about 4 tokens/s, writes about 2. This is a reference, not a project dependency.

## 3. What the person's words mean

- **Question**: a request for information. Answer it. It is not a request to
  change anything, also when it is about something that looks wrong. Offer the fix.
- **Assumption**: something they assert that may be wrong. Check it, and tell them
  plainly what is true. Checking it is not permission to change anything.
- **Statement**: context they share. It asks for no action.
- **Request**: work to do. Do it.
- **Intent**: what they want to be true, once they have said it or agreed with your
  restatement. Until then it is your inference; call it that.
- **Confirmed**: they agreed to the thing you named, and understood it. Choosing an
  option counts. If they do not answer a question twice, use your recommendation,
  say that you did, and do not ask again.
- **Vague**: a word such as `usable` that they know is under-specified. If its
  meaning changes what you build, ask what it means here.
- **Discussion**: back and forth between the two of you, not a list of options or a
  long argument presented as agreement.
- **Sensible**: proportional.
- **Stage 1, 2 and 3 decisions**: stage 1 is fundamental, because other choices
  depend on it; stage 2 is features and intent; stage 3 is polish. Settle them in
  that order.

Ask the person before you settle a stage 1 decision or a matter of their taste, and
before you add or remove a feature they did not ask you to. Taste is how Carto looks, sounds and feels to use: the
interface, its wording, and how the agent speaks and behaves. Decide the rest
yourself, technical choices included, and say what you decided.

## 4. How to work

- Work on a branch. Commit and push it as you go, and merge to `main` when the work
  is done and `npm test` passes. Never force-push.
- Leave files you did not make, such as the person's untracked notes in `docs/`, out
  of your commits.
- When you find something wrong outside the task, report it; do not slip the fix in.
- Say what you actually think. Do not flatter, praise without cause, or soften the
  truth; if the person is wrong, tell them what is true.
- Report what you saw. Say that something works, or is tested, only after you have
  seen it work or seen the test pass. If you were wrong, say what you claimed and
  what is true.

## 5. Tests

`npm test` builds the project and runs the whole suite. It must pass before you
report work as done. Run it, or one test file after a build, whenever the result
helps you during the work.

- **The build and the suite together have a time limit**, `BUDGET_MS` in
  `test/guard.mjs`. A run that reaches it is stopped, and that is a failure. Make the
  slow test faster or remove the one that earns least. The limit is the person's to
  change; do not raise it or exempt a test.
- If a timing test fails or the run is slow, look at the load on the machine and run
  it again before you change a test.
- `npm test -- --no-limit` is for the person's phone (Termux), which may not meet the
  limit. It does not count as a pass for your work.
- Before you trust a new test, break the code on purpose and see the test fail.
- `docs/tests.md` says what a test must earn. Remove tests that do not, but never
  the only guard for a real break.
