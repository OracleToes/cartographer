import "./agent-reminder.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createModels } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";

import { openBrain } from "../dist/runtime/brain-store.js";
import { clearScratch, prepareScratch } from "../dist/runtime/paths.js";
import { walk } from "../dist/runtime/scratch.js";
import { closeLiveSession, openLiveSession } from "../dist/runtime/live-session.js";

const tempRoot = () => mkdtempSync(join(tmpdir(), "carto-scratch-"));
const cartoDir = (root) => join(root, ".scratch", "carto");

// The break these tests catch: preparation or the walker touches something it
// should not (the project's own files, a symlink target, a skipped name), or a
// failure throws instead of going off / being recorded.

test("prepareScratch creates the fixed folder and never touches anything else", () => {
  const root = tempRoot();
  try {
    // Fresh root: folder and ignore file made, project's own .gitignore untouched.
    writeFileSync(join(root, ".gitignore"), "node_modules\n");
    const decision = prepareScratch(root);
    assert.equal(decision.on, true);
    assert.equal(decision.scratchDir, cartoDir(root));
    assert.equal(readFileSync(join(cartoDir(root), ".gitignore"), "utf8"), "*\n");
    assert.equal(readFileSync(join(root, ".gitignore"), "utf8"), "node_modules\n");

    // A pre-existing real .scratch is the project's; its children survive.
    mkdirSync(join(root, ".scratch"), { recursive: true });
    writeFileSync(join(root, ".scratch", "own.txt"), "mine");
    const again = prepareScratch(root);
    assert.equal(again.on, true);
    assert.equal(readFileSync(join(root, ".scratch", "own.txt"), "utf8"), "mine");

    // A .gitignore the agent removed is recreated with the rule again.
    rmSync(join(cartoDir(root), ".gitignore"));
    assert.equal(prepareScratch(root).on, true);
    assert.equal(readFileSync(join(cartoDir(root), ".gitignore"), "utf8"), "*\n");

    // Git: a prepared scratch folder shows nothing new in status, and a
    // project's own tracked .scratch content is unchanged.
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["add", "-A"], { cwd: root });
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "own"], { cwd: root });
    writeFileSync(join(cartoDir(root), "probe.txt"), "probe");
    const status = execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
    assert.equal(status, "", "scratch contents stay invisible to git");
    assert.equal(readFileSync(join(root, ".scratch", "own.txt"), "utf8"), "mine");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("prepareScratch goes off, touching nothing, when a level is a symlink or a file", () => {
  // .scratch a symlink: off, the target keeps its contents untouched.
  const root = tempRoot(), target = tempRoot();
  try {
    writeFileSync(join(target, "keep"), "safe");
    symlinkSync(target, join(root, ".scratch"));
    const decision = prepareScratch(root);
    assert.equal(decision.on, false);
    assert.match(decision.reason, /real directory/);
    assert.equal(readFileSync(join(target, "keep"), "utf8"), "safe");
    assert.equal(existsSync(join(target, "carto")), false, "a symlinked .scratch is never entered");

    // .scratch a file: off.
    const root2 = tempRoot();
    try {
      writeFileSync(join(root2, ".scratch"), "not a directory");
      const off = prepareScratch(root2);
      assert.equal(off.on, false);
      assert.equal(readFileSync(join(root2, ".scratch"), "utf8"), "not a directory");
    } finally { rmSync(root2, { recursive: true, force: true }); }

    // .scratch/carto a symlink: off, target untouched and not removed.
    const root3 = tempRoot(), cartoTarget = tempRoot();
    try {
      mkdirSync(join(root3, ".scratch"));
      writeFileSync(join(cartoTarget, "keep"), "safe");
      symlinkSync(cartoTarget, cartoDir(root3));
      const off = prepareScratch(root3);
      assert.equal(off.on, false);
      assert.match(off.reason, /real directory/);
      assert.equal(readFileSync(join(cartoTarget, "keep"), "utf8"), "safe");

      // .scratch/carto a file: off.
      rmSync(cartoDir(root3), { recursive: true, force: true });
      writeFileSync(cartoDir(root3), "not a directory");
      const offFile = prepareScratch(root3);
      assert.equal(offFile.on, false);
    } finally { rmSync(root3, { recursive: true, force: true }); rmSync(cartoTarget, { recursive: true, force: true }); }
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(target, { recursive: true, force: true }); }
});

