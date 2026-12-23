/**
 * The Tree as the person uses it. Every key goes the way the app sends it:
 * the delete question first, then the command registry, then the view. The
 * fault with `esc` (it left the view instead of clearing the search) passed a
 * test that called the view directly.
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

import { isKeyRelease, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import { emptyBrain } from "../dist/domain/records.js";
import { openBrain } from "../dist/runtime/brain-store.js";
import { ProjectFiles } from "../dist/runtime/project-files.js";
import { AtlasView } from "../dist/ui/atlas-view.js";
import { backCommand, copySelectionCommand, Registry } from "../dist/ui/commands.js";
import { LedgerView } from "../dist/ui/ledger-view.js";
import { connectTree, keepFromDeleting, treeCommands } from "../dist/ui/tree-actions.js";
import { TreeView } from "../dist/ui/tree-view.js";

/** What another program or the disk does takes real time: this waits for it. */
const realTimeout = setTimeout;
const until = async (what, holds) => {
  for (let tries = 0; tries < 5_000; tries += 1) {
    if (await holds()) return;
    await new Promise((next) => realTimeout(next, 2));
  }
  assert.fail(`never happened: ${what}`);
};

// The question before a delete is about time. Carto's clock goes on here only when a test says
// so: the tests hold for the times a person meets, and a loaded machine cannot answer a question.
let now = performance.now();
performance.now = () => now;
mock.timers.enable({ apis: ["setTimeout"] });
const wait = (ms) => { now += ms; mock.timers.tick(ms); };
/** Long enough for a question to take an answer, and for an answer to be taken; not for the question a refused trash puts. */
const later = () => wait(1_000);

/** The Tree wired as `app.ts` wires it, over a project of these files. */
async function rig(t, paths, { gio, gitignore, room = 24 } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "carto-browser-")));
  const root = join(base, "project");
  mkdirSync(join(root, ".brain"), { recursive: true });
  for (const path of paths) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), `text of ${path}\n`);
  }
  if (gitignore !== undefined) writeFileSync(join(root, ".gitignore"), gitignore);
  const bin = join(base, "bin");
  mkdirSync(join(bin, "taken"), { recursive: true });
  if (gio !== undefined) {
    writeFileSync(join(bin, "gio"), `#!/bin/sh\n${gio === "works" ? 'mv -- "$3" "$(dirname "$0")/taken/"' : gio}\n`);
    chmodSync(join(bin, "gio"), 0o755);
  }
  const brain = await openBrain(join(root, ".brain", "brain.sqlite"));
  const letGo = () => writeFileSync(join(bin, "go"), "");
  t.after(async () => { letGo(); await brain.close(); rmSync(base, { recursive: true, force: true }); });
  const files = new ProjectFiles(root);
  const view = new TreeView();
  view.setRoom(room);
  const said = [];
  const edited = [];
  const copied = [];
  let left = 0;
  const table = await brain.treeHandles(root);
  const refresh = async () => view.refresh({ root, brain: await brain.read(), files }, table);
  let changes = 0;
  const host = {
    root, brain, open: () => true, notice: (text) => said.push(text), edit: (path) => edited.push(path),
    changed: async () => { await refresh(); changes += 1; },
    env: { PATH: gio === undefined ? join(base, "nothing") : `${bin}:/usr/bin:/bin` },
  };
  connectTree(view, host);
  // Heard as the view asks for it: the disk follows a moment later, so a file that is still there proves nothing yet.
  const deletes = [];
  const remove = view.onDelete;
  view.onDelete = (path, permanent) => { deletes.push(path.slice(root.length + 1)); remove(path, permanent); };
  view.onWalk = () => void files.walk(() => view.walked());
  const registry = new Registry([
    ...treeCommands(view, host),
    copySelectionCommand(() => (view.isFiltering() ? undefined : view.selectedText()), (text) => copied.push(text)),
    backCommand(() => { left += 1; }, () => true, () => view.holdsEscape()),
  ]);
  const press = (...keys) => {
    for (const key of keys) {
      keepFromDeleting(view, key);
      // As pi-tui does: a component is not told that a key was let go.
      if (!registry.dispatch(key) && !isKeyRelease(key)) view.handleInput(key);
    }
  };
  await refresh();
  await files.walk(() => view.walked());
  await refresh();
  const lines = (width = 100) => view.listPane.render(width).map(stripTerminalSequences);
  return {
    root, view, files, brain, table, said, edited, copied, deletes, press, refresh, registry, lines, taken: join(bin, "taken"), letGo,
    get left() { return left; },
    get changes() { return changes; },
    /** The two presses of a delete, as a person makes them. */
    twice: () => { press("d"); later(); press("d"); later(); },
    /** Run `act` and wait until the host has read everything again. */
    acted: async (act) => { const before = changes; await act(); await until("the act is over", () => changes > before); },
    at: () => view.selectedText(),
    /** Walk the cursor down from the top to this row. */
    goTo: (path) => {
      press("g");
      for (let step = 0; step < 200 && view.selectedText() !== path; step += 1) press("j");
      assert.equal(view.selectedText(), path);
    },
    alert: () => stripTerminalSequences(view.listText().alert ?? ""),
    detail: (width = 80) => view.detailPane.render(width).map(stripTerminalSequences).join("\n").replace(/ +\n/g, "\n"),
    numbered: async (paths) => (await table.knownHandles(paths.map((path) => join(root, path)), "file")).filter((handle) => handle !== undefined),
  };
}

