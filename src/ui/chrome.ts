// -> ADR-0011 -- §15: the two rows that are not panels
import { truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";

import { canvasLine, tokens } from "./tokens.js";

// -> SPEC.md -- §3.3: the archive is the same UI over a different layer, not a screen
export type Layer = "context" | "archive";
/** What the workspace can show. `archive` is not here: it is a layer. */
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

// -> SPEC.md -- §10: a toggle changes nothing for the agent until the next collapse
/** `now` is what the generation has, `next` is the setting. Empty while the agent has `sleep` and keeps it. */
export function sleepLabel(now: boolean, next: boolean): string {
  if (now && next) return "";
  if (now) return tokens.warn(tokens.bold("NO SLEEP at collapse"));
  return tokens.warn(tokens.bold(next ? "NO SLEEP until collapse" : "NO SLEEP"));
}

export class HeaderView implements Component {
  constructor(private readonly state: HeaderState) {}

  invalidate(): void {
  }

  render(outer: number): string[] {
    const width = Math.max(1, outer - 2);
    // -> ADR-0011 -- §15: three zones, so a long project name never pushes the figures around
    const capacity = this.state.session.state.contextWindow;
    const window = capacity > 0 ? capacity.toLocaleString("en-US") : "window unknown";

    const left = `${tokens.bold(tokens.accent("carto"))}  ${tokens.bold(tokens.text(this.state.project))}  ${tokens.faint(this.state.session.generation.slice(-6))}`;
    // -> ADR-0011 -- §15: `working` would imply progress that a pause holds back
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

    // -> SPEC.md -- §8: the model goes first, then its window, never the mode or the state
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
  }

  render(width: number): string[] {
    const hints = this.hints();
    const draw = (hint: FooterHint): string => `${tokens.accent(hint.key)} ${tokens.muted(hint.label)}`;
    const inner = Math.max(1, width - 2);
    // -> ADR-0011 -- §15: the first is the shortcuts, which list all the others
    const always = hints.filter((hint) => hint.always === true).slice(0, width < 60 ? 1 : undefined).map(draw).join("  ");
    const here = hints.filter((hint) => hint.always !== true).map(draw);
    const room = inner - visibleWidth(always) - 3;
    // -> ADR-0011 -- §15: a key whose verb is cut off says nothing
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
