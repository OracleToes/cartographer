// -> ADR-0003 -- §7: given once, and never reused
import type { CartoBrain, HandleKind, HandleTable, RecordHandle, RecordId } from "./records.js";

const PREFIX: Record<HandleKind, string> = {
  ledger: "L",
  chat: "C",
  atlas: "A",
  // -> ADR-0003 -- §7: a pinned item keeps the letter ephemera have everywhere
  ephemera: "X",
};

interface Located {
  kind: HandleKind;
  id: RecordId;
  createdAt: number;
  /** The handle a pinned item landed with, such as `R3`; absent on one from before handles were stable. */
  own?: string;
}

function locate(brain: CartoBrain): Located[] {
  const located: Located[] = [];
  for (const entry of brain.ledger) located.push({ kind: "ledger", id: entry.id, createdAt: entry.createdAt });
  for (const record of brain.chat) located.push({ kind: "chat", id: record.id, createdAt: record.createdAt });
  for (const node of brain.atlas) located.push({ kind: "atlas", id: node.id, createdAt: node.createdAt });
  for (const item of brain.ephemera) located.push({ kind: "ephemera", id: item.id, createdAt: item.createdAt, ...(item.handle === undefined ? {} : { own: item.handle }) });

  // -> ADR-0003 -- §7: a convention for the order, not a requirement
  return located.sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
}

/** Handles of gone records drop out and new records take the next free numbers; all others stay. */
export function reconcileHandles(brain: CartoBrain): CartoBrain {
  const located = locate(brain);
  const locatedIds = new Set(located.map((record) => `${record.kind}:${record.id}`));

  const counters: Record<string, number> = { ...brain.handles.counters };
  const entries: RecordHandle[] = brain.handles.entries.filter((entry) => locatedIds.has(`${entry.kind}:${entry.id}`));
  const handled = new Set(entries.map((entry) => `${entry.kind}:${entry.id}`));

  const newcomers = located.filter((record) => !handled.has(`${record.kind}:${record.id}`));
  for (const record of newcomers) {
    // -> ADR-0003 -- §7: the generation numbered it, so the counters here do not move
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
