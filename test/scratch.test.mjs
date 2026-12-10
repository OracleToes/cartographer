import "./agent-reminder.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { createModels } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";

import { openBrain } from "../dist/runtime/brain-store.js";
import { clearScratch, prepareScratch } from "../dist/runtime/paths.js";
import { walk } from "../dist/runtime/scratch.js";
import { removeStaleSpillFolders, SpillExecutionEnv } from "../dist/runtime/spill.js";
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

// The spill break these tests catch: the writer writes outside scratch
// (follows a symlink, calls super and leaves a tmp-* in the OS temp directory),
// a failed spill silently succeeds, or the removal deletes the live
// generation's spills or the agent's own files.
const LONG_SPILL = { cwd: "", inheritEnv: true, spill: { afterBytes: 50_000, afterLines: 2000 } };

const spillExec = (env, cwd, command = "seq 1 6000") =>
  env.exec(command, { ...LONG_SPILL, cwd }, BACKGROUND_CONTEXT);

test("spill: long output lands flat in the generation's spill folder, short output does not spill", async () => {
  const root = tempRoot();
  try {
    assert.equal(prepareScratch(root).on, true);
    const genDir = join(cartoDir(root), "spills", "gen-x");
    const env = new SpillExecutionEnv({ cwd: root, scratchDir: cartoDir(root), generation: "gen-x" });

    const long = await spillExec(env, root);
    assert.equal(long.ok, true);
    const spillPath = long.value.spillPath;
    assert.notEqual(spillPath, undefined, "long output reports a spill path");
    assert.equal(dirname(spillPath), genDir, "the spill is in the generation's folder, flat");
    assert.ok(existsSync(spillPath));
    assert.match(readFileSync(spillPath, "utf8"), /\n6000\n$/);
    assert.equal(readdirSync(genDir).length, 1, "no tmp-* level: the file is flat");

    // Short output stays in the result: no spill file is made.
    const short = await spillExec(env, root, "echo hi");
    assert.equal(short.ok, true);
    assert.equal(short.value.spillPath, undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("spill: a failed spill kills the command, and no fallback location exists", async () => {
  // Scratch off: no spill home and none is built (Decided 12); the command
  // fails with pi's own spill error.
  const root = tempRoot();
  try {
    const env = new SpillExecutionEnv({ cwd: root, generation: "gen-x" });
    const result = await spillExec(env, root);
    assert.equal(result.ok, false);
    assert.match(result.error.message, /Failed to preserve complete shell output/);
    assert.equal(existsSync(join(root, ".scratch")), false, "no fallback folder is built");
  } finally { rmSync(root, { recursive: true, force: true }); }

  // A symlink at any level is never followed: the command fails and the
  // symlink's target receives nothing.
  for (const level of ["carto", "spills", "generation"]) {
    const root2 = tempRoot(), target = tempRoot();
    try {
      prepareScratch(root2);
      const scratchDir = cartoDir(root2);
      if (level === "carto") {
        rmSync(scratchDir, { recursive: true, force: true });
        symlinkSync(target, scratchDir);
      } else if (level === "spills") {
        symlinkSync(target, join(scratchDir, "spills"));
      } else {
        mkdirSync(join(scratchDir, "spills"));
        symlinkSync(target, join(scratchDir, "spills", "gen-x"));
      }
      const env = new SpillExecutionEnv({ cwd: root2, scratchDir, generation: "gen-x" });
      const result = await spillExec(env, root2);
      assert.equal(result.ok, false, `a symlinked ${level} level fails the command`);
      assert.match(result.error.message, /Failed to preserve complete shell output/);
      assert.deepEqual(readdirSync(target), [], `the symlink target receives nothing (${level})`);
    } finally { rmSync(root2, { recursive: true, force: true }); rmSync(target, { recursive: true, force: true }); }
  }
});

test("removeStaleSpillFolders removes every generation's folder but the live one, and never throws", async () => {
  const root = tempRoot();
  try {
    const spills = join(root, "spills");
    for (const gen of ["gen-old", "gen-new"]) {
      mkdirSync(join(spills, gen, "sub"), { recursive: true });
      writeFileSync(join(spills, gen, "spill.log"), "output");
      writeFileSync(join(spills, gen, "sub", "inner.log"), "output");
    }
    mkdirSync(join(spills, "gen-keep"));
    writeFileSync(join(spills, "gen-keep", "spill.log"), "live");

    await removeStaleSpillFolders(spills, "gen-keep");
    assert.equal(existsSync(join(spills, "gen-old")), false, "the stale generation's folder is gone, nested files included");
    assert.equal(existsSync(join(spills, "gen-new")), false);
    assert.equal(readFileSync(join(spills, "gen-keep", "spill.log"), "utf8"), "live", "the live generation's spills survive");

    // A missing spills folder is not an error, and a second call is a no-op.
    await removeStaleSpillFolders(join(root, "no-spills"), "gen-keep");
    await removeStaleSpillFolders(spills, "gen-keep");
    assert.equal(readFileSync(join(spills, "gen-keep", "spill.log"), "utf8"), "live");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("openLiveSession removes stale spill folders and leaves the rest of scratch alone", async () => {
  // The break these cases catch: the removal call missing from the open path,
  // or a removal that reaches past spills/ into the agent's own files.
  const brain = await openBrain(":memory:");
  const root = tempRoot();
  try {
    const decision = prepareScratch(root);
    mkdirSync(join(cartoDir(root), "spills", "gen-old"), { recursive: true });
    writeFileSync(join(cartoDir(root), "spills", "gen-old", "spill.log"), "old output");
    writeFileSync(join(cartoDir(root), "probe.txt"), "probe");
    const faux = fauxProvider({ provider: "faux-test", models: [{ id: "faux-model", contextWindow: 100_000 }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const session = await openLiveSession({
      root, brain, models, model: { provider: "faux-test", modelId: "faux-model" }, person: "OracleToes",
      scratch: decision,
    });
    await closeLiveSession(session);
    assert.equal(existsSync(join(cartoDir(root), "spills", "gen-old")), false, "the stale generation's spills are removed at open");
    assert.equal(readFileSync(join(cartoDir(root), "probe.txt"), "utf8"), "probe", "the agent's own files stay");
  } finally { rmSync(root, { recursive: true, force: true }); await brain.close(); }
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