// Selecting with the mouse, through pi-tui's own mouse handling. The break this
// names: a view that handles the press, so that no selection ever starts; and a
// copy, or a highlight, that takes in what Carto drew around the text.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyBrain } from "../dist/domain/records.js";
import { ArchiveView } from "../dist/ui/archive-view.js";
import { AtlasView } from "../dist/ui/atlas-view.js";
import { createSelectionCopier, writeClipboard } from "../dist/ui/clipboard.js";
import { ContextView } from "../dist/ui/context-view.js";
import { panel, PaneScrollView, scrolling } from "../dist/ui/frame.js";
import { JobsView } from "../dist/ui/jobs-view.js";
import { LedgerView } from "../dist/ui/ledger-view.js";
import { Screen } from "../dist/ui/screen.js";
import { rowText, TEXT_END, TEXT_START } from "../dist/ui/selection.js";
import { SkillsView } from "../dist/ui/skills-view.js";
import { TranscriptView } from "../dist/ui/transcript.js";
import { TreeView } from "../dist/ui/tree-view.js";
import { renderMarkdown, tokens } from "../dist/ui/tokens.js";
import { openTo } from "./tree-help.mjs";

const plain = (line) => line.replace(/\x1b\[[0-9;]*m|\x1b\]8;;[^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\]133;.\x07/g, "");
const none = () => {};

/** The last rows of a component that is taller than the screen. */
class Bottom {
  constructor(whole) { this.whole = whole; }
  render(width) { return this.whole.render(width).slice(-12); }
  invalidate() {}
}

/** What a panel leaves its text: a border at the left, and at the right one that is the scrollbar. */
const WIDTH = 78;

