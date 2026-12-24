// -> ADR-0004 -- §14: pi loads the whole session at every call
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ContextView, Conversation, EntryId } from "@earendil-works/pi-durable";

interface Kept {
  view?: ContextView;
  /** The read under way or last finished; the next one waits for it. */
  turn: Promise<unknown>;
}

const keptViews = new WeakMap<Conversation, Kept>();

// -> ADR-0004 -- §14: every reader shares the view, so a change to it must be an error here
function freezeDeep(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  for (const child of Object.values(value)) freezeDeep(child);
  Object.freeze(value);
}

/** What `conversation.context()` returns now, loaded again only after a new entry. Read-only. */
export function sharedContext(conversation: Conversation): Promise<ContextView> {
  const kept: Kept = keptViews.get(conversation) ?? { turn: Promise.resolve() };
  keptViews.set(conversation, kept);
  const read = async (): Promise<ContextView> => {
    if (kept.view !== undefined) {
      // -> ADR-0004 -- §14: a new session has no entry yet, and then any entry is newer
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

// -> ADR-0004 -- §14: `read` comes first, so that a change during a refresh is seen by the next call
/** Runs `refresh`, and answers true, only when a value of `read` changed since the last success. */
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
