/**
 * The Tree view (§6.3): the project as the harness uses it.
 *
 * The tree at the anchor and depth the person sets, opened up: every file and directory (with the project handle the agent knows it by, if it has one), the
 * Atlas nodes attached to each file, the pinned files the head is holding, and
 * what the agent can do with an entry.
 *
 * Posting gives the shape (one pane, a header that states what the keys do), and
 * broot gives the tree itself: branches drawn down from the anchor rather than
 * space-indented, a fold per directory so a deep hierarchy stays one screen,
 * and sizes that are honest about what they count — a directory's figure is its
 * scanned subtree, marked when it is only a lower bound.
 *
 * The details are the ones the harness *uses*, and nothing else. A handle is
 * here because a tool takes one, and only the agent's own are shown. An attached node is here because the collapse
 * re-reads a pinned file and the block lists the nodes that name it. A pinned
 * file is here because the head is holding a copy of it. A git status is here
 * because the suite and the repo care — and it is not shown at all when the
 * anchor is not in a repository, so the column never lies about a fact it does
 * not have.
 */
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

import {
  fuzzyFilter,
  Input,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type Focusable,
} from "@earendil-works/pi-tui";

import { handleOf } from "../domain/handles.js";
import type { CartoBrain } from "../domain/records.js";
import { liveStaleMarks } from "../runtime/carto-extension.js";
import { assignShownHandles, formatTreeSize, projectTreeView, TREE_MAX_DEPTH, type TreeEntry, type TreeProjection } from "../runtime/project-tree.js";
import type { ProjectHandles } from "../runtime/tree-handles.js";
import { padLine, tokens } from "./tokens.js";

/** Where the view looks: a directory, how many levels below it, and the page. */
export interface TreeAnchor {
  anchor: string;
  depth: number;
  limit?: number;
  offset?: number;
}

export interface TreeViewData {
  /** The project root, so the header can name the anchor the way the agent thinks of it. */
  root: string;
  anchor: TreeAnchor;
  brain: CartoBrain;
  /**
   * F/D handles to show, by absolute path, when the caller already has them
   * (a preview). The running app leaves this out and calls `loadHandles`,
   * which reads and assigns them in the project's table.
   */
  agentHandles?: ReadonlyMap<string, string> | undefined;
}

/** One row of the rendered tree: an entry plus the folder lines that lead to it. */
interface Row {
  entry: TreeEntry;
  /** Depth below the anchor: 1 is the anchor's own contents. */
  level: number;
  /** Whether this entry is the last child on each level, from the anchor down. */
  last: boolean[];
  /** True when the row is a directory whose children are collapsed. */
  folded: boolean;
  /** Files below a collapsed directory, so a folded row can say how much it hides. */
  hidden: number;
}

const isPrefix = (child: string, parent: string): boolean =>
  child.startsWith(parent.endsWith("/") ? parent : `${parent}/`);

/** The git status letters for a set of paths, or nothing when this is not a repository. */
function gitStatuses(root: string, paths: readonly string[]): Map<string, string> | undefined {
  let top: string;
  try {
    const asked = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: root, encoding: "utf8" });
    if (asked.status !== 0 || asked.stdout.trim() === "") return undefined;
    top = resolve(asked.stdout.trim());
  } catch {
    return undefined;
  }
  // Git names paths relative to the repository, not necessarily the project.
  // Preserve the tree's lexical paths even when the project root is a symlink.
  let realRoot: string;
  try { realRoot = realpathSync(root); } catch { return undefined; }
  const wanted = new Map(paths.map((path) => [relative(top, resolve(realRoot, relative(resolve(root), path))), path]));
  const statuses = new Map<string, string>();
  try {
    // `-z`: NUL-separated, so a path with a space or a newline is not parsed wet.
    // `--untracked-files=all` names the new files themselves rather than their
    // directory, which is the fact the tree wants per file.
    const shown = spawnSync("git", ["status", "--porcelain", "-z", "--untracked-files=all"], {
      cwd: top,
      encoding: "utf8",
    });
    if (shown.status !== 0 || typeof shown.stdout !== "string") return statuses;
    const records = shown.stdout.split("\u0000");
    for (let i = 0; i < records.length; i += 1) {
      const record = records[i] ?? "";
      if (record.length < 4) continue;
      const rawCode = record.slice(0, 2);
      const code = rawCode.trim();
      const path = wanted.get(record.slice(3));
      // In porcelain -z, a rename/copy's source is the next NUL field, not
      // another status record, even when the destination is outside our view.
      if (/[RC]/.test(rawCode)) i += 1;
      if (path !== undefined) statuses.set(path, code === "??" ? "new" : code);
    }
  } catch {
    // A repository that cannot be read is not a fact about the tree.
  }
  return statuses;
}

