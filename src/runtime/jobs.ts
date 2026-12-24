// -> ADR-0002 -- §1: the one table of commands, in memory only
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { callOffGroup, closeGroup, inGroup, jobGroups, type JobGroups } from "./job-group.js";
import { ensureScratchForCommand } from "./paths.js";
import {
  JOB_TAG_VAR, canReadTags, createProcessTree, holdsTerminal, newJobTag, processesOf, scanProcesses, signalProcesses, signalTagged, withAncestors,
  type ProcessScan, type ProcessTree,
} from "./process-tree.js";

export const DEFAULT_WAIT_MS = 1_000;
export const QUIET_SETTLE_MS = 150;
export const MAX_JOB_LINES = 2_000;
// -> ADR-0002 -- §2: a flood of output must not shift the buffer once per line
const TRIM_BATCH = 500;
const STOP_GRACE_MS = 250;

export type JobLineKind = "stdout" | "stderr" | "stdin" | "system";

export interface JobLine {
  readonly seq: number;
  readonly kind: JobLineKind;
  readonly text: string;
  readonly at: number;
}

export interface JobSummary {
  readonly handle: string;
  readonly label: string;
  readonly status: "running" | "exited";
  readonly exitCode: number | null;
  readonly exitSignal: NodeJS.Signals | null;
  readonly unreadLines: number;
  readonly quietMs: number;
  readonly active: boolean;
  /** 0 for an exited job. */
  readonly runningMs: number;
  /** Programs it left running, at the last count; 0 for a running job. */
  readonly leftovers: number;
  /** The file the agent last edited or created after this job started. */
  readonly editedSince?: string;
}

export interface JobSnapshot {
  readonly handle: string;
  readonly label: string;
  readonly command: string;
  readonly pid: number | undefined;
  readonly status: "running" | "exited";
  readonly exitCode: number | null;
  readonly exitSignal: NodeJS.Signals | null;
  readonly startedAt: number;
  readonly exitedAt: number | undefined;
  readonly unreadLines: number;
  readonly lines: readonly JobLine[];
  readonly pendingPartial: string;
  readonly leftovers: number;
}

interface JobRecord {
  readonly handle: string;
  readonly label: string;
  readonly command: string;
  readonly child: ChildProcessByStdio<Writable, Readable, Readable>;
  readonly startedAt: number;
  status: "running" | "exited";
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  exitedAt: number | undefined;
  lines: JobLine[];
  nextSeq: number;
  stdoutPartial: string;
  stderrPartial: string;
  lastOutputAt: number;
  /** Highest `seq` already returned to the agent. */
  agentReadSeq: number;
  /** The unfinished line last returned to the agent. */
  agentReadPartial: string;
  // -> ADR-0002 -- §9: spared once, because its output was unread
  spared: boolean;
  readonly waiters: Set<() => void>;
  // -> ADR-0002 -- §6: a tap has its line before the waiters wake
  readonly taps: Set<(line: string) => void>;
  /** Step of the agent's last `^C`, while they follow one another; -1 once it types a line or `^D`. */
  interruptStep: number;
  // -> ADR-0002 -- §1: not a job yet, so nothing may show or name it
  pending: boolean;
  /** Output arrived since the agent last read; while set, more output is not told as a change. */
  unreadFlag: boolean;
  outputChunks: number;
  /** Undefined when the spawn gave no pid. */
  readonly tree: ProcessTree | undefined;
  // -> ADR-0002 -- §5: the last count, never taken on a timer
  leftovers: number;
  // -> ADR-0002 -- §9: what the job printed may be older than this file
  editedSince: string | undefined;
  // -> ADR-0002 -- §8: then a wait on it is not refused
  workedSince: boolean;
}

export interface JobTable {
  readonly root: string;
  readonly groups?: JobGroups | null;
  readonly now: () => number;
  readonly scratchDir?: string;
  nextNumber: number;
  readonly entries: Map<string, JobRecord>;
  readonly listeners: Set<(kind: JobsChange) => void>;
  // -> ADR-0002 -- §8: replaced at every message
  longWaits: AbortController;
  // -> ADR-0002 -- §8: one refusal for each job
  readonly waitsRefused: Set<string>;
  // -> ADR-0002 -- §4: no command starts any more
  ended: boolean;
}

// -> ADR-0002 -- §1: `output` never means that the list of jobs changed
export type JobsChange = "output" | "change";

const activeTables = new Set<JobTable>();
let exitHookRegistered = false;

/** Between SIGTERM and SIGKILL when Carto ends. */
const END_GRACE_MS = 200;

// -> ADR-0002 -- §4: nothing else reaches the jobs when Carto ends
function terminateAll(sync: boolean): void {
  const running = [...activeTables].flatMap((table) => [...table.entries.values()].filter((record) => record.status === "running"));
  activeTables.clear();
  const signalAll = (signal: NodeJS.Signals): boolean => {
    if (running.length === 0 && !canReadTags()) return false;
    const scan = scanProcesses();
    let sent = false;
    for (const record of running) sent = signalJob(record, signal, scan) || sent;
    return signalTagged(scan, signal) > 0 || sent;
  };
  const kill = (): void => { signalAll("SIGKILL"); };
  if (!signalAll("SIGTERM")) return;
  if (sync) {
    // -> ADR-0002 -- §4: no event runs in this wait, so every job gets SIGKILL
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, END_GRACE_MS);
    kill();
    for (const record of running) if (record.tree?.group !== undefined) callOffGroup(record.tree.group);
    return;
  }
  setTimeout(kill, END_GRACE_MS);
}

// -> ADR-0002 -- §4: a listener here keeps Carto alive
const ENDING_SIGNALS = ["SIGTERM", "SIGHUP", "SIGINT"] as const;

function registerExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => terminateAll(true));
  for (const signal of ENDING_SIGNALS) {
    const onSignal = (): void => {
      // -> ADR-0002 -- §4: the host's own shutdown decides then
      if (process.listenerCount(signal) > 1) { terminateAll(false); return; }
      terminateAll(true);
      process.removeListener(signal, onSignal);
      process.kill(process.pid, signal);
    };
    process.on(signal, onSignal);
  }
}

export interface JobTableOptions {
  root: string;
  // -> ADR-0002 -- §3: left out looks for one, `null` is none
  groups?: JobGroups | null;
  now?: () => number;
  scratchDir?: string;
}

