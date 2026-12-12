import "./agent-reminder.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";

import { emptyBrain } from "../dist/domain/records.js";
import { openBrain } from "../dist/runtime/brain-store.js";
import { pinnedFileHandles } from "../dist/runtime/carto-extension.js";
import { createTools } from "../dist/runtime/tools.js";
import { ContextView } from "../dist/ui/context-view.js";
import { TreeView } from "../dist/ui/tree-view.js";

const plain = (text) => text.replace(/\u001b\[[0-9;]*m/g, "");

// Anchors and depths differ per call below: the scan is cached for a second per pair.
async function rig() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "carto-view-handles-")));
  const root = join(base, "proj");
  mkdirSync(join(root, ".brain"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "a");
  writeFileSync(join(root, "src", "b.ts"), "b");
  const dbPath = join(root, ".brain", "brain.sqlite");
  let brain = await openBrain(dbPath);
  const toolsOf = (b) => Object.fromEntries(createTools({ root, brain: b, session: { pending: [], tree: { anchor: root, depth: 2 }, collapseRequested: null, generation: "g", person: "OracleToes", readOnly: false } }).map((tool) => [tool.name, tool]));
  const r = {
    root, tools: toolsOf(brain), text: (result) => result.output.map((part) => part.text).join(""),
    api: () => ({ callId: "c", now: Date.now, conversationId: "c", taskId: "t", env: new NodeExecutionEnv({ cwd: root }) }),
    get brain() { return brain; },
    // A fresh view each time: what a person sees on opening the Tree view.
    browse: async (depth = 2, anchor = root) => {
      const view = new TreeView();
      await view.setDataWithHandles({ root, anchor: { anchor, depth }, brain: emptyBrain() }, await brain.treeHandles(root));
      return plain(view.render(120).join("\n"));
    },
    handleIn: (shown, name) => new RegExp(`(F\\d+|D\\d+)\\s+${name.replace(".", "\\.")}`).exec(shown)?.[1],
    reopen: async () => { await brain.close(); brain = await openBrain(dbPath); r.tools = toolsOf(brain); },
    cleanup: async () => { await brain.close(); rmSync(base, { recursive: true, force: true }); },
  };
  return r;
}

test("browsing assigns handles in display order and the agent's later tree shows the same numbers", async () => {
  const r = await rig();
  try {
    const shown = await r.browse(2);
    const a = r.handleIn(shown, "a.ts");
    const b = r.handleIn(shown, "b.ts");
    assert.equal(a, "F1", shown);
    assert.equal(b, "F2", "display order: a.ts before b.ts");
    assert.equal(r.handleIn(shown, "src/"), "D1");
    const agent = r.text(await r.tools.tree.execute({ anchor: "src", depth: 1 }, r.api(), {}));
    assert.match(agent, new RegExp(`a\\.ts\\s+\\S+\\s+${a}\\b`));
    assert.match(agent, new RegExp(`b\\.ts\\s+\\S+\\s+${b}\\b`));
  } finally { await r.cleanup(); }
});

test("after a restart the Tree view shows the table's handles at once", async () => {
  const r = await rig();
  try {
    const first = await r.browse(2);
    const a = r.handleIn(first, "a.ts");
    await r.reopen();
    const after = await r.browse(3);
    assert.equal(r.handleIn(after, "a.ts"), a);
    assert.equal(r.handleIn(after, "b.ts"), r.handleIn(first, "b.ts"));
  } finally { await r.cleanup(); }
});

test("a handle the agent's tree assigned shows in the view, and one from a second chat's store shows too", async () => {
  const r = await rig();
  const other = await openBrain(join(r.root, ".brain", "brain.sqlite"));
  try {
    await r.tools.tree.execute({ anchor: "src", depth: 1 }, r.api(), {});
    // Another chat of the project: its own connection to the same file assigns a new file's handle.
    writeFileSync(join(r.root, "src", "c.ts"), "c");
    await (await other.treeHandles(r.root)).assign([join(r.root, "src", "c.ts")], "file");
    const shown = await r.browse(2);
    assert.equal(r.handleIn(shown, "c.ts"), "F3", shown);
    assert.equal(r.handleIn(shown, "a.ts"), "F1");
  } finally { await other.close(); await r.cleanup(); }
});

