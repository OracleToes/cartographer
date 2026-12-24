/**
 * Which rows the Tree view shows (§6.3), from the folders read so far.
 *
 * Two pictures. Browsing: every entry of the folder the tree starts at, each
 * folder below it opened whole, opened a little, or closed. Matching (a search,
 * or the pinned files): the matches and the folders above them, in tree order.
 *
 * Opening the first screen a little, in turn, is broot's idea: a project is
 * read at a glance when no one folder can push the others off the screen.
 */
import { dirname } from "node:path";

import { inOrder, type Folder, type ProjectEntry } from "../runtime/project-files.js";

export interface TreeRow {
  /** Names the row across a refresh: the entry's path, or its folder's with `MORE` for an `N more` row. */
  key: string;
  /** The entry; on an `N more` row, the folder that was cut. */
  entry: ProjectEntry;
  /** Whether this is the last row on each level, from the start of the tree down. */
  last: boolean[];
  /** A folder with some of its entries on screen is `cut`; one with all of them is `open`. */
  state: "file" | "open" | "cut" | "closed";
  /** On an `N more` row, the entries that are not on screen. */
  more?: number;
  /** Among matches: not one itself, shown because a match is below it or the person opened its folder. */
  above?: boolean;
}

export const MORE = "\u0000more";

export type FolderOf = (path: string) => Folder | undefined;

/** What the person opened and closed; a folder in neither has its share of the first screen. */
export interface Openings {
  open: ReadonlySet<string>;
  closed: ReadonlySet<string>;
}

/**
 * How many entries of each folder the first screen shows, so that `room` rows
 * are filled: level by level, one entry of each folder in turn. `missing` names
 * folders that must be read before it can be said.
 */
export function firstScreen(folderOf: FolderOf, start: string, room: number): { shares: Map<string, number>; missing: string[] } {
  const shares = new Map<string, number>();
  const top = folderOf(start);
  if (top === undefined) return { shares, missing: [start] };
  let left = room - top.entries.length;
  let level = top.entries.filter((entry) => entry.directory && !entry.ignored);
  while (left > 0 && level.length > 0) {
    // More folders than rows cannot all have a turn, so the rest need not be read.
    const missing: string[] = [];
    const folders = level.slice(0, left).flatMap((entry) => {
      const folder = folderOf(entry.path);
      if (folder === undefined) missing.push(entry.path);
      return folder === undefined || folder.entries.length === 0 ? [] : [folder];
    });
    if (missing.length > 0) return { shares, missing };
    for (let turned = true; turned;) {
      turned = false;
      for (const folder of folders) {
        const shown = shares.get(folder.path) ?? 0;
        const all = folder.entries.length;
        if (shown === all) continue;
        // The first entry brings the `N more` row with it; the last one takes that row's place.
        const cost = shown === 0 ? Math.min(2, all) : shown === all - 1 ? 0 : 1;
        if (cost > left) continue;
        left -= cost;
        shares.set(folder.path, shown + 1);
        turned = true;
      }
    }
    if (folders.some((folder) => shares.get(folder.path) !== folder.entries.length)) break;
    level = folders.flatMap((folder) => folder.entries.filter((entry) => entry.directory && !entry.ignored));
  }
  return { shares, missing: [] };
}

/** The rows of the tree from `start` down. */
export function browseRows(folderOf: FolderOf, start: string, shares: ReadonlyMap<string, number>, { open, closed }: Openings): TreeRow[] {
  const rows: TreeRow[] = [];
  const walk = (folder: Folder, share: number, last: boolean[]): void => {
    // `1 more` would take the row of the entry it stands for.
    const shown = folder.entries.length - share <= 1 ? folder.entries.length : share;
    const cut = shown < folder.entries.length;
    folder.entries.slice(0, shown).forEach((entry, index) => {
      const lines = [...last, !cut && index === shown - 1];
      if (!entry.directory) {
        rows.push({ key: entry.path, entry, last: lines, state: "file" });
        return;
      }
      const below = folderOf(entry.path);
      const its = closed.has(entry.path) ? 0 : open.has(entry.path) ? Number.POSITIVE_INFINITY : shares.get(entry.path) ?? 0;
      const whole = its > 0 && (below === undefined || below.entries.length - its <= 1);
      rows.push({ key: entry.path, entry, last: lines, state: its === 0 ? "closed" : whole ? "open" : "cut" });
      if (its > 0 && below !== undefined) walk(below, its, lines);
    });
    if (cut) {
      const entry = { name: "", path: folder.path, directory: true, link: false, size: 0, mtimeMs: 0, ignored: false };
      rows.push({ key: `${folder.path}${MORE}`, entry, last: [...last, true], state: "cut", more: folder.entries.length - shown });
    }
  };
  const top = folderOf(start);
  if (top !== undefined) walk(top, Number.POSITIVE_INFINITY, []);
  return rows;
}

/** A folder known only by its path: one above a match whose own folder has not been read. */
const folderAt = (path: string): ProjectEntry => ({ name: path.slice(path.lastIndexOf("/") + 1), path, directory: true, link: false, size: 0, mtimeMs: 0, ignored: false });

/** The matches and the folders above them, from the project's root down. A folder the person opens here shows all it holds. */
export function matchRows(folderOf: FolderOf, root: string, matches: readonly ProjectEntry[], { open, closed }: Openings): TreeRow[] {
  const kept = new Map<string, Map<string, ProjectEntry>>();
  const matched = new Set(matches.map((entry) => entry.path));
  const keep = (entry: ProjectEntry): void => {
    const above = dirname(entry.path);
    const beside = kept.get(above) ?? new Map<string, ProjectEntry>();
    if (beside.has(entry.path)) return;
    beside.set(entry.path, entry);
    kept.set(above, beside);
    if (above !== root) keep(folderOf(dirname(above))?.entries.find((candidate) => candidate.path === above) ?? folderAt(above));
  };
  for (const entry of matches) keep(entry);

  const rows: TreeRow[] = [];
  const walk = (path: string, last: boolean[]): void => {
    const some = [...(kept.get(path)?.values() ?? [])];
    const entries = open.has(path) ? folderOf(path)?.entries ?? inOrder(some) : inOrder(some);
    entries.forEach((entry, index) => {
      const lines = [...last, index === entries.length - 1];
      const state = !entry.directory ? "file"
        : closed.has(entry.path) ? "closed"
          : open.has(entry.path) ? "open"
            : kept.has(entry.path) ? "cut" : "closed";
      rows.push({ key: entry.path, entry, last: lines, state, ...(matched.has(entry.path) ? {} : { above: true }) });
      if (state === "open" || state === "cut") walk(entry.path, lines);
    });
  };
  walk(root, []);
  return rows;
}