export interface JobActionResult {
  readonly handle: string;
  readonly label: string;
  readonly status: "running" | "exited";
  readonly exitCode: number | null;
  readonly exitSignal: NodeJS.Signals | null;
  readonly settled: boolean;
  readonly output: string;
  readonly omittedLines: number;
}

const normalizeHandle = (handle: string): string => handle.trim().toUpperCase();

function defaultLabel(command: string): string {
  const compact = command.trim().replace(/\s+/g, " ");
  return compact.length <= 40 ? compact : `${compact.slice(0, 39)}…`;
}

function notify(table: JobTable, kind: JobsChange = "change"): void {
  for (const listener of table.listeners) {
    try {
      listener(kind);
    } catch {
      // -> ADR-0002 -- §1: a listener that fails must not stop the tracking
    }
  }
}

function wakeWaiters(record: JobRecord): void {
  for (const wake of record.waiters) wake();
}

function pushLine(table: JobTable, record: JobRecord, kind: JobLineKind, text: string): void {
  const at = table.now();
  const seq = record.nextSeq;
  record.nextSeq += 1;
  const line = { seq, kind, text, at };
  record.lines.push(line);
  for (const tap of record.taps) tap(formatLine(line));
  if (record.lines.length > MAX_JOB_LINES + TRIM_BATCH) {
    record.lines.splice(0, record.lines.length - MAX_JOB_LINES);
  }
  if (kind === "stdout" || kind === "stderr") {
    record.lastOutputAt = at;
  }
}

function ingestChunk(table: JobTable, record: JobRecord, kind: "stdout" | "stderr", chunk: string): void {
  const normalized = chunk.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const prior = kind === "stdout" ? record.stdoutPartial : record.stderrPartial;
  const combined = prior + normalized;
  const parts = combined.split("\n");
  const tail = parts.pop() ?? "";
  if (kind === "stdout") record.stdoutPartial = tail;
  else record.stderrPartial = tail;
  for (const line of parts) {
    pushLine(table, record, kind, line);
  }
  if (tail.length > 0) {
    record.lastOutputAt = table.now();
  }
  wakeWaiters(record);
  record.outputChunks += 1;
  const turnedUnread = !record.unreadFlag;
  record.unreadFlag = true;
  notify(table, turnedUnread && !record.pending ? "change" : "output");
}

function flushPartials(table: JobTable, record: JobRecord): void {
  if (record.stdoutPartial.length > 0) {
    pushLine(table, record, "stdout", record.stdoutPartial);
    record.stdoutPartial = "";
  }
  if (record.stderrPartial.length > 0) {
    pushLine(table, record, "stderr", record.stderrPartial);
    record.stderrPartial = "";
  }
}

function pendingPartialOf(record: JobRecord): string {
  const parts: string[] = [];
  if (record.stdoutPartial.length > 0) parts.push(record.stdoutPartial);
  if (record.stderrPartial.length > 0) parts.push(`[stderr] ${record.stderrPartial}`);
  return parts.join("\n");
}

function formatLine(line: JobLine): string {
  if (line.kind === "stderr") return `[stderr] ${line.text}`;
  if (line.kind === "stdin") return `> ${line.text}`;
  return line.text;
}

/** The last `MAX_JOB_LINES`; `record.lines` may hold a trim batch more. */
function retained(record: JobRecord): JobLine[] {
  return record.lines.length > MAX_JOB_LINES ? record.lines.slice(-MAX_JOB_LINES) : record.lines;
}

function unreadCountOf(record: JobRecord): number {
  // -> ADR-0002 -- §2: kept lines have consecutive numbers
  const last = record.nextSeq - 1;
  const first = Math.max(record.lines[0]?.seq ?? record.nextSeq, record.nextSeq - MAX_JOB_LINES);
  let count = Math.max(0, last - Math.max(record.agentReadSeq, first - 1));
  const partial = pendingPartialOf(record);
  if (partial.length > 0 && partial !== record.agentReadPartial) count += 1;
  return count;
}

function readAgentDelta(record: JobRecord, tailLines?: number): { output: string; omittedLines: number } {
  if (tailLines !== undefined) {
    const slice = record.lines.slice(-tailLines);
    const out = slice.map(formatLine);
    const partial = pendingPartialOf(record);
    if (partial.length > 0) out.push(partial);
    record.agentReadSeq = record.nextSeq - 1;
    record.agentReadPartial = partial;
    return { output: out.join("\n"), omittedLines: 0 };
  }

  const kept = retained(record);
  const oldestSeq = kept[0]?.seq;
  const omittedLines =
    oldestSeq !== undefined && record.agentReadSeq + 1 < oldestSeq
      ? oldestSeq - (record.agentReadSeq + 1)
      : 0;
  const fresh = kept.filter((line) => line.seq > record.agentReadSeq);
  const out = fresh.map(formatLine);
  const partial = pendingPartialOf(record);
  if (partial.length > 0 && (fresh.length > 0 || partial !== record.agentReadPartial)) {
    out.push(partial);
  }
  record.agentReadSeq = record.nextSeq - 1;
  record.agentReadPartial = partial;
  record.unreadFlag = false;
  return { output: out.join("\n"), omittedLines };
}

// -> ADR-0002 -- §2: a result the agent never gets leaves its output unread
function readForAgent(record: JobRecord): { output: string; omittedLines: number; unread: () => void } {
  const before = { seq: record.agentReadSeq, partial: record.agentReadPartial };
  const { output, omittedLines } = readAgentDelta(record);
  const after = { seq: record.agentReadSeq, partial: record.agentReadPartial };
  const unread = (): void => {
    if (record.agentReadSeq !== after.seq || record.agentReadPartial !== after.partial) return;
    record.agentReadSeq = before.seq;
    record.agentReadPartial = before.partial;
    record.unreadFlag = true;
  };
  return { output, omittedLines, unread };
}

function sendGroupSignal(child: ChildProcessByStdio<Writable, Readable, Readable>, signal: NodeJS.Signals): boolean {
  const pid = child.pid;
  if (pid === undefined) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    try {
      return child.kill(signal);
    } catch {
      return false;
    }
  }
}

// -> ADR-0002 -- §3: the tree is read before any signal
function signalJob(record: JobRecord, signal: NodeJS.Signals, scan?: ProcessScan): boolean {
  const tree = record.tree;
  if (tree === undefined) return sendGroupSignal(record.child, signal);
  const processes = scan ?? scanProcesses();
  const { direct, strays } = processesOf(tree, processes);
  const group = sendGroupSignal(record.child, signal);
  const targets = new Set([...direct, ...[...strays].filter((pid) => !holdsTerminal(processes, pid))]);
  return signalProcesses(processes, targets, signal, new Set([tree.root])) > 0 || group;
}