test("delete then recreate shows the new handle, never the retired one", async () => {
  const r = await rig();
  try {
    const first = await r.browse(2);
    const old = r.handleIn(first, "b.ts");
    rmSync(join(r.root, "src", "b.ts"));
    const gone = await r.browse(3);
    assert.doesNotMatch(gone, /b\.ts/);
    writeFileSync(join(r.root, "src", "b.ts"), "again");
    const back = await r.browse(4);
    const fresh = r.handleIn(back, "b.ts");
    assert.ok(fresh, back);
    assert.notEqual(fresh, old);
    assert.doesNotMatch(back, new RegExp(`\\b${old}\\b`));
  } finally { await r.cleanup(); }
});

test("the Context view shows a pinned file's table handle, and not a retired one", async () => {
  const r = await rig();
  try {
    const path = join(r.root, "src", "a.ts");
    const shown = await r.browse(2);
    const handle = r.handleIn(shown, "a.ts");
    const brain = emptyBrain();
    brain.files = [{ path, pinned: "user", createdAt: 1 }];
    const handles = Object.fromEntries(await pinnedFileHandles(r.brain, r.root, brain.files));
    assert.equal(handles[path], handle);
    const view = new ContextView();
    view.setData({ brain, person: "OracleToes", systemPrompt: "p", projectionText: "", tools: [], transcriptMessages: [], toolWorkItems: [], stateBlockText: "<carto-state>\n</carto-state>", treeHandles: handles });
    view.toggleAll();
    assert.match(plain(view.render(100).join("\n")), new RegExp(`pin on collapse · ${handle}\\b`));
    // Retired: the file is gone and a browse notices; the pin no longer carries the old handle.
    rmSync(path);
    await r.browse(3);
    assert.deepEqual([...await pinnedFileHandles(r.brain, r.root, brain.files)], []);
  } finally { await r.cleanup(); }
});

const dataOf = (root, depth = 2) => ({ root, anchor: { anchor: root, depth }, brain: emptyBrain() });
const afterHandles = (view) => new Promise((done) => { view.onHandles = done; });

test("a file deleted and retired never gets a fresh number from a scan the cache still holds", async () => {
  const r = await rig();
  try {
    const table = await r.brain.treeHandles(r.root);
    const view = new TreeView();
    await view.setDataWithHandles(dataOf(r.root), table);
    rmSync(join(r.root, "src", "b.ts"));
    assert.equal((await table.resolve("F2")).state, "retired");
    // Within the scan cache's second: the scan still lists b.ts, the disk does not.
    await view.setDataWithHandles(dataOf(r.root), table);
    assert.equal(await table.handleOfPath(join(r.root, "src", "b.ts")), undefined);
    assert.equal((await table.resolve("F3")).state, "unknown", "no number was spent on the gone file");
    const agent = r.text(await r.tools.tree.execute({ anchor: ".", depth: 2 }, r.api(), {}));
    assert.equal((await table.resolve("F3")).state, "unknown", "the agent's tree is held to the same rule");
    assert.ok(agent.includes("tree:"));
  } finally { await r.cleanup(); }
});

test("a refresh that finds everything known writes nothing", async () => {
  const r = await rig();
  try {
    const real = await r.brain.treeHandles(r.root);
    const calls = { assign: 0, retire: 0 };
    const table = { ...real, assign: (...args) => { calls.assign += 1; return real.assign(...args); }, retireMissing: (...args) => { calls.retire += 1; return real.retireMissing(...args); } };
    const view = new TreeView();
    await view.setDataWithHandles(dataOf(r.root), table);
    assert.equal(calls.assign, 1);
    await view.setDataWithHandles(dataOf(r.root), table);
    assert.equal(calls.assign, 1, "nothing new, nothing written");
    assert.equal(calls.retire, 0, "nothing absent, nothing retired");
  } finally { await r.cleanup(); }
});

