/**
 * The frozen projection's per-generation snapshot files (§5.6):
 * `<generation>.projection.md` plus `<generation>.projection.json` under
 * `.brain/context/`. Written once, atomically; immutable for the life of
 * the generation; deleted whole when the generation ends. A crash
 * reopens the identical bytes.
 */
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createHash } from "node:crypto";

import type { Projection, ProjectionPart, ProjectionPartId } from "../domain/projection.js";

export interface SnapshotPart {
  id: ProjectionPartId;
  hash: string;
}

/** Compare actual rendered bytes, not record timestamps or assumed stability. */
export function partHash(part: ProjectionPart): string {
  return createHash("sha256").update(part.text).digest("hex");
}

/** Preserve the longest old byte prefix, including the unchanged start of a changed region. */
export function orderProjection(projection: Projection, previous: readonly SnapshotPart[], previousText?: string): Projection {
  const byId = new Map(projection.parts.map((part) => [part.id, part]));
  const make = (keepFirstChange: boolean): Projection => {
    const used = new Set<ProjectionPartId>();
    const parts: ProjectionPart[] = [];
    const add = (part: ProjectionPart | undefined) => {
      if (part !== undefined && !used.has(part.id)) { parts.push(part); used.add(part.id); }
    };
    let prefix = true;
    for (const old of previous) {
      const part = byId.get(old.id);
      if (prefix && (part === undefined || partHash(part) !== old.hash)) {
        prefix = false;
        if (keepFirstChange) add(part);
      } else if (prefix) add(part);
    }
    for (const old of previous) {
      const part = byId.get(old.id);
      if (part !== undefined && partHash(part) === old.hash) add(part);
    }
    for (const old of previous) add(byId.get(old.id));
    for (const part of projection.parts) add(part);
    return { ...projection, parts, text: parts.length === 0 ? projection.text : parts.map((part) => part.text).join("\n\n") };
  };
  const reordered = make(false);
  if (previousText === undefined) return reordered;
  const partial = make(true);
  const common = (text: string) => {
    let i = 0;
    while (i < text.length && i < previousText.length && text[i] === previousText[i]) i += 1;
    return i;
  };
  // In a tie, prefer the order that puts unchanged regions first for next time.
  return common(partial.text) > common(reordered.text) ? partial : reordered;
}

export interface SnapshotPaths {
  directory: string;
  markdown: string;
  sidecar: string;
}

export function contextDirectory(root: string): string {
  const directory = resolve(root, ".brain/context");
  mkdirSync(directory, { recursive: true });
  return directory;
}

export function snapshotPaths(root: string, generation: string): SnapshotPaths {
  const directory = contextDirectory(root);
  return {
    directory,
    markdown: resolve(directory, `${generation}.projection.md`),
    sidecar: resolve(directory, `${generation}.projection.json`),
  };
}

/** Atomic: temp file, then rename. Either both files exist or neither does, for a reader that checks both. */
export function writeSnapshot(root: string, generation: string, projection: Projection, createdAt: number): SnapshotPaths {
  const paths = snapshotPaths(root, generation);
  const tempMarkdown = `${paths.markdown}.tmp-${process.pid}`;
  const tempSidecar = `${paths.sidecar}.tmp-${process.pid}`;
  const sidecar = {
    generation,
    createdAt,
    parts: projection.parts.map((part) => ({ id: part.id, label: part.label, tokens: part.tokens, hash: partHash(part) })),
    total: projection.total,
    // Which Chat records the head holds: a rebuild in the middle of a
    // generation keeps to these, so a message said since is not read twice.
    chat: projection.chatIds,
    ephemeralItems: projection.ephemeralItems ?? [],
  };
  writeFileSync(tempMarkdown, projection.text, { mode: 0o644 });
  writeFileSync(tempSidecar, `${JSON.stringify(sidecar, null, 2)}\n`, { mode: 0o644 });
  renameSync(tempMarkdown, paths.markdown);
  renameSync(tempSidecar, paths.sidecar);
  return paths;
}

/** Best-effort read-only seal; a sealed file cannot be edited in place. */
export function sealSnapshot(paths: SnapshotPaths): void {
  chmodSync(paths.markdown, 0o444);
  chmodSync(paths.sidecar, 0o444);
}

/** Restore owner write on live files (the crash-mid-seal repair path). */
export function unsealSnapshot(paths: SnapshotPaths): void {
  try {
    chmodSync(paths.markdown, 0o644);
    chmodSync(paths.sidecar, 0o644);
  } catch {
    // best-effort
  }
}

export function removeSnapshot(paths: SnapshotPaths): void {
  rmSync(paths.markdown, { force: true });
  rmSync(paths.sidecar, { force: true });
}
