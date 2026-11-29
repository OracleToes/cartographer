/** Dormant logical fingerprint of a stopped Pi generation store. */
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Archive, IncomingItem } from "../domain/archive.js";
import type { BrainWrite } from "../domain/brain.js";
import type { Projection } from "../domain/projection.js";
import type { CartoBrain } from "../domain/records.js";
import type { DelegationTransfer, StoredCheckpoint } from "./delegation-record.js";
import type { UnansweredSubmission } from "./delegate-inputs.js";

export type DelegateSourceSeal = { version: 1; algorithm: "sha256"; source: string; digest: string };

/** The exact prospective inputs to a source-bound Brain sweep. */
export type DelegateSweepBinding = {
  sourceSeal: DelegateSourceSeal;
  sourceHeadDigest: string;
  stored: StoredCheckpoint & { inputCheckpoint: NonNullable<DelegationTransfer["inputCheckpoint"]> };
  sourceSubmissions: readonly UnansweredSubmission[];
  expected: { brain: CartoBrain; archive: Archive };
  writes: readonly { write: BrainWrite; now: number }[];
  incoming: readonly IncomingItem[];
  projection: Projection;
  now: number;
};

/**
 * Bind a captured plan to the exact transaction inputs. This is a digest, not
 * an authentication signature: an untrusted producer can recompute it. The
 * host must still authenticate the capture and seal all writers until cleanup.
 */
export function delegateSweepDigest(binding: DelegateSweepBinding): string {
  const payload = ["carto.delegate-sweep", 2, binding.sourceSeal, binding.sourceHeadDigest,
    binding.stored, binding.sourceSubmissions, binding.expected, binding.writes, binding.incoming, binding.projection, binding.now];
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

/** A seal is a change detector, not proof that a sweep was complete or committed. */
export function validateDelegateSourceSeal(value: unknown, source: string): asserts value is DelegateSourceSeal {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid delegate source seal; recovery data was preserved.");
  const seal = value as Partial<DelegateSourceSeal>;
  if (Object.keys(value).length !== 4 || seal.version !== 1 || seal.algorithm !== "sha256" || seal.source !== source ||
      typeof seal.digest !== "string" || !/^[0-9a-f]{64}$/.test(seal.digest)) {
    throw new Error("Invalid delegate source seal; recovery data was preserved.");
  }
}

/**
 * Hold SQLite's actual write lock on an existing source while `inspect` runs.
 * Chord's read-write transaction begins IMMEDIATE, so SQLite writers in this or
 * another process cannot commit until the callback finishes or throws. Compare
 * the complete logical fingerprint under that lock, and check the named file's
 * identity before and after opening and inspection. Use only for inspection:
 * the callback must not delete or replace files, or commit an irreversible
 * cross-store transition. A failed or replaced source is left for recovery.
 *
 * This is not a project-wide lease: it does not stop filesystem replacement,
 * project/Brain/projection writes, work queued to run after release, or a
 * writer using a different database file. Identity checks cannot rule out ABA
 * swaps or prove the opened handle was never substituted. The host must seal
 * admissions, scheduler and filesystem separately, and retain all required
 * locks through any commit and cleanup. Never use this to bypass the existing
 * multi-conversation deletion guard.
 */
export async function withDelegateSourceWriteFence<T>(
  path: string, expected: DelegateSourceSeal, inspect: () => Promise<T>,
): Promise<T> {
  validateDelegateSourceSeal(expected, expected.source);
  if (!/^gen-[\w-]+$/.test(expected.source)) throw new Error("Invalid source generation for delegate fence.");
  const identity = () => {
    const file = lstatSync(path, { bigint: true });
    if (!file.isFile() || file.isSymbolicLink()) throw new Error("Delegate source is not a regular file; the source was preserved.");
    return { dev: file.dev, ino: file.ino };
  };
  const initial = identity();
  // No Pi SqliteStorage.open: it performs migrations. The Chord adapter uses
  // the existing file and a real SQLite write transaction, with no wait that
  // could stall the Node event loop behind a running Pi writer.
  const database = await openNodeSqliteDatabase(path, { busyTimeoutMs: 0 });
  try {
    return await database.transaction(async () => {
      if (!isDeepStrictEqual(identity(), initial)) throw new Error("Delegate source path changed; the source was preserved.");
      if (!isDeepStrictEqual(await captureDelegateSourceSeal(path, expected.source), expected)) {
        throw new Error("Delegate source changed during capture or before its write fence; the source was preserved.");
      }
      const result = await inspect();
      if (!isDeepStrictEqual(identity(), initial) || !isDeepStrictEqual(await captureDelegateSourceSeal(path, expected.source), expected)) {
        throw new Error("Delegate source changed during its write fence; the source was preserved.");
      }
      return result;
    });
  } finally {
    await database.close();
  }
}

// The installed Pi SQLite schema uses these primary keys. Unknown tables, key
// shapes and hidden columns fail closed rather than being silently omitted.
const TABLES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["live_durable_schema", ["singleton"]], ["live_durable_metadata", ["singleton"]],
  ["live_record_ids", ["id"]], ["live_conversations", ["id"]], ["live_entries", ["id"]],
  ["live_tasks", ["id"]], ["live_submissions", ["id"]], ["live_documents", ["id"]],
  ["live_document_revisions", ["document_id", "seq"]],
];
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/**
 * Hash schema and every logical row, including WAL contents, in one read-only
 * SQLite snapshot using the installed Chord adapter. Stable primary-key order
 * makes this independent of page layout and WAL checkpointing. Unlike hashing
 * database files, it sees committed WAL changes and does not require a write or
 * migration. The caller must stop *all* source writers before capture and keep
 * them stopped through use; a snapshot is not a lock. The source must be a Pi
 * store with the known schema, not an empty or unrelated database.
 *
 * This does not bind a context capture or archive plan to the digest, cover the
 * projection files or Brain, or prove the source may be removed. Recovery may
 * compare a stored seal, but it is not an authorization to bypass the
 * return-collapse guard. Large rows (including image
 * inputs) are materialized by Pi's SQLite facade, with at most 128 rows per page.
 */