test("a table that cannot be read leaves the tree shown, says so once, and never rejects", async () => {
  const r = await rig();
  try {
    const real = await r.brain.treeHandles(r.root);
    const broken = { ...real, knownHandles: async () => { throw new Error("database is locked"); } };
    const view = new TreeView();
    const notices = [];
    view.onNotice = (text) => notices.push(text);
    await view.setDataWithHandles(dataOf(r.root), broken);
    await view.setDataWithHandles(dataOf(r.root, 3), broken);
    const shown = plain(view.render(120).join("\n"));
    assert.match(shown, /a\.ts/);
    assert.doesNotMatch(shown, /\bF\d+\b/);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /database is locked/);
    await view.setDataWithHandles(dataOf(r.root, 4), real);
    assert.match(plain(view.render(120).join("\n")), /\bF1\b/, "the next good refresh recovers");
  } finally { await r.cleanup(); }
});

test("the view assigns only what it shows: folded children and filtered-out rows get nothing until shown", async () => {
  const r = await rig();
  try {
    const table = await r.brain.treeHandles(r.root);
    const folded = new TreeView();
    folded.setData(dataOf(r.root));
    folded.handleInput("h"); // fold src
    await folded.setDataWithHandles(dataOf(r.root), table);
    assert.ok(await table.handleOfPath(join(r.root, "src")), "the folded directory itself is shown");
    assert.equal(await table.handleOfPath(join(r.root, "src", "a.ts")), undefined);
    assert.equal(await table.handleOfPath(join(r.root, "src", "b.ts")), undefined);
    const arrived = afterHandles(folded);
    folded.handleInput("l"); // unfold: the entries appear and are assigned
    await arrived;
    assert.equal(await table.handleOfPath(join(r.root, "src", "a.ts")), "F1");
    assert.match(plain(folded.render(120).join("\n")), /F2\s+b\.ts/);

    const r2 = await rig();
    try {
      const table2 = await r2.brain.treeHandles(r2.root);
      const filtered = new TreeView();
      filtered.setData(dataOf(r2.root));
      filtered.handleInput("/");
      filtered.handleInput("b");
      await filtered.setDataWithHandles(dataOf(r2.root), table2);
      assert.equal(await table2.handleOfPath(join(r2.root, "src", "b.ts")), "F1", "the row the filter shows is numbered first");
      assert.equal(await table2.handleOfPath(join(r2.root, "src", "a.ts")), undefined, "a filtered-out row is not assigned");
    } finally { await r2.cleanup(); }
  } finally { await r.cleanup(); }
});

test("a file another actor numbered and deleted before this view ever scanned it is retired, and recreating it gets a fresh number", async () => {
  const r = await rig();
  try {
    const table = await r.brain.treeHandles(r.root);
    const view = new TreeView();
    await view.setDataWithHandles(dataOf(r.root), table);
    // Another chat creates and numbers a file; it is deleted before this view's scan lists it.
    const ghost = join(r.root, "src", "ghost.ts");
    writeFileSync(ghost, "g");
    const [old] = await table.assign([ghost], "file");
    rmSync(ghost);
    await view.setDataWithHandles(dataOf(r.root, 3), table);
    assert.equal((await table.pathOfHandle(old)).state, "retired");
    writeFileSync(ghost, "again");
    await view.setDataWithHandles(dataOf(r.root, 4), table);
    const fresh = await table.handleOfPath(ghost);
    assert.ok(fresh);
    assert.notEqual(fresh, old);
  } finally { await r.cleanup(); }
});