// -> ADR-0002 -- §3: tags need /proc, else only remembered links are left
const mayHaveLeftovers = (record: JobRecord): boolean =>
  record.status === "exited" && record.tree !== undefined && (canReadTags() || record.tree.known.size > 0);

// -> ADR-0002 -- §5: what stopping a leftover may never reach
function runningGuard(table: JobTable, scan: ProcessScan): Set<number> {
  const pids: number[] = [];
  for (const record of table.entries.values()) {
    if (record.status !== "running" || record.tree === undefined) continue;
    const { direct, strays } = processesOf(record.tree, scan);
    pids.push(record.tree.root, ...direct, ...strays);
  }
  return withAncestors(scan, pids);
}

// -> ADR-0002 -- §5: one per process group, so a browser is one
const programCount = (scan: ProcessScan, pids: Iterable<number>): number =>
  new Set([...pids].map((pid) => scan.list.get(pid)?.pgid ?? -pid)).size;

// -> ADR-0002 -- §5: a terminal's or a running job's process is left alone
function leftoversOf(table: JobTable, record: JobRecord, scan: ProcessScan, guard?: ReadonlySet<number>): { targets: Set<number>; programs: number; spared: number } {
  if (record.tree === undefined || record.status !== "exited") return { targets: new Set(), programs: 0, spared: 0 };
  const { direct, strays } = processesOf(record.tree, scan);
  const all = new Set([...direct, ...strays]);
  const keep = guard ?? runningGuard(table, scan);
  const targets = new Set([...all].filter((pid) => !keep.has(pid) && !holdsTerminal(scan, pid)));
  return { targets, programs: programCount(scan, targets), spared: programCount(scan, [...all].filter((pid) => !targets.has(pid))) };
}

// -> ADR-0002 -- §5: `escapedOnly` is for a job that was just stopped
/** Returns how many programs were signalled, and how many were left alone. */
function stopLeftovers(table: JobTable, record: JobRecord, options: { escapedOnly?: boolean; signal?: "SIGTERM" | "SIGKILL" } = {}): { stopped: number; spared: number } {
  if (!mayHaveLeftovers(record) || record.tree === undefined) return { stopped: 0, spared: 0 };
  const root = record.tree.root;
  const pick = (scan: ProcessScan): { targets: Set<number>; spared: number } => {
    const found = leftoversOf(table, record, scan);
    if (options.escapedOnly !== true) return found;
    return { targets: new Set([...found.targets].filter((pid) => scan.list.get(pid)?.pgid !== root)), spared: found.spared };
  };
  const scan = scanProcesses();
  const { targets, spared } = pick(scan);
  const stopped = programCount(scan, targets);
  const signal = options.signal ?? "SIGTERM";
  signalProcesses(scan, targets, signal, options.escapedOnly === true ? new Set([root]) : new Set());
  if (targets.size > 0 && signal === "SIGTERM") {
    setTimeout(() => {
      const later = scanProcesses();
      signalProcesses(later, pick(later).targets, "SIGKILL", options.escapedOnly === true ? new Set([root]) : new Set());
      if (record.leftovers !== 0) {
        record.leftovers = 0;
        notify(table);
      }
    }, STOP_GRACE_MS).unref();
  }
  return { stopped, spared };
}

export function countLeftovers(table: JobTable): void {
  const exited = [...table.entries.values()].filter((record) => !record.pending && mayHaveLeftovers(record));
  if (exited.length === 0) return;
  const scan = scanProcesses();
  const guard = runningGuard(table, scan);
  let changed = false;
  for (const record of exited) {
    const count = leftoversOf(table, record, scan, guard).programs;
    if (count !== record.leftovers) changed = true;
    record.leftovers = count;
  }
  if (changed) notify(table);
}

const programs = (n: number): string => `${n} program${n === 1 ? "" : "s"}`;

// -> ADR-0002 -- §6: never kills the process
/** True once settled or exited; false when `waitMs` passed or `signal` aborted. */
async function waitForSettle(
  record: JobRecord,
  waitMs: number,
  initialSeq: number,
  initialPartial: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (record.status === "exited") return true;
  if (waitMs <= 0 || signal?.aborted === true) return false;

  const hasNewOutput = (): boolean =>
    record.nextSeq > initialSeq || pendingPartialOf(record) !== initialPartial;

  return new Promise<boolean>((resolve) => {
    let settled = false;
    let quietTimer: ReturnType<typeof setTimeout> | undefined;
    const deadlineTimer = setTimeout(() => finish(false), waitMs);

    const finish = (didSettle: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      if (quietTimer !== undefined) clearTimeout(quietTimer);
      record.waiters.delete(onActivity);
      signal?.removeEventListener("abort", onAbort);
      resolve(didSettle);
    };

    const onAbort = (): void => finish(false);

    const armQuiet = (): void => {
      if (quietTimer !== undefined) clearTimeout(quietTimer);
      quietTimer = setTimeout(() => finish(true), QUIET_SETTLE_MS);
    };

    const onActivity = (): void => {
      if (record.status === "exited") {
        finish(true);
        return;
      }
      if (hasNewOutput()) armQuiet();
    };

    record.waiters.add(onActivity);
    signal?.addEventListener("abort", onAbort, { once: true });

    if (record.status === "exited") {
      finish(true);
    } else if (hasNewOutput()) {
      armQuiet();
    }
  });
}

function jobListClause(table: JobTable): string {
  const jobs = [...table.entries.values()].filter((record) => !record.pending)
    .map((record) => `${record.handle} (${record.status === "running" ? "running" : `exited ${formatExit(record.exitCode, record.exitSignal)}`})`);
  return jobs.length > 0 ? ` Jobs: ${jobs.join(", ")}.` : " There are no jobs.";
}

export function missingJobMessage(table: JobTable, handle: string): string {
  const normalized = normalizeHandle(handle);
  return `No job has the handle ${normalized}.${jobListClause(table)}`;
}

function getRecord(table: JobTable, handle: string): JobRecord {
  const normalized = normalizeHandle(handle);
  const record = table.entries.get(normalized);
  if (record === undefined || record.pending) {
    throw new Error(missingJobMessage(table, normalized));
  }
  return record;
}

