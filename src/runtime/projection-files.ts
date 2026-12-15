/**
 * The frozen projection's per-generation snapshot files (§5.6):
 * `<generation>.projection.md` plus `<generation>.projection.json` under
 * `.brain/context/`. Written once, atomically; immutable for the life of
 * the generation; deleted whole when the generation ends. A crash
 * reopens the identical bytes.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createHash } from "node:crypto";

import { assembleProjection, type Projection, type ProjectionPartId, type ProjectionUnit } from "../domain/projection.js";

/** One unit of a written head, as its sidecar records it: which record, and a hash of its bytes. */
export interface SnapshotUnit {
  part: ProjectionPartId;
  key: string;
  hash: string;
}

/** Compare actual rendered bytes, not record timestamps or assumed stability. */
export function partHash(part: { text: string }): string {
  return createHash("sha256").update(part.text).digest("hex");
}

/**
 * The stable-first order (§5.1): the units whose bytes did not change since the
 * previous head go first, in the order that head held them; then the changed
 * and new units, in the default order. The server reuses the identical
 * beginning of the head, so an unchanged unit is never placed behind a changed
 * one. No previous units (a first collapse, or an old sidecar): the default order.
 *
 * Chat is the exception: its units are always in conversation order. Only the
 * leading run of Chat records that are unchanged and still in conversation
 * order is stable. From the first Chat record that changed, was removed or was
 * inserted, every later Chat record goes to the changed region, so an edited
 * record is never read after the messages that followed it.
 */
export function orderProjection(projection: Projection, previous: readonly SnapshotUnit[]): Projection {
  const id = (unit: { part: string; key: string }) => `${unit.part}\u0000${unit.key}`;
  const current = new Map(projection.units.map((unit) => [id(unit), unit]));
  // The stable run of Chat: position by position, the previous head's Chat
  // units and the current ones (in conversation order) must name the same
  // record with the same bytes. The first mismatch ends the run.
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

/**
 * What a generation fixes about itself when it is built, besides its head,
 * kept in its sidecar: everything the agent is sent in that generation
 * follows these, so a resume or a restart reads them back and never the
 * current settings (§10).
 */
export interface GenerationFacts {
  /** The generation has the `sleep` tool, its system prompt line and its nudge wording. */
  sleep: boolean;
}

/**
 * The facts a generation's sidecar holds. A sidecar from before a fact
 * existed, or one that cannot be read, gives the default: sleep on, which is
 * what every generation had before the setting existed.
 */
export function readGenerationFacts(sidecarPath: string): GenerationFacts {
  try {
    const sidecar = JSON.parse(readFileSync(sidecarPath, "utf8")) as { sleep?: unknown };
    return { sleep: sidecar.sleep !== false };
  } catch {
    return { sleep: true };
  }
}

/**
 * Atomic: temp file, then rename. Either both files exist or neither does, for
 * a reader that checks both. `facts` absent: sleep on.
 */
export function writeSnapshot(root: string, generation: string, projection: Projection, createdAt: number, facts: GenerationFacts = { sleep: true }): SnapshotPaths {
  const paths = snapshotPaths(root, generation);
  const tempMarkdown = `${paths.markdown}.tmp-${process.pid}`;
  const tempSidecar = `${paths.sidecar}.tmp-${process.pid}`;
  const sidecar = {
    generation,
    createdAt,
    parts: projection.parts.map((part) => ({ id: part.id, label: part.label, tokens: part.tokens, hash: partHash(part) })),
    total: projection.total,
    // Each unit of the head, in order, with the hash of its bytes: the next
    // collapse keeps the unchanged ones first, in this order (§5.1).
    units: projection.units.map((unit) => ({ part: unit.part, key: unit.key, hash: partHash(unit) })),
    // Which Chat records the head holds: a rebuild in the middle of a
    // generation keeps to these, so a message said since is not read twice.
    chat: projection.chatIds,
    ephemeralItems: projection.ephemeralItems ?? [],
    // The generation's snapshot of the sleep setting (§10).
    sleep: facts.sleep,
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
