// -> ADR-0003 -- §4: a gentle signal: it blocks nothing and deletes nothing
import type { CartoBrain } from "./records.js";

/** `mtimeFor` gives milliseconds, or null for a file that is missing or not inside the project root. */
export function staleAtlasNodeIds(brain: CartoBrain, mtimeFor: (path: string) => number | null): string[] {
  const stale: string[] = [];
  for (const node of brain.atlas) {
    for (const attachment of node.attachments) {
      if (attachment.kind !== "file") continue;
      const mtime = mtimeFor(attachment.path);
      if (mtime === null || mtime > node.updatedAt) {
        stale.push(node.id);
        break;
      }
    }
  }
  return stale;
}
