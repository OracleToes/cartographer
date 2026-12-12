/**
 * The skills view (§7): every skill Carto found, grouped by the repository it
 * came in, with the page of the selected one below the list.
 *
 * The person turns a skill on or off for this project here, or arms one for a
 * one-off call: the next message they send carries that skill's page in front
 * of it. A skill that is on is the agent's to read whenever it wants; an armed
 * one is read once, with one message.
 */
import { matchesKey, visibleWidth, wrapTextWithAnsi, type Component, type Focusable, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";

import type { Skill } from "../runtime/skills.js";
import { padLine, tokens } from "./tokens.js";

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
    if (event.type === "press") return { handled: true, focus: true };
    if (event.type !== "click") return undefined;
    const hit = this.hits.find((candidate) => candidate.line === event.y);
    if (hit === undefined) return undefined;
    this.selectedIndex = hit.index;
    this.revealCursor = true;
    return { handled: true, focus: true, render: true };
  }

  render(width: number): string[] {
    const lines: string[] = [];
    this.hits = [];
    const rows = this.rows();
    const on = this.data.skills.filter((skill) => this.data.enabled.includes(skill.name)).length;
    const left = ` ${tokens.bold(tokens.text("SKILLS"))} ${tokens.faint("·")} ${tokens.faint(`${this.data.skills.length} found · ${on} on`)}${this.data.armed === undefined ? "" : ` ${tokens.warn(`· next message carries ${this.data.armed}`)}`}`;
    const right = tokens.faint("space on/off · u use once · j/k move · h/l fold ");
    const gap = Math.max(1, width - visibleWidth(left) - visibleWidth(right));
    lines.push(tokens.panel(padLine(`${left}${" ".repeat(gap)}${right}`, width)));
    lines.push(padLine("", width));

    if (rows.length === 0) {
      lines.push(padLine(`  ${tokens.muted("No skills found.")}`, width));
      lines.push(padLine(`  ${tokens.faint("A skill is a folder with a SKILL.md. Carto looks in:")}`, width));
      for (const root of this.data.roots) lines.push(padLine(`    ${tokens.faint(root)}`, width));
      this.reportCursor(0);
      return lines;
    }

    let cursorLine = 0;
    rows.forEach((row, index) => {
      const selected = index === this.selectedIndex;
      let text: string;
      if (row.skill === undefined) {
        text = ` ${tokens.faint(this.folded.has(row.group) ? "▸" : "▾")} ${tokens.muted(groupLabel(row.group))}`;
      } else {
        const isOn = this.data.enabled.includes(row.skill.name);
        const dot = isOn ? tokens.accent("●") : tokens.faint("○");
        const name = isOn ? tokens.bold(tokens.text(row.skill.name)) : tokens.text(row.skill.name);
        const state = `${isOn ? tokens.accent("on") : tokens.faint("off")}${this.data.armed === row.skill.name ? tokens.warn(" · next message") : ""}`;
        text = `     ${dot} ${name}  ${state}  ${tokens.faint(row.skill.description)}`;
      }
      const line = padLine(text, width);
      if (selected) cursorLine = lines.length;
      this.hits.push({ line: lines.length, index });
      lines.push(selected && this.focused ? tokens.selectedBg(line) : selected ? tokens.panel(line) : line);
    });

    const skill = rows[this.selectedIndex]?.skill;
    if (skill !== undefined) {
      const inner = Math.max(16, width - 4);
      lines.push(padLine("", width));
      lines.push(padLine(`  ${tokens.bold(tokens.text(skill.name))} ${tokens.faint(`· ${skill.path}`)}`, width));
      if (skill.description !== "") for (const wrapped of wrapTextWithAnsi(skill.description, inner)) lines.push(padLine(`  ${tokens.muted(wrapped)}`, width));
      lines.push(padLine("", width));
      for (const text of skill.body.split("\n")) {
        for (const wrapped of text === "" ? [""] : wrapTextWithAnsi(text, inner)) lines.push(padLine(`  ${tokens.text(wrapped)}`, width));
      }
    }
    this.reportCursor(cursorLine);
    return lines;
  }

  /** Tell the app where the cursor is, once per selection move: other renders leave the scroll alone. */
  private reportCursor(line: number): void {
    if (!this.revealCursor) return;
    this.revealCursor = false;
    this.onCursorLine?.(line);
  }
}
