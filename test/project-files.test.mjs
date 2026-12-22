import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { applyWrite } from "../dist/domain/brain.js";
import { emptyBrain } from "../dist/domain/records.js";
import { atlasAttachedPaths, deletablePath, deleteForGood, formatSize, gitStatuses, moveToTrash, ProjectFiles, readFileText, searchEntries, trashProgram } from "../dist/runtime/project-files.js";
import { listing } from "./tree-help.mjs";

const makeProject = (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "carto-files-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src/domain"), { recursive: true });
  mkdirSync(join(root, "empty"));
  writeFileSync(join(root, "MINI.md"), Buffer.alloc(2048));
  writeFileSync(join(root, "src/cli.ts"), Buffer.alloc(512));
  writeFileSync(join(root, "src/domain/records.ts"), Buffer.alloc(1536));
  symlinkSync(join(root, "src/domain"), join(root, "linked-dir"), "dir");
  mkdirSync(join(root, ".brain/context"), { recursive: true });
  writeFileSync(join(root, ".brain/brain.sqlite"), Buffer.alloc(4096));
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, ".git/config"), Buffer.alloc(1024));
  return root;
};

/** A `gio` that is not the machine's: it moves the file to `bin/taken`, or does what `script` says. */
const fakeGio = (t, script = 'mv -- "$3" "$(dirname "$0")/taken/"') => {
  const bin = mkdtempSync(join(tmpdir(), "carto-gio-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  mkdirSync(join(bin, "taken"));
  writeFileSync(join(bin, "gio"), `#!/bin/sh\n${script}\n`);
  chmodSync(join(bin, "gio"), 0o755);
  return { bin, env: { PATH: `${bin}:/usr/bin:/bin` } };
};

test("the project is listed folders first, with whole sizes; `.brain`, `.git` and what a link points to are not in it", (t) => {
  const root = makeProject(t);
  const { lines, files, total } = listing(root);
  const link = lstatSync(join(root, "linked-dir")).size;
  assert.deepEqual(lines, [
    "  empty/  0B",
    "  src/  2K",
    "    domain/  2K",
    "      records.ts  2K",
    "    cli.ts  512B",
    `  linked-dir  ${formatSize(link)}`,
    "  MINI.md  2K",
  ]);
  assert.deepEqual(total, { bytes: 4096 + link, folders: 3, files: 4, partial: false, hidden: 0, walled: true });
  assert.match(files.folder(join(root, ".brain")) === undefined ? "not read" : "read", /not read/);
});

test("a folder that cannot be read is said to be unreadable, and marks the sizes above it as a lower bound", { skip: process.getuid?.() === 0 }, (t) => {
  const root = makeProject(t);
  chmodSync(join(root, "src/domain"), 0o000);
  let files;
  try { ({ files } = listing(root)); } finally { chmodSync(join(root, "src/domain"), 0o755); }
  assert.equal(files.folder(join(root, "src/domain")).problem, "no permission");
  assert.equal(files.total(join(root, "src")).partial, true);
  assert.equal(files.total(join(root, "empty")).partial, false);
});

test("what git ignores is left out, and shown when asked for, with everything below it marked", (t) => {
  const root = makeProject(t);
  mkdirSync(join(root, "node_modules/pkg"), { recursive: true });
  writeFileSync(join(root, "node_modules/pkg/index.js"), "x");
  writeFileSync(join(root, ".gitignore"), "node_modules/\n");
  const hidden = listing(root);
  assert.ok(!hidden.lines.some((line) => line.includes("node_modules")));
  assert.equal(hidden.files.folder(root).hidden, 1);
  const { files, lines } = listing(root, root, { ignored: true });
  assert.ok(lines.some((line) => line.includes("index.js")));
  assert.equal(files.entry(join(root, "node_modules/pkg/index.js")).ignored, true);
  assert.equal(files.entry(join(root, "src/cli.ts")).ignored, false);
});

test("the walk gives the thread back, is of use before it ends, and stops when it is told to", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "carto-walk-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (let folder = 0; folder < 40; folder += 1) {
    mkdirSync(join(root, `d${folder}`));
    for (let file = 0; file < 50; file += 1) writeFileSync(join(root, `d${folder}`, `f${file}`), "");
  }
  // A clock that says every step took 5 ms: a slice may hold two, so 2,000 entries need many turns.
  const real = performance.now.bind(performance);
  let clock = real();
  performance.now = () => (clock += 5);
  try {
    const files = new ProjectFiles(root);
    let turns = 0;
    let on = true;
    const other = () => { turns += 1; if (on) setImmediate(other); };
    setImmediate(other);
    const seen = [];
    await files.walk(() => seen.push([files.entries.length, files.complete]));
    on = false;
    assert.ok(turns > 100, `other work ran ${turns} times during the walk`);
    assert.equal(files.entries.length, 2040);
    assert.ok(seen.some(([count, complete]) => count > 0 && count < 2040 && !complete), "what was found so far can be searched");
    assert.deepEqual(seen.at(-1), [2040, true]);

    const stopped = new ProjectFiles(root);
    const open = () => readdirSync("/proc/self/fd").length;
    const before = existsSync("/proc/self/fd") ? open() : undefined;
    const walking = stopped.walk();
    await new Promise((next) => setImmediate(next));
    stopped.halt();
    await walking;
    if (before !== undefined) assert.equal(open(), before, "the folder it was reading is closed");
    assert.equal(stopped.complete, false);
    assert.ok(stopped.entries.length < 2040);
  } finally { performance.now = real; }
});

