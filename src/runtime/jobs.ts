/**
 * Persistent piped processes (`J` handles, the `bash` tool, `jobs` view).
 *
 * Every `bash` command is spawned here. One that exits within its wait leaves
 * the table at once; one still running becomes the job its handle names.
 *
 * Ephemeral runtime state (§2, §3.1): lives in host RAM for the Carto host's
 * lifetime, survives context collapse (§4), and is torn down cleanly on host
 * exit. Never stored in `.brain/`, and never dumps scrollback into
 * `<carto-state>` (§5.3).
 *
 * Procedural (§11): one explicit `JobTable` value; behaviour is functions over it.
 */
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { closeGroup, inGroup, jobGroups, type JobGroups } from "./job-group.js";
import { ensureScratchForCommand } from "./paths.js";
import {
  JOB_TAG_VAR, canReadTags, createProcessTree, holdsTerminal, newJobTag, processesOf, scanProcesses, signalProcesses, signalTagged, withAncestors,
  type ProcessScan, type ProcessTree,
} from "./process-tree.js";

export const DEFAULT_WAIT_MS = 1_000;
export const QUIET_SETTLE_MS = 150;
/** Lines each job keeps; older ones are dropped. */
export const MAX_JOB_LINES = 2_000;
/** How far past `MAX_JOB_LINES` the buffer grows before it is trimmed back. */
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
  /** How long a running job has run, by the table's clock; 0 for an exited one. */
  readonly runningMs: number;
  /** Programs an exited job left running, at the last count (`leftoversOf`); 0 for a running one. */
  readonly leftovers: number;
  /** The file the agent last edited or created after this job started (`noteFileEdit`); absent when none. */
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
  /** Programs an exited job left running, at the last count. */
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
  /** Highest committed `seq` already returned to the agent. */
  agentReadSeq: number;
  /** Last trailing partial text already returned to the agent (avoids repeating an unchanged prompt). */
  agentReadPartial: string;
  /** A collapse already spared this exited job because its output was unread; the next one removes it (§5.3). */
  spared: boolean;
  readonly waiters: Set<() => void>;
  /** Called with each committed line, formatted as the agent reads it (a `bash` call's spill and live output). */
  readonly taps: Set<(line: string) => void>;
  /**
   * The step of the agent's last `^C` (0 SIGINT, 1 SIGTERM, 2 SIGKILL) while
   * its `^C`s come one after another; -1 once it types a line or `^D`.
   */
  interruptStep: number;
  /**
   * A command still inside the `bash` call that started it: not a job yet. It
   * is in no summary, no snapshot and no job list, and the agent cannot name it.
   */
  pending: boolean;
  /** Output arrived that listeners have not been told about as a change (the unread dot). */
  unreadFlag: boolean;
  /** Output chunks (stdout or stderr) seen since the process started. */
  outputChunks: number;
  /** The job's process tree, as far as signalling it has seen; undefined when the spawn gave no pid. */
  readonly tree: ProcessTree | undefined;
  /**
   * Programs the exited job left running, at the last count: a collapse
   * sweep, the jobs view opening, or stopping them. Not counted on a timer.
   */
  leftovers: number;
  /**
   * The file the agent last edited or created after this job started: what the
   * job runs, and what it has printed, may be older than that file (§5.3).
   */
  editedSince: string | undefined;
  /** The agent did something else after this job started (`noteOtherWork`): a wait on it is not refused. */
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
  /** Aborted when the person sends a message: a long agent wait ends then (`endLongWaits`). Replaced each time. */
  longWaits: AbortController;
  /** Handles of the jobs a wait was already refused for (`refuseJobWaitOnce`): the next wait on one is made. */
  readonly waitsRefused: Set<string>;
  /** Carto is closing (`stopAllJobs`, or a signal that ends it): no command starts any more. */
  ended: boolean;
  /** Closes the session these jobs belong to. Called when a signal ends Carto, before its commands are stopped. */
  closeSession?: () => void;
}

