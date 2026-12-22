/**
 * The chrome (§8, and Posting's layout): the two rows that are not panels.
 *
 *   carto  project  9d40c1        READ ONLY        model · 32,768 · ● working
 *   …the panels…
 *   ^g edit  p pin  a archive                 f1 shortcuts  ^p palette  ^o jump
 *
 * The header states the mode in the spec's own words (§6.1). The view is not
 * named here: its panel's border names it. The footer puts the keys that work
 * where the cursor is on the left, because they are what changes, and the three
 * that work everywhere on the right, where they never move.
 */
import { truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";

import { canvasLine, tokens } from "./tokens.js";

/** The archive is a layer (§3.3), not a screen: the same UI over a different layer. */
export type Layer = "context" | "archive";
/** The books, plus the context itself. `archive` is not here: it is a layer, not a book. */
export type ViewMode = "chat" | "atlas" | "ledger" | "tree" | "context" | "jobs" | "skills";
export type SendMode = "steer" | "after run" | "now";

export interface HeaderState {
  project: string;
  readonly session: { generation: string; state: { contextWindow: number; readOnly: boolean; paused: boolean; pathScope?: "strict" | "relaxed"; sleep?: boolean; sleepSetting?: boolean } };
  modelLabel: string;
  running: boolean;
  /** The session failed (§9): nothing runs until Carto is opened again. */
  failed?: boolean;
}

/**
 * The sleep flag (§10): nothing while the agent has `sleep` and keeps it; else
 * what it has now, and when that changes. The generation keeps its snapshot
 * until the next collapse, so a toggle shows here before the agent sees it.
 */
export function sleepLabel(now: boolean, next: boolean): string {
  if (now && next) return "";
  if (now) return tokens.warn(tokens.bold("NO SLEEP at collapse"));
  return tokens.warn(tokens.bold(next ? "NO SLEEP until collapse" : "NO SLEEP"));
}

export class HeaderView implements Component {
  constructor(private readonly state: HeaderState) {}

  invalidate(): void {
    // Stateless; reads the live session reference.
  }

  render(outer: number): string[] {
    const width = Math.max(1, outer - 2);
    // Three zones, so a long project name can never push the figures around:
    // the mark and the project on the left, the mode in the middle, the model
    // and its capacity on the right. Each zone is cut to fit; nothing overlaps.
    const capacity = this.state.session.state.contextWindow;
    const window = capacity > 0 ? capacity.toLocaleString("en-US") : "window unknown";

    const left = `${tokens.bold(tokens.accent("carto"))}  ${tokens.bold(tokens.text(this.state.project))}  ${tokens.faint(this.state.session.generation.slice(-6))}`;
    // The middle zone carries the states that change what the agent may do: the
    // mode, and the pause (§9). A pause holds the run where it is, so the header
    // says so rather than leaving `working` to imply progress that is not
    // happening.
    const paused = this.state.session.state.paused;
    const middle = [
      this.state.session.state.readOnly ? tokens.warn(tokens.bold("READ ONLY")) : "",
      this.state.session.state.pathScope === "relaxed" ? tokens.warn(tokens.bold("RELAXED")) : "",
      sleepLabel(this.state.session.state.sleep !== false, this.state.session.state.sleepSetting ?? this.state.session.state.sleep !== false),
      paused ? tokens.accent(tokens.bold("PAUSED")) : "",
    ].filter((part) => part !== "").join("  ");
    const status = this.state.failed === true
      ? tokens.warn(tokens.bold("● session failed"))
      : paused
      ? tokens.accent(this.state.running ? "● held" : "● paused")
      : this.state.running
        ? tokens.agent("● working")
        : tokens.faint("○ idle");
    const dot = tokens.faint(" · ");

    // On a narrow terminal the model goes first, then its window: whether the
    // agent is working, and in which mode, is never what is cut.
    const middleWidth = visibleWidth(middle);
    const least = Math.min(24, visibleWidth(left));
    const right = [[tokens.muted(this.state.modelLabel), tokens.muted(window), status].join(dot), [tokens.muted(window), status].join(dot)]
      .find((text) => least + middleWidth + visibleWidth(text) + 4 <= width) ?? status;
    const rightWidth = visibleWidth(right);
    const room = Math.max(8, width - rightWidth - middleWidth - 4);
    const clippedLeft = truncateToWidth(left, room, tokens.faint("…"));
    const gapLeft = Math.max(1, width - rightWidth - middleWidth - visibleWidth(clippedLeft) - 2);
    const beforeMiddle = middle.length === 0 ? "" : middle;
    const leftPart = clippedLeft + " ".repeat(gapLeft) + beforeMiddle;
    const pad = Math.max(1, width - visibleWidth(leftPart) - rightWidth);
    return [canvasLine(` ${leftPart}${" ".repeat(pad)}${right}`, outer)];
  }
}

export interface FooterHint {
  key: string;
  label: string;
  /** Works everywhere: it keeps its place at the right end. */
  always?: boolean;
}

export const SEND_MODES: SendMode[] = ["steer", "after run", "now"];

export function nextSendMode(mode: SendMode): SendMode {
  const index = SEND_MODES.indexOf(mode);
  return SEND_MODES[(index + 1) % SEND_MODES.length] ?? "steer";
}

export function sendModeLabel(mode: SendMode): string {
  return mode === "after run" ? "after the run" : mode;
}

export class FooterView implements Component {
  constructor(private readonly hints: () => FooterHint[]) {}

  invalidate(): void {
    // Stateless; the hint list is rebuilt on every frame.
  }

  render(width: number): string[] {
    const hints = this.hints();
    const draw = (hint: FooterHint): string => `${tokens.accent(hint.key)} ${tokens.muted(hint.label)}`;
    const inner = Math.max(1, width - 2);
    // On a phone's width only the first of them stays: it lists all the others,
    // and the row is for the keys of the view that is open.
    const always = hints.filter((hint) => hint.always === true).slice(0, width < 60 ? 1 : undefined).map(draw).join("  ");
    const here = hints.filter((hint) => hint.always !== true).map(draw);
    const room = inner - visibleWidth(always) - 3;
    // Whole hints only: a key whose verb is cut off says nothing.
    let left = "";
    for (const hint of here) {
      const next = left === "" ? hint : `${left}  ${hint}`;
      if (visibleWidth(next) > room) break;
      left = next;
    }
    const gap = Math.max(1, inner - visibleWidth(left) - visibleWidth(always));
    return [canvasLine(` ${truncateToWidth(`${left}${" ".repeat(gap)}${always}`, inner, tokens.faint("…"))}`, width)];
  }
}
