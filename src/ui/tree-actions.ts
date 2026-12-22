/**
 * What the person does to a file from the Tree view (§6.3, §8): the commands on
 * its keys, and the acts behind them.
 *
 * They are apart from `app.ts` so that a test can press a key the way the app
 * takes it: through the registry first, and only then through the view.
 */
import { relative, resolve } from "node:path";

import { isKeyRelease, matchesKey } from "@earendil-works/pi-tui";

import type { BrainStore } from "../runtime/brain-store.js";
import { deleteForGood, isThere, isUnder, moveToTrash, trashProgram } from "../runtime/project-files.js";
import { assertPinnableFile } from "../runtime/workspace.js";
import type { Command } from "./commands.js";
import type { TreeView } from "./tree-view.js";

export interface TreeHost {
  root: string;
  brain: Pick<BrainStore, "read" | "apply" | "treeHandles">;
  /** Whether the Tree is the open view. */
  open: () => boolean;
  notice: (text: string) => void;
  /** Open a file in the person's editor. */
  edit: (path: string) => void;
  /** A pin or a file changed: read the views again and draw. */
  changed: () => Promise<void>;
  /** Where `gio` is looked for. */
  env?: NodeJS.ProcessEnv;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The Tree's commands. None is available while `/` takes text: the key is a letter of the search then. */
export function treeCommands(view: TreeView, host: TreeHost): Command[] {
  const ready = (): boolean => host.open() && !view.isFiltering();
  const inList = (): boolean => ready() && !view.isReading();
  return [
    {
      id: "tree-edit",
      brief: "edit",
      group: "the workspace",
      label: "open the file under the cursor in your editor",
      hint: "$VISUAL, else $EDITOR, else vi; Carto comes back when it closes",
      key: "e",
      run: () => {
        const entry = view.selectedEntry();
        if (entry !== undefined) host.edit(entry.path);
      },
      available: () => ready() && view.selectedEntry()?.directory === false,
    },
    {
      id: "pin-tree-file",
      brief: "pin",
      group: "the workspace",
      label: "pin or unpin the file under the cursor",
      hint: "a pinned file is read again at every collapse, so the head holds it as it stands",
      key: "p",
      run: () => view.pinSelected(),
      available: ready,
    },
    {
      id: "tree-delete",
      brief: "delete",
      group: "the workspace",
      label: "delete the file or folder under the cursor",
      hint: "press it again a moment later: to the trash, or for good where there is no trash",
      key: "d",
      once: true,
      run: () => view.deleteSelected(),
      available: inList,
    },
    {
      id: "tree-ignored",
      brief: "ignored",
      group: "the workspace",
      label: "show or hide the files git ignores",
      key: "i",
      run: () => view.toggleIgnored(),
      available: inList,
    },
    {
      id: "tree-anchor-here",
      brief: "start here",
      group: "the workspace",
      label: "start the tree at the folder under the cursor",
      key: ">",
      run: () => view.startHere(),
      available: inList,
    },
    {
      id: "tree-anchor-up",
      brief: "up",
      group: "the workspace",
      label: "start the tree one folder up",
      key: "<",
      run: () => view.startAbove(),
      available: inList,
    },
  ];
}

/**
 * Seen before the registry sees the key: any key but `d` answers the view's
 * question with no, whichever command the key goes on to run. `esc` is left to
 * the view, which takes it as the answer and does nothing else.
 */
export function keepFromDeleting(view: TreeView, data: string): void {
  const mouse = data.startsWith("\x1b[<");
  if (view.waitsToDelete() && !mouse && !isKeyRelease(data) && !matchesKey(data, "d") && !matchesKey(data, "escape")) view.disarm();
}

/** Give the view its acts. */
export function connectTree(view: TreeView, host: TreeHost): void {
  const env = host.env ?? process.env;
  const shown = (path: string): string => relative(host.root, path);

  /**
   * Pin or unpin (§3.2). The person may pin or unpin any file, the agent's pins
   * too. The pin is keyed by the absolute path the tree names, the key
   * `collapse`'s `keep` writes, so one file is one pin whichever side placed it.
   */
  const pin = async (path: string, directory: boolean): Promise<void> => {
    if (directory) {
      host.notice("a folder holds no bytes to keep; pin a file in it");
      return;
    }
    const held = (await host.brain.read()).files.find((file) => resolve(host.root, file.path) === path);
    if (held !== undefined) {
      await host.brain.apply({ kind: "file.pin", path: held.path, pinned: null }, Date.now());
      host.notice(held.pinned === "user" ? `unpinned ${shown(path)}` : `took the agent's pin off ${shown(path)}`);
      return;
    }
    assertPinnableFile(host.root, path);
    await host.brain.apply({ kind: "file.pin", path, pinned: "user" }, Date.now());
    // The one thing here that numbers a file: the pin is named by its handle (§5.4).
    await (await host.brain.treeHandles(host.root)).assign([path], "file");
    host.notice(`pinned ${shown(path)} (you): the head reads it at the next collapse`);
  };

  /** Take off the pins of what was deleted, the agent's too: each names a file that is gone. Returns how many. */
  const unpinUnder = async (path: string): Promise<number> => {
    const gone = (await host.brain.read()).files.filter((file) => isUnder(resolve(host.root, file.path), path));
    for (const file of gone) await host.brain.apply({ kind: "file.pin", path: file.path, pinned: null }, Date.now());
    return gone.length;
  };

  /** What is being deleted now. A slow trash leaves the entry on the screen, and a second delete of it could meet a new file of the same name. */
  const leaving = new Set<string>();

  /** The second `d`. A trash that refuses deletes nothing: the view asks again, for a delete that is final. */
  const remove = async (path: string, permanent: boolean): Promise<void> => {
    if (leaving.has(path)) {
      host.notice(`already being deleted: ${shown(path)}`);
      return;
    }
    leaving.add(path);
    try {
      await removeNow(path, permanent);
    } finally {
      leaving.delete(path);
    }
  };

  const removeNow = async (path: string, permanent: boolean): Promise<void> => {
    if (!(await isThere(path))) {
      host.notice(`nothing deleted: no file is found under the name ${shown(path)}`);
      return;
    }
    host.notice(`${permanent ? "deleting" : "moving to the trash"}: ${shown(path)}`);
    if (permanent) await deleteForGood(host.root, path);
    else {
      try {
        await moveToTrash(host.root, path, env);
      } catch (error) {
        view.askForGood(path, errorText(error));
        host.notice(`not deleted: ${errorText(error)}`);
        return;
      }
    }
    view.removed(path);
    host.notice(permanent ? `deleted ${shown(path)} for good` : `moved ${shown(path)} to the trash`);
    // In a notice of its own: at the end of the one above, a long path pushes it off a narrow screen.
    const pins = await unpinUnder(path).catch((error: unknown) => errorText(error));
    if (typeof pins === "string") host.notice(`its pin stays: ${pins}`);
    else if (pins > 0) host.notice(pins === 1 ? "its pin is removed" : `${pins} pins removed`);
    await (await host.brain.treeHandles(host.root)).retire(path);
  };

  const act = (what: string, work: () => Promise<void>): void => {
    void work()
      .catch((error: unknown) => host.notice(`${what} failed: ${errorText(error)}`))
      .then(() => host.changed())
      .catch(() => undefined);
  };
  view.hasTrash = () => trashProgram(env) !== undefined;
  view.onTogglePin = (path, directory) => act("pin", () => pin(path, directory));
  view.onDelete = (path, permanent) => act("delete", () => remove(path, permanent));
}