export function createJobTable(options: JobTableOptions): JobTable {
  return {
    root: options.root,
    now: options.now ?? Date.now,
    ...(options.groups === undefined ? {} : { groups: options.groups }),
    ...(options.scratchDir === undefined ? {} : { scratchDir: options.scratchDir }),
    nextNumber: 1,
    entries: new Map(),
    listeners: new Set(),
    longWaits: new AbortController(),
    waitsRefused: new Set(),
    ended: false,
  };
}

// -> ADR-0002 -- §8: begins with a sleep, whatever follows it
const ONLY_SLEEPS = /^\s*sleep\s/;

// -> ADR-0002 -- §8: a wait, a read, a message and a sleep are not work
export function noteOtherWork(table: JobTable, tool: string, args: unknown): void {
  if (table.entries.size === 0 || tool === "sleep" || tool === "chat") return;
  if (tool === "bash") {
    const { job, command } = (args ?? {}) as { job?: unknown; command?: unknown };
    if (typeof job === "string" && job.trim() !== "") return;
    if (typeof command !== "string" || ONLY_SLEEPS.test(command)) return;
  }
  for (const record of table.entries.values()) if (!record.pending) record.workedSince = true;
}

// -> ADR-0002 -- §10: `tail -f` and `tail -n +2` print as they read
const HOLDS_BACK = /(?<!\|)\|&?\s*(tail(?![^|;&\n]*\s(?:-[a-zA-Z0-9]*[fF]|--follow|(?:-n\s*|-c\s*)?\+\d))|sort|wc)\b((?:>&|[^|;&\n])*)/g;

// -> ADR-0002 -- §10: the rest of its first line is part of the command
const HERE_DOCUMENT = /(?<!<)<<-?\s*(['"]?)(\w+)\1([^\n]*)\n(?:[\s\S]*?\n)?[ \t]*\2(?=\s|$)/g;

// -> ADR-0002 -- §10: a quoted command is a command all the same
const SHELL_COMMAND = /\b(?:ba|da|z)?sh\s+-[a-z]*c\s+(?:'([^']*)'|"((?:\\[\s\S]|[^"\\])*)")/g;

// -> ADR-0002 -- §10: quoted text only looks like a pipe
const NOT_ITS_PIPE = /'[^']*'|"(?:\\[\s\S]|[^"\\])*"|`[^`]*`|\$\((?:[^()]|\([^()]*\))*\)/g;

const ASKS_EXIT = /^[^\S\n]*[;\n]\s*[^;\n|&]*\$\?/;

export interface HeldOutput {
  readonly by: string;
  // -> ADR-0002 -- §10: if not, only a part of the output is held back
  readonly ends: boolean;
  // -> ADR-0002 -- §10: whose exit code the agent gets
  readonly exit?: "command" | "$?";
}

const withoutQuoted = (command: string): string => command
  .replace(HERE_DOCUMENT, "$3")
  .replace(SHELL_COMMAND, (_all, single?: string, double?: string) => single ?? double ?? "")
  .replace(NOT_ITS_PIPE, (part) => part.startsWith("\"") && part.includes("$?") ? " $? " : " _ ");

// -> ADR-0002 -- §10: output that goes on into another pipe is not matched
const INTO_HEAD = /(?<!\|)\|&?\s*(?:\/\S*\/)?head\b((?:>&|[^|;&\n)])*)(?!\|(?!\|)|[^|;&\n)])/g;

// -> ADR-0002 -- §10: they look something up or pass text on
const LOOKS_UP = new Set([
  "rg", "grep", "egrep", "fgrep", "ls", "sed", "cat", "bat", "zcat", "find", "fd", "git", "awk", "head", "tail", "sort", "uniq", "cut", "tr", "column", "nl", "tree",
  "echo", "printf", "ps", "pgrep", "wc", "jq", "diff", "du", "df", "file", "stat", "which", "strings", "curl", "journalctl", "tee", "xxd",
]);

const BEFORE_PROGRAM = /^(?:\w+=.*|do|then|else|!|time|nice|sudo|command|env|timeout|stdbuf|xargs|-.*|\d+[smh]?)$/;

