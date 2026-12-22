/**
 * The command registry (§8, Posting's idiom).
 *
 * Posting has one list of actions per screen; every binding, the footer bar,
 * the `f1` help panel and the `^p` palette are all projections of that one
 * list. That is why a key you learn in the palette is the key that works, and
 * why the panel cannot drift from the app. Carto does the same:
 *
 * - a key declared here is matched here, in declaration order;
 * - the footer is drawn from the commands that are `available` where the cursor
 *   is, most useful first;
 * - `f1` lists *every* command, grouped, with its key — including the ones the
 *   footer has no room for;
 * - the palette lists the same commands, optionally renamed at the moment it
 *   opens (`Layout: stacked` ↔ `side by side`).
 *
 * Commands whose key is `undefined` are palette-only (a layout or a mode that
 * has no keypress of its own). A command's `label` is written as a verb phrase
 * so a footer reads like a sentence when skimmed.
 */
import { isKeyRelease, isKeyRepeat, matchesKey, type KeyId } from "@earendil-works/pi-tui";

export interface Command {
  /** Stable id, used by the palette and by tests; never shown. */
  id: string;
  /** The group its `f1` row and palette row sit under. */
  group: string;
  /** What the command does, worded to read under a key in the footer. */
  label: string;
  /** The label in a word or two, for the footer, where the row is shared; the label itself when left out. */
  brief?: string;
  /** `undefined` for a palette-only command. */
  key?: KeyId;
  /** Shown in `f1` and the palette between the key and the label when it is not obvious. */
  hint?: string;
  /** Not drawn in the footer even when available (help travels in the palette). */
  quiet?: boolean;
  /** A held key does not run it again, where the terminal tells a repeat from a press. */
  once?: boolean;
  /** Whether the command does anything where the cursor is now. */
  available(): boolean;
  run(): void;
}

const isGeneral = (command: Command): boolean => command.key === "escape" || command.key?.startsWith("ctrl+") === true;

/** Stop must remain dispatchable even before an autonomous run's watch arrives. */
export function stopCommand(run: () => void): Command {
  return { id: "stop", group: "the run", label: "stop the run", brief: "stop", key: "ctrl+x", run, available: () => true };
}

/** The documented copy slash commands are local actions, not messages to the agent. */
export function copySlashCommand(message: string): "transcript" | "session" | undefined {
  if (message === "/copy") return "transcript";
  if (message === "/copy-session") return "session";
  return undefined;
}

/**
 * `esc` leaves a view for the transcript, unless the view has something of its
 * own to undo first: then the key goes to the view. The registry sees every key
 * before the view does, so a view that is not asked here never gets its `esc`.
 */
export function backCommand(leave: () => void, elsewhere: () => boolean, holds: () => boolean): Command {
  return { id: "back", brief: "back", group: "anywhere", label: "back to the transcript", key: "escape", run: leave, available: () => elsewhere() && !holds() };
}

/** Copy a semantic selection, leaving text entry and empty views to their own keys. */
export function copySelectionCommand(selection: () => string | undefined, copy: (text: string) => void): Command {
  return {
    id: "copy-selection", group: "the record", label: "copy selected item", brief: "copy",
    hint: "full selected item, even when folded; tree copies its path", key: "y",
    available: () => selection() !== undefined,
    run: () => { const text = selection(); if (text !== undefined) copy(text); },
  };
}

/**
 * Every key a command claims. `matchesKey` is the only matcher used, so the
 * footer, `f1` and the input router cannot disagree about what a key is.
 */
export class Registry {
  constructor(private readonly commands: Command[]) {}

  all(): readonly Command[] {
    return this.commands;
  }

  /** Commands that would do something right now, in declaration order. */
  active(): Command[] {
    return this.commands.filter((command) => {
      try {
        return command.available();
      } catch {
        return false;
      }
    });
  }

  /**
   * The footer: the active commands that want to be in it. Where two share a
   * key, only the first is listed, because it is the one the key runs. A plain
   * key acts on what is under the cursor, so plain keys come before the
   * `ctrl` ones, which mostly work anywhere: the row is cut at its end.
   */
  footer(): Command[] {
    const taken = new Set<KeyId>();
    return this.active().filter((command) => {
      if (command.key === undefined || taken.has(command.key)) return false;
      taken.add(command.key);
      return command.quiet !== true;
    }).sort((left, right) => Number(isGeneral(left)) - Number(isGeneral(right)));
  }

  /** Match a keystroke. Returns true when a command consumed it. */
  dispatch(data: string): boolean {
    // A terminal with the Kitty protocol also tells when a key is let go. pi-tui
    // drops that for a component, but this runs before it: it is not a press.
    if (isKeyRelease(data)) return false;
    for (const command of this.commands) {
      if (command.key === undefined) continue;
      if (!matchesKey(data, command.key)) continue;
      let available = false;
      try {
        available = command.available();
      } catch {
        available = false;
      }
      if (!available) continue; // another command on this key may be available in the active view
      if (command.once !== true || !isKeyRepeat(data)) command.run();
      return true;
    }
    return false;
  }
}

/** The label a command carries right now, for the palette: a toggling command says what pressing it does. */
export const commandLabel = (command: Command): string => command.label;
