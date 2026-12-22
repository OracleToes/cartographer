/**
 * One read of the live session, shared by everything that needs it.
 *
 * pi's `conversation.context()` loads and parses the whole session on every
 * call. pi reuses its last read only for its own runs, and does not export
 * that. The terminal views, the round hooks and a reopen all want the same
 * view, so Carto keeps the last one per conversation and asks pi only for
 * what is newer.
 *
 * The newest entry decides whether a kept view is current: pi never changes a
 * committed entry, and an apply-now edit is an entry of its own. pi still does
 * all the deriving; nothing here interprets an entry.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ContextView, Conversation, EntryId } from "@earendil-works/pi-durable";

interface Kept {
  view?: ContextView;
  /** The read under way or last finished: reads take turns, so each one checks for entries after it was asked. */
  turn: Promise<unknown>;
}

const keptViews = new WeakMap<Conversation, Kept>();

/** Shared by every reader, so a change to it is an error here and not a wrong row somewhere else. */
function freezeDeep(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  for (const child of Object.values(value)) freezeDeep(child);
  Object.freeze(value);
}

/** What `conversation.context()` returns now, loaded only when an entry was committed since the last call. Read-only. */
export function sharedContext(conversation: Conversation): Promise<ContextView> {
  const kept: Kept = keptViews.get(conversation) ?? { turn: Promise.resolve() };
  keptViews.set(conversation, kept);
  const read = async (): Promise<ContextView> => {
    if (kept.view !== undefined) {
      // A new session has no entry yet: then any entry is a newer one.
      const newest = kept.view.entries.at(-1)?.id;
      const after = newest === undefined ? {} : { minEntryId: (newest + 1) as EntryId };
      const newer = await conversation.entries(after, 1, undefined, BACKGROUND_CONTEXT);
      if (newer.items.length === 0) return kept.view;
    }
    const view = await conversation.context(BACKGROUND_CONTEXT);
    freezeDeep(view);
    kept.view = view;
    return view;
  };
  const turn = kept.turn.then(read, read);
  kept.turn = turn.catch(() => undefined);
  return turn;
}

/**
 * Run `refresh` only when `read` differs from what it was at the last refresh
 * that succeeded. `read` lists everything the refresh draws from; its values
 * are compared one by one, by identity. It is read before the refresh, so a
 * change that lands during one is seen by the next call, and a refresh that
 * failed is tried again.
 */
export function whenChanged(read: () => Promise<readonly unknown[]>, refresh: () => Promise<void>): () => Promise<boolean> {
  let shown: readonly unknown[] | undefined;
  return async () => {
    const now = await read();
    if (shown !== undefined && shown.length === now.length && now.every((value, index) => Object.is(value, shown?.[index]))) return false;
    await refresh();
    shown = now;
    return true;
  };
}