/** A trash that is at work until the test calls `letGo`. */
const HELD = 'while [ ! -e "$(dirname "$0")/go" ]; do sleep 0.01; done';
const ENTER = "\r";
const ESC = "\x1b";

test("every file of a deep project of more than 2,000 entries can be reached and pinned", async (t) => {
  const paths = [];
  for (let folder = 0; folder < 21; folder += 1) for (let file = 0; file < 100; file += 1) paths.push(`d${String(folder).padStart(2, "0")}/f${String(file).padStart(2, "0")}`);
  const deep = "a/b/c/d/e/f/g/h/i/leaf";
  const r = await rig(t, [...paths, deep]);
  assert.ok(r.files.entries.length > 2_000);
  // Browse: open every folder, then walk to the end.
  const seen = new Set();
  for (let last; r.at() !== last; r.press("j")) {
    last = r.at();
    r.press("l");
    // On an `N more` row the cursor went on to the first entry it stood for; on a file the keys are in its text.
    if (r.view.isReading()) r.press("h");
    if (r.view.selectedEntry()?.directory === false) seen.add(r.at());
  }
  for (const path of [...paths, deep]) assert.ok(seen.has(path), `${path} was reached`);
  // Search: the deepest one, and pin it.
  r.press("/", ..."leaf", ENTER);
  assert.equal(r.at(), deep);
  await r.acted(() => r.press("p"));
  assert.deepEqual((await r.brain.read()).files.map((file) => file.path), [join(r.root, deep)]);
});

test("the first screen shows the whole root, opens the folders a little in turn, and says how much is left", async (t) => {
  const paths = ["z.txt"];
  for (const folder of ["big", "mid"]) for (let file = 0; file < 30; file += 1) paths.push(`${folder}/f${String(file).padStart(2, "0")}`);
  paths.push("one/only");
  const r = await rig(t, paths, { room: 14 });
  const names = r.lines().map((line) => line.replace(/^[ ▌│├└─]*/, "").split(/ {2,}/)[0].trim());
  // 14 rows: the pane is full and not passed, and no folder pushed another entry off the screen.
  assert.deepEqual(names, ["▾ big/", "· f00", "· f01", "· f02", "· f03", "… 26 more", "▾ mid/", "· f00", "· f01", "· f02", "… 27 more", "▾ one/", "· only", "· z.txt"]);
  // `enter` on an `N more` row opens its folder whole, and the cursor goes on where the list was cut.
  r.press("j", "j", "j", "j", "j", ENTER);
  assert.equal(r.at(), "big/f04");
  assert.ok(r.lines().some((line) => line.includes("f29")));
  // `h` on the file closes the folder, and the cursor is on it.
  r.press("h");
  assert.equal(r.at(), "big");
  assert.ok(!r.lines().some((line) => line.includes("f29")));
});