export class TreeView implements Component, Focusable {
  focused = false;
  onBack?: () => void;
  /** Move the view to another page, depth or anchor. The host keeps the place and refreshes the view. */
  onMove?: (to: { anchor?: string; depth?: number; offset: number }) => void;
  /** Fired on `p` over a row: pin or unpin it. `directory` is true for a folder, which cannot be pinned. */
  onTogglePin?: (path: string, directory: boolean) => void;
  /**
   * Called with the drawn line of the selected row on the render after the
   * selection may have moved (a key, a click, a new selection after a refresh).
   * The view does not scroll itself, and a ScrollView does not follow a child's
   * cursor: the app uses this to keep the cursor in view (§9). It is not called
   * on other renders, so the wheel can scroll the cursor off screen.
   */
  onCursorLine?: (line: number) => void;
  /** Set when the selection may have moved: the next render reports the cursor line once. */
  private revealCursor = true;

  private data: TreeViewData | undefined;
  private projection: TreeProjection | undefined;
  private rows: Row[] = [];
  private selectedIndex = 0;
  /** Folded directories, by absolute path. Nothing is folded until the person folds it. */
  private folded = new Set<string>();
  private mtimes: Map<string, number> = new Map();
  private git: Map<string, string> | undefined;
  /** Which note the detail pane is showing: the selection, or a note the cursor was opened onto. */
  private detailNote: string | undefined;
  private showPinnedOnly = false;
  private readonly filterInput = new Input({ prompt: "/" });
  private filtering = false;
  /** Files the head is holding, by absolute path, and whether the copy is stale (§5.5). */
  private pinnedFiles = new Map<string, { stale: boolean }>();
  /** Handles of Atlas notes that drifted from the file they attach to. */
  private staleNotes = new Set<string>();
  /** Where each rendered row landed, so a click never has to guess. */
  private hits: Array<{ start: number; end: number; index: number }> = [];
  /** Where the selected row was drawn in the last frame: the ScrollView has none of its own. */
  private cursorLine = 0;
  /** The project table's handles for the entries this view shows, by absolute path; filled by `setDataWithHandles`. */
  private handles: ReadonlyMap<string, string> = new Map();

  private table: ProjectHandles | undefined;
  private noticed: string | undefined;
  private filling = false;
  private refill = false;
  /** Called when handles arrive after a keypress, so the host redraws. */
  onHandles?: () => void;
  /** Called (once per distinct message) when the project's handle table cannot be read. */
  onNotice?: (text: string) => void;

  /** Counts refreshes, so an older one that finishes late never replaces a newer one. */
  private refreshSeq = 0;

  setData(data: TreeViewData): void {
    this.refreshSeq += 1;
    this.apply(data, projectTreeView(data.root, data.anchor.anchor, data.anchor.depth, data.brain, data.anchor), data.agentHandles ?? new Map());
  }

  /**
   * The refresh the running app makes. The entries this view shows (not those
   * inside a folded directory, not those a filter hides) get their project
   * handles from the project's table: a new entry takes
   * the next number in display order, a known one keeps its own, and a
   * completely-listed directory retires what is gone.
   * The data and its handles land together. It never throws: if the table
   * cannot be read the tree is shown without handles and `onNotice` says why.
   */
  async setDataWithHandles(data: TreeViewData, table: ProjectHandles): Promise<void> {
    const seq = ++this.refreshSeq;
    const projection = projectTreeView(data.root, data.anchor.anchor, data.anchor.depth, data.brain, data.anchor);
    let handles: ReadonlyMap<string, string> = new Map();
    try {
      const only = new Set(this.visibleRows(projection).filter((row) => !row.entry.contextOnly).map((row) => row.entry.path));
      const done = await assignShownHandles(table, projection, { only });
      handles = done.handles;
      this.noticed = undefined;
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (this.noticed !== text) {
        this.noticed = text;
        this.onNotice?.(`tree handles unavailable: ${text}`);
      }
    }
    if (seq !== this.refreshSeq) return;
    this.table = table;
    this.apply(data, projection, handles);
  }

