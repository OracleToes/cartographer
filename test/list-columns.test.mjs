// Lists read down a column. The break this names: a handle that outgrows the
// column (`C1018` beside `C2`), which shifts the text of its own row only.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyBrain } from "../dist/domain/records.js";
import { AtlasView } from "../dist/ui/atlas-view.js";
import { ContextView } from "../dist/ui/context-view.js";
import { JobsView } from "../dist/ui/jobs-view.js";
import { LedgerView } from "../dist/ui/ledger-view.js";
import { ModelPicker } from "../dist/ui/model-picker.js";
import { SkillsView } from "../dist/ui/skills-view.js";
import { TreeView } from "../dist/ui/tree-view.js";
import { visibleWidth } from "../dist/ui/tokens.js";

const plain = (line) => line.replace(/\x1b\[[0-9;]*m/g, "");
/** Each row that has `what`, as the column it starts at (or ends at). */
const columnsOf = (rows, what, end = false) =>
  rows.map((row) => what.exec(plain(row))).filter((match) => match !== null).map((match) => match.index + (end ? match[0].length : 0));
const oneColumn = (rows, what, count, name, end = false) => {
  const found = columnsOf(rows, what, end);
  assert.equal(found.length, count, `${name}: every row is found`);
  assert.equal(new Set(found).size, 1, `${name}: one column, not ${found.join(", ")}`);
};
const exact = (rows, width) => { for (const row of rows) assert.equal(visibleWidth(row), width); };

test("Atlas and Ledger titles start in one column whatever the handles' lengths", () => {
  const brain = emptyBrain();
  const kinds = ["goal", "progress", "note"];
  for (const [index, handle] of ["5", "64", "1162"].entries()) {
    brain.atlas.push({ id: `a${index}`, title: `Title ${index}`, text: "text", links: ["a0", "a1", "a2"], attachments: [], createdAt: 1, updatedAt: 1 });
    brain.ledger.push({ id: `l${index}`, kind: kinds[index], text: `Title ${index}`, status: "open", answer: null, createdAt: 1, updatedAt: 1 });
    brain.handles.entries.push({ kind: "atlas", id: `a${index}`, handle: `A${handle}`, timestamp: 1 }, { kind: "ledger", id: `l${index}`, handle: `L${handle}`, timestamp: 1 });
  }
  const atlas = new AtlasView();
  atlas.setData(brain, []);
  const ledger = new LedgerView();
  ledger.setData(brain);
  for (const width of [30, 60]) {
    oneColumn(atlas.listPane.render(width), /Title \d/, 3, "atlas");
    exact(atlas.listPane.render(width), width);
    oneColumn(atlas.detailPane.render(width), /Title \d/, 3, "atlas links");
    oneColumn(ledger.listPane.render(width), /●/, 3, "ledger status");
    oneColumn(ledger.listPane.render(width), /Title \d/, 3, "ledger");
    exact(ledger.listPane.render(width), width);
  }
});

test("the Context list keeps handles, names, previews and costs in columns", () => {
  const view = new ContextView();
  const brain = emptyBrain();
  const message = (id, handle, text) => ({ id, entry: id, role: "user", text, handle });
  view.setData({
    brain, systemPrompt: "", tools: [], stateBlockText: "", projectionText: "",
    toolWorkItems: [{ id: "4-0", entry: 4, order: 0, kind: "toolCall", name: "read", args: "word ".repeat(90) }],
    transcriptMessages: [message(1, "C7", "word ".repeat(40)), message(2, "C711", "word ".repeat(400)), message(3, "C1018", "word ".repeat(4000))],
  });
  for (const draw of [() => view.listPane.render(60), () => view.render(100)]) {
    const rows = draw().filter((row) => /\b[CX]\d+ /.test(plain(row)));
    oneColumn(rows, /\b(you|read)\b/, 4, "name");
    oneColumn(rows, /…/, 4, "end of the preview");
    oneColumn(rows, / tok/, 4, "cost");
  }
  view.listPane.render(60);
  view.handleInput("]");
  oneColumn(view.detailPane.render(60).filter((row) => /\b[CX]\d+ /.test(plain(row))), / tok/, 4, "largest entries");
});

test("a skill's on or off, a job's label and a model's window stand in columns", () => {
  const skills = new SkillsView();
  const names = ["ls", "short-comments", "a-very-long-skill-name-that-does-not-fit"];
  skills.setData({ skills: names.map((name) => ({ name, description: "", path: "", body: "", group: "" })), enabled: ["ls"], roots: [] });
  for (const width of [30, 80]) {
    oneColumn(skills.listPane.render(width), / (on|off) *$/, 3, "skills");
    exact(skills.listPane.render(width), width);
  }

  const jobs = new JobsView();
  const job = (handle, more) => ({ handle, label: `label ${handle}`, command: "x", pid: 1, status: "running", exitCode: null, exitSignal: null, startedAt: 1, exitedAt: undefined, unreadLines: 0, lines: [], pendingPartial: "", leftovers: 0, ...more });
  jobs.setData([job("J2"), job("J10", { unreadLines: 128 }), job("J103", { status: "exited", exitCode: 0 })]);
  oneColumn(jobs.listPane.render(40), /label/, 3, "job label");
  oneColumn(jobs.listPane.render(40), /[●○]/, 3, "job state");
  exact(jobs.listPane.render(40), 40);

  const picker = new ModelPicker({
    activeLabel: "a/one",
    models: [
      { provider: "a", modelId: "one", contextWindow: 8_192, active: true },
      { provider: "llama-swap", modelId: "two", contextWindow: 131_072, active: false },
    ],
  });
  oneColumn(picker.render(90).slice(4), /· +[\d,]+/, 2, "model window", true);
});

test("tree names start in one column, and an entry without a handle keeps its space", async () => {
  const root = mkdtempSync(join(tmpdir(), "carto-columns-"));
  try {
    for (const name of ["a-name", "b-name", "c-name"]) writeFileSync(join(root, name), "x");
    const known = { "a-name": "F9", "b-name": "F1234" };
    const table = {
      knownHandles: async (paths) => paths.map((path) => known[path.slice(root.length + 1)]),
      assign: async (paths) => paths.map(() => undefined),
      activeChildren: async () => [],
    };
    const view = new TreeView();
    await view.setDataWithHandles({ root, anchor: { anchor: root, depth: 1 }, brain: emptyBrain() }, table);
    oneColumn(view.listPane.render(60), /[abc]-name/, 3, "tree");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