test("`esc` clears a search and does nothing else; the Tree is left only when nothing is open", async (t) => {
  const r = await rig(t, ["src/ui/view.ts", "src/other.ts", "a.txt", "deep/er/still/found.ts"]);
  const before = r.lines();
  r.press("j");
  const cursor = r.at();
  r.press("/", ..."found");
  assert.equal(r.at(), "deep/er/still/found.ts", "the cursor is on the best match");
  assert.deepEqual(r.lines().map((line) => line.replace(/[^\w./]/g, " ").trim().split(/\s+/)[0]), ["deep/", "er/", "still/", "found.ts"], "with the folders above it, and nothing else");
  r.press(ESC);
  assert.equal(r.left, 0, "the Tree is still open");
  assert.equal(r.view.isFiltering(), false);
  assert.equal(r.at(), cursor, "the cursor is back where it was");
  assert.deepEqual(r.lines().map((line) => line.replace("▌", " ")), before.map((line) => line.replace("▌", " ")));
  // Kept with `enter`, then cleared: the file it found stays under the cursor, its folders open.
  r.press("/", ..."found", ENTER);
  assert.equal(r.view.isFiltering(), false);
  r.press(ESC);
  assert.equal(r.left, 0);
  assert.equal(r.at(), "deep/er/still/found.ts");
  assert.ok(r.lines().some((line) => line.includes("a.txt")), "the whole project is back");
  // In the text, `esc` returns to the list.
  r.press(ENTER);
  assert.equal(r.view.isReading(), true);
  r.press(ESC);
  assert.deepEqual([r.view.isReading(), r.left], [false, 0]);
  r.press(ESC);
  assert.equal(r.left, 1, "now it leaves");
});

test("while `/` takes text, the letters of the commands are letters of the search", async (t) => {
  const r = await rig(t, ["depict.txt", "other.txt"], { gio: "works" });
  r.press("/", ..."depict");
  assert.equal(r.at(), "depict.txt");
  assert.deepEqual([r.edited, r.copied, r.view.waitsToDelete(), r.files.showsIgnored], [[], [], false, false]);
  assert.equal((await r.brain.read()).files.length, 0);
});

test("the Atlas and the Ledger keep their `esc` while they filter and while the detail has the keys", () => {
  const brain = emptyBrain();
  brain.atlas.push({ id: "a1", title: "node", text: "t", links: [], attachments: [], createdAt: 1, updatedAt: 1 });
  brain.ledger.push({ id: "l1", kind: "note", text: "node", status: "open", answer: null, createdAt: 1, updatedAt: 1 });
  brain.handles.entries.push({ kind: "atlas", id: "a1", handle: "A1", timestamp: 1 }, { kind: "ledger", id: "l1", handle: "L1", timestamp: 1 });
  for (const view of [new AtlasView(), new LedgerView()]) {
    view.setData(brain, []);
    let left = 0;
    const registry = new Registry([backCommand(() => { left += 1; }, () => true, () => view.holdsEscape())]);
    const press = (key) => { if (!registry.dispatch(key)) view.handleInput(key); };
    press("/"); press("x"); press(ESC);
    assert.deepEqual([view.isFiltering(), left], [false, 0], `${view.constructor.name}: esc clears the filter`);
    press(ENTER); press(ESC);
    assert.deepEqual([view.detailHasKeys(), left], [false, 0], `${view.constructor.name}: esc goes back to the list`);
    press(ESC);
    assert.equal(left, 1, `${view.constructor.name}: then it leaves`);
  }
});