/**
 * What a listener is told: `"output"` is only more output for a job it can
 * already see (or any activity of a pending command); `"change"` is a job
 * appearing, exiting, leaving, or its unread state turning on or off.
 */
export type JobsChange = "output" | "change";

const activeTables = new Set<JobTable>();
let exitHookRegistered = false;

/** How long a job has, after SIGTERM at Carto's end, before SIGKILL. */
const END_GRACE_MS = 200;

/**
 * Jobs run in their own process groups, so nothing reaches them when Carto
 * ends: Carto ends them itself, each with its whole process tree
 * (`signalJob`), and every process still carrying a tag of this run (one a
 * removed job or a finished command left behind). SIGTERM first; what is
 * still running after `END_GRACE_MS` gets SIGKILL. `then` runs after that.
 * A stray that holds a terminal (a tmux server, an editor) is left alone.
 * With `sync`, at the `exit` event where no timer can fire, the grace is a
 * blocking wait, and only when something was signalled. Otherwise the session
 * closes first, or the agent would answer the command that was stopped here.
 */
function terminateAll(sync: boolean, then?: () => void): void {
  for (const table of activeTables) {
    table.ended = true;
    if (!sync) table.closeSession?.();
  }
  const running = [...activeTables].flatMap((table) => [...table.entries.values()].filter((record) => record.status === "running"));
  activeTables.clear();
  const signalAll = (signal: NodeJS.Signals): boolean => {
    if (running.length === 0 && !canReadTags()) return false;
    const scan = scanProcesses();
    let sent = false;
    for (const record of running) sent = signalJob(record, signal, scan) || sent;
    return signalTagged(scan, signal) > 0 || sent;
  };
  const kill = (): void => {
    signalAll("SIGKILL");
    then?.();
  };
  if (!signalAll("SIGTERM")) { then?.(); return; }
  if (sync) {
    // No event can mark a job exited now, so each gets SIGKILL after the grace.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, END_GRACE_MS);
    kill();
    return;
  }
  setTimeout(kill, END_GRACE_MS);
}

/** Signals that end Carto: a listener here would keep Carto alive, so a lone one raises the signal again. */
const ENDING_SIGNALS = ["SIGTERM", "SIGHUP", "SIGINT"] as const;

function registerExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => terminateAll(true));
  for (const signal of ENDING_SIGNALS) {
    const onSignal = (): void => {
      // Another listener (the host's own shutdown) decides what happens next.
      if (process.listenerCount(signal) > 1) { terminateAll(false); return; }
      terminateAll(false, () => {
        process.removeListener(signal, onSignal);
        process.kill(process.pid, signal);
      });
    };
    process.on(signal, onSignal);
  }
}