const runsSomething = (before: string): boolean => {
  const pipeline = before.split(/;|\n|&&|\|\||\(|\{(?=\s)|(?<![>|])&(?!>)/).at(-1) ?? "";
  return pipeline.split(/\|&?/).some((part) => {
    // -> ADR-0002 -- §10: ` _ ` stands for quoted text
    const program = part.replace(/\w+= _ /g, "").trim().split(/\s+/).find((word) => !BEFORE_PROGRAM.test(word)) ?? "";
    return program !== "" && !LOOKS_UP.has(program.slice(program.lastIndexOf("/") + 1));
  });
};

// -> ADR-0002 -- §10: what `head` cut is gone without a trace
/** The fewest lines a `head` in it lets through, if `lines` reaches that; undefined when none can have cut. */
export function mayBeCutByHead(command: string, lines: number): number | undefined {
  const text = withoutQuoted(command.replace(/\\\n/g, " ")).replace(/(\|&?)[ \t]*\n/g, "$1 ");
  const limits = [...text.matchAll(INTO_HEAD)].flatMap((pipe): number[] => {
    const given = pipe[1] ?? "";
    if (!runsSomething(text.slice(0, pipe.index)) || /(?<!2)>(?!&)/.test(given)) return [];
    const args = given.replace(/\s#.*$/, "").replace(/2>\s*(?:&1|\/dev\/null)|\s-q(?=\s|$)/g, "").trim();
    const count = /^(?:-n\s*|--lines[=\s]\s*|-)(\d+)$/.exec(args);
    return args === "" ? [10] : count === null ? [] : [Number(count[1])];
  }).filter((limit) => limit > 0 && limit <= lines);
  return limits.length === 0 ? undefined : Math.min(...limits);
}

export function holdsOutputBack(command: string): HeldOutput | undefined {
  const text = withoutQuoted(command);
  const pipes = [...text.matchAll(HOLDS_BACK)].map((pipe) => ({ by: pipe[1] ?? "", args: pipe[2] ?? "", rest: text.slice(pipe.index + pipe[0].length) }))
    .filter((pipe) => pipe.rest.trim() === "" || !/(?<!2)>(?!&)/.test(pipe.args));
  const first = pipes[0];
  const last = pipes.at(-1);
  if (first === undefined || last === undefined) return undefined;
  const ends = last.rest.trim() === "";
  const exit = /\bpipefail\b/.test(command) ? undefined : ends ? "command" : ASKS_EXIT.test(last.rest) ? "$?" : undefined;
  return { by: ends ? last.by : first.by, ends, ...(exit === undefined ? {} : { exit }) };
}

export function jobStart(table: JobTable, handle: string): { command: string; printed: boolean } | undefined {
  const record = table.entries.get(normalizeHandle(handle));
  return record === undefined ? undefined : { command: record.command, printed: record.outputChunks > 0 };
}

// -> ADR-0002 -- §8: the second call waits, so a refusal cannot loop
export function refuseJobWaitOnce(table: JobTable, handle: string): boolean {
  const normalized = normalizeHandle(handle);
  if (table.waitsRefused.has(normalized) || table.entries.get(normalized)?.workedSince === true) return false;
  table.waitsRefused.add(normalized);
  return true;
}

/** `again` says how to wait all the same. */
export const jobWaitRefusal = (handle: string, not: "Not waiting" | "Not resting", again: string): string =>
  `${not}: ${handle} keeps running without you, and the state names it when it exits. First do work that does not need its result. Do not read ${handle} again and again, and do not start a command to pass the time. If nothing else can go on until ${handle} ends, ${again}.`;

// -> ADR-0002 -- §8: ends the waits and touches no process
export function endLongWaits(table: JobTable): void {
  const ending = table.longWaits;
  table.longWaits = new AbortController();
  ending.abort();
}

export function onJobsChange(table: JobTable, listener: (kind: JobsChange) => void): () => void {
  table.listeners.add(listener);
  return () => {
    table.listeners.delete(listener);
  };
}

// -> ADR-0002 -- §11: nothing fills the memory so fast
const OOM_ASK_MS = 1_000;

// -> ADR-0002 -- §11: the exit code may be 0, behind a pipe
export const OUT_OF_MEMORY = "out of memory: the system ended this command, because a program in it used up the memory. Do not run it again as it is: find what fills the memory first, or run it with a memory limit";

function spawnRecord(table: JobTable, command: string, options: { label?: string; scratchDir?: string; pending?: boolean }): JobRecord {
  if (table.ended) throw new Error("Carto is closing: this command was not run.");
  const handle = `J${table.nextNumber}`;
  table.nextNumber += 1;
  const label = options.label?.trim() ? options.label.trim() : defaultLabel(command);
  const startedAt = table.now();
  const scratchDir = options.scratchDir ?? table.scratchDir;
  const ensured = scratchDir === undefined ? null : ensureScratchForCommand(scratchDir);
  // -> ADR-0002 -- §3: found by its tag after its parent is gone
  const tag = newJobTag();
  const groups = table.groups === undefined ? jobGroups() : table.groups ?? undefined;
  const unit = groups === undefined ? undefined : `carto-${tag}.scope`;
  const group = groups === undefined || unit === undefined ? undefined : join(groups.folder, unit);
  const [program, args] = unit === undefined ? [command, []] : inGroup(unit, command);
  // -> ADR-0002 -- §4: a signal in between would leave the command running
  activeTables.add(table);
  registerExitHook();
  const child = spawn(program, args, {
    cwd: table.root,
    shell: unit === undefined,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, [JOB_TAG_VAR]: tag, ...(ensured === null ? {} : { TMPDIR: ensured, TMP: ensured, TEMP: ensured }) },
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  // -> ADR-0002 -- §1: a child may close its stdin early
  child.stdin.on("error", () => undefined);

  const record: JobRecord = {
    handle,
    label,
    command,
    child,
    startedAt,
    status: "running",
    exitCode: null,
    exitSignal: null,
    exitedAt: undefined,
    lines: [],
    nextSeq: 1,
    stdoutPartial: "",
    stderrPartial: "",
    lastOutputAt: startedAt,
    agentReadSeq: 0,
    agentReadPartial: "",
    spared: false,
    waiters: new Set(),
    taps: new Set(),
    interruptStep: -1,
    pending: options.pending === true,
    unreadFlag: false,
    outputChunks: 0,
    tree: child.pid === undefined ? undefined : createProcessTree(child.pid, tag, group),
    leftovers: 0,
    editedSince: undefined,
    workedSince: false,
  };
  table.entries.set(handle, record);

  child.stdout.on("data", (chunk: string) => ingestChunk(table, record, "stdout", chunk));
  child.stderr.on("data", (chunk: string) => ingestChunk(table, record, "stderr", chunk));
  child.on("error", (error: Error) => {
    pushLine(table, record, "system", `spawn error: ${error.message}`);
    record.status = "exited";
    record.exitCode = 1;
    record.exitedAt = table.now();
    wakeWaiters(record);
    notify(table, record.pending ? "output" : "change");
  });
  child.on("close", async (code, sig) => {
    flushPartials(table, record);
    // -> ADR-0002 -- §11: most commands must not wait for this
    if (unit !== undefined && group !== undefined && (sig !== null || table.now() - startedAt >= OOM_ASK_MS) && await closeGroup(group, unit, sig !== null)) {
      pushLine(table, record, "system", OUT_OF_MEMORY);
    }
    record.status = "exited";
    record.exitCode = code;
    record.exitSignal = sig;
    record.exitedAt = table.now();
    wakeWaiters(record);
    notify(table, record.pending ? "output" : "change");
  });

  if (!record.pending) notify(table);
  return record;
}

function resultOf(record: JobRecord, settled: boolean, output: string, omittedLines: number): JobActionResult {
  return {
    handle: record.handle,
    label: record.label,
    status: record.status,
    exitCode: record.exitCode,
    exitSignal: record.exitSignal,
    settled,
    output,
    omittedLines,
  };
}

/** For the person, from the `jobs` view; the agent starts commands with `runCommand`. */
export async function startJob(
  table: JobTable,
  options: { command: string; label?: string; waitMs?: number; signal?: AbortSignal },
): Promise<JobActionResult> {
  const command = options.command.trim();
  if (command.length === 0) {
    throw new Error("Command must not be empty.");
  }
  const record = spawnRecord(table, command, options.label === undefined ? {} : { label: options.label });
  const waitMs = options.waitMs ?? DEFAULT_WAIT_MS;
  const settled = await waitForSettle(record, waitMs, 1, "", options.signal);
  const { output, omittedLines } = readAgentDelta(record);
  notify(table);
  return resultOf(record, settled, output, omittedLines);
}

/** Resolves on exit, after `waitMs`, or when `signal` aborts; never kills the process. */
function waitForExit(record: JobRecord, waitMs: number, signal?: AbortSignal): Promise<void> {
  if (record.status === "exited" || waitMs <= 0 || signal?.aborted === true) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      record.waiters.delete(onActivity);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const onActivity = (): void => {
      if (record.status === "exited") finish();
    };
    const timer = setTimeout(finish, waitMs);
    record.waiters.add(onActivity);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

/** `seen`: the text came; `exited`: the process ended first; `waited`: time or `signal` ended the wait. */
export type UntilEnd = "seen" | "exited" | "waited";

const untilIsExit = (until: string): boolean => until.trim().toLowerCase() === "exit";

// -> ADR-0002 -- §6: goes on for one quiet moment after the text
async function waitUntil(record: JobRecord, waitMs: number, until: string, seenAlready: boolean, signal?: AbortSignal): Promise<UntilEnd> {
  if (untilIsExit(until)) {
    await waitForExit(record, waitMs, signal);
    return record.status === "exited" ? "exited" : "waited";
  }
  const seenInPartial = (): boolean => pendingPartialOf(record).includes(until);
  let seen = seenAlready || seenInPartial();
  if (!seen && record.status !== "exited" && waitMs > 0 && signal?.aborted !== true) {
    await new Promise<void>((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        record.taps.delete(onLine);
        record.waiters.delete(onActivity);
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      const onLine = (line: string): void => {
        if (line.includes(until)) seen = true;
      };
      // -> ADR-0002 -- §6: lines reach the tap first, so one check covers both
      const onActivity = (): void => {
        if (!seen && seenInPartial()) seen = true;
        if (seen || record.status === "exited") finish();
      };
      const timer = setTimeout(finish, waitMs);
      record.taps.add(onLine);
      record.waiters.add(onActivity);
      signal?.addEventListener("abort", finish, { once: true });
    });
  }
  if (!seen) return record.status === "exited" ? "exited" : "waited";
  if (record.status !== "exited" && signal?.aborted !== true) {
    await waitForSettle(record, QUIET_SETTLE_MS, record.nextSeq, pendingPartialOf(record), signal);
  }
  return "seen";
}

export type JobWatchEnd =
  | { readonly kind: "exited"; readonly exit: string }
  | { readonly kind: "seen"; readonly line: string }
  | { readonly kind: "gone" };

// -> ADR-0002 -- §6: `onEnd` may be called before this returns
/** Calls `onEnd` once; returns a cancel, which does nothing after the end. */
export function watchJob(table: JobTable, handle: string, until: string | undefined, onEnd: (end: JobWatchEnd) => void): () => void {
  const record = table.entries.get(normalizeHandle(handle));
  if (record === undefined || record.pending) {
    onEnd({ kind: "gone" });
    return () => {};
  }
  const text = until === undefined || until.trim() === "" || untilIsExit(until) ? undefined : until;
  let ended = false;
  const cancel = (): void => {
    ended = true;
    record.taps.delete(onLine);
    record.waiters.delete(onActivity);
  };
  const end = (result: JobWatchEnd): void => {
    if (ended) return;
    cancel();
    onEnd(result);
  };
  const unreadPartial = (): string | undefined => {
    const partial = pendingPartialOf(record);
    return text !== undefined && partial !== record.agentReadPartial && partial.includes(text) ? partial : undefined;
  };
  const onLine = (line: string): void => {
    // -> pushLine -- appends the line before it calls the taps
    if (text === undefined || record.lines[record.lines.length - 1]?.kind === "stdin") return;
    if (line.includes(text)) end({ kind: "seen", line });
  };
  // -> ADR-0002 -- §6: a line with the text wins over the exit after it
  const onActivity = (): void => {
    const partial = unreadPartial();
    if (partial !== undefined) end({ kind: "seen", line: partial });
    else if (record.status === "exited") end({ kind: "exited", exit: formatExit(record.exitCode, record.exitSignal) });
  };
  if (text !== undefined) {
    const unread = retained(record).find((line) => line.seq > record.agentReadSeq && line.kind !== "stdin" && formatLine(line).includes(text));
    if (unread !== undefined) end({ kind: "seen", line: formatLine(unread) });
  }
  onActivity();
  if (ended) return () => {};
  record.taps.add(onLine);
  record.waiters.add(onActivity);
  return cancel;
}

export interface BashCallResult extends JobActionResult {
  /** Only when the call named `until`. */
  readonly until?: UntilEnd;
  /** Still in the table as `handle`; false only when a new command exited within its wait. */
  readonly kept: boolean;
  // -> ADR-0002 -- §7: it may be waiting for input
  readonly silent: false | "since start" | "since input";
  // -> ADR-0002 -- §2: a command that exited is put back as an exited job
  /** Undoes this call's read, for a result the agent never receives. */
  readonly unread: () => void;
}

// -> ADR-0002 -- §7: still running after its wait, it is a job and is not killed
export async function runCommand(
  table: JobTable,
  options: { command: string; waitMs: number; until?: string; scratchDir?: string; abortSignal?: AbortSignal; onLine?: (line: string) => void },
): Promise<BashCallResult> {
  if (options.command.trim().length === 0) {
    throw new Error("Command must not be empty.");
  }
  const record = spawnRecord(table, options.command, { pending: true, ...(options.scratchDir === undefined ? {} : { scratchDir: options.scratchDir }) });
  if (options.onLine !== undefined) record.taps.add(options.onLine);
  let until: UntilEnd | undefined;
  try {
    if (options.until === undefined) await waitForExit(record, options.waitMs, options.abortSignal);
    else until = await waitUntil(record, options.waitMs, options.until, false, options.abortSignal);
  } finally {
    if (options.onLine !== undefined) record.taps.delete(options.onLine);
  }
  const partial = pendingPartialOf(record);
  if (partial.length > 0) options.onLine?.(partial);
  const read = readForAgent(record);
  const kept = record.status === "running";
  const removed = !kept && table.entries.get(record.handle) === record;
  if (removed) table.entries.delete(record.handle);
  record.pending = false;
  if (kept) notify(table);
  const unread = (): void => {
    read.unread();
    if (removed && !table.entries.has(record.handle)) table.entries.set(record.handle, record);
    notify(table);
  };
  return { ...resultOf(record, !kept, read.output, read.omittedLines), kept, unread, silent: kept && record.outputChunks === 0 ? "since start" : false, ...(until === undefined ? {} : { until }) };
}

const INTERRUPT_STEPS = ["SIGINT", "SIGTERM", "SIGKILL"] as const;

// -> ADR-0002 -- §7: `^C`, `^D`, an empty command and an exited job
export async function typeIntoJob(
  table: JobTable,
  options: { handle: string; command: string; waitMs: number; until?: string; abortSignal?: AbortSignal; onLine?: (line: string) => void },
): Promise<BashCallResult & { refused?: string }> {
  const record = getRecord(table, options.handle);
  // -> ADR-0002 -- §7: what is unread now belongs to this call's output too
  if (options.onLine !== undefined) {
    for (const line of retained(record)) if (line.seq > record.agentReadSeq) options.onLine(formatLine(line));
  }
  const text = options.command;
  if (record.status === "exited") {
    const stopped = text === "^C" ? stopLeftovers(table, record) : { stopped: 0, spared: 0 };
    if (stopped.stopped > 0) pushLine(table, record, "system", `sent SIGTERM to ${programs(stopped.stopped)} left (^C); SIGKILL follows`);
    if (stopped.spared > 0) pushLine(table, record, "system", `${programs(stopped.spared)} left running: holds a terminal, or a running job uses it`);
    if (stopped.stopped > 0 && options.onLine !== undefined) {
      for (const line of retained(record)) if (line.seq > record.agentReadSeq && line.kind === "system") options.onLine(formatLine(line));
    }
    const partial = pendingPartialOf(record);
    if (partial.length > 0 && partial !== record.agentReadPartial) options.onLine?.(partial);
    const read = readForAgent(record);
    notify(table);
    const refused = text === "" || stopped.stopped > 0 ? undefined : `${record.handle} has exited (${formatExit(record.exitCode, record.exitSignal)}) and takes no more input.${jobListClause(table)}`;
    const unread = (): void => { read.unread(); notify(table); };
    return { ...resultOf(record, true, read.output, read.omittedLines), kept: true, unread, silent: false, ...(refused === undefined ? {} : { refused }) };
  }
  if (text !== "" && text !== "^C" && text !== "^D" && (record.child.stdin.destroyed || !record.child.stdin.writable)) {
    throw new Error(`${record.handle}'s stdin is closed (^D was sent); it takes no more input. An empty command reads its output; ^C interrupts it.`);
  }
  const typed = text !== "";
  const readFrom = record.agentReadSeq + 1;
  const readPartial = record.agentReadPartial;
  const priorUnread = record.nextSeq - 1 > record.agentReadSeq;
  const chunksBefore = record.outputChunks;
  if (text === "^C") {
    const step = record.interruptStep >= 0 ? Math.min(record.interruptStep + 1, INTERRUPT_STEPS.length - 1) : 0;
    const signal = INTERRUPT_STEPS[step] ?? "SIGINT";
    record.interruptStep = step;
    signalJob(record, signal);
    pushLine(table, record, "system", `sent ${signal} (^C)`);
  } else if (text === "^D") {
    record.interruptStep = -1;
    record.child.stdin.end();
    pushLine(table, record, "system", "stdin closed (^D)");
  } else if (typed) {
    record.interruptStep = -1;
    const echoed = text.replace(/\r\n/g, "\n").replace(/\n$/, "");
    for (const line of echoed.split("\n")) pushLine(table, record, "stdin", line);
    record.child.stdin.write(text.endsWith("\n") ? text : `${text}\n`);
  }
  // -> ADR-0002 -- §2: after unread lines the order matters, so it stays
  if (typed && !priorUnread) record.agentReadSeq = record.nextSeq - 1;
  notify(table, "output");

  // -> ADR-0002 -- §7: the text may already be in what is unread
  const unreadHasUntil = options.until !== undefined && !typed && !untilIsExit(options.until)
    && retained(record).some((line) => line.seq >= readFrom && line.kind !== "stdin" && formatLine(line).includes(options.until as string));
  if (options.onLine !== undefined) record.taps.add(options.onLine);
  let settled: boolean;
  let until: UntilEnd | undefined;
  try {
    if (options.until !== undefined) {
      until = await waitUntil(record, options.waitMs, options.until, unreadHasUntil, options.abortSignal);
      settled = until !== "waited";
    } else {
      settled = typed
        ? await waitForSettle(record, options.waitMs, record.nextSeq, pendingPartialOf(record), options.abortSignal)
        : await waitForSettle(record, options.waitMs, readFrom, readPartial, options.abortSignal);
    }
  } finally {
    if (options.onLine !== undefined) record.taps.delete(options.onLine);
  }
  const partial = pendingPartialOf(record);
  if (partial.length > 0) options.onLine?.(partial);
  const read = readForAgent(record);
  notify(table);
  const unread = (): void => { read.unread(); notify(table); };
  const line = typed && text !== "^C" && text !== "^D";
  const silent = !line || record.status !== "running" || record.outputChunks !== chunksBefore ? false
    : chunksBefore === 0 ? "since start" : "since input";
  return { ...resultOf(record, settled, read.output, read.omittedLines), kept: true, unread, silent, ...(until === undefined ? {} : { until }) };
}

export async function sendJob(
  table: JobTable,
  options: {
    handle: string;
    input?: string;
    raw?: boolean;
    signal?: "SIGINT" | "SIGTERM";
    waitMs?: number;
    abortSignal?: AbortSignal;
    // -> ADR-0002 -- §2: what the person types stays unread for the agent
    source?: "agent" | "user";
  },
): Promise<JobActionResult> {
  const record = getRecord(table, options.handle);
  if (record.status !== "running") {
    throw new Error(`${record.handle} has already exited (${formatExit(record.exitCode, record.exitSignal)}).`);
  }
  const source = options.source ?? "agent";
  const initialPartial = pendingPartialOf(record);

  if (options.signal !== undefined) {
    signalJob(record, options.signal);
    pushLine(table, record, "system", `sent ${options.signal}`);
    if (source === "agent") record.agentReadSeq = record.nextSeq - 1;
  }

  if (options.input !== undefined) {
    const payload = options.raw === true ? options.input : options.input.endsWith("\n") ? options.input : `${options.input}\n`;
    const echoed = options.input.replace(/\r\n/g, "\n").replace(/\n$/, "");
    for (const line of echoed.split("\n")) {
      pushLine(table, record, "stdin", line);
    }
    if (source === "agent") {
    }
    if (!record.child.stdin.destroyed && record.child.stdin.writable) {
      record.child.stdin.write(payload);
    }
  }

  const seqAfterSend = record.nextSeq;
  const stdinSeqStart = source === "agent" && options.input !== undefined ? seqAfterSend : undefined;
  if (source === "agent" && stdinSeqStart !== undefined) {
    const priorUnread = record.lines.some((line) => line.seq > record.agentReadSeq && line.kind !== "stdin");
    if (!priorUnread) {
      record.agentReadSeq = seqAfterSend - 1;
    }
  }

  notify(table);

  const waitMs = options.waitMs ?? (source === "user" ? 0 : DEFAULT_WAIT_MS);
  const settled = await waitForSettle(record, waitMs, seqAfterSend, initialPartial, options.abortSignal);
  const { output, omittedLines } = source === "agent" ? readAgentDelta(record) : { output: "", omittedLines: 0 };
  notify(table);

  return {
    handle: record.handle,
    label: record.label,
    status: record.status,
    exitCode: record.exitCode,
    exitSignal: record.exitSignal,
    settled,
    output,
    omittedLines,
  };
}

export async function stopJob(table: JobTable, handle: string): Promise<JobActionResult> {
  return stopRecord(table, getRecord(table, handle));
}

async function stopRecord(table: JobTable, record: JobRecord): Promise<JobActionResult> {
  if (record.status === "running") {
    signalJob(record, "SIGTERM");
    await new Promise<void>((resolve) => {
      if (record.status === "exited") {
        resolve();
        return;
      }
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        // -> ADR-0002 -- §5: what left the group still gets SIGKILL
        if (mayHaveLeftovers(record)) killTimer.unref();
        else clearTimeout(killTimer);
        clearTimeout(hardTimer);
        record.waiters.delete(onWake);
        resolve();
      };
      const onWake = (): void => {
        if (record.status === "exited") finish();
      };
      record.waiters.add(onWake);
      const killTimer = setTimeout(() => {
        if (record.status === "running") signalJob(record, "SIGKILL");
        else stopLeftovers(table, record, { escapedOnly: true, signal: "SIGKILL" });
      }, STOP_GRACE_MS);
      const hardTimer = setTimeout(finish, STOP_GRACE_MS * 2);
    });
  } else {
    const { spared } = stopLeftovers(table, record);
    if (spared > 0) pushLine(table, record, "system", `${programs(spared)} left running: holds a terminal, or a running job uses it`);
  }
  const { output, omittedLines } = readAgentDelta(record);
  table.entries.delete(record.handle);
  notify(table);
  return {
    handle: record.handle,
    label: record.label,
    status: "exited",
    exitCode: record.exitCode,
    exitSignal: record.exitSignal,
    settled: true,
    output,
    omittedLines,
  };
}

export function hasJob(table: JobTable, handle: string): boolean {
  const record = table.entries.get(normalizeHandle(handle));
  return record !== undefined && !record.pending;
}

// -> ADR-0002 -- §9: spares unread output once, and leftovers always
/** Returns the handles it removed. */
export function sweepExitedJobs(table: JobTable, keep: Iterable<string> = []): string[] {
  const kept = new Set([...keep].map(normalizeHandle));
  const removed: string[] = [];
  const candidates = [...table.entries.values()].filter((record) => record.status === "exited" && !record.pending && !kept.has(record.handle));
  const scan = candidates.some(mayHaveLeftovers) ? scanProcesses() : undefined;
  const guard = scan === undefined ? undefined : runningGuard(table, scan);
  let changed = false;
  for (const record of candidates) {
    if (scan !== undefined && mayHaveLeftovers(record)) {
      const count = leftoversOf(table, record, scan, guard).programs;
      if (count !== record.leftovers) changed = true;
      record.leftovers = count;
      if (count > 0) continue;
    }
    if (!record.spared && unreadCountOf(record) > 0) {
      record.spared = true;
      continue;
    }
    table.entries.delete(record.handle);
    removed.push(record.handle);
  }
  if (removed.length > 0 || changed) notify(table);
  return removed;
}

// -> ADR-0002 -- §4: a command whose call still waits is stopped too
export async function stopAllJobs(table: JobTable): Promise<void> {
  table.ended = true;
  activeTables.delete(table);
  await Promise.all([...table.entries.values()].map((record) => stopRecord(table, record).catch(() => undefined)));
}

// -> ADR-0002 -- §9: a write made by a command is not seen here
export function noteFileEdit(table: JobTable, path: string): void {
  if (table.entries.size === 0) return;
  for (const record of table.entries.values()) record.editedSince = path;
  notify(table);
}

// -> ADR-0002 -- §1: never the lines a job printed
export function summarizeJobs(table: JobTable): JobSummary[] {
  const now = table.now();
  const out: JobSummary[] = [];
  for (const record of table.entries.values()) {
    if (record.pending) continue;
    const unreadLines = unreadCountOf(record);
    const quietMs = Math.max(0, now - record.lastOutputAt);
    out.push({
      handle: record.handle,
      label: record.label,
      status: record.status,
      exitCode: record.exitCode,
      exitSignal: record.exitSignal,
      unreadLines,
      quietMs,
      active: record.status === "running" && unreadLines > 0 && quietMs < 500,
      runningMs: record.status === "running" ? Math.max(0, now - record.startedAt) : 0,
      leftovers: record.status === "exited" ? record.leftovers : 0,
      ...(record.editedSince === undefined ? {} : { editedSince: record.editedSince }),
    });
  }
  return out;
}

export function snapshotJobs(table: JobTable): JobSnapshot[] {
  const out: JobSnapshot[] = [];
  for (const record of table.entries.values()) {
    if (record.pending) continue;
    out.push({
      handle: record.handle,
      label: record.label,
      command: record.command,
      pid: record.child.pid,
      status: record.status,
      exitCode: record.exitCode,
      exitSignal: record.exitSignal,
      startedAt: record.startedAt,
      exitedAt: record.exitedAt,
      unreadLines: unreadCountOf(record),
      lines: [...retained(record)],
      pendingPartial: pendingPartialOf(record),
      leftovers: record.status === "exited" ? record.leftovers : 0,
    });
  }
  return out;
}

export function formatExit(code: number | null, signal: NodeJS.Signals | null): string {
  if (signal !== null) return `signal ${signal}`;
  return code === null ? "?" : String(code);
}
