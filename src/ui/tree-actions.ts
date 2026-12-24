// -> ADR-0009 -- §12: apart from `app.ts`, so that a test presses a key as the app takes it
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

/** The Tree's commands. None is available while `/` takes text: a key is a letter of the search then. */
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

// -> ADR-0009 -- §13: a key is an answer before it is a command
/** Called before the registry sees a key: any key but `d` and `esc` takes the view's question back. */
export function keepFromDeleting(view: TreeView, data: string): void {
  const mouse = data.startsWith("\x1b[<");
  if (view.waitsToDelete() && !mouse && !isKeyRelease(data) && !matchesKey(data, "d") && !matchesKey(data, "escape")) view.disarm();
}

/** Give the view its acts. */
export function connectTree(view: TreeView, host: TreeHost): void {
  const env = host.env ?? process.env;
  const shown = (path: string): string => relative(host.root, path);

  // -> ADR-0009 -- §12: one file is one pin, whichever side placed it
  /** Pin the file, or take off the pin it has, the agent's too. */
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
    // -> SPEC.md -- §6.3: only a pin gives a handle here
    await (await host.brain.treeHandles(host.root)).assign([path], "file");
    host.notice(`pinned ${shown(path)} (you): the head reads it at the next collapse`);
  };

  // -> SPEC.md -- §6.3: a pin of a deleted file goes, the agent's too
  /** Take off the pins of a path and of all below it; returns how many. */
  const unpinUnder = async (path: string): Promise<number> => {
    const gone = (await host.brain.read()).files.filter((file) => isUnder(resolve(host.root, file.path), path));
    for (const file of gone) await host.brain.apply({ kind: "file.pin", path: file.path, pinned: null }, Date.now());
    return gone.length;
  };

  // -> ADR-0009 -- §10: a second delete could meet a new file of the same name
  /** The paths that are being deleted now. */
  const leaving = new Set<string>();

  // -> SPEC.md -- §6.3: a trash that refuses deletes nothing, and the view asks again
  /** Deletes the entry once the question was answered. */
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
    // -> ADR-0009 -- §10: a notice of its own, or a long path pushes it off a narrow screen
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
