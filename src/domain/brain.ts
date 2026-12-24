// -> ADR-0003 -- §1: pure writes; the store commits one whole or not at all
import { reconcileHandles } from "./handles.js";
import type {
  Author,
  CartoBrain,
  LedgerEntry,
  Mark,
  MarkAction,
  RecordId,
  AtlasNode,
  ChatRecord,
  PinnedEphemeral,
  PinnedFile,
} from "./records.js";

export class BrainError extends Error {}

export type BrainWrite =
  | { kind: "chat.record"; record: ChatRecord }
  | { kind: "atlas.stale"; id: RecordId; stale: boolean }
  | { kind: "chat.update"; id: RecordId; text: string; updatedAt: number }
  | { kind: "ledger.upsert"; entry: LedgerEntry }
  | { kind: "atlas.upsert"; node: AtlasNode }
  | { kind: "mark.set"; target: "chat" | "ledger" | "atlas"; id: RecordId; action: MarkAction; author: Author }
  | { kind: "mark.clear"; target: "chat" | "ledger" | "atlas"; id: RecordId; author?: Author }
  | { kind: "delete"; target: "chat" | "ledger" | "atlas"; id: RecordId }
  /** The person's pin on a Chat record. Setting it withdraws the agent's pending mark, not the person's own. */
  | { kind: "chat.pin"; id: RecordId; pinned: boolean }
  /** `author` is who asks: the agent cannot remove or replace the person's pin. */
  | { kind: "atlas.pin"; id: RecordId; pinned: Author | null; author: Author }
  // -> SPEC.md -- §5.1: the head holds the file, not a quotation of a read of it
  /** Pins, or with `null` unpins, whoever had pinned the file: keeping the person's pin is the caller's task. */
  | { kind: "file.pin"; path: string; pinned: Author | null }
  /** Written at a collapse, when it can no longer read the file, or can again. */
  | { kind: "file.stale"; path: string; stale: boolean }
  /** Pins an item or replaces its pin. The agent may not when the person pinned it or marked it for deletion. */
  | { kind: "ephemeral.pin"; item: PinnedEphemeral }
  // -> ADR-0003 -- §5: a released item waits for the next collapse, which archives it
  /** Releases the item; with `drop` it leaves the Brain, and no collapse archives it from here. */
  | { kind: "ephemeral.unpin"; id: RecordId; author?: Author; drop?: boolean }
  /** Empties `releasedEphemera`; the collapse that archives those items writes it. */
  | { kind: "ephemeral.released-swept" }
  | { kind: "ephemeral.delete-mark"; id: RecordId; marked: boolean }
  // -> SPEC.md -- §5.4: the next generation numbers above every number this one used
  /** Raises the counters to these numbers; never lowers one. */
  | { kind: "handles.advance"; counters: { X: number; R: number; S: number } };

// -> ADR-0003 -- §2: only the person withdraws their mark; an update drops the agent's own
function keepPersonsMark<R extends LedgerEntry | AtlasNode>(before: R | undefined, written: R): R {
  return before?.mark?.author === "user" && written.mark === undefined ? { ...written, mark: before.mark } : written;
}

export function applyWrite(brain: CartoBrain, write: BrainWrite, now: number): CartoBrain {
  const next = doApplyWrite(brain, write, now);
  return reconcileHandles(next);
}

// -> ADR-0003 -- §5: no released items is no field, the shape a Brain had before the list existed
function withReleased(brain: CartoBrain, released: PinnedEphemeral[]): CartoBrain {
  if (released.length > 0) return { ...brain, releasedEphemera: released };
  if (brain.releasedEphemera === undefined) return brain;
  const copy: CartoBrain = { ...brain };
  delete copy.releasedEphemera;
  return copy;
}