  /**
   * After a fold, unfold or filter change: entries that just became visible
   * and have no handle yet get one, like the rows a page shows. Known handles
   * are read back; only newcomers are written.
   */
  private fillVisible(): void {
    const table = this.table;
    const projection = this.projection;
    if (table === undefined || projection === undefined) return;
    const missing = new Set(this.visibleRows().filter((row) => !row.entry.contextOnly && !this.handles.has(row.entry.path)).map((row) => row.entry.path));
    if (missing.size === 0) return;
    if (this.filling) { this.refill = true; return; }
    this.filling = true;
    void (async () => {
      try {
        const { handles } = await assignShownHandles(table, projection, { only: missing });
        if (this.projection === projection) {
          this.handles = new Map([...this.handles, ...handles]);
          this.onHandles?.();
        }
      } catch { /* the next refresh reports a table that cannot be read */ }
      this.filling = false;
      if (this.refill) { this.refill = false; this.fillVisible(); }
    })();
  }

  private apply(data: TreeViewData, projection: TreeProjection, handles: ReadonlyMap<string, string>): void {
    const before = this.selectedRow()?.entry.path;
    this.data = data;
    this.projection = projection;
    this.handles = handles;
    this.refreshFacts();
    this.selectAfter(this.selectedIndex);
    // A refresh that leaves the cursor on the same entry leaves the pane where
    // the person scrolled it; a new page or a vanished entry brings it back.
    if (this.selectedRow()?.entry.path !== before) this.revealCursor = true;
  }

  /**
   * The facts that live outside the tree: mtimes, git status, which files are
   * pinned, and which notes have drifted. Recomputed whenever the data does, so
   * the view shows what is true now rather than what was true at the last scan.
   */
  private refreshFacts(): void {
    const projection = this.projection;
    if (projection === undefined || this.data === undefined) return;
    const brain = this.data.brain;
    this.mtimes.clear();

    // Unpinned files first: the head is the only place a pinned file's bytes
    // live, so a pinned file's mtime is not what the agent read (§5.1).
    this.pinnedFiles.clear();
    for (const file of brain.files) {
      this.pinnedFiles.set(resolve(this.data.root, file.path), { stale: file.stale === true });
    }

    // The same list the state block calls stale, not a second opinion: a note
    // the tree marks drifted and the block does not would be two harnesses
    // disagreeing about one file (§5.5).
    this.staleNotes.clear();
    for (const mark of liveStaleMarks(brain, this.data.root)) this.staleNotes.add(mark.label);

    const paths: string[] = [];
    const collect = (entry: TreeEntry, level: number): void => {
      if (level > projection.depth) return;
      for (const child of entry.children ?? []) {
        paths.push(child.path);
        collect(child, level + 1);
      }
    };
    collect(projection.entry, 1);
    this.git = gitStatuses(this.data.root, paths);
  }

  private handleOfNode(id: string): string | undefined {
    const brain = this.data?.brain;
    return brain === undefined ? undefined : handleOf(brain.handles, "atlas", id);
  }

  private mtimeOf(path: string): number | undefined {
    const held = this.mtimes.get(path);
    if (held !== undefined) return held;
    try {
      const mtime = statSync(path).mtimeMs;
      this.mtimes.set(path, mtime);
      return mtime;
    } catch {
      // A file that cannot be stat'd has no mtime to offer; it is not a fact.
      return undefined;
    }
  }

  private noteFor(entry: TreeEntry): string | undefined {
    const attached = this.projection?.attached.get(entry.path);
    return attached?.[0];
  }

  private isPinned(entry: TreeEntry): boolean {
    return this.pinnedFiles.has(entry.path);
  }

