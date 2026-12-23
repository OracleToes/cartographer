/**
 * The skills view (§7): every skill Carto found, grouped by the repository it
 * came in, with the page of the selected one below the list.
 *
 * The person turns a skill on or off for this project here, or arms one for a
 * one-off call: the next message they send carries that skill's page in front
 * of it. A skill that is on is the agent's to read whenever it wants; an armed
 * one is read once, with one message.
 */
import { matchesKey, visibleWidth, type Component, type Focusable, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";

import type { Skill } from "../runtime/skills.js";
import type { PanelText } from "./frame.js";
import { wrapText } from "./selection.js";
import { canvasLine, columnWidth, padColumn, selectedLine, tokens, truncateToWidth } from "./tokens.js";

export interface SkillsViewData {
  skills: readonly Skill[];
  /** Names of the skills that are on for this project. */
  enabled: readonly string[];
  /** The skill the next message will carry, if one is armed. */
  armed?: string | undefined;
  /** Where Carto looked, for the line shown when nothing was found. */
  roots: readonly string[];
}

type Row = { group: string; skill?: undefined } | { group: string; skill: Skill };

/** The label of a group: the repository, or a plain word for skills that sit on their own. */
const groupLabel = (group: string): string => (group === "" ? "on their own" : group);

export class SkillsView implements Component, Focusable {
  focused = false;
  onBack?: () => void;
  /** Turn the named skill on or off for this project. */
  onToggle?: (name: string) => void;
  /** Arm or disarm the named skill for the next message. */
  onUse?: (name: string) => void;
  /**
   * The drawn line of the selected row, so the app can keep it in view. Called
   * only on the render after the selection may have moved, so the wheel can
   * scroll the cursor off screen.
   */
  onCursorLine?: (line: number) => void;
  /** Called when a press lands inside a pane, so the host gives this view the keys. */
  onFocus?: () => void;
  /** Set when the selection may have moved: the next render reports the cursor line once. */
  private revealCursor = true;

  private data: SkillsViewData = { skills: [], enabled: [], roots: [] };
  private selectedIndex = 0;
  private folded = new Set<string>();
  private hits: Array<{ line: number; index: number }> = [];

  setData(data: SkillsViewData): void {
    const before = this.rows()[this.selectedIndex];
    this.data = data;
    this.clamp();
    const after = this.rows()[this.selectedIndex];
    if (after?.group !== before?.group || after?.skill?.name !== before?.skill?.name) this.revealCursor = true;
  }

  /** The rows as drawn: one per group, then that group's skills unless it is folded. */
  private rows(): Row[] {
    const rows: Row[] = [];
    const groups = [...new Set(this.data.skills.map((skill) => skill.group))].sort((left, right) => left.localeCompare(right));
    for (const group of groups) {
      rows.push({ group });
      if (this.folded.has(group)) continue;
      for (const skill of this.data.skills) if (skill.group === group) rows.push({ group, skill });
    }
    return rows;
  }

  private clamp(): void {
    const rows = this.rows();
    this.selectedIndex = Math.max(0, Math.min(rows.length - 1, this.selectedIndex));
    // Land on a skill when there is one: a fresh view should not open on a heading.
    if (rows[this.selectedIndex]?.skill === undefined && rows[this.selectedIndex + 1]?.skill !== undefined && this.selectedIndex === 0) this.selectedIndex = 1;
  }

  selectedSkill(): Skill | undefined {
    return this.rows()[this.selectedIndex]?.skill;
  }

  /** The selected skill's page, or the group's name, for the copy command. */
  selectedText(): string | undefined {
    const row = this.rows()[this.selectedIndex];
    if (row === undefined) return undefined;
    return row.skill === undefined ? groupLabel(row.group) : row.skill.body;
  }

  invalidate(): void {
    // Stateless between frames.
  }

  handleInput(data: string): void {
    this.revealCursor = true;
    const rows = this.rows();
    const row = rows[this.selectedIndex];
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      this.onBack?.();
    } else if (matchesKey(data, "j") || matchesKey(data, "down")) {
      this.selectedIndex = Math.min(rows.length - 1, this.selectedIndex + 1);
    } else if (matchesKey(data, "k") || matchesKey(data, "up")) {
      this.selectedIndex = Math.max(0, this.selectedIndex - 1);
    } else if (matchesKey(data, "g")) {
      this.selectedIndex = 0;
    } else if (data === "G") {
      this.selectedIndex = Math.max(0, rows.length - 1);
    } else if (matchesKey(data, "h") || matchesKey(data, "left")) {
      if (row !== undefined) {
        this.folded.add(row.group);
        this.selectedIndex = this.rows().findIndex((candidate) => candidate.group === row.group && candidate.skill === undefined);
      }
    } else if (matchesKey(data, "l") || matchesKey(data, "right")) {
      if (row !== undefined) this.folded.delete(row.group);
    } else if (matchesKey(data, "space") || matchesKey(data, "enter")) {
      this.activate();
    } else if (matchesKey(data, "u")) {
      this.useSelected();
    }
  }

  /** `space` on a skill toggles it; on a group it folds or unfolds the group. */
  activate(): void {
    this.revealCursor = true;
    const row = this.rows()[this.selectedIndex];
    if (row === undefined) return;
    if (row.skill !== undefined) this.onToggle?.(row.skill.name);
    else if (this.folded.has(row.group)) this.folded.delete(row.group);
    else this.folded.add(row.group);
  }

  useSelected(): void {
    const skill = this.selectedSkill();
    if (skill !== undefined) this.onUse?.(skill.name);
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "wheel") return undefined; // the scroll view owns the wheel
    if (event.type !== "click") return undefined;
    const hit = this.hits.find((candidate) => candidate.line === event.y);
    if (hit === undefined) return undefined;
    this.selectedIndex = hit.index;
    this.revealCursor = true;
    return { handled: true, render: true };
  }

  /** The split's list, mounted in its own scroll view. */
  readonly listPane: Component = {
    invalidate: () => {},
    render: (width) => this.renderList(width),
    handleMouse: (event) => {
      if (event.type === "press") {
        this.onFocus?.();
        // Not handled: pi-tui starts a text selection from it, and a press that does not move still comes back as a click.
        return undefined;
      }
      return this.handleMouse(event);
    },
  };

  /** The split's detail: the selected skill's page. */
  readonly detailPane: Component = {
    invalidate: () => {},
    render: (width) => this.renderPage(width),
    handleMouse: (event) => {
      if (event.type === "press") this.onFocus?.();
      return undefined;
    },
  };

  /** What the list's panel says: how many skills are on, and the one the next message carries. */
  listText(): PanelText {
    const on = this.data.skills.filter((skill) => this.data.enabled.includes(skill.name)).length;
    return {
      title: tokens.bold(tokens.text("skills")),
      note: tokens.muted(`${this.data.skills.length} found · ${on} on`),
      ...(this.data.armed === undefined ? {} : { alert: tokens.warn(`next message carries ${this.data.armed}`) }),
      keys: ["space on/off", "u use once", "h/l fold"],
    };
  }

  detailText(): PanelText {
    const skill = this.selectedSkill();
    return {
      title: skill === undefined ? tokens.muted("page") : tokens.bold(tokens.text(skill.name)),
    };
  }

  private renderList(width: number): string[] {
    this.hits = [];
    const rows = this.rows();
    if (rows.length === 0) {
      this.reportCursor(0);
      return [
        canvasLine(` ${tokens.muted("No skills found.")}`, width),
        canvasLine(` ${tokens.faint("A skill is a folder with a SKILL.md. Carto looks in:")}`, width),
        ...this.data.roots.map((root) => canvasLine(`   ${tokens.faint(root)}`, width)),
      ];
    }
    // `on` and `off` stand in a column of their own, inside the pane however long a name is.
    const column = Math.min(columnWidth(rows.map((row) => row.skill?.name ?? "")), Math.max(8, width - 10));
    const lines = rows.map((row, index) => {
      const selected = index === this.selectedIndex;
      const cursor = selected ? tokens.accent("▌") : " ";
      this.hits.push({ line: index, index });
      let text: string;
      if (row.skill === undefined) {
        text = `${cursor}${tokens.muted(this.folded.has(row.group) ? "▸" : "▾")} ${tokens.muted(groupLabel(row.group))}`;
      } else {
        const on = this.data.enabled.includes(row.skill.name);
        const ink = on || selected ? tokens.text : tokens.muted;
        const name = truncateToWidth(row.skill.name, column, "…");
        const next = this.data.armed === row.skill.name ? tokens.warn(" · next message") : "";
        const draw = (shown: string): string => `${cursor}  ${on ? tokens.agent("●") : tokens.faint("○")} ${on ? tokens.bold(ink(shown)) : ink(shown)}`;
        const state = `  ${on ? tokens.agent("on") : tokens.faint("off")}${next}`;
        text = `${padColumn(draw(name), column + 5)}${state}`;
        // What an armed skill says is worth more than its place in the column.
        if (next !== "" && visibleWidth(text) > width) text = `${draw(row.skill.name)}${state}`;
      }
      return selected ? selectedLine(text, width, this.focused) : canvasLine(text, width);
    });
    this.reportCursor(this.selectedIndex);
    return lines;
  }

  private renderPage(width: number): string[] {
    const skill = this.selectedSkill();
    if (skill === undefined) return [canvasLine("", width)];
    const inner = Math.max(16, width - 4);
    const lines = ["", ...wrapText(skill.path, inner).map((line) => tokens.faint(line))];
    if (skill.description !== "") for (const wrapped of wrapText(skill.description, inner)) lines.push(tokens.muted(wrapped));
    lines.push("");
    for (const text of skill.body.split("\n")) {
      for (const wrapped of text === "" ? [""] : wrapText(text, inner)) lines.push(tokens.text(wrapped));
    }
    return lines.map((line) => canvasLine(`  ${line}`, width));
  }

  /** The two panes as one column: a stand-alone frame. The app lays the panes out itself. */
  render(width: number): string[] {
    return [...this.renderList(width), ...this.renderPage(width)];
  }

  /** Tell the app where the cursor is, once per selection move: other renders leave the scroll alone. */
  private reportCursor(line: number): void {
    if (!this.revealCursor) return;
    this.revealCursor = false;
    this.onCursorLine?.(line);
  }
}