test("browsing, searching and reading give no handle; pinning gives one, and only to its file", async (t) => {
  const paths = ["src/a.ts", "src/b.ts", "src/deep/c.ts", "z.ts"];
  const r = await rig(t, paths);
  r.press("l", "j", "l", "j", ENTER, "h", "/", ..."c.ts", ENTER, ESC, "i", "i", "f", "f");
  await r.refresh();
  assert.deepEqual(await r.numbered(paths), []);
  // `i` started another walk: the search finds the file when the walk does, and the cursor goes to it.
  r.press("/", ..."b.ts", ENTER);
  await until("the walk finds the file", () => r.at() === "src/b.ts");
  r.press(ESC);
  await r.acted(() => r.press("p"));
  assert.deepEqual(await r.numbered(paths), ["F1"]);
  assert.match(r.lines().find((line) => line.includes("b.ts")), /F1\s+b\.ts\s+P/);
  assert.doesNotMatch(r.lines().find((line) => line.includes("a.ts")), /F\d/);
  assert.match(stripTerminalSequences(r.view.detailText().title), /^F1 src\/b\.ts$/);
  // The pin comes off; the number stays the file's.
  await r.acted(() => r.press("p"));
  assert.deepEqual([(await r.brain.read()).files.length, await r.numbered(paths)], [0, ["F1"]]);
  // A folder cannot be pinned, and says so.
  r.press("g");
  await r.acted(() => r.press("p"));
  assert.match(r.said.at(-1), /folder holds no bytes/);
});

test("a folder shown whole retires the handle of a file that is gone; a cut folder and a search do not", async (t) => {
  const paths = Array.from({ length: 30 }, (_, index) => `src/f${String(index).padStart(2, "0")}`);
  const r = await rig(t, [...paths, "other/x", "top"], { room: 8 });
  await r.table.assign([join(r.root, "src/f29"), join(r.root, "top")], "file");
  rmSync(join(r.root, "src/f29"));
  await r.refresh();
  assert.equal((await r.numbered(["src/f29"])).length, 1, "the folder is cut: it does not say what it holds");
  r.press("/", ..."src/f");
  rmSync(join(r.root, "top"));
  await r.refresh();
  assert.equal((await r.numbered(["src/f29", "top"])).length, 2, "a search is no listing");
  r.press(ESC);
  r.goTo("src");
  r.press("l");
  await r.refresh();
  assert.deepEqual(await r.numbered(["src/f29", "top"]), []);
});

test("one `d` deletes nothing, and another key, a click or a file that went away takes the question back", async (t) => {
  const r = await rig(t, ["a.txt", "b.txt"], { gio: "works" });
  const all = () => r.deletes.length === 0;
  const drawn = [];
  r.view.onChange = () => { drawn.push(r.alert()); };
  r.press("d");
  assert.equal(drawn.length, 1, "the question is drawn: the registry took the key, so the view must ask for it");
  assert.match(r.alert(), /one moment, then d: move to the trash/);
  assert.match(r.detail(), /Press d again to move a\.txt to the trash/);
  later();
  assert.match(drawn.at(-1), /^d again: move to the trash/, "and drawn again when it can be answered");
  // Pressed as slowly as a person does, so that nothing but the key between them stops the second `d`.
  for (const other of ["j", "k", "y", "t", "p", "e", "i", "\x1b[B"]) {
    r.press("g", "d");
    later();
    r.press(other);
    assert.equal(r.view.waitsToDelete(), false, `${JSON.stringify(other)} says no`);
    later();
    r.press("d");
    later();
    assert.ok(all(), `after ${JSON.stringify(other)} the next d only asks`);
    r.press("x");
  }
  r.press("d", ESC);
  assert.deepEqual([r.view.waitsToDelete(), r.left], [false, 0], "esc says no, and stays");
  // A click on the same row.
  r.press("g", "d");
  r.lines();
  r.view.handleMouse({ type: "click", x: 5, y: 0 });
  assert.deepEqual([r.at(), r.view.waitsToDelete()], ["a.txt", false]);
  // A refresh that takes the file away under the question.
  r.press("d");
  rmSync(join(r.root, "a.txt"));
  await r.refresh();
  assert.deepEqual([r.at(), r.view.waitsToDelete()], ["b.txt", false], "the question does not pass to another file");
  later();
  assert.ok(all());
});

