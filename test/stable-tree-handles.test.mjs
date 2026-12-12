import "./agent-reminder.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";

import { openBrain } from "../dist/runtime/brain-store.js";
import { createTools } from "../dist/runtime/tools.js";
import { gatherStateInput, newGenerationWork } from "../dist/runtime/carto-extension.js";

// Each tree call below uses its own (anchor, depth) pair: the scan is cached for a second per pair, and a test that changes the disk must not meet a cached scan.
async function rig(extra = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "carto-stable-")));
  const root = join(base, "proj");
  mkdirSync(join(root, ".brain"), { recursive: true });
  mkdirSync(join(root, "src", "one", "two"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "src", "b.ts"), "export const b = 2;\n");
  writeFileSync(join(root, "src", "one", "two", "deep.ts"), "export const deep = 3;\n");
  const dbPath = join(root, ".brain", "brain.sqlite");
  let brain = await openBrain(dbPath);
  const session = { pending: [], tree: { anchor: root, depth: 2 }, collapseRequested: null, generation: "gen-test", person: "OracleToes", readOnly: false, ...extra };
  const make = () => Object.fromEntries(createTools({ root, brain, session }).map((tool) => [tool.name, tool]));
  const api = (callId = "call") => ({ callId, now: Date.now, conversationId: "c", taskId: "t", env: new NodeExecutionEnv({ cwd: root }) });
  const text = (result) => result.output.map((part) => part.text).join("");
  const rig = {
    base, root, session, api, text, tools: make(), dbPath,
    get brain() { return brain; },
    table: () => brain.treeHandles(root),
    handleIn: (shown, name) => new RegExp(`${name.replace(".", "\\.")}\\S*\\s+\\S+\\s+(F\\d+)\\b`).exec(shown)?.[1],
    reopen: async () => { await brain.close(); brain = await openBrain(dbPath); rig.tools = make(); },
    cleanup: async () => { await brain.close(); rmSync(base, { recursive: true, force: true }); },
  };
  return rig;
}

test("a file keeps its handle across trees of different depth, anchor and page, and across a reopen", async () => {
  const r = await rig();
  try {
    const first = r.text(await r.tools.tree.execute({ anchor: "src", depth: 1 }, r.api(), {}));
    const a = r.handleIn(first, "a.ts");
    assert.ok(a, first);
    const deeper = r.text(await r.tools.tree.execute({ anchor: ".", depth: 4 }, r.api(), {}));
    assert.equal(r.handleIn(deeper, "a.ts"), a, "different anchor and depth, same handle");
    r.session.tree = { ...r.session.tree, limit: 1 };
    const paged = r.text(await r.tools.tree.execute({ anchor: "src", depth: 2, offset: 2 }, r.api(), {}));
    const onPage = r.handleIn(paged, "a.ts") ?? r.handleIn(paged, "b.ts");
    assert.ok(onPage, paged);
    r.session.tree = { ...r.session.tree, limit: undefined };
    await r.reopen();
    const again = r.text(await r.tools.tree.execute({ anchor: "src", depth: 3 }, r.api(), {}));
    assert.equal(r.handleIn(again, "a.ts"), a, "same handle after a reopen");
  } finally { await r.cleanup(); }
});

test("a file below the depth has no handle until a deeper tree shows it", async () => {
  const r = await rig();
  try {
    const shallow = r.text(await r.tools.tree.execute({ depth: 2 }, r.api(), {}));
    assert.doesNotMatch(shallow, /deep\.ts/);
    const table = await r.table();
    assert.equal(await table.handleOfPath(join(r.root, "src", "one", "two", "deep.ts")), undefined);
    const deep = r.text(await r.tools.tree.execute({ depth: 4 }, r.api(), {}));
    const handle = r.handleIn(deep, "deep.ts");
    assert.ok(handle, deep);
    assert.match(r.text(await r.tools.read.execute({ path: handle }, r.api(), {})), /deep = 3/);
  } finally { await r.cleanup(); }
});

test("handles from a tree call resolve in the same round", async () => {
  const r = await rig();
  try {
    const shown = r.text(await r.tools.tree.execute({ anchor: "src", depth: 1 }, r.api("round"), {}));
    const handle = r.handleIn(shown, "b.ts");
    // Same call id, no round boundary in between.
    assert.match(r.text(await r.tools.read.execute({ path: handle.toLowerCase() }, r.api("round"), {})), /b = 2/);
    const dir = /one\/\s+\S+\s+(D\d+)/.exec(shown)[1];
    assert.match(r.text(await r.tools.tree.execute({ handle: dir, depth: 1 }, r.api("round"), {})), /^tree: src\/one \(depth 1\)/);
  } finally { await r.cleanup(); }
});

