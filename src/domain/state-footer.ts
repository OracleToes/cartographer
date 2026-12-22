/**
 * The state footer: a compact delta appended once to a round's last tool
 * result and never re-rendered, so every later request shares its prefix
 * byte-for-byte. It carries the fill lines while the collapse warning holds
 * (none below it) plus only what changed since the previous footer's snapshot.
 * Pure functions; no runtime wiring.
 *
 *   <carto-state-delta>
 *   context fill: ~81% · [COLLAPSE NEEDED] ...   (or [COLLAPSE WOULD NOT HELP] ...,
 *                                                 then its advice line when it changed)
 *   after collapse: ~12% · what the context would hold if you collapsed now
 *   attention:
 *     - ...
 *   stale cleared: A5
 *   J2 "build" · exited(1) · 14 unread lines
 *   J3 "npm run dev" running 15 min
 *   </carto-state-delta>
 *
 * There is deliberately no channel line here.
 */
import { staleGuidance, type StateCapability } from "./state-engine.js";
import { STAMP_DETAILS_KEY, carriesStamp, handleNumber, stripStampParts } from "./item-handles.js";
import {
  CHAT_PIN_CLAUSE,
  authorName,
  contextFillLines,
  formatJobSummary,
  JOB_PREDATES_EDIT,
  JOB_REMINDER_MINUTES,
  jobPredatesEdit,
  pendingWord,
  type StateBlockInput,
} from "./state-block.js";

export const STATE_FOOTER_OPEN = "<carto-state-delta>";
export const STATE_FOOTER_CLOSE = "</carto-state-delta>";

export const SNAPSHOT_VERSION = 6;

