/**
 * The state footer: a compact delta appended once to a round's last tool
 * result and never re-rendered, so every later request shares its prefix
 * byte-for-byte. It carries the current fill lines plus only what changed
 * since the previous footer's snapshot. Pure functions; no runtime wiring.
 *
 *   <carto-state-delta>
 *   context fill: ~81% · [COLLAPSE NEEDED] ...
 *   after collapse: ~12% · what the context would hold if you collapsed now
 *   attention:
 *     - ...
 *   stale cleared: A5
 *   J2 "build" · exited(1) · 14 unread lines
 *   </carto-state-delta>
 *
 * There is deliberately no channel line here.
 */
import { staleGuidance, type StateCapability } from "./state-engine.js";
import {
  authorName,
  contextFillLines,
  formatJobSummary,
  pendingWord,
  treeLabel,
  type StateBlockInput,
} from "./state-block.js";

export const STATE_FOOTER_OPEN = "<carto-state-delta>";
export const STATE_FOOTER_CLOSE = "</carto-state-delta>";

export const SNAPSHOT_VERSION = 2;

/** One tree entry by full relative path (directories end in `/`); `handle` is the D/F handle the line carried. */
export interface TreeEntryKey { path: string; handle: string | null }

/** What the footer diffs. Plain JSON: no functions, no Maps; key order is fixed by `buildSnapshot`. */
export interface StateSnapshot {
  version: typeof SNAPSHOT_VERSION;
  /** handle, then the reason as the block words it (guidance included). */
  stale: Array<{ handle: string; why: string }>;
  jobs: Array<{
    handle: string;
    label: string;
    status: "running" | "exited";
    exitCode: number | null;
    exitSignal: string | null;
    unreadLines: number;
  }>;
  /** `author` is already the person's name or "you". */
  marks: Array<{ handle: string; action: string; author: string }>;
  pins: Array<{ handle: string; author: string }>;
  /** Resolved handle + the word the block shows. */
  writes: Array<{ handle: string; word: string }>;
  mode: "edit" | "read only";
  pathScope: "strict" | "relaxed";
  vision: boolean | null;
  skills: Array<{ name: string; description: string }>;
  /** `page` is the visible range of a paged tree (`1-5`), null when the tree is whole. */
  tree: { root: string; depth: number; page: string | null; entries: TreeEntryKey[] };
  scratch: { state: "off"; reason: string } | { state: "on"; dir: string } | null;
}

