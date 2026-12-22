/**
 * The agent has no `tree` tool and the person's Tree view numbers nothing: a
 * file gets its handle from a file tool or a pin. These tests need many files
 * numbered, so `browser` lists the project the way the view does (a folder
 * listed whole retires what is gone from it) and then numbers what it listed.
 */
import { relative, resolve } from "node:path";

import { emptyBrain } from "../dist/domain/records.js";
import { formatSize, ProjectFiles } from "../dist/runtime/project-files.js";
import { TreeView } from "../dist/ui/tree-view.js";

/** A Tree view on `anchor` with every folder open down to `depth` levels, and the entries it shows. */
export const openTo = async ({ root, brain = emptyBrain(), table, anchor = root, depth = 2, files }) => {
  const view = new TreeView();
  view.setRoom(1); // Nothing opens by itself.
  view.setData({ root, brain, files });
  const start = resolve(root, anchor);
  view.startAt(start);
  const entries = [];
  for (let last; ; view.handleInput("j")) {
    const entry = view.selectedEntry();
    if (entry === undefined || entry.path === last) break;
    last = entry.path;
    entries.push(entry);
    if (entry.directory && relative(start, entry.path).split("/").length < depth) view.handleInput("l");
  }
  view.handleInput("g");
  if (table !== undefined) await view.refresh({ root, brain, files }, table);
  return { view, start, entries };
};

export const browser = ({ root, brain }) => ({
  execute: async ({ anchor = root, depth = 2 } = {}) => {
    const table = await brain.treeHandles(root);
    const { start, entries } = await openTo({ root, brain: await brain.read(), table, anchor, depth });
    const handles = entries.length === 0 ? [] : await table.assign(entries.map((entry) => entry.path), entries.map((entry) => (entry.directory ? "dir" : "file")));
    const lines = entries.map((entry, index) => `${"  ".repeat(relative(start, entry.path).split("/").length)}${entry.name}${entry.directory ? "/" : ""}  ${formatSize(entry.size)}  ${handles[index]}`);
    return { output: [{ type: "text", text: [`tree: ${relative(root, start) || "."}`, ...lines].join("\n") }] };
  },
});

/** The whole project as lines, for a test of what is listed and what is not. */
export const listing = (root, start = root, options = {}) => {
  const files = new ProjectFiles(root, options.ignored === true);
  files.walkNow();
  const lines = [];
  const walk = (path, level) => {
    for (const entry of files.folder(path)?.entries ?? []) {
      const size = entry.directory ? files.total(entry.path).bytes : entry.size;
      lines.push(`${"  ".repeat(level)}${entry.name}${entry.directory ? "/" : ""}  ${formatSize(size)}`);
      if (entry.directory) walk(entry.path, level + 1);
    }
  };
  walk(start, 1);
  return { lines, files, total: files.total(start) };
};

let calls = 0;
/** The agent's one way to pin: `collapse` with these handles in `keep`. Only the tool call: the host's collapse is the caller's. */
export const keepWith = (tools) => (...keep) => {
  calls += 1;
  const collapse = Array.isArray(tools) ? tools.find((tool) => tool.name === "collapse") : tools.collapse;
  return collapse.execute({ message: "Collapsing.", next: "Go on.", keep, archive: [] }, { now: Date.now, callId: `keep-${calls}` }, {});
};
