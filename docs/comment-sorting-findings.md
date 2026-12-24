# Found while the comments were sorted

The agents that sorted the comments of `src/` (from 2026-12-24) read all the code
under them. This is what they saw and did not fix, because that work changes
comments only. "Reproduced" means that somebody ran it; the rest was read in the code.

## Bugs

| # | Where | What is wrong | Seen how |
| --- | --- | --- | --- |
| 1 | `src/ui/tree-view.ts` `handleMouse`, `startAt` | After a search, a click on another file does not hold: the next walk of the project puts the cursor back on the best match. This also happens when `>` has already ended the search, because `startAt` does not clear `onBest` | reproduced twice |
| 2 | `src/runtime/gitignore.ts` `loadIgnoreFile` | One bad line, such as `[z-a]`, drops every rule of that ignore file, so ignored folders appear | reproduced twice |
| 3 | `src/runtime/gitignore.ts` `parseRuleLine` | Spaces at the end of a line are kept, and a backslash is a plain character. git strips the spaces and takes the backslash as an escape | reproduced twice |
| 4 | `src/runtime/workspace.ts` `isImageFile` | Any file that starts with `BM` counts as an image, so a text file that starts "BMW notes" cannot be pinned. pi's `isBmp` is stricter | reproduced twice |
| 5 | `src/runtime/process-tree.ts` `listFromPs` | Where the process list comes from `ps` (macOS, BSD), no process is seen to hold a terminal, so a stray tmux server or editor is not protected. SPEC §7 and ADR 0002 §3 and §4 promise that it is | read, confirmed by a second agent |
| 6 | `src/runtime/anthropic-model.ts` `anthropicCredentialInEnvironment` | With only `ANTHROPIC_IDENTITY_TOKEN` and the two ids set, Anthropic models are listed, but pi-ai finds no credential | read, confirmed by a second agent |
| 7 | `src/runtime/stream-freeze.ts` | If the reader cancels a held body, the gate stays closed until `resume` or `abandon` | read |
| 8 | `src/runtime/model-telemetry.ts` `markResponded` | An error answer uses up the one `onResponse` of a request, so a good answer to a retry inside it is not reported | read |
| 9 | SPEC §5.4, `src/runtime/tree-handles.ts` | "Never on a timer" is not true: while the Tree is open, the app's live timer refreshes it, and that retires missing handles | reproduced: a refresh retired the handle; the timer was read |
| 10 | `src/domain/state-block.ts` `renderStateBlock` | The clause `pinned ~N` should be absent when nothing is pinned, but the caller passes the size of an empty list, which is 1. So the block always says `pinned ~1` | reproduced |
| 11 | `src/runtime/collapse.ts` `rewriteHeadSnapshot` | It reads every pinned file again, so an apply-now can change files that the person did not touch. SPEC §4.1 says the bytes before the changed entry stay. It also brings in Atlas notes and file pins that are newer than the freeze, against SPEC §5.6 | reproduced |
| 12 | `src/runtime/projection-files.ts` `writeSnapshot` | A crash between the two renames of a rebuild in place leaves the new head beside the old sidecar. The transcript pairs Chat by position, so the records after a missing one would get the wrong id (this last part was only read) | reproduced with a forced failure of the second rename |
| 13 | `src/runtime/live-session.ts` `openLiveSession` | The first head gets no `fileHandles`, so its pinned files show a bare path, also when they have an `F` handle | reproduced |
| 14 | SPEC §5.3, `src/domain/state-block.ts` `gatherStateInput` | The spec says that the state lists every entry with a mark. Marks on archived and on ephemeral items are not listed | reproduced for a pinned item; read for archived ones |
| 15 | `src/ui/app.ts` `syncContextView` | **The Context view can show wrong `X` handles, and the agent can then keep the wrong item.** The app numbers the entries after `wireOrdered` has dropped those that send nothing; the transcript and the agent number the whole log. Causes: a reply that is interrupted or fails after it began, also by "send now"; and an omit that removes the last remaining part of an agent message (a lone `chat` call included), a skill page or a restored message. When the dropped entry had `X` numbers, the `X` handles after it are too low until the next collapse. In a test the view said `X4` for item `X5`; the agent called `collapse` with `keep: ["X4"]`, got no error, and the item was not in the next head. `archive` and `delete` refuse an `X`. The person's own keys act on the right row, but a handle that the agent names can lead them to the wrong one | reproduced with real sessions, without the terminal; **fixed on 2026-12-24** (merge 594ca4c) |
| 16 | `src/ui/context-view.ts` `ContextView.build` | The stand-in for a missing result gets an invented handle, a count of the result rows. It can repeat a real handle: two rows said `R2`. It also happens while a tool runs, with nothing omitted. SPEC §5.4 says that the stand-in for an omitted result has none | reproduced; **fixed on 2026-12-24** (merge 594ca4c) |
| 17 | `src/ui/context-view.ts` | SPEC §8 says that the state row is highlighted for a waiting pin that has no row of its own, such as a file. In the app no row is | reproduced |
| 18 | `src/ui/app.ts` | The hint of the Context view's pin command says "Atlas and Ledger are pinned only in the archive". That is false for the Atlas | read by two agents |
| 19 | SPEC §6.3 | It says that the tree is shown without handles when their table cannot be read. The handles read before stay on their rows | reproduced |
| 20 | `src/runtime/gitignore.ts` `globToRegex` | `[]a]` is a class of `]` and `a` in git, and matches nothing here. `x/p**q` matches `x/p/q` here, and not in git | reproduced |
| 21 | `src/ui/app.ts` `generationHandles`, `liveCardsOf` | A streaming card shows no handle, because the numbering and the card use different keys | reproduced in the app; **fixed on 2026-12-24** |
| 22 | the same functions | While a tool runs, its card shows the next free `X`, for example `X3`, when its call landed as `X2`. The next item will be `X3` | reproduced in the app; **fixed on 2026-12-24** |
| 23 | `src/ui/context-view.ts` `handleInput` | In the single pane, `h` on an open entry goes to the heading and leaves the entry open. In the Tree `h` closes an open folder | reproduced |
| 24 | `src/ui/transcript.ts` `panelText` | The transcript's border does not show that `!` is armed; the Context view's does | read |
| 25 | `src/runtime/headless.ts` `command` | **`/wipe confirm` can delete the Brain after other commands came in between.** `/wipe`, then X, then `/wipe confirm` still wipes, for X = `/scratch clear`, an unarmed `/scratch confirm`, an empty `/steer`, `/pause x`, and `/resume` during a run. SPEC §6 says that the confirmation must be the next nonempty line. The same holds the other way round: `/scratch clear`, then `/wipe`, then `/scratch confirm` still clears the scratch folder | reproduced with the real program; the case of `/resume` through `runHeadless` with a fake model; **fixed on 2026-12-24** |
| 26 | `src/runtime/headless.ts`, main loop | Command lines do not go through `exclusive`. A `/model` typed during an automatic collapse may fail, or leave headless and the new session on different models | reproduced |
| 27 | `src/runtime/headless.ts` `wipeSession` | `resetProjectBrain` does not return the new decision about the scratch folder, so headless keeps the old one | reproduced |
| 28 | `src/runtime/live-session.ts` `pauseOrGoOn` | Nothing checks `paused` when a rest wakes, so the agent works while the person sees "paused". SPEC §9 does not say what should happen | reproduced; also row 13 of `docs/failed-run-breaks.md` |
| 29 | `src/runtime/live-session.ts` `queuedInputs` | A queued wake counts as a message of the person, so the number of dropped waiting lines can be too high | the count reproduced, with a rest made by hand; the printed line was read |
| 30 | `src/runtime/live-session.ts` `applyEphemeralActionNow` | A live delete that failed is reported as "gone", so the person reads that the item is no longer there | reproduced with a write that was made to fail |
| 31 | `src/ui/archive-view.ts` `handleOfRow` | It looks for `record.handle`, which no type has and nothing writes. So a pin shows the last part of the id, such as `P x0` or `P r`, which is not unique. SPEC §5.4 names a pin by its entry's handle | reproduced |
| 32 | `src/runtime/collapse.ts` `rewriteHeadSnapshot` | The Atlas mode comes from the session's config and not from the snapshot. After a restart with another `atlasMode`, an apply-now changes the whole Atlas part of a frozen head | reproduced in the function |
| 33 | the same function | It finds `F` handles by a scan of the raw head text, so a line inside a pinned file or a Chat record can match | reproduced |
| 34 | the same function | With a sidecar that cannot be read, the head takes in all Chat, so the model reads messages that are in the body twice | reproduced |
| 35 | SPEC §4, `src/runtime/collapse.ts` `agentPinRemovals` | SPEC says that a lean rebuild removes every pin the agent placed. Its pins on Atlas nodes stay | reproduced |
| 36 | SPEC §7 | It says that a skill's page is below the list. It is below or beside, by width, as §8 says | read by two agents |
| 37 | `src/runtime/skills.ts` `scanSkills` | A `SKILL.md` directly in a root gets the group `..`. A repository that is itself one skill is grouped under its owner only. A linked skill folder is not found | reproduced |
| 38 | ADR 0001 §8, `spillSink` | The ADR (Decided 12) wants a command to fail when its spill file cannot be made. Carto's `bash` only cuts the output, and the command goes on. The ADR now says so; which of the two is right is still open | reproduced |
| 39 | SPEC §7, the `sleep` row | It says that `sleep` is refused once in a run. SPEC §10 and the code say once for each message of the person | reproduced |
| 40 | SPEC §5.1, `src/runtime/carto-extension.ts` `separateFrozenHead` | SPEC moves the head into the first user turn for local providers only. The code does it for every provider | reproduced |
| 41 | `src/ui/app.ts` `submitMessage` | **A line sent while a reply is paused can make the agent answer the old request first.** In every send mode it lets go of the held reply. SPEC §9 says that a steer or a follow-up does not break the stream. In `steer` and `after run`, with llama-swap, pi then sends the old request again after 2 s, so the agent answers the old context before it reads the line, while the notice says "your line is the next thing". With an Anthropic model the reply fails instead, and the line is read at once. In all modes llama-swap is also asked to unload the model. `paused` stays true: the header says PAUSED while the agent works and after it, also when nothing was held, and the next `^v` only takes that off. Headless avoids the second request, because it stops the run (`endPause`) | reproduced in the app; **fixed on 2026-12-24** |
| 42 | `src/ui/help-panel.ts` `helpExtras` | `f1` lists `/help` and `/pause`, but in the terminal app the prompt handles neither, so they go to the agent as messages. `/use` works and is not listed | reproduced |
| 43 | `src/ui/app.ts`, the `pause` command | Its label is made once, at the start, so it always says "pause the run", also when the run is paused | reproduced |
| 44 | `src/ui/app.ts` `performTranscriptRebuild` | A plain-text reply that the person made Chat stays below all later work until a collapse, because its place comes from its time and that of other rows from their entry | reproduced |
| 45 | `src/ui/compose.ts` `composeInEditor` | An editor that a signal stopped counts as having ended well. `editSourceFile` counts it as failed | reproduced |
| 46 | `src/domain/record-editor.ts` `atlasValidator` | It has no `pinned` field, so an edit of a pinned Atlas node in the editor is refused ("unknown field"), unless the person deletes the `pinned` line; then it is accepted and the pin stays | reproduced on the store, not in the app |
| 47 | `src/domain/projection.ts` | The head says "the file is gone or has changed since this pin", but the mark is set only when a collapse could not read the file | reproduced |
| 48 | `src/runtime/brain-store.ts` `decode` | An old Brain without `ephemera` is given an empty one, but one without `files` is not, so a file pin, the head and a collapse all fail | reproduced |
| 49 | `src/runtime/tools.ts` | Some text for the agent says "the person", against the rule in `src/domain/person.ts` that it uses the person's name | read |
| 50 | SPEC §4.1, `src/domain/brain.ts` `mark.clear` | SPEC says that only the person takes off the agent's mark. The code lets the agent take off its own, though nothing does so today | reproduced in the store |
| 51 | `src/ui/frame.ts` `edgeLine` | At a width of 6 a panel's top edge has no right corner | reproduced |
| 52 | `src/ui/tokens.ts` `drawable` | The marks U+200E, U+200F and U+061C pass through. They can change the order in which a line is shown | reproduced; what a terminal then shows was not tested |
| 53 | `src/ui/tokens.ts` `searchMatch` | It has a hex of its own (`#4b540a`) and no role in `palette`, against ADR 0011 §6 | read by two agents |
| 54 | `src/ui/preview.ts` | The preview shows some things that the app does not: a sidebar with 6 files beside a tree with 8, `reading…` in place of a file's text, a tool result with its call's handle, and a pinned item that never appears | reproduced |
| 55 | `src/runtime/live-session.ts`, a collapse by the person | A pause ends with the person's own collapse. The person decided on 2026-12-05 that it should last (`docs/database-plan.md`, question 13). That is not built | reproduced |
| 56 | `src/ui/transcript.ts` tool cards, `src/ui/context-view.ts`, `src/ui/jobs-view.ts` | **The output of a tool reaches the terminal with its control characters.** `printf '\033[2J'` blanks the rows above it, and they stay blank until they are drawn again. Other sequences write over the header, leave the alternate screen, change the title, or fill tmux's paste buffer (with `set-clipboard on`). In the transcript the card must be open; in the Context view the folded row is enough | reproduced in tmux 3.8 with the real screen and views, not in the whole app; the Jobs view only up to its drawn rows; **fixed on 2026-12-24** |
| 57 | `src/ui/frame.ts` `edgeLine` | A right text that fits exactly, with no left text, is not drawn at all. So at exactly one width the figures of the context bar, or the keys of a panel, are gone | reproduced |
| 58 | `src/ui/preview.ts` `previewTree` | Which notes are drawn as stale changes from run to run | reproduced |
| 59 | `src/ui/app.ts`, `p` on a result while its tool runs | The pin takes the placeholder "Tool result unavailable…" under a passing id (`…:-1:r`), so the real result is not pinned. The next stand-in then wears that pin. A `d` mark has the same fault | reproduced |
| 60 | `src/ui/app.ts` `syncContextView` | No test runs it, or any part of `runTui`. A wrong call there passes the whole suite | seen: the bug of row 15 was put back there, and 665 of 665 tests passed |
| 61 | the state footer, `src/ui/transcript.ts` | When a server gives the same call id in two rounds, the footer names the wrong result (`X6 call bash → S1`, while the stamp says `S2`), and the transcript shows the rows "no results" and "no calls" | reproduced in the app with a fake server |
| 62 | the header, `src/ui/app.ts` | After a pause that ended the run, the header says "● held" instead of "● paused" when a message waits | seen in the app, on `main` too |
| 63 | `src/runtime/live-session.ts` `applyOmitNow` | A pause stopped a tool call and a message waits. Taking an item out of the live context then starts the run, while Carto still counts as paused | reproduced with the runtime functions, not in the app; on `main` too |