test("letting go of a key is not a press of it, where the terminal tells", async (t) => {
  const r = await rig(t, ["a.txt", "b.txt"]);
  r.press("d");
  later();
  r.press("\x1b[100;1:3u");
  later();
  assert.deepEqual(r.deletes, [], "one long press deletes nothing");
  assert.equal(r.view.waitsToDelete(), true);
  // The key before it is let go after `d` is down.
  r.press("\x1b[107;1:3u");
  assert.equal(r.view.waitsToDelete(), true);
  await r.acted(() => { r.press("d", "\x1b[100;1:3u"); later(); });
  assert.ok(!existsSync(join(r.root, "a.txt")), "two normal presses delete");
  await r.acted(() => r.press("p"));
  r.press("\x1b[112;1:3u");
  later();
  assert.equal((await r.brain.read()).files.filter((file) => file.pinned === "user").length, 1, "one press pins, and does not unpin");
});

test("a held `d`, and presses of `d` in a row, delete nothing in a terminal that does not tell a repeat from a press", async (t) => {
  const r = await rig(t, ["a.txt", "b.txt"]);
  const all = () => r.deletes.length === 0;
  for (const [what, first, every, repeats] of [
    ["held for exactly one repeat", 600, 0, 1],
    ["pressed again and again", 280, 280, 6],
    ["held where the first repeat comes later than the question waits", 900, 100, 10],
  ]) {
    r.press("x", "d");
    wait(first);
    for (let repeat = 0; repeat < repeats; repeat += 1) {
      r.press("d");
      wait(every);
    }
    later();
    assert.ok(all(), what);
    assert.equal(r.view.waitsToDelete(), true, `${what}: the question stays`);
  }
  // Another key after the answer still takes it back.
  r.press("d", ESC);
  later();
  assert.ok(all());
  await r.acted(r.twice);
  assert.ok(!existsSync(join(r.root, "a.txt")), "two presses still delete");
});

test("the second `d` moves a file or a folder to the trash, and the cursor takes the next row", async (t) => {
  const r = await rig(t, ["dir/in/side.txt", "dir/two.txt", "a.txt", "b.txt"], { gio: "works" });
  await r.table.assign([join(r.root, "a.txt")], "file");
  r.press("g", "d");
  assert.match(r.detail(), /move dir and everything in it to the trash/, "the figures are not of now yet");
  await until("the folder is counted", () => /move dir and the 2 files in it to the trash/.test(r.detail()));
  // Files that came since the last walk are counted for the question.
  r.press("x");
  writeFileSync(join(r.root, "dir/new.txt"), "");
  r.press("d");
  await until("the new file is counted", () => /move dir and the 3 files in it to the trash/.test(r.detail()));
  later();
  await r.acted(() => { r.press("d"); later(); });
  assert.ok(!existsSync(join(r.root, "dir")) && existsSync(join(r.taken, "dir/in/side.txt")));
  assert.equal(r.at(), "a.txt");
  await r.acted(r.twice);
  assert.ok(existsSync(join(r.taken, "a.txt")));
  assert.deepEqual([r.at(), await r.numbered(["a.txt"])], ["b.txt", []], "its number is retired with it");
  assert.match(r.said.at(-1), /moved a\.txt to the trash/);
  // Among matches too, where no folder is listed whole to notice that it is gone.
  await r.table.assign([join(r.root, "b.txt")], "file");
  r.press("/", ..."b.txt", ENTER);
  await r.acted(r.twice);
  assert.deepEqual([r.lines().length, r.at(), await r.numbered(["b.txt"])], [1, undefined, []]);
});

test("the question about a folder names what the tree does not list and the delete takes", async (t) => {
  const r = await rig(t, ["pkg/a.ts", "pkg/out/b.js", "pkg/sub/.git/config"], { gitignore: "out/\n" });
  r.press("g", "d");
  await until("the folder is counted", () => /delete pkg and the 1 file in it, and what git ignores there, and a `\.git` or a `\.brain` for good/.test(r.detail(200)));
});

