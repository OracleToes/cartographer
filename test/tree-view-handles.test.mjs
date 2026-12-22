import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { emptyBrain } from "../dist/domain/records.js";
import { openBrain } from "../dist/runtime/brain-store.js";
import { pinnedFileHandles } from "../dist/runtime/carto-extension.js";
import { ContextView } from "../dist/ui/context-view.js";
import { TreeView } from "../dist/ui/tree-view.js";

const plain = (text) => text.replace(/\u001b\[[0-9;]*m/g, "");

async function rig() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "carto-view-handles-")));
  const root = join(base, "proj");
  mkdirSync(join(root, ".brain"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "a");
  writeFileSync(join(root, "src", "b.ts"), "b");
  const dbPath = join(root, ".brain", "brain.sqlite");
  let brain = await openBrain(dbPath);
  const src = (name) => join(root, "src", name);
  const r = {
    root, src,
    /** Number these files, as the agent's file tools do. */
    use: async (...names) => (await brain.treeHandles(root)).assign(names.map(src), "file"),
    get brain() { return brain; },
    // A fresh view each time: what a person sees on opening the Tree view.
    browse: async () => {
      const view = new TreeView();
      await view.refresh({ root, brain: emptyBrain() }, await brain.treeHandles(root));
      return plain(view.render(120).join("\n"));
    },
    handleIn: (shown, name) => new RegExp(`(F\\d+|D\\d+)\\s+${name.replace(".", "\\.")}`).exec(shown)?.[1],
    reopen: async () => { await brain.close(); brain = await openBrain(dbPath); },
    cleanup: async () => { await brain.close(); rmSync(base, { recursive: true, force: true }); },
  };
  return r;
}

test("the Tree shows the number a file has, whoever gave it: the agent, another chat, or a run before this one", async () => {
  const r = await rig();
  const other = await openBrain(join(r.root, ".brain", "brain.sqlite"));
  try {
    await r.use("a.ts");
    writeFileSync(r.src("c.ts"), "c");
    await (await other.treeHandles(r.root)).assign([r.src("c.ts")], "file");
    for (const when of ["now", "after a restart"]) {
      const shown = await r.browse();
      assert.deepEqual(["a.ts", "b.ts", "c.ts"].map((name) => r.handleIn(shown, name)), ["F1", undefined, "F2"], when);
      if (when === "now") await r.reopen();
    }
  } finally { await other.close(); await r.cleanup(); }
});

test("a file that goes and comes back has a new number, never the retired one", async () => {
  const r = await rig();
  try {
    const [old] = await r.use("b.ts");
    rmSync(r.src("b.ts"));
    assert.doesNotMatch(await r.browse(), /b\.ts/);
    writeFileSync(r.src("b.ts"), "again");
    assert.equal(r.handleIn(await r.browse(), "b.ts"), undefined, "the browse retired the old one and gave none");
    const [fresh] = await r.use("b.ts");
    assert.notEqual(fresh, old);
    assert.equal(r.handleIn(await r.browse(), "b.ts"), fresh);
  } finally { await r.cleanup(); }
});

test("the Context view shows a pinned file's table handle, and not a retired one", async () => {
  const r = await rig();
  try {
    const path = join(r.root, "src", "a.ts");
    const [handle] = await r.use("a.ts");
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
    await r.browse();
    assert.deepEqual([...await pinnedFileHandles(r.brain, r.root, brain.files)], []);
  } finally { await r.cleanup(); }
});

test("a refresh writes nothing while nothing is gone, not even for a numbered file that git ignores", async () => {
  const r = await rig();
  try {
    writeFileSync(r.src("ignored.log"), "x");
    writeFileSync(join(r.root, ".gitignore"), "*.log\n");
    await r.use("a.ts", "ignored.log");
    const real = await r.brain.treeHandles(r.root);
    const refuse = async () => { throw new Error("the Tree gives no number"); };
    const view = new TreeView();
    const notices = [];
    view.onNotice = (text) => notices.push(text);
    await view.refresh({ root: r.root, brain: emptyBrain() }, { ...real, assign: refuse, retire: refuse });
    assert.deepEqual(notices, []);
    assert.equal(await real.handleOfPath(r.src("ignored.log")), "F2");
  } finally { await r.cleanup(); }
});

test("a table that cannot be read leaves the tree shown, says so once, and never rejects", async () => {
  const r = await rig();
  try {
    const real = await r.brain.treeHandles(r.root);
    await r.use("a.ts");
    const data = { root: r.root, brain: emptyBrain() };
    const broken = { ...real, knownHandles: async () => { throw new Error("database is locked"); } };
    const view = new TreeView();
    const notices = [];
    view.onNotice = (text) => notices.push(text);
    await view.refresh(data, broken);
    await view.refresh(data, broken);
    const shown = plain(view.render(120).join("\n"));
    assert.match(shown, /a\.ts/);
    assert.doesNotMatch(shown, /\bF\d+\b/);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /database is locked/);
    await view.refresh(data, real);
    assert.match(plain(view.render(120).join("\n")), /\bF1\b/, "the next good refresh recovers");
  } finally { await r.cleanup(); }
});
