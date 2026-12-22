// Selecting with the mouse, through pi-tui's own mouse handling. The break this
// names: a view that handles the press, so that no selection ever starts.
import test from "node:test";
import assert from "node:assert/strict";
import { ScrollView, TuiAltScreen, VStack } from "@earendil-works/pi-tui";
import { emptyBrain } from "../dist/domain/records.js";
import { ArchiveView } from "../dist/ui/archive-view.js";
import { AtlasView } from "../dist/ui/atlas-view.js";
import { createSelectionCopier, selectionSource, selectionText, writeClipboard } from "../dist/ui/clipboard.js";
import { ContextView } from "../dist/ui/context-view.js";
import { JobsView } from "../dist/ui/jobs-view.js";
import { LedgerView } from "../dist/ui/ledger-view.js";
import { SkillsView } from "../dist/ui/skills-view.js";
import { TranscriptView } from "../dist/ui/transcript.js";
import { TreeView } from "../dist/ui/tree-view.js";

const plain = (line) => line.replace(/\x1b\[[0-9;]*m|\x1b\]8;;[^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\]133;.\x07/g, "");
const none = () => {};

/** A component on a screen of 80 by 24, with the mouse in hand. */
async function screen(component, run) {
  let input;
  const terminal = {
    start: (onInput) => { input = onInput; }, stop: none, write: none, columns: 80, rows: 24, moveBy: none, hideCursor: none, showCursor: none,
    clearLine: none, clearFromCursor: none, clearScreen: none, setTitle: none, setProgress: none, drainInput: async () => {}, kittyProtocolActive: false,
  };
  const copied = [];
  // Through the copier the app uses, with a clipboard tool that only listens.
  const listen = (command, args, text) => { if (command !== "xclip") throw new Error("unavailable"); copied.push(text); };
  const tui = new TuiAltScreen(terminal, undefined, undefined, { copySelection: createSelectionCopier({ env: {}, run: listen }, () => tui) });
  tui.setLayoutRoot(new VStack([{ component: new ScrollView(component), basis: 0, grow: 1 }]));
  tui.start();
  const settle = () => new Promise((done) => setTimeout(done, 40));
  await settle();
  const rowOf = (what) => {
    const row = component.render(79).findIndex((line) => plain(line).includes(what));
    assert.ok(row >= 0, `${what} is on the screen`);
    return row + 1;
  };
  const drag = async (from, to, fromColumn = 1, toColumn = 79) => {
    copied.length = 0;
    input(`\x1b[<0;${fromColumn};${rowOf(from)}M`);
    input(`\x1b[<32;${toColumn};${rowOf(to)}M`);
    input(`\x1b[<0;${toColumn};${rowOf(to)}m`);
    await settle();
    return copied.at(-1);
  };
  const click = async (what, times = 1, column = 10) => {
    copied.length = 0;
    const row = rowOf(what);
    for (let count = 0; count < times; count += 1) {
      input(`\x1b[<0;${column};${row}M`);
      input(`\x1b[<0;${column};${row}m`);
    }
    await settle();
    return copied.at(-1);
  };
  try { await run({ drag, click, shown: () => plain(component.render(79).join("\n")) }); } finally { tui.stop(); }
}

