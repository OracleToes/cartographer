// Text from outside (a command's output, the model, a file) on the person's
// screen. The break this names: `printf '\033[2J'` blanks the rows above it, or
// a log changes the window's title and what tmux pastes.
import test from "node:test";
import assert from "node:assert/strict";
import { CURSOR_MARKER } from "@earendil-works/pi-tui";
import { emptyBrain } from "../dist/domain/records.js";
import { ArchiveView } from "../dist/ui/archive-view.js";
import { ContextView } from "../dist/ui/context-view.js";
import { AtlasView } from "../dist/ui/atlas-view.js";
import { JobsView } from "../dist/ui/jobs-view.js";
import { LedgerView } from "../dist/ui/ledger-view.js";
import { Screen } from "../dist/ui/screen.js";
import { SkillsView } from "../dist/ui/skills-view.js";
import { plainText, renderMarkdown, tokens } from "../dist/ui/tokens.js";
import { TranscriptView } from "../dist/ui/transcript.js";

const none = () => {};
const HOSTILE = "one\x1b[2J\x1b[H\x1b]0;TITLE\x07\x1b]52;c;UEFTVEU=\x07\x1b[31mtwo\x1b[8m\x1b[?1049l\x1b(B\x07\x7f th\bhree\n\x1b[10Afour\x1b";
const PLAIN = "onetwo three\nfour";

