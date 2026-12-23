import { keepWith } from "./tree-help.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";

import { openBrain } from "../dist/runtime/brain-store.js";
import { createTools } from "../dist/runtime/tools.js";
import { gatherStateInput, newGenerationWork } from "../dist/runtime/carto-extension.js";

async function rig() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "carto-stable-")));
  const root = join(base, "proj");
  mkdirSync(join(root, ".brain"), { recursive: true });
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "src", "b.ts"), "export const b = 2;\n");
  const brain = await openBrain(join(root, ".brain", "brain.sqlite"));
  const session = { pending: [], collapseRequested: null, generation: "gen-test", person: "OracleToes", readOnly: false };
  const tools = Object.fromEntries(createTools({ root, brain, session }).map((tool) => [tool.name, tool]));
  const api = (callId = "call") => ({ callId, now: Date.now, conversationId: "c", taskId: "t", env: new NodeExecutionEnv({ cwd: root }) });
  const text = (result) => result.output.map((part) => part.text).join("");
  const table = await brain.treeHandles(root);
  return {
    base, root, session, api, text, brain, table, tools: { ...tools, keep: keepWith(tools) },
    /** The handle of a file, as `read`, `create` or a pin gives it. */
    number: async (path) => (await table.assign([join(root, path)], "file"))[0],
    cleanup: async () => { await brain.close(); rmSync(base, { recursive: true, force: true }); },
  };
}

test("reading, editing and creating by path assign a handle and the reply mentions it", async () => {
  const r = await rig();
  try {
    const read = r.text(await r.tools.read.execute({ path: "src/b.ts" }, r.api(), {}));
    const handle = /\((F\d+)\)\s*$/.exec(read)?.[1];
    assert.ok(handle, read);
    assert.equal(await r.table.handleOfPath(join(r.root, "src", "b.ts")), handle);
    const edited = r.text(await r.tools.edit.execute({ path: "src/b.ts", edits: [{ oldText: "b = 2", newText: "b = 3" }] }, r.api(), {}));
    assert.match(edited, new RegExp(`\\(${handle}\\)\\s*$`), "edit names the same handle");
    const created = r.text(await r.tools.create.execute({ path: "src/new.ts", content: "export {};\n" }, r.api(), {}));
    const newHandle = /\((F\d+)\)\s*$/.exec(created)?.[1];
    assert.ok(newHandle && newHandle !== handle, created);
    assert.equal(await r.table.handleOfPath(join(r.root, "src", "new.ts")), newHandle);
    // A file outside the project is read without a handle (relaxed scope).
    const outside = join(r.base, "outside.txt");
    writeFileSync(outside, "outside\n");
    r.session.pathScope = "relaxed";
    assert.doesNotMatch(r.text(await r.tools.read.execute({ path: outside }, r.api(), {})), /\(F\d+\)/);
  } finally { await r.cleanup(); }
});

test("a deleted or moved file's handle errors as retired with its last path, also once a file is there again", async () => {
  const r = await rig();
  try {
    const a = await r.number("src/a.ts");
    assert.match(r.text(await r.tools.read.execute({ path: a }, r.api(), {})), /a = 1/);
    rmSync(join(r.root, "src", "a.ts"));
    await assert.rejects(r.tools.read.execute({ path: a }, r.api(), {}), (error) => /deleted or moved/.test(error.message) && error.message.includes("src/a.ts") && error.message.includes(a));
    await assert.rejects(r.tools.edit.execute({ path: a, edits: [{ oldText: "a", newText: "b" }] }, r.api(), {}), /deleted or moved/);
    writeFileSync(join(r.root, "src", "a.ts"), "export const a = 9;\n");
    assert.notEqual(await r.number("src/a.ts"), a, "a file made again gets a fresh number");
    await assert.rejects(r.tools.read.execute({ path: a }, r.api(), {}), /deleted or moved/);
  } finally { await r.cleanup(); }
});