function doApplyWrite(brain: CartoBrain, write: BrainWrite, now: number): CartoBrain {
  switch (write.kind) {
    case "handles.advance": {
      const counters = { ...brain.handles.counters };
      for (const letter of ["X", "R", "S"] as const) counters[letter] = Math.max(counters[letter] ?? 0, write.counters[letter]);
      return { ...brain, handles: { ...brain.handles, counters } };
    }
    case "ephemeral.delete-mark": {
      const ids = new Set(brain.ephemeralDeletes ?? []);
      if (write.marked) ids.add(write.id);
      else ids.delete(write.id);
      return { ...brain, ephemeralDeletes: [...ids] };
    }
    case "ephemeral.pin": {
      // -> ADR-0003 -- §3: one entry for each item, so pinning again replaces the pin and its author
      const existing = brain.ephemera.find((item) => item.id === write.item.id);
      if (write.item.pinned === "agent" && brain.ephemeralDeletes?.includes(write.item.id)) throw new BrainError("The person marked this item for deletion");
      if (existing?.pinned === "user" && write.item.pinned === "agent") throw new BrainError("Only the person can remove or replace their pin");
      const exists = existing !== undefined;
      const ephemera = exists
        ? brain.ephemera.map((item) => (item.id === write.item.id ? write.item : item))
        : [...brain.ephemera, write.item];
      // -> ADR-0003 -- §5: pinned again before the collapse, so it is carried and not swept
      return withReleased({ ...brain, ephemera }, (brain.releasedEphemera ?? []).filter((item) => item.id !== write.item.id));
    }

    case "ephemeral.released-swept":
      return withReleased(brain, []);

    case "file.pin": {
      const exists = brain.files.find((file) => file.path === write.path);
      if (write.pinned === null) return { ...brain, files: brain.files.filter((file) => file.path !== write.path) };
      const pinned: Author = write.pinned;
      const files: PinnedFile[] =
        exists === undefined
          ? [...brain.files, { path: write.path, pinned, createdAt: now }]
          : brain.files.map((file) => (file.path === write.path ? { ...file, pinned } : file));
      return { ...brain, files };
    }

    case "file.stale": {
      return {
        ...brain,
        files: brain.files.map((file) => {
          if (file.path !== write.path) return file;
          if (!write.stale) {
            const copy: Record<string, unknown> = { ...file };
            delete copy.stale;
            return copy as unknown as PinnedFile;
          }
          return { ...file, stale: true };
        }),
      };
    }

    case "ephemeral.unpin": {
      if (write.author === "agent" && brain.ephemera.find((item) => item.id === write.id)?.pinned === "user") {
        throw new BrainError("Only the person can remove their pin");
      }
      const held = brain.ephemera.find((item) => item.id === write.id);
      const others = (brain.releasedEphemera ?? []).filter((item) => item.id !== write.id);
      let released = brain.releasedEphemera ?? [];
      if (write.drop === true) released = others;
      else if (held !== undefined) released = [...others, held];
      return withReleased({ ...brain, ephemera: brain.ephemera.filter((item) => item.id !== write.id) }, released);
    }

    case "atlas.stale": {
      // -> ADR-0003 -- §4: written only at a collapse; a cleared mark leaves no key
      const node = brain.atlas.find((candidate) => candidate.id === write.id);
      if (node === undefined) throw new BrainError("An Atlas stale mark names a node that does not exist.");
      const atlas = brain.atlas.map((candidate) => {
        if (candidate.id !== write.id) return candidate;
        if (write.stale === true) return { ...candidate, stale: true };
        const { stale: _stale, ...cleared } = candidate;
        void _stale;
        return cleared;
      });
      return { ...brain, atlas };
    }

    case "chat.record":
      return { ...brain, chat: [...brain.chat, write.record] };

    case "chat.pin": {
      // -> ADR-0003 -- §3: the person's own mark stays: they may still retire a record they pinned
      if (!brain.chat.some((record) => record.id === write.id)) throw new BrainError("No Chat record is named by that handle.");
      const chat = brain.chat.map((record) => {
        if (record.id !== write.id) return record;
        const copy: Record<string, unknown> = { ...record };
        if (write.pinned) {
          copy.pinned = "user";
          if (record.mark?.author === "agent") delete copy.mark;
        } else {
          delete copy.pinned;
        }
        return copy as unknown as ChatRecord;
      });
      return { ...brain, chat };
    }

    case "atlas.pin": {
      const node = brain.atlas.find((candidate) => candidate.id === write.id);
      if (node === undefined) throw new BrainError("No Atlas node is named by that handle.");
      if (write.author === "agent" && node.pinned === "user") throw new BrainError("Only the person can remove or replace their pin");
      const atlas = brain.atlas.map((candidate) => {
        if (candidate.id !== write.id) return candidate;
        const copy: Record<string, unknown> = { ...candidate };
        if (write.pinned === null) {
          delete copy.pinned;
        } else {
          copy.pinned = write.pinned;
          // -> ADR-0003 -- §3: the person's pin wins over the agent's mark, as on a Chat record
          if (write.pinned === "user" && candidate.mark?.author === "agent") delete copy.mark;
        }
        return copy as unknown as AtlasNode;
      });
      return { ...brain, atlas };
    }

    case "chat.update": {
      const record = brain.chat.find((candidate) => candidate.id === write.id);
      if (record === undefined) throw new BrainError("No Chat record is named by that handle.");
      const chat = brain.chat.map((candidate) =>
        candidate.id === write.id ? { ...candidate, text: write.text, updatedAt: write.updatedAt } : candidate,
      );
      return { ...brain, chat };
    }

    case "ledger.upsert": {
      const before = brain.ledger.find((entry) => entry.id === write.entry.id);
      const entry = keepPersonsMark(before, write.entry);
      const ledger = before !== undefined
        ? brain.ledger.map((candidate) => (candidate.id === entry.id ? entry : candidate))
        : [...brain.ledger, entry];
      return { ...brain, ledger };
    }

    case "atlas.upsert": {
      // -> ADR-0003 -- §4: links and attachments are stored as written, a dead one too
      // -> ADR-0003 -- §4: an update clears the stale mark and keeps the pin
      const before = brain.atlas.find((node) => node.id === write.node.id);
      const exists = before !== undefined;
      const written = keepPersonsMark(before, write.node);
      const carried: AtlasNode = before?.pinned !== undefined && written.pinned === undefined ? { ...written, pinned: before.pinned } : written;
      const node: AtlasNode = exists ? clearStale(carried) : carried;
      const atlas = exists
        ? brain.atlas.map((candidate) => (candidate.id === node.id ? node : candidate))
        : [...brain.atlas, node];
      return { ...brain, atlas };
    }

    case "mark.set": {
      // -> ADR-0003 -- §2: `restore` is for an entry in the archive
      if (write.action === "restore") {
        throw new BrainError("Restore is for an entry in the archive; a Brain record is not in the archive.");
      }
      // -> ADR-0003 -- §3: the tools refuse first, with the handle; this is the rule underneath
      if (write.author === "agent" && write.target === "chat" && brain.chat.find((record) => record.id === write.id)?.pinned !== undefined) {
        throw new BrainError("The person pinned this Chat record, so only they can archive or delete it.");
      }
      if (write.author === "agent" && write.target === "atlas" && brain.atlas.find((node) => node.id === write.id)?.pinned === "user") {
        throw new BrainError("The person pinned this Atlas node, so only they can archive or delete it.");
      }
      const marked = setMark(brain, write.target, write.id, { action: write.action, author: write.author });
      return marked;
    }

    case "mark.clear": {
      // -> ADR-0003 -- §2: no author means that the mark is being applied, not withdrawn
      const marked = findMarked(brain, write.target, write.id);
      if (write.author === "agent" && marked?.mark?.author === "user") {
        throw new BrainError("That mark was placed by the person at the keyboard, and only they withdraw it.");
      }
      return clearMark(brain, write.target, write.id);
    }

    case "delete": {
      switch (write.target) {
        case "chat": {
          const chat = brain.chat.filter((record) => record.id !== write.id);
          if (chat.length === brain.chat.length) throw new BrainError("No Chat record is named by that handle.");
          return { ...brain, chat };
        }
        case "ledger": {
          const ledger = brain.ledger.filter((entry) => entry.id !== write.id);
          if (ledger.length === brain.ledger.length) throw new BrainError("No Ledger record is named by that handle.");
          return { ...brain, ledger };
        }
        case "atlas": {
          const atlas = brain.atlas.filter((node) => node.id !== write.id);
          if (atlas.length === brain.atlas.length) throw new BrainError("No Atlas node is named by that handle.");
          // -> ADR-0003 -- §4: no cascade: the agent sees a dead link and repairs it
          return { ...brain, atlas };
        }
      }
    }
  }
}