test("a search takes the word as written before it takes loose letters, and the best match is the file of that name", (t) => {
  const root = "/p";
  const entry = (path) => ({ name: path.split("/").at(-1), path: `/p/${path}`, directory: false, link: false, size: 0, mtimeMs: 0, ignored: false });
  const entries = ["src/ui/tree-view.ts", "docs/tree.md", "test/three/entry.ts", "src/runtime/tree/deep/er/tree.ts", "vendor/i/e/w.ts"].map(entry);
  const found = (query) => searchEntries(root, entries, query).map((candidate) => candidate.path.slice(3));
  assert.equal(found("tree")[0], "docs/tree.md", "named so, and nearest the top");
  assert.ok(!found("tree").includes("test/three/entry.ts"), "its letters are there, the word is not");
  assert.deepEqual(found("ui view"), ["src/ui/tree-view.ts"], "every word, anywhere in the path");
  assert.deepEqual(found("RUNTIME/tree"), ["src/runtime/tree/deep/er/tree.ts"]);
  assert.deepEqual(found("trvw"), ["src/ui/tree-view.ts"], "no path has the word, so the letters in order are enough");
  assert.deepEqual(found("  "), []);
});

test("a file's text is read up to the limit, and what is no text says so", async (t) => {
  const root = makeProject(t);
  const at = (name) => join(root, name);
  writeFileSync(at("long"), "é".repeat(100));
  assert.deepEqual(await readFileText(at("long"), 11), { text: "ééééé", cut: true }, "the half character at the limit is not shown");
  assert.deepEqual(await readFileText(at("long")), { text: "é".repeat(100), cut: false });
  assert.match((await readFileText(at("MINI.md"))).problem, /binary/);
  assert.match((await readFileText(at("linked-dir"))).problem, /link to a folder/);
  symlinkSync(at("nowhere"), at("dangling"));
  assert.match((await readFileText(at("dangling"))).problem, /points to nothing/);
  execFileSync("mkfifo", [at("pipe")]);
  assert.match((await readFileText(at("pipe"))).problem, /not a regular file/, "a pipe with no writer does not hang the view");
});

test("git's word on each file is keyed by the tree's own path, for a project inside a repository and through a link", async (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "carto-git-")));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  mkdirSync(join(repo, "project/a b"), { recursive: true });
  // Read as a record of its own, the source of this rename would name `project/old.ts`.
  mkdirSync(join(repo, "aa project"));
  writeFileSync(join(repo, "aa project/old.ts"), "a long enough line to be found again\n");
  writeFileSync(join(repo, "outside.ts"), "1");
  git("add", ".");
  git("commit", "-qm", "one");
  git("mv", "aa project/old.ts", "project/moved.ts");
  writeFileSync(join(repo, "outside.ts"), "2");
  writeFileSync(join(repo, "project/a b/new.ts"), "x");
  symlinkSync(join(repo, "project"), join(repo, "alias"));
  const root = join(repo, "alias");
  assert.deepEqual([...await gitStatuses(root)].sort(), [[join(root, "a b/new.ts"), "new"], [join(root, "moved.ts"), "R"]]);
  const plain = mkdtempSync(join(tmpdir(), "carto-no-git-"));
  t.after(() => rmSync(plain, { recursive: true, force: true }));
  assert.equal((await gitStatuses(plain)).size, 0);
});

