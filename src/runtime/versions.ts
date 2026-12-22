/**
 * The oldest Node and SQLite Carto runs on, checked before a Brain is opened.
 *
 * SQLite is asked for its own version: on Termux Node loads a shared library
 * that changes without Node, so the version Node was built with proves nothing.
 */

/** Also `engines.node` in package.json. */
export const MINIMUM_NODE = "26.13.1";
export const MINIMUM_SQLITE = "3.54.1";

/** Whether dotted version `actual` is older than `minimum`. */
export function isOlder(actual: string, minimum: string): boolean {
  const have = actual.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const need = minimum.split(".").map(Number);
  for (const [index, part] of need.entries()) {
    const own = have[index] ?? 0;
    if (own !== part) return own < part;
  }
  return false;
}

/** Throws, naming both versions, when the running Node or the SQLite it loaded is too old. */
export async function requireMinimumVersions(): Promise<void> {
  const node = process.versions.node;
  if (isOlder(node, MINIMUM_NODE)) {
    throw new Error(`Carto needs Node ${MINIMUM_NODE} or later, and this is Node ${node}. Update Node, then start Carto again.`);
  }
  // Only now: an older Node may not have this module.
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(":memory:");
  try {
    const sqlite = String(database.prepare("SELECT sqlite_version() AS version").get()?.["version"]);
    if (isOlder(sqlite, MINIMUM_SQLITE)) {
      throw new Error(`Carto needs SQLite ${MINIMUM_SQLITE} or later, and Node ${node} loaded SQLite ${sqlite}. Update Node and SQLite (on Termux: pkg upgrade), then start Carto again.`);
    }
  } finally {
    database.close();
  }
}
