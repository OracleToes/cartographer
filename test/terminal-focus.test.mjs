// The sign that the terminal has the keys. The break this names: a panel that
// stays lit in a window the person has left, or stays dark in the one they are in.
import test from "node:test";
import assert from "node:assert/strict";
import { Input } from "@earendil-works/pi-tui";
import { PaneScrollView, boxed, panel, scrolling } from "../dist/ui/frame.js";
import { Screen, focusSaid } from "../dist/ui/screen.js";
import { hasTerminalFocus, selectedLine, setTerminalFocus, tokens } from "../dist/ui/tokens.js";

const none = () => {};
const IN = "\x1b[I";
const OUT = "\x1b[O";
const ink = (paint) => paint("│").split("│")[0];
const [LIT, QUIET] = [ink(tokens.accent), ink(tokens.rule)];
const plain = (text) => text.replace(/\x1b\[[0-9;?]*[a-zA-Z]|\x1b\]8;;\x07/g, "");

/** A panel of selectable rows and a field that takes text, on a screen that records what is written. */
async function rig(t, more = 0) {
  let input;
  let written = "";
  const terminal = {
    start: (onInput) => { input = onInput; }, stop: none, write: (data) => { written += data; }, columns: 40, rows: 8, moveBy: none, hideCursor: none, showCursor: none,
    clearLine: none, clearFromCursor: none, clearScreen: none, setTitle: none, setProgress: none, drainInput: async () => {}, kittyProtocolActive: false,
  };
  const tui = new Screen(terminal, {});
  const field = new Input();
  field.setValue("typed");
  const rows = { invalidate: none, render: (width) => [selectedLine("chosen", width), ...field.render(width), ...new Array(more).fill("more")] };
  const focused = () => true;
  tui.setLayoutRoot(panel({ text: () => ({ title: "list" }), focused, body: [scrolling(new PaneScrollView(rows, { focused }))], rows: () => 8 }));
  tui.start();
  t.after(() => { tui.stop(); setTerminalFocus(true); });
  const drawn = async (act = none) => {
    written = "";
    act();
    // Until the frame is drawn, not only for a time: on a loaded machine the time is over first.
    do await new Promise((done) => setTimeout(done, 40)); while (tui.renderRequested || tui.renderTimer);
    return written;
  };
  return { tui, field, drawn, press: (data) => drawn(() => input(data)), first: await drawn(() => tui.requestRender(true)) };
}

test("without the keys the panel, its selected row and the cursor are quiet, and no text moves", async (t) => {
  const { press, first } = await rig(t);
  const fill = (row) => row.split("chosen")[0];
  const chosen = (screen, lit) => { setTerminalFocus(lit); const same = screen.includes(fill(selectedLine("chosen", 38))); return same; };
  assert.ok(first.includes(LIT) && !first.includes(QUIET) && first.includes("\x1b[7m"), "lit from the start: a terminal that reports nothing stays so");

  const away = await press(OUT);
  assert.equal(hasTerminalFocus(), false);
  // Every row holds a border, so every row is drawn again: none may keep the old colour.
  assert.ok(away.includes(QUIET) && !away.includes(LIT), "no part of the border stays lit");
  assert.ok(/\x1b\[4m.\x1b\[24m/.test(away) && !away.includes("\x1b[7m"), "the cursor is a line under its character");
  assert.ok(chosen(away, false) && !chosen(away, true), "the selected row has its quieter tint");
  setTerminalFocus(false);
  assert.equal(plain(away), plain(first), "the same text in the same places");

  const back = await press(IN);
  assert.ok(back.includes(LIT) && !back.includes(QUIET) && back.includes("\x1b[7m"));
  assert.equal(await press(IN), "", "the same report again draws nothing");
});

test("the thumb of a list that scrolls is quiet with the border it is part of", async (t) => {
  const { press, first } = await rig(t, 30);
  assert.ok(first.includes("┃"), "there is a thumb");
  const away = await press(OUT);
  assert.ok(away.includes("┃") && !away.includes(LIT));
});

test("an open popup is quiet too", () => {
  const popup = () => boxed(["text"], 20, { title: "jump" }, true).join("\n");
  const lit = popup();
  setTerminalFocus(false);
  try {
    assert.ok(lit.includes(LIT) && !popup().includes(LIT) && popup().includes(QUIET));
  } finally { setTerminalFocus(true); }
});

test("a key pressed here ends a lost report; the mouse, a paste, a reply or a key let go does not", async (t) => {
  const { press, tui, field } = await rig(t);
  for (const data of ["\x1b[<35;3;4M", "\x1b[200~x\x1b[201~", "\x1b[?62;c", "\x1b]11;rgb:00/00/00\x07", "\x1b[57441;1:3u", "\x1b[97;1:3u"]) {
    await press(OUT);
    await press(data);
    assert.equal(hasTerminalFocus(), false, JSON.stringify(data));
    assert.equal(focusSaid(data), undefined);
  }
  tui.setFocus(field);
  for (const typed of ["é", "日", "\x1b[A", "j"]) {
    await press(OUT);
    await press(typed);
    assert.equal(hasTerminalFocus(), true, JSON.stringify(typed));
  }
  assert.ok(field.getValue().includes("j"), "and the key still does what it does");
  // Back from an editor that had the terminal: what happened there was not reported.
  await press(OUT);
  tui.stop();
  tui.start();
  assert.equal(hasTerminalFocus(), true);
});

test("a message that comes while an editor has the terminal is shown on the way back, the newest ones only", async (t) => {
  const { tui, drawn } = await rig(t);
  const messages = ["first", "second", "third", "Editor closed"];
  tui.stop();
  for (const text of messages) tui.flash(text, 5_000);
  const back = plain(await drawn(() => { tui.start(); tui.requestRender(true); }));
  for (const text of ["second", "third", "Editor closed"]) assert.ok(back.includes(text), text);
  assert.ok(!back.includes("first"));
  assert.ok(plain(await drawn(() => tui.flash("later", 5_000))).includes("later"), "and a message after that is shown at once");
});
