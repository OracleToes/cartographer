/**
 * Skills: pages that teach the agent a tool or a way of working.
 *
 * A skill is a folder holding a `SKILL.md` in the Agent Skills format: YAML
 * frontmatter with a `name` and a `description`, then the page itself. Carto
 * looks in two places: the person's `~/.carto/skills/` and the `skills/` folder
 * Carto ships with. The person turns a skill on or off per project; the list of
 * names lives in the project settings.
 *
 * A skill that is on has one line in the state (its name and
 * description). The agent reads the page with the `skill` tool when it wants
 * it. Nothing is in the frozen head, so a toggle takes effect at the next
 * request and costs no rebuild.
 *
 * The person can also call a skill once, with a message: Carto places the page
 * in the context as an entry of its own, and the message follows it. The skill
 * is not turned on by that.
 */
import { type Dirent, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { cartoHome } from "./paths.js";

export interface Skill {
  name: string;
  description: string;
  /** Absolute path of the `SKILL.md`. */
  path: string;
  /** The page after its frontmatter. */
  body: string;
  /**
   * What the skill is listed under: the repository it came in (`owner/repo`,
   * the first two folders below the root), or empty for a skill of its own.
   */
  group: string;
}

/** How far below a root a `SKILL.md` may sit: `<owner>/<repo>/skills/<name>/SKILL.md` and one to spare. */
const SCAN_DEPTH = 5;
const SKIPPED = new Set(["node_modules", ".git"]);

/** The person's skills first, then the ones Carto ships with; a name found earlier wins. */
export function skillRoots(home: string = cartoHome()): string[] {
  const bundled = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills");
  return [...new Set([resolve(home, "skills"), bundled])];
}

const unquote = (value: string): string => {
  const trimmed = value.trim();
  const quote = trimmed[0];
  return trimmed.length >= 2 && (quote === '"' || quote === "'") && trimmed.at(-1) === quote ? trimmed.slice(1, -1) : trimmed;
};

/** Read a `SKILL.md`. The name falls back to the folder's when the page gives none. */
export function parseSkill(text: string, path: string, group = ""): Skill {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  const fields = new Map<string, string>();
  let bodyStart = 0;
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
    if (end > 0) {
      bodyStart = end + 1;
      let key: string | undefined;
      for (const line of lines.slice(1, end)) {
        const field = /^([A-Za-z][\w-]*):(.*)$/.exec(line);
        if (field !== null) {
          key = field[1] as string;
          // `>` and `|` open a block whose text is on the indented lines below.
          const value = (field[2] ?? "").trim();
          fields.set(key, /^[>|][+-]?$/.test(value) ? "" : unquote(value));
        } else if (key !== undefined && /^\s+\S/.test(line)) {
          const before = fields.get(key) ?? "";
          fields.set(key, before === "" ? line.trim() : `${before} ${line.trim()}`);
        } else if (line.trim() !== "") key = undefined;
      }
    }
  }
  const folder = dirname(path).split(/[/\\]/).at(-1) ?? "skill";
  const name = (fields.get("name") ?? "").trim() || folder;
  return {
    name,
    description: (fields.get("description") ?? "").replace(/\s+/g, " ").trim(),
    path,
    body: lines.slice(bodyStart).join("\n").trim(),
    group,
  };
}

/** Every skill under the roots, sorted by name. A folder with a `SKILL.md` is one skill and is not searched further. */
export function scanSkills(roots: readonly string[] = skillRoots()): Skill[] {
  const found = new Map<string, Skill>();
  const visit = (root: string, directory: string, depth: number): void => {
    let entries: Dirent[];
    try { entries = readdirSync(directory, { withFileTypes: true }); }
    catch { return; }
    if (entries.some((entry) => entry.name === "SKILL.md" && entry.isFile())) {
      const path = join(directory, "SKILL.md");
      try {
        const above = relative(root, dirname(directory)).split(sep).filter((part) => part !== "" && part !== ".");
        const skill = parseSkill(readFileSync(path, "utf8"), path, above.slice(0, 2).join("/"));
        if (!found.has(skill.name)) found.set(skill.name, skill);
      } catch { /* an unreadable page is not a skill */ }
      return;
    }
    if (depth >= SCAN_DEPTH) return;
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (entry.isDirectory() && !SKIPPED.has(entry.name)) visit(root, join(directory, entry.name), depth + 1);
    }
  };
  for (const root of roots) visit(root, root, 0);
  return [...found.values()].sort((left, right) => left.name.localeCompare(right.name));
}

/** The skills that are on for a project, in name order. A name with no page behind it is left out. */
export function enabledSkills(names: readonly string[] | undefined, roots?: readonly string[]): Skill[] {
  if (names === undefined || names.length === 0) return [];
  const wanted = new Set(names);
  return scanSkills(roots).filter((skill) => wanted.has(skill.name));
}

/** The names after turning one skill on or off. */
export function toggledSkills(names: readonly string[] | undefined, name: string): string[] {
  const current = names ?? [];
  return current.includes(name) ? current.filter((existing) => existing !== name) : [...current, name].sort();
}

/**
 * A skill's page as it is placed in the context for a one-off call: the page,
 * under one line saying what it is and why it is there, so the agent does not
 * read it as something the person typed.
 */
export function skillPageMessage(skill: Skill, person: string): string {
  return `Skill page: ${skill.name} — placed by Carto because ${person} called this skill for the message that follows.\n\n${skill.body}`;
}