## Hacks and leftovers

- `src/runtime/jobs.ts`: `readAgentDelta` has a `tailLines` branch that no caller uses. `sendJob` has an empty
  `if (source === "agent") {}`, and only tests send as "agent". `sendJob` builds by hand what `resultOf` builds.
- `src/runtime/stream-freeze.ts`: only tests call `live()`.
- `src/runtime/config.ts`: `loadGlobalConfig` copies every key by hand, so a new key is easily lost.
  `parseBashTimeoutSeconds` and `parseBashMaxWaitSeconds` are near copies.
- `src/runtime/llama-swap-model.ts`: `pick` is written twice, and the Model object is built twice.
- `src/runtime/gitignore.ts` `deeperIgnoreChain`: no caller passes `entryNames`.
- `src/runtime/workspace.ts`, `tree-handles.ts`: the test for "outside the root" is written out in six places.
- `src/ui/tree-view.ts` `pinnedEntries`, `src/ui/tree-rows.ts` `folderAt`: they cut a name out by hand where `basename` does it.
- `src/runtime/projection-files.ts`: nothing calls `sealSnapshot` or `unsealSnapshot`.
- `src/domain/state-block.ts`: in `pendingWord`, `case "unmark"` can never match, and the `upsert` cases are never sent.
  `contextFillLines` builds two "window is unknown" texts that are never shown.