  /** The rows the cursor walks: the tree, flattened, with folded directories standing for their subtrees. */
  private buildRows(projection = this.projection): Row[] {
    const rows: Row[] = [];
    if (projection === undefined) return rows;
    const walk = (entry: TreeEntry, level: number, last: boolean[]): void => {
      if (level > projection.depth) return;
      const children = entry.children ?? [];
      for (let index = 0; index < children.length; index += 1) {
        const child = children[index];
        if (child === undefined) continue;
        const atEnd = index === children.length - 1;
        const folded = child.directory && this.folded.has(child.path);
        // What a fold is hiding, so the row can say so instead of just looking dead.
        let hidden = 0;
        if (folded) {
          const count = (node: TreeEntry, below: number): void => {
            if (below > projection.depth) return;
            for (const grandchild of node.children ?? []) {
              hidden += 1;
              count(grandchild, below + 1);
            }
          };
          count(child, level + 1);
        }
        rows.push({ entry: child, level, last: [...last, atEnd], folded, hidden });
        // Pinned-only is a filter over the whole page, including descendants
        // hidden by folds. Leaving the filter preserves those folds.
        if (!folded || this.showPinnedOnly) walk(child, level + 1, [...last, atEnd]);
      }
    };
    walk(projection.entry, 1, []);
    if (!this.showPinnedOnly) return rows;
    return rows.filter((row) => !row.entry.directory && this.isPinned(row.entry));
  }

  private visibleRows(projection = this.projection): Row[] {
    const rows = this.buildRows(projection);
    const query = this.filterInput.getValue().trim();
    if (query.length === 0) return rows;
    return fuzzyFilter(rows, query, (row) => row.entry.name);
  }

  /** Tree selection copies the project path, never reads the file as a side effect. */
  selectedText(): string | undefined {
    const row = this.selectedRow();
    if (row === undefined || this.data === undefined) return undefined;
    return relative(this.data.root, row.entry.path) || ".";
  }

  /** The source selected by the cursor, not the display path. */
  selectedEntry(): TreeEntry | undefined {
    return this.selectedRow()?.entry;
  }

  private selectedRow(): Row | undefined {
    return this.visibleRows()[this.selectedIndex];
  }

  private selectAfter(index: number): void {
    const count = this.visibleRows().length;
    this.selectedIndex = count === 0 ? 0 : Math.max(0, Math.min(count - 1, index));
  }

  /**
   * The note the detail pane has open, if `t` opened one. Only the cursor's own
   * keys open it: moving onto a file shows the file, because a pane that changes
   * subject as you walk is a pane you cannot read.
   */
  private shownNote(): { entry: TreeEntry; handle: string } | undefined {
    const selected = this.selectedRow();
    if (this.detailNote !== undefined) {
      const found = this.data?.brain.atlas.find((node) => this.handleOfNode(node.id) === this.detailNote);
      if (found !== undefined) {
        const attached = found.attachments.find((attachment) => attachment.kind === "file");
        const path = attached?.kind === "file" ? resolve(this.data?.root ?? "", attached.path) : selected?.entry.path ?? "";
        return { entry: this.projection?.entry ?? { name: "", path, directory: false, size: 0 }, handle: this.detailNote };
      }
    }
    return undefined;
  }

  /** `t` over a file: open the note attached to it, or leave the detail on the selection. */
  private toggleNote(): void {
    const selected = this.selectedRow();
    if (selected === undefined || selected.entry.directory) {
      this.detailNote = undefined;
      return;
    }
    const handle = this.noteFor(selected.entry);
    this.detailNote = handle === undefined ? undefined : this.detailNote === handle ? undefined : handle;
  }

  /** True while `/` is taking text: a command key is a letter of the filter then. */
  isFiltering(): boolean {
    return this.filtering;
  }

  /**
   * Pin or unpin the file under the cursor, the act `p` performs (§3.2). The
   * person may pin or unpin any file; the callback gets the entry's absolute
   * path, the same key `collapse`'s `keep` writes, so one file is one pin. A
   * directory holds no bytes the head could carry, so it names nothing here.
   */
  pinSelected(): void {
    const selected = this.selectedRow();
    if (selected === undefined) return;
    this.onTogglePin?.(selected.entry.path, selected.entry.directory);
  }

  handleInput(data: string): void {
    this.revealCursor = true;
    this.handleKey(data);
    this.fillVisible();
  }