test("scope and walls still refuse a handle that names a path outside them", async () => {
  const r = await rig();
  try {
    // A handle on the Brain's own storage (the table never hands one out, so put one there by hand).
    const wall = await r.number(".brain/brain.sqlite");
    await assert.rejects(r.tools.read.execute({ path: wall }, r.api(), {}), /\.brain/);
    await assert.rejects(r.tools.edit.execute({ path: wall, edits: [{ oldText: "a", newText: "b" }] }, r.api(), {}), /\.brain/);
    // A link inside the project to a file outside it: strict scope refuses it by handle exactly as by path.
    writeFileSync(join(r.base, "secret.txt"), "secret\n");
    symlinkSync(join(r.base, "secret.txt"), join(r.root, "link.txt"));
    const link = await r.number("link.txt");
    r.session.pathScope = "strict";
    const byPath = await r.tools.read.execute({ path: "link.txt" }, r.api(), {}).then(() => undefined, (error) => error.message);
    const byHandle = await r.tools.read.execute({ path: link }, r.api(), {}).then(() => undefined, (error) => error.message);
    assert.ok(byPath !== undefined, "strict scope refuses the link by path");
    assert.equal(byHandle, byPath, "and by handle, with the same words");
  } finally { await r.cleanup(); }
});

test("an unknown handle, a typo or one from an old session, is refused in neutral words that say to give a path", async () => {
  const r = await rig();
  try {
    await assert.rejects(r.tools.read.execute({ path: "F99" }, r.api(), {}), (error) => /unknown handle/.test(error.message) && /Give a path/.test(error.message));
    await assert.rejects(r.tools.keep("F1"), /unknown handle/);
  } finally { await r.cleanup(); }
});

test("pins by handle and by path agree, and the state names the pin by its stable handle but keys it by path", async () => {
  const r = await rig();
  try {
    const a = await r.number("src/a.ts");
    await r.tools.keep(a);
    const byHandle = (await r.brain.read()).files.map((file) => file.path);
    assert.equal(byHandle.length, 1);
    await r.tools.keep("src/a.ts");
    assert.deepEqual((await r.brain.read()).files.map((file) => file.path), byHandle, "pinning the same file by path is the same pin");
    const options = { root: r.root, brain: r.brain, session: { ...r.session, work: newGenerationWork(), toolWorkAtLastRequest: 0, toolWorkAtLastReport: 0 }, markdownPath: join(r.root, "snap.md") };
    const input = await gatherStateInput(options, []);
    const pin = input.pinned.find((entry) => entry.key === "src/a.ts");
    assert.equal(pin?.handle, a, "listed under the stable handle");
    // A pin of a file with no handle yet is named by its path, and keyed the same way.
    const other = join(r.root, "src", "b.ts");
    await r.brain.apply({ kind: "file.pin", path: other, pinned: "user" }, 1);
    const withPath = (await gatherStateInput(options, [])).pinned.find((entry) => entry.key === "src/b.ts");
    assert.equal(withPath?.handle, other);
    await r.number("src/b.ts");
    const assigned = (await gatherStateInput(options, [])).pinned.find((entry) => entry.key === "src/b.ts");
    assert.match(assigned.handle, /^F\d+$/);
    assert.equal(assigned.key, withPath.key, "a handle assignment does not change the key");
    await r.tools.keep();
    assert.deepEqual((await r.brain.read()).files.map((file) => file.path), [other]);
  } finally { await r.cleanup(); }
});

test("`keep` mints no handle for a path that is not on disk, refuses a retired handle, and a stale pin goes when it is not listed", async () => {
  const r = await rig();
  try {
    const handle = await r.number("src/a.ts");
    await r.tools.keep(handle);
    rmSync(join(r.root, "src", "a.ts"));
    await assert.rejects(r.tools.keep("src/nope.ts"), /not a file path/);
    assert.equal(await r.table.handleOfPath(join(r.root, "src", "nope.ts")), undefined, "no ghost row");
    await assert.rejects(r.tools.keep(handle), /deleted or moved/);
    assert.equal((await r.brain.read()).files.length, 1, "a refused collapse changes no pin");
    await r.tools.keep();
    assert.equal((await r.brain.read()).files.length, 0, "the stale pin is gone");
  } finally { await r.cleanup(); }
});