test("Carto's Chat, a folded round and an open card can be selected by dragging, and a click still opens and folds", async () => {
  const view = new TranscriptView();
  view.setEntries([
    { kind: "agent", text: "First sentence here.\n\n```js\nif (x) {\n  run();\n}\n```", recordId: "a", handle: "C3", turn: 1 },
    { kind: "tool", id: "c2", name: "bash", args: "command: ls", turn: 2 },
    { kind: "tool", id: "r2", name: "bash", args: "", output: "file-one\n  │ file-two\nfile-three", resultId: "r2", turn: 2 },
  ]);
  await screen(view, async ({ drag, click, shown }) => {
    assert.equal(await drag("First sentence", "First sentence"), "First sentence here.", "without the bar and the margin");
    assert.equal(await drag("First sentence", "First sentence", 1, 9), "First");
    assert.equal(await drag("if (x)", "}"), "if (x) {\n  run();\n}");
    // From the first letter, and without a line as shallow as the first.
    const letter = plain(view.render(79).find((line) => plain(line).includes("if (x)"))).indexOf("if") + 1;
    assert.equal(await drag("if (x)", "run();", letter), "if (x) {\n  run();", "code keeps its indentation");
    assert.equal(await drag("if (x)", "run();", letter + 3), "(x) {\n  run();", "also from the middle of a line");
    assert.equal(await click("First sentence", 2, 14), "sentence", "a double click selects a word");
    assert.equal(await click("First sentence", 2, 5), "First", "also on its first letter, where pi-tui asks the view about a click");
    assert.match(await drag("▸ bash", "▸ bash"), /bash .*1 result/);
    assert.doesNotMatch(shown(), /file-one/, "a drag opens nothing");

    await click("▸ bash");
    assert.match(shown(), /▾ bash/, "a click opens the round");
    assert.equal(await click("▾ bash"), "bash", "a second click at once is a double click: it selects");
    assert.match(shown(), /▾ bash/, "and the round stays open");
    await click("▾ bash", 1, 40);
    assert.match(shown(), /▸ bash/, "a click of its own folds it");
  });
});

test("Atlas and Ledger text can be selected in the list and in the detail, and a click still moves the cursor", async () => {
  const brain = emptyBrain();
  for (const id of ["one", "two"]) {
    brain.atlas.push({ id, title: `title ${id}`, text: `body of ${id}`, links: [], attachments: [], createdAt: 1, updatedAt: 1 });
    brain.ledger.push({ id, kind: "note", text: `body of ${id}`, status: "open", answer: null, createdAt: 1, updatedAt: 1 });
  }
  const atlas = new AtlasView();
  atlas.setData(brain, []);
  const ledger = new LedgerView();
  ledger.setData(brain);
  let focused = 0;
  atlas.onFocus = () => { focused += 1; };
  await screen(atlas.listPane, async ({ drag, click }) => {
    assert.match(await drag("title one", "title one"), /title one/);
    assert.ok(focused > 0, "a press still gives the view the keys");
    await click("title two");
    assert.match(atlas.selectedText(), /title two/);
  });
  await screen(atlas.detailPane, async ({ drag, click }) => {
    assert.equal(await drag("body of two", "body of two"), "body of two");
    assert.equal(atlas.detailHasKeys(), true);
    assert.equal(await click("body of two", 2, 4), "body");
  });
  await screen(ledger.detailPane, async ({ drag }) => { assert.equal(await drag("body of one", "body of one"), "body of one"); });
});

test("a copy reaches the terminal the person sits at: OSC 52 over SSH and where no tool works, tmux's own way inside tmux", async () => {
  const sent = [];
  const options = (env, working) => ({ env, write: (data) => sent.push(data), run(command) { if (command !== working) throw new Error("unavailable"); } });
  const text = "naïve ✓\nline two";
  const code = `\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x07`;

  assert.deepEqual(writeClipboard(text, options({ SSH_CONNECTION: "a b c d" }, "xclip")), { native: "xclip", terminal: true });
  assert.deepEqual(sent.splice(0), [code], "over SSH the remote machine's clipboard is not enough");
  assert.equal(writeClipboard(text, options({ SSH_TTY: "/dev/pts/1" }, "xclip")).terminal, true);
  sent.length = 0;
  assert.deepEqual(writeClipboard(text, options({}, "none")), { terminal: true });
  assert.deepEqual(sent.splice(0), [code], "a phone or a console with no tool");
  assert.deepEqual(writeClipboard(text, options({}, "xclip")), { native: "xclip" });
  assert.deepEqual(writeClipboard(text, options({ TMUX: "1", SSH_TTY: "/dev/pts/1" }, "tmux")), { tmux: "forward" });
  assert.deepEqual(sent, [], "a local tool, or tmux, needs no code from Carto");

  assert.equal(await createSelectionCopier(options({}, "xclip"), none)("  ▌ text"), true);
  assert.equal(await createSelectionCopier(options({}, "xclip"), none)("   "), "nothing but space selected");
});