test("walk removes a tree without following symlinks and without touching skipped names", async () => {
  const root = tempRoot(), outside = tempRoot();
  try {
    // Nested tree: everything below goes, the root itself last.
    mkdirSync(join(root, "tree", "sub", "deeper"), { recursive: true });
    writeFileSync(join(root, "tree", "a.txt"), "a");
    writeFileSync(join(root, "tree", "sub", "b.txt"), "b");
    writeFileSync(join(root, "tree", "sub", "deeper", "c.txt"), "c");
    symlinkSync(outside, join(root, "tree", "link-to-outside"));
    symlinkSync(join(outside, "keep"), join(root, "tree", "link-to-file"));
    writeFileSync(join(outside, "keep"), "safe");
    const result = await walk(join(root, "tree"));
    assert.deepEqual(result.left, []);
    assert.equal(existsSync(join(root, "tree")), false, "the root itself is removed");
    assert.equal(readFileSync(join(outside, "keep"), "utf8"), "safe", "a symlink target survives");
    assert.equal(existsSync(join(outside, "carto")), false);

    // Skip list: a top-level name and its contents survive; the rest goes.
    mkdirSync(join(root, "keep-dir", "inner"), { recursive: true });
    writeFileSync(join(root, "keep-dir", "f.txt"), "f");
    writeFileSync(join(root, "drop.txt"), "d");
    const skipped = await walk(root, { skip: ["keep-dir"] });
    assert.equal(existsSync(join(root, "keep-dir", "inner")), true);
    assert.equal(readFileSync(join(root, "keep-dir", "f.txt"), "utf8"), "f");
    assert.equal(existsSync(join(root, "drop.txt")), false);

    // A skipped symlink is not entered and its folder stays.
    const root2 = tempRoot(), safeTarget = tempRoot();
    try {
      mkdirSync(join(safeTarget, "inner"));
      writeFileSync(join(safeTarget, "inner", "keep"), "safe");
      symlinkSync(safeTarget, join(root2, "safe-link"));
      writeFileSync(join(root2, "other"), "o");
      await walk(root2, { skip: ["safe-link"] });
      assert.equal(readFileSync(join(safeTarget, "inner", "keep"), "utf8"), "safe");
      assert.equal(existsSync(join(root2, "safe-link")), true);
      assert.equal(existsSync(join(root2, "other")), false);
    } finally { rmSync(root2, { recursive: true, force: true }); rmSync(safeTarget, { recursive: true, force: true }); }

    // A missing root is success with an empty result, not a failure.
    const missing = await walk(join(root, "never-existed"));
    assert.deepEqual(missing, { removed: [], left: [] });
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test("openLiveSession neither prepares nor sweeps scratch", async () => {
  // The break these cases catch: prepareScratch or a sweep placed inside
  // openLiveSession, which runs at every collapse and after every wipe.
  const brain = await openBrain(":memory:");
  try {
    // A root without scratch: opening a session creates no scratch folder.
    const root = tempRoot();
    try {
      writeFileSync(join(root, "keep"), "project file");
      const faux = fauxProvider({ provider: "faux-test", models: [{ id: "faux-model", contextWindow: 100_000 }] });
      const models = createModels();
      models.setProvider(faux.provider);
      const session = await openLiveSession({
        root, brain, models, model: { provider: "faux-test", modelId: "faux-model" }, person: "OracleToes",
      });
      await closeLiveSession(session);
      assert.equal(existsSync(join(root, ".scratch")), false, "openLiveSession must not prepare scratch");
    } finally { rmSync(root, { recursive: true, force: true }); }

    // A root with agent files: two sessions leave them exactly where they are.
    const root2 = tempRoot();
    try {
      const decision = prepareScratch(root2);
      assert.equal(decision.on, true);
      writeFileSync(join(cartoDir(root2), "probe.txt"), "probe");
      const faux = fauxProvider({ provider: "faux-test", models: [{ id: "faux-model", contextWindow: 100_000 }] });
      const models = createModels();
      models.setProvider(faux.provider);
      for (let i = 0; i < 2; i++) {
        const session = await openLiveSession({
          root: root2, brain, models, model: { provider: "faux-test", modelId: "faux-model" }, person: "OracleToes",
        });
        await closeLiveSession(session);
      }
      assert.equal(readFileSync(join(cartoDir(root2), "probe.txt"), "utf8"), "probe");
      assert.equal(readFileSync(join(cartoDir(root2), ".gitignore"), "utf8"), "*\n");
    } finally { rmSync(root2, { recursive: true, force: true }); }
  } finally { await brain.close(); }
});

test("clearScratch empties the agent's folder, recreates it, and touches nothing else", async () => {
  // The break these cases catch: clear touching the project's own .scratch
  // content, leaving the folder gone or without its .gitignore, or throwing
  // when scratch is off.
  const root = tempRoot();
  try {
    const decision = prepareScratch(root);
    assert.equal(decision.on, true);
    mkdirSync(join(root, ".scratch"), { recursive: true });
    writeFileSync(join(root, ".scratch", "own.txt"), "mine");
    writeFileSync(join(cartoDir(root), "probe.txt"), "probe");
    mkdirSync(join(cartoDir(root), "spills", "gen-1"), { recursive: true });
    writeFileSync(join(cartoDir(root), "spills", "gen-1", "spill.log"), "long output");

    const result = await clearScratch(root, decision);
    assert.equal(result.error, undefined);
    assert.equal(existsSync(join(cartoDir(root), "probe.txt")), false, "the agent's probe is gone");
    assert.equal(existsSync(join(cartoDir(root), "spills")), false, "the spill subtree is gone");
    assert.equal(existsSync(cartoDir(root)), true, "the folder itself is recreated");
    assert.equal(readFileSync(join(cartoDir(root), ".gitignore"), "utf8"), "*\n");
    assert.equal(readFileSync(join(root, ".scratch", "own.txt"), "utf8"), "mine", "the project's own .scratch content stays");

    // A missing scratch folder is success: the walk counts ENOENT as success
    // and preparation recreates the folder.
    rmSync(cartoDir(root), { recursive: true, force: true });
    const recreated = await clearScratch(root, decision);
    assert.equal(recreated.error, undefined);
    assert.equal(readFileSync(join(cartoDir(root), ".gitignore"), "utf8"), "*\n");

    // Scratch off: an error with the reason, and nothing touched.
    const off = await clearScratch(root, { on: false, reason: "planted" });
    assert.match(off.error, /scratch is off: planted/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a second prepareScratch removes nothing: agent files survive", () => {
  // The break these cases catch: a start sweep added beside preparation.
  const root = tempRoot();
  try {
    const decision = prepareScratch(root);
    assert.equal(decision.on, true);
    writeFileSync(join(cartoDir(root), "probe.txt"), "probe");
    mkdirSync(join(cartoDir(root), "spills", "gen-1"), { recursive: true });
    writeFileSync(join(cartoDir(root), "spills", "gen-1", "spill.log"), "long output");
    const again = prepareScratch(root);
    assert.equal(again.on, true);
    assert.equal(readFileSync(join(cartoDir(root), "probe.txt"), "utf8"), "probe");
    assert.equal(readFileSync(join(cartoDir(root), "spills", "gen-1", "spill.log"), "utf8"), "long output");
    assert.equal(readFileSync(join(cartoDir(root), ".gitignore"), "utf8"), "*\n");
  } finally { rmSync(root, { recursive: true, force: true }); }
});