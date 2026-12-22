/**
 * The command palette (§8, Posting's idiom): summoned, never standing.
 *
 * Uses pi-tui's `Input` + `fuzzyFilter` for search and `SelectList` for cursor
 * navigation, paging, scrolling info, and mouse clicks/wheel. Group names and
 * keybindings ride in each item's inline description so every command stays
 * discoverable in one searchable list.
 */
import {
  fuzzyFilter,
  Input,
  matchesKey,
  SelectList,
  wrapTextWithAnsi,
  type Component,
  type Focusable,
  type SelectItem,
  type SelectListTheme,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

import { keyText } from "./help-panel.js";
import { boxed } from "./frame.js";
import { tokens } from "./tokens.js";

export interface PaletteCommand {
  /** A stable id; the palette never shows it. */
  id: string;
  group: string;
  /** What the command does. For a toggle this is what pressing it does *now*. */
  label: string;
  /** The key that does the same thing, if there is one. */
  key?: string;
  hint?: string;
  run(): void;
}

export const selectTheme: SelectListTheme = {
  selectedPrefix: (text) => tokens.accent(text),
  selectedText: (text) => tokens.bold(tokens.text(text)),
  description: (text) => tokens.muted(text),
  scrollInfo: (text) => tokens.muted(text),
  noMatch: (text) => tokens.muted(text),
};

const MAX_VISIBLE = 9;
/** Rows above the SelectList: the top edge, the input, a blank. */
const HEADER_ROWS = 3;
/** Cells left of it: the border and one of air. */
const LEFT_CELLS = 2;

export class Palette implements Component, Focusable {
  focused = false;
  onClose?: () => void;

  private readonly input = new Input({ prompt: "› ", placeholder: "type a command" });
  private readonly byId: Map<string, PaletteCommand>;
  private list: SelectList;

  constructor(private readonly commands: PaletteCommand[]) {
    this.byId = new Map(commands.map((command) => [command.id, command]));
    this.list = this.buildList("");
    this.input.onSubmit = () => this.runSelected();
    this.input.onEscape = () => this.onClose?.();
  }

  private buildList(query: string): SelectList {
    const matched =
      query.trim().length === 0
        ? [...this.commands]
        : fuzzyFilter(this.commands, query, (command) => `${command.group} ${command.label} ${command.key ?? ""} ${command.hint ?? ""}`);
    const items: SelectItem[] = matched.map((command) => ({
      value: command.id,
      label: command.label,
      description: command.key === undefined ? command.group : `${command.group} · ${keyText(command.key)}`,
    }));
    const list = new SelectList(items, MAX_VISIBLE, selectTheme, {
      minPrimaryColumnWidth: 20,
      maxPrimaryColumnWidth: 44,
    });
    list.onSelect = (item) => {
      this.onClose?.();
      this.byId.get(item.value)?.run();
    };
    list.onCancel = () => this.onClose?.();
    return list;
  }

  private runSelected(): void {
    const item = this.list.getSelectedItem();
    this.onClose?.();
    if (item !== null) this.byId.get(item.value)?.run();
  }

  handleInput(data: string): void {
    this.input.focused = this.focused;
    if (matchesKey(data, "up") || matchesKey(data, "ctrl+p")) {
      this.list.handleInput("\x1b[A");
      return;
    }
    if (matchesKey(data, "down") || matchesKey(data, "ctrl+n")) {
      this.list.handleInput("\x1b[B");
      return;
    }
    if (matchesKey(data, "pageUp") || matchesKey(data, "pageDown")) {
      this.list.handleInput(data);
      return;
    }
    if (matchesKey(data, "enter")) {
      this.runSelected();
      return;
    }
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      this.onClose?.();
      return;
    }
    this.input.handleInput(data);
    this.list = this.buildList(this.input.getValue());
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.y < HEADER_ROWS) return undefined;
    return this.list.handleMouse({ ...event, x: event.x - LEFT_CELLS, y: event.y - HEADER_ROWS, width: event.width - LEFT_CELLS * 2 });
  }

  invalidate(): void {
    this.list.invalidate();
  }

  render(width: number): string[] {
    const inner = Math.max(1, width - LEFT_CELLS * 2);
    return boxed(
      [` ${this.input.render(inner).join("")}`, "", ...this.list.render(inner).map((row) => ` ${row}`)],
      width,
      { title: tokens.bold(tokens.text("commands")), keys: tokens.faint("enter runs · esc closes") },
      true,
    );
  }
}

