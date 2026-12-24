// -> ADR-0004 -- §13: two files for each generation, written when it is built
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";

import { assembleProjection, type Projection, type ProjectionPartId, type ProjectionUnit } from "../domain/projection.js";

/** One unit of a written head in its sidecar: which record, and a hash of its bytes. */
export interface SnapshotUnit {
  part: ProjectionPartId;
  key: string;
  hash: string;
}

// -> ADR-0004 -- §12: the rendered bytes are compared, not a timestamp
export function partHash(part: { text: string }): string {
  return createHash("sha256").update(part.text).digest("hex");
}

// -> SPEC.md -- §5.1: the server reuses the identical beginning of the head
/** The head with its unchanged units first; with no previous units, the default order. */
export function orderProjection(projection: Projection, previous: readonly SnapshotUnit[]): Projection {
  const id = (unit: { part: string; key: string }) => `${unit.part}\u0000${unit.key}`;
  const current = new Map(projection.units.map((unit) => [id(unit), unit]));
  // -> ADR-0004 -- §12: the first Chat record that differs ends the stable run
  const chatNow = projection.units.filter((unit) => unit.part === "chat");
  const chatBefore = previous.filter((old) => old.part === "chat");
  const stableChat = new Set<ProjectionUnit>();
  for (let at = 0; at < chatNow.length && at < chatBefore.length; at += 1) {
    const unit = chatNow[at];
    const old = chatBefore[at];
    if (unit === undefined || old === undefined || unit.key !== old.key || partHash(unit) !== old.hash) break;
    stableChat.add(unit);
  }
  const placed = new Set<ProjectionUnit>();
  const stable: ProjectionUnit[] = [];
  for (const old of previous) {
    const unit = current.get(id(old));
    if (unit === undefined || placed.has(unit) || partHash(unit) !== old.hash) continue;
    if (unit.part === "chat" && !stableChat.has(unit)) continue;
    stable.push(unit);
    placed.add(unit);
  }
  return assembleProjection(projection, [...stable, ...projection.units.filter((unit) => !placed.has(unit))]);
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

// -> SPEC.md -- §10: a resume or a restart reads these back, never the current settings
/** What a generation fixes about itself when it is built, besides its head. */
export interface GenerationFacts {
  /** It has the `sleep` tool, its line in the system prompt, and its words in the plain-text reminder. */
  sleep: boolean;
}

/** Sleep is on when the sidecar cannot be read or is from before that fact existed. */
export function readGenerationFacts(sidecarPath: string): GenerationFacts {
  try {
    const sidecar = JSON.parse(readFileSync(sidecarPath, "utf8")) as { sleep?: unknown };
    return { sleep: sidecar.sleep !== false };
  } catch {
    return { sleep: true };
  }
}

// -> ADR-0004 -- §13: each file is renamed into place whole, the head first
export function writeSnapshot(root: string, generation: string, projection: Projection, createdAt: number, facts: GenerationFacts = { sleep: true }): SnapshotPaths {
  const paths = snapshotPaths(root, generation);
  const tempMarkdown = `${paths.markdown}.tmp-${process.pid}`;
  const tempSidecar = `${paths.sidecar}.tmp-${process.pid}`;
  const sidecar = {
    generation,
    createdAt,
    parts: projection.parts.map((part) => ({ id: part.id, label: part.label, tokens: part.tokens, hash: partHash(part) })),
    total: projection.total,
    // -> ADR-0004 -- §12: the next collapse keeps the unchanged ones first, in this order
    units: projection.units.map((unit) => ({ part: unit.part, key: unit.key, hash: partHash(unit) })),
    // -> ADR-0004 -- §13: a rebuild keeps to these, so that no message is read twice
    chat: projection.chatIds,
    ephemeralItems: projection.ephemeralItems ?? [],
    sleep: facts.sleep,
  };
  writeFileSync(tempMarkdown, projection.text, { mode: 0o644 });
  writeFileSync(tempSidecar, `${JSON.stringify(sidecar, null, 2)}\n`, { mode: 0o644 });
  renameSync(tempMarkdown, paths.markdown);
  renameSync(tempSidecar, paths.sidecar);
  return paths;
}

/** Makes both files read-only; throws when one cannot be changed. */
export function sealSnapshot(paths: SnapshotPaths): void {
  chmodSync(paths.markdown, 0o444);
  chmodSync(paths.sidecar, 0o444);
}

/** Gives the owner write access back; a failure is ignored. */
export function unsealSnapshot(paths: SnapshotPaths): void {
  try {
    chmodSync(paths.markdown, 0o644);
    chmodSync(paths.sidecar, 0o644);
  } catch {
    // -> sealSnapshot -- best effort: after a failure the other file may stay read-only
  }
}

export function removeSnapshot(paths: SnapshotPaths): void {
  rmSync(paths.markdown, { force: true });
  rmSync(paths.sidecar, { force: true });
}
