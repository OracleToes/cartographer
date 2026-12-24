/**
 * The Tree view (§6.3): the person's file browser.
 *
 * The list is the project as a tree; the detail is the file under the cursor:
 * what the harness knows of it, then its text. Folders open in place, at any
 * depth. `/` searches the whole project. The person can open a file in their
 * editor, pin it, or delete it from here.
 *
 * The figures are the ones the harness uses. A handle is shown only where the
 * project's table has one: the Tree gives none, so browsing a project does not
 * number it. An attached node is here because the collapse re-reads a pinned
 * file and the block lists the nodes that name it. A folder's size is there
 * once the whole project has been read, and marked when part of it could not be.
 *
 * The cursor is kept by path, never by row number: files come and go while a
 * run works, and the row under the cursor must stay the same file.
 */
import { dirname, relative, resolve } from "node:path";
import { lstatSync } from "node:fs";

import {
  Input,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  
  type Component,
  type Focusable,
  type ScrollView,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

import { handleOf } from "../domain/handles.js";
import type { CartoBrain } from "../domain/records.js";
import { liveStaleMarks } from "../runtime/carto-extension.js";
import {
  atlasAttachedPaths,
  formatSize,
  isUnder,
  ProjectFiles,
  readFileText,
  searchEntries,
  standingFolder,
  TEXT_LIMIT,
  type FileText,
  type FolderTotal,
  type ProjectEntry,
} from "../runtime/project-files.js";
import type { ProjectHandles } from "../runtime/tree-handles.js";
import { filterText, type PanelText } from "./frame.js";
import { wrapText } from "./selection.js";
import { canvasLine, drawable, drawableName, handleColumn, selectedLine, shortTime, tokens } from "./tokens.js";
import { browseRows, firstScreen, matchRows, type Openings, type TreeRow } from "./tree-rows.js";

export interface TreeViewData {
  root: string;
  brain: CartoBrain;
  /** What is known of the project's files. The app shares one with the sidebar; left out, the view makes its own. */
  files?: ProjectFiles;
  /** Handles to show, by absolute path, for a preview that has no table to read them from. */
  agentHandles?: ReadonlyMap<string, string>;
}

/** A delete waiting for its second press. */
interface PendingDelete {
  path: string;
  /** There is no trash, or it refused: the second press deletes for good. */
  permanent: boolean;
  /** Why the trash did not take it. */
  why?: string;
  /** `new` does not take an answer yet; `answered` waits to see that the key is not held. */
  stage: "new" | "ready" | "answered";
  /** The project was walked since the question was put, so its figures are of now. */
  counted: boolean;
}

/** The most matches drawn: the best ones. A longer word finds the rest. */
const MATCH_LIMIT = 500;
/** The rows of the first screen until the pane has been laid out once. */
const ROOM = 24;
/** Lists longer than this are painted around the viewport only. */
const PAINT_ALL = 600;

const plural = (count: number, one: string): string => `${count.toLocaleString("en")} ${one}${count === 1 ? "" : "s"}`;

class Opened implements Openings {
  readonly open = new Set<string>();
  readonly closed = new Set<string>();
}

export class TreeView implements Component, Focusable {
  focused = false;
  onBack?: () => void;
  /** Fired on `p`: pin or unpin this entry. `directory` is true for a folder, which cannot be pinned. */
  onTogglePin?: (path: string, directory: boolean) => void;
  /** Fired on the second `d` over the same entry. The host deletes it, and calls `askForGood` when the trash refuses. */
  onDelete?: (path: string, permanent: boolean) => void;
  /** Whether this machine has a trash, asked at the first `d`. */
  hasTrash: () => boolean = () => false;
  /**
   * Called with the drawn line of the selected row on the render after the
   * selection may have moved (a key, a click, a new selection after a refresh).
   * The view does not scroll itself: the app uses this to keep the cursor in
   * view (§9). It is not called on other renders, so the wheel can scroll the
   * cursor off screen.
   */
  onCursorLine?: (line: number) => void;
  /** Called when a press lands inside a pane, so the host gives this view the keys. */
  onFocus?: () => void;
  /** Whether a press on the text gives it the keys. Not where that would give it the whole pane too: the text would move under the pointer. */
  readsOnPress: () => boolean = () => true;
  /** Called when the picture changed and no key given to this view says so: a command, or something that arrived (a handle, a folder, a file's text). The host redraws. */
  onChange?: () => void;
  /** Called (once per distinct message) when the project's handle table cannot be read. */
  onNotice?: (text: string) => void;
  /** Called when the project must be walked again: a search over old findings, or another set of files. */
  onWalk?: () => void;

  private root = "";
  private brain: CartoBrain | undefined;
  private files: ProjectFiles | undefined;
  /** The folder the tree starts at. */
  private start = "";

  private rows: TreeRow[] = [];
  private selectedIndex = 0;
  private selectedKey: string | undefined;
  private revealCursor = true;
  /** The last frame could not bring the cursor on screen, and this one tries again. */
  private revealedAgain = false;

  private shares: Map<string, number> = new Map();
  /** The room and the folder `shares` was made for; undefined when it must be made again. */
  private sharedFor: { room: number; start: string } | undefined;
  private room = ROOM;
  /** What the person opened and closed while browsing, and among the matches of the present search. */
  private readonly browsing = new Opened();
  private matching = new Opened();
  /** They opened or closed something since the first screen was made: a resize no longer remakes it. */
  private touched = false;

  private readonly filterInput = new Input({ prompt: "/" });
  private filtering = false;
  /** Where the cursor was when the search began: `esc` while typing goes back there. */
  private beforeSearch: string | undefined;
  private matches: ProjectEntry[] = [];
  /** The cursor has not been moved since the search was typed, so it goes to a better match that the walk finds. */
  private onBest = false;
  private showPinnedOnly = false;

  private readingText = false;
  private text: { path: string; stamp: string; content: FileText } | undefined;
  private textWanted: string | undefined;
  private textBusy = false;
  private painted: { content: FileText; width: number; lines: string[] } | undefined;
  private pending: PendingDelete | undefined;
  /** How long a question must stand, with no `d` pressed, before a `d` answers it: longer than a held key takes to repeat. */
  readMs = 700;
  /** The same for a question that took the place of another: the trash refused, and the same key now deletes for good. */
  readAgainMs = 2_500;
  /** How long no other `d` may follow the answer. A held key goes on, and an answer does not. */
  quietMs = 150;
  private lastDelete = Number.NEGATIVE_INFINITY;
  /** The note `t` opened in the detail. */
  private detailNote: string | undefined;

  private pinnedFiles = new Map<string, { stale: boolean }>();
  private attached: ReadonlyMap<string, readonly string[]> = new Map();
  /** Handles of Atlas notes that drifted from the file they attach to. */
  private staleNotes = new Set<string>();
  private git: ReadonlyMap<string, string> = new Map();
  /** The table's handle for each path asked about; undefined for one that has none. */
  private handles = new Map<string, string | undefined>();
  private table: ProjectHandles | undefined;
  private noticed: string | undefined;
  /** Counts refreshes, so an older one that finishes late never replaces a newer one. */
  private refreshSeq = 0;

  /** Where each rendered row landed, so a click never has to guess. */
  private hits = { first: 0, count: 0 };
  /** Cells of the handle column, measured from the rows at each draw; 0 when no row has a handle. */
  private handleCells = 0;
  private listScroll: ScrollView | undefined;
  private detailScroll: ScrollView | undefined;

  attachScrolls(listScroll: ScrollView, detailScroll: ScrollView): void {
    this.listScroll = listScroll;
    this.detailScroll = detailScroll;
  }

  // ── Data ─────────────────────────────────────────────────────────────────

  /** Show the project now, reading what the picture needs without giving the thread back: for a preview and for tests. */
  setData(data: TreeViewData): void {
    this.refreshSeq += 1;
    const files = this.take(data);
    files.readNow(this.onScreen());
    for (let missing = this.plan(); missing.length > 0; missing = this.plan()) files.readNow(missing);
    if (data.agentHandles !== undefined) this.handles = new Map(data.agentHandles);
    this.rebuild();
  }

  /**
   * The refresh the running app makes: read again the folders on screen, in
   * the background, and the handles their entries have. It gives no handle. A
   * folder shown whole retires the handles of files that are gone from it
   * (§5.4). It never throws for the table: a table that cannot be read leaves
   * the tree shown without handles, and `onNotice` says why.
   */
  async refresh(data: TreeViewData, table: ProjectHandles): Promise<void> {
    const seq = ++this.refreshSeq;
    const files = this.take(data);
    await files.read(this.onScreen());
    for (let missing = this.plan(); missing.length > 0; missing = this.plan()) {
      if (seq !== this.refreshSeq) return;
      await files.read(missing);
    }
    if (seq !== this.refreshSeq) return;
    if (this.isMatching()) this.dropGone();
    this.rebuild();
    try {
      for (const row of this.wholeFolders()) {
        const folder = files.folder(row);
        if (folder === undefined || folder.problem !== undefined) continue;
        const present = new Set(folder.entries.map((entry) => entry.path));
        const absent = (await table.activeChildren(row)).filter((path) => !present.has(path));
        // The table looks at the disk before it retires one: an ignored file is not listed, and not gone.
        if (absent.length > 0) await table.retireMissing(absent);
      }
      const known = await this.knownHandles(table, this.rows);
      if (seq !== this.refreshSeq) return;
      this.handles = known;
      this.table = table;
      this.noticed = undefined;
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (this.noticed !== text) {
        this.noticed = text;
        this.onNotice?.(`tree handles unavailable: ${text}`);
      }
    }
  }

  /** What git said last (`gitStatuses`). */
  setGit(statuses: ReadonlyMap<string, string>): void {
    this.git = statuses;
  }

  /** The walk of the project got further, or finished. */
  walked(): void {
    if (this.files === undefined) return;
    if (this.pending !== undefined && this.files.complete && !this.files.walking) this.pending.counted = true;
    if (this.isMatching()) this.match();
    this.rebuild();
    if (this.onBest) this.goTo(this.matches[0]?.path);
  }

  /** The rows the list has. The first screen is made to fill them, and made again until the person opens or closes a folder. */
  setRoom(rows: number): void {
    if (rows <= 0 || rows === this.room) return;
    this.room = rows;
    if (!this.touched && this.files !== undefined) this.settle();
    else this.onChange?.();
  }

  /** Read the folders the picture still needs, then make the rows and draw. Small folders are read at once, on the key press. */
  private settle(needed: () => readonly string[] = () => [], then: () => void = () => this.rebuild()): void {
    const files = this.files;
    if (files === undefined) return;
    const missing = [...needed(), ...this.plan()].filter((path) => files.folder(path) === undefined);
    if (missing.length === 0) {
      then();
      this.onChange?.();
      return;
    }
    const reading = files.read(missing);
    if (missing.every((path) => files.folder(path) !== undefined)) this.settle(needed, then);
    else void reading.then(() => this.settle(needed, then));
  }

  private take(data: TreeViewData): ProjectFiles {
    const root = resolve(data.root);
    if (this.files === undefined || root !== this.root || (data.files !== undefined && data.files !== this.files)) {
      this.files = data.files ?? new ProjectFiles(root);
      this.root = root;
      this.start = root;
      this.sharedFor = undefined;
    }
    this.brain = data.brain;
    this.start = standingFolder(root, this.start);
    this.pinnedFiles.clear();
    for (const file of data.brain.files) this.pinnedFiles.set(resolve(root, file.path), { stale: file.stale === true });
    // The same list the state block calls stale, not a second opinion (§5.5).
    this.staleNotes = new Set(liveStaleMarks(data.brain, root).map((mark) => mark.label));
    this.attached = atlasAttachedPaths(data.brain, root);
    if (this.showPinnedOnly) this.match();
    return this.files;
  }

  /** The folders whose entries are on screen, and the one of the cursor: what a refresh reads again. */
  private onScreen(): string[] {
    const shown = new Set([this.start]);
    for (const row of this.rows) {
      if (row.more === undefined && row.entry.directory && (this.isMatching() ? this.matching.open.has(row.key) : row.state !== "closed")) shown.add(row.key);
    }
    const selected = this.selectedRow();
    if (selected !== undefined && selected.key !== this.start) shown.add(dirname(selected.entry.path));
    return [...shown].filter((path) => isUnder(path, this.root));
  }

  /** Decide the first screen, when it is not decided; returns the folders that must be read first. */
  private plan(): string[] {
    const files = this.files;
    if (files === undefined) return [];
    if (files.folder(this.start) === undefined) return [this.start];
    if (this.sharedFor?.start === this.start && (this.touched || this.sharedFor.room === this.room)) return [];
    const { shares, missing } = firstScreen((path) => files.folder(path), this.start, this.room);
    if (missing.length > 0) return missing;
    this.shares = shares;
    this.sharedFor = { room: this.room, start: this.start };
    return [];
  }

  private isMatching(): boolean {
    return this.showPinnedOnly || this.query() !== "";
  }

  private query(): string {
    return this.filterInput.getValue().trim();
  }

  /** Find the entries the search and `f` leave, the best first. */
  private match(): void {
    const files = this.files;
    if (files === undefined) return;
    const pool = this.showPinnedOnly ? this.pinnedEntries(files) : files.entries;
    this.matches = this.query() === "" ? [...pool] : searchEntries(this.root, pool, this.query());
  }

  private pinnedEntries(files: ProjectFiles): ProjectEntry[] {
    return [...this.pinnedFiles.keys()].filter((path) => isUnder(path, this.root)).flatMap((path) => {
      const known = files.entry(path);
      if (known !== undefined) return [known];
      // Ignored by git, or in a folder not read yet: a pin is shown all the same.
      try {
        const facts = lstatSync(path);
        return [{ name: path.slice(path.lastIndexOf("/") + 1), path, directory: facts.isDirectory(), link: facts.isSymbolicLink(), size: facts.size, mtimeMs: facts.mtimeMs, ignored: false }];
      } catch { return []; }
    });
  }

  /** Take matches that are gone from the disk out of the list: it comes from the walk, which can be minutes old. */
  private dropGone(): void {
    const gone = this.matches.slice(0, MATCH_LIMIT).filter((entry) => { try { lstatSync(entry.path); return false; } catch { return true; } });
    if (gone.length === 0) return;
    this.files?.forget(gone.map((entry) => entry.path));
    this.match();
  }

  /** Make the rows again and put the cursor back on its entry, or where the entry was when it is gone. */
  private rebuild(): void {
    const files = this.files;
    if (files === undefined) return;
    const folderOf = (path: string) => files.folder(path);
    this.rows = this.isMatching()
      ? matchRows(folderOf, this.root, this.matches.slice(0, MATCH_LIMIT), this.matching)
      : browseRows(folderOf, this.start, this.shares, this.browsing);
    const found = this.rows.findIndex((row) => row.key === this.selectedKey);
    this.select(found >= 0 ? found : this.selectedIndex);
    this.loadText();
    this.fillHandles();
  }

  private select(index: number): void {
    this.selectedIndex = Math.max(0, Math.min(this.rows.length - 1, index));
    const key = this.rows[this.selectedIndex]?.key;
    if (key === this.selectedKey) return;
    this.selectedKey = key;
    this.revealCursor = true;
    this.detailNote = undefined;
    this.pending = undefined;
    this.readingText = false;
    this.detailScroll?.scrollToStart();
    this.loadText();
  }

  private goTo(key: string | undefined): void {
    if (key === undefined) return;
    const index = this.rows.findIndex((row) => row.key === key);
    if (index >= 0) this.select(index);
  }

  /** The folders whose whole contents are on screen: only these can say that a file is gone. */
  private wholeFolders(): string[] {
    if (this.isMatching()) return [];
    return [this.start, ...this.rows.filter((row) => row.state === "open").map((row) => row.key)];
  }

  private async knownHandles(table: ProjectHandles, rows: readonly TreeRow[]): Promise<Map<string, string | undefined>> {
    const entries = rows.filter((row) => row.more === undefined).map((row) => row.entry);
    const handles = await table.knownHandles(entries.map((entry) => entry.path), entries.map((entry) => (entry.directory ? "dir" : "file")));
    return new Map(entries.map((entry, index) => [entry.path, handles[index]]));
  }

  /** The handles of rows that were not on screen before. Read, never given. */
  private fillHandles(): void {
    const table = this.table;
    if (table === undefined) return;
    const fresh = this.rows.filter((row) => !this.handles.has(row.key) && row.more === undefined);
    if (fresh.length === 0) return;
    for (const row of fresh) this.handles.set(row.key, undefined);
    const into = this.handles;
    void this.knownHandles(table, fresh).then((known) => {
      if (into !== this.handles) return;
      let some = false;
      for (const [path, handle] of known) if (handle !== undefined) { into.set(path, handle); some = true; }
      if (some) this.onChange?.();
    }).catch(() => { /* the next refresh says that the table cannot be read */ });
  }

  /** Read the text of the file under the cursor, unless it is the text already held. One file at a time, the newest wish first. */
  private loadText(): void {
    const entry = this.selectedEntry();
    this.textWanted = entry === undefined || entry.directory ? undefined : entry.path;
    if (this.textBusy) return;
    this.textBusy = true;
    void (async () => {
      let news = false;
      for (;;) {
        const path = this.textWanted;
        const now = this.selectedEntry();
        if (path === undefined || now?.path !== path) break;
        const stamp = `${now.mtimeMs}:${now.size}`;
        if (this.text?.path === path && this.text.stamp === stamp) break;
        const content = await readFileText(path);
        this.text = { path, stamp, content };
        news = true;
      }
      this.textBusy = false;
      if (news) this.onChange?.();
    })();
  }

  // ── What the host asks ───────────────────────────────────────────────────

  /** The path of the selection, from the project's root: what `y` copies. */
  selectedText(): string | undefined {
    const row = this.selectedRow();
    if (row === undefined) return undefined;
    return this.shown(row.entry.path);
  }

  /** The entry under the cursor, as last read; an `N more` row stands for its folder. */
  selectedEntry(): ProjectEntry | undefined {
    const row = this.selectedRow();
    return row === undefined ? undefined : this.files?.entry(row.entry.path) ?? row.entry;
  }

  /** The folder the tree starts at. */
  startsAt(): string { return this.start; }

  /** True while `/` is taking text: a command key is a letter of the search then. */
  isFiltering(): boolean { return this.filtering; }

  /** True while the keys are in the file's text. */
  isReading(): boolean { return this.readingText; }

  detailHasKeys(): boolean { return this.readingText; }

  /** True while `esc` has something of this view's to undo before it leaves the view. */
  holdsEscape(): boolean {
    return this.pending !== undefined || this.filtering || this.readingText || this.query() !== "";
  }

  private selectedRow(): TreeRow | undefined { return this.rows[this.selectedIndex]; }

  private shown(path: string): string { return relative(this.root, path) || "."; }

  /** Pin or unpin the file under the cursor (§3.2). */
  pinSelected(): void {
    const entry = this.selectedEntry();
    if (entry !== undefined) this.onTogglePin?.(entry.path, entry.directory);
  }

  /** Show or leave out what git ignores. */
  toggleIgnored(): void {
    const files = this.files;
    if (files === undefined) return;
    files.showIgnored(!files.showsIgnored);
    this.pending = undefined;
    this.settle(() => this.onScreen(), () => {
      if (this.isMatching()) this.match();
      this.rebuild();
    });
    this.onWalk?.();
  }

  // ── Delete ───────────────────────────────────────────────────────────────

  /**
   * `d`: the first press asks, the second one over the same entry deletes.
   *
   * Few terminals tell a held key from one pressed again. So a `d` answers only
   * a question that has stood a moment, and only when no other `d` follows it:
   * one long press, and presses in a row, then ask and never delete.
   */
  deleteSelected(): void {
    const row = this.selectedRow();
    if (row === undefined || row.more !== undefined) return;
    const pending = this.pending;
    if (pending === undefined || pending.path !== row.key) {
      this.detailNote = undefined;
      this.ask({ path: row.key, permanent: !this.hasTrash(), stage: "new", counted: false });
      this.countAgain();
      return;
    }
    if (performance.now() - this.lastDelete < this.waitFor(pending)) { this.ask({ ...pending, stage: "new" }); return; }
    this.lastDelete = performance.now();
    pending.stage = "answered";
    this.onChange?.();
    setTimeout(() => {
      // Another key, a click or a refresh may have taken the question back, or another `d` put it again.
      if (this.pending !== pending) return;
      this.pending = undefined;
      this.onDelete?.(pending.path, pending.permanent);
    }, this.quietMs).unref();
  }

  private waitFor(question: PendingDelete): number { return question.why === undefined ? this.readMs : this.readAgainMs; }

  /** Put the question, and say so when it can be answered. */
  private ask(question: PendingDelete): void {
    this.pending = question;
    this.lastDelete = performance.now();
    this.detailScroll?.scrollToStart();
    setTimeout(() => {
      if (this.pending !== question) return;
      question.stage = "ready";
      this.onChange?.();
    }, this.waitFor(question)).unref();
    // The registry took the key, so nothing else draws: a question nobody sees is no question.
    this.onChange?.();
  }

  /** The trash did not take it: ask again, for a delete that cannot be undone. */
  askForGood(path: string, why: string): void {
    if (this.selectedKey !== path) return;
    this.ask({ path, permanent: true, why, stage: "new", counted: false });
    this.countAgain();
  }

  /** The figures may be from before the agent's last work: walk again for the question about a folder. */
  private countAgain(): void {
    if (this.selectedEntry()?.directory === true && this.files?.complete === true) this.onWalk?.();
  }

  /** Any key but `d` takes the question back. */
  disarm(): void {
    if (this.pending === undefined) return;
    this.pending = undefined;
    this.onChange?.();
  }

  waitsToDelete(): boolean { return this.pending !== undefined; }

  /** The entry is gone: the cursor takes the row that comes to its place. */
  removed(path: string): void {
    this.files?.forget([path]);
    if (this.isMatching()) this.match();
    this.rebuild();
    this.onWalk?.();
  }

  // ── Keys ─────────────────────────────────────────────────────────────────

  handleInput(data: string): void {
    this.revealCursor = true;
    this.handleKey(data);
  }

  private handleKey(data: string): void {
    const isEscape = matchesKey(data, "escape") || matchesKey(data, "ctrl+c");
    if (this.pending !== undefined && !matchesKey(data, "d")) {
      this.pending = undefined;
      if (isEscape) return;
    }
    if (this.filtering) { this.searchKey(data, isEscape); return; }
    this.onBest = false;
    if (this.readingText) { this.readingKey(data, isEscape); return; }
    if (isEscape) {
      if (this.query() !== "") this.leaveSearch();
      else this.onBack?.();
      return;
    }
    if (data === "/") {
      if (this.query() === "") this.beforeSearch = this.selectedKey;
      this.filtering = true;
      this.setQuery("");
      // What the last walk found may be old by now, and there may have been none.
      if (this.files !== undefined && !this.files.walking && this.files.walkAge > 5_000) this.onWalk?.();
      return;
    }
    if (matchesKey(data, "j") || matchesKey(data, "down")) this.select(this.selectedIndex + 1);
    else if (matchesKey(data, "k") || matchesKey(data, "up")) this.select(this.selectedIndex - 1);
    else if (matchesKey(data, "pageDown")) this.select(this.selectedIndex + this.pageStep(this.listScroll));
    else if (matchesKey(data, "pageUp")) this.select(this.selectedIndex - this.pageStep(this.listScroll));
    else if (matchesKey(data, "g")) this.select(0);
    else if (data === "G") this.select(this.rows.length - 1);
    else if (data === ">") this.startHere();
    else if (data === "<") this.startAbove();
    else if (matchesKey(data, "h") || matchesKey(data, "left")) this.close();
    else if (matchesKey(data, "l") || matchesKey(data, "right") || matchesKey(data, "enter") || matchesKey(data, "space")) this.open();
    else if (matchesKey(data, "p")) this.pinSelected();
    else if (matchesKey(data, "d")) this.deleteSelected();
    else if (matchesKey(data, "i")) this.toggleIgnored();
    else if (matchesKey(data, "t")) this.toggleNote();
    else if (matchesKey(data, "f")) this.togglePinnedOnly();
  }

  /** `f`: the pinned files of the whole project, or everything again. */
  private togglePinnedOnly(): void {
    const from = this.selectedKey;
    this.showPinnedOnly = !this.showPinnedOnly;
    this.matching = new Opened();
    if (this.isMatching()) this.match();
    this.rebuild();
    if (this.showPinnedOnly) {
      if (this.selectedRow()?.above === true) this.select(this.rows.findIndex((row) => row.above !== true));
      return;
    }
    // Closed folders stay closed: the cursor goes to the nearest one above the file that has a row.
    for (let path = from; path !== undefined && isUnder(path, this.start); path = dirname(path)) {
      if (this.rows.some((row) => row.key === path)) { this.goTo(path); return; }
    }
  }

  private pageStep(scroll: ScrollView | undefined): number {
    const viewport = scroll?.viewportHeight ?? 0;
    return viewport > 2 ? Math.max(1, Math.floor(viewport / 2)) : 10;
  }

  private searchKey(data: string, isEscape: boolean): void {
    if (isEscape) {
      this.filtering = false;
      this.setQuery("");
      this.goTo(this.beforeSearch);
      return;
    }
    if (matchesKey(data, "enter")) { this.filtering = false; return; }
    if (matchesKey(data, "tab")) return;
    if (matchesKey(data, "down") || matchesKey(data, "up")) {
      this.onBest = false;
      this.select(this.selectedIndex + (matchesKey(data, "down") ? 1 : -1));
      return;
    }
    this.filterInput.focused = this.focused;
    const before = this.query();
    this.filterInput.handleInput(data);
    if (this.query() !== before) this.setQuery(this.filterInput.getValue());
  }

  private setQuery(query: string): void {
    if (this.filterInput.getValue() !== query) this.filterInput.setValue(query);
    this.matching = new Opened();
    if (this.isMatching()) this.match();
    this.rebuild();
    this.onBest = this.query() !== "";
    if (this.onBest) this.goTo(this.matches[0]?.path);
  }

  /** Take a kept search away and leave the cursor on the file it found, with the folders above it open. */
  private leaveSearch(): void {
    const found = this.selectedRow()?.key;
    this.setQuery("");
    if (found !== undefined && !this.showPinnedOnly) this.reveal(found);
  }

  /** Open the folders above a path, so that it has a row, and put the cursor on it. */
  private reveal(path: string): void {
    const files = this.files;
    if (files === undefined || !isUnder(path, this.root)) return;
    if (!isUnder(path, this.start) || path === this.start) {
      while (this.start !== this.root && (!isUnder(path, this.start) || path === this.start)) this.start = dirname(this.start);
      this.sharedFor = undefined;
    }
    const above: string[] = [];
    for (let folder = dirname(path); folder !== this.start && isUnder(folder, this.start); folder = dirname(folder)) above.unshift(folder);
    this.settle(() => above, () => {
      above.forEach((folder, index) => {
        const next = above[index + 1] ?? path;
        const place = files.folder(folder)?.entries.findIndex((entry) => entry.path === next) ?? -1;
        this.browsing.closed.delete(folder);
        // Its share of the first screen may show the row already; then the folder stays as short as it was.
        if (place >= (this.shares.get(folder) ?? 0)) this.browsing.open.add(folder);
      });
      if (above.length > 0) this.touched = true;
      this.selectedKey = path;
      this.revealCursor = true;
      this.rebuild();
    });
  }

  private readingKey(data: string, isEscape: boolean): void {
    const scroll = this.detailScroll;
    if (isEscape || matchesKey(data, "h") || matchesKey(data, "left")) { this.readingText = false; return; }
    if (matchesKey(data, "j") || matchesKey(data, "down")) scroll?.scrollBy(1);
    else if (matchesKey(data, "k") || matchesKey(data, "up")) scroll?.scrollBy(-1);
    else if (matchesKey(data, "ctrl+d") || matchesKey(data, "pageDown") || matchesKey(data, "space")) scroll?.scrollBy(this.pageStep(scroll));
    else if (matchesKey(data, "ctrl+u") || matchesKey(data, "pageUp")) scroll?.scrollBy(-this.pageStep(scroll));
    else if (matchesKey(data, "g")) scroll?.scrollToStart();
    else if (data === "G") scroll?.scrollToEnd();
    else if (matchesKey(data, "p")) this.pinSelected();
    else if (matchesKey(data, "t")) this.toggleNote();
  }

  private openings(): Opened { return this.isMatching() ? this.matching : this.browsing; }

  /** `enter`: into a file's text, or a folder open whole; on an `N more` row, the rest of its folder. */
  private open(): void {
    const row = this.selectedRow();
    if (row === undefined) return;
    if (row.state === "file") {
      this.detailNote = undefined;
      this.readingText = true;
      return;
    }
    const folder = row.entry.path;
    // The cursor goes on from the `N more` row to the first entry it stood for.
    const next = row.more === undefined ? undefined : this.files?.folder(folder)?.entries.at(-row.more)?.path;
    const { open, closed } = this.openings();
    open.add(folder);
    closed.delete(folder);
    if (!this.isMatching()) this.touched = true;
    if (next !== undefined) this.selectedKey = next;
    const read = this.files?.read([folder]);
    this.rebuild();
    void read?.then(() => { this.rebuild(); this.onChange?.(); });
  }

  /** `h`: close the folder under the cursor; on a file or a closed folder, the folder it is in, and go there. */
  private close(): void {
    const row = this.selectedRow();
    if (row === undefined) return;
    const top = this.isMatching() ? this.root : this.start;
    const folder = row.more !== undefined || (row.state !== "file" && row.state !== "closed") ? row.entry.path : dirname(row.entry.path);
    if (folder === top || !isUnder(folder, top)) return;
    const { open, closed } = this.openings();
    closed.add(folder);
    open.delete(folder);
    if (!this.isMatching()) this.touched = true;
    this.rebuild();
    this.goTo(folder);
  }

  /** `>`: start the tree at the folder under the cursor, or at the one that holds the file. */
  startHere(): void {
    const row = this.selectedRow();
    if (row === undefined) return;
    this.startAt(row.state === "file" ? dirname(row.entry.path) : row.entry.path, row.key);
  }

  /** `<`: start the tree one folder up, never above the project's root. The cursor goes to the folder it came from. */
  startAbove(): void {
    if (this.start !== this.root) this.startAt(dirname(this.start), this.start);
  }

  /** Start the tree at a folder. The cursor stays on its entry where the entry still has a row. */
  startAt(path: string, key = this.selectedKey): void {
    this.filtering = false;
    this.showPinnedOnly = false;
    if (this.query() !== "") this.filterInput.setValue("");
    this.start = standingFolder(this.root, path);
    this.touched = false;
    this.sharedFor = undefined;
    this.selectedKey = key;
    this.selectedIndex = 0;
    this.revealCursor = true;
    this.settle();
  }

  /** `t` over a file: the note attached to it, or back to the file. */
  private toggleNote(): void {
    const row = this.selectedRow();
    const handle = row === undefined ? undefined : this.attached.get(row.key)?.[0];
    this.detailNote = this.detailNote === handle ? undefined : handle;
    this.detailScroll?.scrollToStart();
  }

  // ── Mouse ────────────────────────────────────────────────────────────────

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "click") return undefined;
    const index = event.y - this.hits.first;
    if (index < 0 || index >= this.hits.count) return undefined;
    this.readingText = false;
    this.pending = undefined;
    this.select(index);
    this.revealCursor = true;
    return { handled: true, render: true };
  }

  /** The split's list, mounted in its own scroll view. */
  readonly listPane: Component = {
    invalidate: () => {},
    render: (width) => this.renderList(width, []),
    handleMouse: (event) => {
      if (event.type === "press") {
        this.onFocus?.();
        this.readingText = false;
        // Not handled: pi-tui starts a text selection from it, and a press that does not move still comes back as a click.
        return undefined;
      }
      return this.handleMouse(event);
    },
  };

  /** The split's detail, mounted in its own scroll view. */
  readonly detailPane: Component = {
    invalidate: () => {},
    render: (width) => this.renderDetail(width),
    handleMouse: (event) => {
      // Nothing is handled: pi-tui selects text here, by drag, double and triple click.
      if (event.type === "press") {
        this.onFocus?.();
        if (this.readsOnPress() && this.selectedRow()?.state === "file") this.readingText = true;
      }
      return undefined;
    },
  };

  invalidate(): void {
    this.painted = undefined;
  }

  // ── Drawing ──────────────────────────────────────────────────────────────

  private renderRow(row: TreeRow, outer: number, selected: boolean): string {
    const width = outer - 1; // The last cell keeps the sizes off the border.
    const cursor = selected ? tokens.accent("▌") : " ";
    // One column for the handles of every row on screen, so `F9` and `F1234`
    // line up; a row without a handle keeps the space.
    const handleText = this.handleCells === 0 ? "" : `${(row.more === undefined ? this.handles.get(row.key) ?? "" : "").padEnd(this.handleCells)} `;
    // The branch that leads to the row, the way broot draws it.
    const branch = row.last.map((ended, index) => (index < row.last.length - 1 ? (ended ? "   " : "│  ") : ended ? "└─ " : "├─ ")).join("");
    const { entry } = row;
    const glyph = row.more !== undefined ? "…" : entry.link ? "→" : !entry.directory ? "·" : row.state === "closed" ? "▸" : "▾";
    const name = row.more !== undefined ? `${row.more.toLocaleString("en")} more` : `${drawableName(entry.name)}${entry.directory ? "/" : ""}`;
    const quiet = row.more !== undefined || row.above === true ? tokens.muted : entry.ignored ? tokens.faint : tokens.text;
    const painted = selected ? tokens.bold(tokens.text(name)) : quiet(name);

    // Marks sit beside the name, one each, in the order they matter: what the
    // head is holding, what has drifted, what the repository says.
    const marks: string[] = [];
    const total = entry.directory && row.more === undefined ? this.files?.total(entry.path) : undefined;
    if (row.more === undefined) {
      if (this.pinnedFiles.has(entry.path)) marks.push(tokens.pin("P"));
      const note = this.attached.get(entry.path)?.[0];
      if (note !== undefined) marks.push(this.staleNotes.has(note) ? tokens.warn(`${note}!`) : tokens.atlas(note));
      const git = this.git.get(entry.path);
      if (git !== undefined) marks.push(tokens.warn(git));
      if (entry.directory && row.state !== "closed" && this.files?.folder(entry.path)?.problem !== undefined) marks.push(tokens.warn("cannot be read"));
      if (row.state === "closed" && total !== undefined && total.files + total.folders > 0) marks.push(tokens.faint(`+${total.files + total.folders}`));
    }

    // The figures are right-aligned in their own column, so a column of sizes is
    // read down rather than scanned along — the sidebar's rule, applied here.
    const sizeText = row.more !== undefined ? "" : entry.directory ? (total === undefined ? "" : totalSize(total)) : formatSize(entry.size);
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
    while (visibleWidth(leftWith(compactBranch)) > headWidth && compactBranch.length > 3) compactBranch = compactBranch.slice(3);
    const head = truncateToWidth(leftWith(compactBranch), headWidth, "…");
    const gap = Math.max(1, width - visibleWidth(head) - visibleWidth(tail));
    const line = `${head}${" ".repeat(gap)}${tail}`;
    return selected ? selectedLine(line, outer) : canvasLine(line, outer);
  }

  /** The tree's rows under `above`. */
  private renderList(width: number, above: string[]): string[] {
    const shown = this.rows.flatMap((row) => (row.more === undefined ? this.handles.get(row.key) ?? [] : []));
    this.handleCells = shown.length === 0 ? 0 : handleColumn(shown);
    this.hits = { first: above.length, count: this.rows.length };
    const blank = canvasLine("", width);
    if (this.rows.length === 0) {
      this.reportCursor(0);
      return [...above, canvasLine(` ${tokens.muted(this.emptyText())}`, width)];
    }
    const cursorLine = above.length + this.selectedIndex;
    // Every row has its line, but in a long list only those near the viewport or the cursor are painted.
    const viewport = this.listScroll?.viewportHeight ?? 0;
    const paintAll = viewport <= 0 || this.rows.length <= PAINT_ALL;
    const near = Math.max(100, 2 * viewport);
    const top = Math.min(this.listScroll?.scrollTop ?? 0, Math.max(0, this.rows.length - viewport));
    const lines = [...above];
    this.rows.forEach((row, index) => {
      const painted = paintAll || (index >= top - near && index <= top + viewport + near) || (this.revealCursor && Math.abs(index - this.selectedIndex) <= viewport + near);
      lines.push(painted ? this.renderRow(row, width, index === this.selectedIndex) : blank);
    });
    this.reportCursor(cursorLine);
    return lines;
  }

  private emptyText(): string {
    const files = this.files;
    const folder = files?.folder(this.start);
    if (files === undefined || folder === undefined) return "Reading the project…";
    if (this.query() !== "") return files.complete ? `No path matches “${this.query()}”.` : `No path matches “${this.query()}” so far.`;
    if (this.showPinnedOnly) return "No file is pinned.";
    if (folder.problem !== undefined) return `This folder cannot be read: ${folder.problem}.`;
    return folder.hidden > 0 ? "Git ignores everything here; `i` shows it." : "This folder is empty.";
  }

  /** What the list's panel says: where the tree starts, and how much of the project is known. */
  listText(): PanelText {
    const files = this.files;
    const reading = files !== undefined && !files.complete;
    const total = files?.total(this.start);
    const note = this.isMatching()
      ? `${this.matches.length > MATCH_LIMIT ? `best ${MATCH_LIMIT} of ` : ""}${this.matches.length.toLocaleString("en")} ${this.showPinnedOnly && this.query() === "" ? "pinned" : `match${this.matches.length === 1 ? "" : "es"}`}${reading ? " so far" : ""}`
      : total === undefined ? (reading ? "reading the project…" : "") : `${plural(total.folders, "folder")} · ${plural(total.files, "file")}`;
    const ways = [
      this.showPinnedOnly ? tokens.pin("pinned only") : "",
      files?.showsIgnored === true ? tokens.warn("ignored shown") : "",
    ].filter((part) => part !== "");
    const alert = this.pending === undefined
      ? ways.join(tokens.faint(" · "))
      : (this.pending.permanent ? tokens.danger : tokens.warn)(`${{ new: "one moment, then d", ready: "d again", answered: "d" }[this.pending.stage]}: ${this.pending.permanent ? "delete for good" : "move to the trash"}`);
    return {
      title: `${tokens.bold(tokens.text("tree"))} ${tokens.muted(drawableName(this.shown(this.isMatching() ? this.root : this.start)))}${filterText(this.filterInput, this.filtering, this.focused)}`,
      note: tokens.muted(note),
      ...(alert === "" ? {} : { alert }),
      keys: this.filtering ? ["enter keep", "esc clear"] : ["enter open", "h close", "/ search", "f pinned", "i ignored"],
    };
  }

  private noteNode(handle: string) {
    const brain = this.brain;
    return brain?.atlas.find((node) => handleOf(brain.handles, "atlas", node.id) === handle);
  }

  /** What the detail's panel says: the entry, or the note `t` opened over it. */
  detailText(): PanelText {
    const note = this.detailNote;
    const node = note === undefined ? undefined : this.noteNode(note);
    const keys = this.readingText ? ["j/k scroll", "h back", "e edit"] : this.attached.has(this.selectedKey ?? "") ? ["t note"] : [];
    if (note !== undefined && node !== undefined) {
      return { title: `${tokens.bold(tokens.atlas(note))} ${tokens.bold(tokens.text(node.title))}`, ...(this.staleNotes.has(note) ? { note: tokens.warn("stale") } : {}), keys };
    }
    const row = this.selectedRow();
    if (row === undefined) return { title: tokens.muted("nothing selected"), keys };
    const path = drawableName(this.shown(row.entry.path));
    const handle = this.handles.get(row.entry.path);
    return { title: `${handle === undefined ? "" : `${tokens.bold(tokens.accent(handle))} `}${tokens.bold(tokens.text(row.entry.directory && path !== "." ? `${path}/` : path))}`, keys };
  }

  private renderDetail(width: number): string[] {
    const lines = [""];
    // Wrapped, not cut: the end of a line here is often the part that warns.
    const put = (text: string): void => {
      for (const line of wrapText(text, Math.max(8, width - 2))) lines.push(` ${line}`);
    };
    const entry = this.selectedEntry();
    let text: readonly string[] = [];
    const node = this.detailNote === undefined ? undefined : this.noteNode(this.detailNote);
    if (this.pending !== undefined) this.askLines(this.pending).forEach(put);
    if (node !== undefined) {
      put(tokens.text(node.text));
      for (const link of node.links) put(`${tokens.faint("link")} ${tokens.atlas(link)}`);
      put(tokens.faint(`created ${shortTime(node.createdAt)} · updated ${shortTime(node.updatedAt)}`));
    } else if (entry !== undefined) {
      this.factLines(entry).forEach(put);
      if (!entry.directory) {
        lines.push("");
        text = this.textLines(entry, width);
      }
    }
    return [...lines.map((line) => canvasLine(line, width)), ...text];
  }

  /** The question the first `d` asks, in full. */
  private askLines({ path, permanent, why, counted }: PendingDelete): string[] {
    const entry = this.selectedEntry();
    const total = this.files?.total(path);
    // The figures leave out what is not listed, but the delete takes it.
    const unlisted = [total?.hidden ? "what git ignores there" : "", total?.walled === true ? "a `.git` or a `.brain`" : ""].filter((part) => part !== "");
    const holds = entry?.directory !== true ? "" : total === undefined || total.partial || !counted ? " and everything in it" : ` and the ${[`${plural(total.files, "file")} in it`, ...unlisted].join(", and ")}`;
    const what = `${drawableName(this.shown(path))}${holds}`;
    return [
      ...(why === undefined ? [] : [tokens.warn(`The trash did not take it: ${drawableName(why)}. Nothing was deleted.`)]),
      permanent
        ? tokens.danger(`Press d again to delete ${what} for good.${why === undefined ? " This machine has no trash." : ""} It cannot be undone.`)
        : tokens.warn(`Press d again to move ${what} to the trash.`),
      tokens.faint("Any other key leaves it where it is."),
      "",
    ];
  }

  private factLines(entry: ProjectEntry): string[] {
    const total = entry.directory ? this.files?.total(entry.path) : undefined;
    const folder = entry.directory ? this.files?.folder(entry.path) : undefined;
    const facts = [
      entry.link ? "link" : entry.directory ? "folder" : "file",
      entry.directory ? (total === undefined ? "" : `${totalSize(total)} in ${plural(total.files, "file")}`) : formatSize(entry.size),
      entry.mtimeMs === 0 ? "" : shortTime(entry.mtimeMs),
      entry.ignored ? "ignored by git" : "",
    ].filter((part) => part !== "");
    const lines = [tokens.muted(facts.join(" · "))];
    if (folder?.problem !== undefined) lines.push(tokens.warn(`This folder cannot be read: ${folder.problem}.`));

    // The live pin can be newer than the frozen head; it promises a reread at
    // collapse, not that the current head already contains the file (§5.1).
    const pin = this.pinnedFiles.get(entry.path);
    if (pin !== undefined) lines.push(`${tokens.pin("P")} ${tokens.text("pinned — read into the head at every collapse")}${pin.stale ? ` ${tokens.warn("· stale: the file is gone or has changed")}` : ""}`);

    // The notes that name this file, and whether each still matches it. This is
    // what the agent acts on: a note whose file moved on is the stale mark.
    const notes = this.attached.get(entry.path) ?? [];
    const noteCells = handleColumn(notes);
    for (const note of notes) {
      const drifted = this.staleNotes.has(note) ? ` ${tokens.warn("· stale: the file changed after this note")}` : "";
      lines.push(`${tokens.atlas(notes.length > 1 ? note.padEnd(noteCells) : note)} ${tokens.text(this.noteNode(note)?.title ?? "(note)")}${drifted}`);
    }
    const git = this.git.get(entry.path);
    if (git !== undefined) lines.push(`${tokens.faint("git")} ${tokens.warn(git)}`);
    if (entry.directory) lines.push("", tokens.faint("`enter` opens it here · `>` starts the tree at it"));
    return lines;
  }

  /** The file's text, wrapped to the pane once and kept until the text or the width changes. */
  private textLines(entry: ProjectEntry, width: number): readonly string[] {
    const content = this.text?.path === entry.path ? this.text.content : undefined;
    if (content === undefined) return [canvasLine(` ${tokens.faint("reading…")}`, width)];
    if (this.painted?.content === content && this.painted.width === width) return this.painted.lines;
    const lines: string[] = [];
    if ("problem" in content) lines.push(` ${tokens.muted(`No text to show: ${content.problem}.`)}`);
    else if (content.text === "") lines.push(` ${tokens.muted("The file is empty.")}`);
    else {
      const text = drawable(content.text).replace(/\n$/, "");
      for (const line of text.split("\n")) {
        if (line.length <= width - 2 && visibleWidth(line) <= width - 2) lines.push(` ${tokens.text(line)}`);
        else for (const part of wrapText(line, Math.max(8, width - 2))) lines.push(` ${tokens.text(part)}`);
      }
      if (content.cut) lines.push("", ` ${tokens.warn(`The first ${formatSize(TEXT_LIMIT)} of ${formatSize(entry.size)}. \`e\` opens the whole file.`)}`);
    }
    this.painted = { content, width, lines: lines.map((line) => canvasLine(line, width)) };
    return this.painted.lines;
  }

  /** One panel, for a preview and for tests: what the cursor is on, then the tree. */
  render(width: number): string[] {
    return this.renderList(width, [canvasLine(` ${this.detailText().title}`, width), ...this.renderDetail(width).slice(1), canvasLine("", width)]);
  }

  /**
   * Tell the app where the cursor is, once per selection move: other renders
   * leave the scroll alone. A list that has just grown is scrolled no further
   * than its height at the last layout, so the cursor can still be off screen:
   * then it is told once more, on the next frame.
   */
  private reportCursor(line: number): void {
    if (!this.revealCursor) return;
    this.onCursorLine?.(line);
    const { scrollTop = 0, viewportHeight = 0 } = this.listScroll ?? {};
    const seen = viewportHeight <= 0 || (line >= scrollTop && line < scrollTop + viewportHeight);
    this.revealCursor = !seen && !this.revealedAgain;
    this.revealedAgain = this.revealCursor;
    if (this.revealCursor) this.onChange?.();
  }
}

/** A folder's bytes; a lower bound is marked as one. */
const totalSize = (total: FolderTotal): string => `${total.partial ? ">=" : ""}${formatSize(total.bytes)}`;
