import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { emptyBrain } from "../dist/domain/records.js";
import { openBrain } from "../dist/runtime/brain-store.js";
import { TreeView } from "../dist/ui/tree-view.js";

async function openTreeHandles(db, root) {
  const store = await openBrain(db);
  const table = await store.treeHandles(root);
  return { ...table, close: () => store.close() };
}

function project() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "carto-handles-")));
  const root = join(base, "proj");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, ".brain"));
  for (const name of ["a.ts", "b.ts", "src/c.ts"]) writeFileSync(join(root, name), "x");
  return { base, root, db: join(root, ".brain", "brain.sqlite"), cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

test("assign gives handles in the order given, files and folders counted apart, and a known path keeps its handle", async () => {
  const p = project();
  const t = await openTreeHandles(p.db, p.root);
  try {
    assert.deepEqual(await t.assign([join(p.root, "b.ts"), "src", join(p.root, "a.ts"), ".", "a.ts"], ["file", "dir", "file", "dir", "file"]), ["F1", "D1", "F2", "D2", "F2"]);
    assert.deepEqual(await t.assign(["a.ts", "src/c.ts"], "file"), ["F2", "F3"]);
    assert.equal(await t.handleOfPath("src/c.ts"), "F3");
    assert.equal(await t.handleOfPath("nope.ts"), undefined);
    const found = await t.pathOfHandle("F1");
    assert.equal(found.state, "active");
    assert.equal(found.path, join(p.root, "b.ts"));
    assert.equal((await t.pathOfHandle("F99")).state, "unknown");
  } finally { await t.close(); p.cleanup(); }
});

test("a retired number is never given again, not to the same path and not after a reopen; the others keep theirs", async () => {
  const p = project();
  let t = await openTreeHandles(p.db, p.root);
  await t.assign(["a.ts", "b.ts"], "file");
  assert.equal(await t.retire("b.ts"), true);
  assert.equal(await t.retire("b.ts"), false);
  await t.close();
  t = await openTreeHandles(p.db, p.root);
  try {
    assert.equal(await t.handleOfPath("a.ts"), "F1");
    assert.equal(await t.handleOfPath("b.ts"), undefined);
    assert.deepEqual(await t.assign(["b.ts"], "file"), ["F3"]);
    const gone = await t.pathOfHandle("F2");
    assert.deepEqual([gone.state, gone.rel], ["retired", "b.ts"]);
  } finally { await t.close(); p.cleanup(); }
});

test("a move is a delete plus a new file: the new path gets a fresh number, found lazily", async () => {
  const p = project();
  const t = await openTreeHandles(p.db, p.root);
  try {
    await t.assign(["a.ts", "b.ts"], "file");
    renameSync(join(p.root, "a.ts"), join(p.root, "moved.ts"));
    assert.equal((await t.resolve("F1")).state, "retired");
    assert.equal((await t.resolve("F2")).state, "active");
    assert.deepEqual(await t.assign(["moved.ts"], "file"), ["F3"]);
    rmSync(join(p.root, "b.ts"));
    assert.deepEqual(await t.retireMissing(["b.ts", "moved.ts", "never-known.ts"]), ["F2"]);
  } finally { await t.close(); p.cleanup(); }
});

test("a path that changes kind retires the old handle and takes a fresh one", async () => {
  const p = project();
  const t = await openTreeHandles(p.db, p.root);
  try {
    await t.assign(["a.ts"], "file");
    rmSync(join(p.root, "a.ts"));
    mkdirSync(join(p.root, "a.ts"));
    assert.deepEqual(await t.retireMissing(["a.ts"]), ["F1"]);
    assert.deepEqual(await t.assign(["a.ts"], "dir"), ["D1"]);
    // Seen as the other kind before any lazy check: assign itself retires the stale handle.
    await t.assign(["b.ts"], "file");
    assert.deepEqual(await t.assign(["b.ts"], "dir"), ["D2"]);
    assert.equal((await t.pathOfHandle("F2")).state, "retired");
  } finally { await t.close(); p.cleanup(); }
});

test("a symlinked root gives one identity; paths outside the root have none", async () => {
  const p = project();
  const link = join(p.base, "link");
  symlinkSync(p.root, link, "dir");
  const t = await openTreeHandles(p.db, link);
  try {
    const [viaLink] = await t.assign([join(link, "a.ts")], "file");
    const [viaReal] = await t.assign([join(p.root, "a.ts")], "file");
    assert.equal(viaLink, viaReal);
    assert.equal(await t.handleOfPath("a.ts"), viaLink);
    await assert.rejects(t.assign([join(p.base, "elsewhere.ts")], "file"), /outside the project root/);
  } finally { await t.close(); p.cleanup(); }
});

test("concurrent assigns never hand out the same number", async () => {
  const p = project();
  const t = await openTreeHandles(p.db, p.root);
  try {
    const runs = await Promise.all([t.assign(["a.ts", "b.ts"], "file"), t.assign(["b.ts", "src/c.ts"], "file")]);
    assert.deepEqual([...new Set(runs.flat())].sort(), ["F1", "F2", "F3"]);
    assert.equal(runs[0][1], runs[1][0]);
  } finally { await t.close(); p.cleanup(); }
});

test("an empty path or the root as a file is rejected and retires nothing", async () => {
  const p = project();
  const t = await openTreeHandles(p.db, p.root);
  try {
    assert.deepEqual(await t.assign(["."], "dir"), ["D1"]);
    await assert.rejects(t.assign([""], "file"), /needs a path/);
    await assert.rejects(t.assign(["."], "file"), /root is a directory/);
    assert.equal(await t.handleOfPath("."), "D1");
  } finally { await t.close(); p.cleanup(); }
});

test("a folder found gone retires what was under it, and never a sibling that shares the name's start", async () => {
  const p = project();
  mkdirSync(join(p.root, "srcx"));
  writeFileSync(join(p.root, "srcx", "d.ts"), "x");
  const t = await openTreeHandles(p.db, p.root);
  try {
    const [src] = await t.assign(["src", "srcx"], "dir");
    const [c, d, a] = await t.assign(["src/c.ts", "srcx/d.ts", "a.ts"], "file");
    rmSync(join(p.root, "src"), { recursive: true });
    assert.equal((await t.resolve(src)).state, "retired");
    assert.equal((await t.pathOfHandle(c)).state, "retired");
    assert.equal((await t.pathOfHandle(d)).state, "active");
    assert.equal((await t.pathOfHandle(a)).state, "active");
    // A directory replaced by a file retires what was under it too.
    const [inner] = await t.assign(["srcx/d.ts"], "file");
    await t.assign(["srcx"], "file");
    assert.equal((await t.pathOfHandle(inner)).state, "retired");
    assert.notEqual((await t.assign(["src/c.ts"], "file"))[0], c, "a recreated path gets a fresh number");
  } finally { await t.close(); p.cleanup(); }
});

// ── The Tree view, which shows these handles and gives none ─────────────────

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