export async function captureDelegateSourceSeal(path: string, source: string): Promise<DelegateSourceSeal> {
  if (!/^gen-[\w-]+$/.test(source)) throw new Error("Invalid source generation for delegate seal.");
  const database = await openNodeSqliteDatabase(path, { mode: "read-only" });
  try {
    return await database.transaction(async (tx) => {
      const schema = await tx.all<{ type: string; name: string; tbl_name: string; sql: string | null }>(
        "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name",
      );
      const actual = schema.filter((row) => row.type === "table").map((row) => row.name).sort();
      const expected = TABLES.map(([name]) => name).sort();
      if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("Unsupported delegate source tables; the source was preserved.");
      const version = await tx.get<{ version: number }>("SELECT version FROM live_durable_schema WHERE singleton = 1");
      if (version?.version !== 2) throw new Error("Unsupported delegate source schema version; the source was preserved.");
      const hash = createHash("sha256");
      const update = (value: unknown) => {
        const text = JSON.stringify(value);
        if (text === undefined) throw new Error("Unsupported delegate source value; the source was preserved.");
        hash.update(`${Buffer.byteLength(text)}:`).update(text);
      };
      update(["carto.delegate-source-seal", 1, source]);
      update(schema.map((row) => [row.type, row.name, row.tbl_name, row.sql]));
      for (const [table, keys] of TABLES) {
        const columns = await tx.all<{ name: string; type: string; pk: number; hidden: number }>(`PRAGMA table_xinfo(${quote(table)})`);
        const primary = columns.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk).map((column) => column.name);
        if (columns.length === 0 || columns.some((column) => column.hidden !== 0 || !["INTEGER", "TEXT"].includes(column.type.toUpperCase())) || JSON.stringify(primary) !== JSON.stringify(keys)) {
          throw new Error("Unsupported delegate source table shape; the source was preserved.");
        }
        const names = columns.map((column) => column.name);
        update([table, names]);
        let offset = 0;
        for (;;) {
          const rows = await tx.all<Record<string, unknown>>(`SELECT * FROM ${quote(table)} ORDER BY ${keys.map(quote).join(", ")} LIMIT 128 OFFSET ?`, offset);
          for (const row of rows) {
            update(columns.map((column) => {
              const value = row[column.name];
              const type = column.type.toUpperCase();
              if (value === null) return ["null"];
              if (type === "TEXT" && typeof value === "string") return ["text", value];
              if (type === "INTEGER" && typeof value === "number" && Number.isSafeInteger(value)) return ["integer", String(value)];
              if (type === "INTEGER" && typeof value === "bigint") return ["integer", value.toString()];
              throw new Error("Unsupported delegate source value; the source was preserved.");
            }));
          }
          offset += rows.length;
          if (rows.length < 128) break;
        }
        update(["rows", offset]);
      }
      return { version: 1 as const, algorithm: "sha256" as const, source, digest: hash.digest("hex") };
    });
  } finally {
    await database.close();
  }
}