- `src/domain/state-footer.ts` `parseSnapshot` does not check `jobs.leftovers` or `pins.held`.
- `src/domain/`: the default capabilities are written three times, and the vision and scope lines twice.
- `src/ui/context-view.ts`: `ContextWorkItem.callId` and `.tool` are never read, `PromptNode.payload` is only written, and only
  tests use `nodeFor`. `build` strips a `work-` prefix that no id has.
- `src/ui/transcript.ts`: nothing calls `snapshot()`. Several functions build and parse string keys (`turn:`, `card:`, `chatblock:`).
- `src/ui/prompt-handles.ts`: `PromptHandles.pin` is not used, and `object` and `isObject` are nearly the same. `contextResultText`
  returns "" for string content, and `transcriptResultText` handles it. `shapeOf` takes a label apart again that the code put together.
- `src/runtime/collapse.ts`: `newGenerationId` has a `.replace("T", "T")`. `readGenerationEphemera` has its loop over calls
  twice and shares queries with `readGenerationHandleTotals`. `stablePartKeys`, `safeResolve` and `mtimeOf` are copies of
  helpers elsewhere. Only a test passes `carriedTexts`. `unlinkIfExists` hides every error.
- `src/runtime/collapse.ts` `renderReadSlice`, `formatReadSize`, `READ_MAX_*`: copied by hand from pi-durable, which does not
  export them.