test("an open card copies without its gutter, and a bar of the text's own stays", async () => {
  const view = new TranscriptView();
  view.setEntries([
    { kind: "tool", id: "c2", name: "bash", args: "command: ls", turn: 2 },
    { kind: "tool", id: "r2", name: "bash", args: "", output: "file-one\n  │ file-two\nfile-three", resultId: "r2", turn: 2 },
  ]);
  view.toggleAllCards();
  await screen(view, async ({ drag }) => {
    assert.equal(await drag("file-one", "file-three"), "file-one\n  │ file-two\nfile-three");
    assert.equal(await drag("file-one", "file-three", 13), "file-one\n  │ file-two\nfile-three", "also from the first letter");
    assert.equal(await drag("file-two", "file-two"), "│ file-two");
    assert.equal(await drag("command: ls", "file-one"), "command: ls\n\n▾ bash\nfile-one", "a header's margin is its own");
  });

  // What `tree` prints, in a pane that draws no gutter.
  const jobs = new JobsView();
  const lines = ["│   ├── one", "│   └── two"].map((text) => ({ kind: "stdout", text }));
  jobs.setData([{ handle: "J1", label: "tree", command: "tree", pid: 1, status: "exited", exitCode: 0, exitSignal: null, startedAt: 1, exitedAt: 2, unreadLines: 0, lines, pendingPartial: "", leftovers: 0 }]);
  await screen(jobs.detailPane, async ({ drag }) => {
    assert.equal(await drag("one", "two"), "│   ├── one\n│   └── two");
  });
});

test("a file's text in the Tree is selected by dragging, with the bars and the indentation it has", async (t) => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "carto-tree-drag-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "a.txt"), "top of it\n│ one\n│   two\n");
  const view = new TreeView();
  view.setData({ root, brain: emptyBrain() });
  for (let tries = 0; tries < 200 && !view.detailPane.render(60).some((line) => plain(line).includes("two")); tries += 1) await new Promise((next) => setTimeout(next, 5));
  await screen(view.detailPane, async ({ drag }) => {
    assert.equal(await drag("one", "two"), "│ one\n│   two");
    assert.equal(await drag("top of it", "two"), "top of it\n│ one\n│   two");
  });
});

test("under the selection cursor a block still copies without its bars", async () => {
  const view = new TranscriptView();
  view.setEntries([{ kind: "agent", text: "First line.\n\nSecond line.", recordId: "a", handle: "C3", turn: 1 }]);
  assert.ok(view.startSelecting());
  await screen(view, async ({ drag, shown }) => {
    assert.match(shown(), /▌ ▌ First/);
    assert.equal(await drag("First line", "Second line"), "First line.\n\nSecond line.");
  });
});

test("no pane keeps the press for itself: each gives the keys to its view and leaves the press to the selection", () => {
  const press = { type: "press", button: "left", x: 3, y: 1, screenX: 3, screenY: 1, width: 60, height: 20, shift: false, alt: false, ctrl: false };
  for (const View of [AtlasView, LedgerView, ContextView, TreeView, SkillsView, JobsView]) {
    const view = new View();
    let focused = 0;
    view.onFocus = () => { focused += 1; };
    for (const pane of ["listPane", "detailPane"]) {
      view[pane].render(60);
      assert.equal(view[pane].handleMouse(press), undefined, `${View.name} ${pane}`);
    }
    assert.equal(focused, 2, `${View.name}: a press gives it the keys`);
  }
  for (const view of [new ContextView(), new ArchiveView()]) {
    let focused = 0;
    view.onFocus = () => { focused += 1; };
    view.render(60);
    assert.equal(view.handleMouse(press), undefined, view.constructor.name);
    assert.equal(focused, 1);
  }
});

test("without pi-tui's own account of the selection, no indentation is lost", () => {
  assert.equal(selectionSource({}), undefined);
  assert.equal(selectionText("def foo():\n  ▌     return 1"), "def foo():\n    return 1");
  assert.equal(selectionText("plain"), "plain");
});