/** The record with this id, marked or not; undefined when it is not in the Brain. */
function findMarked(
  brain: CartoBrain,
  target: "chat" | "ledger" | "atlas",
  id: RecordId,
): { mark?: Mark } | undefined {
  switch (target) {
    case "chat":
      return brain.chat.find((record) => record.id === id);
    case "ledger":
      return brain.ledger.find((entry) => entry.id === id);
    case "atlas":
      return brain.atlas.find((node) => node.id === id);
  }
}

function setMark(brain: CartoBrain, target: MarkTarget, id: RecordId, mark: Mark): CartoBrain {
  const withMark = <T extends { mark?: Mark }>(record: T): T => ({ ...record, mark });
  switch (target) {
    case "chat": {
      if (!brain.chat.some((record) => record.id === id)) throw new BrainError("No Chat record is named by that handle.");
      return { ...brain, chat: brain.chat.map((record) => (record.id === id ? withMark(record) : record)) };
    }
    case "ledger": {
      if (!brain.ledger.some((entry) => entry.id === id)) throw new BrainError("No Ledger record is named by that handle.");
      return { ...brain, ledger: brain.ledger.map((entry) => (entry.id === id ? withMark(entry) : entry)) };
    }
    case "atlas": {
      if (!brain.atlas.some((node) => node.id === id)) throw new BrainError("No Atlas node is named by that handle.");
      return { ...brain, atlas: brain.atlas.map((node) => (node.id === id ? withMark(node) : node)) };
    }
  }
}

// -> ADR-0003 -- §1: the key goes, never `mark: undefined`
/** An id that is not in the Brain changes nothing. */
function clearMark(brain: CartoBrain, target: MarkTarget, id: RecordId): CartoBrain {
  const without = <T extends { mark?: Mark }>(record: T): T => {
    const copy: Record<string, unknown> = { ...record };
    delete copy.mark;
    return copy as T;
  };
  switch (target) {
    case "chat":
      return { ...brain, chat: brain.chat.map((record) => (record.id === id ? without(record) : record)) };
    case "ledger":
      return { ...brain, ledger: brain.ledger.map((entry) => (entry.id === id ? without(entry) : entry)) };
    case "atlas":
      return { ...brain, atlas: brain.atlas.map((node) => (node.id === id ? without(node) : node)) };
  }
}

type MarkTarget = "chat" | "ledger" | "atlas";

// -> ADR-0003 -- §4: an update asserts the node again, and the live check finds new drift
function clearStale(node: AtlasNode): AtlasNode {
  if (node.stale === undefined) return node;
  const { stale: _stale, ...cleared } = node;
  void _stale;
  return cleared;
}
