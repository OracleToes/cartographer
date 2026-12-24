// -> ADR-0007 -- §15: skills are pages that the person turns on, or calls once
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
  /** The first two folders between the root and the skill's own (`owner/repo`); `..` for a page in the root itself. */
  group: string;
}

/** How many folders deep a `SKILL.md` may sit: `<owner>/<repo>/skills/<name>/` is four, and one to spare. */
const SCAN_DEPTH = 5;
const SKIPPED = new Set(["node_modules", ".git"]);

/** The person's folder first, then Carto's own; of two skills with one name, the first found is used. */
export function skillRoots(home: string = cartoHome()): string[] {
  const bundled = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills");
  return [...new Set([resolve(home, "skills"), bundled])];
}

const unquote = (value: string): string => {
  const trimmed = value.trim();
  const quote = trimmed[0];
  return trimmed.length >= 2 && (quote === '"' || quote === "'") && trimmed.at(-1) === quote ? trimmed.slice(1, -1) : trimmed;
};

/** The name is the folder's when the page gives none. */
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
          // -> ADR-0007 -- §15: `>` and `|` have their text on the indented lines below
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

/** Every skill under the roots, sorted by name. A folder with a `SKILL.md` is not searched further. */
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

/** In name order. A name with no page behind it is left out. */
export function enabledSkills(names: readonly string[] | undefined, roots?: readonly string[]): Skill[] {
  if (names === undefined || names.length === 0) return [];
  const wanted = new Set(names);
  return scanSkills(roots).filter((skill) => wanted.has(skill.name));
}

/** The names after one skill was turned on or off. */
export function toggledSkills(names: readonly string[] | undefined, name: string): string[] {
  const current = names ?? [];
  return current.includes(name) ? current.filter((existing) => existing !== name) : [...current, name].sort();
}

// -> ADR-0007 -- §15: the first line keeps the agent from reading the page as the person's words
export function skillPageMessage(skill: Skill, person: string): string {
  return `Skill page: ${skill.name} — placed by Carto because ${person} called this skill for the message that follows.\n\n${skill.body}`;
}