const transcript = (text) => {
  const view = new TranscriptView();
  view.setEntries([
    { kind: "person", id: "p", text },
    { kind: "agent", id: "a", text },
    { kind: "reasoning", id: "r", text, live: true },
    { kind: "tool", id: "t", name: "bash", args: text, live: true },
    { kind: "tool", id: "o", name: "bash", args: "", output: text, live: true },
    { kind: "status", text, tone: "warn" },
    { kind: "status", text },
    // Landed cards start folded.
    { kind: "reasoning", id: "r2", text, sourceId: "r2" },
    { kind: "tool", id: "t2", name: text, args: text, sourceId: "t2" },
  ], [{ text, mode: "steer" }]);
  return view.render(70);
};
const context = (text) => {
  const view = new ContextView();
  view.setData({
    brain: emptyBrain(), systemPrompt: "system", tools: [], transcriptMessages: [], stateMessages: [],
    toolWorkItems: [{ id: "call", kind: "toolCall", name: "bash", args: text }, { id: "result", kind: "toolResult", output: text }],
  });
  const drawn = view.render(70);
  for (const handle of ["X1", "R1"]) {
    for (let step = 0; step < 9 && view.selectedEntry()?.handle !== handle; step += 1) view.handleInput("j");
    assert.equal(view.selectedEntry()?.handle, handle);
    view.handleInput("\r");
    drawn.push(...view.render(70), ...view.detailPane.render(70));
  }
  // What an entry costs is counted from the text as the model reads it.
  return drawn.map((row) => row.replace(/ *(?:\x1b\[[\d;]*m)? *~\d+ tok.*/, ""));
};
const jobs = (text) => {
  const view = new JobsView();
  const lines = ["stdout", "stderr", "stdin", "system"].map((kind) => ({ kind, text }));
  view.setData([{ handle: "J1", label: text, command: text, status: "running", exitCode: null, exitSignal: null, leftovers: 0, unreadLines: 0, lines, pendingPartial: text }]);
  const drawn = [...view.render(70), view.detailText().title];
  view.enterSend();
  return [...drawn, ...view.inputPane.render(70)];
};
const archive = (text) => {
  const view = new ArchiveView();
  view.setData({ brain: emptyBrain(), items: [{ id: "i", ephemeral: { kind: "toolResult", handle: "R1", text, id: "i" }, archivedAt: 1, generation: 1 }, { id: "c", record: { kind: "chat", value: { id: "c", text } }, archivedAt: 1, generation: 1 }] });
  view.handleInput("\r");
  // The stored item is shown as JSON, which spells every control character out.
  const rows = view.render(70);
  return rows.slice(0, rows.findIndex((row) => row.includes("Stored item")));
};

const record = { createdAt: 1, updatedAt: 1 };
const atlas = (text) => {
  const view = new AtlasView();
  const node = (id, links) => ({ id, title: text, text, links, attachments: [{ kind: "file", path: text }], ...record });
  const brain = { ...emptyBrain(), atlas: [node("a", ["b"]), node("b", ["a"])] };
  for (const id of ["a", "b"]) brain.handles.entries.push({ kind: "atlas", id, handle: `A${id === "a" ? 1 : 2}`, timestamp: 1 });
  view.setData(brain, []);
  return [...view.listPane.render(70), ...view.detailPane.render(70), view.detailText().title];
};
const ledger = (text) => {
  const view = new LedgerView();
  view.setData({ ...emptyBrain(), ledger: [{ id: "l", kind: "question", status: "open", text, answer: { text, at: 1 }, ...record }] });
  return [...view.listPane.render(70), ...view.detailPane.render(70)];
};
const skills = (text) => {
  const view = new SkillsView();
  view.setData({ skills: [{ name: text, description: text, path: text, body: text, group: text }], enabled: [] });
  const group = view.render(70);
  view.handleInput("j");
  return [...group, ...view.render(70), view.detailText().title];
};

for (const [name, draw] of Object.entries({ transcript, "Context view": context, "Jobs view": jobs, archive, Atlas: atlas, Ledger: ledger, "Skills view": skills, Markdown: (text) => renderMarkdown(text, 70) })) {
  test(`the ${name} draws a text with control sequences as it draws the plain text`, () => {
    const drawn = draw(PLAIN);
    assert.ok(drawn.some((row) => row.includes("two three")), "the text is on the screen");
    assert.deepEqual(draw(HOSTILE), drawn);
  });
}

test("a line that no view has cleaned reaches the terminal with its colours, its link and the cursor only", async () => {
  let written = "";
  const terminal = {
    start: none, stop: none, write: (data) => { written += data; }, columns: 60, rows: 6, moveBy: none, hideCursor: none, showCursor: none,
    clearLine: none, clearFromCursor: none, clearScreen: none, setTitle: none, setProgress: none, drainInput: async () => {}, kittyProtocolActive: false,
  };
  const link = "\x1b]8;;https://example.org\x1b\\link\x1b]8;;\x1b\\";
  const screen = async (row) => {
    const tui = new Screen(terminal, {});
    tui.setLayoutRoot({ invalidate: none, render: () => [row] });
    tui.start();
    written = "";
    tui.requestRender(true);
    do await new Promise((done) => setTimeout(done, 2)); while (tui.renderRequested || tui.renderTimer);
    const frame = written;
    tui.stop();
    return frame;
  };
  const styled = (text) => `${tokens.accent("title")} ${text} ${link}${CURSOR_MARKER}`;
  const plain = await screen(styled("one[?25ltwo"));
  assert.ok(plain.includes(tokens.accent("title")) && plain.includes("https://example.org"), "Carto's own colours and links stay");
  // What pi-tui counts as text stays as text, so the line keeps its width.
  assert.equal(await screen(styled("one\x1b[2J\x1b[H\x1b]0;TITLE\x07\x1b]52;c;UEFTVEU=\x07\x1b[?25ltwo\x07\n\x9b\x1b")), plain);
});

test("text keeps its words: a manual's bold, a colour, a progress bar and a sequence that never ends", () => {
  assert.equal(plainText("done\b\n10%\b\b\b20%\b"), "done\n10%20%", "a backspace with nothing written over it takes nothing away");
  assert.equal(plainText("N\bNA\bAM\bME\bE _\bx"), "NAME x");
  assert.equal(plainText("\x1b[?25l10%\r\x1b[K20% \x1b[32mmade\x1b[0m\r\n"), "10%\n20% made\n");
  assert.equal(plainText("a \x1b]0;b\nc\x07 d"), "a 0;b\nc d", "a line behind it is not lost");
});