test("without a trash the question says the delete is final before the second press", async (t) => {
  const r = await rig(t, ["a.txt", "b.txt"]);
  r.press("d");
  assert.match(r.alert(), /then d: delete for good/);
  assert.match(r.detail(), /for good\. This machine has no trash\. It cannot\s+be undone/);
  assert.ok(existsSync(join(r.root, "a.txt")));
  later();
  await r.acted(() => { r.press("d"); later(); });
  assert.ok(!existsSync(join(r.root, "a.txt")) && existsSync(join(r.root, "b.txt")));
});

test("a trash that refuses deletes nothing and asks again; only a new press deletes for good", async (t) => {
  const r = await rig(t, ["a.txt", "b.txt"], { gio: 'echo "gio: file: not supported here" >&2; exit 1' });
  await r.acted(r.twice);
  assert.ok(existsSync(join(r.root, "a.txt")));
  assert.match(r.said.at(-1), /not deleted: .*not supported here/);
  assert.match(r.detail(), /The trash did not take it: .*Nothing was deleted\.[\s\S]*for good/);
  r.press("j", "k");
  assert.equal(r.view.waitsToDelete(), false, "the cursor moved: the question is gone");
  await r.acted(r.twice);
  // The question changed under the finger: a press that was meant for the first one does not answer it.
  r.press("d");
  later();
  assert.deepEqual(r.deletes, ["a.txt", "a.txt"], "only the two that the trash refused");
  // It stands longer than the first one before it can be answered, so a steady rhythm does not run into it.
  assert.match(r.alert(), /one moment, then d: delete for good/, "and it does not ask for the key before it takes it");
  wait(2_000);
  assert.match(r.alert(), /^d again: delete for good/);
  await r.acted(() => { r.press("d"); later(); });
  assert.ok(!existsSync(join(r.root, "a.txt")) && existsSync(join(r.root, "b.txt")));

  // The cursor moved while the trash was at work: its refusal must not arm the file it is on now.
  const slow = await rig(t, ["a.txt", "b.txt"], { gio: `${HELD}; exit 1` });
  await slow.acted(() => { slow.twice(); slow.press("j"); slow.letGo(); });
  assert.equal(slow.view.waitsToDelete(), false);
  assert.ok(existsSync(join(slow.root, "a.txt")) && existsSync(join(slow.root, "b.txt")));
});

test("what is deleted loses its pins, the person's and the agent's, and no other file does", async (t) => {
  const r = await rig(t, ["dir/in/one.txt", "dir/two.txt", "dir-too.txt", "a.txt"], { gio: "works" });
  const pins = async () => (await r.brain.read()).files.map((file) => file.path);
  await r.brain.apply({ kind: "file.pin", path: join(r.root, "dir/in/one.txt"), pinned: "agent" }, 1);
  // An older pin can be written from the root.
  for (const path of ["dir/two.txt", "dir-too.txt", join(r.root, "a.txt")]) await r.brain.apply({ kind: "file.pin", path, pinned: "user" }, 1);
  r.goTo("dir");
  await r.acted(r.twice);
  assert.deepEqual(await pins(), ["dir-too.txt", join(r.root, "a.txt")]);
  assert.deepEqual(r.said.slice(-2), ["moved dir to the trash", "2 pins removed"]);
  r.goTo("a.txt");
  await r.acted(r.twice);
  assert.deepEqual(await pins(), ["dir-too.txt"]);
  assert.deepEqual(r.said.slice(-2), ["moved a.txt to the trash", "its pin is removed"]);
  // The file is gone and its pin could not be removed: the person hears both.
  const stuck = await rig(t, ["a.txt"], { gio: "works" });
  await stuck.brain.apply({ kind: "file.pin", path: join(stuck.root, "a.txt"), pinned: "user" }, 1);
  stuck.brain.apply = async () => { throw new Error("database is locked"); };
  await stuck.acted(stuck.twice);
  assert.deepEqual(stuck.said.slice(-2), ["moved a.txt to the trash", "its pin stays: database is locked"]);
  // A trash that refuses leaves the file, and its pin.
  const refused = await rig(t, ["a.txt"], { gio: "exit 1" });
  await refused.brain.apply({ kind: "file.pin", path: join(refused.root, "a.txt"), pinned: "user" }, 1);
  await refused.acted(refused.twice);
  assert.equal((await refused.brain.read()).files.length, 1);
});