/** What the footer diffs. Plain JSON: no functions, no Maps; key order is fixed by `buildSnapshot`. */
export interface StateSnapshot {
  version: typeof SNAPSHOT_VERSION;
  /** handle (a file's path for file drift, so a handle assigned meanwhile is no change), then the reason as the block words it (guidance included). */
  stale: Array<{ handle: string; why: string }>;
  jobs: Array<{
    handle: string;
    label: string;
    status: "running" | "exited";
    exitCode: number | null;
    exitSignal: string | null;
    unreadLines: number;
    /** Programs an exited job left running; absent when none. */
    leftovers?: number;
    /**
     * The job's line says it started before an edit. A flag, not the file's
     * path: a second edit to another file is no new fact about the job, so it
     * must print no second line.
     */
    predatesEdit?: true;
  }>;
  /**
   * Each running job's last reminder mark: whole minutes run, rounded down to
   * the reminder interval, when at least one interval has passed. Apart from
   * `jobs`, so a new mark is one reminder line and not a changed job.
   * `ran` is the whole minutes run when it was taken, which the line says; it
   * is no part of the comparison. Optional: a snapshot from before reminders has none.
   */
  jobMarks?: Array<{ handle: string; label: string; minutes: number; ran?: number }>;
  /** `author` is already the person's name or "you". */
  marks: Array<{ handle: string; action: string; author: string }>;
  /** `held` marks the person's pin on a Chat record or an Atlas node, which the line says the agent cannot retire (§3.2). */
  pins: Array<{ handle: string; author: string; held?: true }>;
  /** Resolved handle + the word the block shows. */
  writes: Array<{ handle: string; word: string }>;
  mode: "edit" | "read only";
  pathScope: "strict" | "relaxed";
  vision: boolean | null;
  skills: Array<{ name: string; description: string }>;
  /** Live body items the pin tool can address, in prompt order; keyed by handle + kind. */
  items: Array<{ handle: string; kind: string }>;
  /** The highest `X` number the agent has been told of (a block lists every item; a footer names the output since): what the next footer starts after. */
  named: number;
  scratch: { state: "off"; reason: string } | { state: "on"; dir: string } | null;
  /**
   * The advice line while a collapse now would not help (§5.3): the footer
   * shows it when it differs from the previous one, not every round.
   * Optional: absent while a collapse would help, and in older snapshots.
   */
  blocked?: string;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const listOf = (v: unknown, ok: (item: Record<string, unknown>) => boolean): boolean =>
  Array.isArray(v) && v.every((item) => isObj(item) && ok(item));

/** Validate a snapshot read back from storage; anything of another shape or version is undefined. */
export function parseSnapshot(value: unknown): StateSnapshot | undefined {
  if (!isObj(value) || value.version !== SNAPSHOT_VERSION) return undefined;
  const v = value;
  const scratch = v.scratch;
  const ok =
    listOf(v.stale, (i) => isStr(i.handle) && isStr(i.why)) &&
    listOf(v.jobs, (i) => isStr(i.handle) && isStr(i.label) && (i.status === "running" || i.status === "exited") &&
      (i.exitCode === null || Number.isFinite(i.exitCode)) && (i.exitSignal === null || isStr(i.exitSignal)) && Number.isFinite(i.unreadLines) &&
      (i.predatesEdit === undefined || i.predatesEdit === true)) &&
    (v.jobMarks === undefined || listOf(v.jobMarks, (i) => isStr(i.handle) && isStr(i.label) && Number.isFinite(i.minutes) && (i.ran === undefined || Number.isFinite(i.ran)))) &&
    listOf(v.marks, (i) => isStr(i.handle) && isStr(i.action) && isStr(i.author)) &&
    listOf(v.pins, (i) => isStr(i.handle) && isStr(i.author)) &&
    listOf(v.writes, (i) => isStr(i.handle) && isStr(i.word)) &&
    (v.mode === "edit" || v.mode === "read only") &&
    (v.pathScope === "strict" || v.pathScope === "relaxed") &&
    (v.vision === null || typeof v.vision === "boolean") &&
    listOf(v.skills, (i) => isStr(i.name) && isStr(i.description)) &&
    listOf(v.items, (i) => isStr(i.handle) && isStr(i.kind)) &&
    Number.isFinite(v.named) &&
    (v.blocked === undefined || isStr(v.blocked)) &&
    (scratch === null || (isObj(scratch) && ((scratch.state === "off" && isStr(scratch.reason)) || (scratch.state === "on" && isStr(scratch.dir)))));
  return ok ? (value as unknown as StateSnapshot) : undefined;
}

export function buildSnapshot(input: StateBlockInput): StateSnapshot {
  const capabilities = new Set<StateCapability>(input.capabilities ?? ["read", "collapse", "bash"]);
  return {
    version: SNAPSHOT_VERSION,
    stale: input.stale.map((item) => {
      const guidance = staleGuidance(item.kind, capabilities);
      return { handle: item.key ?? item.handle, why: `${item.why}${guidance === undefined ? "" : `; ${guidance}`}` };
    }),
    jobs: (input.jobs ?? []).map((job) => ({
      handle: job.handle,
      label: job.label,
      status: job.status,
      exitCode: job.exitCode,
      exitSignal: job.exitSignal,
      unreadLines: job.unreadLines,
      ...((job.leftovers ?? 0) > 0 ? { leftovers: job.leftovers } : {}),
      ...(jobPredatesEdit(job) ? { predatesEdit: true as const } : {}),
    })),
    jobMarks: jobMarksOf(input),
    marks: input.marks.map((mark) => ({ handle: mark.handle, action: mark.action, author: authorName(mark.author, input.person) })),
    pins: input.pinned.map((pin) => ({ handle: pin.key ?? pin.handle, author: authorName(pin.author, input.person), ...(pin.held === true ? { held: true as const } : {}) })),
    writes: input.pending.map((write) => ({
      handle: input.resolveHandle(write.kind, write.id) ?? `${write.kind} (handle unavailable)`,
      word: pendingWord(write, input.person),
    })),
    mode: input.mode,
    pathScope: input.pathScope === "relaxed" ? "relaxed" : "strict",
    vision: input.vision ?? null,
    skills: (input.skills ?? []).map((skill) => ({ name: skill.name, description: skill.description })),
    items: (input.working ?? []).map((item) => ({ handle: item.handle, kind: item.kind })),
    named: Math.max(0, ...(input.working ?? []).filter((item) => item.handle.startsWith("X")).map((item) => handleNumber(item.handle))),
    scratch:
      input.scratch === undefined ? null
      : !input.scratch.on ? { state: "off", reason: input.scratch.reason }
      : input.scratch.holds ? { state: "on", dir: input.scratch.dir }
      : null,
    ...blockedOf(input),
  };
}

/** The advice line while a collapse would not help, as the fill lines show it. */
function blockedOf(input: StateBlockInput): { blocked?: string } {
  const [line] = contextFillLines(input).blockedLine;
  return line === undefined ? {} : { blocked: line };
}

export const FOOTER_BASELINE_RESET = "state baseline reset: no earlier footer to compare against";

/** Each running job's reminder mark, by the interval in `input` (§5.3). */
function jobMarksOf(input: StateBlockInput): NonNullable<StateSnapshot["jobMarks"]> {
  const interval = input.jobReminderMinutes ?? JOB_REMINDER_MINUTES;
  if (!(interval > 0)) return [];
  const intervalMs = interval * 60_000;
  return (input.jobs ?? []).flatMap((job) => {
    if (job.status !== "running" || job.runningMs === undefined) return [];
    const marks = Math.floor(job.runningMs / intervalMs);
    const minutes = Math.round(marks * interval * 1000) / 1000;
    return marks < 1 ? [] : [{ handle: job.handle, label: job.label, minutes, ran: Math.max(minutes, Math.floor(job.runningMs / 60_000)) }];
  });
}

/** A running job passed a new reminder mark since `prev`: one line each, never repeated. */
function diffJobMarks(prev: StateSnapshot["jobMarks"], next: StateSnapshot["jobMarks"]): string[] {
  const before = new Map((prev ?? []).map((mark) => [mark.handle, mark.minutes]));
  return (next ?? []).flatMap((mark) => {
    const old = before.get(mark.handle);
    return old !== undefined && old >= mark.minutes ? [] : [`${mark.handle} "${mark.label}" running ${mark.ran ?? mark.minutes} min`];
  });
}

const plural = (n: number): string => `${n} unread line${n === 1 ? "" : "s"}`;

function jobText(job: StateSnapshot["jobs"][number]): string {
  const stale = job.predatesEdit === true ? ` · ${JOB_PREDATES_EDIT}` : "";
  if (job.status === "exited") {
    return `${formatJobSummary(
      { ...job, quietMs: 0, active: false },
      false,
    ).trim()}${stale}`;
  }
  return `${job.handle} "${job.label}" · running · ${job.unreadLines > 0 ? plural(job.unreadLines) : "idle"}${stale}`;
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

/**
 * Items that are gone: a handle in the last footer's snapshot that is not live
 * any more (the person omitted it). Handles are stable and never reused, so a
 * handle on this line is simply no longer there; nothing else is renumbered.
 * What is new is not listed here: a result carries its own handle, and the
 * agent's own output is named by `ownOutputLine`.
 */
function diffItems(prev: StateSnapshot["items"], next: StateSnapshot["items"]): string[] {
  const key = (i: { handle: string; kind: string }): string => `${i.handle}\u0000${i.kind}`;
  const after = new Set(next.map(key));
  const gone = prev.filter((i) => !after.has(key(i))).map((i) => i.handle);
  return gone.length === 0 ? [] : [`gone items: ${gone.join(" · ")}`];
}

/** One live item as the footer may name it: its handle and kind, a call's tool and the handle of its result. */
export interface OwnItem {
  handle: string;
  kind: string;
  tool?: string | undefined;
  result?: string | undefined;
}

const OWN_WORD: Record<string, string> = { reasoning: "reasoning", plainText: "text" };

/**
 * The agent's own output this footer names (`your output: X7 reasoning · X8
 * text · X9 call read → R3`): every `X` item numbered above what an earlier
 * footer or block already named. Model output cannot carry a stamp (changing
 * its bytes would break the server's cache), so it is named here, once, in the
 * round it appeared in; a final plain-text turn has no footer and is named by
 * the next one. Not positional and not capped: each handle is named once.
 * A message Carto added (a skill's page, a restored message) is not the agent's
 * output and is named on a line of its own.
 */
export function ownOutputLine(items: readonly OwnItem[] | undefined, named: number): string[] {
  const fresh = (items ?? []).filter((item) => item.handle.startsWith("X") && handleNumber(item.handle) > named && item.kind !== "toolResult" && item.kind !== "readResult");
  const word = (item: OwnItem): string =>
    item.kind === "toolCall" ? `call ${item.tool ?? "?"}${item.result === undefined ? "" : ` → ${item.result}`}` : OWN_WORD[item.kind] ?? item.kind;
  const own = fresh.filter((item) => item.kind !== "personMessage");
  const added = fresh.filter((item) => item.kind === "personMessage");
  return [
    ...(own.length === 0 ? [] : [`your output: ${own.map((item) => `${item.handle} ${word(item)}`).join(" · ")}`]),
    ...(added.length === 0 ? [] : [`added by Carto: ${added.map((item) => `${item.handle} skill page or restored message`).join(" · ")}`]),
  ];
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
  out.push(...diffJobMarks(prev.jobMarks, next.jobMarks));
  out.push(...diffByHandle(prev.marks, next.marks, (m) => `${m.handle} · ${m.action} at the next collapse · marked by ${m.author}`, {
    added: "mark: ",
    changed: "mark changed: ",
    removed: (m) => `mark withdrawn: ${m.handle}`,
  }));
  out.push(...diffByHandle(prev.pins, next.pins, (p) => `${p.handle} · placed by ${p.author}${p.held === true ? CHAT_PIN_CLAUSE : ""}`, {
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
  out.push(...diffItems(prev.items, next.items));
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
 * The footer for one round. The fill lines only while the collapse warning
 * holds (the agent collapses by step, not by fullness), then any attention
 * cues, then what changed since `prev`. A round with nothing to say still gets
 * the footer, empty between its delimiters: it carries the snapshot.
 */
export function renderFooter(input: StateBlockInput, prev: StateSnapshot | undefined): { text: string; snapshot: StateSnapshot } {
  const snapshot = buildSnapshot(input);
  const { shown, percentageLine, afterCollapseLine } = contextFillLines(input);
  // The advice under a "collapse would not help" order names the largest
  // pins; it is shown again only when it changes.
  const blockedLine = snapshot.blocked !== undefined && snapshot.blocked !== parseSnapshot(prev)?.blocked ? [snapshot.blocked] : [];
  const attention = input.attention !== undefined && input.attention.length > 0
    ? ["attention:", ...input.attention.map((line) => `  - ${line}`)]
    : [];
  const text = [
    STATE_FOOTER_OPEN,
    ...(shown ? [...percentageLine, ...blockedLine, ...afterCollapseLine] : []),
    ...attention,
    ...diffSnapshots(prev, snapshot),
    ...ownOutputLine(input.working, parseSnapshot(prev)?.named ?? 0),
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

/** The entry kind of a kept full block; its `data` holds the snapshot, so a reopen can rebaseline. */
export const STATE_BLOCK_ENTRY_KIND = "carto.state";

/** The `data` a kept block's entry carries. */
export function blockEntryData(snapshot: StateSnapshot): { cartoFooter: StateSnapshot } {
  return { cartoFooter: snapshot };
}

/** The snapshot a kept block's entry carries, if it has one (a continuation's does not). */
export function blockSnapshotOf(data: unknown): StateSnapshot | undefined {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return undefined;
  return parseSnapshot((data as Record<string, unknown>).cartoFooter);
}

const isTextPart = (part: unknown): part is { type: "text"; text: string } =>
  part !== null && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string";

/** The result's `details`, when the caller has them: only a result whose details hold a footer snapshot is cut. */
export type KnownDetails = { details: unknown };
const carriesFooter = (details: unknown): boolean =>
  details !== null && typeof details === "object" && !Array.isArray(details) && "cartoFooter" in details;

/**
 * A tool result's content as the tool returned it: the footer is taken off
 * the text part that carries it, part by part (it ends one part, never the
 * joined text). A part that was only the footer is dropped. Content without a
 * footer comes back unchanged (same reference).
 */
export function stripFooterParts<T>(content: T, known?: KnownDetails): T {
  // A result's stamp is Carto's too: it goes the same way, gated on the same details.
  if (known !== undefined) {
    const unstamped = stripStampParts(content, known.details);
    if (unstamped !== content) return stripFooterParts(unstamped, known);
  }
  if (known !== undefined && !carriesFooter(known.details)) return content;
  if (typeof content === "string") return stripFooter(content) as unknown as T;
  if (!Array.isArray(content) || !content.some((part) => isTextPart(part) && splitFooter(part.text).footer !== undefined)) return content;
  return content.flatMap((part: unknown) => {
    if (!isTextPart(part)) return [part];
    const { body, footer } = splitFooter(part.text);
    return footer === undefined ? [part] : body === "" ? [] : [{ ...part, text: body }];
  }) as unknown as T;
}

/** The footer a tool result's content carries, if any (the newest one when several parts do). */
export function footerOfParts(content: unknown, known?: KnownDetails): string | undefined {
  if (known !== undefined && !carriesFooter(known.details)) return undefined;
  if (typeof content === "string") return splitFooter(content).footer;
  if (!Array.isArray(content)) return undefined;
  for (const part of [...content].reverse()) {
    if (isTextPart(part)) { const { footer } = splitFooter(part.text); if (footer !== undefined) return footer; }
  }
  return undefined;
}

/** `text` with a footer put back on its end, the way the hook joins them. */
export function appendFooter(text: string, footer: string | undefined): string {
  return footer === undefined ? text : text === "" ? footer : `${text}\n${footer}`;
}

/**
 * A tool-result message as content, for anything that keeps or shows it apart
 * from the live context: no footer on its text, and no footer snapshot in its
 * details (a copy carrying one would pass as the newest footer-carrying result
 * and become the baseline of the next footer). Other messages are unchanged.
 */
export function withoutResultFooter<T>(message: T): T {
  if (message === null || typeof message !== "object" || (message as { role?: unknown }).role !== "toolResult") return message;
  const value = message as { content?: unknown; details?: unknown };
  const content = stripFooterParts(value.content, { details: value.details });
  const hasSnapshot = carriesFooter(value.details) || carriesStamp(value.details);
  if (content === value.content && !hasSnapshot) return message;
  const copy: Record<string, unknown> = { ...value, content };
  if (hasSnapshot) {
    const { cartoFooter: _footer, [STAMP_DETAILS_KEY]: _stamp, ...rest } = value.details as Record<string, unknown>;
    if (Object.keys(rest).length === 0) delete copy.details; else copy.details = rest;
  }
  return copy as unknown as T;
}

/**
 * The one-shot plain-text nudge (§2.3, §5.7): a final answer that went to plain
 * text instead of `chat` is continued once with this reminder. It rides in the
 * continuation's own kept message, after the state text and a blank line, so it
 * is stored with that message and every later request sends it unchanged.
 */
export function plainTextNudge(person: string, sleep = true): string {
  // A generation without `sleep` is never told of it, here included (§10).
  const base = `your last answer was plain text; ${person} cannot see it — if you meant to tell them something, call chat now`;
  return sleep ? `${base}, else sleep` : base;
}

/** A continuation's state text with the nudge kept after it, in the same message. `sleep`: the generation's snapshot. */
export function withPlainTextNudge(state: string, person: string, sleep = true): string {
  return `${state}\n\n${plainTextNudge(person, sleep)}`;
}

/** Whether a kept state message carries the nudge after its closing tag. */
export function carriesPlainTextNudge(text: string): boolean {
  return /<\/carto-state(?:-delta)?>\n\nyour last answer was plain text; /.test(text);
}