- `src/ui/atlas-view.ts` and `src/ui/ledger-view.ts` are near copies.
- `src/runtime/brain-store.ts` `compact()`: nothing in `src/` calls it, so the Brain's file is never made smaller.
- `src/runtime/live-session.ts`: only tests call `takeCollapseRequest`. The code around `omitQueues` is written three times.
- `src/runtime/carto-extension.ts`: nothing calls `staleHandles`, and only tests call `renderLiveStateBlock`. The second
  `createJobTable` fallback can never run. The test for "cut off" and the merging of `details` are written twice.
  `RESULT_MAX_BYTES` and `RESULT_MAX_LINES` copy pi-durable's defaults by hand. `gatherStateInput` also sets a session field
  that the head limit depends on. `staleFileHandles` allows 50 ms with no reason given.
- `src/runtime/tools.ts`: nothing reads `ToolSession.generation`. No caller passes "dir" to `handleOfTouched`. The lookup of an
  Atlas node by its handle is written twice. `sleep` is filtered out of the tool list in two places.
- `src/ui/app.ts`: the Context view's `onTogglePin` and
  `onWithdrawMark` have branches that do nothing. "Stop the TUI, run the editor, resume" is written about seven times.
- `src/ui/palette.ts`: the three confirmation classes are near copies. Nothing calls `commandLabel` in `src/ui/commands.ts`.
- `src/domain/brain.ts` `mark.set` and `src/domain/archive.ts` `setArchiveMark` let the agent replace the person's mark. Only
  `collapse` in `src/runtime/tools.ts` prevents it for Brain records, and nothing of the agent calls the archive one.
