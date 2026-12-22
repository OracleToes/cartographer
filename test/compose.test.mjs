import assert from "node:assert/strict";
import test from "node:test";

import { TuiAltScreen } from "@earendil-works/pi-tui";
import { composeInEditor, ctrlC, editSourceFile, resumeAfterEditor, CTRL_C_ARM_WINDOW_MS, editorCommand } from "../dist/ui/compose.js";

test("the editor is $VISUAL first, then $EDITOR, then vi — and a blank one is no editor at all", () => {
  assert.deepEqual(editorCommand({}), { command: "vi", args: [] }, "the conventional fallback");
  assert.deepEqual(editorCommand({ EDITOR: "nvim" }), { command: "nvim", args: [] });
  assert.deepEqual(
    editorCommand({ EDITOR: "nano", VISUAL: "code" }),
    { command: "code", args: [] },
    "$VISUAL is the one meant for a full-screen editor, so it wins",
  );
  assert.deepEqual(
    editorCommand({ EDITOR: "code --wait" }),
    { command: "code", args: ["--wait"] },
    "arguments after the command are kept",
  );
  // A path with spaces is why the command is split like a shell and not on
  // whitespace alone.
  assert.deepEqual(editorCommand({ EDITOR: "'/Applications/Sublime Text/subl' -w" }), {
    command: "/Applications/Sublime Text/subl",
    args: ["-w"],
  });
  assert.deepEqual(editorCommand({ EDITOR: '"/opt/my editor/ed" -n --title="a b"' }), {
    command: "/opt/my editor/ed",
    args: ["-n", "--title=a b"],
  });
  // Set to whitespace: the person configured an editor and it is not one. The
  // honest answer is that there is none, not a silent `vi`.
  assert.equal(editorCommand({ EDITOR: "   " }), undefined);
});

test("the editor's file comes back as the prompt; a failure says why and keeps the old text", async () => {
  // A real program, so the spawn, the temporary file, and the read-back are all
  // exercised rather than mocked. It rewrites the file it is handed.
  const [writes, untouched, failing, writtenDespiteFailure, missing, none] = await Promise.all([
    composeInEditor("half a thought", { env: { EDITOR: `sh -c 'printf "the whole thought" > "$1"' sh` } }),
    composeInEditor("as it was", { env: { EDITOR: "true" } }),
    composeInEditor("keep me", { env: { EDITOR: "sh -c 'exit 3'" } }),
    composeInEditor("keep me", { env: { EDITOR: `sh -c 'printf saved > "$1"; exit 3' sh` } }),
    composeInEditor("keep me", { env: { EDITOR: "carto-no-such-editor-xyz" } }),
    composeInEditor("keep me", { env: { EDITOR: "" } }),
  ]);
  assert.equal(writes.ok, true, `the editor ran: ${JSON.stringify(writes)}`);
  assert.equal(writes.ok && writes.text, "the whole thought");
  assert.equal(writes.ok && writes.command, "sh");

  // The same editor, but it leaves the file alone: the text is unchanged, which
  // is how the caller knows not to touch the prompt.
  assert.equal(untouched.ok, true);
  assert.equal(untouched.ok && untouched.text, "as it was");

  // A failing editor that wrote nothing: refused, with the reason, and no text
  // pretending to be an edit.
  assert.equal(failing.ok, false);
  assert.match(failing.ok ? "" : failing.error, /exited 3/);
  assert.equal(writtenDespiteFailure.ok, true, "a nonzero exit must not discard saved text");
  assert.equal(writtenDespiteFailure.ok && writtenDespiteFailure.text, "saved");

  // A command that does not exist is a failure, not a crash.
  assert.equal(missing.ok, false);

  assert.equal(none.ok, false);
  assert.match(none.ok ? "" : none.error, /no editor set/);
});

test("returning from the editor redraws even when a frame was stranded while stopped", async () => {
  let output = "";
  const terminal = {
    columns: 40, rows: 8, kittyProtocolActive: false,
    start() {}, stop() {}, async drainInput() {},
    write(data) { output += data; },
    moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {},
    clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {},
  };
  const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false });
  tui.setLayoutRoot({ invalidate() {}, render() { return ["the workspace is back"]; } });
  try {
    tui.start();
    tui.renderNow(true);
    for (const timing of ["before stop", "while stopped"]) {
      if (timing === "before stop") tui.requestRender();
      tui.stop({ preserveScreen: true });
      if (timing === "while stopped") tui.requestRender();
      // Let pi's scheduled callback observe the stopped TUI and return. The
      // pending request remains, exactly as it can during a long editor session.
      await new Promise((resolve) => setImmediate(resolve));
      output = "";
      resumeAfterEditor(tui);
      await new Promise((resolve) => setImmediate(resolve));
      assert.match(output, /the workspace is back/, `${timing}: the terminal receives a fresh frame`);
      assert.ok(tui.getScreenLines().some((line) => line.includes("the workspace is back")));
    }
  } finally {
    tui.stop({ preserveScreen: true });
  }
});

test("source editing writes the actual file and reports errors", async () => {
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "carto-source-"));
  const file = join(dir, "source.txt");
  try {
    writeFileSync(file, "original");
    const result = await editSourceFile(file, { EDITOR: `sh -c 'printf edited > "$1"' sh` });
    assert.equal(result.ok, true);
    assert.equal(readFileSync(file, "utf8"), "edited");
    const failed = await editSourceFile(file, { EDITOR: "sh -c 'exit 2'" });
    assert.equal(failed.ok, false);
    assert.match(failed.error, /source may have been changed/);
    const missing = join(dir, "caf\ufffd.txt");
    assert.match((await editSourceFile(missing, { EDITOR: "touch" })).error, /not valid UTF-8/);
    assert.throws(() => readFileSync(missing), "and none is made");
    assert.match((await editSourceFile(join(dir, "gone.txt"), { EDITOR: "touch" })).error, /there is no file/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Ctrl-C clears a line with text, arms on an empty one, and leaves on the second press inside the window", () => {
  const at = 1_000;
  // Text on the line: cleared, and the arming is left exactly as it was.
  assert.deepEqual(ctrlC({ typed: "half a sentence", armedAt: undefined, now: at }), {
    outcome: { action: "cleared" },
    armedAt: undefined,
  });
  // Whitespace is not text: an empty prompt with a stray space still arms.
  assert.deepEqual(ctrlC({ typed: "   ", armedAt: undefined, now: at }).outcome, {
    action: "armed",
    windowMs: CTRL_C_ARM_WINDOW_MS,
  });
  // First press on an empty line: armed, and remembered.
  const first = ctrlC({ typed: "", armedAt: undefined, now: at });
  assert.equal(first.outcome.action, "armed");
  assert.equal(first.armedAt, at);
  // Second press inside the window: leave.
  assert.deepEqual(ctrlC({ typed: "", armedAt: at, now: at + 1_000 }).outcome, { action: "quit" });
  // Second press after it: not a quit — the arming lapsed, and this press arms again.
  const lapsed = ctrlC({ typed: "", armedAt: at, now: at + CTRL_C_ARM_WINDOW_MS + 1 });
  assert.equal(lapsed.outcome.action, "armed");
  assert.equal(lapsed.armedAt, at + CTRL_C_ARM_WINDOW_MS + 1);
  // A clear between the two presses does not spend the arming: the person was
  // typing again, and the quit they asked for was never made.
  const cleared = ctrlC({ typed: "typing again", armedAt: at, now: at + 500 });
  assert.equal(cleared.outcome.action, "cleared");
  assert.equal(cleared.armedAt, at, "the arming is untouched by a clear");
});