export interface JobTableOptions {
  root: string;
  /** Where commands get a systemd group; looked for when left out, and `null` is none. */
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

/** A job's label: its command on one line, cut to 40 characters. */
function defaultLabel(command: string): string {
  const compact = command.trim().replace(/\s+/g, " ");
  return compact.length <= 40 ? compact : `${compact.slice(0, 39)}…`;
}

function notify(table: JobTable, kind: JobsChange = "change"): void {
  for (const listener of table.listeners) {
    try {
      listener(kind);
    } catch {
      // A UI listener failing never breaks process tracking.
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
  // Trimmed in batches, so a flood of output does not shift the buffer once per line.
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

/** The lines a job keeps: its last `MAX_JOB_LINES` (the array may hold a trim batch more). */
function retained(record: JobRecord): JobLine[] {
  return record.lines.length > MAX_JOB_LINES ? record.lines.slice(-MAX_JOB_LINES) : record.lines;
}

function unreadCountOf(record: JobRecord): number {
  // Kept lines have consecutive `seq`s, so the count is arithmetic.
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

/**
 * Read what the agent has not seen, and a way to undo that read: a result
 * the agent never receives (its run was interrupted) must leave the output
 * unread. The undo does nothing once a later read moved the cursor on.
 */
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

/**
 * Signal a running job's whole process tree: its group, and every descendant
 * that left the group (its own session or group: headless Chrome, a daemon),
 * by that one's group. The tree is read before any signal, while each parent
 * still links its children. A stray (found by the job's tag, or by a parent
 * link remembered from an earlier signal: its parent has died) is skipped when
 * it, or a process under it, holds a terminal.
 */
function signalJob(record: JobRecord, signal: NodeJS.Signals, scan?: ProcessScan): boolean {
  const tree = record.tree;
  if (tree === undefined) return sendGroupSignal(record.child, signal);
  const processes = scan ?? scanProcesses();
  const { direct, strays } = processesOf(tree, processes);
  const group = sendGroupSignal(record.child, signal);
  const targets = new Set([...direct, ...[...strays].filter((pid) => !holdsTerminal(processes, pid))]);
  return signalProcesses(processes, targets, signal, new Set([tree.root])) > 0 || group;
}

/** Whether an exited job's leftovers can be looked for here: by tag (`/proc`), or by remembered parent links. */
const mayHaveLeftovers = (record: JobRecord): boolean =>
  record.status === "exited" && record.tree !== undefined && (canReadTags() || record.tree.known.size > 0);

/** Every running job's processes, and every process above one: what no leftover stop may reach. */
function runningGuard(table: JobTable, scan: ProcessScan): Set<number> {
  const pids: number[] = [];
  for (const record of table.entries.values()) {
    if (record.status !== "running" || record.tree === undefined) continue;
    const { direct, strays } = processesOf(record.tree, scan);
    pids.push(record.tree.root, ...direct, ...strays);
  }
  return withAncestors(scan, pids);
}

/** How many programs `pids` are: one per process group, so a browser with its helpers is one. */
const programCount = (scan: ProcessScan, pids: Iterable<number>): number =>
  new Set([...pids].map((pid) => scan.list.get(pid)?.pgid ?? -pid)).size;

/**
 * The processes an exited job left running (a browser a script did not
 * close, a daemon) that stopping it may stop (`targets`), how many programs
 * they are, and how many programs are left alone (`spared`): one that holds
 * a terminal (or has one under it), or that is a running job's process or
 * above one.
 */
function leftoversOf(table: JobTable, record: JobRecord, scan: ProcessScan, guard?: ReadonlySet<number>): { targets: Set<number>; programs: number; spared: number } {
  if (record.tree === undefined || record.status !== "exited") return { targets: new Set(), programs: 0, spared: 0 };
  const { direct, strays } = processesOf(record.tree, scan);
  const all = new Set([...direct, ...strays]);
  const keep = guard ?? runningGuard(table, scan);
  const targets = new Set([...all].filter((pid) => !keep.has(pid) && !holdsTerminal(scan, pid)));
  return { targets, programs: programCount(scan, targets), spared: programCount(scan, [...all].filter((pid) => !targets.has(pid))) };
}

/**
 * Stop what an exited job left running: SIGTERM now, SIGKILL after
 * `STOP_GRACE_MS` to what is still there. With `escapedOnly`, only programs
 * outside the job's own process group (a job just stopped: its group already
 * had its signals). Returns the targets now and how many were left alone.
 */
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

/** Count what each exited job left running, as the jobs view opens; tells listeners when a count changed. */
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

/**
 * Wait briefly for output to arrive and settle (quiet for `QUIET_SETTLE_MS`),
 * bounded by `waitMs`. Respects `signal` without killing the process (§9).
 * Returns `true` when the output settled or the process exited; `false` when
 * `waitMs` elapsed while still active/waiting.
 */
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

/** The jobs the table holds, with their status, as an error names them. */
function jobListClause(table: JobTable): string {
  const jobs = [...table.entries.values()].filter((record) => !record.pending)
    .map((record) => `${record.handle} (${record.status === "running" ? "running" : `exited ${formatExit(record.exitCode, record.exitSignal)}`})`);
  return jobs.length > 0 ? ` Jobs: ${jobs.join(", ")}.` : " There are no jobs.";
}

/** The error for a handle the table does not hold, listing the jobs it does hold. */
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

/** Create one explicit process table owned by the Carto host (shared across collapses). */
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

/** A new command that passes the time first. */
const ONLY_SLEEPS = /^\s*sleep\s/;

/**
 * The agent is about to call a tool: the jobs that run now are marked, so that
 * a later wait on one of them is not refused. A wait, a read of a job, a
 * message to the person and a command that sleeps are not work.
 */
export function noteOtherWork(table: JobTable, tool: string, args: unknown): void {
  if (table.entries.size === 0 || tool === "sleep" || tool === "chat") return;
  if (tool === "bash") {
    const { job, command } = (args ?? {}) as { job?: unknown; command?: unknown };
    if (typeof job === "string" && job.trim() !== "") return;
    if (typeof command !== "string" || ONLY_SLEEPS.test(command)) return;
  }
  for (const record of table.entries.values()) if (!record.pending) record.workedSince = true;
}

/** What a pipe can end in that prints nothing until its input ends; `tail -f` and `tail -n +2` print as they read. */
const HOLDS_BACK = /(?<!\|)\|&?\s*(tail(?![^|;&\n]*\s(?:-[a-zA-Z0-9]*[fF]|--follow|(?:-n\s*|-c\s*)?\+\d))|sort|wc)\b((?:>&|[^|;&\n])*)/g;

/** A here-document; the rest of its first line is part of the command, and its body is not. */
const HERE_DOCUMENT = /(?<!<)<<-?\s*(['"]?)(\w+)\1([^\n]*)\n(?:[\s\S]*?\n)?[ \t]*\2(?=\s|$)/g;

/** A command given to a shell in quotes, which is a command all the same. */
const SHELL_COMMAND = /\b(?:ba|da|z)?sh\s+-[a-z]*c\s+(?:'([^']*)'|"((?:\\[\s\S]|[^"\\])*)")/g;

/** The parts of a command that only look like a pipe, or whose pipe does not carry its output: quoted text, `$(…)`. */
const NOT_ITS_PIPE = /'[^']*'|"(?:\\[\s\S]|[^"\\])*"|`[^`]*`|\$\((?:[^()]|\([^()]*\))*\)/g;

/** The next command after a pipe names `$?`. */
const ASKS_EXIT = /^[^\S\n]*[;\n]\s*[^;\n|&]*\$\?/;

/** A pipe that holds a command's output back: the program at its end, and what that program's exit code is taken for. */
export interface HeldOutput {
  readonly by: string;
  /** The command ends with the pipe. If not, only a part of its output is held back, and that part may be over. */
  readonly ends: boolean;
  /** `command`: the command's exit code is that program's. `$?`: the command asks for `$?` after the pipe. */
  readonly exit?: "command" | "$?";
}

/** The command without the parts that only look like a pipe, or whose pipe does not carry its output. */
const withoutQuoted = (command: string): string => command
  .replace(HERE_DOCUMENT, "$3")
  .replace(SHELL_COMMAND, (_all, single?: string, double?: string) => single ?? double ?? "")
  .replace(NOT_ITS_PIPE, (part) => part.startsWith("\"") && part.includes("$?") ? " $? " : " _ ");

/** A pipe into `head`, with its arguments; one whose output goes on into another pipe is not matched. */
const INTO_HEAD = /(?<!\|)\|&?\s*(?:\/\S*\/)?head\b((?:>&|[^|;&\n)])*)(?!\|(?!\|)|[^|;&\n)])/g;

/** Programs that only look something up or pass text on: whoever cuts their output with `head` wanted a few lines of it. */
const LOOKS_UP = new Set([
  "rg", "grep", "egrep", "fgrep", "ls", "sed", "cat", "bat", "zcat", "find", "fd", "git", "awk", "head", "tail", "sort", "uniq", "cut", "tr", "column", "nl", "tree",
  "echo", "printf", "ps", "pgrep", "wc", "jq", "diff", "du", "df", "file", "stat", "which", "strings", "curl", "journalctl", "tee", "xxd",
]);

/** Words before the program itself: a shell word, a wrapper, its options and its time. */
const BEFORE_PROGRAM = /^(?:\w+=.*|do|then|else|!|time|nice|sudo|command|env|timeout|stdbuf|xargs|-.*|\d+[smh]?)$/;

/** Whether the pipeline this text ends in runs something other than a look-up, in any of its parts. */
const runsSomething = (before: string): boolean => {
  const pipeline = before.split(/;|\n|&&|\|\||\(|\{(?=\s)|(?<![>|])&(?!>)/).at(-1) ?? "";
  return pipeline.split(/\|&?/).some((part) => {
    // ` _ ` stands for quoted text: a value after `NAME=`, else the path of a program.
    const program = part.replace(/\w+= _ /g, "").trim().split(/\s+/).find((word) => !BEFORE_PROGRAM.test(word)) ?? "";
    return program !== "" && !LOOKS_UP.has(program.slice(program.lastIndexOf("/") + 1));
  });
};

/**
 * The fewest lines a `head` in this command lets through, when the output is
 * long enough for that `head` to have cut it; undefined when none can have.
 * What was cut is gone without a trace: ten lines of passed tests read as a
 * suite that passed. A pipeline of only searches and listings is not counted:
 * that is most of them, and a note on each would not be read.
 */
export function mayBeCutByHead(command: string, lines: number): number | undefined {
  // A pipeline written over several lines is one pipeline.
  const text = withoutQuoted(command.replace(/\\\n/g, " ")).replace(/(\|&?)[ \t]*\n/g, "$1 ");
  const limits = [...text.matchAll(INTO_HEAD)].flatMap((pipe): number[] => {
    // A result that goes to a file is not in the output.
    if (!runsSomething(text.slice(0, pipe.index)) || /(?<!2)>(?!&)/.test(pipe[1]!)) return [];
    const args = pipe[1]!.replace(/\s#.*$/, "").replace(/2>\s*(?:&1|\/dev\/null)|\s-q(?=\s|$)/g, "").trim();
    // Only a plain number of lines can be compared: not bytes, all but the last lines, or a variable.
    const count = /^(?:-n\s*|--lines[=\s]\s*|-)(\d+)$/.exec(args);
    return args === "" ? [10] : count === null ? [] : [Number(count[1])];
  }).filter((limit) => limit > 0 && limit <= lines);
  return limits.length === 0 ? undefined : Math.min(...limits);
}

/** Whether this command's output, or a part of it, goes through a program that holds it back. Read from the text. */
export function holdsOutputBack(command: string): HeldOutput | undefined {
  const text = withoutQuoted(command);
  const pipes = [...text.matchAll(HOLDS_BACK)].map((pipe) => ({ by: pipe[1]!, args: pipe[2]!, rest: text.slice(pipe.index + pipe[0].length) }))
    // Its result goes to a file and the command goes on: what follows is not held back.
    .filter((pipe) => pipe.rest.trim() === "" || !/(?<!2)>(?!&)/.test(pipe.args));
  const first = pipes[0];
  const last = pipes.at(-1);
  if (first === undefined || last === undefined) return undefined;
  const ends = last.rest.trim() === "";
  const exit = /\bpipefail\b/.test(command) ? undefined : ends ? "command" : ASKS_EXIT.test(last.rest) ? "$?" : undefined;
  return { by: ends ? last.by : first.by, ends, ...(exit === undefined ? {} : { exit }) };
}

/** The command a job was started with, and whether it printed anything since; undefined when no job has the handle. */
export function jobStart(table: JobTable, handle: string): { command: string; printed: boolean } | undefined {
  const record = table.entries.get(normalizeHandle(handle));
  return record === undefined ? undefined : { command: record.command, printed: record.outputChunks > 0 };
}

/**
 * Whether a wait on this running job is refused: true the first time for each
 * job, false ever after, so the agent that has nothing else to do waits at its
 * second call and a refusal cannot loop (SPEC §7, §10). Never when the agent
 * did other work since the job started: that is all the refusal asks for.
 * `bash` and `sleep` share the one refusal for a job.
 */
export function refuseJobWaitOnce(table: JobTable, handle: string): boolean {
  const normalized = normalizeHandle(handle);
  if (table.waitsRefused.has(normalized) || table.entries.get(normalized)?.workedSince === true) return false;
  table.waitsRefused.add(normalized);
  return true;
}

/** What `bash` and `sleep` answer when a wait on a running job is refused; `again` is how to wait all the same. */
export const jobWaitRefusal = (handle: string, not: "Not waiting" | "Not resting", again: string): string =>
  `${not}: ${handle} keeps running without you, and the state names it when it exits. First do work that does not need its result. Do not read ${handle} again and again, and do not start a command to pass the time. If nothing else can go on until ${handle} ends, ${again}.`;

/**
 * The person sent a message: every agent `bash` call that asked for a long
 * wait returns now, so the message is not held back for minutes. No process
 * is touched; each stays a job.
 */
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

/** A command that ran shorter than this is not asked about: nothing fills a machine's memory so fast. */
const OOM_ASK_MS = 1_000;

/** What the agent and the person read when the system ended a command for its memory. The exit code may be 0, behind a pipe. */
export const OUT_OF_MEMORY = "out of memory: the system ended this command, because a program in it used up the memory. Do not run it again as it is: find what fills the memory first, or run it with a memory limit";

/** Spawn `command` in the project root as the next `J` and put it in the table. */
function spawnRecord(table: JobTable, command: string, options: { label?: string; scratchDir?: string; pending?: boolean }): JobRecord {
  if (table.ended) throw new Error("Carto is closing: this command was not run.");
  const handle = `J${table.nextNumber}`;
  table.nextNumber += 1;
  const label = options.label?.trim() ? options.label.trim() : defaultLabel(command);
  const startedAt = table.now();
  const scratchDir = options.scratchDir ?? table.scratchDir;
  const ensured = scratchDir === undefined ? null : ensureScratchForCommand(scratchDir);
  // Every process the job starts inherits the tag, so it is found after its parent is gone.
  const tag = newJobTag();
  const groups = table.groups === undefined ? jobGroups() : table.groups ?? undefined;
  const unit = groups === undefined ? undefined : `carto-${tag}.scope`;
  const group = groups === undefined || unit === undefined ? undefined : join(groups.folder, unit);
  const [program, args] = unit === undefined ? [command, []] : inGroup(unit, command);
  const child = spawn(program, args, {
    cwd: table.root,
    shell: unit === undefined,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, [JOB_TAG_VAR]: tag, ...(ensured === null ? {} : { TMPDIR: ensured, TMP: ensured, TEMP: ensured }) },
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  // Prevent unhandled EPIPE errors if the child closes stdin early.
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
  activeTables.add(table);
  registerExitHook();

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
    // Only for a command that ran for a while (one that fills the memory needs that long) or was stopped: most do not wait for this.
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

/** The person starts a command from the jobs view: it is a job from the start. */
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

/** Resolves when the process exits, `waitMs` passes, or `signal` aborts; never kills it. */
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

/** What ended a wait that named `until`: the text was seen, the process exited first, or the wait passed. */
export type UntilEnd = "seen" | "exited" | "waited";

/** `until: "exit"` asks for the end of the process, not for a text. */
const untilIsExit = (until: string): boolean => until.trim().toLowerCase() === "exit";

/**
 * Wait for `until`: a text on one line of the output from now on (a line not
 * yet ended counts too), or, for the word `exit`, the end of the process.
 * Bounded by `waitMs` and `signal`; never kills the process. After the text
 * is seen, the wait goes on for one quiet moment, so the rest of a burst is
 * in the same result.
 */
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
      // Lines reach the tap before the waiters wake, so one check covers both.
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

/** What ended a watch on a job: it exited, a line of its output held the text, or the table has no such job. */
export type JobWatchEnd =
  | { readonly kind: "exited"; readonly exit: string }
  | { readonly kind: "seen"; readonly line: string }
  | { readonly kind: "gone" };

/**
 * Tell `onEnd` once when the job exits, or, with `until`, when one line of its
 * output contains that exact text (`until` absent, empty or `exit`: only the
 * exit). Not a wait: it has no timer and returns at once, with a cancel that
 * removes the watch (after the end it does nothing).
 *
 * `onEnd` is called before `watchJob` returns when the end is already true:
 * the handle names no job (`gone`), the output the agent has not read holds
 * the text, or the job has exited. A line the agent has read does not count;
 * a line the agent or the person typed never does. A line with the text wins
 * over the exit that follows it. The watch reads nothing: the agent's unread
 * output stays unread.
 */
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
    // `pushLine` appends the line before it calls the taps, so the last line is this one.
    if (text === undefined || record.lines[record.lines.length - 1]?.kind === "stdin") return;
    if (line.includes(text)) end({ kind: "seen", line });
  };
  // Lines reach the tap before the waiters wake, so a line with the text has ended the watch before its exit is looked at.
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

/** What one agent `bash` call returns: the new output, and whether the process is (still) a job. */
export interface BashCallResult extends JobActionResult {
  /** How the wait ended, when the call named `until`. */
  readonly until?: UntilEnd;
  /** The process stays in the table as `handle`. False when it exited within the wait. */
  readonly kept: boolean;
  /**
   * Still running and silent: a new command printed nothing since it started,
   * or a job printed nothing since the line the agent typed. It may be waiting
   * for input, which stays open.
   */
  readonly silent: false | "since start" | "since input";
  /**
   * Undo this call's read, for a result the agent never receives: the output
   * is unread again, and a command that exited within its wait is put back as
   * an exited job, so the agent learns it ran (§5.3).
   */
  readonly unread: () => void;
}

/**
 * The agent's new command (`bash` without `job`): spawn it, and wait until it
 * exits or `waitMs` passes. Every command has a stdin pipe. Until the call
 * ends the command is pending: no summary or job list shows it. One that
 * exited is removed from the table at once, so it leaves no job; one still
 * running becomes its `J` and is never killed. `onLine` sees every line the
 * call returns. With `until`, the call also ends when the output holds that
 * text: the process is then still running, and is a job.
 */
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

/** The signals an agent's `^C`s send, one after another: SIGINT, then SIGTERM, then SIGKILL. */
const INTERRUPT_STEPS = ["SIGINT", "SIGTERM", "SIGKILL"] as const;

/**
 * The agent types into a job (`bash` with `job`). `command` is written to its
 * stdin as one line; an empty one writes nothing and only waits for new
 * output. Exactly `^C` interrupts the process group: a `^C` that follows the
 * agent's last `^C` (no line or `^D` between) escalates, SIGINT, then SIGTERM,
 * then SIGKILL. Exactly `^D` closes stdin. Returns once new output settles
 * (quiet for `QUIET_SETTLE_MS`), the process exits, or `waitMs` passes; never
 * kills on its own. With `until`, quiet output does not end the call: it ends
 * when the output it returns holds that text (for `exit`, when the process
 * ends), or at `waitMs`.
 *
 * An exited job takes no input: an empty command returns its unread output
 * and its exit; any other command is `refused`, with the same output.
 */
export async function typeIntoJob(
  table: JobTable,
  options: { handle: string; command: string; waitMs: number; until?: string; abortSignal?: AbortSignal; onLine?: (line: string) => void },
): Promise<BashCallResult & { refused?: string }> {
  const record = getRecord(table, options.handle);
  // What is unread now belongs to this call's output too.
  if (options.onLine !== undefined) {
    for (const line of retained(record)) if (line.seq > record.agentReadSeq) options.onLine(formatLine(line));
  }
  const text = options.command;
  if (record.status === "exited") {
    // `^C` to an exited job stops what it left running, if anything.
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
  // Anything unread before this input, the person's typing included, stays in this call's output.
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
  // The agent does not need its own input parroted back, unless something it
  // has not read came before it: then the order matters, and it stays.
  if (typed && !priorUnread) record.agentReadSeq = record.nextSeq - 1;
  notify(table, "output");

  // An empty command returns what is unread, so `until` may already be in it; typed input waits for what follows it.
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
      // Typed input waits for its answer; an empty command waits for anything unread.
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
    // A job that never printed anything is silent since it started, not only since this line.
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
    /** `"agent"` advances the agent cursor past its own echoed input; `"user"` leaves it unread for the agent. */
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
      // Agent does not need its own echoed input parroted back; any prior
      // unread output before this call stays visible only if read first, or
      // include prior unread lines before advancing? Keep prior unread lines!
      // Actually record the seq of the stdin lines we just wrote below.
    }
    if (!record.child.stdin.destroyed && record.child.stdin.writable) {
      record.child.stdin.write(payload);
    }
  }

  // Remember seq right after writing our input so waitForSettle detects new output.
  const seqAfterSend = record.nextSeq;
  const stdinSeqStart = source === "agent" && options.input !== undefined ? seqAfterSend : undefined;
  if (source === "agent" && stdinSeqStart !== undefined) {
    // Only skip the stdin line(s) we just echoed if there was nothing unread before them.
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
        // Exited within the grace: its group gets no SIGKILL, but what left the group still does.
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
    // Stopping an exited job stops what it left running.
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

/** Whether `handle` names a job in the table, running or exited. */
export function hasJob(table: JobTable, handle: string): boolean {
  const record = table.entries.get(normalizeHandle(handle));
  return record !== undefined && !record.pending;
}

/**
 * The collapse's job sweep (§5.3): remove every exited job, with its buffered
 * output, as `stop` removes one. Running jobs stay. A handle in `keep` is
 * exempt from this one sweep. An exited job whose output the agent has not
 * read (the person viewing it does not count) is spared once: the next
 * collapse removes it, read or not. An exited job that left programs running
 * (`leftoversOf`) is not removed: it stays, with their count, until they end
 * or it is stopped. Nothing is signalled. Returns the removed handles.
 */
export function sweepExitedJobs(table: JobTable, keep: Iterable<string> = []): string[] {
  const kept = new Set([...keep].map(normalizeHandle));
  const removed: string[] = [];
  const candidates = [...table.entries.values()].filter((record) => record.status === "exited" && !record.pending && !kept.has(record.handle));
  // One count of what each left running; a job that left programs stays, and shows them.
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

/**
 * Tear down every job owned by the host (called on Carto shutdown, never on
 * collapse), also a command whose call still waits for it: the session cannot
 * close before that call ends. The table starts nothing after this.
 */
export async function stopAllJobs(table: JobTable): Promise<void> {
  table.ended = true;
  activeTables.delete(table);
  await Promise.all([...table.entries.values()].map((record) => stopRecord(table, record).catch(() => undefined)));
}

/**
 * The agent changed `path` with `edit` or `create`: every job in the table
 * started before that, so each is marked with it (§5.3). A job started later
 * has no mark. A write made by a command is not seen here.
 */
export function noteFileEdit(table: JobTable, path: string): void {
  if (table.entries.size === 0) return;
  for (const record of table.entries.values()) record.editedSince = path;
  notify(table);
}

/** Compact per-job summary for `<carto-state>` (§5.3): never carries scrollback buffers. */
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

/** Full read-only snapshots for the TUI `jobs` view. */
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
