import test from "node:test";
import assert from "node:assert/strict";
import { Editor } from "@earendil-works/pi-tui";
import { enablePromptPathCompletion } from "../dist/ui/prompt-completion.js";
import { selectTheme } from "../dist/ui/palette.js";
import { barTokens, padLine, visibleWidth, tokens } from "../dist/ui/tokens.js";
import { Sidebar } from "../dist/ui/sidebar.js";
import { TokenBarView } from "../dist/ui/context-bar.js";
import { createModelTelemetry } from "../dist/runtime/model-telemetry.js";
import { Registry, stopCommand } from "../dist/ui/commands.js";
import { RunActivity } from "../dist/ui/run-activity.js";
import { previewArchive, previewContext, previewTranscript, previewTree } from "../dist/ui/preview.js";
import { NO_CHAT_RECORD, TranscriptView, createStatusNotifier, formatToolArgs, frozenTranscript, orderTranscript } from "../dist/ui/transcript.js";
import { lengthLine, projectContext } from "../dist/domain/projection.js";
import { ContextView } from "../dist/ui/context-view.js";
import { estimateTokens } from "../dist/domain/estimate.js";
import { ArchiveView } from "../dist/ui/archive-view.js";
import { AtlasView } from "../dist/ui/atlas-view.js";
import { LedgerView } from "../dist/ui/ledger-view.js";
import { emptyBrain } from "../dist/domain/records.js";
import { applyWrite } from "../dist/domain/brain.js";
import { contextResultFooter, contextResultRows, promptHandles, promptItemsOf, toolRowHandle, transcriptResultText } from "../dist/ui/prompt-handles.js";
import { personChatBindings } from "../dist/domain/chat-identity.js";
import { renderStateBlock } from "../dist/domain/state-block.js";
import { JumpOverlay, JUMP_TARGETS } from "../dist/ui/jump.js";