/**
 * A question that waits for a typed word, in a panel whose title is the
 * question. What is lost or kept is wrapped, never cut: the end of the sentence
 * can be the part that says what stays.
 */
function confirmation(question: string, lines: readonly string[], input: Input, invalid: string | undefined, width: number): string[] {
  const inner = Math.max(1, width - 4);
  return boxed(
    ["", ...lines.flatMap((line) => wrapTextWithAnsi(line, inner)), "", input.render(inner).join(""), ...(invalid === undefined ? [] : [tokens.danger(invalid)]), ""].map((line) => ` ${line}`),
    width,
    { title: tokens.bold(tokens.danger(question)), keys: tokens.faint("enter confirms · esc cancels") },
    true,
  );
}

/** Confirm that the editor will write to an actual source file. */
export class SourceEditConfirmation implements Component, Focusable {
  focused = false;
  onClose?: () => void;
  onConfirm?: () => void;
  private readonly input = new Input({ prompt: "> ", placeholder: "type EDIT to confirm" });
  private invalid = false;

  constructor(private readonly path: string) {
    this.input.onEscape = () => this.onClose?.();
    this.input.onSubmit = (value) => { if (value === "EDIT") this.onConfirm?.(); else this.invalid = true; };
  }
  handleInput(data: string): void {
    if (matchesKey(data, "ctrl+c")) { this.onClose?.(); return; }
    this.input.focused = this.focused;
    this.input.handleInput(data);
  }
  invalidate(): void { this.input.invalidate(); }
  render(width: number): string[] {
    this.input.focused = this.focused;
    return confirmation("Edit the underlying source file?", [
      tokens.bold(this.path),
      "Changes in your editor affect the source, not a copy.",
      "Carto source changes may need a rebuild or reinstall and restart.",
      "Type EDIT and press enter; escape cancels.",
    ], this.input, this.invalid ? "Type EDIT exactly, or press escape to cancel." : undefined, width);
  }
}

/** A destructive action requires an explicit typed word, not a selected default. */
export class WipeConfirmation implements Component, Focusable {
  focused = false;
  onClose?: () => void;
  onConfirm?: () => void;
  private readonly input = new Input({ prompt: "> ", placeholder: "type WIPE to confirm" });
  private invalid = false;

  constructor(private readonly project: string) {
    this.input.onEscape = () => this.onClose?.();
    this.input.onSubmit = (value) => {
      if (value === "WIPE") this.onConfirm?.();
      else this.invalid = true;
    };
  }

  handleInput(data: string): void {
    if (matchesKey(data, "ctrl+c")) { this.onClose?.(); return; }
    this.input.focused = this.focused;
    this.input.handleInput(data);
  }
  invalidate(): void { this.input.invalidate(); }
  render(width: number): string[] {
    this.input.focused = this.focused;
    return confirmation("Permanently wipe this project's Carto session?", [
      `Project: ${tokens.bold(this.project)}`,
      "Deletes all .brain data: Brain, archive, history, project settings and",
      "the scratch folder .scratch/carto. Project files and global config stay.",
      "A fresh session opens. Close other Carto instances for this project first.",
      "Cannot be undone. Type WIPE and press enter; esc cancels.",
    ], this.input, this.invalid ? "Type WIPE exactly, or press esc to cancel." : undefined, width);
  }
}

export class ClearScratchConfirmation implements Component, Focusable {
  focused = false;
  onClose?: () => void;
  onConfirm?: () => void;
  private readonly input = new Input({ prompt: "> ", placeholder: "type CLEAR to confirm" });
  private invalid = false;

  constructor(private readonly project: string) {
    this.input.onEscape = () => this.onClose?.();
    this.input.onSubmit = (value) => {
      if (value === "CLEAR") this.onConfirm?.();
      else this.invalid = true;
    };
  }

  handleInput(data: string): void {
    if (matchesKey(data, "ctrl+c")) { this.onClose?.(); return; }
    this.input.focused = this.focused;
    this.input.handleInput(data);
  }
  invalidate(): void { this.input.invalidate(); }
  render(width: number): string[] {
    this.input.focused = this.focused;
    return confirmation("Clear the agent's scratch folder?", [
      `Project: ${tokens.bold(this.project)}`,
      "Deletes everything in .scratch/carto — the agent's probes, captured",
      "output and spill files — and recreates the folder empty.",
      "Project files stay.",
      "Type CLEAR and press enter; esc cancels.",
    ], this.input, this.invalid ? "Type CLEAR exactly, or press esc to cancel." : undefined, width);
  }
}