test("a delete that is still running is not started again", async (t) => {
  const r = await rig(t, ["a.txt", "b.txt"], { gio: `echo run >> "$(dirname "$0")/runs"; ${HELD}; mv -- "$3" "$(dirname "$0")/taken/"` });
  r.twice();
  await r.acted(r.twice);
  assert.ok(r.said.includes("already being deleted: a.txt"));
  r.letGo();
  await until("the first one ends", () => r.said.some((text) => /moved a\.txt to the trash/.test(text)));
  assert.equal(readFileSync(join(r.taken, "../runs"), "utf8"), "run\n");
  assert.ok(existsSync(join(r.root, "b.txt")));
});

test("a name that holds terminal commands is drawn without them, in the list, the detail and the question", async (t) => {
  const r = await rig(t, ["a\x1b[31m\x1b]52;c;aGk=\x07b\u009bc\nd.txt"]);
  r.press("d");
  const raw = [...r.view.listPane.render(100), ...r.view.detailPane.render(100)].join("\n");
  assert.ok(!raw.includes("\x1b[31m") && !raw.includes("\x1b]52") && !/[\x07\u009b]/.test(raw));
  assert.match(stripTerminalSequences(raw), /abc⏎d\.txt/);
});

test("a file that went away is not said to be in the trash, and a name that is not UTF-8 is shown", async (t) => {
  const r = await rig(t, ["a.txt"], { gio: "works" });
  writeFileSync(Buffer.concat([Buffer.from(`${r.root}/caf`), Buffer.from([0xe9])]), "");
  r.press("d");
  later();
  rmSync(join(r.root, "a.txt"));
  await r.acted(() => { r.press("d"); later(); });
  assert.match(r.said.at(-1), /nothing deleted: no file is found under the name a\.txt/);
  assert.ok(r.lines().some((line) => line.includes("caf\ufffd")), "it is listed, so a question about its folder counts it");
  // Such a folder is not a file, and what holds it does not claim to know how much goes.
  mkdirSync(Buffer.concat([Buffer.from(`${r.root}/box/`), Buffer.from([0xe9])]), { recursive: true });
  await r.files.walk();
  await r.refresh();
  r.goTo("box");
  r.press("d");
  later();
  await until("it is counted", () => !r.files.walking);
  assert.match(r.detail(), /move box and everything in it to the trash/);
});

test("the detail shows the file's text without what could move the cursor or colour the screen, and reads it again when it changes", async (t) => {
  const r = await rig(t, ["a.txt", "b.bin", "c.txt"]);
  const file = join(r.root, "a.txt");
  writeFileSync(file, "one\x1b[2J\x1b]0;title\x07 two\rthree\tfour\u202e\nlast\n");
  utimesSync(file, 1, 1);
  await r.refresh();
  await until("the text is read", () => /last/.test(r.detail()));
  const raw = r.view.detailPane.render(60).join("\n");
  assert.ok(!raw.includes("\x1b[2J") && !raw.includes("\x1b]0;") && !raw.includes("\r") && !raw.includes("\u202e"));
  assert.match(r.detail(), /one two\s*\n\s*three {4}four/);
  writeFileSync(file, "new words\n");
  await r.refresh();
  await until("the new text is read", () => /new words/.test(r.detail()));
  writeFileSync(join(r.root, "b.bin"), Buffer.from([1, 0, 2]));
  await r.refresh();
  r.press("j");
  await until("the binary file is recognised", () => /No text to show: a binary file/.test(r.detail()));
  r.press("e");
  assert.deepEqual(r.edited, [join(r.root, "b.bin")]);
  r.press("y");
  assert.deepEqual(r.copied, ["b.bin"]);
});