/** A component in a panel of its own on a screen of 80 by 24, with the mouse in hand. Columns are the panel's. */
async function screen(component, run) {
  let input;
  const terminal = {
    start: (onInput) => { input = onInput; }, stop: none, write: none, columns: 80, rows: 24, moveBy: none, hideCursor: none, showCursor: none,
    clearLine: none, clearFromCursor: none, clearScreen: none, setTitle: none, setProgress: none, drainInput: async () => {}, kittyProtocolActive: false,
  };
  const copied = [];
  // Through the copier the app uses, with a clipboard tool that only listens.
  const listen = (command, _args, text) => { if (command !== "xclip") throw new Error("unavailable"); copied.push(text); };
  const tui = new Screen(terminal, { copySelection: createSelectionCopier({ env: {}, run: listen }) });
  tui.setLayoutRoot(panel({ text: () => ({ title: "" }), focused: () => true, body: [scrolling(new PaneScrollView(component))], rows: () => 24 }));
  tui.start();
  // Until the frame is drawn.
  const settle = async () => { do await new Promise((done) => setTimeout(done, 2)); while (tui.renderRequested || tui.renderTimer); };
  await settle();
  const rowOf = (what) => {
    const row = component.render(WIDTH).findIndex((line) => plain(line).includes(what));
    assert.ok(row >= 0, `${what} is on the screen`);
    return row + 2;
  };
  const drag = async (from, to, fromColumn = 1, toColumn = WIDTH) => {
    copied.length = 0;
    input(`\x1b[<0;${fromColumn + 1};${rowOf(from)}M`);
    input(`\x1b[<32;${toColumn + 1};${rowOf(to)}M`);
    input(`\x1b[<0;${toColumn + 1};${rowOf(to)}m`);
    await settle();
    return copied.at(-1);
  };
  const click = async (what, times = 1, column = 10) => {
    copied.length = 0;
    const row = rowOf(what);
    for (let count = 0; count < times; count += 1) {
      input(`\x1b[<0;${column + 1};${row}M`);
      input(`\x1b[<0;${column + 1};${row}m`);
    }
    await settle();
    return copied.at(-1);
  };
  /** The highlighted cells of each row that has some, as drawn; the notice of the copy is drawn the same way. */
  const lit = () => tui.getScreenLines().flatMap((line) => {
    const cells = [...line.matchAll(/\x1b\[7m([^\x1b]*)/g)].map((match) => match[1]).join("");
    return cells === "" || cells.includes("Copied!") ? [] : [cells];
  });
  try { await run({ drag, click, lit, shown: () => plain(component.render(WIDTH).join("\n")) }); } finally { tui.stop(); }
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
    const letter = plain(view.render(WIDTH).find((line) => plain(line).includes("if (x)"))).indexOf("if") + 1;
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
    assert.equal(await drag("title one", "title two"), "A?  title one\nA?  title two", "the cursor's bar is in the place of a space");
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

  assert.equal(await createSelectionCopier(options({}, "xclip"))("text"), true);
  assert.equal(await createSelectionCopier(options({}, "xclip"))("   "), "nothing but space selected");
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
    assert.equal(await drag("command: ls", "file-one"), "command: ls\n\nbash\nfile-one", "the caret of a header is no text");
  });

  // What `tree` prints, in a pane that draws no gutter.
  const jobs = new JobsView();
  const lines = ["top of it", "│   ├── one", "│   └── two"].map((text) => ({ kind: "stdout", text }));
  jobs.setData([{ handle: "J1", label: "tree", command: "tree", pid: 1, status: "exited", exitCode: 0, exitSignal: null, startedAt: 1, exitedAt: 2, unreadLines: 0, lines, pendingPartial: "", leftovers: 0 }]);
  await screen(jobs.detailPane, async ({ drag }) => {
    assert.equal(await drag("one", "two"), "│   ├── one\n│   └── two");
    assert.equal(await drag("top of it", "two"), "top of it\n│   ├── one\n│   └── two");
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

const PROSE = "A paragraph that is a good deal longer than the pane is wide, so that the view has to wrap it over three rows, and `code` and **bold words** stand in it as well as in the lines.";
/** What a panel of `WIDTH` leaves a message: the margin, its bar and their spaces are gone. */
const PROSE_WIDTH = WIDTH - 4;
const LINK = `https://example.org/${"a-long-path/".repeat(9)}end`;

test("a copy is the text as it was written: a wrapped line is one line again, and lines, lists, quotes and code keep their shape", async () => {
  const drawn = PROSE.replaceAll("`", "").replaceAll("**", "");
  const text = [
    PROSE, "", "Second paragraph,", "with a line break of its own.", "",
    `- item one: ${PROSE}`, "- item two", "  - below it", "", "1. a step", "   ```sh", "   ls", "     -l", "   ```", "",
    `> quoted: ${PROSE}`, "", "```js", "if (x) {", `  call("${"argument ".repeat(12)}");`, "}", "```", "", `See ${LINK} for more.`, "", "The end.",
  ].join("\n");
  const view = new TranscriptView();
  view.setEntries([{ kind: "agent", text, recordId: "a", handle: "C3", turn: 1 }]);
  await screen(view, async ({ drag, lit }) => {
    assert.equal(await drag("A paragraph", "in the lines."), drawn);
    const rows = lit();
    assert.equal(rows.length, 3);
    assert.equal(rows.join(" "), drawn, "the highlight has the words and no cell around them");
    assert.equal(await drag("Second", "of its own"), "Second paragraph,\nwith a line break of its own.");
    assert.equal(await drag("item one", "below it"), `- item one: ${drawn}\n- item two\n    - below it`);
  });
  // Rows as wide as the pane's text: a rule, and a line that ends there before a word longer than the pane.
  const full = `${"a".repeat(PROSE_WIDTH - 5)} full ${LINK}`;
  const edges = new TranscriptView();
  edges.setEntries([{ kind: "agent", text: `above\n\n---\n\n${full} x\n\nbelow`, recordId: "a", handle: "C3", turn: 1 }]);
  await screen(edges, async ({ drag, lit }) => {
    assert.equal(await drag("above", "below"), `above\n\n\n\n${full} x\n\nbelow`);
    assert.doesNotMatch(lit().join(""), /─/);
  });

  const step = new TranscriptView();
  step.setEntries([{ kind: "agent", text: text.slice(text.indexOf("1. a step")), recordId: "a", handle: "C3", turn: 1 }]);
  await screen(step, async ({ drag }) => {
    assert.equal(await drag("a step", "-l"), "1. a step\n   ```sh\n   ls\n     -l", "code stays inside its list item");
  });

  const rest = new TranscriptView();
  rest.setEntries([{ kind: "agent", text: text.slice(text.indexOf("> quoted")), recordId: "a", handle: "C3", turn: 1 }]);
  await screen(rest, async ({ drag, lit }) => {
    assert.equal(await drag("quoted:", "in the lines."), `quoted: ${drawn}`);
    assert.ok(lit().every((row) => !row.includes("│")), "the bar beside a quote is not highlighted");
    assert.equal(await drag("if (x)", "}"), `if (x) {\n  call("${"argument ".repeat(12)}");\n}`);
    assert.equal(await drag("See", "for more"), `See ${LINK} for more.`, "a word cut by the pane has no space put in");
  });
});

const long = `${"word ".repeat(30)}end`;

test("every pane that wraps gives its lines back whole", async () => {
  const spaced = `${"x".repeat(60)}      ${"y".repeat(30)}`;
  const transcript = new TranscriptView();
  transcript.setEntries([
    { kind: "person", text: `${long}\nnext`, recordId: "p", handle: "C1" },
    { kind: "tool", id: "r2", name: "bash", args: "", output: `${long}\n    ${spaced}\nlast`, resultId: "r2", turn: 2 },
  ]);
  transcript.toggleAllCards();
  await screen(transcript, async ({ drag, lit }) => {
    assert.equal(await drag("word", "next"), `${long}\nnext`);
    assert.ok(lit().every((row) => !/[▌│]|^ | $/.test(row)), "no bar and no margin is highlighted");
    assert.equal(await drag("xxx", "last"), `    ${spaced}\nlast`, "the spaces at a wrap are all there");
  });

  const jobs = new JobsView();
  jobs.setData([{ handle: "J1", label: "l", command: "c", pid: 1, status: "exited", exitCode: 0, exitSignal: null, startedAt: 1, exitedAt: 2, unreadLines: 0, lines: [{ kind: "stdout", text: long }, { kind: "stdout", text: "next" }], pendingPartial: "", leftovers: 0 }]);
  await screen(jobs.detailPane, async ({ drag, lit }) => {
    assert.equal(await drag("word", "next"), `${long}\nnext`);
    assert.ok(lit().every((row) => row === row.trim()), "not the margin of a pane that does not mark its text");
  });

  const brain = emptyBrain();
  brain.atlas.push({ id: "one", title: "t", text: `${long}\n\nnext`, links: [], attachments: [], createdAt: 1, updatedAt: 1 });
  const lines = `${long}\n  next`;
  const atlas = new AtlasView();
  atlas.setData(brain, []);
  await screen(atlas.detailPane, async ({ drag }) => assert.equal(await drag("word", "next"), `${long}\n\nnext`));

  const skills = new SkillsView();
  skills.setData({ skills: [{ name: "n", description: "d", path: "/p", body: lines, group: "" }], enabled: [], roots: [] });
  await screen(skills.detailPane, async ({ drag }) => assert.equal(await drag("word", "next"), lines));

  const context = new ContextView();
  context.setData({ brain: emptyBrain(), projectionText: "", systemPrompt: lines, tools: [], transcriptMessages: [], toolWorkItems: [], stateBlockText: "" });
  await screen(context.detailPane, async ({ drag }) => assert.equal(await drag("word", "next"), lines));

  const root = mkdtempSync(join(tmpdir(), "carto-mouse-"));
  try {
    writeFileSync(join(root, "one.txt"), lines);
    const { view: tree } = await openTo({ root });
    tree.detailPane.render(WIDTH);
    for (let i = 0; i < 100 && !plain(tree.detailPane.render(WIDTH).join("\n")).includes("next"); i += 1) await new Promise((done) => setTimeout(done, 5));
    await screen(tree.detailPane, async ({ drag }) => assert.equal(await drag("word", "next"), lines));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const archive = new ArchiveView();
  archive.setData({ brain: emptyBrain(), items: [{ id: "i", ephemeral: { kind: "toolResult", handle: "R1", text: lines, id: "i" }, archivedAt: 1, generation: 1 }] });
  archive.handleInput("\r");
  await screen(archive, async ({ drag }) => assert.match(await drag("full item", "Stored item"), new RegExp(`^  ${long}\n    next$|${long}\n  next\n`, "m")));
});

test("text that is indented with tabs, or has a word longer than the pane, is copied whole", async () => {
  const go = "func main() {\n\tif x {\n\t\treturn y\n\t}\n}";
  const url = `https://example.org/${"path/".repeat(20)}`;
  const card = new TranscriptView();
  card.setEntries([{ kind: "tool", id: "r2", name: "bash", args: "", output: `${go}\n    ${url}one-end`, resultId: "r2", turn: 2 }]);
  card.toggleAllCards();
  await screen(card, async ({ drag, lit }) => {
    assert.equal(await drag("func main", "one-end"), `${go}\n    ${url}one-end`);
    assert.equal(await drag("if x", "\t}"), "if x {\n\treturn y\n}");
    assert.deepEqual(lit(), ["if x {", "return y", "}"]);
  });
  const said = `- step\n  \`\`\`\n  a\n  ${url}one-end\n     ${url}two-end\n  \`\`\``;
  const chat = new TranscriptView();
  chat.setEntries([{ kind: "agent", text: said, recordId: "a", handle: "C3", turn: 1 }]);
  await screen(chat, async ({ drag }) => assert.equal(await drag("step", "two-end"), said.slice(0, said.lastIndexOf("\n"))));
});

test("a long card's last row does not run into the line that counts the rest", async () => {
  const view = new TranscriptView();
  view.setEntries([{ kind: "tool", id: "r2", name: "bash", args: "", output: `${"x\n".repeat(16)}${"word ".repeat(400)}`, resultId: "r2", turn: 2 }]);
  view.toggleAllCards();
  await screen(new Bottom(view), async ({ drag, shown }) => {
    assert.match(shown(), /click to show/);
    assert.match(await drag("x", "click to show"), /^(?:x\n)+(?:word )+word\n$/);
  });
});

test("the live window's own scrollbar is no text, and neither is the rule above it", async () => {
  const view = new TranscriptView();
  view.setEntries([{ kind: "person", text: "go", recordId: "p", handle: "C1" }]);
  view.setRunning(true);
  view.setLive(["one", "two", "three"].map((id) => ({ kind: "tool", id, name: "bash", args: "", output: Array.from({ length: 8 }, (_, line) => `${id} ${line}`).join("\n"), live: true })));
  await screen(view, async ({ drag, lit, shown }) => {
    assert.match(shown(), /┃/, "the window has a scrollbar");
    assert.equal(await drag("three 5", "three 7"), "three 5\nthree 6\nthree 7");
    assert.deepEqual(lit(), ["three 5", "three 6", "three 7"]);
    assert.doesNotMatch(await drag("go", "three 7"), /[─┃│▌▾]/);
    assert.doesNotMatch(lit().join(""), /[─┃│▌▾]/);
  });
});

test("a selection that begins in the middle of a wrapped line, or ends there, takes what was pointed at", async () => {
  const view = new TranscriptView();
  view.setEntries([{ kind: "agent", text: `- ${"word ".repeat(30)}end\n- next`, recordId: "a", handle: "C3", turn: 1 }]);
  await screen(view, async ({ drag }) => {
    assert.equal(await drag("end", "next"), "word word end\n- next", "the row's own words, without the indentation a list gives it");
    assert.equal(await drag("word", "end", 9, 7), `rd ${"word ".repeat(27)}w`);
  });
});

// Break caught: a text drawn before is shown as it was, in a pane of another width or in another ink.
test("a text that is drawn again has the rows of its own width and ink", () => {
  const wide = renderMarkdown(long, 60);
  assert.ok(renderMarkdown(long, 30).length > wide.length);
  assert.notDeepEqual(renderMarkdown(long, 60, tokens.agent), wide);
  assert.deepEqual(renderMarkdown(long, 60), wide);
});

// Break caught: with panes side by side, a pane goes by the marks of the pane beside it and loses its highlight.
test("a pane on a screen row has its own text only", () => {
  const row = `│ ${TEXT_START}left ${TEXT_END}││ right  ${TEXT_END}│`;
  assert.deepEqual([rowText(row, 1, 8), rowText(row, 9, 18)].map(({ start, end }) => [start, end]), [[2, 6], [10, 15]]);
  assert.deepEqual([rowText(`│ left  ││ ${TEXT_START}right │`, 1, 8)].map(({ start, end }) => [start, end]), [[2, 6]]);
});