/** A rendered line without its ANSI styling, so tests assert on words, not escape codes. */
const plain = (text) => text.replace(/\x1b\[[0-9;]*m/g, "");

test("prompt path completion uses the project root and keeps the editor controls", async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "carto-completion-"));
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "alpha.ts"), "");
    writeFileSync(join(root, "src", "alpine.ts"), "");
    writeFileSync(join(root, "src", "one file.ts"), "");
    let rendered;
    const editor = new Editor({ terminal: { rows: 30 }, requestRender() { rendered?.(); } }, { borderColor: (s) => s, selectList: selectTheme });
    enablePromptPathCompletion(editor, root);
    // Explicit Tab asks pi-tui to render when the asynchronous lookup finishes.
    // Waiting for that signal avoids assuming filesystem work completes in one event-loop tick.
    const complete = async () => {
      const done = new Promise((resolve) => { rendered = resolve; });
      editor.handleInput("\t");
      await done;
      rendered = undefined;
    };

    editor.setText("read ./sr");
    await complete();
    assert.equal(editor.getText(), "read ./src/");

    editor.setText("read ./src/al");
    await complete();
    assert.equal(editor.isShowingAutocomplete(), true);
    assert.match(editor.render(80).join("\n"), /alpha\.ts/);
    editor.handleInput("\x1b[B");
    editor.handleInput("\t");
    assert.equal(editor.getText(), "read ./src/alpine.ts");
    assert.equal(editor.isShowingAutocomplete(), false);

    editor.setText("read ./src/on");
    await complete();
    assert.equal(editor.getText(), 'read "./src/one file.ts"');

    editor.setText("read ./src/al");
    await complete();
    editor.handleInput("\x1b");
    assert.equal(editor.isShowingAutocomplete(), false);
    assert.equal(editor.getText(), "read ./src/al");

    editor.setText("/wipe");
    await complete();
    assert.equal(editor.getText(), "/wipe");
    assert.equal(editor.isShowingAutocomplete(), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("run activity includes autonomous work and stop stays dispatchable before its watch arrives", () => {
  const activity = new RunActivity();
  let stops = 0;
  const registry = new Registry([stopCommand(() => { stops += 1; })]);
  assert.equal(activity.running, false);
  assert.equal(registry.dispatch("\x18"), true, "Ctrl-X is not gated by stale UI activity");
  assert.equal(stops, 1);
  activity.beginSubmission();
  activity.observeRun(true);
  activity.endSubmission();
  assert.equal(activity.running, true, "a resumed or timed-wake run outlives the earlier submission");
  activity.observeRun(false);
  assert.equal(activity.running, false);
  activity.beginSubmission();
  activity.observeRun(false);
  assert.equal(activity.running, true, "a pending submission stays active until settled");
  activity.endSubmission();
  assert.equal(activity.running, false);
});

test("a line already the width is left whole — no ellipsis, no eaten characters", () => {
  // The defect this guards: `>=` sent an exactly-wide line through
  // `truncateToWidth`, which reserves room for its ellipsis, so three
  // characters vanished from the middle of a paragraph that was never too long.
  const exact = "x".repeat(40);
  assert.equal(padLine(exact, 40), exact);
  assert.equal(padLine(tokens.accent(exact), 40), tokens.accent(exact));
});

test("Sidebar renders the transcript, the context, the tree, and both books with counts", () => {
  const sidebar = new Sidebar();
  sidebar.setCounts({
    chat: 3,
    contextTokens: 1250,
    treeDirs: 2,
    treeFiles: 6,
    atlas: 5,
    ledger: 2,
    marked: {},
    stale: { atlas: 1 },
    staleTotal: 1,
    archive: 4,
    archivePinned: 1,
  });
  sidebar.setActiveBook("context");

  const lines = sidebar.render(30);
  const rendered = plain(lines.join("\n"));

  // The workspace's three rows, then the Brain's: names, not old book slugs.
  assert.ok(rendered.includes("transcript"));
  assert.ok(rendered.includes("context"));
  assert.ok(rendered.includes("tree"));
  assert.ok(rendered.includes("atlas"));
  assert.ok(rendered.includes("ledger"));
  assert.ok(rendered.includes("1.3k"), "the context's figure is the compact token count");
  assert.ok(rendered.includes("2/6"), "the tree's figure is folders/files");
  assert.ok(/─ workspace ─/.test(rendered) && /─ brain ─/.test(rendered), "rows are grouped in named panels");
  assert.ok(rendered.includes("layer"), "the archive layer toggle sits in the pane, apart from the books");

  // Check that every line has the exact requested visible width
  for (const line of lines) {
    assert.equal(visibleWidth(line), 30, `Line "${line}" should have visible width 30`);
  }
});

test("Sidebar mouse click switches view", () => {
  const sidebar = new Sidebar();
  let selected = "";
  sidebar.onSelect = (view) => {
    selected = view;
  };

  // Rows are found where they rendered, not guessed: the pane's layout may change.
  const lines = sidebar.render(28).map((line) => plain(line));
  const chatRow = lines.findIndex((line) => line.includes("transcript"));
  const contextRow = lines.findIndex((line) => line.includes("context"));
  assert.ok(chatRow >= 0 && contextRow >= 0, "the rows render at the pane's own width");

  const click = (y) =>
    sidebar.handleMouse({
      type: "click",
      button: "left",
      x: 5,
      y,
      screenX: 5,
      screenY: y,
      width: 28,
      height: 18,
      shift: false,
      alt: false,
      ctrl: false,
    });

  assert.ok(click(chatRow)?.handled);
  assert.equal(selected, "chat");
  assert.ok(click(contextRow)?.handled);
  assert.equal(selected, "context");
});

test("sidebar's ordered prompt strip supports hover, click, grouping, and short screens", () => {
  let height = 26;
  const sidebar = new Sidebar(() => height);
  const node = (kind, handle, label, tokens) => ({ kind, handle, label, tokens });
  const sections = [
    { title: "head", nodes: [node("system", "H", "system prompt", 100)] },
    { title: "body", nodes: [node("person", "C1", "you", 100)] },
    { title: "tail", nodes: [node("state", "B", "state block", 100)] },
  ];
  assert.equal(sidebar.setContextSections(sections), true);
  assert.equal(sidebar.setContextSections(sections), false);
  let lines = sidebar.render(28);
  const strip = lines.flatMap((line, row) => plain(line).includes("███") ? [row] : []);
  assert.equal(strip.length, 10);
  assert.equal(lines.length, height);
  assert.equal(strip.at(-1), height - 2, "the strip runs to the panel's foot");
  assert.match(plain(lines.at(-1)), /^╰─+╯$/, "the bottom row is the border");
  assert.ok(lines[strip[0]].includes(tokens.muted("███")), "head is first");
  assert.ok(lines[strip[5]].includes(tokens.person("███")), "body follows head");
  assert.ok(lines[strip.at(-1)].includes(tokens.warn("███")), "tail is last");
  assert.ok(lines.every((line) => visibleWidth(line) === 28));
  const mouse = (type, y, x = 4) => ({ type, button: "left", x, y, screenX: x + 2, screenY: y + 3, width: 28, height, shift: false, alt: false, ctrl: false });
  const tooltip = () => sidebar.render(28).slice(strip[0]).map((line) => plain(line).slice(6, -1).trim()).join(" ");
  assert.ok(sidebar.handleMouse(mouse("move", strip[0]))?.render);
  let text = tooltip();
  assert.match(text, /head · H · ~100 tok · system prompt/);
  assert.equal(sidebar.pointerMoved(6, strip[0] + 3), false);
  assert.equal(sidebar.pointerMoved(40, 1), true, "moving to another pane clears hover");
  assert.doesNotMatch(tooltip(), /system prompt/);
  assert.ok(sidebar.handleMouse(mouse("click", strip.at(-1)))?.handled, "click fallback does not switch views");
  assert.match(tooltip(), /tail · B · ~100 tok · state block/);
  assert.equal(sidebar.pointerMoved(6, height - 1 + 3), true, "the border is outside the hover target");

  height = 19;
  sidebar.setContextSections([
    { title: "head", nodes: [node("system", "H", "system", 1), node("tool", "Y1", "tool", 1)] },
    { title: "body", nodes: [node("person", "C1", "you", 1), node("reasoning", "X1", "thinking", 1)] },
    { title: "tail", nodes: [node("state", "B", "state block", 2)] },
  ]);
  lines = sidebar.render(28);
  const grouped = lines.findIndex((line) => plain(line).includes("███"));
  sidebar.handleMouse(mouse("move", grouped));
  text = sidebar.render(28).slice(grouped).map((line) => plain(line).slice(6, -1).trim()).join(" ");
  assert.match(text, /2 entries/);
  assert.match(text, /~2 tok/);
  assert.match(text, /system, tool/);
  assert.match(plain(lines.at(-1)), /^╰─+╯$/, "compact layouts keep the bottom border too");
  height = 18;
  lines = sidebar.render(28);
  assert.ok(!plain(lines.join("\n")).includes("███"), "navigation takes priority on short screens");
  for (height of [18, 12, 10]) {
    lines = sidebar.render(28);
    assert.equal(lines.length, height, `the panels end where the pane does at ${height} rows`);
    for (const name of ["transcript", "jobs", "context", "skills", "atlas", "ledger", "tree"]) {
      assert.ok(plain(lines.join("\n")).includes(name), `${name} is there at ${height} rows`);
    }
  }
});

test("the context view follows reordered frozen projection regions", () => {
  let brain = emptyBrain();
  brain = applyWrite(brain, { kind: "atlas.upsert", node: { id: "a", title: "map", text: "map text", links: [], attachments: [], createdAt: 1, updatedAt: 1 } }, 1);
  brain = applyWrite(brain, { kind: "ledger.upsert", entry: { id: "l", kind: "goal", text: "goal text", status: "open", answer: null, createdAt: 2, updatedAt: 2 } }, 2);
  brain = applyWrite(brain, { kind: "file.pin", path: "notes", pinned: "user" }, 3);
  const projection = projectContext(brain, new Map([["notes", "file text"]]), "OracleToes");
  const byId = new Map(projection.parts.map((part) => [part.id, part.text]));
  const text = [byId.get("atlas"), byId.get("files"), byId.get("ledger")].join("\n\n");
  const view = new ContextView();
  view.setData({ brain, projectionText: text, systemPrompt: "", tools: [], transcriptMessages: [], toolWorkItems: [], stateBlockText: "" });
  const kinds = view.promptSections()[0].nodes.map((node) => node.kind);
  assert.deepEqual(kinds, ["system", "atlas", "files", "ledger"]);
});

test("the transcript follows the frozen head and its actions target the same items as context", () => {
  let brain = emptyBrain();
  const record = (id, author, text, time) => ({ id, author, text, createdAt: time, updatedAt: time });
  brain = applyWrite(brain, { kind: "chat.record", record: record("person-1", "user", "same words", 1) }, 1);
  brain = applyWrite(brain, { kind: "chat.record", record: record("person-2", "user", "same words", 2) }, 2);
  brain = applyWrite(brain, { kind: "chat.record", record: record("agent-1", "agent", "frozen answer", 3) }, 3);
  brain = applyWrite(brain, { kind: "ephemeral.pin", item: { id: "kept-result", kind: "readResult", text: "frozen file", entity: { callId: "r", tool: "read", path: "x" }, createdAt: 4, pinned: "user" } }, 4);
  const projection = projectContext(brain, new Map(), "OracleToes");
  const frozenItems = new Map(projection.ephemeralItems.map(({ handle, item }) => [handle, item]));
  // Later Brain changes do not rewrite the head. An unrelated non-head record
  // must not be invented as history, and an unpinned head item is still visible.
  brain = applyWrite(brain, { kind: "chat.update", id: "agent-1", text: "new Brain text", updatedAt: 5 }, 5);
  brain = applyWrite(brain, { kind: "chat.record", record: record("not-in-head", "agent", "not in model context", 6) }, 6);
  brain = applyWrite(brain, { kind: "ephemeral.unpin", id: "kept-result" }, 7);
  const head = frozenTranscript(projection.text, brain, projection.chatIds, frozenItems, "OracleToes");
  const body = [
    { key: 9, entry: { kind: "output", id: "work", sourceId: "g:9:x0", text: "new work" } },
    { key: 3, entry: { kind: "person", text: "live line", recordId: "live-chat" } },
  ];
  const ordered = orderTranscript(head, body);
  assert.deepEqual(ordered.map((entry) => entry.kind), ["person", "person", "agent", "tool", "person", "output"]);
  assert.deepEqual(ordered.slice(0, 3).map((entry) => entry.recordId), ["person-1", "person-2", "agent-1"]);
  assert.equal(ordered[2].text, "frozen answer");
  assert.equal(ordered[3].output, "frozen file");
  assert.ok(!JSON.stringify(ordered).includes("not in model context"));
  const transcript = new TranscriptView();
  const actions = [];
  transcript.onDelete = (part, id, now) => actions.push([part, id, now]);
  transcript.onTogglePin = (part, id) => actions.push(["pin", part, id]);
  transcript.setEntries(ordered);
  transcript.render(100);
  assert.ok(transcript.startSelecting());
  transcript.handleInput("g");
  transcript.markSelected("delete");
  transcript.handleInput("j");
  transcript.markSelected("delete");
  transcript.handleInput("j");
  transcript.markSelected("delete");
  transcript.handleInput("j");
  transcript.pinSelected();
  transcript.markSelected("delete");
  assert.deepEqual(actions, [
    ["chat", "person-1", false], ["chat", "person-2", false], ["chat", "agent-1", false],
    ["pin", "ephemera", "kept-result"], ["ephemera", "kept-result", false],
  ]);
  const context = new ContextView();
  context.setData({ brain, projectionText: projection.text, headEphemera: frozenItems, systemPrompt: "", tools: [], transcriptMessages: [], toolWorkItems: [], stateBlockText: "" });
  const contextText = plain(context.render(100).join("\n"));
  const sections = context.promptSections();
  assert.deepEqual(sections.map((section) => section.title), ["head", "body", "tail"]);
  assert.ok(sections[0].nodes.some((node) => node.handle === "X1"), "sidebar source keeps the frozen head item");
  assert.ok(!JSON.stringify(sections).includes("not in model context"), "sidebar source excludes unrelated live Brain records");
  assert.ok(contextText.indexOf("C1") < contextText.indexOf("C2") && contextText.indexOf("C2") < contextText.indexOf("C3") && contextText.indexOf("C3") < contextText.indexOf("X1"));
  assert.match(context.nodeFor("ephemera", "kept-result")?.body ?? "", /frozen file/, "an unpinned head item remains actionable in context");
  // If a Brain record has disappeared without a head rewrite, its frozen text
  // is still in the prompt but must never act on another record.
  brain = applyWrite(brain, { kind: "delete", target: "chat", id: "person-1" }, 8);
  const stale = frozenTranscript(projection.text, brain, projection.chatIds, frozenItems, "OracleToes");
  assert.equal(stale[0].text, "same words");
  assert.equal(stale[0].recordId, undefined);
  assert.equal(stale[1].recordId, "person-2");
});

test("a live person entry without a Chat record targets its prompt identity", () => {
  const transcript = new TranscriptView();
  const actions = [];
  transcript.onDelete = (part, id, now) => actions.push([part, id, now]);
  transcript.onTogglePin = (part, id) => actions.push(["pin", part, id]);
  transcript.setEntries([{ kind: "person", handle: "C1", text: "carried line", sourceId: "generation:1:x0" }]);
  assert.ok(transcript.startSelecting());
  transcript.pinSelected();
  transcript.markSelected("delete");
  assert.deepEqual(actions, [["pin", "tool-work", "generation:1:x0"], ["tool-work", "generation:1:x0", false]]);
});

test("only a landed plain-text card can be promoted to Chat", () => {
  const landed = new TranscriptView();
  assert.equal(landed.promoteSelected(), undefined, "nothing promotes before selection starts");
  landed.setEntries([{ kind: "output", id: "ctx-1-0", text: "the leaked answer" }]);
  assert.ok(landed.startSelecting());
  assert.equal(landed.promoteSelected(), "the leaked answer", "a landed text card promotes its text");

  for (const [what, entry] of [
    ["reasoning", { kind: "reasoning", id: "ctx-1-1", text: "thinking" }],
    ["tool", { kind: "tool", id: "ctx-1-2", name: "read", args: "{}", output: "result" }],
    ["still-arriving text", { kind: "output", id: "live-1-0", text: "half a sentence", live: true }],
    ["agent chat", { kind: "agent", text: "already Chat" }],
    ["person", { kind: "person", text: "yours" }],
  ]) {
    const view = new TranscriptView();
    view.setEntries([entry]);
    assert.ok(view.startSelecting());
    assert.equal(view.promoteSelected(), undefined, `${what} has nothing to promote`);
  }

  const multi = new TranscriptView();
  multi.setEntries([
    { kind: "output", id: "ctx-1-0", text: "first answer" },
    { kind: "output", id: "ctx-2-0", text: "second answer" },
  ]);
  assert.ok(multi.startSelecting());
  assert.equal(multi.promoteSelected(), "second answer", "selection starts on the last block");
  multi.handleInput("k");
  assert.equal(multi.promoteSelected(), "first answer", "walking up selects the earlier card");
});

test("person identity binds both views without reassigning ambiguous legacy lines", () => {
  const records = [
    { id: "one", author: "user", text: "repeated", createdAt: 1, updatedAt: 1 },
    { id: "two", author: "user", text: "repeated", createdAt: 2, updatedAt: 2 },
  ];
  const entry = (id, recordId) => ({ id, ...(recordId === undefined ? {} : { data: { chatRecordId: recordId } }), model: [{ role: "user", content: [{ type: "text", text: "repeated" }] }] });
  const entries = [entry(1, "one"), entry(2, "two")];
  assert.deepEqual([...personChatBindings(entries, records, new Set())], [[1, "one"], [2, "two"]]);
  assert.deepEqual([...personChatBindings(entries, [records[1]], new Set())], [[2, "two"]], "a missing record does not claim its sibling");
  assert.deepEqual([...personChatBindings([entry(1), entry(2)], [records[1]], new Set())], [], "ambiguous legacy lines are not reassigned");
  assert.deepEqual([...personChatBindings([entry(1), entry(2)], records, new Set())], [], "equal counts cannot prove which duplicate is which");
  assert.deepEqual([...personChatBindings([entry(1)], [records[0]], new Set())], [[1, "one"]]);
  assert.deepEqual([...personChatBindings([entry(1)], [records[0]], new Set(["one"]))], [], "legacy body text cannot claim a record already in the frozen head");
  assert.equal(promptItemsOf(entries, "g")[0].item.text, "repeated", "text parts remain visible and get a person handle");

  const brain = { ...emptyBrain(), chat: records };
  const context = new ContextView();
  context.setData({ brain, projectionText: "", systemPrompt: "", tools: [], toolWorkItems: [], stateBlockText: "", transcriptMessages: [
    { id: 1, role: "user", text: "repeated", targetId: "g:1:x0", recordId: null },
    { id: 2, role: "user", text: "repeated", targetId: "g:2:x0", recordId: "two" },
  ] });
  const people = context.promptSections().find((section) => section.title === "body").nodes.filter((node) => node.kind === "person");
  assert.deepEqual(people.map((node) => node.target), [{ part: "transcript", id: "g:1:x0" }, { part: "chat", id: "two" }]);

  const transcript = new TranscriptView();
  const actions = [];
  transcript.onDelete = (part, id) => actions.push([part, id]);
  transcript.setEntries([{ kind: "agent", text: "orphaned call", sourceId: "g:3:c0" }]);
  assert.ok(transcript.startSelecting());
  transcript.markSelected("delete");
  assert.deepEqual(actions, [["tool-work", "g:3:c0"]]);
});

test("notifications flash transiently instead of accumulating in the transcript", () => {
  let clock = 1_000;
  const flashes = [];
  const notify = createStatusNotifier((text, duration) => flashes.push({ text, duration }), () => clock);
  const transcript = new TranscriptView();
  transcript.setEntries([{ kind: "person", text: "hello" }]);
  notify("that entry is not a Brain record");
  notify("that entry is not a Brain record");
  assert.deepEqual(flashes, [{ text: "that entry is not a Brain record", duration: 3_000 }]);
  assert.equal(transcript.toPlainText(), "you: hello");
  notify("another notice");
  clock += 3_001;
  notify("that entry is not a Brain record");
  assert.equal(flashes.length, 3, "different or later notifications can still be shown");
  assert.equal(transcript.toPlainText(), "you: hello");
});

test("TranscriptView mouse click folds and unfolds cards", () => {
  const transcript = new TranscriptView();
  transcript.setEntries([
    {
      kind: "tool",
      id: "tool-1",
      name: "read",
      args: '{"path": "src/index.ts"}',
      output: Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join("\n"),
    },
  ]);

  let rendered = transcript.render(80);
  const initialLineCount = rendered.length;

  // Click on the tool card header (line 0)
  const pressRes = transcript.handleMouse({
    type: "press",
    button: "left",
    x: 5,
    y: 0,
    screenX: 5,
    screenY: 0,
    width: 80,
    height: 10,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.equal(pressRes, undefined, "a press is left to pi-tui, which starts a text selection from it");

  const clickRes = transcript.handleMouse({
    type: "click",
    button: "left",
    x: 5,
    y: 0,
    screenX: 5,
    screenY: 0,
    width: 80,
    height: 10,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.ok(clickRes?.handled);

  // Now the card is unfolded and line count increased
  rendered = transcript.render(80);
  assert.ok(rendered.length > initialLineCount);
  assert.ok(rendered.join("\n").includes("line 1"));

  const click = (y) => transcript.handleMouse({
    type: "click", button: "left", x: 8, y, screenX: 8, screenY: y,
    width: 80, height: 50, shift: false, alt: false, ctrl: false,
  });
  let shown = plain(rendered.join("\n"));
  assert.match(shown, /16 lines more/);
  assert.doesNotMatch(shown, /line 40\b/);

  // Any body row expands a long card. The next body tap returns to preview.
  assert.ok(click(2)?.handled);
  shown = plain(transcript.render(80).join("\n"));
  assert.match(shown, /line 40\b/);
  assert.match(shown, /· full/);
  assert.ok(click(2)?.handled);
  shown = plain(transcript.render(80).join("\n"));
  assert.match(shown, /16 lines more/);
  assert.doesNotMatch(shown, /line 40\b/);

  // The hidden-lines rule is another body row, not a separate sticky state.
  const rule = transcript.render(80).findIndex((line) => plain(line).includes("lines more"));
  click(rule);
  assert.match(plain(transcript.render(80).join("\n")), /line 40\b/);
  click(0);
  assert.equal(transcript.render(80).length, initialLineCount, "header collapses even from full");
  click(0);
  shown = plain(transcript.render(80).join("\n"));
  assert.match(shown, /16 lines more/, "reopening returns to preview");
  assert.doesNotMatch(shown, /line 40\b/);

  click(2);
  transcript.toggleAllCards();
  assert.equal(transcript.render(80).length, initialLineCount);
  transcript.toggleAllCards();
  assert.match(plain(transcript.render(80).join("\n")), /16 lines more/, "bulk fold also resets the full view");
});

test("a completed turn folds into a compact card; enter opens and folds it", () => {
  const transcript = new TranscriptView();
  transcript.setEntries([
    { kind: "person", text: "do the thing", handle: "C1" },
    { kind: "tool", id: "ctx-7-0", name: "bash", args: "echo hi", turn: 7 },
    { kind: "tool", id: "result-7", name: "bash", args: "", output: "hi\nthere", resultId: "r-7", turn: 7 },
    { kind: "status", text: "stopped: toolUse", turn: 7 },
  ]);
  let shown = plain(transcript.render(80).join("\n"));
  assert.match(shown, /▸ bash +1 result · 2 lines/, "the folded turn names its calls and counts the results on one row");
  assert.doesNotMatch(shown, /echo hi/, "a folded turn shows no call preview");
  assert.doesNotMatch(shown, /stopped/, "the folded card is one row and nothing else");

  assert.ok(transcript.startSelecting());
  transcript.handleInput("\r");
  shown = plain(transcript.render(80).join("\n"));
  assert.match(shown, /echo hi/, "enter opens the turn");
  assert.match(shown, /there/, "and shows the results");
  assert.match(shown, /stopped/, "opening the turn shows the stop-reason line");
  transcript.handleInput("\r");
  shown = plain(transcript.render(80).join("\n"));
  assert.doesNotMatch(shown, /echo hi/, "enter folds it again");
});

test("folded turn cards are one row each and stack with no row between them; any click opens one", () => {
  const transcript = new TranscriptView();
  transcript.setEntries([
    { kind: "tool", id: "ctx-8-0", name: "bash", args: "echo hi", turn: 8 },
    { kind: "tool", id: "result-8", name: "bash", args: "", output: "hi", resultId: "r-8", turn: 8 },
    { kind: "tool", id: "ctx-9-0", name: "read", args: "a file", turn: 9 },
    { kind: "tool", id: "result-9", name: "read", args: "", output: "body", resultId: "r-9", turn: 9 },
  ]);
  const rows = transcript.render(80).map((line) => plain(line));
  const first = rows.findIndex((row) => /▸ bash/.test(row));
  const second = rows.findIndex((row) => /▸ read/.test(row));
  assert.ok(first >= 0 && second > first, "both folded cards render");
  assert.equal(second - first, 1, "consecutive folded turns stack with no row between them");
  assert.match(rows[first], /1 result · 1 line $/, "the results count sits one cell short of the panel's border");

  transcript.handleMouse({ type: "click", x: 0, y: first });
  assert.match(plain(transcript.render(80).join("\n")), /echo hi/, "a click on the row opens the card");
  const headerRow = transcript.render(80).map((line) => plain(line)).findIndex((row) => /▾ bash/.test(row));
  transcript.handleMouse({ type: "click", x: 0, y: headerRow });
  assert.doesNotMatch(plain(transcript.render(80).join("\n")), /echo hi/, "the header folds it again");
});

test("the counts of folded turns line up from row to row", () => {
  const transcript = new TranscriptView();
  const lines = (n) => Array.from({ length: n }, (_, index) => `${index}`).join("\n");
  const turn = (id, ...outputs) => [
    { kind: "tool", id: `ctx-${id}`, name: "bash", args: "x", turn: id },
    ...outputs.map((n, index) => ({ kind: "tool", id: `result-${id}-${index}`, name: "bash", args: "", output: lines(n), resultId: `r-${id}-${index}`, turn: id })),
  ];
  const draw = (entries, width = 80) => {
    transcript.setEntries(entries);
    return transcript.render(width).map((line) => plain(line)).filter((row) => /▸ (bash|…)/.test(row));
  };
  assert.deepEqual(
    draw([...turn(1, 15), ...turn(2, 6), ...turn(3, 100, 20), ...turn(4, 1), ...turn(5)]).map((row) => row.slice(-24)),
    [
      "  1 result  ·  15 lines ",
      "  1 result  ·   6 lines ",
      "  2 results · 120 lines ",
      "  1 result  ·   1 line  ",
      " no results             ",
    ],
  );
  assert.match(draw([...turn(1, 6), ...turn(2, 100)], 28)[0], /\b1 result · 6 lines/, "a row too narrow for columns carries no padding");
});

test("a turn with Chat keeps the Chat in the burger slot, open by default", () => {
  const transcript = new TranscriptView();
  transcript.setEntries([
    { kind: "tool", id: "ctx-9-0", name: "chat", args: "say hello", turn: 9 },
    { kind: "agent", text: "hello there", recordId: "chat:9", handle: "C4", turn: 9 },
    { kind: "tool", id: "result-9", name: "chat", args: "", output: "ok", resultId: "r-9", turn: 9 },
  ]);
  let shown = plain(transcript.render(80).join("\n"));
  assert.match(shown, /▸ chat/);
  assert.match(shown, /hello there/, "the Chat is visible while the turn is folded");
  assert.match(shown, /1 result · 1 line/);

  // Selection starts on the burger, the last block; enter folds it to a line.
  assert.ok(transcript.startSelecting());
  transcript.handleInput("\r");
  shown = plain(transcript.render(80).join("\n"));
  assert.match(shown, /▸ carto C4 · hello there/, "the folded burger previews the Chat");
  // ▌ is both an open block's spine and the selection cursor's margin, and the
  // cursor sits on the folded burger, so the check is the fold itself: the Chat
  // text lands on exactly one line. An open block would carry a body row too.
  assert.equal(
    shown.split("\n").filter((line) => line.includes("hello there")).length,
    1,
    "the folded burger is a single line, not an open block",
  );

  // Walk up to the turn and open it: the call cards join the walk.
  transcript.handleInput("k");
  transcript.handleInput("\r");
  shown = plain(transcript.render(80).join("\n"));
  assert.match(shown, /say hello/, "opening the turn shows the call cards");
});

test("ctrl+e opens and folds turns and cards together", () => {
  const transcript = new TranscriptView();
  transcript.setEntries([
    { kind: "tool", id: "ctx-3-0", name: "read", args: "a file", turn: 3 },
    { kind: "tool", id: "result-3", name: "read", args: "", output: "body", resultId: "r-3", turn: 3 },
  ]);
  transcript.toggleAllCards();
  let shown = plain(transcript.render(80).join("\n"));
  assert.match(shown, /a file/, "one press opens turns and their cards");
  transcript.toggleAllCards();
  shown = plain(transcript.render(80).join("\n"));
  assert.doesNotMatch(shown, /a file/, "the next press folds everything again");
});

test("while a run is on, the stage at the tail keeps one height across rounds", () => {
  const transcript = new TranscriptView();
  transcript.setEntries([{ kind: "person", text: "go", handle: "C1" }]);
  const idle = transcript.render(80).length;
  transcript.setRunning(true);
  const empty = transcript.render(80).length;
  assert.ok(empty > idle, "the stage is reserved before the first card arrives");
  assert.match(plain(transcript.render(80).join("\n")), /working…/);
  const long = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join("\n");
  transcript.setLive([{ kind: "reasoning", id: "live-1-0", live: true, text: "short" }]);
  assert.equal(transcript.render(80).length, empty, "a short card does not change the height");
  transcript.setLive([
    { kind: "reasoning", id: "live-1-0", live: true, text: long },
    { kind: "tool", id: "live-1-1", live: true, name: "read", args: "a file", status: "running" },
  ]);
  assert.equal(transcript.render(80).length, empty, "two streaming cards do not change the height");
  const shown = plain(transcript.render(80).join("\n"));
  assert.match(shown, /line 40/, "the stage keeps the latest of what is arriving");
  assert.match(shown, /read/, "and the call after it");
  transcript.setLive([]);
  assert.equal(transcript.render(80).length, empty, "between rounds the stage stays");
  transcript.setRunning(false);
  assert.equal(transcript.render(80).length, idle, "the stage leaves with the run");
});

test("the wheel over the stage scrolls the round in flight on its own, with its own scrollbar and jump to latest", () => {
  const transcript = new TranscriptView();
  transcript.setEntries([{ kind: "person", text: "go", handle: "C1" }]);
  transcript.setRunning(true);
  const thinking = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`).join("\n");
  const output = Array.from({ length: 30 }, (_, index) => `out ${index + 1}`).join("\n");
  transcript.setLive([
    { kind: "reasoning", id: "live-1-0", live: true, text: thinking },
    { kind: "tool", id: "live-1-1", live: true, name: "bash", args: "", output, status: "running" },
  ]);
  const height = transcript.render(80).length;
  const rows = () => transcript.render(80).map((line) => plain(line));
  const stageTop = rows().findIndex((row) => row.includes("───"));
  assert.ok(stageTop > 0, "the stage opens with a rule");
  let shown = rows().join("\n");
  assert.match(shown, /out 30/, "the window follows the tail");
  assert.match(shown, /lines earlier/, "a card in flight keeps its own window inside the stage");
  assert.ok(rows().slice(stageTop + 1).every((row) => /[┃│]$/.test(row)), "the stage has its own scrollbar down its right edge");
  const wheel = (y, wheelDelta) => transcript.handleMouse({ type: "wheel", button: "none", x: 10, y, screenX: 10, screenY: y, width: 80, height: 40, shift: false, alt: false, ctrl: false, wheelDelta });
  assert.equal(wheel(0, -3), undefined, "the wheel above the stage is the page's");
  assert.ok(wheel(stageTop + 3, -3)?.handled, "the wheel over the stage is the stage's");
  assert.equal(transcript.render(80).length, height, "scrolling the stage does not change its height");
  shown = rows().join("\n");
  assert.doesNotMatch(shown, /out 30/, "the tail has scrolled out of the window");
  assert.match(rows()[stageTop], /↓ jump to latest · 3 lines below/, "off the tail, the rule is the jump control");
  assert.ok(wheel(stageTop + 3, -100)?.handled);
  assert.match(rows().join("\n"), /thinking/, "the card's header is reached at the top");
  assert.equal(wheel(stageTop + 3, -1), undefined, "at the top the wheel is handed on to the page");
  const click = (y) => transcript.handleMouse({ type: "click", button: "left", x: 10, y, screenX: 10, screenY: y, width: 80, height: 40, shift: false, alt: false, ctrl: false });
  assert.ok(click(stageTop)?.handled, "a click on the rule");
  shown = rows().join("\n");
  assert.match(shown, /out 30/, "returns the window to the tail");
  assert.doesNotMatch(rows()[stageTop], /jump to latest/, "and the rule is a rule again");
  assert.equal(wheel(stageTop + 3, 1), undefined, "at the tail the wheel is handed on to the page");
  transcript.setLive([
    { kind: "reasoning", id: "live-1-0", live: true, text: thinking },
    { kind: "tool", id: "live-1-1", live: true, name: "bash", args: "", output: `${output}\nout 31`, status: "running" },
  ]);
  assert.match(rows().join("\n"), /out 31/, "on the tail, the window follows new lines");
});

test("a streaming card keeps its tail, and the rule that counts the hidden lines shows them", () => {
  const transcript = new TranscriptView();
  const body = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`);
  transcript.setLive([{ kind: "output", id: "live-1-0", live: true, text: body.join("\n") }]);

  let shown = plain(transcript.render(80).join("\n"));
  assert.ok(shown.includes("⋯ 32 lines earlier"), "the window says exactly what it is hiding");
  assert.ok(shown.includes("line 40"), "the newest line is on screen");
  assert.ok(!shown.includes("line 1\n"), "and the oldest is not");

  // The rule is the control: one click on it and the whole card is there.
  const ruleRow = transcript.render(80).findIndex((line) => plain(line).includes("lines earlier"));
  assert.ok(ruleRow > 0);
  const res = transcript.handleMouse({
    type: "click",
    button: "left",
    x: 8,
    y: ruleRow,
    screenX: 8,
    screenY: ruleRow,
    width: 80,
    height: 50,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.ok(res?.handled);
  shown = plain(transcript.render(80).join("\n"));
  assert.ok(!/\d+ lines earlier/.test(shown), "the rule is gone once nothing is hidden");
  assert.ok(shown.includes("line 1 ") || shown.includes("line 1\n") || /line 1\b/.test(shown), "the first line is on screen");
  // Updates to the same streaming card keep the person's chosen view.
  transcript.setLive([{ kind: "output", id: "live-1-0", live: true, text: [...body, "line 41"].join("\n") }]);
  shown = plain(transcript.render(80).join("\n"));
  assert.match(shown, /line 1\b/);
  transcript.handleMouse({ type: "click", button: "left", x: 8, y: 2, screenX: 8, screenY: 2, width: 80, height: 50, shift: false, alt: false, ctrl: false });
  shown = plain(transcript.render(80).join("\n"));
  assert.match(shown, /33 lines earlier/);
  assert.match(shown, /line 41\b/);
  transcript.handleMouse({ type: "click", button: "left", x: 8, y: 0, screenX: 8, screenY: 0, width: 80, height: 50, shift: false, alt: false, ctrl: false });
  assert.equal(transcript.render(80).length, 1, "the live card's header collapses it");
  transcript.handleMouse({ type: "click", button: "left", x: 8, y: 0, screenX: 8, screenY: 0, width: 80, height: 50, shift: false, alt: false, ctrl: false });
  assert.match(plain(transcript.render(80).join("\n")), /33 lines earlier/);
});

test("a short card stays open on a body click and collapses on its header", () => {
  const transcript = new TranscriptView();
  transcript.setEntries([{ kind: "output", id: "short", text: "short body" }]);
  const click = (y) => transcript.handleMouse({ type: "click", button: "left", x: 8, y, screenX: 8, screenY: y, width: 80, height: 10, shift: false, alt: false, ctrl: false });
  transcript.render(80);
  click(0);
  assert.match(plain(transcript.render(80).join("\n")), /short body/);
  click(1);
  assert.equal(transcript.render(80).length, 2, "a short body click does not fold or mark it full");
  assert.doesNotMatch(plain(transcript.render(80).join("\n")), /· full/);
  click(0);
  assert.equal(transcript.render(80).length, 1);
});

test("every item in the prompt carries its own handle, and a bash result takes S", () => {
  // §5.4 and §5.5: a person's message is its Chat `C` (stamped on it, so it
  // spends no number here), an ephemeral item is `X`, and a
  // tool result is an item of its own — `R`, or `S` when the shell produced it,
  // because a result is what gets pinned and quoted, not the call that asked.
  // The handles were given when each item landed; promptHandles only reads them, so a gap (an omitted item) stays a gap.
  const handles = promptHandles([
    { kind: "person", key: "1", handle: "C1" },
    { kind: "reasoning", key: "2-0", handle: "X1" },
    { kind: "call", key: "2-1", handle: "X2" },
    { kind: "result", key: "3", handle: "R1" },
    { kind: "call", key: "4-0", handle: "X5" },
    { kind: "result", key: "5", tool: "bash", handle: "S1" },
    { kind: "text", key: "2-2", handle: "X4" },
  ]);
  assert.equal(handles.person, undefined, "there is no U numbering any more");
  assert.equal(handles.ephemeral("1"), undefined, "a person's message holds its C, not an X");
  assert.equal(handles.ephemeral("2-0"), "X1");
  assert.equal(handles.ephemeral("2-1"), "X2");
  assert.equal(handles.result("3"), "R1", "a tool result has a handle like any other item");
  assert.equal(handles.ephemeral("2-2"), "X4", "an item keeps the number it landed with, whatever is missing before it");
  assert.equal(handles.result("5"), "S1", "a bash result is the subdivision of R that gets quoted");
  assert.equal(toolRowHandle(handles, "2-1", "3"), "R1", "the completed row uses the result entry, not the call entry");
  assert.equal(toolRowHandle(handles, "4-0", "5"), "S1", "a completed shell row uses its S handle");
  assert.equal(toolRowHandle(handles, "2-1"), "X2", "a call without a result retains its own handle");
  assert.equal(toolRowHandle(handles, "4-0"), "X5");

  // The transcript draws them: a person's line, a card, and a tool row that
  // carries the handle of the result it holds.
  const transcript = new TranscriptView();
  transcript.setEntries([
    { kind: "person", text: "make the dice soft", handle: "C1" },
    { kind: "tool", id: "t", handle: "S1", name: "bash", args: "npm test", output: "ok" },
  ]);
  const shown = plain(transcript.render(80).join("\n"));
  assert.ok(shown.includes("C1"), "a person's line carries its handle");
  assert.ok(shown.includes("S1"), "a card carries the handle of the item it is");
});

test("the context view names a continuation that carries the plain-text nudge, and shows the nudge in its row", () => {
  const nudged = "<carto-state-delta>\ncontext fill: ~9%\n</carto-state-delta>\n\nyour last answer was plain text; OracleToes cannot see it — if you meant to tell them something, call chat now, else sleep";
  const view = new ContextView();
  view.setData({
    brain: emptyBrain(), systemPrompt: "You are Carto.", tools: [],
    transcriptMessages: [], toolWorkItems: [],
    stateMessages: [{ id: 3, entry: 3, order: -2, text: nudged }, { id: 5, entry: 5, order: -2, text: "<carto-state-delta>\n</carto-state-delta>" }],
  });
  const states = view.promptSections()[1].nodes.filter((node) => node.kind === "state");
  assert.deepEqual(states.map((node) => node.label), ["state delta + plain-text nudge · history", "state delta · current"]);
  assert.equal(states[0].real, nudged, "the row shows the exact kept text, nudge included");
});

test("the context view shows kept blocks and deltas in the body where they sit, with no tail and totals that match the payload", () => {
  const block = "<carto-state>\n[EDIT MODE]\n</carto-state>";
  const delta = "<carto-state-delta>\ncontext fill: ~9%\n</carto-state-delta>";
  const make = (stateMessages) => {
    const view = new ContextView();
    view.setData({
      brain: emptyBrain(), systemPrompt: "You are Carto.", tools: [],
      transcriptMessages: [{ id: 2, entry: 2, order: -1, role: "user", text: "show me the prompt" }, { id: 6, entry: 6, order: -1, role: "user", text: "again" }],
      toolWorkItems: [],
      stateBlockText: block,
      ...(stateMessages === undefined ? {} : { stateMessages }),
    });
    return view;
  };
  const kept = make([{ id: 2, entry: 2, order: -2, text: block }, { id: 5, entry: 5, order: 0, text: delta }]);
  const sections = kept.promptSections();
  assert.deepEqual(sections.map((section) => section.title), ["head", "body"], "nothing is appended per request, so there is no tail");
  const states = sections[1].nodes.filter((node) => node.kind === "state");
  assert.deepEqual(states.map((node) => node.label), ["state block · history", "state delta · current"]);
  const order = sections[1].nodes.map((node) => node.kind === "state" ? node.label.slice(0, 11) : node.kind);
  assert.deepEqual(order, ["state block", "person", "state delta", "person"], "each sits where it was placed: a block before the message it came with");
  const alone = make(undefined);
  assert.deepEqual(alone.promptSections().map((section) => section.title), ["head", "body", "tail"], "a stand-alone frame keeps its one block as a tail");
  // The header total counts exactly the kept texts: adding a delta adds its tokens, and a block is not counted twice.
  const total = (view) => Number(plain(view.listText().note).match(/~([\d,]+) tok/)?.[1].replace(/,/g, ""));
  const onlyBlock = make([{ id: 2, entry: 2, order: -2, text: block }]);
  assert.equal(total(kept) - total(onlyBlock), estimateTokens(delta));
  assert.equal(total(onlyBlock), total(alone), "one kept block weighs what the stand-alone tail did");
});

test("the context view shows a result's footer as its own row under the result, counted once", () => {
  const footer = "<carto-state-delta>\ncontext fill: ~9%\n</carto-state-delta>";
  const FOOTED = { cartoFooter: { version: 6 } };
  const footed = [{ type: "text", text: `file body\n${footer}` }];
  const plainContent = [{ type: "text", text: "file body" }];
  // The function app.ts calls for each tool result.
  const build = (content, details) => {
    const row = contextResultRows({ role: "toolResult", toolCallId: "c1", content, ...(details === undefined ? {} : { details }) }, { generation: "g", id: 3, entry: 3, callNames: new Map([["c1", { name: "read", path: "f" }]]) });
    const stateMessages = row.footer === undefined ? [] : [row.footer];
    const view = new ContextView();
    view.setData({
      brain: emptyBrain(), systemPrompt: "You are Carto.", tools: [],
      transcriptMessages: [],
      toolWorkItems: [row.item],
      stateMessages,
    });
    return view;
  };
  const withFooter = build(footed, FOOTED);
  const body = withFooter.promptSections()[1].nodes;
  assert.deepEqual(body.map((node) => node.kind), ["result", "state"], "the footer row sits directly under its result");
  assert.ok(!body[0].body.includes("carto-state-delta"), "the result row has no footer");
  assert.equal(body[1].label, "state footer · current");
  assert.equal(body[1].body, footer);
  assert.equal(body[1].tokens, estimateTokens(footer));
  const total = (view) => Number(plain(view.listText().note).match(/~([\d,]+) tok/)?.[1].replace(/,/g, ""));
  const without = build(plainContent, undefined);
  assert.deepEqual(without.promptSections()[1].nodes.map((node) => node.kind), ["result"], "no cartoFooter, no footer row");
  assert.equal(total(withFooter) - total(without), estimateTokens(footer), "the footer is counted once in the header");
  // Footer-shaped text in a result with no cartoFooter is the result's own output.
  assert.equal(contextResultFooter(footed, {}), undefined);
  assert.equal(transcriptResultText(footed, FOOTED), "file body", "the transcript still shows no footer");
});

test("the context view is the prefill: head, body, tail, every entry folds and starts closed", () => {
  const view = new ContextView();
  const brain = emptyBrain();
  brain.handles = {
    counters: { A: 1, L: 1, C: 1 },
    entries: [
      { kind: "atlas", id: "a1", handle: "A1", timestamp: 0 },
      { kind: "ledger", id: "l1", handle: "L1", timestamp: 1 },
      { kind: "chat", id: "c1", handle: "C1", timestamp: 2 },
    ],
  };
  brain.atlas.push({ id: "a1", title: "The Brain is the persistent record", text: "…", links: [], attachments: [], mark: { action: "archive", author: "user" }, createdAt: 0, updatedAt: 0 });
  brain.ledger.push({ id: "l1", kind: "goal", text: "Keep the prefill in one order", status: "open", answer: null, mark: { action: "delete", author: "agent" }, createdAt: 1, updatedAt: 1 });
  brain.chat.push({ id: "c1", author: "agent", text: "The context view is the prefill now.", createdAt: 2, updatedAt: 2 });
  view.setData({
    brain,
    systemPrompt: "You are Carto.",
    // The frozen head holds all three records, so all three are rows.
    projectionText: [
      "Atlas — what you understand about the project",
      "A1 The Brain is the persistent record — 1970-01-01T00:00:00.000Z",
      "",
      "Ledger — what you are working on",
      "L1 [goal · open] Keep the prefill in one order — 1970-01-01T00:00:00.001Z",
      "",
      "Chat — what you and you have said to each other",
      "C1 [you] — 1970-01-01T00:00:00.002Z",
      lengthLine("The context view is the prefill now."),
      "The context view is the prefill now.",
    ].join("\n"),
    tools: [{ name: "read", description: "Read a file.", parameters: { type: "object" } }],
    transcriptMessages: [{ id: 2, role: "user", text: "show me the prompt", handle: "C2" }],
    toolWorkItems: [
      { id: "3-0", kind: "reasoning", text: "the order is the thing to show" },
      { id: "4-0", kind: "toolCall", name: "read", args: "path: src/ui/context-view.ts" },
      { id: "5-0", kind: "toolResult", output: "export class ContextView" },
    ],
    stateBlockText: "<carto-state>\n[EDIT MODE]\n</carto-state>",
  });

  let lines = view.render(90);
  for (const line of lines) assert.equal(visibleWidth(line), 90, "every line is the pane's width");
  let shown = plain(lines.join("\n"));

  // The three regions of the prefill, in order (§5), not a rail of parts.
  const head = shown.indexOf("HEAD");
  const body = shown.indexOf("BODY");
  const tail = shown.indexOf("TAIL");
  assert.ok(head >= 0 && head < body && body < tail, "head, then body, then tail");

  // Handles are on everything (§5.4), and each prefix means what the spec says.
  for (const handle of ["H", "Y1", "A1", "L1", "C1", "C2", "X1", "B"]) {
    assert.ok(new RegExp(`\\b${handle}\\b`).test(shown), `the ${handle} handle is rendered`);
  }

  // Nothing starts open: the prompt is a list of one-line rows, and the `│`
  // gutter appears only beside a body that has been opened.
  assert.ok(!shown.includes("│"), "every entry starts closed");
  assert.ok(shown.includes("You are Carto."), "a closed row carries its one-line summary");
  // Any mark on a Brain record is visible on its closed row (§4.1).
  assert.ok(shown.includes("archive on collapse · you"), "a user archive mark is shown on the row");
  assert.ok(shown.includes("delete on collapse · agent"), "an agent delete mark is shown on the row");

  // The open body is a paragraph, not a preview: at the width it is drawn at,
  // nothing is clipped and no line carries an ellipsis for want of room.
  const longPrompt = "Everything you can see carries a short handle, and a handle is how you point at a thing, which is why a sentence of any length has to wrap rather than trail off.";
  const wide = new ContextView();
  wide.setData({
    brain: emptyBrain(),
    systemPrompt: longPrompt,
    projectionText: "",
    tools: [],
    transcriptMessages: [{ id: 2, role: "user", text: longPrompt }],
    toolWorkItems: [],
    stateBlockText: "",
  });
  // The cursor starts on the system prompt, so one press opens the body.
  wide.handleInput("\r");
  let promptLines = wide.render(100).map(plain).filter((line) => line.includes("│"));
  for (const line of promptLines) assert.ok(!line.includes("…"), `an open body is not clipped: ${line}`);
  assert.equal(promptLines.join(" ").replace(/\s+/g, " ").includes("rather than trail off"), true, "the whole paragraph is there");
  for (const width of [72, 100, 140]) {
    for (const line of wide.render(width)) assert.equal(visibleWidth(line), width, "the pane's width holds at every size");
  }

  // An entry folds and unfolds independently of cursor wrapping.
  const folding = new ContextView();
  folding.setData({
    brain: emptyBrain(),
    systemPrompt: "line one\nline two",
    projectionText: "",
    tools: [],
    transcriptMessages: [],
    toolWorkItems: [],
    stateBlockText: "",
  });
  // A closed row keeps a one-line summary, so the fold is read off the gutter,
  // not off the words: `│` only appears beside an open body.
  const gutter = () => plain(folding.render(80).join("\n")).includes("│");
  folding.handleInput("\r"); // open the system prompt
  assert.equal(gutter(), true, "enter opens an entry");
  folding.handleInput("\r"); // close the entry
  assert.equal(gutter(), false, "enter closes the entry");
  folding.handleInput("\r"); // and opens it again
  assert.equal(gutter(), true, "enter opens it again");

  // `toggleAll` is the same action for the whole context: close what is open,
  // and open what is closed — with no class of row left out of it.
  folding.toggleAll();
  assert.equal(gutter(), false, "everything foldable closes at once");
  assert.ok(plain(folding.render(80).join("\n")).includes("line one"), "a closed entry keeps its summary");
  folding.toggleAll();
  assert.equal(gutter(), true, "and opens again");

  // Folding, and `tab` between the human and the real view of schema-shaped content.
  view.handleInput("j"); // the system row (head's first entry)
  lines = view.render(90);
  view.handleInput("\t");
  assert.ok(plain(view.listText().mode).includes("as the model receives it"), "tab swaps to the real view");
  view.handleInput("\t");

  // A mark is a mark, not a deletion (§4.1): `d` reports it and `!` arms it.
  const marks = [];
  const archives = [];
  const collapses = [];
  view.onDelete = (part, id, now) => marks.push({ part, id, now });
  view.onArchive = (part, id, now) => archives.push({ part, id, now });
  view.onCollapse = () => collapses.push(true);
  // Walk down to the person's line: the head's Brain records and tools are
  // markable too, so the walk reaches them first and names each of them.
  for (let step = 0; step < 20; step += 1) {
    view.handleInput("j");
    view.handleInput("d");
    if (marks.some((mark) => mark.part === "transcript")) break;
  }
  assert.ok(marks.some((mark) => mark.part === "atlas" && mark.id === "a1"), "an atlas record in the head can be marked");
  assert.ok(marks.some((mark) => mark.part === "ledger" && mark.id === "l1"), "a ledger record in the head can be marked");
  assert.ok(marks.some((mark) => mark.part === "chat" && mark.id === "c1"), "a chat record in the head can be marked");
  const onPerson = marks.find((mark) => mark.part === "transcript");
  assert.ok(onPerson !== undefined, "the person's line can be marked");
  assert.equal(onPerson.id, 2, "the mark names the entry it is on, not a phantom");
  for (const mark of marks) assert.equal(mark.now, false, "no `!` yet, so the marks wait for the collapse");
  // `!` arms the next mark to be applied now rather than at the collapse.
  marks.length = 0;
  view.handleInput("!");
  view.handleInput("d");
  assert.ok(marks.length > 0 && marks.every((mark) => mark.now === true), "an armed mark applies now");

  // Ephemera is swept by default: the first `a` only highlights, the second
  // archives immediately, and `u` can cancel the confirmation.
  archives.length = 0;
  view.handleInput("a");
  assert.equal(archives.length, 0);
  view.handleInput("u");
  view.handleInput("a");
  assert.equal(archives.length, 0);
  view.handleInput("a");
  assert.ok(archives.length > 0 && archives.every((mark) => mark.now === true));
  archives.length = 0;
  view.handleInput("!");
  view.handleInput("a");
  assert.ok(archives.length > 0 && archives.every((mark) => mark.now === true), "`!a` applies immediately");

  view.handleInput("c");
  assert.equal(collapses.length, 1, "`c` collapses");
});

// A prompt long enough to need moving in: two tools' worth of head, then two
// messages of the person's with nineteen calls and their results between them.
// The fifth result is 120 lines, the one entry that does not fit a pane.
const longContext = () => {
  const toolWorkItems = [];
  for (let entry = 2; entry < 40; entry += 2) {
    toolWorkItems.push({ id: `${entry}-0`, entry, order: 0, kind: "toolCall", name: entry % 4 === 0 ? "bash" : "read", args: `path: file-${entry}.ts` });
    toolWorkItems.push({
      id: `${entry + 1}-0`, entry: entry + 1, order: 0, kind: "toolResult", callId: `${entry}-0`,
      output: entry === 10 ? Array.from({ length: 120 }, (_, line) => `line ${line} of the big file`).join("\n") : `ok ${entry}`,
    });
  }
  return {
    brain: emptyBrain(), systemPrompt: "You are Carto.", projectionText: "",
    tools: [{ name: "read", description: "Read a file.", parameters: { type: "object" } }],
    transcriptMessages: [{ id: 1, entry: 1, role: "user", text: "first ask" }, { id: 40, entry: 40, role: "user", text: "second ask" }],
    toolWorkItems,
    stateMessages: [
      { id: "s1", entry: 1, order: -2, text: "<carto-state>\n[EDIT MODE]\n</carto-state>" },
      { id: "s2", entry: 40, order: -2, text: "<carto-state-delta>\n</carto-state-delta>" },
    ],
  };
};
// What the view asks of a pane's scroll view, recorded.
const paneScroll = (viewportHeight) => ({
  scrollTop: 0, viewportHeight, calls: [],
  scrollTo(line) { this.scrollTop = line; this.calls.push(["to", line]); },
  scrollBy(lines) { this.calls.push(["by", lines]); return lines; },
  scrollToStart() { this.scrollTop = 0; this.calls.push(["start"]); },
  scrollToEnd() { this.calls.push(["end"]); },
});

test("the Context view is two panes on a wide screen: the list stays one line a row, and the detail reads a long entry without moving the list", () => {
  // The break this names: reading a long entry by keyboard. In one pane an open
  // entry pushes the list away and `j` leaves it; in the split the detail has
  // its own keys, as the books' detail has.
  const view = new ContextView();
  const list = paneScroll(10);
  const detail = paneScroll(20);
  view.attachScrolls(list, detail);
  view.setData(longContext());
  let rows = view.listPane.render(52);
  assert.equal(rows.length, 47, "two headings, the gap between the sections, and one line for each of the 44 entries");
  for (const row of rows) assert.equal(visibleWidth(row), 52, "every list line is the pane's width");
  assert.ok(!plain(rows.join("\n")).includes("line 100 of the big file"), "the list never holds a body");

  for (let step = 0; step < 60 && view.selectedEntry()?.handle !== "R5"; step += 1) view.handleInput("j");
  assert.equal(view.selectedEntry()?.handle, "R5");
  rows = view.listPane.render(52);
  const line = rows.findIndex((row) => /\bR5\b/.test(plain(row)));
  assert.ok(list.scrollTop > 0 && line >= list.scrollTop && line < list.scrollTop + 10, "the list scrolls to keep the cursor's row in the pane");
  assert.match(plain(rows[line]), /120 lines/, "a result's row says how long it is");

  const shown = () => plain(view.detailPane.render(60).join("\n"));
  for (const row of view.detailPane.render(60)) assert.equal(visibleWidth(row), 60, "every detail line is the pane's width");
  assert.ok(shown().includes("line 0 of the big file") && shown().includes("line 119 of the big file"), "the detail is the entry in full");

  view.handleInput("\r");
  assert.equal(view.detailHasKeys(), true, "enter gives the detail the keys, and its panel is the lit one");
  detail.calls.length = 0;
  view.handleInput("j");
  view.handleInput("\x04");
  assert.deepEqual(detail.calls, [["by", 1], ["by", 10]], "j and ctrl+d scroll the detail");
  assert.equal(view.selectedEntry()?.handle, "R5", "and the list's cursor does not move");
  const pins = [];
  view.onTogglePin = (part, id) => pins.push([part, id]);
  view.handleInput("p");
  assert.deepEqual(pins, [["tool-work", "11-0"]], "a mark made from the detail lands on the entry it shows");

  // `esc` gives the keys back to the list before it leaves the view.
  let backs = 0;
  view.onBack = () => { backs += 1; };
  assert.equal(view.holdsEscape(), true);
  view.handleInput("\x1b");
  assert.equal(backs, 0);
  assert.equal(view.detailHasKeys(), false);
  assert.equal(view.holdsEscape(), false);
  view.handleInput("\x1b");
  assert.equal(backs, 1, "the second esc leaves");
});

test("the Context view moves by the page, by the section and by the person's messages, and a heading folds its section", () => {
  // The break this names: a long body walked one row at a time, and a section
  // fold no key could reach.
  const view = new ContextView();
  view.setData(longContext());
  view.render(100);
  view.handleInput("\x04");
  assert.equal(view.selectedEntry()?.handle, "X4", "ctrl+d goes ten entries down");
  for (let press = 0; press < 10; press += 1) view.handleInput("\x04");
  assert.equal(view.selectedEntry()?.body, "second ask", "and stops on the last entry instead of wrapping");
  view.handleInput("\x15");
  assert.equal(view.selectedEntry()?.handle, "R15", "ctrl+u goes ten entries up");
  view.handleInput("{");
  assert.equal(view.selectedEntry()?.body, "first ask", "{ goes to the person's previous message");
  view.handleInput("}");
  assert.equal(view.selectedEntry()?.body, "second ask", "} goes to the next");

  const shown = () => plain(view.render(100).join("\n"));
  view.handleInput("[");
  assert.equal(view.selectedEntry(), undefined, "[ lands on the section's heading, which is not an entry");
  assert.match(shown(), /BODY.*42 entries/, "the heading counts what it holds");
  view.handleInput("\r");
  assert.ok(!shown().includes("first ask") && shown().includes("BODY"), "enter on a heading closes the section to its one line");
  // The view is refreshed on a timer during a run: the cursor stays on the heading.
  view.setData(longContext());
  view.handleInput("\r");
  assert.ok(shown().includes("first ask"), "the heading still has the cursor after a refresh, and enter opens it again");
  view.handleInput("j");
  assert.equal(view.selectedEntry()?.kind, "state", "j goes on from a heading to the entry under it");
  view.handleInput("h");
  view.handleInput("h");
  assert.ok(!shown().includes("first ask"), "h goes up to the heading, then closes it");
  view.handleInput("l");
  assert.ok(shown().includes("first ask"), "l opens it");
});

test("the Context view filters by every word typed, keeps the prompt's order, and takes its command keys as letters meanwhile", () => {
  // The break this names: `a`, `d` and `p` marking an entry while the person
  // types a filter that holds those letters.
  const view = new ContextView();
  view.setData(longContext());
  const acts = [];
  view.onArchive = () => acts.push("archive");
  view.onDelete = () => acts.push("delete");
  view.onTogglePin = () => acts.push("pin");
  view.handleInput("/");
  for (const letter of "bash") view.handleInput(letter);
  assert.equal(view.isFiltering(), true);
  assert.equal(view.selectedEntry(), undefined, "nothing is selected for a command while the filter takes text");
  assert.equal(view.selectedText(), undefined);
  view.handleInput("\r");
  assert.deepEqual(acts, [], "the letters of the filter marked nothing");
  assert.equal(view.selectedEntry()?.label, "bash", "the cursor is on the first entry that is left");

  let lines = view.render(100).map(plain);
  assert.match(plain(view.listText().title), /\/bash 9 of 44/, "the border names the filter and what it leaves");
  const handles = lines.map((row) => /\b(X\d+) +bash\b/.exec(row)?.[1]).filter((handle) => handle !== undefined);
  assert.deepEqual(handles, ["X2", "X4", "X6", "X8", "X10", "X12", "X14", "X16", "X18"], "the entries left are in the prompt's order");
  assert.ok(!lines.some((row) => /\bX\d+ +read\b/.test(row)), "an entry without the word is not drawn");
  assert.equal(view.promptSections()[1].nodes.length, 42, "the prompt itself is unchanged");

  // `esc` clears a kept filter before it leaves the view.
  let backs = 0;
  view.onBack = () => { backs += 1; };
  assert.equal(view.holdsEscape(), true);
  view.handleInput("\x1b");
  assert.equal(backs, 0);
  lines = view.render(100).map(plain);
  assert.ok(lines.some((row) => /\bX\d+ +read\b/.test(row)), "every entry is back");
  assert.equal(view.selectedEntry()?.label, "bash", "and the cursor is where it was");

  view.handleInput("/");
  for (const letter of "read file-14") view.handleInput(letter);
  view.handleInput("\r");
  assert.match(plain(view.listText().title), / 1 of 44/, "an entry must hold every word");
});

test("the Context view puts the largest entry first on `s`, and a row spends its cells on what tells entries apart", () => {
  const view = new ContextView();
  view.setData(longContext());
  let lines = view.render(100).map(plain);
  assert.ok(lines.some((row) => /\bX12 bash\b/.test(row)), "a three-character handle keeps its space before the name");
  assert.ok(!lines.find((row) => row.includes("state block"))?.includes("current"), "a state row that is history carries no badge");
  assert.ok(lines.find((row) => row.includes("state delta"))?.includes("current"), "the newest state row says it is current");

  view.handleInput("s");
  lines = view.render(100).map(plain);
  assert.match(plain(view.listText().title), /largest first/, "the border says the order is not the prompt's");
  assert.match(lines[0], /\bR5\b/, "the 120-line result is the first row");
  assert.ok(!lines.some((row) => row.includes("HEAD")), "the size order has no sections");
  assert.equal(view.selectedEntry()?.handle, "H", "the cursor stays on its entry");
  assert.equal(view.promptSections()[1].nodes[0].kind, "state", "the prompt's own order is untouched");
  view.handleInput("s");
  assert.ok(view.render(100).map(plain).some((row) => row.includes("HEAD")), "s again restores the prompt's order");

  // A record's row is its title: the kind is in the handle, and the time is in the detail.
  const records = new ContextView();
  const brain = emptyBrain();
  brain.handles = { counters: { A: 1, L: 0, C: 0 }, entries: [{ kind: "atlas", id: "a1", handle: "A1", timestamp: 0 }] };
  brain.atlas.push({ id: "a1", title: "The Brain is the persistent record", text: "The text.", links: [], attachments: [], createdAt: 0, updatedAt: 0 });
  records.setData({
    brain, systemPrompt: "", tools: [], transcriptMessages: [], toolWorkItems: [], stateBlockText: "",
    projectionText: "Atlas — what you understand about the project\nA1 The Brain is the persistent record — 1970-01-01T00:00:00.000Z\n  The text.",
  });
  const row = records.render(100).map(plain).find((candidate) => /\bA1\b/.test(candidate));
  assert.match(row, /A1 +The Brain is the persistent record/);
  assert.ok(!row.includes("1970") && !/A1 +atlas/.test(row), "no kind word and no timestamp in the row");
  records.handleInput("j");
  assert.equal(records.selectedEntry()?.handle, "A1");

  // From the hundredth record on a handle fills the column; it still ends in a space.
  const many = emptyBrain();
  many.handles = { counters: { A: 100, L: 0, C: 0 }, entries: [{ kind: "atlas", id: "a1", handle: "A100", timestamp: 0 }] };
  many.atlas.push({ id: "a1", title: "The hundredth", text: "The text.", links: [], attachments: [], createdAt: 0, updatedAt: 0 });
  const late = new ContextView();
  late.setData({ brain: many, systemPrompt: "", tools: [], transcriptMessages: [], toolWorkItems: [], stateBlockText: "" });
  assert.match(late.render(100).map(plain).join("\n"), /A100 The hundredth/);
  assert.ok(plain(records.detailPane.render(80).join("\n")).includes("1970-01-01T00:00:00.000Z"), "the detail has the time the row left out");
});

test("the two books are two panes: the list names the entry, l focuses its detail, h returns", () => {
  // Atlas and Ledger share the two-pane shape (§2.1): a list on the left, the
  // selected entry's detail on the right, and one keystroke between them. The
  // break this names is a pane switch that moves focus without showing it —
  // the detail's panel is the lit one while it has the keys, and stops being
  // it when the list takes them back.
  const atlas = new AtlasView();
  const atlasBrain = emptyBrain();
  atlasBrain.atlas.push({
    id: "a1",
    title: "Entrypoint",
    text: "Entrypoint of the application",
    links: [],
    attachments: [{ kind: "file", path: "src/index.ts" }],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  atlasBrain.handles.entries.push({ kind: "atlas", id: "a1", handle: "A1", timestamp: Date.now() });
  atlas.setData(atlasBrain, []);

  const ledger = new LedgerView();
  const ledgerBrain = emptyBrain();
  ledgerBrain.ledger.push({
    id: "l1",
    kind: "goal",
    text: "Refactor UI components with two-pane layout",
    status: "open",
    answer: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  ledgerBrain.handles.entries.push({ kind: "ledger", id: "l1", handle: "L1", timestamp: Date.now() });
  ledger.setData(ledgerBrain);

  for (const [name, view, shown] of [["atlas", atlas, "Entrypoint"], ["ledger", ledger, "Refactor UI"]]) {
    // The list names the entry under its handle, and every line is the frame's width.
    let lines = view.render(100);
    for (const line of lines) assert.equal(visibleWidth(line), 100, `${name}: every line is the frame's width`);
    assert.ok(plain(lines.join("\n")).includes(shown), `${name}: the list shows the entry`);

    // l focuses the detail pane and the detail says so; j/k scroll it.
    view.handleInput("l");
    view.handleInput("j");
    view.handleInput("k");
    lines = view.render(100);
    for (const line of lines) assert.equal(visibleWidth(line), 100, `${name}: still exact after the pane switch`);
    assert.equal(view.detailHasKeys(), true, `${name}: the detail is the lit panel`);

    // h hands the keys back to the list.
    view.handleInput("h");
    assert.equal(view.detailHasKeys(), false, `${name}: the list takes the keys back`);
  }
});

test("formatToolArgs formats progressively based on tool name availability", () => {
  // 1. Tool name empty/unknown: raw JSON output
  const rawPartial = '{"path": "src/app.ts", "start';
  assert.equal(formatToolArgs(rawPartial, ""), rawPartial);
  assert.equal(formatToolArgs({ path: "src/app.ts" }, ""), '{\n  "path": "src/app.ts"\n}');

  // 2. Tool name known: formats object fields human-readably
  const formatted = formatToolArgs({ path: "src/app.ts", offset: 10, limit: 20 }, "read");
  assert.ok(formatted.includes("path: src/app.ts"));
  assert.ok(formatted.includes("offset: 10"));
  assert.ok(formatted.includes("limit: 20"));

  // 3. Multiline command formatting
  const formattedBash = formatToolArgs({ command: "git status\ngit diff" }, "bash");
  assert.ok(formattedBash.includes("command:\n  git status\n  git diff"));
});

test("TranscriptView displays tool name in card header when known", () => {
  const transcript = new TranscriptView();
  transcript.setLive([
    {
      kind: "tool",
      id: "live-tool-1",
      name: "read",
      args: "path: src/app.ts\noffset: 1",
      live: true,
      status: "running",
    },
  ]);

  const rendered = transcript.render(80);
  const headerLine = rendered[0];
  assert.ok(headerLine.includes("read"), "a tool card is called by its tool's name");
  assert.ok(headerLine.includes("running"));
  for (const status of ["sleeping", "waiting"]) {
    transcript.setLive([{ kind: "tool", id: "live-tool-1", name: "read", args: "", live: true, status }]);
    assert.ok(transcript.render(80)[0].includes(status), `a parked call shows ${status}`);
  }
});

test("Atlas and Ledger have no pin: p does nothing there, since only the archive pins a Brain entry", () => {
  const brain = emptyBrain();
  brain.ledger.push({ id: "l-a", kind: "note", text: "no pin here", status: "open", answer: null, createdAt: 1, updatedAt: 1 });
  brain.atlas.push({ id: "a-a", title: "no pin here", text: "note", links: [], attachments: [], createdAt: 1, updatedAt: 1 });
  brain.handles.entries.push({ kind: "ledger", id: "l-a", handle: "L1", timestamp: 1 }, { kind: "atlas", id: "a-a", handle: "A1", timestamp: 1 });
  const ledger = new LedgerView();
  const atlas = new AtlasView();
  ledger.setData(brain);
  atlas.setData(brain, []);
  for (const view of [ledger, atlas]) {
    const before = plain(view.render(100).join("\n"));
    view.handleInput("p");
    assert.equal(plain(view.render(100).join("\n")), before, "p does not change the book");
    assert.doesNotMatch(before, /p pin/, "the header does not offer a pin");
  }
});

test("a click never pins; block selection acts with the same keys on Chat blocks and cards", () => {
  const transcript = new TranscriptView();
  const acts = [];
  transcript.onTogglePin = (part, id) => acts.push(["pin", part, id]);
  transcript.onArchive = (part, id, now) => acts.push(["archive", part, id, now]);
  transcript.onDelete = (part, id, now) => acts.push(["delete", part, id, now]);
  transcript.onWithdrawMark = (part, id) => acts.push(["withdraw", part, id]);
  transcript.setEntries([
    { kind: "person", text: "you said this", recordId: "c-p" },
    { kind: "agent", text: "a durable agent statement", recordId: "c-a", handle: "C3" },
    { kind: "tool", id: "ctx-1-0", name: "read", args: "{}", sourceId: "gen:1:t0", resultId: "gen:1:r0" },
    { kind: "agent", text: "boot burst, no record" },
  ]);
  const lines = transcript.render(120);
  assert.ok(plain(lines.join("\n")).includes("C3"), "a Chat block wears its handle");

  const click = transcript.handleMouse({ type: "click", x: 5, y: 2, screenX: 5, screenY: 2, width: 120, height: 20, shift: false, alt: false, ctrl: false });
  assert.equal(click, undefined, "a click on a Chat block is not handled: pinning is a key");
  assert.deepEqual(acts, []);

  assert.equal(transcript.startSelecting(), true);
  assert.ok(plain(transcript.render(120).join("\n")).split("\n").some((line) => line.startsWith("▌")), "the selected block carries a cursor in the margin");
  // A message without a target is copyable; move to the card to pin it.
  assert.equal(transcript.selectedText(), "boot burst, no record");
  assert.equal(transcript.selectedPart(), undefined);
  transcript.handleInput("k");
  transcript.pinSelected();
  assert.deepEqual(acts.pop(), ["pin", "tool-work", "gen:1:r0"], "a card is its result, the item a pin keeps");
  transcript.handleInput("k");
  assert.equal(transcript.selectedPart(), "chat");
  transcript.pinSelected();
  assert.deepEqual(acts.pop(), ["pin", "chat", "c-a"], "p on a Chat block pins its record (§3.2)");
  assert.deepEqual(acts, []);
  transcript.markSelected("delete");
  assert.deepEqual(acts.pop(), ["delete", "chat", "c-a", false]);
  transcript.toggleApplyNow();
  transcript.markSelected("archive");
  assert.deepEqual(acts.pop(), ["archive", "chat", "c-a", true], "! applies the next mark now");
  transcript.withdrawSelected();
  assert.deepEqual(acts.pop(), ["withdraw", "chat", "c-a"]);
  transcript.handleInput("g");
  transcript.markSelected("archive");
  assert.deepEqual(acts.pop(), ["archive", "chat", "c-p", false], "a person's line is a record too");
  transcript.handleInput("G");
  transcript.handleInput("k");
  transcript.markSelected("archive");
  assert.deepEqual(acts, [], "an ephemeral card asks before it archives");
  transcript.markSelected("archive");
  assert.deepEqual(acts.pop(), ["archive", "tool-work", "gen:1:r0", true]);
  let left = false;
  transcript.onLeave = () => { left = true; };
  transcript.handleInput("\u001b");
  assert.ok(left, "escape leaves selection");
  transcript.stopSelecting();
  assert.equal(transcript.isSelecting(), false);
});

test("the context bar spans the bottom, reports the server's window, and greys what is no longer live", () => {
  const state = {
    // The report already counted the tool work, so nothing accrues after it.
    session: { state: { contextWindow: 32_768, lastReportedInput: 8_000, toolWorkAtLastReport: 2_000 } },
    parts: { system: 4_000, transcript: 2_000, toolWork: 2_000 },
  };
  const bar = new TokenBarView(state);
  const lines = bar.render(60);
  assert.equal(lines.length, 3, "a border with the figures, the track, and a border");
  assert.match(plain(lines[1]), /^│ ■{56} │$/, "every track column is used");
  assert.doesNotMatch(plain(lines[0]), /■/, "the status does not share the track");
  assert.equal(visibleWidth(lines[0]), 60, "it spans the whole width");
  assert.match(plain(lines[0]), /8,000 \/ 32,768/);

  // Prefill overlays the previous fill; progress changes invalidate the
  // render cache even if no transcript entry has changed.
  Object.assign(state.session.state, { prefillActive: true, prefillTotal: 16000, prefilledTokens: 6000, prefillCached: 2000, prefillRate: 100, decodeRate: 20 });
  const [status, track] = bar.render(130);
  const reading = plain(status);
  assert.match(reading, /8,000 \/ 32,768/);
  assert.match(reading, /prefill 6,000\/16,000/);
  assert.match(reading, /P 100\.0 D 20\.0 tok\/s/);
  assert.ok(track.includes(barTokens.prefilled("■")) && track.includes(barTokens.pending("■")));
  state.session.state.prefilledTokens = 9000;
  assert.match(plain(bar.render(130)[0]), /prefill 9,000\/16,000/);
  state.session.state.prefillTotal = undefined;
  assert.match(plain(bar.render(130)[0]), /prefill \?/);
  state.session.state.prefillActive = false;

  // Before any measurement: an estimate, announced as one, against no capacity.
  state.session.state.contextWindow = 0;
  state.session.state.lastReportedInput = undefined;
  bar.invalidate();
  assert.match(plain(bar.render(60)[0]), /window unknown/);

  // A server that stopped: the last values stay, greyed rather than dropped.
  state.session.state.contextWindow = 32_768;
  state.session.state.lastReportedInput = 8_000;
  state.session.state.serverLost = true;
  bar.invalidate();
  assert.match(plain(bar.render(60)[0]), /8,000 \/ 32,768/);
  assert.ok(bar.render(60)[1].includes(tokens.faint("■")), "the lost server's fill is greyed too");
  assert.ok(!bar.render(60)[1].includes(barTokens.fill("■")));
});

test("the context bar draws live prefill progress even when the window is unknown, with uncached % and ETA", () => {
  const state = {
    session: {
      state: {
        contextWindow: 0,
        prefillActive: true,
        prefillTotal: 10_000,
        prefilledTokens: 6_000,
        prefillCached: 2_000,
        prefillRate: 200,
      },
    },
    parts: { system: 1_000, transcript: 500, toolWork: 500 },
  };
  const bar = new TokenBarView(state);
  const [status, styled] = bar.render(120);
  const line = plain(status);
  assert.match(line, /window unknown/);
  assert.match(line, /prefill 6,000\/10,000 50% ~20s/);
  const barWidth = 116;
  // The time left is what the person waits for: the title, then the cache count, give way to it.
  Object.assign(state.session.state, { contextWindow: 131_072, prefillTotal: 45_120, prefilledTokens: 23_000, prefillCached: 2_400, prefillRate: 192, decodeRate: 38.4, reportedCachedTokens: 2_400 });
  for (const width of [80, 96, 100, 110, 150]) assert.match(plain(bar.render(width)[0]), /48% ~1m 55s.* P 192\.0 D 38\.4/, `at ${width}`);
  assert.equal(styled.split(barTokens.fill("■")).length - 1, Math.round(barWidth * 0.2), "the cached prefix uses the normal fill color");
  assert.equal(styled.split(barTokens.prefilled("■")).length - 1, Math.round(barWidth * 0.6) - Math.round(barWidth * 0.2), "only newly processed tokens are colored as prefill");
  assert.equal(styled.split(barTokens.pending("■")).length - 1, barWidth - Math.round(barWidth * 0.6));
});

test("context occupancy has one color regardless of content type", () => {
  const session = { contextWindow: 10_000, lastReportedInput: 8_000, toolWorkAtLastReport: 1_000 };
  const state = { session: { state: session }, parts: { system: 2_000, transcript: 3_000, toolWork: 1_000 } };
  const bar = new TokenBarView(state);
  const idle = bar.render(120)[1];
  assert.ok(idle.includes(barTokens.fill("■")));
  assert.ok(!idle.includes(tokens.tool("■")) && !idle.includes(tokens.person("■")), "content types do not color the fill");
  state.parts = { system: 4_000, transcript: 1_000, toolWork: 1_000 };
  assert.equal(bar.render(120)[1], idle, "reclassifying context does not change the fill");

  // Before the server has measured anything the figure is Carto's estimate, and must not look like a measurement.
  session.lastReportedInput = undefined;
  assert.match(plain(bar.render(120)[1]), /^│ □+■+ │$/, "an estimate is hollow");
});

test("prefill changes only the uncached tail without resizing or moving the rest of the bar", () => {
  const session = { contextWindow: 10_000, lastReportedInput: 8_000, requestActive: true };
  const bar = new TokenBarView({ session: { state: session }, parts: { system: 0, transcript: 0, toolWork: 0 } });
  const cells = (line) => plain(line
    .replaceAll(barTokens.fill("■"), "F")
    .replaceAll(barTokens.prefilled("■"), "C")
    .replaceAll(barTokens.pending("■"), "P")
    .replaceAll(barTokens.track("■"), "T")).match(/[FCPT]+/)[0];
  for (const width of [60, 100, 130]) {
    session.prefillActive = false;
    const idle = cells(bar.render(width)[1]);
    assert.equal(idle.length, width - 4, "the track uses every column inside its border");
    Object.assign(session, { prefillActive: true, prefillTotal: 6_000, prefillCached: 1_000, prefilledTokens: 1_000, prefillRate: 10 });
    const start = cells(bar.render(width)[1]);
    const cached = Math.round(idle.length * 0.1);
    const total = Math.round(idle.length * 0.6);
    assert.equal(start.length, idle.length, "prefill status cannot change the bar width");
    assert.equal(start.slice(0, cached), idle.slice(0, cached), "the cached prefix is unchanged");
    assert.equal(start.slice(total), idle.slice(total), "everything beyond the prompt is unchanged");
    assert.equal(start.slice(cached, total), "P".repeat(total - cached));
    session.prefilledTokens = 4_000;
    session.prefillRate = 1000;
    const during = cells(bar.render(width)[1]);
    const processed = Math.round(idle.length * 0.4);
    assert.equal(during.length, idle.length, "changing counts, ETA and rate never shifts the bar");
    assert.equal(during.slice(0, cached), idle.slice(0, cached));
    assert.equal(during.slice(cached, processed), "C".repeat(processed - cached));
    assert.equal(during.slice(processed, total), "P".repeat(total - processed));
    assert.equal(during.slice(total), idle.slice(total));
    session.prefilledTokens = 6_000;
    const done = cells(bar.render(width)[1]);
    assert.equal(done.slice(0, cached), idle.slice(0, cached));
    assert.equal(done.slice(cached, total), "C".repeat(total - cached));
    assert.equal(done.slice(total), idle.slice(total));
    session.prefillTotal = undefined;
    assert.equal(cells(bar.render(width)[1]), idle, "unknown progress does not invent an overlay");
    Object.assign(session, { prefillTotal: 6_000, prefillCached: undefined, prefilledTokens: 4_000 });
    assert.equal(cells(bar.render(width)[1]), idle, "an unknown cache count does not paint the body as invalidated");
    Object.assign(session, { prefillTotal: 6_000, prefillCached: 6_000, prefilledTokens: 6_000 });
    const allCached = cells(bar.render(width)[1]);
    assert.equal(allCached, idle, "an entirely cached prompt does not recolor anything");
    Object.assign(session, { prefillCached: 0, prefilledTokens: 0 });
    const uncached = cells(bar.render(width)[1]);
    assert.equal(uncached.slice(0, total), "P".repeat(total), "a fully invalidated prompt starts prefill at the beginning");
    assert.equal(uncached.slice(total), idle.slice(total));
  }
});

test("the context bar highlights only live prefill ETA and the current phase's speed", () => {
  const session = { contextWindow: 10000, lastReportedInput: 1000, paused: false };
  const bar = new TokenBarView({ session: { state: session }, parts: { system: 1000, transcript: 0, toolWork: 0 } });
  const telemetry = createModelTelemetry(session);
  const id = telemetry.start();
  telemetry.event(id, { prompt_progress: { total: 2000, processed: 1000, cache: 0, time_ms: 10000 } });
  let line = bar.render(100)[0];
  assert.ok(line.includes(tokens.warn("P 100.0")));
  assert.ok(line.includes(tokens.warn(" ~10s")));
  assert.ok(line.includes(tokens.muted("D —")));
  assert.equal(visibleWidth(line), 100);

  assert.match(plain(line), /cached 0/, "the cache count is the server's progress field");
  telemetry.event(id, { choices: [{ delta: { content: "hello" } }], timings: { predicted_per_second: 42 } });
  line = bar.render(100)[0];
  assert.ok(line.includes(tokens.muted("P 100.0")));
  assert.ok(line.includes(tokens.accent("D 42.0")));
  assert.doesNotMatch(plain(line), /prefill/);

  session.paused = true;
  line = bar.render(100)[0];
  assert.ok(line.includes(tokens.muted("D 42.0")), "paused figures are not live");
  session.paused = false;
  assert.ok(bar.render(100)[0].includes(tokens.accent("D 42.0")), "unpausing invalidates the cached colors");
  telemetry.end(id, false);
  line = bar.render(100)[0];
  assert.ok(line.includes(tokens.muted("D 42.0")), "finished figures are not live");
  assert.ok(!line.includes(tokens.accent("D 42.0")));

  const lostId = telemetry.start();
  telemetry.event(lostId, { timings: { predicted_n: 1, predicted_per_second: 42 } });
  telemetry.end(lostId, true);
  line = bar.render(100)[0];
  assert.ok(line.includes(tokens.faint("D 42.0")), "lost server remains faint");
  const narrow = bar.render(20);
  assert.ok(narrow.every((row) => visibleWidth(row) === 20), "every narrow row fits");
  assert.match(plain(narrow[1]), /^│ ■{16} │$/, "narrow track still uses the whole row");

  const currentId = telemetry.start();
  telemetry.event(currentId, { prompt_progress: { total: 3000, processed: 200, time_ms: 1000 } });
  telemetry.event(lostId, { prompt_progress: { total: 9000, processed: 8000, time_ms: 1000 }, choices: [{ delta: { content: "old" } }] });
  telemetry.end(lostId, true);
  assert.equal(session.requestActive, true, "an obsolete request cannot end the current one");
  assert.equal(session.prefillTotal, 3000, "late progress from the old request cannot replace the current progress");
  assert.equal(session.prefillActive, true, "late generation from the old request cannot end current prefill");
  telemetry.end(currentId, false);
  assert.equal(session.requestActive, false);
});

test("the bar keeps previous measurements distinct until this request reports new rates", () => {
  const session = { contextWindow: 10_000, lastReportedInput: 2000 };
  const bar = new TokenBarView({ session: { state: session }, parts: { system: 0, transcript: 0, toolWork: 0 } });
  const telemetry = createModelTelemetry(session);
  const first = telemetry.start("model-a");
  telemetry.event(first, { timings: { prompt_per_second: 125, predicted_per_second: 25 } });
  telemetry.end(first, false);

  const second = telemetry.start("model-a");
  assert.equal(session.prefillTotal, undefined, "previous prompt progress is not carried over");
  let line = bar.render(80)[0];
  assert.match(plain(line), /P 125\.0\* D 25\.0\*/);
  assert.ok(!line.includes(tokens.warn("P 125.0*")), "a previous rate is not live");
  assert.match(plain(bar.render(40)[0]), /P 125\.0\* D 25\.0\*/, "compact status retains both rates");

  telemetry.event(second, { prompt_progress: { total: 5000, processed: 500, cache: 0, time_ms: 0 } });
  assert.doesNotMatch(plain(bar.render(100)[0]), /~\d+s/, "a previous rate is not used for an ETA");
  telemetry.event(second, { prompt_progress: { total: 5000, processed: 1000, cache: 0, time_ms: 1000 } });
  line = bar.render(100)[0];
  assert.ok(line.includes(tokens.warn("P 1000.0")), "the current measurement is highlighted");
  assert.match(plain(line), /D 25\.0\*/);
  telemetry.event(second, { choices: [{ delta: { content: "hello" } }] });
  line = bar.render(100)[0];
  assert.ok(!line.includes(tokens.accent("D 25.0*")), "the previous decode rate is not live");
  telemetry.event(second, { choices: [{ delta: {}, finish_reason: "stop" }], timings: { predicted_per_second: 30 } });
  line = bar.render(100)[0];
  assert.ok(line.includes(tokens.accent("D 30.0")), "the final timing replaces the previous decode rate");
  telemetry.end(second, false);

  const third = telemetry.start("model-b");
  assert.equal(session.prefillRate, undefined, "different models do not inherit rates");
  assert.equal(session.decodeRate, undefined);
  telemetry.event(second, { timings: { prompt_per_second: 999, predicted_per_second: 999 } });
  assert.equal(session.decodeRate, undefined, "a late old event cannot restore a previous model's rate");
  telemetry.end(third, false);
});

test("model telemetry tracks delta-based prefill rate across heartbeats, handles missing cache, and detects generation start", () => {
  let responses = 0;
  const state = { onResponse: () => { responses += 1; } };
  const telemetry = createModelTelemetry(state);
  const id = telemetry.start();

  // Server headers arrive: onResponse fires once per request.
  telemetry.response(id);
  telemetry.response(id);
  assert.equal(responses, 1);

  // Omitted cache is unknown, not zero: do not invent the split or a rate.
  telemetry.event(id, { prompt_progress: { total: 2000, processed: 500, time_ms: 1000 } });
  assert.equal(state.prefillTotal, 2000);
  assert.equal(state.prefilledTokens, 500);
  assert.equal(state.prefillCached, undefined);
  assert.equal(state.reportedCachedTokens, undefined);
  assert.equal(state.prefillRate, undefined);

  telemetry.event(id, { prompt_progress: { total: 2000, processed: 500, cache: 200, time_ms: 1500 } });
  assert.equal(state.prefillCached, 200);
  assert.equal(state.prefillRate, 200);
  // A later heartbeat can omit the count; keep this request's reported value.
  telemetry.event(id, { prompt_progress: { total: 2000, processed: 500, time_ms: 2000 } });
  assert.equal(state.prefillCached, 200);
  assert.equal(state.prefillRate, 200);
  telemetry.event(id, { prompt_progress: { total: 2000, processed: 1000, time_ms: 3500 } });
  assert.equal(state.prefillRate, 250);
  assert.equal(state.prefillActive, true);

  // delta.reasoning clears prefillActive (matching pi-prefill).
  telemetry.event(id, { choices: [{ index: 0, delta: { reasoning: "thinking..." }, finish_reason: null }] });
  assert.equal(state.prefillActive, false);

  // Next request: finish_reason != null also clears prefillActive.
  const id2 = telemetry.start();
  telemetry.event(id2, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
  assert.equal(state.prefillActive, false);
  assert.equal(responses, 2, "first stream event also marks the request as responded");
});

test("the command registry drives the footer, and a key only fires where it is available", () => {
  let ran = 0;
  let chat = false;
  const registry = new Registry([
    {
      id: "fold",
      group: "the transcript",
      label: "fold the cards",
      key: "ctrl+e",
      run: () => {
        ran += 1;
      },
      available: () => chat,
    },
    {
      id: "palette",
      group: "anywhere",
      label: "palette",
      key: "ctrl+p",
      quiet: true,
      run: () => {
        ran += 10;
      },
      available: () => true,
    },
  ]);

  assert.equal(registry.dispatch("\u0005"), false, "an unavailable command releases the key to the view");
  assert.equal(ran, 0);
  chat = true;
  assert.equal(registry.dispatch("\u0005"), true);
  assert.equal(ran, 1);

  // When two views bind the same key, an unavailable command yields to the
  // later available one rather than blocking it.
  let sharedRan = 0;
  let layer = "context";
  const shared = new Registry([
    { id: "first", group: "a", label: "first", key: "d", run: () => { sharedRan += 100; }, available: () => layer === "context" },
    { id: "second", group: "b", label: "second", key: "d", run: () => { sharedRan += 200; }, available: () => layer === "archive" },
  ]);
  layer = "archive";
  assert.equal(shared.dispatch("d"), true);
  assert.equal(sharedRan, 200, "an unavailable binding lets a later binding on the same key run");

  // `^p` is in the registry but quiet, so it never crowds the footer.
  assert.deepEqual(registry.footer().map((command) => command.id), ["fold"]);
  assert.equal(registry.dispatch("\u0010"), true);
  assert.equal(ran, 11);
});

test("jump is one keystroke: a listed letter lands, anything else lands nowhere", () => {
  // §8: the overlay is a reminder of the keys, not a second scheme, so every
  // target's letter is the same letter `ctrl+o <letter>` takes. A letter that
  // is listed but does not jump would be a key the overlay lies about.
  const landed = [];
  const overlay = new JumpOverlay();
  overlay.onJump = (key) => landed.push(key);

  const destinations = [["c", "chat"], ["j", "jobs"], ["a", "atlas"], ["l", "ledger"], ["t", "tree"], ["x", "context"], ["s", "skills"]];
  assert.deepEqual(JUMP_TARGETS.map(({ key, view }) => [key, view]), destinations, "the shortcuts keep their destinations");
  for (const [key, view] of destinations) {
    overlay.handleInput(key);
    assert.equal(landed.at(-1), key, `${key} lands on ${view}`);
  }

  // Anything not on the list is not a destination, and closing is not jumping.
  const before = landed.length;
  overlay.handleInput("z");
  overlay.handleInput("\u001b");
  assert.equal(landed.length, before, "an unlisted letter and esc land nowhere");

  // The frame names every destination it offers, one row each.
  const shown = plain(overlay.render(60).join("\n"));
  for (const target of JUMP_TARGETS) {
    assert.ok(shown.includes(target.label), `${target.label} is drawn`);
    assert.ok(shown.includes(target.description.slice(0, 12)), `${target.label}'s description is drawn`);
  }
});

test("the drawn workspace is exact to its width, and the archive is a layer over it", () => {
  const width = 104;
  const transcript = previewTranscript(width);
  const context = previewContext(width);
  const archive = previewArchive(width);
  const tree = previewTree(width);

  for (const [name, frame] of [["transcript", transcript], ["context", context], ["archive", archive], ["tree", tree]]) {
    for (const line of frame.split("\n")) {
      assert.equal(visibleWidth(line), width, `${name}: every line is the frame's width — "${plain(line)}"`);
    }
    const lines = frame.split("\n").map(plain);
    assert.match(lines.at(-4), /\/ 32,768/, `${name}: the figures are in the bar's border`);
    assert.match(lines.at(-3), new RegExp(`^│ [■□]{${width - 4}} │$`), `${name}: track fills its own row`);
  }

  const shown = plain(transcript);
  assert.ok(shown.includes("cartographer"), "the header names the project");
  assert.ok(shown.includes("workspace") && shown.includes("brain") && shown.includes("layer"), "the sidebar's groups and its layer");
  assert.ok(shown.includes("you") && shown.includes("carto"), "the two voices");
  assert.ok(shown.includes("thinking") && shown.includes("read"), "the agent's work is cards, named by their tool");
  assert.ok(/\/ 32,768/.test(shown), "the context bar closes the frame");

  // The archive is the same UI over the other layer (§3.3), not a separate screen.
  const layer = plain(archive);
  assert.ok(/─ archive the person's/.test(layer), "the layer says what it is");
  assert.ok(layer.includes("restore") || layer.includes("delete for good"), "the person's keys are the footer's");
});

test("the archive marks first and applies now only on the second press, and says so between them", async () => {
  const view = new ArchiveView();
  const marked = [];
  const applied = [];
  view.onDelete = (id) => marked.push(id);
  view.onApplyNow = (id, action) => applied.push(`${action}:${id}`);
  view.setData({
    version: 1,
    items: [
      { id: "1", layer: "ephemeral", ephemeral: { kind: "plainText", text: "the first thing" }, sweptAtGeneration: "g", sweptAtCollapse: 1, sweptAt: 10 },
      { id: "2", layer: "ephemeral", ephemeral: { kind: "plainText", text: "the second thing" }, sweptAtGeneration: "g", sweptAtCollapse: 1, sweptAt: 20 },
    ],
  });

  assert.equal(view.deleteSelected(), "marked", "the first press marks it for delete");
  assert.deepEqual(marked, ["2"], "and the mark names the item the cursor is on");
  assert.deepEqual(applied, [], "nothing is applied by the first press");
  assert.match(view.render(80).join("\n"), /d again: delete now/, "the arming is visible, or the key looks broken");
  assert.equal(view.deleteSelected(), "applied", "the second press applies the mark now");
  assert.deepEqual(applied, ["delete:2"], "deleting the item the cursor named");

  // Moving the cursor withdraws the arm: a person who moved on did not mean it.
  view.deleteSelected();
  view.handleInput("j");
  view.handleInput("k");
  assert.equal(view.deleteSelected(), "marked", "the arm did not survive a move");
  assert.deepEqual(applied, ["delete:2"], "and nothing else was applied");
});

test("an archive mark is drawn with its action and its author, so it is not invisible", () => {
  const view = new ArchiveView();
  view.setData({
    version: 1,
    items: [
      {
        id: "1",
        layer: "ephemeral",
        ephemeral: { kind: "plainText", text: "marked by the agent" },
        sweptAtGeneration: "g",
        sweptAtCollapse: 1,
        sweptAt: 10,
        mark: { action: "restore", author: "agent" },
      },
    ],
  });
  const frame = view.render(90).join("\n");
  assert.match(frame, /→ restore at the next collapse · agent/, "the row says what the collapse will do, and who decided it");
  view.setData({ version: 1, items: [
    { id: "long-id", layer: "ephemeral", ephemeral: { kind: "readResult", text: "one" }, sweptAtGeneration: "g", sweptAtCollapse: 1, sweptAt: 20, pinned: "user", mark: { action: "delete", author: "user" } },
    { id: "2", layer: "ephemeral", ephemeral: { kind: "plainText", text: "two" }, sweptAtGeneration: "g", sweptAtCollapse: 1, sweptAt: 10, mark: { action: "restore", author: "agent" } },
  ] });
  const wide = plain(view.render(120).join("\n"));
  assert.match(wide, /readResult.*P long-id you/, "the item's own row identifies its kind and pin author");
  const narrow = plain(view.render(40).join("\n"));
  assert.match(narrow, /→ delete at the next collapse/, "a pin does not hide the delete mark");
  assert.match(narrow, /→ restore at the next collapse/, "the other marked item is visible too");
});

test("the archive's u withdraws the mark on the selected item, and refuses when there is none", () => {
  // The app's `u` calls withdrawSelected and reports the false: a key that looks
  // dead when the item carries no mark, rather than one that does nothing and
  // says nothing. Both halves are the guard — the mark is withdrawn where one
  // stands, and nowhere else.
  const view = new ArchiveView();
  const withdrawn = [];
  view.onWithdrawMark = (id) => withdrawn.push(id);
  view.setData({
    version: 1,
    items: [
      { id: "1", layer: "ephemeral", ephemeral: { kind: "plainText", text: "marked" }, sweptAtGeneration: "g", sweptAtCollapse: 1, sweptAt: 20, mark: { action: "restore", author: "agent" } },
      { id: "2", layer: "ephemeral", ephemeral: { kind: "plainText", text: "bare" }, sweptAtGeneration: "g", sweptAtCollapse: 1, sweptAt: 10 },
    ],
  });

  assert.equal(view.withdrawSelected(), true, "a mark on the selection is withdrawn");
  assert.deepEqual(withdrawn, ["1"], "and it names the item the cursor is on");

  view.handleInput("j");
  assert.equal(view.withdrawSelected(), false, "an item with no mark refuses");
  assert.deepEqual(withdrawn, ["1"], "and nothing else is withdrawn");

  // The key route takes the same path, so the footer's `u` is not decoration.
  view.handleInput("k");
  view.handleInput("u");
  assert.deepEqual(withdrawn, ["1", "1"], "u withdraws the selected item's mark");
});

test("archive filtering, bounded pages, full content and selection survive refresh", () => {
  const view = new ArchiveView();
  const items = Array.from({ length: 85 }, (_, i) => ({
    id: `item-${i}`, layer: "ephemeral", ephemeral: { kind: "toolResult", text: `result ${i} ${"long ".repeat(80)}needle-${i}`, data: { path: `file-${i}` } },
    sweptAtGeneration: "gen", sweptAtCollapse: 1, sweptAt: i,
  }));
  view.setData({ version: 1, items });
  const initial = plain(view.render(80).join("\n"));
  assert.match(initial, /items 1–20 of 85/);
  assert.ok(view.render(80).length < 100, "the list is bounded, not proportional to the archive");
  view.handleInput("G");
  assert.equal(view.selectedItem().id, "item-0");
  assert.match(plain(view.render(80).join("\n")), /items 81–85 of 85/);
  view.setData({ version: 1, items: [...items, { ...items[0], id: "new", sweptAt: 100 }] });
  assert.equal(view.selectedItem().id, "item-0", "refresh keeps the item, not the old index");
  view.handleInput("\r");
  const detail = plain(view.render(80).join("\n"));
  assert.match(detail, /needle-0/);
  assert.match(detail, /file-0/, "the full stored payload is accessible");
  view.handleInput("/");
  for (const char of "needle-42") view.handleInput(char);
  assert.equal(view.isFiltering(), true);
  view.handleInput("\r");
  assert.equal(view.selectedItem().id, "item-42");
  assert.equal(view.isFiltering(), false);
  assert.match(plain(view.panelText().title), /\/needle-42/);
});

test("archive mouse selection and delete confirmation are cancelled by other actions", () => {
  const view = new ArchiveView();
  view.setData({ version: 1, items: ["one", "two"].map((id, i) => ({ id, layer: "ephemeral", ephemeral: { kind: "plainText", text: id }, sweptAtGeneration: "g", sweptAtCollapse: 0, sweptAt: 2 - i })) });
  const frame = view.render(80).map(plain);
  const secondRow = frame.findIndex((line) => line.includes("two"));
  view.handleMouse({ type: "click", button: "left", x: 2, y: secondRow, screenX: 2, screenY: secondRow, width: 80, height: 20, shift: false, alt: false, ctrl: false });
  assert.equal(view.selectedItem().id, "two");
  const applied = [];
  view.onApplyNow = (id, action) => applied.push([id, action]);
  view.deleteSelected();
  view.restoreSelected();
  assert.equal(view.deleteSelected(), "marked", "restore cancels the delete confirmation");
  view.handleInput("!");
  assert.equal(view.deleteSelected(), "marked", "! does not bypass delete confirmation");
  assert.deepEqual(applied, []);
});

test("marked Chat entries in the transcript show their pending action", () => {
  const view = new TranscriptView();
  view.setEntries([
    { kind: "agent", recordId: "1", handle: "C1", text: "first", mark: { action: "delete", author: "user" } },
    { kind: "agent", recordId: "2", handle: "C2", text: "second", mark: { action: "archive", author: "agent" } },
  ]);
  const frame = plain(view.render(80).join("\n"));
  assert.match(frame, /delete on collapse · you/);
  assert.match(frame, /archive on collapse · agent/);
  view.setEntries([{ kind: "agent", recordId: "1", handle: "C1", text: "first" }]);
  assert.doesNotMatch(plain(view.render(80).join("\n")), /on collapse/);
});

test("a Brain delete mark appears on the Context row until withdrawn", () => {
  let brain = emptyBrain();
  brain = applyWrite(brain, { kind: "chat.record", record: { id: "c1", author: "agent", text: "remember this", createdAt: 1, updatedAt: 1 } }, 1);
  const view = new ContextView();
  const refresh = () => view.setData({ brain, systemPrompt: "system", tools: [], transcriptMessages: [], toolWorkItems: [], stateBlockText: "state" });
  refresh();
  view.handleInput("j");
  view.onDelete = (part, id, now) => {
    assert.deepEqual({ part, id, now }, { part: "chat", id: "c1", now: false });
    brain = applyWrite(brain, { kind: "mark.set", target: "chat", id, action: "delete", author: "user" }, 2);
    refresh();
  };
  view.handleInput("d");
  assert.match(plain(view.render(40).join("\n")), /delete on collapse · you/);
  assert.equal(brain.chat.length, 1, "the mark does not delete the record yet");
  brain = applyWrite(brain, { kind: "mark.clear", target: "chat", id: "c1", author: "user" }, 3);
  refresh();
  assert.doesNotMatch(plain(view.render(40).join("\n")), /delete on collapse/);
});

test("ephemeral delete and archive confirmation are visible and cancellable", () => {
  let brain = emptyBrain();
  const view = new ContextView();
  const id = "generation:7:t0";
  const refresh = () => view.setData({ brain, systemPrompt: "system", tools: [], transcriptMessages: [], toolWorkItems: [{ id, kind: "reasoning", text: "some thought" }], stateBlockText: "state" });
  const archived = [];
  view.onArchive = (part, target, now) => archived.push({ part, target, now });
  view.onDelete = (_part, target) => { brain = applyWrite(brain, { kind: "ephemeral.delete-mark", id: target, marked: true }, 1); refresh(); };
  view.onWithdrawMark = (_part, target) => { brain = applyWrite(brain, { kind: "ephemeral.delete-mark", id: target, marked: false }, 1); refresh(); };
  refresh();
  view.handleInput("j");
  view.handleInput("d");
  assert.match(plain(view.render(50).join("\n")), /delete on collapse/);
  view.handleInput("u");
  assert.doesNotMatch(plain(view.render(50).join("\n")), /delete on collapse/);
  view.handleInput("a");
  assert.equal(archived.length, 0);
  const highlighted = view.render(80).find((line) => plain(line).includes("some thought"));
  assert.match(highlighted, /\x1b\[/, "confirmation has styled ink");
  view.handleInput("u");
  view.handleInput("a");
  assert.equal(archived.length, 0, "withdraw cancelled the first confirmation");
  view.handleInput("a");
  assert.deepEqual(archived, [{ part: "tool-work", target: id, now: true }]);
});

test("every marked Brain record is indicated in Context and in its book", () => {
  let brain = emptyBrain();
  brain = applyWrite(brain, { kind: "atlas.upsert", node: { id: "a", title: "a very long atlas title that should not hide the mark", text: "body", links: [], attachments: [], createdAt: 1, updatedAt: 1 } }, 1);
  brain = applyWrite(brain, { kind: "ledger.upsert", entry: { id: "l", kind: "note", text: "a very long ledger entry that should not hide the mark", status: "open", answer: null, pinned: "agent", createdAt: 2, updatedAt: 2 } }, 2);
  brain = applyWrite(brain, { kind: "chat.record", record: { id: "c", author: "agent", text: "chat", createdAt: 3, updatedAt: 3 } }, 3);
  const view = new ContextView();
  for (const action of ["delete", "archive"]) {
    for (const author of ["user", "agent"]) {
      for (const [target, id] of [["atlas", "a"], ["ledger", "l"], ["chat", "c"]]) {
        brain = applyWrite(brain, { kind: "mark.set", target, id, action, author }, 4);
      }
      view.setData({ brain, systemPrompt: "system", tools: [], transcriptMessages: [], toolWorkItems: [], stateBlockText: "state" });
      const rows = view.render(40).map(plain);
      for (const handle of ["A1", "L1", "C1"]) {
        const row = rows.find((line) => new RegExp(`\\b${handle}\\b`).test(line));
        assert.ok(row?.includes(`${action} on collapse · ${author === "user" ? "you" : "agent"}`), `${handle}: ${action} by ${author}`);
      }
      const atlas = new AtlasView();
      atlas.setData(brain, []);
      const ledger = new LedgerView();
      ledger.setData(brain);
      for (const [book, handle] of [[atlas, "A1"], [ledger, "L1"]]) {
        for (const width of [40, 100]) {
          const row = book.render(width).map(plain).find((line) => new RegExp(`\\b${handle}\\b`).test(line) && line.includes("◆"));
          assert.ok(row?.includes(action), `${handle}: ${action} visible at width ${width}`);
        }
      }
    }
  }
});

test("the context cursor wraps between entries and survives refreshes and deletions", () => {
  const data = () => ({
    brain: emptyBrain(),
    systemPrompt: "you are carto",
    tools: [],
    transcriptMessages: [{ id: "u1", entry: 9, order: -1, role: "user", text: "hello" }],
    toolWorkItems: [
      { id: "g1:7:t0", entry: 7, order: 0, kind: "reasoning", text: "thinking one" },
      { id: "g1:7:c1", entry: 7, order: 1, kind: "toolCall", name: "tree", args: "{}" },
      { id: "g1:8:r", entry: 8, order: 99, kind: "toolResult", output: "result one" },
    ],
    stateBlockText: "<carto-state>\n</carto-state>",
  });
  const view = new ContextView();
  view.setData(data());
  const selected = () => {
    const rows = view.render(100).map(plain).filter((line) => line.startsWith("▌"));
    assert.equal(rows.length, 1, "exactly one entry has a visible cursor");
    return rows[0];
  };

  // Section headings have no cursor: crossing one must not make it disappear.
  for (const key of ["j", "k"]) {
    for (let press = 0; press < 12; press += 1) {
      view.handleInput(key);
      selected();
    }
  }

  // The edges wrap, skipping the section headings in both directions.
  view.handleInput("g");
  const first = selected();
  view.handleInput("G");
  const last = selected();
  view.handleInput("j");
  assert.equal(selected(), first, "j at the last entry wraps to the first");
  view.handleInput("k");
  assert.equal(selected(), last, "k at the first entry wraps to the last");

  // The app re-renders this view on a timer while a run is going. That refresh
  // used to reset the cursor to the top; it must hold the entry instead.
  view.handleInput("g");
  view.handleInput("j");
  view.handleInput("j");
  const before = selected();
  assert.match(before, /tree/);
  view.setData(data());
  assert.equal(selected(), before, "the cursor held its entry across the refresh");

  const changed = data();
  changed.toolWorkItems.unshift({ id: "g1:6:t0", entry: 6, order: 0, kind: "reasoning", text: "new earlier item" });
  view.setData(changed);
  assert.match(selected(), /tree/, "a new earlier row does not move the selection to a different item");
  let target;
  view.onDelete = (part, id, now) => { target = { part, id, now }; };
  view.handleInput("!");
  view.handleInput("d");
  assert.deepEqual(target, { part: "tool-work", id: "g1:7:c1", now: true });

  // Remove the last body entry as an apply-now action would; the state block
  // still follows it, but the cursor should move up to the preceding entry.
  view.handleInput("G");
  view.handleInput("k");
  assert.match(selected(), /hello/);
  view.handleInput("k");
  assert.match(selected(), /result one/);
  view.handleInput("j");
  const removed = data();
  removed.transcriptMessages = [];
  view.onDelete = () => view.setData(removed);
  view.handleInput("!");
  view.handleInput("d");
  assert.match(selected(), /result one/, "deleting the last body entry selects its predecessor");
});

test("a moving cursor is scrolled into view rather than off the pane", () => {
  const view = new ContextView();
  const revealed = [];
  view.onReveal = (start, end) => revealed.push([start, end]);
  view.setData({
    brain: emptyBrain(),
    systemPrompt: "you are carto",
    tools: [],
    transcriptMessages: [{ id: "u1", entry: 9, order: -1, role: "user", text: "hello" }],
    toolWorkItems: [
      { id: "g1:7:t0", entry: 7, order: 0, kind: "reasoning", text: "thinking one" },
      { id: "g1:7:c1", entry: 7, order: 1, kind: "toolCall", name: "tree", args: "{}" },
    ],
    stateBlockText: "<carto-state>\n</carto-state>",
  });
  const lines = view.render(100);
  assert.equal(revealed.length, 0, "nothing is revealed before there is a row to reveal");

  view.handleInput("j");
  assert.equal(revealed.length, 1, "a move asks the pane to show the row");
  const [start, end] = revealed.at(-1);
  assert.ok(start >= 0 && end > start && end <= lines.length, "the range is real rendered lines");

  view.handleInput("G");
  const final = revealed.at(-1);
  assert.equal(final[1], lines.length, "the last entry's range ends at the last line");
});

test("the body is the order the model reads, even when the ids are sweep keys", () => {
  // The sweep names an item `generation:entry:part` for the archive, and that id
  // is what a pin uses. It carries no order: parsing it as a number yields 0,
  // which used to float every piece of tool work above the person's message.
  // Order comes from the entry and the part, which is what the app supplies.
  const view = new ContextView();
  view.setData({
    brain: emptyBrain(),
    systemPrompt: "you are carto",
    tools: [],
    transcriptMessages: [
      // Entry 9: what the person said, so it comes last of the three.
      { id: "u1", entry: 9, order: -1, role: "user", text: "let's build a dice roller" },
    ],
    toolWorkItems: [
      { id: "gen-20261121T120000Z-ab12:7:t0", entry: 7, order: 0, kind: "reasoning", text: "start with the tree" },
      { id: "gen-20261121T120000Z-ab12:7:c1", entry: 7, order: 1, kind: "toolCall", name: "tree", args: '{ "depth": 3 }' },
      { id: "gen-20261121T120000Z-ab12:8:r", entry: 8, order: Number.MAX_SAFE_INTEGER, kind: "toolResult", output: "Anchored at src, depth 3." },
    ],
    stateBlockText: "<carto-state>\n</carto-state>",
  });
  const frame = plain(view.render(110).join("\n"));
  const at = (needle) => {
    const index = frame.indexOf(needle);
    assert.notEqual(index, -1, `${needle} is in the body`);
    return index;
  };
  // The model reads: thinking, the call, its result, then the message that came
  // after. A closed row carries the item's own summary, so the order is read off
  // the rows themselves — the call's arguments name its row where its label
  // alone could be confused with the thinking above it.
  assert.ok(at("start with the tree") < at('"depth": 3'), "thinking precedes the call it produced");
  assert.ok(at('"depth": 3') < at("Anchored at src"), "the call precedes its result");
  assert.ok(at("Anchored at src") < at("dice roller"), "and the person's message is last, where it arrived");
});

test("a pinned file is in the head, under the tree's handle, with the person who pinned it", () => {
  const view = new ContextView();
  view.setData({
    brain: { ...emptyBrain(), files: [{ path: "notes.md", pinned: "user", createdAt: 1 }] },
    person: "OracleToes",
    systemPrompt: "you are carto",
    tools: [],
    transcriptMessages: [],
    toolWorkItems: [],
    stateBlockText: "<carto-state>\n</carto-state>",
    treeHandles: { "notes.md": "F7" },
  });
  const frame = plain(view.render(110).join("\n"));
  assert.ok(frame.includes("notes.md"), "the file is in the head");
  assert.match(frame, /F7/, "under the handle the tree gave it");
  assert.match(frame, /pinned by OracleToes/, "and says whose pin it is");
});

test("a pin reads the same in the block and in the view: P and the handle of what it marks", () => {
  // One pinned item, added the way the Brain adds one, so its handle comes from
  // the handle table and both renderings have to agree on the name (§5.4).
  let brain = emptyBrain();
  brain = applyWrite(brain, { kind: "ephemeral.pin", item: { id: "gen:1:t0", text: "kept", kind: "reasoning", createdAt: 1, pinned: "user" } }, 1);
  const handle = brain.handles.entries.find((entry) => entry.id === "gen:1:t0").handle;

  const block = renderStateBlock({
    person: "OracleToes",
    contextWindow: 32768,
    lastReportedInput: 9000,
    systemTokens: 500,
    transcriptTokens: 300,
    toolWorkTokens: 200,
    toolWorkSince: 20,
    sizes: { atlas: 0, ledger: 0, chat: 0, ephemera: 100, files: 0 },
    pending: [],
    pinned: [{ handle, author: "user" }],
    marks: [],
    stale: [],
    resolveHandle: (kind, id) => (kind === "ephemera" && id === "gen:1:t0" ? handle : undefined),
    mode: "edit",
    tree: { root: "/project", depth: 1, lines: [] },
  });
  assert.match(block, new RegExp(`pins:\\n  P ${handle} · placed by OracleToes`));

  const view = new ContextView();
  view.setData({
    brain,
    systemPrompt: "you are carto",
    tools: [],
    transcriptMessages: [],
    toolWorkItems: [],
    stateBlockText: block,
    person: "OracleToes",
  });
  // Same person, same handle: the view and the block agree on both.
  assert.match(plain(view.render(120).join("\n")), new RegExp(`P ${handle} OracleToes`), "the view names the pin the block names");
});

test("the tree view shows the harness's own facts: handles, attached notes, pins, deep sizes", () => {
  const frame = previewTree(110);
  const shown = plain(frame);

  // Handles come from the same minting the block uses, so a file the tree lists
  // wears the handle the `read` tool would take.
  assert.match(shown, /F1\b/, "files carry their handles");
  assert.match(shown, /D1\b/, "directories carry theirs");

  // A note attached to a file, and the node's handle, on the file's own row: this
  // is the fact that makes the tree more than a listing.
  assert.ok(shown.includes("A1") && shown.includes("brain.ts"), "an attached Atlas node is named on the file it attaches to");
  assert.ok(shown.includes("A2") && shown.includes("handles.ts"), "and so is the second one");

  // The pin on the row itself, not merely somewhere in the frame: the head is
  // holding this file's bytes, and `P` beside its handle is how the row says so.
  const pinnedRow = shown.split("\n").find((line) => line.includes("brain.ts"));
  assert.ok(pinnedRow !== undefined, "the pinned file is in the tree");
  assert.match(pinnedRow, /brain\.ts\s+P\b/, "the pinned file's own row carries P");

  // The detail pane teaches the interface rather than only describing the row,
  assert.match(shown, /read F\d/, "the pane names the call the file's handle is for");
  assert.match(shown, /`collapse` `keep` holds it/, "and how the agent keeps it");

  // A directory shows its scanned size, with a lower-bound marker when partial.
  assert.match(shown, /(?:>=)?\d+(\.\d+)?[BKMG]?\s+src/, "directories carry a deep size");
});

test("the tree view shows a handle only where the agent's latest tree result gave one, and names the rest by path", async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { TreeView } = await import("../dist/ui/tree-view.js");
  const root = mkdtempSync(join(tmpdir(), "carto-tree-agent-handles-"));
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "alpha.ts"), "a");
    writeFileSync(join(root, "src", "beta.ts"), "b");
    const view = new TreeView();
    const base = { root, anchor: { anchor: root, depth: 2 }, brain: emptyBrain() };
    view.setData(base);
    const none = plain(view.render(120).join("\n"));
    assert.doesNotMatch(none, /\b[FD]\d+\b/, "no agent map, no handles");
    assert.match(none, /read src\/alpha\.ts|read src\/beta\.ts|starts the tree here/, "the pane names things by path");
    view.setData({ ...base, agentHandles: new Map([[join(root, "src", "beta.ts"), "F7"]]) });
    const some = plain(view.render(120).join("\n"));
    assert.match(some, /beta\.ts/);
    assert.match(some, /F7/);
    assert.equal((some.match(/\bF\d+\b/g) ?? []).length >= 1, true);
    assert.doesNotMatch(some, /\bD\d+\b|\bF1\b/, "entries outside the map have none");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// feature/fewer-tools: no agent tool moves the Tree view any more. Break: the
// person is held at the root at depth 2, so a deeper file cannot be pinned.
test("the person reaches and pins a file at any depth: +/- change the depth, > and < move the anchor", async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { TreeView } = await import("../dist/ui/tree-view.js");
  const { moveTree } = await import("../dist/runtime/project-tree.js");
  const root = mkdtempSync(join(tmpdir(), "carto-tree-move-"));
  try {
    const deep = join(root, "a", "b", "c", "d");
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, "leaf.ts"), "x");
    const view = new TreeView();
    let anchor = { anchor: root, depth: 2 };
    const pins = [];
    view.onTogglePin = (path, directory) => pins.push([path, directory]);
    // The host's part, as app.ts does it: keep the place, refresh the view.
    view.onMove = (move) => { anchor = moveTree(root, anchor, move); view.setData({ root, anchor, brain: emptyBrain() }); };
    view.setData({ root, anchor, brain: emptyBrain() });
    const shown = () => plain(view.render(140).join("\n"));
    assert.doesNotMatch(shown(), /leaf\.ts/);
    for (const key of ["+", "+", "+"]) view.handleInput(key);
    assert.match(shown(), /leaf\.ts/, "three levels more show it");
    view.handleInput("G");
    view.handleInput("p");
    assert.deepEqual(pins, [[join(deep, "leaf.ts"), false]], "and it can be pinned");
    view.handleInput(">");
    assert.equal(anchor.anchor, deep, "> on a file starts at its directory");
    rmSync(join(root, "a", "b"), { recursive: true });
    view.handleInput("<");
    assert.equal(anchor.anchor, join(root, "a"), "< skips directories that are gone");
    view.handleInput("<");
    view.handleInput("<");
    assert.equal(anchor.anchor, root, "and stops at the project root");
    for (let i = 0; i < 9; i += 1) view.handleInput("-");
    assert.equal(anchor.depth, 1, "the depth stops at 1");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Breaks found in review: (1) the directory the Tree view starts at is deleted
// (a clean build) and the sidebar's count throws, which ended the program; (2)
// `>` on a directory that has just gone strands the view; (3) quick `+` presses
// before a refresh count as one.
test("a Tree view place whose directory is deleted falls back to one that exists, for the view and the sidebar, and quick moves add up", async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { countSidebar } = await import("../dist/ui/app.js");
  const { moveTree, standingPlace } = await import("../dist/runtime/project-tree.js");
  const root = mkdtempSync(join(tmpdir(), "carto-tree-gone-"));
  try {
    mkdirSync(join(root, "app", "build"), { recursive: true });
    writeFileSync(join(root, "app", "main.ts"), "x");
    const start = { anchor: root, depth: 2, limit: 50 };
    const inBuild = moveTree(root, start, { anchor: join(root, "app", "build") });
    assert.equal(inBuild.anchor, join(root, "app", "build"));
    rmSync(join(root, "app", "build"), { recursive: true });
    const counts = countSidebar(emptyBrain(), root, 0, undefined, inBuild);
    assert.deepEqual([counts.treeDirs, counts.treeFiles], [0, 1], "the sidebar counts app/, and does not throw");
    assert.deepEqual(standingPlace(root, inBuild), { anchor: join(root, "app"), depth: 2, limit: 50, offset: 0 });
    assert.equal(moveTree(root, start, { anchor: join(root, "app", "build") }).anchor, join(root, "app"), "a place that is gone is never stored");
    const plus = { depthBy: 1 };
    assert.equal([plus, plus, plus].reduce((place, move) => moveTree(root, place, move), start).depth, 5);
    assert.doesNotThrow(() => countSidebar(emptyBrain(), root, 0, undefined, { anchor: join(root, "..", ".."), depth: 2 }));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("tree retains annotations in narrow rows and pinned filtering sees folded descendants", async (t) => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { execFileSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { TreeView } = await import("../dist/ui/tree-view.js");
  const repo = mkdtempSync(join(tmpdir(), "carto-tree-marks-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", repo]);
  const root = join(repo, "project");
  mkdirSync(join(root, "src"), { recursive: true });
  const filename = "a-very-long-file-name-that-needs-to-be-truncated.ts";
  const path = join(root, "src", filename);
  writeFileSync(path, "data");
  let brain = emptyBrain();
  brain = applyWrite(brain, { kind: "atlas.upsert", node: { id: "a1", title: "note", text: "note", links: [], attachments: [{ kind: "file", path: `src/${filename}` }], createdAt: 1, updatedAt: 1 } }, 1);
  brain = applyWrite(brain, { kind: "file.pin", path, pinned: "user" }, 1);
  const view = new TreeView();
  view.setData({ root, anchor: { anchor: root, depth: 2 }, brain });
  const row = plain(view.render(90).find((line) => plain(line).includes("a-very")) ?? "").split("│")[0];
  assert.match(row, /P\s+A1!?\s+new\s+4B/, "pin, note, git status and size survive a long name in a nested project");
  view.handleInput("h"); // Fold src.
  assert.doesNotMatch(plain(view.render(90).join("\n")), /a-very/);
  view.handleInput("f");
  assert.match(plain(view.render(90).join("\n")), /a-very/, "pinned-only sees past the fold");
  assert.equal(view.selectedEntry()?.path, path);
  view.handleInput("f");
  assert.doesNotMatch(plain(view.render(90).join("\n")), /a-very/, "the original fold is preserved");
  view.setData({ root, anchor: { anchor: root, depth: 2, limit: 1 }, brain });
  view.handleInput("f");
  assert.match(plain(view.render(90).join("\n")), /No pinned files on this page at this depth/);
});

/**
 * One frame of a cursor view in its pane, the way the app wires it (app.ts):
 * the scroll view renders the child, the layout sizes the pane, and the
 * child's cursor line scrolls the pane only when it is off screen.
 */
const paneOf = async (view, viewport, width = 120) => {
  const { PaneScrollView } = await import("../dist/ui/frame.js");
  const scroll = new PaneScrollView(view.listPane, { primary: false, overscroll: "contain" });
  view.onCursorLine = (line) => {
    const height = scroll.viewportHeight;
    if (height <= 0) return;
    const top = scroll.scrollTop;
    if (line < top + 1) scroll.scrollTo(line - 1);
    else if (line >= top + height - 1) scroll.scrollTo(line - (height - 2));
  };
  const frame = () => scroll.updateLayout(scroll.render(width).length, viewport, () => {});
  frame();
  frame();
  return { scroll, frame };
};

test("the wheel scrolls the tree pane past its cursor, and a key brings the cursor back", async (t) => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { TreeView } = await import("../dist/ui/tree-view.js");
  const root = mkdtempSync(join(tmpdir(), "carto-tree-wheel-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (let index = 0; index < 40; index += 1) writeFileSync(join(root, `f${String(index).padStart(2, "0")}.ts`), "x");
  const view = new TreeView();
  view.setData({ root, anchor: { anchor: root, depth: 1 }, brain: emptyBrain() });
  const { scroll, frame } = await paneOf(view, 10);
  assert.equal(scroll.scrollTop, 0, "the cursor starts on the first row, at the top");

  // The wheel moves the pane well past the cursor; the next frames leave it there.
  scroll.scrollBy(20);
  frame();
  assert.equal(scroll.scrollTop, 20, "the render after the wheel keeps the wheel's position");
  frame();
  view.setData({ root, anchor: { anchor: root, depth: 1 }, brain: emptyBrain() });
  frame();
  assert.equal(scroll.scrollTop, 20, "a refresh that keeps the cursor on its entry does not snap the pane back");
  scroll.scrollBy(-15);
  frame();
  assert.equal(scroll.scrollTop, 5, "the wheel scrolls back up freely");

  // A key that moves the selection brings the cursor row back into view.
  view.handleInput("j");
  frame();
  frame();
  const cursor = plain(scroll.render(120).join("\n")).split("\n").findIndex((line) => line.includes("▌"));
  assert.ok(cursor >= scroll.scrollTop && cursor < scroll.scrollTop + 10, `cursor line ${cursor} is inside the pane at ${scroll.scrollTop}`);
  assert.equal(scroll.scrollTop, 0, "the pane moved back to the cursor, with a row of context above it");
  view.handleInput("G");
  frame();
  frame();
  assert.equal(scroll.scrollTop, scroll.render(120).length - 10, "G brings the last row into view");
});

test("the wheel scrolls the skills pane past its cursor, and a key brings the cursor back", async () => {
  const { SkillsView } = await import("../dist/ui/skills-view.js");
  const skills = Array.from({ length: 40 }, (_, index) => ({ name: `s${String(index).padStart(2, "0")}`, description: "d", path: `/x/s${index}/SKILL.md`, body: "body", group: "" }));
  const view = new SkillsView();
  view.setData({ skills, enabled: [], roots: [] });
  const { scroll, frame } = await paneOf(view, 10, 100);
  assert.equal(scroll.scrollTop, 0);
  scroll.scrollBy(20);
  frame();
  frame();
  assert.equal(scroll.scrollTop, 20, "the render after the wheel keeps the wheel's position");
  view.setData({ skills, enabled: ["s05"], roots: [] });
  frame();
  assert.equal(scroll.scrollTop, 20, "a refresh that keeps the selection does not snap the pane back");
  view.handleInput("j");
  frame();
  frame();
  assert.ok(scroll.scrollTop <= 3, `the pane moved back to the cursor (top ${scroll.scrollTop})`);
});

test("the tree pins the file under the cursor with p, and a directory or a filter never does", async (t) => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { TreeView } = await import("../dist/ui/tree-view.js");
  const root = mkdtempSync(join(tmpdir(), "carto-tree-pin-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "a.ts"), "export {};\n");
  const view = new TreeView();
  view.setData({ root, anchor: { anchor: root, depth: 3 }, brain: emptyBrain() });
  view.render(100);
  const asked = [];
  view.onTogglePin = (path, directory) => asked.push([path, directory]);

  // The first row is the directory: the callback hears it so it can say so, and nothing is pinned.
  view.handleInput("p");
  assert.deepEqual(asked, [[join(root, "src"), true]]);
  view.handleInput("j");
  view.handleInput("p");
  assert.deepEqual(asked[1], [join(root, "src", "a.ts"), false], "a file is named by the absolute path the tree shows");

  // While `/` takes text, p is a letter of the filter.
  view.handleInput("/");
  assert.equal(view.isFiltering(), true);
  view.handleInput("p");
  assert.equal(asked.length, 2);
});

test("tree page controls track the same page and never mint a handle for context ancestors", async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { TreeView } = await import("../dist/ui/tree-view.js");
  const root = mkdtempSync(join(tmpdir(), "carto-tree-pages-ui-"));
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "a"), "a");
    writeFileSync(join(root, "src", "b"), "b");
    const view = new TreeView();
    const offsets = [];
    view.onMove = ({ offset }) => offsets.push(offset);
    view.setData({ root, anchor: { anchor: root, depth: 2, limit: 1 }, brain: emptyBrain() });
    view.handleInput("]");
    assert.deepEqual(offsets, [1]);
    const { projectTreeView } = await import("../dist/runtime/project-tree.js");
    const agentHandles = projectTreeView(root, root, 2, emptyBrain(), { limit: 1, offset: 1 }).handles;
    view.setData({ root, anchor: { anchor: root, depth: 2, limit: 1, offset: 1 }, brain: emptyBrain(), agentHandles });
    const shown = plain(view.render(120).join("\n"));
    assert.match(shown, /ancestor shown for context; no handle on this page/);
    assert.match(shown, /F1/);
    view.handleInput("[");
    assert.deepEqual(offsets, [1, 0]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Atlas and Ledger mark, withdraw and apply now from the list and from the detail pane", () => {
  for (const [name, View, seed] of [
    ["atlas", AtlasView, (brain) => brain.atlas.push({ id: "n1", title: "node", text: "t", links: [], attachments: [], createdAt: 1, updatedAt: 1 })],
    ["ledger", LedgerView, (brain) => brain.ledger.push({ id: "n1", kind: "note", text: "t", status: "open", answer: null, createdAt: 1, updatedAt: 1 })],
  ]) {
    const brain = emptyBrain();
    seed(brain);
    const view = new View();
    if (name === "atlas") view.setData(brain, []); else view.setData(brain);
    const heard = [];
    view.controls.onMark = (id, action, now) => heard.push(["mark", id, action, now]);
    view.controls.onWithdraw = (id) => heard.push(["withdraw", id]);

    view.handleInput("a");
    view.handleInput("d");
    view.handleInput("u");
    assert.deepEqual(heard, [["mark", "n1", "archive", false], ["mark", "n1", "delete", false], ["withdraw", "n1"]], `${name}: the list's keys`);

    // `!` arms the next mark only, says so in the border, and is spent by it.
    heard.length = 0;
    view.handleInput("!");
    assert.match(plain(view.listText().alert), /applies now/, `${name}: the border says the next mark is immediate`);
    view.handleInput("a");
    view.handleInput("a");
    assert.deepEqual(heard, [["mark", "n1", "archive", true], ["mark", "n1", "archive", false]], `${name}: arming is spent by one mark`);

    // The detail pane has the same keys; paging moved to ctrl+d / ctrl+u.
    heard.length = 0;
    view.handleInput("l");
    view.handleInput("d");
    assert.deepEqual(heard, [["mark", "n1", "delete", false]], `${name}: the detail pane marks too`);
    view.handleInput("h");

    // A filter takes letters, so a mark key is not a mark while it is open.
    heard.length = 0;
    view.handleInput("/");
    assert.equal(view.isFiltering(), true);
    view.handleInput("a");
    view.handleInput("d");
    assert.deepEqual(heard, [], `${name}: a filter swallows the letters`);
  }
});

test("a person's line said since the freeze is one row, the body's, and it acts on its Chat record", () => {
  const view = new ContextView();
  const brain = emptyBrain();
  brain.handles = {
    counters: { C: 3 },
    entries: [
      { kind: "chat", id: "c1", handle: "C1", timestamp: 1 },
      { kind: "chat", id: "c2", handle: "C2", timestamp: 2 },
      { kind: "chat", id: "c3", handle: "C3", timestamp: 3 },
    ],
  };
  brain.chat.push({ id: "c1", author: "user", text: "said before the collapse", createdAt: 1, updatedAt: 1 });
  brain.chat.push({ id: "c2", author: "user", text: "said just now", createdAt: 2, updatedAt: 2 });
  brain.chat.push({ id: "c3", author: "agent", text: "the agent answered", createdAt: 3, updatedAt: 3 });
  const marked = [];
  view.onDelete = (part, id) => marked.push([part, id]);
  view.setData({
    brain,
    systemPrompt: "system",
    // The frozen head holds only the first record.
    projectionText: "Chat — what you and x have said to each other\nC1 [x] — 1970-01-01T00:00:00.001Z\n  said before the collapse",
    tools: [],
    transcriptMessages: [{ id: 5, entry: 5, order: -1, role: "user", text: "said just now" }],
    toolWorkItems: [],
    stateBlockText: "state",
  });
  const shown = view.render(100).map(plain).join("\n");
  assert.equal(shown.split("said just now").length - 1, 1, "the live line is shown once");
  assert.ok(shown.includes("said before the collapse"), "the frozen record is in the head");
  assert.ok(!shown.includes("the agent answered"), "the agent's own is not in the head yet, so it is not listed there");
  // The body row is the record: the cursor on it pins that record.
  for (let step = 0; step < 12; step += 1) {
    view.handleInput("j");
    view.handleInput("d");
  }
  assert.ok(marked.some(([part, id]) => part === "chat" && id === "c2"), "a mark on the live line reaches the Chat record");
  assert.ok(!marked.some(([part]) => part === "transcript"), "and not a swept copy");
});

// ── The context view shows what the model reads, and nothing standing in for it ──

const FROZEN_HEAD = [
  "Atlas — what you understand about the project",
  "A1 Plan — 1970-01-01T00:00:00.000Z",
  "  the frozen words",
  "",
  "Pinned files — read again at this collapse",
  "notes.md · pinned by OracleToes",
  lengthLine("line one of the file\n\n  line three of the file"),
  "line one of the file",
  "",
  "  line three of the file",
  "src/gone.ts · pinned by you",
  "  (this file could not be read at the collapse)",
  "",
  "Pinned — what OracleToes kept in front of you",
  "X1 [reasoning] a thought kept",
  "  across two lines",
].join("\n");

function frozenBrain() {
  const brain = emptyBrain();
  brain.handles = {
    counters: { A: 1, X: 1 },
    entries: [
      { kind: "atlas", id: "a1", handle: "A1", timestamp: 0 },
      { kind: "ephemera", id: "gen:1:t0", handle: "X1", timestamp: 1 },
    ],
  };
  brain.atlas.push({ id: "a1", title: "Plan", text: "rewritten since the freeze", links: [], attachments: [], createdAt: 0, updatedAt: 5 });
  brain.ephemera.push({ id: "gen:1:t0", text: "a thought kept\nacross two lines", kind: "reasoning", createdAt: 1, pinned: "user" });
  brain.files = [{ path: "notes.md", pinned: "user", createdAt: 1 }, { path: "src/gone.ts", pinned: "agent", createdAt: 1 }];
  return brain;
}

function contextOf(extra = {}) {
  const view = new ContextView();
  view.setData({
    brain: frozenBrain(),
    person: "OracleToes",
    systemPrompt: "you are carto",
    projectionText: FROZEN_HEAD,
    tools: [],
    transcriptMessages: [],
    toolWorkItems: [],
    stateBlockText: "<carto-state>\n[EDIT MODE]\n</carto-state>",
    ...extra,
  });
  view.toggleAll();
  return view;
}

test("a pinned file's row is the file's lines as the head holds them, in both views", () => {
  const view = contextOf();
  const human = plain(view.render(100).join("\n"));
  assert.ok(human.includes("line one of the file") && human.includes("line three of the file"), "the person reads the file itself");
  assert.ok(!human.includes("read again at every collapse"), "no sentence about the file stands in for it");
  assert.ok(!human.includes("(read at the next collapse"), "and no promise of a reading");
  // What the file's row does not say it was reading is not invented for the other.
  assert.ok(human.includes("(this file could not be read at the collapse)"), "a file the collapse could not read says so, in the head's own words");
  view.handleInput("\t");
  const real = plain(view.render(100).join("\n"));
  assert.ok(real.includes("notes.md · pinned by OracleToes"), "the model's view has the header line as written");
  assert.ok(real.includes("⟂ 3 lines"), "and the length line that precedes the file's text");
  assert.ok(real.split("\n").some((row) => /│ line one of the file\s*$/.test(row)), "and the file's text as written in the head, with no indent added");
});

test("a file pinned since the freeze is not in the head's rows; the tail carries the highlight, and a file unpinned since is still shown", () => {
  const brain = frozenBrain();
  brain.files = [{ path: "notes.md", pinned: "user", createdAt: 1 }, { path: "later.md", pinned: "user", createdAt: 2 }];
  const view = contextOf({ brain, treeHandles: { "notes.md": "F1", "later.md": "F7" } });
  const shown = plain(view.render(100).join("\n"));
  assert.ok(!shown.includes("later.md"), "the head does not hold it, so the head does not list it");
  assert.ok(!/Not in the model's context yet|does not hold it/.test(shown), "and no row stands in for it with a sentence");
  assert.match(shown, /◆ pin on collapse · F7/, "the tail, where the state block lists the pins, is highlighted");
  assert.ok(shown.includes("src/gone.ts"), "a file the head still holds is shown although the pin is gone");
  assert.match(shown, /unpinned since the freeze/, "with the reason it is leaving");
});

test("a Chat record the person pinned shows its pin in the transcript and the Context view, and `p` there reaches the Chat toggle", () => {
  // The transcript: the pin shows on the block's header, and `p` routes to the record.
  const transcript = new TranscriptView();
  const acts = [];
  transcript.onTogglePin = (part, id) => acts.push([part, id]);
  transcript.setEntries([
    { kind: "person", text: "keep this", recordId: "c-p", handle: "C1", pinned: true },
    { kind: "agent", text: "not pinned", recordId: "c-a", handle: "C2" },
  ]);
  const lines = plain(transcript.render(100).join("\n")).split("\n");
  assert.ok(lines.some((line) => line.includes("C1") && line.includes("pinned")), "the pinned block's header says so");
  assert.ok(!lines.some((line) => line.includes("C2") && line.includes("pinned")), "an unpinned block does not");
  assert.ok(transcript.startSelecting());
  transcript.handleInput("g");
  transcript.pinSelected();
  assert.deepEqual(acts, [["chat", "c-p"]]);

  // The Context view: a head Chat row wears `P C1` and `p` on it reaches the toggle.
  let brain = emptyBrain();
  brain = applyWrite(brain, { kind: "chat.record", record: { id: "c-p", author: "user", text: "keep this", createdAt: 1, updatedAt: 1 } }, 1);
  brain = applyWrite(brain, { kind: "chat.pin", id: "c-p", pinned: true }, 2);
  const projection = projectContext(brain, new Map(), "OracleToes");
  // The head's bytes do not depend on the pin (§3.2): the state tells the agent instead.
  assert.equal(projection.text, projectContext(applyWrite(brain, { kind: "chat.pin", id: "c-p", pinned: false }, 3), new Map(), "OracleToes").text, "the head does not render a Chat pin");
  const view = new ContextView();
  view.setData({ brain, person: "OracleToes", systemPrompt: "", projectionText: projection.text, tools: [], transcriptMessages: [], toolWorkItems: [], stateBlockText: "" });
  assert.match(plain(view.render(100).join("\n")), /P C1 OracleToes/);
  assert.equal(view.nodeFor("chat", "c-p")?.pinned, "user");
  const pressed = [];
  view.onTogglePin = (part, id) => pressed.push([part, id]);
  for (let step = 0; step < 20; step += 1) { view.handleInput("p"); view.handleInput("j"); }
  assert.ok(pressed.some(([part, id]) => part === "chat" && id === "c-p"), "p on the Chat row reaches the pin toggle");
});

test("the Context view's `chat` call row is its Chat record once written: `p` pins the record, never the call; an unbound one says so", () => {
  let brain = emptyBrain();
  brain = applyWrite(brain, { kind: "chat.record", record: { id: "chat:call-1", author: "agent", text: "written", createdAt: 1, updatedAt: 1 } }, 1);
  brain = applyWrite(brain, { kind: "chat.pin", id: "chat:call-1", pinned: true }, 2);
  const view = new ContextView();
  view.setData({
    brain, person: "OracleToes", systemPrompt: "", projectionText: "", tools: [], transcriptMessages: [], stateBlockText: "",
    toolWorkItems: [
      { id: "gen:1:call-1", entry: 1, order: 0, kind: "toolCall", name: "chat", args: "{\"text\":\"written\"}", chatRecordId: "chat:call-1" },
      { id: "gen:2:call-2", entry: 2, order: 0, kind: "toolCall", name: "chat", args: "{\"text\":\"in flight\"}", chatRecordId: "chat:call-2" },
      { id: "gen:3:call-3", entry: 3, order: 0, kind: "toolCall", name: "bash", args: "{}" },
    ],
  });
  const bound = view.nodeFor("chat", "chat:call-1");
  assert.equal(bound?.kind, "call", "the call row acts on the record");
  assert.equal(bound.pinned, "user", "and wears the record's pin");
  assert.match(plain(view.render(100).join("\n")), /P C1 OracleToes/, "the badge names the record's C handle, not the call's X");
  assert.equal(view.nodeFor("tool-work", "gen:1:call-1"), undefined, "the call item is not a target of its own");
  const pressed = [];
  view.onTogglePin = (part, id) => pressed.push(`${part}:${id}`);
  for (let step = 0; step < 20; step += 1) { view.handleInput("p"); view.handleInput("j"); }
  assert.ok(pressed.includes("chat:chat:call-1"), "p on the bound row toggles the Chat record");
  assert.ok(pressed.includes("transcript:gen:2:call-2"), "p on an unbound chat row reaches the no-record refusal");
  assert.ok(!pressed.some((key) => key === "tool-work:gen:1:call-1" || key === "tool-work:gen:2:call-2"), "no chat call item is pinned");
  assert.ok(pressed.includes("tool-work:gen:3:call-3"), "another call still pins as an ephemeral item");
});

test("`p` toggles a file the head holds, pinned or not: unpinned, its row stays and p pins it again", () => {
  const brain = frozenBrain();
  brain.files = [{ path: "notes.md", pinned: "user", createdAt: 1 }];
  const view = contextOf({ brain });
  const pressed = [];
  view.onTogglePin = (part, id) => pressed.push([part, id]);
  for (let step = 0; step < 40; step += 1) {
    view.handleInput("p");
    view.handleInput("j");
  }
  const files = pressed.filter(([part]) => part === "files").map(([, id]) => id);
  assert.ok(files.includes("notes.md"), "p on a pinned file's row reaches the pin toggle");
  assert.ok(files.includes("src/gone.ts"), "and so does p on the row of a file whose pin was taken off since the freeze, which pins it again");
  assert.match(plain(view.render(100).join("\n")), /unpinned since the freeze/, "that row says it is leaving until then");
});

test("a record is the head's bytes, even after the Brain's copy changed; a pinned item is too", () => {
  const view = contextOf();
  const human = plain(view.render(100).join("\n"));
  assert.ok(human.includes("the frozen words"), "the atlas row shows what the model reads");
  assert.ok(!human.includes("rewritten since the freeze"), "not the Brain's newer text");
  assert.ok(human.includes("a thought kept") && human.includes("across two lines"), "a pinned item's frozen lines, all of them");
  view.handleInput("\t");
  const real = plain(view.render(100).join("\n"));
  assert.ok(!real.includes("not in the frozen projection"), "a frozen pinned item is not called missing");
  assert.ok(real.includes("X1 [reasoning] a thought kept"), "its row is the head's own line");
});

test("a record gone from the Brain since the freeze is still in the view, for the model still reads it", () => {
  const brain = frozenBrain();
  brain.atlas = [];
  const shown = plain(contextOf({ brain }).render(100).join("\n"));
  assert.ok(shown.includes("the frozen words"));
  assert.match(shown, /gone from the Brain since the freeze/);
});

test("a record written since the freeze is not in the head, so the head does not show it", () => {
  const brain = frozenBrain();
  brain.handles.entries.push({ kind: "ledger", id: "l9", handle: "L9", timestamp: 9 });
  brain.ledger.push({ id: "l9", kind: "goal", text: "a goal written later", status: "open", answer: null, createdAt: 9, updatedAt: 9 });
  const view = contextOf({ brain });
  const human = plain(view.render(100).join("\n"));
  assert.ok(!human.includes("a goal written later"), "the context does not hold it yet");
  view.handleInput("\t");
  assert.ok(!plain(view.render(100).join("\n")).includes("a goal written later"), "in neither view");
});

test("an item pinned since the freeze is highlighted where it is, in the body, and has no head row", () => {
  const view = contextOf({
    toolWorkItems: [{ id: "g:2:t0", entry: 2, order: 0, kind: "output", text: "keep this one", pinned: "user" }],
  });
  const shown = plain(view.render(100).join("\n"));
  assert.equal(shown.split("keep this one").length - 1, 1, "listed once: in the body, where the model has it");
  assert.match(shown, /◆ pin on collapse · OracleToes/, "highlighted the way a row marked for delete is");
  assert.match(shown, /◆ pin on collapse · X1/, "and the tail names the pin that waits");
});

test("the model's own text is a body row with its words; the system prompt and tail are shown as sent", () => {
  const view = contextOf({
    toolWorkItems: [{ id: "g:2:t0", entry: 2, order: 0, kind: "output", text: "plain words the model wrote" }],
  });
  const human = plain(view.render(100).join("\n"));
  assert.ok(human.includes("plain words the model wrote"), "an assistant text row has its text");
  assert.ok(!/result\s+\(empty\)/.test(human), "and is not an empty result");
  view.handleInput("\t");
  const real = plain(view.render(100).join("\n"));
  assert.ok(real.includes("you are carto"), "the system prompt is shown as sent");
  assert.ok(!human.includes("what is true right now: mode"), "the tail's row is the block, not a description of it");
  // §5.1: the system prompt first, then the Brain.
  assert.ok(real.indexOf("you are carto") < real.indexOf("A1"), "the system prompt comes before the atlas");
});

test("the token count includes a head that was rendered from the Brain when no frozen file exists", () => {
  const count = (projectionText) => {
    const view = new ContextView();
    view.setData({ brain: frozenBrain(), person: "OracleToes", systemPrompt: "s", ...(projectionText === undefined ? {} : { projectionText }), tools: [], transcriptMessages: [], toolWorkItems: [], stateBlockText: "" });
    return Number(/~([\d,]+) tokens/.exec(plain(view.listText().note))[1].replace(/,/g, ""));
  };
  assert.ok(count(undefined) > count(""), "the fallback head is counted");
});

test("every entry in the context view shows its estimated token cost, folded and open", () => {
  const view = new ContextView();
  const longText = "x".repeat(400);
  view.setData({
    brain: frozenBrain(),
    person: "OracleToes",
    systemPrompt: longText,
    projectionText: FROZEN_HEAD,
    tools: [{ name: "read", description: "Read a file.", parameters: { type: "object" } }],
    transcriptMessages: [{ id: 1, entry: 1, order: -1, role: "user", text: "hello world!", handle: "C2" }],
    toolWorkItems: [
      { id: "g:2:t0", entry: 2, order: 0, kind: "reasoning", text: "abcd".repeat(10) },
      { id: "g:2:c1", entry: 2, order: 1, kind: "toolCall", name: "read", args: '{"path":"a.ts"}' },
      { id: "g:3:r", entry: 3, order: 99, kind: "toolResult", output: "y".repeat(80) },
    ],
    stateBlockText: "<carto-state>\n[EDIT MODE]\n</carto-state>",
    treeHandles: { "notes.md": "F1", "src/gone.ts": "F2" },
  });

  const checkEntries = (lines, label) => {
    for (const line of lines) assert.equal(visibleWidth(line), 100, `${label}: exact pane width`);
    const rows = lines.map(plain);
    const rowFor = (handle) => rows.find((line) => new RegExp(`^\\s*[▌ ]\\s*[▸▾]\\s+${handle}\\b`).test(line));
    // Every entry across head, body, and tail carries a `~N tok` indicator.
    for (const handle of ["H", "Y1", "A1", "F1", "X1", "C2", "X2", "R1", "B"]) {
      const row = rowFor(handle);
      assert.ok(row !== undefined, `${label}: ${handle} row rendered`);
      assert.match(row, /~[\d,]+ tok\s*$/, `${label}: ${handle} shows its token cost on the right`);
    }
    const cost = (handle) => Number(/~([\d,]+) tok\s*$/.exec(rowFor(handle))[1].replace(/,/g, ""));
    assert.ok(cost("H") > cost("R1") && cost("R1") > cost("C2") && cost("C2") > 0,
      `${label}: larger content has a larger estimated cost`);
  };

  checkEntries(view.render(100), "folded");
  view.toggleAll();
  checkEntries(view.render(100), "open");
});

test("every transcript and context entry header sits on a slightly different background colour from its body", async () => {
  const { setCapabilityOverrides } = await import("@earendil-works/pi-tui");
  const { canvasLine, raisedLine } = await import("../dist/ui/tokens.js");
  setCapabilityOverrides({ trueColor: true });
  try {
    const leadingBg = (line) => {
      const match = line.match(/^\x1b\[48;[0-9;]+m/);
      return match?.[0] ?? "";
    };
    const headerBg = leadingBg(raisedLine("", 10));
    const bodyBg = leadingBg(canvasLine("", 10));
    assert.ok(headerBg.length > 0 && bodyBg.length > 0, "both surfaces emit a background ANSI escape");
    assert.notEqual(headerBg, bodyBg, "header and body backgrounds are distinct colours");

    // 1. TranscriptView: person, agent (with mark), reasoning, output, tool, live tool, queued.
    const transcript = new TranscriptView();
    transcript.setEntries(
      [
        { kind: "person", text: "person body line", handle: "C2", recordId: "c-u" },
        { kind: "agent", text: "agent body line", handle: "C1", recordId: "c-a", mark: { action: "archive", author: "user" } },
        { kind: "reasoning", id: "r1", handle: "X1", text: "reasoning body line" },
        { kind: "output", id: "o1", handle: "X2", text: "output body line" },
        { kind: "tool", id: "t1", handle: "X3", name: "read", args: "path: src/a.ts", output: "tool body line" },
      ],
      [{ text: "queued body line", mode: "steer" }],
    );
    transcript.setLive([
      { kind: "tool", id: "live-1", handle: "X4", name: "bash", args: "command: ls", output: "live tool body line", live: true, status: "running" },
    ]);
    const findLine = (lines, needle) => {
      const found = lines.find((line) => plain(line).includes(needle));
      assert.ok(found !== undefined, `expected line containing "${needle}"`);
      return found;
    };

    // Folded landed cards still paint their header row with the header background.
    const foldedTranscript = transcript.render(90);
    for (const headerNeedle of ["▌ you C2", "▌ carto C1", "X1", "X2", "X3", "X4", "⏸ you"]) {
      assert.equal(leadingBg(findLine(foldedTranscript, headerNeedle)), headerBg, `folded transcript header "${headerNeedle}" uses the raised background`);
    }

    // First toggle folds the open live card; second toggle opens every card so every entry has header + body.
    transcript.toggleAllCards();
    transcript.toggleAllCards();

    const transcriptLines = transcript.render(90);
    for (const line of transcriptLines) assert.equal(visibleWidth(line), 90, "transcript line exact width");
    for (const headerNeedle of ["▌ you C2", "▌ carto C1", "X1", "X2", "X3", "X4", "⏸ you"]) {
      assert.equal(leadingBg(findLine(transcriptLines, headerNeedle)), headerBg, `transcript header "${headerNeedle}" uses the raised background`);
    }
    for (const bodyNeedle of [
      "person body line",
      "agent body line",
      "archive on collapse · you",
      "reasoning body line",
      "output body line",
      "tool body line",
      "live tool body line",
      "queued body line",
    ]) {
      assert.equal(leadingBg(findLine(transcriptLines, bodyNeedle)), bodyBg, `transcript body "${bodyNeedle}" uses canvas background`);
    }

    // 2. ContextView: every entry header (folded and open) vs its expanded body and section headings.
    const context = new ContextView();
    context.setData({
      brain: frozenBrain(),
      person: "OracleToes",
      systemPrompt: "system prompt body text",
      projectionText: FROZEN_HEAD,
      tools: [{ name: "read", description: "read a file", parameters: { type: "object" } }],
      transcriptMessages: [{ id: 1, entry: 1, order: -1, role: "user", text: "user prompt body text" }],
      toolWorkItems: [{ id: "g:2:r", entry: 2, order: 1, kind: "reasoning", text: "context reasoning body" }],
      stateBlockText: "<carto-state>\nstate block body text\n</carto-state>",
      treeHandles: { "notes.md": "F1", "src/gone.ts": "F2" },
    });

    const checkContextHeaders = (lines, state) => {
      for (const line of lines) assert.equal(visibleWidth(line), 100, `context (${state}): exact width`);
      for (const heading of ["HEAD ·", "BODY ·", "TAIL ·"]) {
        assert.equal(leadingBg(findLine(lines, heading)), bodyBg, `context (${state}): section heading "${heading}" stays on canvas`);
      }
      const headerRows = lines.filter((line) => /^\s*[▌ ] [▸▾] /.test(plain(line)));
      assert.ok(headerRows.length >= 6, `context (${state}): every entry has a header row`);
      const cursor = headerRows.filter((row) => plain(row).startsWith("▌"));
      assert.equal(cursor.length, 1, `context (${state}): one row has the cursor`);
      assert.ok(![headerBg, bodyBg].includes(leadingBg(cursor[0])), `context (${state}): the cursor's row has a tint of its own`);
      for (const row of headerRows.filter((candidate) => candidate !== cursor[0])) {
        assert.equal(leadingBg(row), headerBg, `context (${state}): entry header "${plain(row).trim()}" uses the raised background`);
      }
    };

    checkContextHeaders(context.render(100), "folded");
    context.toggleAll();
    const openContextLines = context.render(100);
    checkContextHeaders(openContextLines, "open");
    for (const bodyNeedle of ["system prompt body text", "user prompt body text", "context reasoning body", "state block body text"]) {
      assert.equal(leadingBg(findLine(openContextLines, bodyNeedle)), bodyBg, `context (open): body "${bodyNeedle}" uses canvas background`);
    }
  } finally {
    setCapabilityOverrides({ trueColor: undefined });
  }
});

test("the frame paints every cell: resets re-arm the surface, and the chrome is exact to its width", async () => {
  const { fillLine } = await import("../dist/ui/tokens.js");
  const { HeaderView, FooterView } = await import("../dist/ui/chrome.js");

  // The editor's cursor ends in a full reset; without re-arming, the rest of the row would be the terminal's.
  const withCursor = fillLine("ab\x1b[7mc\x1b[0mdef", 10, "#131a23");
  const bg = withCursor.slice(0, withCursor.indexOf("a"));
  assert.ok(bg.startsWith("\x1b[48"), "the row begins on the surface");
  assert.ok(withCursor.includes(`\x1b[0m${bg}`), "a full reset is followed by the surface again");

  const header = new HeaderView({
    project: "a-very-long-project-name-that-must-be-cut-to-fit-the-zone-it-has",
    modelLabel: "llama-swap/model",
    session: { generation: "gen-7b21ee", state: { contextWindow: 32_768, readOnly: true, paused: false } },
    running: true,
  });
  for (const width of [40, 70, 120]) {
    const [line] = header.render(width);
    assert.equal(visibleWidth(line), width, `header at ${width}`);
    assert.ok(line.startsWith("\x1b[48"), "the header is painted from its first cell");
    assert.match(plain(line), /READ ONLY.*● working/, `the mode and the run's state survive ${width} columns`);
  }
  // The keys that work everywhere keep their place; of the others only whole ones are shown.
  const footer = new FooterView(() => [{ key: "^x", label: "stop" }, { key: "^r", label: "resume" }, { key: "^p", label: "palette", always: true }]);
  for (const [width, shown] of [[60, " ^x stop  ^r resume"], [33, " ^x stop  ^r resume"], [32, " ^x stop"], [16, ""]]) {
    const keys = plain(footer.render(width)[0]);
    assert.equal(visibleWidth(keys), width);
    assert.equal(keys.slice(0, -"^p palette ".length).trimEnd(), shown, `the left keys at ${width}`);
    assert.ok(keys.endsWith("^p palette "), `the right key at ${width}`);
  }
});

test("the frame's stacks are laid out once per frame: a long pane is not re-rendered at every level of nesting", async () => {
  const { Row, Column } = await import("../dist/ui/frame.js");
  const { renderLayoutFrame } = await import("../node_modules/@earendil-works/pi-tui/dist/layout.js");
  // Frames are requested for every chunk the model streams, and the context bar
  // is repainted by them; a layout that composites the whole transcript again at
  // every nesting level made each frame ~50x slower and the bar lag the stream.
  const spy = {
    calls: 0,
    invalidate() {},
    render(width) {
      this.calls += 1;
      return Array.from({ length: 400 }, () => "x".repeat(width));
    },
  };
  const inner = new Row([{ component: new Row([{ component: new Column([{ component: spy, basis: 0, grow: 1 }]), basis: 0, grow: 1 }]), basis: 0, grow: 1 }]);
  const frame = renderLayoutFrame(new Column([{ component: inner, basis: 0, grow: 1 }]), 80, 24, () => {});
  assert.equal(spy.calls, 1, "rendered once, by the layout pass");
  assert.equal(frame.lines.length, 24);
});

test("the context bar has the rows the layout gives it, on a tall screen and on a short one", async () => {
  // The break this names: the app reserves `barRows` rows and the bar draws its
  // own number; when the two differ the track or the key row is cut off.
  const { barRows } = await import("../dist/ui/context-bar.js");
  for (const [width, height, rows] of [[80, 40, 3], [80, 26, 3], [80, 24, 2], [36, 12, 2]]) {
    const bar = new TokenBarView({ session: { state: { contextWindow: 1000, lastReportedInput: 500 } }, parts: { system: 0, transcript: 0, toolWork: 0 } }, () => height);
    const lines = bar.render(width).map(plain);
    assert.equal(barRows(height), rows);
    assert.equal(lines.length, rows, `${height} rows`);
    assert.match(lines[0], /500 \/ 1,000/);
    assert.match(lines[1], new RegExp(`^[│ ] ■{${width - 4}} [│ ]$`));
  }
});

/** A `TuiAltScreen` on a terminal that is not there: real layout, real mouse routing. */
const screenOf = async (columns, rows, root) => {
  const { stripTerminalSequences, TuiAltScreen } = await import("@earendil-works/pi-tui");
  let input;
  const terminal = {
    columns, rows, kittyProtocolActive: false, start(onInput) { input = onInput; }, async drainInput() {},
    ...Object.fromEntries(["stop", "write", "moveBy", "hideCursor", "showCursor", "clearLine", "clearFromCursor", "clearScreen", "setTitle", "setProgress", "setProgramStatus"].map((name) => [name, () => {}])),
  };
  const tui = new TuiAltScreen(terminal, false, undefined, { mouse: true });
  tui.setLayoutRoot(root);
  tui.start();
  const styled = async () => {
    tui.requestRender(true);
    await new Promise((resolve) => setImmediate(resolve));
    return tui.getScreenLines();
  };
  return {
    styled,
    frame: async () => (await styled()).map((line) => stripTerminalSequences(line)),
    /** Zero-based cell. */
    click(x, y) { for (const end of ["M", "m"]) input(`\x1b[<0;${x + 1};${y + 1}${end}`); },
    wheelDown(x, y) { input(`\x1b[<65;${x + 1};${y + 1}M`); },
    type(keys) { input(keys); },
    focus: (component) => tui.setFocus(component),
    stop: () => tui.stop(),
  };
};

test("a book at any width: the cursor stays on screen, the lit panel has the keys, and a long record can be read", async () => {
  // The breaks this names, all seen on an 80-column terminal: `j` walking the
  // cursor off the screen while `a` still acts on it, a detail that takes the
  // keys without being drawn, and panels running off the right edge.
  const { PaneScrollView, SIDE_BY_SIDE_FROM, splitView } = await import("../dist/ui/frame.js");
  const brain = emptyBrain();
  const text = Array.from({ length: 70 }, (_, index) => `line ${index} of the text`).join("\n\n");
  for (let index = 1; index <= 120; index += 1) {
    brain.atlas.push({ id: `a${index}`, title: `node number ${index}`, text, links: [], attachments: [], createdAt: index, updatedAt: index });
    brain.ledger.push({ id: `l${index}`, kind: "note", text: `node number ${index}\n\n${text}`, status: "open", answer: null, createdAt: index, updatedAt: index });
    brain.handles.entries.push({ kind: "atlas", id: `a${index}`, handle: `A${index}`, timestamp: index }, { kind: "ledger", id: `l${index}`, handle: `L${index}`, timestamp: index });
  }
  for (const [letter, View] of [["A", AtlasView], ["L", LedgerView]]) {
    for (const [width, height] of [[122, 38], [SIDE_BY_SIDE_FROM, 20], [SIDE_BY_SIDE_FROM - 1, 20], [48, 14]]) {
      const at = `${letter} at ${width}x${height}`;
      const view = new View();
      const keysIn = () => (view.detailHasKeys() ? "detail" : "list");
      const list = new PaneScrollView(view.listPane, { primary: false, focused: () => keysIn() === "list" });
      const detail = new PaneScrollView(view.detailPane, { primary: false, focused: () => keysIn() === "detail" });
      view.attachScrolls(list, detail);
      view.setData(brain, []);
      const screen = await screenOf(width, height, splitView({ view, list, detail, listWidth: 42, keysIn, viewWidth: (viewport) => viewport.width, rows: () => height }));
      try {
        let lines = await screen.frame();
        const corners = lines.join("").match(/[╭╮╰╯]/g).length;
        assert.equal(corners, 8, `${at}: two whole panels, none of them off the screen`);
        assert.equal(lines[0].match(/╭/g).length, width >= SIDE_BY_SIDE_FROM ? 2 : 1, `${at}: side by side, or stacked`);

        for (let press = 0; press < 104; press += 1) view.handleInput("j");
        lines = await screen.frame();
        const row = lines.findIndex((line) => new RegExp(`▌${letter}105 `).test(line));
        assert.ok(row > 0, `${at}: the cursor's row is on screen`);
        assert.ok(lines[row].includes(`${letter}105 `) && !/105[a-z●]/.test(lines[row]), `${at}: a long handle keeps its space`);

        screen.click(8, row - 1);
        assert.equal(view.selectedId(), `${letter.toLowerCase()}104`, `${at}: a click selects the row it is on`);

        const corner = async (title) => {
          const line = (await screen.styled()).find((candidate) => plain(candidate).includes(`╭─ ${title}`));
          const from = line.slice(0, line.indexOf(title));
          return from.slice(Math.max(0, from.lastIndexOf("╭") - 24)).includes(tokens.accent("╭─").split("╭")[0]);
        };
        const names = [letter === "A" ? "atlas" : "ledger", `${letter}104`];
        assert.deepEqual([await corner(names[0]), await corner(names[1])], [true, false], `${at}: the list is lit`);
        view.handleInput("l");
        assert.deepEqual([await corner(names[0]), await corner(names[1])], [false, true], `${at}: then the detail`);

        assert.ok(!(await screen.frame()).some((line) => line.includes("line 69 of")));
        for (let press = 0; press < 60; press += 1) view.handleInput("\x04");
        assert.ok((await screen.frame()).some((line) => line.includes("line 69 of")), `${at}: the end of a long record is reached with the keys`);
        view.handleInput("g");
        const below = (await screen.frame()).findLastIndex((line) => line.includes("line 0 of"));
        assert.ok(below > 0);
        screen.wheelDown(width - 6, below);
        assert.ok(detail.scrollTop > 0, `${at}: and the wheel scrolls it`);
      } finally {
        screen.stop();
      }
    }
  }
});

test("after a click on a row, the list keys go on from that row", async () => {
  // The break this names: the click moved the keyboard focus to a pane that
  // reads no keys, so `j` did nothing while the panel was still lit.
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { PaneScrollView, splitView } = await import("../dist/ui/frame.js");
  const { TreeView } = await import("../dist/ui/tree-view.js");
  const { SkillsView } = await import("../dist/ui/skills-view.js");
  const root = mkdtempSync(join(tmpdir(), "carto-click-"));
  try {
    for (const name of ["a.txt", "b.txt", "c.txt", "d.txt"]) writeFileSync(join(root, name), "");
    const brain = emptyBrain();
    for (let index = 1; index <= 4; index += 1) {
      brain.atlas.push({ id: `a${index}`, title: `node ${index}`, text: "", links: [], attachments: [], createdAt: index, updatedAt: index });
      brain.ledger.push({ id: `l${index}`, kind: "note", text: `node ${index}`, status: "open", answer: null, createdAt: index, updatedAt: index });
      brain.handles.entries.push({ kind: "atlas", id: `a${index}`, handle: `A${index}`, timestamp: index }, { kind: "ledger", id: `l${index}`, handle: `L${index}`, timestamp: index });
    }
    const tree = new TreeView();
    tree.setData({ root, anchor: { anchor: root, depth: 1 }, brain: emptyBrain() });
    const skills = new SkillsView();
    skills.setData({ enabled: [], roots: [], skills: ["one", "two", "three", "four"].map((name) => ({ name, description: name, root: "project", path: `/s/${name}/SKILL.md`, dir: `/s/${name}`, body: name })) });
    const atlas = new AtlasView(); atlas.setData(brain, []);
    const ledger = new LedgerView(); ledger.setData(brain, []);
    for (const view of [tree, skills, atlas, ledger]) {
      const list = new PaneScrollView(view.listPane, { primary: false });
      const detail = new PaneScrollView(view.detailPane, { primary: false });
      const screen = await screenOf(110, 20, splitView({ view, list, detail, listWidth: 42, keysIn: () => "list", viewWidth: (viewport) => viewport.width, rows: () => 20 }));
      try {
        view.onFocus = () => screen.focus(view);
        const cursorRow = async () => (await screen.frame()).findIndex((line) => line.slice(0, 42).includes("▌"));
        screen.focus(view);
        const first = await cursorRow();
        assert.ok(first > 0, `${view.constructor.name}: a cursor is drawn`);
        screen.click(8, first + 1);
        assert.equal(await cursorRow(), first + 1, `${view.constructor.name}: the click selects the row`);
        screen.type("j");
        assert.equal(await cursorRow(), first + 2, `${view.constructor.name}: and j moves on from it`);
      } finally {
        screen.stop();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("on a 256-colour terminal the selected row is a dark grey, not the full green nearest to its tint", async () => {
  const { setCapabilityOverrides } = await import("@earendil-works/pi-tui");
  const { raisedLine, selectedLine } = await import("../dist/ui/tokens.js");
  const fills = () => [selectedLine("x", 3), selectedLine("x", 3, false), raisedLine("x", 3), tokens.selectedBg("x")].map((line) => line.match(/48;([\d;]+)m/)[1]);
  try {
    setCapabilityOverrides({ trueColor: false });
    assert.deepEqual(fills(), ["5;236", "5;234", "5;233", "5;236"]);
    setCapabilityOverrides({ trueColor: true });
    assert.equal(fills()[0], "2;6;50;46", "in true colour it keeps its own tint");
  } finally {
    setCapabilityOverrides({});
  }
});

test("the sidebar waits for ^h on a phone, and the person's choice wins at any width", async () => {
  const { sidebarShown } = await import("../dist/ui/sidebar.js");
  assert.deepEqual([48, 71, 72, 150].map((width) => sidebarShown(width, undefined)), [false, false, true, true]);
  assert.deepEqual([sidebarShown(48, true), sidebarShown(150, false)], [true, false]);
});

test("a border shows what is about to happen in full, then as many whole keys as fit", async () => {
  const { bottomEdge } = await import("../dist/ui/frame.js");
  const text = { title: "", alert: tokens.danger("next mark applies now"), keys: ["l read", "/ filter", "u withdraw a mark"] };
  assert.match(plain(bottomEdge(text, 70, true)), /^╰─ next mark applies now ─+ l read · \/ filter · u withdraw a mark ─╯$/);
  assert.match(plain(bottomEdge(text, 50, true)), /^╰─ next mark applies now ─+ l read · \/ filter ─╯$/);
  assert.match(plain(bottomEdge(text, 28, true)), /^╰─ next mark applies now ─+╯$/);
  for (let width = 1; width < 90; width += 1) assert.equal(visibleWidth(bottomEdge(text, width, true)), width);
});

test("a panel is a whole border around its content, painted to its foot, and a click lands on the row it meant", async () => {
  const { stripTerminalSequences, TuiAltScreen } = await import("@earendil-works/pi-tui");
  const { PaneScrollView, Row, panel } = await import("../dist/ui/frame.js");
  const clicks = [];
  const child = {
    invalidate() {},
    render: (width) => ["row".padEnd(width, "."), "two".padEnd(width, ".")],
    handleMouse(event) {
      if (event.type === "click") clicks.push([event.x, event.y, event.width]);
      return { handled: true };
    },
  };
  let input;
  const nothing = () => {};
  const terminal = {
    columns: 40, rows: 8, kittyProtocolActive: false, start(onInput) { input = onInput; }, async drainInput() {},
    ...Object.fromEntries(["stop", "write", "moveBy", "hideCursor", "showCursor", "clearLine", "clearFromCursor", "clearScreen", "setTitle", "setProgress", "setProgramStatus"].map((name) => [name, nothing])),
  };
  let lit = "left";
  const make = (name) => panel({
    text: () => ({ title: name, note: "2 rows", alert: "soon", keys: ["/ filter"] }),
    focused: () => lit === name,
    body: [{ component: new PaneScrollView(child, { focused: () => lit === name }), basis: "auto", shrink: 1 }],
    rows: () => 8,
  });
  const tui = new TuiAltScreen(terminal, false, undefined, { mouse: true });
  tui.setLayoutRoot(new Row([{ component: make("left"), basis: 20 }, { component: make("right"), basis: 20 }]));
  const frame = async () => {
    tui.requestRender(true);
    await new Promise((resolve) => setImmediate(resolve));
    return tui.getScreenLines();
  };
  try {
    tui.start();
    const styled = await frame();
    const lines = styled.map(stripTerminalSequences);
    assert.equal(lines.length, 8);
    assert.equal(lines[0], "╭─ left ── 2 rows ─╮╭─ right ─ 2 rows ─╮");
    assert.equal(lines[1], `│${"row".padEnd(18, ".")}│`.repeat(2));
    for (const line of lines.slice(3, 7)) assert.equal(line, `│${" ".repeat(18)}││${" ".repeat(18)}│`, "the border runs to the foot of the panel");
    assert.equal(lines[7].length, 40);
    assert.match(lines[7], /^╰─ soon .*╯╰─ soon .*╯$/, "what is about to happen wins its room from the keys");

    // One panel is lit: the one with the keys.
    const sides = (line) => [...line.matchAll(/\x1b\[38;([0-9;]+)m│/g)].map((match) => match[1]);
    const [on, , off] = sides(styled[4]);
    assert.notEqual(on, off);
    assert.deepEqual(sides(styled[4]), [on, on, off, off], "both sides of the left panel are lit, and no others");
    lit = "right";
    assert.deepEqual(sides((await frame())[4]), [off, off, on, on], "the light moves with the keys");

    // Screen cells are counted from 1. Cell 26, row 3 is the right panel's second row, five cells in.
    for (const end of ["M", "m"]) input(`\x1b[<0;26;3${end}`);
    assert.deepEqual(clicks, [[4, 1, 18]], "the content sees the click as its own, without the border");
  } finally {
    tui.stop();
  }
});

test("a panel's border keeps to its width: a long title is cut before the figure, and the figure goes last", async () => {
  const { edgeLine } = await import("../dist/ui/frame.js");
  const title = tokens.accent("a title that is far too long for a narrow panel");
  for (let width = 1; width <= 90; width += 1) {
    assert.equal(visibleWidth(edgeLine("top", width, title, tokens.muted("12 items"), true)), width, `at ${width}`);
  }
  assert.match(plain(edgeLine("top", 40, title, "12 items", false)), /^╭─ a title .*… ─ 12 items ─╮$/);
  assert.match(plain(edgeLine("top", 24, title, "12 items", false)), /^╭─ a title .*… ─╮$/);
  assert.equal(plain(edgeLine("bottom", 12, tokens.faint(""), "", false)), "╰──────────╯", "an empty styled text leaves no gap");
});

test("the footer lists a key once, for the command it runs, and the cursor's own keys first", () => {
  const ran = [];
  const command = (id, key) => ({ id, group: "g", label: id, key, available: () => true, run: () => { ran.push(id); } });
  const registry = new Registry([command("edit-record", "ctrl+g"), command("edit-copy", "ctrl+g"), command("pin", "p")]);
  assert.deepEqual(registry.footer().map((entry) => entry.id), ["pin", "edit-record"]);
  registry.dispatch("\x07");
  assert.deepEqual(ran, ["edit-record"], "the one listed is the one that runs");
});

test("HelpPanel clamps its scroll offset to the last row instead of scrolling into empty space", async () => {
  const { HelpPanel } = await import("../dist/ui/help-panel.js");
  const panel = new HelpPanel(
    [
      { id: "a", group: "one", label: "first", key: "ctrl+a", available: () => true, run: () => undefined },
      { id: "b", group: "one", label: "second", key: "ctrl+b", available: () => true, run: () => undefined },
    ],
    () => [],
  );
  for (let i = 0; i < 50; i += 1) panel.handleInput("j");
  const lines = panel.render(60).map(plain);
  assert.ok(lines.some((line) => line.includes("second")), "clamped at the final row");
});

test("Atlas, Ledger, and Tree filter their entries and escape clears the filter", async () => {
  const { TreeView } = await import("../dist/ui/tree-view.js");
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  const brain = emptyBrain();
  brain.atlas.push(
    { id: "a1", title: "SessionStorage", text: "sqlite backing", links: [], attachments: [], createdAt: 1, updatedAt: 1 },
    { id: "a2", title: "ColorTokens", text: "palette", links: [], attachments: [], createdAt: 2, updatedAt: 2 },
  );
  brain.ledger.push(
    { id: "l1", kind: "goal", text: "AdoptInputFilter", status: "open", answer: null, createdAt: 1, updatedAt: 1 },
    { id: "l2", kind: "note", text: "UnrelatedNote", status: "open", answer: null, createdAt: 2, updatedAt: 2 },
  );
  brain.handles.entries.push(
    { kind: "atlas", id: "a1", handle: "A1", timestamp: 1 },
    { kind: "atlas", id: "a2", handle: "A2", timestamp: 2 },
    { kind: "ledger", id: "l1", handle: "L1", timestamp: 1 },
    { kind: "ledger", id: "l2", handle: "L2", timestamp: 2 },
  );

  // Atlas: fuzzy match "ssg" matches SessionStorage and not ColorTokens; Esc clears.
  const atlas = new AtlasView();
  atlas.setData(brain, []);
  atlas.handleInput("/");
  assert.equal(atlas.isFiltering(), true);
  for (const ch of "ssg") atlas.handleInput(ch);
  assert.equal(atlas.selectedId(), "a1");
  assert.doesNotMatch(atlas.listPane.render(80).map(plain).join("\n"), /ColorTokens/);
  atlas.handleInput("\r");
  assert.equal(atlas.isFiltering(), false);
  assert.equal(atlas.selectedId(), "a1", "Enter commits the filter");
  atlas.handleInput("/");
  atlas.handleInput("\x1b");
  assert.equal(atlas.isFiltering(), false);
  assert.match(atlas.listPane.render(80).map(plain).join("\n"), /ColorTokens/, "Escape clears the filter");

  // Ledger: fuzzy match "aif" matches AdoptInputFilter.
  const ledger = new LedgerView();
  ledger.setData(brain);
  ledger.handleInput("/");
  for (const ch of "aif") ledger.handleInput(ch);
  assert.equal(ledger.selectedId(), "l1");
  assert.doesNotMatch(ledger.listPane.render(80).map(plain).join("\n"), /UnrelatedNote/);
  ledger.handleInput("\x1b");
  assert.equal(ledger.isFiltering(), false);
  assert.match(ledger.listPane.render(80).map(plain).join("\n"), /UnrelatedNote/, "Escape clears the filter");

  // Tree: fuzzy match "ctx" matches context-bar.ts.
  const root = mkdtempSync(join(tmpdir(), "carto-tree-filter-"));
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "context-bar.ts"), "export {};\n");
    writeFileSync(join(root, "src", "readme.md"), "hi\n");
    const tree = new TreeView();
    tree.setData({ root, anchor: { anchor: root, depth: 2 }, brain });
    tree.handleInput("/");
    for (const ch of "ctxb") tree.handleInput(ch);
    const rendered = tree.render(100).map(plain).join("\n");
    assert.match(rendered, /context-bar\.ts/);
    assert.doesNotMatch(rendered, /readme\.md/);
    tree.handleInput("\x1b");
    assert.match(tree.render(100).map(plain).join("\n"), /readme\.md/, "Esc clears the filter");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Atlas and Ledger expose split-pane ScrollViews with no fixed line cap", async () => {
  const { ScrollView } = await import("@earendil-works/pi-tui");
  const brain = emptyBrain();
  const longText = Array.from({ length: 40 }, (_, i) => `- item ${i + 1}: detail line`).join("\n");
  brain.atlas.push({ id: "a1", title: "LongNode", text: longText, links: [], attachments: [], createdAt: 1, updatedAt: 1 });
  brain.ledger.push({ id: "l1", kind: "goal", text: longText, status: "open", answer: null, createdAt: 1, updatedAt: 1 });
  brain.handles.entries.push(
    { kind: "atlas", id: "a1", handle: "A1", timestamp: 1 },
    { kind: "ledger", id: "l1", handle: "L1", timestamp: 1 },
  );

  for (const [name, view] of [["atlas", new AtlasView()], ["ledger", new LedgerView()]]) {
    if (name === "atlas") view.setData(brain, []);
    else view.setData(brain);
    const listScroll = new ScrollView(view.listPane, { primary: false, overscroll: "contain" });
    const detailScroll = new ScrollView(view.detailPane, { primary: false, overscroll: "contain" });
    view.attachScrolls(listScroll, detailScroll);

    const detailLines = view.detailPane.render(60);
    assert.ok(detailLines.length > 40, `${name}: detail pane renders all lines without a 28-line cap`);
    assert.ok(!plain(detailLines.join("\n")).includes("more lines"), `${name}: no manual ⋯ scroll footer`);
    detailScroll.updateLayout(detailLines.length, 10, () => {});
    view.handleInput("l");
    view.handleInput("j");
    assert.equal(detailScroll.scrollTop, 1, `${name}: j scrolls the detail ScrollView`);
    view.handleInput("G");
    assert.equal(detailScroll.scrollTop, detailLines.length - 10, `${name}: G jumps to the end of detailScroll`);
    view.handleInput("g");
    assert.equal(detailScroll.scrollTop, 0, `${name}: g returns to the start of detailScroll`);
  }
});

test("Palette runs the selected command by mouse or filtered keyboard input", async () => {
  const { Palette } = await import("../dist/ui/palette.js");
  const ran = [];
  let closed = 0;
  const palette = new Palette([
    { id: "a", group: "views", label: "open Atlas", key: "ctrl+o", run: () => ran.push("a") },
    { id: "b", group: "session", label: "collapse now", key: "ctrl+k", run: () => ran.push("b") },
  ]);
  palette.onClose = () => {
    closed += 1;
  };
  const lines = palette.render(64);
  for (const line of lines) assert.equal(visibleWidth(line), 64, "exact width");
  assert.match(plain(lines.join("\n")), /open Atlas/);
  assert.match(plain(lines.join("\n")), /collapse now/);

  // Mouse click on the second item (3 header rows + index 1 = y 4) runs it.
  palette.handleMouse({ type: "press", button: "left", x: 6, y: 4, screenX: 6, screenY: 4, width: 64, height: 10, shift: false, alt: false, ctrl: false });
  palette.handleMouse({ type: "click", button: "left", x: 6, y: 4, screenX: 6, screenY: 4, width: 64, height: 10, shift: false, alt: false, ctrl: false });
  assert.deepEqual(ran, ["b"]);
  assert.equal(closed, 1);

  // Fuzzy filter + Enter runs the matching command.
  for (const ch of "atl") palette.handleInput(ch);
  palette.handleInput("\r");
  assert.deepEqual(ran, ["b", "a"]);
});

test("source editing confirmation names the source and requires EDIT", async () => {
  const { SourceEditConfirmation } = await import("../dist/ui/palette.js");
  const dialog = new SourceEditConfirmation("/my/project/file.txt");
  let confirmed = 0, cancelled = 0;
  dialog.onConfirm = () => { confirmed += 1; };
  dialog.onClose = () => { cancelled += 1; };
  dialog.focused = true;
  assert.match(plain(dialog.render(78).join("\n")), /source, not a copy/);
  assert.match(plain(dialog.render(78).join("\n")), /file\.txt/);
  dialog.handleInput("\r");
  assert.equal(confirmed, 0);
  for (const ch of "EDIT") dialog.handleInput(ch);
  dialog.handleInput("\r");
  assert.equal(confirmed, 1);
  dialog.handleInput("\x1b");
  assert.equal(cancelled, 1);
});

test("wipe confirmation requires WIPE and can be cancelled", async () => {
  const { WipeConfirmation } = await import("../dist/ui/palette.js");
  const dialog = new WipeConfirmation("/my/project");
  let confirmed = 0, closed = 0;
  dialog.onConfirm = () => { confirmed += 1; };
  dialog.onClose = () => { closed += 1; };
  dialog.focused = true;
  const lines = dialog.render(78);
  assert.ok(lines.every((line) => visibleWidth(line) === 78));
  assert.match(plain(lines.join("\n")), /Brain, archive, history, project settings and/);
  assert.match(plain(lines.join("\n")), /the scratch folder \.scratch\/carto/);
  assert.match(plain(lines.join("\n")), /fresh session opens/);
  assert.doesNotMatch(plain(lines.join("\n")), /Carto exits/);
  dialog.handleInput("\r");
  assert.equal(confirmed, 0);
  assert.match(plain(dialog.render(78).join("\n")), /Type WIPE exactly/);
  for (const ch of "WIPE") dialog.handleInput(ch);
  dialog.handleInput("\r");
  assert.equal(confirmed, 1);
  dialog.handleInput("\x1b");
  assert.equal(closed, 1);
});

test("clear scratch confirmation requires CLEAR and can be cancelled", async () => {
  const { ClearScratchConfirmation } = await import("../dist/ui/palette.js");
  const dialog = new ClearScratchConfirmation("/my/project");
  let confirmed = 0, closed = 0;
  dialog.onConfirm = () => { confirmed += 1; };
  dialog.onClose = () => { closed += 1; };
  dialog.focused = true;
  const lines = dialog.render(78);
  assert.ok(lines.every((line) => visibleWidth(line) === 78));
  assert.match(plain(lines.join("\n")), /Clear the agent's scratch folder\?/);
  assert.match(plain(lines.join("\n")), /recreates the folder empty/);
  assert.match(plain(lines.join("\n")), /Project files stay/);
  const narrow = plain(dialog.render(46).join(" ")).replace(/[│\s]+/g, " ");
  assert.match(narrow, /probes, captured output and spill files — and recreates the folder empty\./, "a narrow terminal wraps what is lost, and cuts none of it");
  dialog.handleInput("\r");
  assert.equal(confirmed, 0);
  assert.match(plain(dialog.render(78).join("\n")), /Type CLEAR exactly/);
  for (const ch of "CLEAR") dialog.handleInput(ch);
  dialog.handleInput("\r");
  assert.equal(confirmed, 1);
  dialog.handleInput("\x1b");
  assert.equal(closed, 1);
});

test("TranscriptView renders agent Chat blocks with pi-tui Markdown and exact width", async () => {
  const transcript = new TranscriptView();
  const entries = [
    { kind: "agent", handle: "C1", recordId: "c1", text: "## Summary\n\n- **Bold** item with `code`" },
    { kind: "system", handle: "C2", recordId: "c2", text: "Automatic context collapse (context overflow). Rebuilt from the Brain." },
  ];
  transcript.setEntries(entries);
  const lines = transcript.render(80);
  for (const line of lines) assert.equal(visibleWidth(line), 80, "every markdown line fits the pane width");
  const text = plain(lines.join("\n"));
  assert.match(text, /Summary/);
  assert.match(text, /Bold/);
  assert.match(text, /code/);
  assert.match(text, /system C2/);
  assert.match(text, /Automatic context collapse/);
  assert.doesNotMatch(text, /\*\*Bold\*\*/, "markdown emphasis delimiters are rendered, not left raw");
  assert.match(transcript.toPlainText(), /^system: Automatic context collapse/m);
});

test("PaneScrollView renders a dynamic-size scrollbar when overflowing and is a plain border when content fits", async () => {
  const { stripTerminalSequences, TuiAltScreen } = await import("@earendil-works/pi-tui");
  const { Column, PaneScrollView } = await import("../dist/ui/frame.js");
  const { canvasLine } = await import("../dist/ui/tokens.js");

  const terminal = {
    columns: 40,
    rows: 10,
    kittyProtocolActive: false,
    start() {},
    stop() {},
    async drainInput() {},
    write() {},
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
    setProgramStatus() {},
  };

  let lineCount = 5;
  const doc = {
    invalidate() {},
    render(width) {
      return Array.from({ length: lineCount }, (_, i) => canvasLine(`line ${i + 1}`, width));
    },
  };

  const scroll = new PaneScrollView(doc, { primary: true });
  const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false });
  tui.setLayoutRoot(new Column([{ component: scroll, basis: 0, grow: 1, minSize: 1 }]));

  const renderFrame = async () => {
    tui.requestRender(true);
    await new Promise((resolve) => setImmediate(resolve));
    return tui.getScreenLines().map(stripTerminalSequences);
  };

  try {
    tui.start();

    // 1. Content fits (5 lines in 10 rows): the column is the panel's border, with no thumb.
    const shortFrame = await renderFrame();
    assert.equal(scroll.isScrollable, false);
    const shortGutter = shortFrame.map((line) => line.at(-1) ?? "");
    assert.ok(shortGutter.every((ch) => ch === "│"), "no thumb when content fits");

    // 2. Content is 2x viewport (20 lines in 10 rows): proportional thumb is ~5 rows at top.
    lineCount = 20;
    const mediumFrame = await renderFrame();
    assert.equal(scroll.isScrollable, true);
    const mediumGutter = mediumFrame.map((line) => line.at(-1) ?? "");
    const mediumThumbCount = mediumGutter.filter((ch) => ch === "┃").length;
    const mediumTrackCount = mediumGutter.filter((ch) => ch === "│").length;
    assert.equal(mediumThumbCount, 5, "thumb is 50% of track when content is 2x viewport");
    assert.equal(mediumTrackCount, 5, "remaining track cells render track hairline");
    assert.equal(mediumGutter[0], "┃", "thumb starts at top when scrollTop is 0");
    assert.equal(mediumGutter[9], "│", "track sits at bottom when scrollTop is 0");

    // 3. Content grows to 5x viewport (50 lines in 10 rows): thumb shrinks dynamically to 2 rows.
    lineCount = 50;
    const tallFrame = await renderFrame();
    const tallGutter = tallFrame.map((line) => line.at(-1) ?? "");
    const tallThumbCount = tallGutter.filter((ch) => ch === "┃").length;
    assert.equal(tallThumbCount, 2, "thumb shrinks proportionally as content grows");
    assert.ok(tallThumbCount < mediumThumbCount, "dynamic thumb is smaller for taller content");

    // 4. Scrolling to end moves the thumb to the bottom of the track.
    scroll.scrollToEnd();
    const bottomFrame = await renderFrame();
    const bottomGutter = bottomFrame.map((line) => line.at(-1) ?? "");
    assert.equal(bottomGutter[0], "│", "track sits at top when scrolled to end");
    assert.equal(bottomGutter[9], "┃", "thumb reaches bottom when scrolled to end");

    // 5. The thumb lights up under the pointer.
    scroll.setScrollbarActive(true);
    await renderFrame();
    assert.equal(tui.getScreenLines().filter((line) => line.includes(tokens.accent("┃"))).length, 2, "the active thumb is lit");
  } finally {
    tui.stop();
  }
});

test("copy selection follows the cursor and copies full unfolded content across views", async () => {
  const { copySelectionCommand } = await import("../dist/ui/commands.js");
  const copied = [];
  let selection;
  const registry = new Registry([copySelectionCommand(() => selection, (text) => copied.push(text))]);
  assert.equal(registry.dispatch("y"), false, "no selection leaves the key to the input");
  selection = "";
  assert.equal(registry.dispatch("y"), true, "an empty selected item is still copyable");
  assert.deepEqual(copied, [""]);

  const transcript = new TranscriptView();
  const long = "first line\n" + "unabridged ".repeat(100);
  transcript.setEntries([
    { kind: "person", text: "hello", recordId: "c1" },
    { kind: "agent", text: "not yet recorded" },
    { kind: "tool", id: "tool1", name: "read", args: "path", output: long, resultId: "result" },
  ], [{ text: "queued question", mode: "after run" }]);
  transcript.setLive([{ kind: "reasoning", id: "live", text: "streaming thought", live: true }]);
  assert.equal(transcript.selectedText(), undefined);
  assert.equal(transcript.startSelecting(), true);
  assert.equal(transcript.selectedText(), "queued question");
  transcript.handleInput("k");
  assert.equal(transcript.selectedText(), "streaming thought");
  assert.equal(transcript.selectedPart(), undefined, "live cards cannot be marked");
  transcript.handleInput("k");
  assert.equal(transcript.selectedText(), `tool read\n${long}`, "folded card returns its full result");
  transcript.handleInput("k");
  assert.equal(transcript.selectedText(), "not yet recorded");
  assert.equal(transcript.selectedPart(), undefined, "unrecorded messages cannot be marked");
  transcript.handleInput("k");
  assert.equal(transcript.selectedText(), "hello");
  transcript.stopSelecting();
  assert.equal(transcript.selectedText(), undefined);

  const brain = emptyBrain();
  brain.atlas.push({ id: "a1", title: "Title", text: long, links: ["a2"], attachments: [{ kind: "file", path: "src/file.ts" }, { kind: "record", id: "l1" }], createdAt: 1, updatedAt: 1 });
  brain.atlas.push({ id: "a2", title: "Next", text: "second", links: [], attachments: [], createdAt: 2, updatedAt: 2 });
  brain.ledger.push({ id: "l1", kind: "question", text: long, status: "answered", answer: { text: "the full answer" }, createdAt: 1, updatedAt: 1 });
  brain.handles.entries.push({ kind: "atlas", id: "a1", handle: "A1", timestamp: 1 }, { kind: "atlas", id: "a2", handle: "A2", timestamp: 2 }, { kind: "ledger", id: "l1", handle: "L1", timestamp: 1 });
  const atlas = new AtlasView(); atlas.setData(brain, []);
  assert.match(atlas.selectedText(), /A1 Title/);
  assert.ok(atlas.selectedText().includes(long));
  assert.match(atlas.selectedText(), /A2/);
  assert.match(atlas.selectedText(), /src\/file\.ts/);
  assert.match(atlas.selectedText(), /L1/);
  atlas.handleInput("j");
  assert.match(atlas.selectedText(), /A2 Next/);
  atlas.handleInput("/"); atlas.handleInput("T"); atlas.handleInput("i"); atlas.handleInput("t"); atlas.handleInput("l"); atlas.handleInput("e"); atlas.handleInput("\r");
  assert.match(atlas.selectedText(), /A1 Title/, "filter selection uses the filtered list");
  const ledger = new LedgerView(); ledger.setData(brain);
  assert.ok(ledger.selectedText().includes(long));
  assert.match(ledger.selectedText(), /the full answer/);
  assert.equal(new LedgerView().selectedText(), undefined);

  const context = contextOf();
  assert.equal(context.selectedText(), "you are carto");
  assert.equal(context.selectedEntry().kind, "system");
  context.handleInput("j");
  assert.match(context.selectedText(), /the frozen words/);
  context.handleInput("\t");
  assert.match(context.selectedText(), /^A1 /, "model view copies frozen head bytes");
  assert.match(context.selectedText(), /the frozen words/);

  const archive = new ArchiveView();
  archive.setData({ version: 1, items: [{ id: "one", layer: "ephemeral", ephemeral: { kind: "plainText", text: long }, sweptAtGeneration: "g", sweptAtCollapse: 1, sweptAt: 1 }] });
  assert.equal(archive.selectedText(), long);
  archive.setData({ version: 1, items: [{ id: "record", layer: "record", record: { kind: "ledger", value: brain.ledger[0] }, sweptAtGeneration: "g", sweptAtCollapse: 1, sweptAt: 2 }] });
  assert.match(archive.selectedText(), /the full answer/);

  const { TreeView } = await import("../dist/ui/tree-view.js");
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "carto-copy-"));
  try {
    writeFileSync(join(root, "name.txt"), "private file contents");
    const tree = new TreeView(); tree.setData({ root, anchor: { anchor: root, depth: 1 }, brain: emptyBrain() });
    assert.equal(tree.selectedText(), "name.txt");
    assert.equal(tree.selectedEntry().path, join(root, "name.txt"));
  } finally { rmSync(root, { recursive: true, force: true }); }

  const { JobsView } = await import("../dist/ui/jobs-view.js");
  const jobs = new JobsView();
  assert.equal(jobs.selectedText(), undefined);
  jobs.setData([{ handle: "J1", label: "worker", command: "echo hi", status: "running", pid: 1, exitCode: null, exitSignal: null, startedAt: 1, exitedAt: undefined, unreadLines: 0, lines: [{ seq: 1, kind: "stdout", text: long, at: 1 }], pendingPartial: "last partial" }]);
  assert.ok(jobs.selectedText().includes(long));
  assert.ok(jobs.selectedText().endsWith("last partial"));
});

test("all copy paths preserve text and report tmux buffer and clipboard outcomes honestly", async () => {
  const { writeClipboard, describeClipboard, copyWithFallback, createSelectionCopier } = await import("../dist/ui/clipboard.js");
  const { copySlashCommand } = await import("../dist/ui/commands.js");
  const { readFile, rm } = await import("node:fs/promises");
  const { stat } = await import("node:fs/promises");
  const text = "unicode π \u001b[31m\n" + "large item ".repeat(10000) + "\n";
  const calls = [];
  const tmuxOnly = { env: { TMUX: "/tmp/socket,1,0" }, run(command, args, input) {
    calls.push({ command, args, input });
    if (command !== "tmux") throw new Error("unavailable");
  } };
  const forwarded = writeClipboard(text, tmuxOnly);
  assert.deepEqual(forwarded, { tmux: "forward" });
  assert.deepEqual(calls[0], { command: "tmux", args: ["load-buffer", "-w", "-"], input: text });
  assert.match(describeClipboard(forwarded), /tmux buffer saved/);
  assert.match(describeClipboard(forwarded), /forwarding requested \(not verified\)/);
  assert.equal(calls.filter((call) => call.command === "tmux").length, 1);

  const legacyCalls = [];
  const legacy = writeClipboard(text, { env: { TMUX: "1" }, run(command, args, input) {
    legacyCalls.push({ command, args, input });
    if (command !== "tmux" || args.includes("-w")) throw new Error("unavailable");
  } });
  assert.equal(legacy.tmux, "buffer");
  assert.deepEqual(legacyCalls.slice(0, 2).map((call) => call.args), [["load-buffer", "-w", "-"], ["load-buffer", "-"]]);
  assert.equal(legacyCalls[1].input, text);
  assert.match(describeClipboard(legacy), /not forwarded/);

  const both = writeClipboard(text, { env: { TMUX: "1" }, run(command) {
    if (command !== "tmux" && command !== "xclip") throw new Error("unavailable");
  } });
  assert.deepEqual(both, { tmux: "forward", native: "xclip" });
  assert.match(describeClipboard(both), /system clipboard via xclip/);
  const local = writeClipboard(text, { env: {}, run(command) { if (command !== "pbcopy") throw new Error("unavailable"); } });
  assert.deepEqual(local, { native: "pbcopy" });
  const failed = writeClipboard(text, { env: { TMUX: "1" }, run() { throw new Error("unavailable"); } });
  assert.equal(failed.tmux, undefined);
  assert.match(describeClipboard(failed), /tmux buffer unavailable/);
  const emptyCalls = [];
  const empty = writeClipboard("", { env: { TMUX: "1" }, run(command) { emptyCalls.push(command); throw new Error("unavailable"); } });
  assert.match(describeClipboard(empty), /cannot store an empty buffer/);
  assert.ok(!emptyCalls.includes("tmux"), "tmux silently ignores empty input");

  const result = await copyWithFallback(text, "test", tmuxOnly);
  try {
    assert.equal(await readFile(result.fallbackPath, "utf8"), text);
    assert.equal(result.bytes, Buffer.byteLength(text));
    assert.equal((await stat(result.fallbackPath)).mode & 0o077, 0);
  } finally { await rm(result.fallbackPath); }
  const mouse = await createSelectionCopier(tmuxOnly, () => undefined)(text);
  assert.equal(typeof mouse, "string", "pi-tui must not report a verified clipboard when only tmux accepted the buffer");
  assert.match(mouse, /^copy sent, unverified · carto-copy-\w{8}\.txt in /);
  assert.ok(mouse.indexOf(" in ") <= 48, "the file's name fits on a phone");
  const [, name, folder] = mouse.match(/ · (\S+) in (.*)$/) ?? [];
  const path = `${folder}/${name}`;
  assert.ok(path);
  try { assert.equal(await readFile(path, "utf8"), text); } finally { await rm(path); }
  const confirmed = await createSelectionCopier({ env: {}, run(command) { if (command !== "pbcopy") throw new Error("unavailable"); } }, () => undefined)("mouse text");
  assert.equal(confirmed, true);
  assert.equal(copySlashCommand("/copy"), "transcript");
  assert.equal(copySlashCommand("/copy-session"), "session");
  assert.equal(copySlashCommand("/copy other"), undefined);
});

test("the person's `p` on a Chat record: pins it and withdraws the agent's mark, unpins it, and refuses a record that is gone", async () => {
  const { toggleChatPin } = await import("../dist/ui/app.js");
  let brain = emptyBrain();
  brain = applyWrite(brain, { kind: "chat.record", record: { id: "c-x", author: "agent", text: "an answer", createdAt: 1, updatedAt: 1 } }, 1);
  brain = applyWrite(brain, { kind: "mark.set", target: "chat", id: "c-x", action: "archive", author: "agent" }, 2);
  const store = { read: async () => brain, apply: async (write, now) => { brain = applyWrite(brain, write, now); } };

  const pinned = await toggleChatPin(store, "c-x", 3);
  assert.deepEqual(pinned, { status: "pinned C1: the agent cannot archive or delete it; its mark is withdrawn", changed: true });
  assert.equal(brain.chat[0].pinned, "user");
  assert.equal(brain.chat[0].mark, undefined, "the agent's mark is withdrawn");

  assert.deepEqual(await toggleChatPin(store, "c-x", 4), { status: "unpinned C1", changed: true });
  assert.equal(brain.chat[0].pinned, undefined);

  const before = brain;
  assert.deepEqual(await toggleChatPin(store, "c-gone", 5), { status: "that Chat record is no longer in the Brain", changed: false });
  assert.equal(brain, before, "nothing was written");
});

test("the person's `p` on an Atlas node: pins it over the agent's pin and mark, shows on the Context row, and `p` on a read of the node pins the node, not the read", async () => {
  // Breaks caught: `p` on an Atlas row still answering "only in the archive
  // layer"; the person's pin not replacing the agent's; the Context row not
  // wearing the pin; `p` on a `read A1` result storing a read pin that the
  // collapse re-reads as a file named A1 and calls stale.
  const { toggleAtlasPin } = await import("../dist/ui/app.js");
  const { togglePersonEphemeralPin } = await import("../dist/runtime/live-session.js");
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  let brain = emptyBrain();
  brain = applyWrite(brain, { kind: "atlas.upsert", node: { id: "a", title: "rules", text: "first line\nsecond line", links: [], attachments: [], createdAt: 1, updatedAt: 1 } }, 1);
  brain = applyWrite(brain, { kind: "atlas.pin", id: "a", pinned: "agent", author: "agent" }, 2);
  brain = applyWrite(brain, { kind: "mark.set", target: "atlas", id: "a", action: "archive", author: "agent" }, 2);
  const store = { read: async () => brain, apply: async (write, now) => { brain = applyWrite(brain, write, now); return brain; } };

  assert.deepEqual(await toggleAtlasPin(store, "a", 3, "index"), {
    status: "pinned A1: the head holds it whole after the next collapse, and the agent cannot archive or delete it; its mark is withdrawn",
    changed: true,
  });
  assert.equal(brain.atlas[0].pinned, "user", "the person's pin replaces the agent's");
  assert.equal(brain.atlas[0].mark, undefined, "the agent's mark is withdrawn");

  // The Context view: the head's Atlas row wears `P A1` and `p` on it reaches the toggle.
  const view = new ContextView();
  view.setData({ brain, person: "OracleToes", systemPrompt: "", projectionText: projectContext(brain, new Map(), "OracleToes").text, tools: [], transcriptMessages: [], toolWorkItems: [], stateBlockText: "" });
  assert.match(plain(view.render(100).join("\n")), /P A1 OracleToes/);
  const pressed = [];
  view.onTogglePin = (part, id) => pressed.push([part, id]);
  for (let step = 0; step < 20; step += 1) { view.handleInput("p"); view.handleInput("j"); }
  assert.ok(pressed.some(([part, id]) => part === "atlas" && id === "a"), "p on the Atlas row reaches the pin toggle");

  assert.deepEqual(await toggleAtlasPin(store, "a", 4, "index"), { status: "unpinned A1: the head shows it as an index entry after the next collapse", changed: true });
  assert.equal(brain.atlas[0].pinned, undefined);
  // A full head holds every node whole: there the pin only holds the node against the agent.
  assert.deepEqual(await toggleAtlasPin(store, "a", 5), { status: "pinned A1: the agent cannot archive or delete it", changed: true });
  assert.deepEqual(await toggleAtlasPin(store, "a", 6), { status: "unpinned A1", changed: true });
  const before = brain;
  assert.deepEqual(await toggleAtlasPin(store, "a-gone", 7), { status: "that Atlas node is no longer in the Brain", changed: false });
  assert.equal(brain, before, "nothing was written");

  // `p` on the result of `read A1`: the pin goes on the node, and a second press takes it off.
  const root = mkdtempSync(join(tmpdir(), "carto-atlas-read-pin-"));
  try {
    const readOf = (path) => ({ id: `r-${path}`, text: "quoted", kind: "readResult", entity: { callId: "call-1", tool: "read", path }, createdAt: 8, pinned: "user" });
    assert.deepEqual(await togglePersonEphemeralPin(store, "r-a1", async () => readOf("a1"), 8, root), { atlas: "A1", pinned: true });
    assert.equal(brain.atlas[0].pinned, "user");
    assert.deepEqual(brain.ephemera, [], "no read pin is stored for the collapse to call stale");
    assert.deepEqual(await togglePersonEphemeralPin(store, "r-a1", async () => readOf("a1"), 9, root), { atlas: "A1", pinned: false });
    assert.equal(brain.atlas[0].pinned, undefined);
    // A real file named A1 is still the file, and a handle that names no node is a path.
    assert.equal(await togglePersonEphemeralPin(store, "r-A9", async () => readOf("A9"), 10, root), "pinned");
    writeFileSync(join(root, "A1"), "a file\n");
    assert.equal(await togglePersonEphemeralPin(store, "r-A1", async () => readOf("A1"), 11, root), "pinned");
    assert.equal(brain.atlas[0].pinned, undefined);
    assert.deepEqual(brain.ephemera.map((item) => item.id), ["r-A9", "r-A1"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the transcript's agent Chat block: bound, `p` pins the record; with no record yet, `p` refuses and pins nothing, and marks still reach the call", () => {
  const transcript = new TranscriptView();
  const pins = [];
  const refused = [];
  const marks = [];
  transcript.onTogglePin = (part, id) => pins.push(`${part}:${id}`);
  transcript.onPinRefused = (reason) => refused.push(reason);
  transcript.onDelete = (part, id) => marks.push(`${part}:${id}`);
  transcript.setEntries([
    { kind: "agent", text: "plain, no record yet", sourceId: "gen:1:t9" },
    { kind: "tool", id: "ctx-5-0", name: "chat", args: "{}", sourceId: "gen:5:t0", resultId: "gen:5:r0", turn: 5 },
    { kind: "agent", text: "in a round, no record yet", sourceId: "gen:5:t0", turn: 5 },
    { kind: "agent", text: "bound", recordId: "c-b", handle: "C4" },
  ]);
  transcript.render(120);
  assert.ok(transcript.startSelecting());
  transcript.handleInput("g");
  const seen = new Map();
  for (let step = 0; step < 12; step += 1) {
    const text = transcript.selectedText();
    const before = refused.length;
    transcript.pinSelected();
    if (!seen.has(text)) seen.set(text, refused.length > before ? "refused" : pins.at(-1));
    transcript.handleInput("j");
  }
  assert.equal(seen.get("plain, no record yet"), "refused", "an unbound block outside a round refuses");
  assert.equal(seen.get("in a round, no record yet"), "refused", "an unbound block inside a round refuses");
  assert.equal(seen.get("bound"), "chat:c-b", "a bound block toggles its record");
  assert.ok(refused.every((reason) => reason === NO_CHAT_RECORD));
  assert.ok(!pins.includes("tool-work:gen:1:t9") && !pins.includes("tool-work:gen:5:t0"), "no chat call item is pinned");

  transcript.handleInput("g");
  transcript.markSelected("delete");
  assert.deepEqual(marks, ["tool-work:gen:1:t9"], "a mark on an unbound block still reaches the call");
});

test("the Context view's person line with no Chat record pins its ephemeral X, as the transcript does; the refusal says no Chat record", () => {
  assert.equal(NO_CHAT_RECORD, "this message has no Chat record, so it cannot be pinned", "true for a call not written yet, failed, or gone");
  let brain = emptyBrain();
  brain = applyWrite(brain, { kind: "ephemeral.pin", item: { id: "gen:7:x0", kind: "personMessage", text: "kept line", pinned: "user", createdAt: 1 } }, 1);
  const view = new ContextView();
  view.setData({
    brain, person: "OracleToes", systemPrompt: "", projectionText: "", tools: [], toolWorkItems: [], stateBlockText: "",
    transcriptMessages: [
      { id: 7, targetId: "gen:7:x0", entry: 7, order: -1, role: "user", text: "kept line", recordId: null },
      { id: 8, targetId: "gen:8:x0", entry: 8, order: -1, role: "user", text: "plain line", recordId: null },
    ],
  });
  assert.equal(view.nodeFor("transcript", "gen:7:x0")?.pinned, "user", "the row wears the item's pin");
  assert.equal(view.nodeFor("transcript", "gen:8:x0")?.pinned, undefined);
  const pressed = [];
  view.onTogglePin = (part, id) => pressed.push(`${part}:${id}`);
  for (let step = 0; step < 10; step += 1) { view.handleInput("p"); view.handleInput("j"); }
  assert.ok(pressed.includes("tool-work:gen:7:x0") && pressed.includes("tool-work:gen:8:x0"), "p pins the line's ephemeral item");
  assert.ok(!pressed.some((key) => key.startsWith("transcript:")), "no refusal on a person's line");
});
