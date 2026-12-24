// -> ADR-0010 -- §2: one list; every binding, the footer, `f1` and the palette come from it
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
  /** Shown after the label in `f1`; the palette does not show it, but its search reads it. */
  hint?: string;
  /** Not drawn in the footer even when available. */
  quiet?: boolean;
  /** A held key does not run it again, where the terminal tells a repeat from a press. */
  once?: boolean;
  /** Whether the command does anything where the cursor is now. */
  available(): boolean;
  run(): void;
}

const isGeneral = (command: Command): boolean => command.key === "escape" || command.key?.startsWith("ctrl+") === true;

// -> ADR-0010 -- §5: a run can start by itself, before the watch tells of it
export function stopCommand(run: () => void): Command {
  return { id: "stop", group: "the run", label: "stop the run", brief: "stop", key: "ctrl+x", run, available: () => true };
}

// -> ADR-0010 -- §7: these are acts of the app, not messages to the agent
/** What `/copy` or `/copy-session` copies; undefined for any other line. */
export function copySlashCommand(message: string): "transcript" | "session" | undefined {
  if (message === "/copy") return "transcript";
  if (message === "/copy-session") return "session";
  return undefined;
}

// -> ADR-0010 -- §3: a view that is not asked here never gets its `esc`
/** `leave` runs on `esc` when a view is open (`elsewhere`) that has nothing of its own to undo (`holds`). */
export function backCommand(leave: () => void, elsewhere: () => boolean, holds: () => boolean): Command {
  return { id: "back", brief: "back", group: "anywhere", label: "back to the transcript", key: "escape", run: leave, available: () => elsewhere() && !holds() };
}

// -> ADR-0010 -- §3: text entry and empty views keep their own keys
/** The `y` command; not available while `selection` gives undefined. */
export function copySelectionCommand(selection: () => string | undefined, copy: (text: string) => void): Command {
  return {
    id: "copy-selection", group: "the record", label: "copy selected item", brief: "copy",
    hint: "full selected item, even when folded; tree copies its path", key: "y",
    available: () => selection() !== undefined,
    run: () => { const text = selection(); if (text !== undefined) copy(text); },
  };
}

// -> ADR-0010 -- §2: `matchesKey` is the only matcher, so nothing can disagree about a key
export class Registry {
  constructor(private readonly commands: Command[]) {}

  all(): readonly Command[] {
    return this.commands;
  }

  /** Commands that would do something right now, in declaration order; one whose `available` throws is left out. */
  active(): Command[] {
    return this.commands.filter((command) => {
      try {
        return command.available();
      } catch {
        return false;
      }
    });
  }

  // -> ADR-0010 -- §2: the row is cut at its end, so plain keys come first
  /** The active commands that want to be in the footer; of two with the same key, the one the key runs. */
  footer(): Command[] {
    const taken = new Set<KeyId>();
    return this.active().filter((command) => {
      if (command.key === undefined || taken.has(command.key)) return false;
      taken.add(command.key);
      return command.quiet !== true;
    }).sort((left, right) => Number(isGeneral(left)) - Number(isGeneral(right)));
  }

  /** True when a command took the key, also when `once` kept a held key from running it again. */
  dispatch(data: string): boolean {
    // -> ADR-0010 -- §3: a terminal may also tell when a key is let go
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

export const commandLabel = (command: Command): string => command.label;