test("reading, editing and creating by path assign a handle and the reply mentions it", async () => {
  const r = await rig();
  try {
    const read = r.text(await r.tools.read.execute({ path: "src/b.ts" }, r.api(), {}));
    const handle = /\((F\d+)\)\s*$/.exec(read)?.[1];
    assert.ok(handle, read);
    assert.equal(await (await r.table()).handleOfPath(join(r.root, "src", "b.ts")), handle);
    const edited = r.text(await r.tools.edit.execute({ path: "src/b.ts", edits: [{ oldText: "b = 2", newText: "b = 3" }] }, r.api(), {}));
    assert.match(edited, new RegExp(`\\(${handle}\\)\\s*$`), "edit names the same handle");
    const created = r.text(await r.tools.create.execute({ path: "src/new.ts", content: "export {};\n" }, r.api(), {}));
    const newHandle = /\((F\d+)\)\s*$/.exec(created)?.[1];
    assert.ok(newHandle && newHandle !== handle, created);
    // The tree later shows the same handles.
    const shown = r.text(await r.tools.tree.execute({ anchor: "src", depth: 1 }, r.api(), {}));
    assert.equal(r.handleIn(shown, "b.ts"), handle);
    assert.equal(r.handleIn(shown, "new.ts"), newHandle);
    // A file outside the project is read without a handle (relaxed scope).
    const outside = join(r.base, "outside.txt");
    writeFileSync(outside, "outside\n");
    r.session.pathScope = "relaxed";
    assert.doesNotMatch(r.text(await r.tools.read.execute({ path: outside }, r.api(), {})), /\(F\d+\)/);
  } finally { await r.cleanup(); }
});

test("a deleted file's handle errors as retired with its last path, and its number is never reused", async () => {
  const r = await rig();
  try {
    const shown = r.text(await r.tools.tree.execute({ anchor: "src", depth: 1 }, r.api(), {}));
    const a = r.handleIn(shown, "a.ts");
    rmSync(join(r.root, "src", "a.ts"));
    await assert.rejects(r.tools.read.execute({ path: a }, r.api(), {}), (error) => /deleted or moved/.test(error.message) && error.message.includes("src/a.ts") && error.message.includes(a));
    await assert.rejects(r.tools.edit.execute({ path: a, edits: [{ oldText: "a", newText: "b" }] }, r.api(), {}), /deleted or moved/);
    await assert.rejects(r.tools.pin.execute({ action: "pin", handle: a }, r.api(), {}), /deleted or moved/);
    writeFileSync(join(r.root, "src", "a.ts"), "export const a = 9;\n");
    const recreated = r.text(await r.tools.tree.execute({ anchor: "src", depth: 2 }, r.api(), {}));
    const fresh = r.handleIn(recreated, "a.ts");
    assert.notEqual(fresh, a, "a file made again gets a fresh number");
    await assert.rejects(r.tools.read.execute({ path: a }, r.api(), {}), /deleted or moved/);
    // A deleted file the next tree no longer lists is retired by the tree itself.
    const b = r.handleIn(recreated, "b.ts");
    rmSync(join(r.root, "src", "b.ts"));
    await r.tools.tree.execute({ anchor: "src", depth: 3 }, r.api(), {});
    assert.equal((await (await r.table()).pathOfHandle(b)).state, "retired");
  } finally { await r.cleanup(); }
});

test("a deleted file is not retired when the scan did not cover its directory", async () => {
  const r = await rig();
  try {
    const deep = r.handleIn(r.text(await r.tools.tree.execute({ depth: 4 }, r.api(), {})), "deep.ts");
    // A depth-1 tree lists only the root; src/one/two is below it.
    await r.tools.tree.execute({ depth: 1 }, r.api(), {});
    // Paging past it: a page that leaves out src's children does not say they are gone.
    r.session.tree = { ...r.session.tree, limit: 1 };
    await r.tools.tree.execute({ depth: 3, offset: 0 }, r.api(), {});
    assert.equal((await (await r.table()).pathOfHandle(deep)).state, "active");
    assert.match(r.text(await r.tools.read.execute({ path: deep }, r.api(), {})), /deep = 3/);
  } finally { await r.cleanup(); }
});

test("a moved file gets a new handle and the old one is retired", async () => {
  const r = await rig();
  try {
    const before = r.handleIn(r.text(await r.tools.tree.execute({ anchor: "src", depth: 1 }, r.api(), {})), "a.ts");
    renameSync(join(r.root, "src", "a.ts"), join(r.root, "src", "moved.ts"));
    const after = r.text(await r.tools.tree.execute({ anchor: "src", depth: 2 }, r.api(), {}));
    const moved = r.handleIn(after, "moved.ts");
    assert.ok(moved && moved !== before, after);
    await assert.rejects(r.tools.read.execute({ path: before }, r.api(), {}), /deleted or moved/);
    assert.match(r.text(await r.tools.read.execute({ path: moved }, r.api(), {})), /a = 1/);
  } finally { await r.cleanup(); }
});