/** An entry line's trailing columns, as the renderer writes them: size, `(context)`, D/F handle, Atlas marks. */
const TREE_ENTRY = /^(.*?)  (?:>=\d+B|\d+[BKMG])(?:  \(context\))?(?:  ([DF]\d+))?(?:  (?:A\d+|\?)(?: (?:A\d+|\?))*)?$/;
const TREE_PAGE = /^\(page (.+?) of \d+ scanned entries;/;

/**
 * Rebuild each tree line's full relative path from its indentation (two
 * spaces per level, the first level at two; `name/` for directories), parsing
 * the known trailing columns off the right so any name survives. Sizes and
 * marks are dropped: only entries appearing or vanishing count. Lines with no
 * size column are the renderer's notes; the `(page …)` note yields `page`.
 */
export function parseTree(lines: readonly string[]): { entries: TreeEntryKey[]; page: string | null } {
  const entries: TreeEntryKey[] = [];
  const dirs: string[] = [];
  let page: string | null = null;
  for (const line of lines) {
    const trimmed = line.trimStart();
    const match = TREE_ENTRY.exec(trimmed);
    if (match === null) {
      const note = TREE_PAGE.exec(trimmed);
      if (note !== null) page = note[1] ?? null;
      continue;
    }
    const level = Math.max(1, Math.floor((line.length - trimmed.length) / 2));
    const name = match[1] ?? "";
    entries.push({ path: `${dirs.slice(0, level - 1).join("")}${name}`, handle: match[2] ?? null });
    if (name.endsWith("/")) { dirs.length = level - 1; dirs[level - 1] = name; }
  }
  return { entries, page };
}

export const treeEntries = (lines: readonly string[]): TreeEntryKey[] => parseTree(lines).entries;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const listOf = (v: unknown, ok: (item: Record<string, unknown>) => boolean): boolean =>
  Array.isArray(v) && v.every((item) => isObj(item) && ok(item));

/** Validate a snapshot read back from storage; anything of another shape or version is undefined. */
export function parseSnapshot(value: unknown): StateSnapshot | undefined {
  if (!isObj(value) || value.version !== SNAPSHOT_VERSION) return undefined;
  const v = value;
  const tree = v.tree;
  const scratch = v.scratch;
  const ok =
    listOf(v.stale, (i) => isStr(i.handle) && isStr(i.why)) &&
    listOf(v.jobs, (i) => isStr(i.handle) && isStr(i.label) && (i.status === "running" || i.status === "exited") &&
      (i.exitCode === null || Number.isFinite(i.exitCode)) && (i.exitSignal === null || isStr(i.exitSignal)) && Number.isFinite(i.unreadLines)) &&
    listOf(v.marks, (i) => isStr(i.handle) && isStr(i.action) && isStr(i.author)) &&
    listOf(v.pins, (i) => isStr(i.handle) && isStr(i.author)) &&
    listOf(v.writes, (i) => isStr(i.handle) && isStr(i.word)) &&
    (v.mode === "edit" || v.mode === "read only") &&
    (v.pathScope === "strict" || v.pathScope === "relaxed") &&
    (v.vision === null || typeof v.vision === "boolean") &&
    listOf(v.skills, (i) => isStr(i.name) && isStr(i.description)) &&
    isObj(tree) && isStr(tree.root) && Number.isFinite(tree.depth) && (tree.page === null || isStr(tree.page)) &&
    listOf(tree.entries, (i) => isStr(i.path) && (i.handle === null || isStr(i.handle))) &&
    (scratch === null || (isObj(scratch) && ((scratch.state === "off" && isStr(scratch.reason)) || (scratch.state === "on" && isStr(scratch.dir)))));
  return ok ? (value as unknown as StateSnapshot) : undefined;
}

export function buildSnapshot(input: StateBlockInput): StateSnapshot {
  const capabilities = new Set<StateCapability>(input.capabilities ?? ["read", "collapse", "proc"]);
  return {
    version: SNAPSHOT_VERSION,
    stale: input.stale.map((item) => {
      const guidance = staleGuidance(item.kind, capabilities);
      return { handle: item.handle, why: `${item.why}${guidance === undefined ? "" : `; ${guidance}`}` };
    }),
    jobs: (input.jobs ?? []).map((job) => ({
      handle: job.handle,
      label: job.label,
      status: job.status,
      exitCode: job.exitCode,
      exitSignal: job.exitSignal,
      unreadLines: job.unreadLines,
    })),
    marks: input.marks.map((mark) => ({ handle: mark.handle, action: mark.action, author: authorName(mark.author, input.person) })),
    pins: input.pinned.map((pin) => ({ handle: pin.handle, author: authorName(pin.author, input.person) })),
    writes: input.pending.map((write) => ({
      handle: input.resolveHandle(write.kind, write.id) ?? `${write.kind} (handle unavailable)`,
      word: pendingWord(write, input.person),
    })),
    mode: input.mode,
    pathScope: input.pathScope === "relaxed" ? "relaxed" : "strict",
    vision: input.vision ?? null,
    skills: (input.skills ?? []).map((skill) => ({ name: skill.name, description: skill.description })),
    tree: { root: treeLabel(input.tree.root, input.projectRoot), depth: input.tree.depth, ...parseTree(input.tree.lines) },
    scratch:
      input.scratch === undefined ? null
      : !input.scratch.on ? { state: "off", reason: input.scratch.reason }
      : input.scratch.holds ? { state: "on", dir: input.scratch.dir }
      : null,
  };
}

export const FOOTER_BASELINE_RESET = "state baseline reset: no earlier footer to compare against";
/** Most tree lines named per direction before the rest are counted. */
const TREE_LINE_CAP = 20;

const plural = (n: number): string => `${n} unread line${n === 1 ? "" : "s"}`;

function jobText(job: StateSnapshot["jobs"][number]): string {
  if (job.status === "exited") {
    return formatJobSummary(
      { ...job, quietMs: 0, active: false },
      false,
    ).trim();
  }
  return `${job.handle} "${job.label}" · running · ${job.unreadLines > 0 ? plural(job.unreadLines) : "idle"}`;
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Keyed diff of lists whose entries are named by handle; order of `next` then `prev` is kept. */
function diffByHandle<T extends { handle: string }>(
  prev: readonly T[],
  next: readonly T[],
  text: (item: T) => string,
  labels: { added: string; changed: string; removed: (item: T) => string },
): string[] {
  const out: string[] = [];
  const before = new Map(prev.map((item) => [item.handle, item]));
  const after = new Set(next.map((item) => item.handle));
  for (const item of next) {
    const old = before.get(item.handle);
    if (old === undefined) out.push(`${labels.added}${text(item)}`);
    else if (!sameJson(old, item)) out.push(`${labels.changed}${text(item)}`);
  }
  for (const item of prev) if (!after.has(item.handle)) out.push(labels.removed(item));
  return out;
}

/** Plain line diff as multisets: lines only in `a`, in order. */
function onlyIn(a: readonly string[], b: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const line of b) counts.set(line, (counts.get(line) ?? 0) + 1);
  const out: string[] = [];
  for (const line of a) {
    const n = counts.get(line) ?? 0;
    if (n > 0) counts.set(line, n - 1);
    else out.push(line);
  }
  return out;
}

export function diffSnapshots(stored: StateSnapshot | undefined, next: StateSnapshot): string[] {
  // A baseline of an unknown shape or version is no baseline.
  const prev = parseSnapshot(stored);
  if (prev === undefined) return [FOOTER_BASELINE_RESET];
  const out: string[] = [];
  if (prev.mode !== next.mode) out.push(`mode: ${next.mode === "read only" ? "[READ ONLY MODE]" : "[EDIT MODE]"}`);
  if (prev.pathScope !== next.pathScope) {
    out.push(next.pathScope === "relaxed" ? "file scope: relaxed (read/edit may access outside the project; create stays inside)" : "file scope: strict (read/edit/create stay inside the project)");
  }
  if (prev.vision !== next.vision) {
    out.push(next.vision === null ? "vision: unknown (model unavailable)" : next.vision ? "vision: enabled for this model; use `read` to see images" : "vision: not enabled for this model; image reads cannot be seen");
  }
  out.push(...diffByHandle(prev.stale, next.stale, (s) => `${s.handle} · ${s.why}`, {
    added: "stale: ",
    changed: "stale changed: ",
    removed: (s) => `stale cleared: ${s.handle}`,
  }));
  out.push(...diffByHandle(prev.jobs, next.jobs, jobText, {
    added: "job: ",
    changed: "job: ",
    removed: (j) => `job gone: ${j.handle}`,
  }));
  out.push(...diffByHandle(prev.marks, next.marks, (m) => `${m.handle} · ${m.action} at the next collapse · marked by ${m.author}`, {
    added: "mark: ",
    changed: "mark changed: ",
    removed: (m) => `mark withdrawn: ${m.handle}`,
  }));
  out.push(...diffByHandle(prev.pins, next.pins, (p) => `${p.handle} · placed by ${p.author}`, {
    added: "pin: ",
    changed: "pin changed: ",
    removed: (p) => `pin removed: ${p.handle}`,
  }));
  const writeText = (w: StateSnapshot["writes"][number]): string => `${w.handle} · ${w.word}`;
  const prevWrites = prev.writes.map(writeText);
  const nextWrites = next.writes.map(writeText);
  for (const line of onlyIn(nextWrites, prevWrites)) out.push(`write: ${line}`);
  if (nextWrites.length === 0 && prevWrites.length > 0) out.push("session-observed writes cleared");
  else for (const line of onlyIn(prevWrites, nextWrites)) out.push(`write gone: ${line}`);
  const skillText = (s: StateSnapshot["skills"][number]): string => `${s.name}${s.description === "" ? "" : ` · ${s.description}`}`;
  const prevSkills = new Map(prev.skills.map((s) => [s.name, s]));
  const nextSkills = new Set(next.skills.map((s) => s.name));
  for (const s of next.skills) {
    const old = prevSkills.get(s.name);
    if (old === undefined) out.push(`skill on: ${skillText(s)}`);
    else if (old.description !== s.description) out.push(`skill changed: ${skillText(s)}`);
  }
  for (const s of prev.skills) if (!nextSkills.has(s.name)) out.push(`skill off: ${s.name}`);
  // Paths are relative to the anchor and the page decides which entries show,
  // so a new anchor, depth or page makes the entry diff meaningless: say so once.
  const reanchored = prev.tree.root !== next.tree.root || prev.tree.depth !== next.tree.depth;
  const repaged = prev.tree.page !== next.tree.page;
  if (reanchored) out.push(`tree: ${next.tree.root} (depth ${next.tree.depth})`);
  if (repaged) out.push(next.tree.page === null ? "tree page: whole tree" : `tree page: ${next.tree.page}`);
  if (!reanchored && !repaged) {
    const prevPaths = new Set(prev.tree.entries.map((e) => e.path));
    const nextPaths = new Set(next.tree.entries.map((e) => e.path));
    const added = next.tree.entries.filter((e) => !prevPaths.has(e.path)).map((e) => `${e.path}${e.handle === null ? "" : `  ${e.handle}`}`);
    const removed = prev.tree.entries.filter((e) => !nextPaths.has(e.path)).map((e) => e.path);
    for (const [sign, lines] of [["+", added], ["-", removed]] as const) {
      for (const line of lines.slice(0, TREE_LINE_CAP)) out.push(`tree ${sign} ${line}`);
      if (lines.length > TREE_LINE_CAP) out.push(`tree ${sign} … ${lines.length - TREE_LINE_CAP} more`);
    }
  }
  if (!sameJson(prev.scratch, next.scratch)) {
    out.push(
      next.scratch === null ? "scratch: cleared"
      : next.scratch.state === "off" ? `scratch: off — ${next.scratch.reason}`
      : `scratch: ${next.scratch.dir}`,
    );
  }
  return out;
}

/**
 * The footer for one round. Always the fill lines (the `context:` line stands
 * in while the window is unknown, so the footer is never empty), then any
 * attention cues, then what changed since `prev`.
 */
export function renderFooter(input: StateBlockInput, prev: StateSnapshot | undefined): { text: string; snapshot: StateSnapshot } {
  const snapshot = buildSnapshot(input);
  const { fullness, percentageLine, afterCollapseLine } = contextFillLines(input);
  const attention = input.attention !== undefined && input.attention.length > 0
    ? ["attention:", ...input.attention.map((line) => `  - ${line}`)]
    : [];
  const text = [
    STATE_FOOTER_OPEN,
    ...(percentageLine.length > 0 ? percentageLine : [fullness]),
    ...afterCollapseLine,
    ...attention,
    ...diffSnapshots(prev, snapshot),
    STATE_FOOTER_CLOSE,
  ].join("\n");
  return { text, snapshot };
}

/** Split a trailing footer (and the one newline that joined it) off a tool-result text. */
export function splitFooter(text: string): { body: string; footer: string | undefined } {
  if (!text.endsWith(STATE_FOOTER_CLOSE)) return { body: text, footer: undefined };
  const start = text.lastIndexOf(STATE_FOOTER_OPEN);
  if (start < 0 || (start > 0 && text[start - 1] !== "\n")) return { body: text, footer: undefined };
  return { body: start === 0 ? "" : text.slice(0, start - 1), footer: text.slice(start) };
}

export function stripFooter(text: string): string {
  return splitFooter(text).body;
}
