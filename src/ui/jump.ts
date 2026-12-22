/**
 * Jump mode (§8, Posting's idiom).
 *
 * Posting's jump mode is the fastest way around a screen you already know: one
 * key overlays a label on every place you can go, and one keystroke lands you
 * there. The labels are stable, so they become muscle memory — the same letter
 * is the same destination every time.
 *
 * Ours has the same shape and a fixed alphabet: each view's letter is also its
 * key in `ctrl+o <letter>`, so the overlay is a reminder of the keys rather than
 * a second scheme to learn.
 */
import { matchesKey, type Component, type Focusable } from "@earendil-works/pi-tui";

import { boxed } from "./frame.js";
import { tokens } from "./tokens.js";

export interface JumpTarget {
  /** Single lowercase letter. */
  key: string;
  /** The view it lands on. */
  view: "chat" | "jobs" | "atlas" | "ledger" | "tree" | "context" | "skills";
  label: string;
  description: string;
}

export const JUMP_TARGETS: JumpTarget[] = [
  { key: "c", view: "chat", label: "transcript", description: "the conversation" },
  { key: "j", view: "jobs", label: "jobs", description: "persistent piped processes and live console" },
  { key: "a", view: "atlas", label: "atlas", description: "nodes, links and attachments" },
  { key: "l", view: "ledger", label: "ledger", description: "goals, notes, questions, progress" },
  { key: "t", view: "tree", label: "tree", description: "the project's files: browse, search, read, edit, delete" },
  { key: "x", view: "context", label: "context", description: "what the model reads, and surgery on it" },
  { key: "s", view: "skills", label: "skills", description: "pages you turn on, or call once" },
];

export class JumpOverlay implements Component, Focusable {
  focused = false;
  onClose?: () => void;
  onJump?: (key: string) => void;

  constructor(private readonly targets: JumpTarget[] = JUMP_TARGETS) {}

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+o") || matchesKey(data, "ctrl+c")) {
      this.onClose?.();
      return;
    }
    const key = data.length === 1 ? data.toLowerCase() : "";
    if (this.targets.some((target) => target.key === key)) {
      this.onClose?.();
      this.onJump?.(key);
    }
  }

  invalidate(): void {
    // Stateless.
  }

  render(width: number): string[] {
    const rows = this.targets.map((target) => ` ${tokens.accent(tokens.bold(target.key))}  ${tokens.text(target.label.padEnd(11))}${tokens.muted(target.description)}`);
    return boxed(rows, width, { title: tokens.bold(tokens.text("jump")), keys: ["one letter lands", "esc stays"] }, true);
  }
}
