/**
 * Record handles (§5.4).
 *
 * A handle is short, type-prefixed, and assigned once: its number survives a
 * collapse and is never reused (the counters only grow). The agent and the person refer to records by handle; a tool
 * parameter that names a record takes a handle, and an unknown handle is an
 * explicit error at the call site — this module never guesses.
 */
import type { CartoBrain, HandleKind, HandleTable, RecordHandle, RecordId } from "./records.js";

const PREFIX: Record<HandleKind, string> = {
  ledger: "L",
  chat: "C",
  atlas: "A",
  // A pinned ephemeral item is ephemeral material in the head, so it keeps the
  // `X` letter ephemera have everywhere else (§5.4); what makes it addressable
  // is that it is carried, not that it has a letter of its own.
  ephemera: "X",
};

interface Located {
  kind: HandleKind;
  id: RecordId;
  createdAt: number;
  /** A pinned ephemeral item's own handle (`R3`): the one it had where it landed. */
  own?: string;
}

function locate(brain: CartoBrain): Located[] {
  const located: Located[] = [];
  for (const entry of brain.ledger) located.push({ kind: "ledger", id: entry.id, createdAt: entry.createdAt });
  for (const record of brain.chat) located.push({ kind: "chat", id: record.id, createdAt: record.createdAt });
  for (const node of brain.atlas) located.push({ kind: "atlas", id: node.id, createdAt: node.createdAt });
  for (const item of brain.ephemera) located.push({ kind: "ephemera", id: item.id, createdAt: item.createdAt, ...(item.handle === undefined ? {} : { own: item.handle }) });

  // Collapse-time convention: creation order, ties broken by id (§5.4) —
  // order is a convention at rebuild, not a product requirement.
  return located.sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
}

/**
 * Bring the stored table in step with the records without renumbering what
 * already has a handle: vanished records drop out, newcomers take the next
 * free number in their prefix. Deterministic — newcomers are assigned in
 * creation order.
 */
export function reconcileHandles(brain: CartoBrain): CartoBrain {
  const located = locate(brain);
  const locatedIds = new Set(located.map((record) => `${record.kind}:${record.id}`));

  const counters: Record<string, number> = { ...brain.handles.counters };
  const entries: RecordHandle[] = brain.handles.entries.filter((entry) => locatedIds.has(`${entry.kind}:${entry.id}`));
  const handled = new Set(entries.map((entry) => `${entry.kind}:${entry.id}`));

  const newcomers = located.filter((record) => !handled.has(`${record.kind}:${record.id}`));
  for (const record of newcomers) {
    // A pinned item keeps the handle it landed with: assigned once by the
    // generation's numbering, not by this table's counter, which is why this
    // table does not move the counters for it (the collapse advances them).
    if (record.own !== undefined) {
      entries.push({ kind: record.kind, id: record.id, handle: record.own, timestamp: record.createdAt });
      continue;
    }
    const prefix = PREFIX[record.kind];
    const next = (counters[prefix] ?? 0) + 1;
    counters[prefix] = next;
    entries.push({ kind: record.kind, id: record.id, handle: `${prefix}${next}`, timestamp: record.createdAt });
  }
  return { ...brain, handles: { counters, entries } };
}

export function handleOf(table: HandleTable, kind: HandleKind, id: RecordId): string | undefined {
  return table.entries.find((entry) => entry.kind === kind && entry.id === id)?.handle;
}

export function findByHandle(table: HandleTable, handle: string): RecordHandle | undefined {
  return table.entries.find((entry) => entry.handle === handle);
}

export function handleTableFor(brain: CartoBrain): HandleTable {
  return reconcileHandles(brain).handles;
}
