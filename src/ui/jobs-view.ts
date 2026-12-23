/**
 * The `jobs` book (§8): live view and interactive console for persistent piped
 * processes (`J1`, `J2`, …).
 *
 * Shared live with the agent: every line the agent sends echoes here (`> …`),
 * and every line the person types here goes to the child's stdin and shows up
 * on the agent's next `bash` call into that job / `<carto-state>` unread count.
 *
 * Follows the split-pane shape of `AtlasView` and `LedgerView`: a header row,
 * a job list on the left, live scrollable output on the right, and a bottom
 * input bar for stdin or starting a new command.
 */
import {
  Input,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  
  type Component,
  type Focusable,
  type ScrollView,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

import { formatExit, type JobLine, type JobSnapshot } from "../runtime/jobs.js";
import { boxed, type PanelText } from "./frame.js";
import { wrapText } from "./selection.js";
import { canvasLine, columnWidth, padColumn, selectedLine, tokens } from "./tokens.js";

export type JobsInputMode = "browse" | "send" | "start";

const GUTTER = " ";

function statusBadge(job: JobSnapshot): string {
  if (job.status === "running") {
    return job.unreadLines > 0
      ? tokens.warn(`● running · ${job.unreadLines} unread`)
      : tokens.agent("● running");
  }
  const code = formatExit(job.exitCode, job.exitSignal);
  const left = job.leftovers > 0 ? ` · ${job.leftovers} program${job.leftovers === 1 ? "" : "s"} left` : "";
  return job.exitCode === 0 && job.exitSignal === null
    ? tokens.muted(`○ exited(${code})${left}`)
    : tokens.danger(`○ exited(${code})${left}`);
}

function shortStatus(job: JobSnapshot): string {
  if (job.status === "running") {
    return job.unreadLines > 0 ? tokens.warn(`● ${job.unreadLines}`) : tokens.agent("●");
  }
  return tokens.faint(`○ ${formatExit(job.exitCode, job.exitSignal)}`);
}

function renderJobLine(line: JobLine): string {
  if (line.kind === "stdin") return `${tokens.accent(">")} ${tokens.text(line.text)}`;
  if (line.kind === "stderr") return `${tokens.danger("[stderr]")} ${tokens.text(line.text)}`;
  if (line.kind === "system") return tokens.muted(`· ${line.text}`);
  return tokens.text(line.text);
}

export class JobsView implements Component, Focusable {
  focused = false;
  onBack?: () => void;
  onFocus?: () => void;
  onChange?: () => void;
  onStart?: (command: string) => void;
  onSend?: (handle: string, input: string) => void;
  onSignal?: (handle: string, signal: "SIGINT" | "SIGTERM") => void;
  onStop?: (handle: string) => void;

  private jobs: JobSnapshot[] = [];
  private selectedHandle: string | undefined;
  private mode: JobsInputMode = "browse";
  private readonly input = new Input();
  private listScroll?: ScrollView;
  private detailScroll?: ScrollView;
  private rowHandles: Array<string | undefined> = [];
  private lastOutputKey = "";

  readonly listPane: Component;
  readonly detailPane: Component;
  readonly inputPane: Component;

  constructor() {
    this.input.onSubmit = (value) => {
      if (this.mode === "start") {
        const command = value.trim();
        this.input.setValue("");
        this.mode = "browse";
        this.input.focused = false;
        if (command.length > 0) this.onStart?.(command);
        this.onChange?.();
        return;
      }
      if (this.mode === "send") {
        const current = this.selectedJob();
        this.input.setValue("");
        if (current !== undefined && current.status === "running") {
          this.onSend?.(current.handle, value);
        }
        this.onChange?.();
      }
    };
    this.input.onEscape = () => {
      this.exitTyping();
    };

    this.listPane = {
      invalidate: () => undefined,
      render: (width: number) => this.renderList(width),
      handleMouse: (event: TuiMouseEvent) => this.handleListMouse(event),
    };
    this.detailPane = {
      invalidate: () => undefined,
      render: (width: number) => this.renderDetail(width),
      handleMouse: (event: TuiMouseEvent) => {
        if (event.type === "press") {
          this.onFocus?.();
          return undefined;
        }
        return undefined;
      },
    };
    this.inputPane = {
      invalidate: () => undefined,
      render: (width: number) => this.renderInputBar(width),
      handleMouse: (event: TuiMouseEvent) => {
        if (event.type === "click") {
          this.onFocus?.();
          if (this.mode === "browse") {
            if (this.selectedJob()?.status === "running") this.enterSend();
            else this.enterStart();
          }
          return { handled: true, render: true };
        }
        return undefined;
      },
    };
  }

  attachScrolls(listScroll: ScrollView, detailScroll: ScrollView): void {
    this.listScroll = listScroll;
    this.detailScroll = detailScroll;
  }

  isTyping(): boolean {
    return this.mode !== "browse";
  }

  inputMode(): JobsInputMode {
    return this.mode;
  }

  selectedJob(): JobSnapshot | undefined {
    if (this.jobs.length === 0) return undefined;
    const found = this.selectedHandle === undefined
      ? undefined
      : this.jobs.find((job) => job.handle === this.selectedHandle);
    return found ?? this.jobs[0];
  }

  /** The selected job and its retained output, including an unfinished line. */
  selectedText(): string | undefined {
    const job = this.selectedJob();
    if (job === undefined) return undefined;
    const output = job.lines.map((line) => line.text).join("\n");
    return `${job.handle} ${job.label} (${job.status})\n$ ${job.command}\n${output}${output.length > 0 && job.pendingPartial.length > 0 ? "\n" : ""}${job.pendingPartial}`;
  }

  selectedHandleName(): string | undefined {
    return this.selectedJob()?.handle;
  }

  setData(jobs: readonly JobSnapshot[]): void {
    const previous = this.selectedJob();
    const wasFollowing = this.detailScroll === undefined || this.detailScroll.isFollowingEnd;
    this.jobs = [...jobs];
    if (this.selectedHandle !== undefined && !this.jobs.some((job) => job.handle === this.selectedHandle)) {
      this.selectedHandle = this.jobs[0]?.handle;
    } else if (this.selectedHandle === undefined && this.jobs.length > 0) {
      this.selectedHandle = this.jobs[0]?.handle;
    }
    const current = this.selectedJob();
    if (this.mode === "send" && (current === undefined || current.status !== "running")) {
      this.mode = "browse";
      this.input.focused = false;
    }
    const nextKey = current === undefined
      ? ""
      : `${current.handle}:${current.lines.length}:${current.pendingPartial.length}:${current.status}`;
    if (nextKey !== this.lastOutputKey) {
      this.lastOutputKey = nextKey;
      if (previous?.handle !== current?.handle || wasFollowing) {
        this.detailScroll?.scrollToEnd();
      }
    }
  }

  enterSend(): boolean {
    const job = this.selectedJob();
    if (job === undefined || job.status !== "running") return false;
    this.mode = "send";
    this.input.setValue("");
    this.input.focused = true;
    this.onChange?.();
    return true;
  }

  enterStart(): void {
    this.mode = "start";
    this.input.setValue("");
    this.input.focused = true;
    this.onChange?.();
  }

  exitTyping(): void {
    if (this.mode === "browse") return;
    this.mode = "browse";
    this.input.setValue("");
    this.input.focused = false;
    this.onChange?.();
  }

  signalSelected(signal: "SIGINT" | "SIGTERM" = "SIGINT"): boolean {
    const job = this.selectedJob();
    if (job === undefined || job.status !== "running") return false;
    this.onSignal?.(job.handle, signal);
    return true;
  }

  stopSelected(): boolean {
    const job = this.selectedJob();
    if (job === undefined) return false;
    this.onStop?.(job.handle);
    return true;
  }

  invalidate(): void {
    this.input.invalidate();
  }

  handleInput(data: string): void {
    if (this.mode !== "browse") {
      if (matchesKey(data, "escape")) {
        this.exitTyping();
        return;
      }
      this.input.focused = true;
      this.input.handleInput(data);
      this.onChange?.();
      return;
    }

    if (matchesKey(data, "escape")) {
      this.onBack?.();
      return;
    }
    if (matchesKey(data, "up") || matchesKey(data, "k")) {
      this.moveSelection(-1);
      return;
    }
    if (matchesKey(data, "down") || matchesKey(data, "j")) {
      this.moveSelection(1);
      return;
    }
    if (matchesKey(data, "pageUp") || matchesKey(data, "ctrl+u")) {
      this.detailScroll?.scrollBy(-10);
      return;
    }
    if (matchesKey(data, "pageDown") || matchesKey(data, "ctrl+d")) {
      this.detailScroll?.scrollBy(10);
      return;
    }
    if (matchesKey(data, "enter") || data === "i") {
      if (this.selectedJob()?.status === "running") {
        this.enterSend();
      } else if (this.jobs.length === 0) {
        this.enterStart();
      }
      return;
    }
    if (data === "n") {
      this.enterStart();
      return;
    }
    if (data === "s") {
      this.signalSelected("SIGINT");
      return;
    }
    if (data === "d" || data === "x") {
      this.stopSelected();
    }
  }

  private moveSelection(delta: number): void {
    if (this.jobs.length === 0) return;
    const current = this.selectedJob();
    const index = current === undefined ? 0 : this.jobs.findIndex((job) => job.handle === current.handle);
    const next = Math.max(0, Math.min(this.jobs.length - 1, index + delta));
    const chosen = this.jobs[next];
    if (chosen !== undefined && chosen.handle !== this.selectedHandle) {
      this.selectedHandle = chosen.handle;
      this.detailScroll?.scrollToEnd();
      this.keepSelectionVisible(next);
      this.onChange?.();
    }
  }

  private keepSelectionVisible(index: number): void {
    if (this.listScroll === undefined) return;
    const viewport = this.listScroll.viewportHeight;
    if (viewport <= 0) return;
    const top = this.listScroll.scrollTop;
    if (index < top) this.listScroll.scrollTo(index);
    else if (index >= top + viewport) this.listScroll.scrollTo(index - viewport + 1);
  }

  private handleListMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "press") {
      this.onFocus?.();
      // Not handled: pi-tui starts a text selection from it, and a press that does not move still comes back as a click.
      return undefined;
    }
    if (event.type === "click") {
      const handle = this.rowHandles[event.y];
      if (handle !== undefined && handle !== this.selectedHandle) {
        this.selectedHandle = handle;
        this.detailScroll?.scrollToEnd();
        this.onFocus?.();
        this.onChange?.();
        return { handled: true, render: true };
      }
    }
    return undefined;
  }

  /** What the list's panel says: how many jobs run and how many have ended. */
  listText(): PanelText {
    const running = this.jobs.filter((job) => job.status === "running").length;
    const ended = this.jobs.length - running;
    return {
      title: tokens.bold(tokens.text("jobs")),
      note: this.jobs.length === 0
        ? tokens.faint("none")
        : [running === 0 ? "" : tokens.agent(`${running} running`), ended === 0 ? "" : tokens.muted(`${ended} exited`)].filter((part) => part !== "").join(tokens.faint(" · ")),
    };
  }

  /** What the detail's panel says: the job, its state, and the keys that act on it. */
  detailText(): PanelText {
    const job = this.selectedJob();
    if (job === undefined) return { title: tokens.muted("output"), keys: ["n new job"] };
    return {
      title: `${tokens.bold(tokens.accent(job.handle))} ${tokens.bold(tokens.text(job.label))}`,
      note: `${statusBadge(job)}${job.pid === undefined ? "" : tokens.faint(` · pid ${job.pid}`)}`,
      keys: job.status === "running" ? ["^d/^u scroll", "i type into it", "s SIGINT", "d stop", "n new job"] : ["^d/^u scroll", "d remove", "n new job"],
    };
  }

  private renderList(width: number): string[] {
    this.rowHandles = [];
    if (this.jobs.length === 0) {
      return [
        canvasLine("", width),
        canvasLine(`${GUTTER}${tokens.faint("No persistent jobs.")}`, width),
        canvasLine(`${GUTTER}${tokens.faint("Press n to start one,")}`, width),
        canvasLine(`${GUTTER}${tokens.faint("or let Carto run bash.")}`, width),
      ];
    }
    const selected = this.selectedJob()?.handle;
    const lines: string[] = [];
    const handleCells = columnWidth(this.jobs.map((job) => job.handle));
    // The short states share a column; a long one (`○ signal SIGTERM`) takes room from its own row only.
    const stateCells = columnWidth(this.jobs.map(shortStatus), 0, 6);
    for (const job of this.jobs) {
      this.rowHandles.push(job.handle);
      const isSelected = job.handle === selected;
      const badge = shortStatus(job);
      const badgeWidth = Math.max(stateCells, visibleWidth(badge));
      const handleText = isSelected ? tokens.bold(tokens.accent(job.handle)) : tokens.accent(job.handle);
      const prefix = `${isSelected ? tokens.accent("▌") : " "}${padColumn(handleText, handleCells)} `;
      const labelRoom = Math.max(4, width - visibleWidth(prefix) - badgeWidth - 3);
      const label = truncateToWidth(job.label, labelRoom, "…");
      const gap = Math.max(1, width - visibleWidth(prefix) - visibleWidth(label) - badgeWidth - 1);
      const row = `${prefix}${isSelected ? tokens.bold(tokens.text(label)) : tokens.text(label)}${" ".repeat(gap)}${badge}`;
      lines.push(isSelected ? selectedLine(row, width) : canvasLine(row, width));
    }
    return lines;
  }

  private renderDetail(width: number): string[] {
    const job = this.selectedJob();
    const inner = Math.max(10, width - GUTTER.length * 2);
    if (job === undefined) {
      return [
        canvasLine("", width),
        canvasLine(`${GUTTER}${tokens.muted("Persistent piped processes live in memory. Running ones survive context collapse; an exited one leaves at the next collapse, or the one after if Carto has not read its output.")}`, width),
        canvasLine(`${GUTTER}${tokens.faint("Commands started here, and Carto's bash commands still running at their wait, share the same live output.")}`, width),
      ];
    }

    const out: string[] = [
      canvasLine("", width),
      canvasLine(`${GUTTER}${tokens.faint("$")} ${tokens.muted(truncateToWidth(job.command, Math.max(8, inner - 2), "…"))}`, width),
      canvasLine("", width),
    ];

    if (job.lines.length === 0 && job.pendingPartial.length === 0) {
      out.push(canvasLine(`${GUTTER}${tokens.faint("(no output yet)")}`, width));
      return out;
    }

    for (const line of job.lines) {
      const rendered = renderJobLine(line);
      for (const wrapped of wrapText(rendered, inner)) {
        out.push(canvasLine(`${GUTTER}${wrapped}`, width));
      }
    }
    if (job.pendingPartial.length > 0) {
      for (const wrapped of wrapText(tokens.text(job.pendingPartial), inner)) {
        out.push(canvasLine(`${GUTTER}${wrapped}`, width));
      }
    }
    return out;
  }

  /** The line being typed, in a panel of its own; nothing while nothing is. */
  private renderInputBar(width: number): string[] {
    const job = this.selectedJob();
    const start = this.mode === "start";
    if (!start && (this.mode !== "send" || job === undefined)) return [];
    const prompt = start ? tokens.accent("$ ") : tokens.accent("> ");
    const rendered = this.input.render(Math.max(8, width - 6))[0] ?? "";
    return boxed([` ${prompt}${rendered}`], width, {
      title: start ? tokens.bold(tokens.accent("new job")) : `${tokens.bold(tokens.accent(`type into ${job?.handle ?? ""}`))} ${tokens.muted(job?.label ?? "")}`,
      note: start ? tokens.faint("in the project root") : "",
      keys: start ? ["enter run", "esc cancel"] : ["enter send line", "esc done"],
    }, true);
  }

  /** The two panes as one column: a stand-alone frame. The app lays the panes out itself. */
  render(width: number): string[] {
    return [...this.renderList(width), ...this.renderDetail(width)];
  }
}
