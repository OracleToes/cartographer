// Selecting with the mouse, through pi-tui's own mouse handling. The break this
// names: a view that handles the press, so that no selection ever starts.
import test from "node:test";
import assert from "node:assert/strict";
import { ScrollView, TuiAltScreen, VStack } from "@earendil-works/pi-tui";
import { emptyBrain } from "../dist/domain/records.js";
import { AtlasView } from "../dist/ui/atlas-view.js";
import { createSelectionCopier, selectionText, writeClipboard } from "../dist/ui/clipboard.js";
import { LedgerView } from "../dist/ui/ledger-view.js";
import { TranscriptView } from "../dist/ui/transcript.js";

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
  const tui = new TuiAltScreen(terminal, undefined, undefined, { copySelection: async (text) => { copied.push(selectionText(text)); return true; } });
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
    { kind: "tool", id: "r2", name: "bash", args: "", output: "file-one\nfile-two", resultId: "r2", turn: 2 },
  ]);
  await screen(view, async ({ drag, click, shown }) => {
    assert.equal(await drag("First sentence", "First sentence"), "First sentence here.", "without the bar and the margin");
    assert.equal(await drag("First sentence", "First sentence", 1, 9), "First");
    const code = await drag("if (x)", "}");
    assert.match(code, /^( *)if \(x\) \{\n\1 {2}run\(\);\n\1\}$/, "code keeps its indentation");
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
  assert.deepEqual(writeClipboard(text, options({}, "none")), { terminal: true });
  assert.deepEqual(sent.splice(0), [code], "a phone or a console with no tool");
  assert.deepEqual(writeClipboard(text, options({}, "xclip")), { native: "xclip" });
  assert.deepEqual(writeClipboard(text, options({ TMUX: "1", SSH_TTY: "/dev/pts/1" }, "tmux")), { tmux: "forward" });
  assert.deepEqual(sent, [], "a local tool, or tmux, needs no code from Carto");

  assert.equal(await createSelectionCopier(options({}, "xclip"))("  ▌ text"), true);
  assert.equal(await createSelectionCopier(options({}, "xclip"))("   "), "nothing but space selected");
});

test("a selection loses the margin and the bar, and keeps what was indented", () => {
  assert.equal(selectionText("  ▌ one\n  ▌\n  ▌   two\n  ▌ three"), "one\n\n  two\nthree");
  assert.equal(selectionText("middle of a line\n  ▌ and the next"), "middle of a line\nand the next");
  assert.equal(selectionText("   if (x) {\n  ▌     run();\n  ▌   }"), "if (x) {\n  run();\n}", "begun in the cell after the bar");
  assert.equal(selectionText("plain"), "plain");
});