test("`>` starts the tree at a folder, `<` goes up, and the cursor stays where it came from; a folder that goes does not strand the view", async (t) => {
  const r = await rig(t, ["app/build/out.js", "app/main.ts", "z.txt"]);
  r.goTo("app/main.ts");
  r.press(">");
  assert.deepEqual([r.view.startsAt(), r.at()], [join(r.root, "app"), "app/main.ts"]);
  r.press("<");
  assert.deepEqual([r.view.startsAt(), r.at()], [r.root, "app"]);
  r.press("<");
  assert.equal(r.view.startsAt(), r.root, "never above the project");
  r.goTo("app/build");
  r.press(">");
  assert.equal(r.view.startsAt(), join(r.root, "app/build"));
  // The search is of the whole project all the same, and leaving it shows the file where it is.
  r.press("/", ..."z.txt", ENTER, ESC);
  assert.deepEqual([r.view.startsAt(), r.at()], [r.root, "z.txt"]);
  r.goTo("app/build");
  r.press(">");
  rmSync(join(r.root, "app/build"), { recursive: true });
  await r.refresh();
  assert.equal(r.view.startsAt(), join(r.root, "app"));
  assert.ok(r.lines().some((line) => line.includes("main.ts")));
});

test("`i` shows what git ignores, and hides it again", async (t) => {
  const r = await rig(t, ["node_modules/pkg/index.js", "a.txt"], { gitignore: "node_modules/\n" });
  assert.ok(!r.lines().some((line) => line.includes("node_modules")));
  r.press("i");
  assert.ok(r.lines().some((line) => line.includes("node_modules")));
  assert.match(r.alert(), /ignored shown/);
  await until("the project is walked again", () => r.files.complete);
  r.press("/", ..."index.js");
  assert.equal(r.at(), "node_modules/pkg/index.js");
  r.press(ESC, "i");
  assert.ok(!r.lines().some((line) => line.includes("node_modules")));
});

test("the cursor stays on its file while files come and go above it", async (t) => {
  const r = await rig(t, ["b.txt", "c.txt", "d.txt"]);
  r.press("j");
  assert.equal(r.at(), "c.txt");
  writeFileSync(join(r.root, "a.txt"), "new");
  await r.refresh();
  assert.equal(r.at(), "c.txt");
  rmSync(join(r.root, "b.txt"));
  await r.refresh();
  assert.equal(r.at(), "c.txt");
});

test("every row is exactly as wide as the pane from 24 columns up, whatever a name holds", async (t) => {
  const r = await rig(t, ["a/b/c/d/e/f/a-very-long-name-that-does-not-fit-anywhere.ts", "wide/漢字漢字漢字漢字漢字漢字漢字.txt", "x\ny\x1b[31m.txt", ...Array.from({ length: 12 }, (_, index) => `many/f${index}`)], { room: 12 });
  symlinkSync(join(r.root, "a"), join(r.root, "link"));
  await r.table.assign([join(r.root, "many/f0")], "file");
  await r.refresh();
  const widths = (label) => {
    for (let width = 24; width <= 90; width += 1) {
      for (const pane of [r.view.listPane, r.view.detailPane]) for (const line of pane.render(width)) {
        assert.equal(visibleWidth(line), width, `${label} at ${width}: ${JSON.stringify(stripTerminalSequences(line))}`);
        assert.ok(!line.includes("\n"));
      }
    }
  };
  widths("first screen");
  for (let last; r.at() !== last; r.press("j")) { last = r.at(); if (r.view.selectedEntry()?.directory) r.press("l"); }
  await until("a text is read", () => !/reading…/.test(r.detail()));
  widths("all open");
  r.press("d");
  widths("asking");
  r.press("/", ..."f3");
  widths("search");
});