test("the walls: the project itself, `.brain`, `.git` and anything outside are never deleted", async (t) => {
  const root = makeProject(t);
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "carto-outside-")));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, "mine.txt"), "x");
  mkdirSync(join(root, "vendor/.git"), { recursive: true });
  symlinkSync(outside, join(root, "way-out"), "dir");
  const { bin, env } = fakeGio(t);
  for (const path of [root, ".", "", ".brain", ".brain/brain.sqlite", ".git", ".git/config", "vendor/.git", "..", join(outside, "mine.txt"), "src/../..", "way-out/mine.txt"]) {
    assert.throws(() => deletablePath(root, path), `${path} is refused`);
    await assert.rejects(deleteForGood(root, path), `${path} is refused for good`);
    await assert.rejects(moveToTrash(root, path, env), `${path} is refused to the trash`);
  }
  assert.ok(existsSync(join(outside, "mine.txt")) && existsSync(join(root, ".brain/brain.sqlite")) && existsSync(join(root, ".git/config")));
  assert.throws(() => deletablePath(root, root), /the project itself/);
  await deleteForGood(root, "way-out");
  assert.ok(!existsSync(join(root, "way-out")) && existsSync(join(outside, "mine.txt")), "the link goes, what it points to stays");
  await moveToTrash(root, "linked-dir", env);
  assert.ok(existsSync(join(root, "src/domain/records.ts")) && lstatSync(join(bin, "taken/linked-dir")).isSymbolicLink());
  await deleteForGood(root, "src");
  assert.ok(!existsSync(join(root, "src")), "a folder goes with all that is in it");
});

test("a trash that is missing or refuses throws and leaves the file", async (t) => {
  const root = makeProject(t);
  const file = join(root, "src/cli.ts");
  await assert.rejects(moveToTrash(root, file, { PATH: "/nonexistent" }), /no trash/);
  assert.equal(trashProgram({ PATH: "/nonexistent" }), undefined);
  const refusing = fakeGio(t, 'echo "gio: $3: Trashing on system internal mounts is not supported" >&2; exit 1');
  await assert.rejects(moveToTrash(root, file, refusing.env), /Trashing on system internal mounts/);
  const lying = fakeGio(t, "exit 0");
  await assert.rejects(moveToTrash(root, file, lying.env), /still there/, "success is what the disk says, not the program");
  assert.equal(readFileSync(file).length, 512);
  const working = fakeGio(t);
  await moveToTrash(root, file, working.env);
  assert.ok(!existsSync(file) && existsSync(join(working.bin, "taken/cli.ts")));
});

test("Atlas-attached files are found by relative and by absolute path; one outside the project is not", (t) => {
  const root = makeProject(t);
  let brain = emptyBrain();
  const attach = (id, path) => { brain = applyWrite(brain, { kind: "atlas.upsert", node: { id, title: id, text: id, links: [], attachments: [{ kind: "file", path }], createdAt: 1, updatedAt: 1 } }, 1); };
  attach("n1", "src/cli.ts");
  attach("n2", join(root, "MINI.md"));
  attach("n3", "src/cli.ts");
  attach("n4", "../outside.txt");
  assert.deepEqual([...atlasAttachedPaths(brain, root)], [[join(root, "src/cli.ts"), ["A1", "A3"]], [join(root, "MINI.md"), ["A2"]]]);
});

test("the agent's scratch folder is listed like any other, and its own ignore-all hides what is in it", (t) => {
  const root = makeProject(t);
  mkdirSync(join(root, ".scratch/carto"), { recursive: true });
  writeFileSync(join(root, ".scratch/carto/.gitignore"), "*\n");
  writeFileSync(join(root, ".scratch/carto/probe.js"), "const x = 1;\n");
  writeFileSync(join(root, ".scratch/own.txt"), "the project's own\n");
  assert.deepEqual(listing(root).lines.slice(0, 3), ["  .scratch/  18B", "    carto/  0B", "    own.txt  18B"]);
});