test("scope and walls still refuse a handle that names a path outside them", async () => {
  const r = await rig();
  try {
    const table = await r.table();
    // A handle on the Brain's own storage (the table never hands one out, so put one there by hand).
    const [wall] = await table.assign([join(r.root, ".brain", "brain.sqlite")], "file");
    await assert.rejects(r.tools.read.execute({ path: wall }, r.api(), {}), /\.brain/);
    await assert.rejects(r.tools.edit.execute({ path: wall, edits: [{ oldText: "a", newText: "b" }] }, r.api(), {}), /\.brain/);
    // A link inside the project to a file outside it: strict scope refuses it by handle exactly as by path.
    writeFileSync(join(r.base, "secret.txt"), "secret\n");
    symlinkSync(join(r.base, "secret.txt"), join(r.root, "link.txt"));
    const shown = r.text(await r.tools.tree.execute({ depth: 1 }, r.api(), {}));
    const link = r.handleIn(shown, "link.txt");
    assert.ok(link, shown);
    r.session.pathScope = "strict";
    const byPath = await r.tools.read.execute({ path: "link.txt" }, r.api(), {}).then(() => undefined, (error) => error.message);
    const byHandle = await r.tools.read.execute({ path: link }, r.api(), {}).then(() => undefined, (error) => error.message);
    assert.ok(byPath !== undefined, "strict scope refuses the link by path");
    assert.equal(byHandle, byPath, "and by handle, with the same words");
  } finally { await r.cleanup(); }
});

test("handles from an old session's results do not resolve, name a path to use, and do not crash", async () => {
  const r = await rig();
  try {
    // An old stored result carried its map in details; nothing reads it now.
    const old = { role: "toolResult", toolCallId: "old", toolName: "tree", content: [{ type: "text", text: "tree: .\n  a.ts  1B  F1" }], details: { cartoTree: [[join(r.root, "src", "a.ts"), "F1"]] } };
    assert.ok(old.details.cartoTree);
    await assert.rejects(r.tools.read.execute({ path: "F1" }, r.api(), {}), (error) => /unknown handle/.test(error.message) && /Give a path/.test(error.message));
    await assert.rejects(r.tools.tree.execute({ handle: "D1" }, r.api(), {}), /unknown handle/);
    await assert.rejects(r.tools.pin.execute({ action: "pin", handle: "F1" }, r.api(), {}), /unknown handle/);
    assert.match(r.text(await r.tools.read.execute({ path: "src/a.ts" }, r.api(), {})), /a = 1/, "a path works");
  } finally { await r.cleanup(); }
});

test("pins by handle and by path agree, and the state names the pin by its stable handle but keys it by path", async () => {
  const r = await rig();
  try {
    const shown = r.text(await r.tools.tree.execute({ anchor: "src", depth: 1 }, r.api(), {}));
    const a = r.handleIn(shown, "a.ts");
    await r.tools.pin.execute({ action: "pin", handle: a }, r.api(), {});
    const byHandle = (await r.brain.read()).files.map((file) => file.path);
    assert.equal(byHandle.length, 1);
    await r.tools.pin.execute({ action: "pin", handle: "src/a.ts" }, r.api(), {});
    assert.deepEqual((await r.brain.read()).files.map((file) => file.path), byHandle, "pinning the same file by path is the same pin");
    const options = { root: r.root, brain: r.brain, session: { ...r.session, work: newGenerationWork(), toolWorkAtLastRequest: 0, toolWorkAtLastReport: 0 }, markdownPath: join(r.root, "snap.md") };
    const input = await gatherStateInput(options, []);
    const pin = input.pinned.find((entry) => entry.key === "src/a.ts");
    assert.equal(pin?.handle, a, "listed under the stable handle");
    // A pin of a file with no handle yet is named by its path, and keyed the same way.
    const deep = join(r.root, "src", "one", "two", "deep.ts");
    await r.brain.apply({ kind: "file.pin", path: deep, pinned: "user" }, 1);
    const withPath = (await gatherStateInput(options, [])).pinned.find((entry) => entry.key === "src/one/two/deep.ts");
    assert.equal(withPath?.handle, deep);
    await (await r.table()).assign([deep], "file");
    const assigned = (await gatherStateInput(options, [])).pinned.find((entry) => entry.key === "src/one/two/deep.ts");
    assert.match(assigned.handle, /^F\d+$/);
    assert.equal(assigned.key, withPath.key, "a handle assignment does not change the key");
    await r.tools.pin.execute({ action: "unpin", handle: a }, r.api(), {});
    assert.deepEqual((await r.brain.read()).files.map((file) => file.path), [deep]);
  } finally { await r.cleanup(); }
});