  private handleKey(data: string): void {
    if (this.filtering) {
      this.filterInput.focused = this.focused;
      if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
        this.filtering = false;
        this.filterInput.setValue("");
        this.selectAfter(0);
        return;
      }
      if (matchesKey(data, "enter")) {
        this.filtering = false;
        return;
      }
      if (matchesKey(data, "tab")) return;
      this.filterInput.handleInput(data);
      this.selectAfter(0);
      return;
    }
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      this.onBack?.();
      return;
    }
    if (data === "/") {
      this.filtering = true;
      this.filterInput.setValue("");
      return;
    }
    if (matchesKey(data, "j") || matchesKey(data, "down")) {
      this.selectedIndex = Math.min(this.visibleRows().length - 1, this.selectedIndex + 1);
      this.detailNote = undefined;
      return;
    }
    if (matchesKey(data, "k") || matchesKey(data, "up")) {
      this.selectedIndex = Math.max(0, this.selectedIndex - 1);
      this.detailNote = undefined;
      return;
    }
    if (matchesKey(data, "g")) {
      this.selectedIndex = 0;
      this.detailNote = undefined;
      return;
    }
    if (data === "G") {
      this.selectedIndex = Math.max(0, this.visibleRows().length - 1);
      this.detailNote = undefined;
      return;
    }
    if (data === "[" || data === "]") {
      const page = this.projection?.page;
      if (page !== undefined) {
        const offset = data === "[" ? Math.max(0, page.offset - page.limit) : page.end;
        if (offset !== page.offset && (data === "[" || page.end < page.total)) this.onMove?.({ offset });
      }
      return;
    }
    if (data === "+" || data === "=") { this.changeDepth(1); return; }
    if (data === "-") { this.changeDepth(-1); return; }
    if (data === ">") { this.anchorAtSelected(); return; }
    if (data === "<") { this.anchorUp(); return; }
    // `h`/`l` fold and unfold rather than navigate: in a tree, the hierarchy is
    // the thing you are moving through, and broot's folds are what keep it small.
    if (matchesKey(data, "h") || matchesKey(data, "left")) {
      this.foldAt(true);
      return;
    }
    if (matchesKey(data, "l") || matchesKey(data, "right") || matchesKey(data, "enter") || matchesKey(data, "space")) {
      this.foldAt(false);
      return;
    }
    if (matchesKey(data, "p")) {
      this.pinSelected();
      return;
    }
    if (matchesKey(data, "t")) {
      this.toggleNote();
      return;
    }
    if (matchesKey(data, "f")) {
      this.showPinnedOnly = !this.showPinnedOnly;
      this.selectAfter(0);
      this.detailNote = undefined;
      return;
    }
  }

  /** Show more or fewer levels below the anchor. Every file is reachable by depth and paging, so every file can be pinned. */
  changeDepth(by: 1 | -1): void {
    const now = this.projection?.depth;
    if (now === undefined) return;
    const depth = Math.min(TREE_MAX_DEPTH, Math.max(1, now + by));
    if (depth !== now) this.onMove?.({ depth, offset: 0 });
  }

  /** Start the tree at the selected directory, or at the directory that holds the selected file. */
  anchorAtSelected(): void {
    const selected = this.selectedRow();
    if (selected === undefined) return;
    this.anchorTo(selected.entry.directory ? selected.entry.path : dirname(selected.entry.path));
  }

  /** Start the tree one directory up, never above the project root. Skips a directory that is gone, so a deleted anchor is no trap. */
  anchorUp(): void {
    if (this.projection === undefined || this.data === undefined) return;
    const root = resolve(this.data.root);
    if (this.projection.anchor === root) return;
    let up = dirname(this.projection.anchor);
    while (up !== root && !existsSync(up)) up = dirname(up);
    this.anchorTo(up);
  }

  private anchorTo(anchor: string): void {
    if (anchor === this.projection?.anchor) return;
    this.selectedIndex = 0;
    this.detailNote = undefined;
    this.onMove?.({ anchor, offset: 0 });
  }

  /** Fold the selected directory, or unfold it. On a file, on a fold, the parent closes. */
  private foldAt(fold: boolean): void {
    const selected = this.selectedRow();
    if (selected === undefined) return;
    if (selected.entry.directory) {
      if (fold) this.folded.add(selected.entry.path);
      else this.folded.delete(selected.entry.path);
      return;
    }
    // A file has nothing to fold, so `h` closes the directory it is in: one key
    // still moves you up a level in the hierarchy.
    if (!fold) return;
    const parent = selected.entry.path.slice(0, selected.entry.path.lastIndexOf("/"));
    if (parent.length === 0) return;
    this.folded.add(parent);
    this.selectAfter(this.selectedIndex);
  }

  handleMouse(event: import("@earendil-works/pi-tui").TuiMouseEvent): import("@earendil-works/pi-tui").TuiMouseEventResult | undefined {
    if (event.type === "wheel") return undefined; // the scroll view owns the wheel
    if (event.type === "press") return { handled: true, focus: true };
    if (event.type !== "click") return undefined;
    const hit = this.hits.find((range) => event.y >= range.start && event.y < range.end);
    if (hit === undefined) return undefined;
    this.selectedIndex = hit.index;
    this.detailNote = undefined;
    this.revealCursor = true;
    return { handled: true, render: true, focus: true };
  }

  invalidate(): void {
    // Stateless rendering from the projection.
  }

  /** The anchor as the agent thinks of it: `.` at the root, else the path inside it. */
  private anchorLabel(): string {
    if (this.data === undefined || this.projection === undefined) return ".";
    const rel = relative(resolve(this.data.root), this.projection.anchor);
    return rel === "" ? "." : rel;
  }

  /** The branch cells that lead to a row, the way broot draws them. */
  private branch(last: boolean[]): string {
    if (last.length === 0) return "";
    const lead = last
      .slice(0, -1)
      .map((ended) => (ended ? "   " : "│  "))
      .join("");
    return `${lead}${last[last.length - 1] ? "└─ " : "├─ "}`;
  }

  private renderRow(row: Row, width: number, selected: boolean): string[] {
    const cursor = selected ? tokens.accent("▌") : " ";
    const handle = this.handles.get(row.entry.path);
    // One cell between the handle and the name, so `F9` and `F10` line up: a
    // column that shifts at the tenth file is a column you cannot read down.
    const handleText = handle === undefined ? "" : `${handle.padEnd(3)} `;
    const branch = this.branch(row.last);
    const glyph = row.entry.directory ? (row.folded ? "▸" : "▾") : "·";
    const name = row.entry.directory ? `${row.entry.name}/` : row.entry.name;
    const painted = selected ? tokens.bold(tokens.text(name)) : tokens.text(name);

    // Marks sit beside the name, one glyph each, in the order they matter: what
    // the head is holding, what has drifted, what the repository says.
    const marks: string[] = [];
    if (this.isPinned(row.entry)) marks.push(tokens.pin("P"));
    const note = this.noteFor(row.entry);
    if (note !== undefined) {
      marks.push(this.staleNotes.has(note) ? tokens.warn(`${note}!`) : tokens.atlas(note));
    }
    const git = this.git?.get(row.entry.path);
    if (git !== undefined) marks.push(tokens.warn(git));
    if (row.folded && row.hidden > 0) marks.push(tokens.faint(`+${row.hidden}`));

    // The figures are right-aligned in their own column, so a column of sizes is
    // read down rather than scanned along — the sidebar's rule, applied here.
    const sizeText = formatTreeSize(row.entry);
    const leftWith = (treeBranch: string) => ` ${cursor} ${tokens.faint(treeBranch)}${tokens.faint(glyph)} ${tokens.muted(handleText)}${painted}`;
    // Reserve annotations before truncating the name. Give up size padding and
    // distant branch columns first, so short names stay readable in deep trees.
    const markWidth = Math.max(0, width - visibleWidth(sizeText) - 3);
    const shownMarks = truncateToWidth(marks.join(" "), markWidth, "…");
    const markPart = visibleWidth(shownMarks) > 0 ? `${shownMarks} ` : "";
    const fullSize = sizeText.padStart(6);
    const size = visibleWidth(leftWith(branch)) + 1 + visibleWidth(markPart) + visibleWidth(fullSize) <= width ? fullSize : sizeText;
    const tail = `${markPart}${tokens.muted(size)}`;
    const headWidth = Math.max(0, width - visibleWidth(tail) - 1);
    let compactBranch = branch;
    while (visibleWidth(leftWith(compactBranch)) > headWidth && compactBranch.length > 3) {
      compactBranch = compactBranch.slice(3);
    }
    const head = truncateToWidth(leftWith(compactBranch), headWidth, "…");
    const gap = Math.max(1, width - visibleWidth(head) - visibleWidth(tail));
    const line = padLine(`${head}${" ".repeat(gap)}${tail}`, width);
    return [selected ? tokens.selectedBg(line) : line];
  }

  private renderDetail(entry: TreeEntry, width: number): string[] {
    const lines: string[] = [];
    const handle = this.handles.get(entry.path);
    const shownHandle = handle ?? "—";
    const rel = this.data === undefined ? entry.path : relative(resolve(this.data.root), entry.path);
    const mtime = this.mtimeOf(entry.path);

    lines.push(padLine(` ${tokens.bold(tokens.accent(`[${shownHandle}]`))} ${tokens.bold(entry.directory ? `${rel}/` : rel)}`, width));
    lines.push(padLine(` ${tokens.faint(`${entry.directory ? "directory" : "file"} · ${formatTreeSize(entry)}${mtime === undefined ? "" : ` · ${new Date(mtime).toISOString()}`}`)}`, width));

    // The live pin can be newer than the frozen head; it promises a reread at
    // collapse, not that the current head already contains the file (§5.1).
    if (this.pinnedFiles.has(entry.path)) {
      const held = this.pinnedFiles.get(entry.path);
      lines.push(
        padLine(
          ` ${tokens.pin("P")} ${tokens.text("pinned — read into the head at every collapse")}${held?.stale === true ? ` ${tokens.warn("· stale: the file is gone or has changed")}` : ""}`,
          width,
        ),
      );
    }

    const attached = this.projection?.attached.get(entry.path) ?? [];
    if (attached.length > 0) {
      // The notes that name this file, and whether each still matches it. This is
      // what the agent acts on: a note whose file moved on is the stale mark.
      for (const noteHandle of attached) {
        const node = this.data?.brain.atlas.find((candidate) => this.handleOfNode(candidate.id) === noteHandle);
        const drifted = this.staleNotes.has(noteHandle);
        lines.push(
          padLine(
            ` ${tokens.atlas(noteHandle)} ${tokens.text(node?.title ?? "(note)")}${drifted ? ` ${tokens.warn("· stale: the file changed after this note")}` : ""}`,
            width,
          ),
        );
      }
    }

    const git = this.git?.get(entry.path);
    if (git !== undefined) lines.push(padLine(` ${tokens.faint("git")} ${tokens.warn(git)}`, width));

    // What the agent can do with it, said in the tool's own terms, so the view
    // teaches the interface rather than describing it.
    const usable: string[] = [];
    // The agent names an entry by its project handle, else by path.
    const name = (path: string, handleOf: string | undefined): string => handleOf ?? (relative(resolve(this.data?.root ?? ""), path) || ".");
    if (entry.contextOnly) {
      usable.push("ancestor shown for context; no handle on this page");
    } else if (entry.directory) {
      usable.push("`>` starts the tree here");
    } else {
      usable.push(`\`read ${name(entry.path, handle)}\``);
      usable.push("`collapse` `keep` holds it", "`p` pins or unpins it as you");
    }
    lines.push(padLine(` ${tokens.faint(usable.join(" · "))}`, width));
    return lines;
  }

  private renderNote(handle: string, width: number): string[] {
    const node = this.data?.brain.atlas.find((candidate) => this.handleOfNode(candidate.id) === handle);
    if (node === undefined) return [];
    const lines: string[] = [];
    lines.push(padLine(` ${tokens.atlas(handle)} ${tokens.bold(node.title)}${this.staleNotes.has(handle) ? ` ${tokens.warn("· stale")}` : ""}`, width));
    for (const line of wrapTextWithAnsi(node.text, Math.max(8, width - 3))) lines.push(padLine(`  ${tokens.text(line)}`, width));
    for (const link of node.links) {
      const linked = link;
      lines.push(padLine(`  ${tokens.faint("link")} ${tokens.atlas(linked)}`, width));
    }
    const createdAt = new Date(node.createdAt).toISOString();
    const updatedAt = new Date(node.updatedAt).toISOString();
    lines.push(padLine(`  ${tokens.faint(`created ${createdAt} · updated ${updatedAt}`)}`, width));
    return lines;
  }

  render(width: number): string[] {
    const lines: string[] = [];
    this.hits = [];
    this.rows = this.visibleRows();

    // The header states the anchor the way the block does, because the agent and
    // the person are looking at the same thing.
    const name = tokens.bold(tokens.text("TREE"));
    const anchor = `${tokens.text(this.anchorLabel())} ${tokens.faint(`depth ${this.projection?.depth ?? 1}`)}`;
    const files = this.rows.filter((row) => !row.entry.directory).length;
    const folders = this.rows.filter((row) => row.entry.directory).length;
    const figure = `${tokens.faint(`${folders} ${folders === 1 ? "dir" : "dirs"} · ${files} ${files === 1 ? "file" : "files"}`)}`;
    const query = this.filterInput.getValue();
    let filter = "";
    if (this.filtering) {
      this.filterInput.focused = this.focused;
      const filterWidth = Math.min(24, Math.max(6, visibleWidth(query) + 2));
      filter = ` ${tokens.accent((this.filterInput.render(filterWidth)[0] ?? `/${query}`).trimEnd())}`;
    } else if (query.length > 0) {
      filter = ` ${tokens.accent(`/${query}`)}`;
    }
    const page = this.projection?.page;
    const paging = page !== undefined && (page.offset > 0 || page.end < page.total) ? ` ${tokens.warn(`· ${page.end === page.offset ? "empty" : `${page.offset + 1}–${page.end}`}/${page.total} scanned`)}` : "";
    const partial = this.projection?.entry.incomplete ? ` ${tokens.warn("· partial (>= sizes; entries may be omitted)")}` : "";
    const pinnedOnly = this.showPinnedOnly ? ` ${tokens.pin("· pinned only")}` : "";
    const left = ` ${name} ${tokens.faint("·")} ${anchor} ${figure}${paging}${partial}${filter}${pinnedOnly}`;
    const right = `${tokens.faint("p pin · +/- depth · </> anchor · [/] page · j/k move · h/l fold · t note · f pinned · / filter ")}`;
    const gap = Math.max(1, width - visibleWidth(left) - visibleWidth(right));
    lines.push(tokens.panel(padLine(`${left}${" ".repeat(gap)}${right}`, width)));
    lines.push(padLine("", width));

    if (this.projection === undefined || this.data === undefined) {
      lines.push(`  ${tokens.muted("No project tree yet.")}`);
      this.reportCursor(0);
      return lines;
    }
    if (this.rows.length === 0) {
      lines.push(
        `  ${tokens.muted(
          query.length > 0
            ? `Nothing here matches “${query}”.`
            : this.showPinnedOnly
              ? "No pinned files on this page at this depth."
              : this.projection.page.offset > 0
                ? "This page is empty; use [ to go back."
                : "This directory is empty, or everything in it is ignored.",
        )}`,
      );
      this.cursorLine = 0;
      this.reportCursor(0);
      return lines;
    }

    const selected = this.selectedRow();
    const note = this.shownNote();

    // Two panes where there is room, one where there is not: the project may
    // narrow the terminal, and a tree that loses its hierarchy is not a tree.
    if (width >= 72) {
      const listWidth = Math.min(46, Math.floor(width * 0.46));
      const detailWidth = Math.max(24, width - listWidth - 2);
      const listLines: string[] = [];
      const listStart = lines.length;
      this.rows.forEach((row, index) => {
        const start = lines.length + listLines.length;
        const rendered = this.renderRow(row, listWidth, index === this.selectedIndex);
        if (index === this.selectedIndex) this.cursorLine = listStart + listLines.length;
        listLines.push(...rendered);
        this.hits.push({ start, end: start + rendered.length, index });
      });

      const detail = note === undefined ? this.renderDetail(selected?.entry ?? this.projection.entry, detailWidth) : this.renderNote(note.handle, detailWidth);
      const height = Math.max(listLines.length, detail.length);
      for (let row = 0; row < height; row += 1) {
        const leftCell = listLines[row] ?? padLine("", listWidth);
        const rightCell = detail[row] ?? padLine("", detailWidth);
        lines.push(`${padLine(leftCell, listWidth)}${tokens.seam("│")}${padLine(rightCell, detailWidth)}`);
      }
      this.reportCursor(this.cursorLine);
      return lines;
    }

    // One pane: what the cursor is on, then the tree. The details go above the
    // list because below it they are past the end of a real directory — the row
    // you selected, and the facts about it, should not be at opposite ends of
    // the pane. The tree is the thing with a cursor, so it scrolls.
    if (selected !== undefined) {
      lines.push(...this.renderDetail(selected.entry, width));
      lines.push(padLine("", width));
    }
    for (const [index, row] of this.rows.entries()) {
      const start = lines.length;
      const rendered = this.renderRow(row, width, index === this.selectedIndex);
      if (index === this.selectedIndex) this.cursorLine = start;
      lines.push(...rendered);
      this.hits.push({ start, end: start + rendered.length, index });
    }
    this.reportCursor(this.cursorLine);
    return lines;
  }

  /** Tell the app where the cursor is, once per selection move: other renders leave the scroll alone. */
  private reportCursor(line: number): void {
    if (!this.revealCursor) return;
    this.revealCursor = false;
    this.onCursorLine?.(line);
  }
}
