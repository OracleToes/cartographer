/**
 * The agent has no `tree` tool. The project's handle table is still filled by
 * the code behind the person's Tree view: these tests browse through it and
 * read the scan as text.
 */
import { assignShownHandles, projectTreeView, renderTreeBlock } from "../dist/runtime/project-tree.js";
import { treeLabel } from "../dist/domain/state-block.js";

export const browser = ({ root, brain, session }) => ({
  execute: async ({ anchor = root, depth = 2, offset = 0 }) => {
    const projection = projectTreeView(root, anchor, depth, await brain.read(), { ...session.tree, offset });
    const { handles } = await assignShownHandles(await brain.treeHandles(root), projection);
    const block = renderTreeBlock(projection, handles);
    return { output: [{ type: "text", text: [`tree: ${treeLabel(block.root, root)} (depth ${block.depth})`, ...block.lines.map((line) => `  ${line}`)].join("\n") }] };
  },
});

let calls = 0;
/** The agent's one way to pin: `collapse` with these handles in `keep`. Only the tool call: the host's collapse is the caller's. */
export const keepWith = (tools) => (...keep) => {
  calls += 1;
  const collapse = Array.isArray(tools) ? tools.find((tool) => tool.name === "collapse") : tools.collapse;
  return collapse.execute({ message: "Collapsing.", next: "Go on.", keep, archive: [] }, { now: Date.now, callId: `keep-${calls}` }, {});
};