test("a deleted directory retires everything under it, and a recreated tree gets fresh numbers", async () => {
  const r = await rig();
  try {
    mkdirSync(join(r.root, "srcx"));
    writeFileSync(join(r.root, "srcx", "f.ts"), "x");
    const all = r.text(await r.tools.tree.execute({ depth: 4 }, r.api(), {}));
    const [deepDir, deepFile, sibling] = [/two\/\s+\S+\s+(D\d+)/.exec(all)[1], r.handleIn(all, "deep.ts"), r.handleIn(all, "f.ts")];
    rmSync(join(r.root, "src"), { recursive: true });
    // A shallow tree lists only the root: it retires the directory, and what was inside goes with it.
    await r.tools.tree.execute({ depth: 1 }, r.api(), {});
    const table = await r.table();
    assert.equal((await table.pathOfHandle(deepDir)).state, "retired");
    assert.equal((await table.pathOfHandle(deepFile)).state, "retired");
    assert.equal((await table.pathOfHandle(sibling)).state, "active", "srcx is not under src");
    mkdirSync(join(r.root, "src", "one", "two"), { recursive: true });
    writeFileSync(join(r.root, "src", "one", "two", "deep.ts"), "export const deep = 4;\n");
    const again = r.text(await r.tools.tree.execute({ depth: 5 }, r.api(), {}));
    assert.notEqual(r.handleIn(again, "deep.ts"), deepFile, "the recreated file has a fresh number");
    assert.notEqual(/two\/\s+\S+\s+(D\d+)/.exec(again)[1], deepDir);
    // The lazy check on a deleted directory's handle does the same.
    const dir = /one\/\s+\S+\s+(D\d+)/.exec(again)[1];
    const child = r.handleIn(again, "deep.ts");
    rmSync(join(r.root, "src"), { recursive: true });
    await assert.rejects(r.tools.tree.execute({ handle: dir }, r.api(), {}), /deleted or moved/);
    assert.equal((await table.pathOfHandle(child)).state, "retired");
  } finally { await r.cleanup(); }
});

test("pin and unpin by path name no handle for a path that is not on disk; a stale pin unpins by its retired handle", async () => {
  const r = await rig();
  try {
    const a = join(r.root, "src", "a.ts");
    const shown = r.text(await r.tools.tree.execute({ anchor: "src", depth: 1 }, r.api(), {}));
    const handle = r.handleIn(shown, "a.ts");
    await r.tools.pin.execute({ action: "pin", handle }, r.api(), {});
    rmSync(a);
    const reply = r.text(await r.tools.pin.execute({ action: "unpin", handle: "src/a.ts" }, r.api(), {}));
    assert.doesNotMatch(reply, /\(F\d+\)/, "no handle is minted for a missing path");
    assert.equal((await r.brain.read()).files.length, 0, "and unpinning it still works");
    const table = await r.table();
    assert.equal(await table.handleOfPath(join(r.root, "src", "nope.ts")), undefined);
    await r.tools.pin.execute({ action: "unpin", handle: "src/nope.ts" }, r.api(), {}).catch(() => undefined);
    assert.equal(await table.handleOfPath(join(r.root, "src", "nope.ts")), undefined, "no ghost row");
    // A stale pin, its file gone: the handle the person saw still unpins it, though it no longer pins.
    writeFileSync(a, "export const a = 1;\n");
    const [second] = await table.assign([a], "file");
    await r.brain.apply({ kind: "file.pin", path: a, pinned: "agent" }, 1);
    rmSync(a);
    await table.resolve(second);
    assert.equal((await table.pathOfHandle(second)).state, "retired");
    await assert.rejects(r.tools.pin.execute({ action: "pin", handle: second }, r.api(), {}), /deleted or moved/);
    assert.match(r.text(await r.tools.pin.execute({ action: "unpin", handle: second }, r.api(), {})), /is unpinned/);
    assert.equal((await r.brain.read()).files.length, 0);
  } finally { await r.cleanup(); }
});

test("an unknown handle's error is neutral: a typo and an old-session handle land in the same words", async () => {
  const r = await rig();
  try {
    await assert.rejects(r.tools.read.execute({ path: "F99" }, r.api(), {}), (error) => /unknown handle/.test(error.message) && !/before this project/.test(error.message) && /Give a path/.test(error.message));
  } finally { await r.cleanup(); }
});