- `src/domain/`, `src/runtime/brain-store.ts`: only tests or nothing use `ArchiveApplied`, `restore` in `archive.ts`,
  `handleTableFor`, `readChat` and `HandleNumbering.lastId`. `writeArchiveRows` writes every row again each time.
- `src/domain/chat-identity.ts` `personChatBindings`: a restored message can be bound to a free Chat record with the same text.
- `src/ui/screen.ts` `selectTextOnly`, `src/ui/tokens.ts` `drawMarkdown`: they replace private methods of pi-tui (see
  `docs/mouse-copy-breaks.md`, row 8).
- Nothing uses `rawPalette`, `kindTint`, `ruleLine` and `tokens.dim` (`src/ui/tokens.ts`), `PreviewOptions`
  (`src/ui/preview.ts`) or `TokenBarView.setParts` (`src/ui/context-bar.ts`).
- `src/ui/app.ts`: `transcript.onTogglePin` calls `syncContextView` before a pin, and nothing needs that. The empty transcript
  also advertises `/help` (`src/ui/transcript.ts`), see row 42.

## What a type, a test or a lint rule could hold

- A test that the names in `anthropicCredentialInEnvironment` are those that pi-ai reads.
- A test that every key of `GlobalConfig` survives `loadGlobalConfig`.
- A type for a context window that may be unknown, instead of 0.
- `PendingDelete` as a union by `stage`; one base class for `WallError` and `BrainWallError`.
- Better names: `llamaSwapEndpointOverride`, `onNamedProvider`, `modelsForConfig`, `frozen` (`gateClosed`),
  `Rules` (`FolderRules`), `ready` (`takesKeys`), `connectTree` (`setTreeActs`).
- A test that the live block has no `pinned` clause when nothing is pinned.
- A type for `PendingWrite.action`: it would have caught `unmark`.
- A type for a list in log order, so that `promptItemsOf` refuses one that `wireOrdered` made.
- A test that any line after `/wipe` cancels it.
- A test that `renderReadSlice` gives what pi-durable's `read` gives.
- `atlasMode` in the generation's facts, beside `sleep`. A result of its own for a live delete that failed.
- A test that Carto's limits for a result equal pi-durable's defaults, and one for the groups of skills.
- A test that the prompt handles every `/command` that `f1` lists, and that `f1` lists every one it handles.
- One helper that runs an editor, so that a stopped TUI always comes back.
- A test that the editor accepts every field of `AtlasNode`, `LedgerEntry` and `ChatRecord`.
- A test that no text for the agent says "the person" or "the user".
- `ArchivedItem` as a union by `layer`, and `ContextEditJournal` by `kind`.
- A lint rule against hex colours outside `palette` and `greyFills`, and one against pi-tui's `wrapTextWithAnsi` in a view.
- The test at `test/state-block.test.mjs:399` says that `gatherStateInput` writes no session state. It writes
  `collapseBesideHeadTokens`, and the test does not look at it.
