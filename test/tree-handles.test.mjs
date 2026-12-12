import "./agent-reminder.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { openBrain } from "../dist/runtime/brain-store.js";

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

test("assign gives handles in the order given, and a known path keeps its handle", async () => {
  const p = project();
  const t = await openTreeHandles(p.db, p.root);
  try {
    assert.deepEqual(await t.assign([join(p.root, "b.ts"), join(p.root, "a.ts"), join(p.root, "a.ts")], "file"), ["F1", "F2", "F2"]);
    assert.deepEqual(await t.assign(["a.ts", "src/c.ts"], "file"), ["F2", "F3"]);
    assert.equal(await t.handleOfPath("src/c.ts"), "F3");
    assert.equal(await t.handleOfPath("nope.ts"), undefined);
    const found = await t.pathOfHandle("F1");
    assert.equal(found.state, "active");
    assert.equal(found.path, join(p.root, "b.ts"));
    assert.equal((await t.pathOfHandle("F99")).state, "unknown");
  } finally { await t.close(); p.cleanup(); }
});

test("F and D counters are independent", async () => {
  const p = project();
  const t = await openTreeHandles(p.db, p.root);
  try {
    assert.deepEqual(await t.assign(["a.ts", "src", "b.ts", "."], ["file", "dir", "file", "dir"]), ["F1", "D1", "F2", "D2"]);
  } finally { await t.close(); p.cleanup(); }
});

test("handles are stable across reopen, and the counter continues", async () => {
  const p = project();
  let t = await openTreeHandles(p.db, p.root);
  await t.assign(["a.ts", "b.ts"], "file");
  await t.retire("a.ts");
  await t.close();
  t = await openTreeHandles(p.db, p.root);
  try {
    assert.equal(await t.handleOfPath("b.ts"), "F2");
    assert.equal((await t.pathOfHandle("F1")).state, "retired");
    assert.deepEqual(await t.assign(["src/c.ts"], "file"), ["F3"]);
  } finally { await t.close(); p.cleanup(); }
});

test("retire reports retired, never reuses the number, and a recreated path gets a new one", async () => {
  const p = project();
  const t = await openTreeHandles(p.db, p.root);
  try {
    await t.assign(["a.ts"], "file");
    assert.equal(await t.retire("a.ts"), true);
    assert.equal(await t.retire("a.ts"), false);
    assert.equal(await t.handleOfPath("a.ts"), undefined);
    const gone = await t.pathOfHandle("F1");
    assert.equal(gone.state, "retired");
    assert.equal(gone.rel, "a.ts");
    assert.deepEqual(await t.assign(["a.ts"], "file"), ["F2"]);
    assert.equal((await t.pathOfHandle("F1")).state, "retired");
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

test("retiring a directory retires what is under it by path prefix, and never a sibling that shares the name's start", async () => {
  const p = project();
  mkdirSync(join(p.root, "srcx"));
  writeFileSync(join(p.root, "srcx", "d.ts"), "x");
  const t = await openTreeHandles(p.db, p.root);
  try {
    await t.assign(["src", "srcx"], "dir");
    const [c, d, a] = await t.assign(["src/c.ts", "srcx/d.ts", "a.ts"], "file");
    assert.ok((await t.retire("src")));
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
