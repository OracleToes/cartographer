/**
 * A job's whole process tree, for signalling (§5.3 jobs).
 *
 * A job runs in its own process group, but a descendant can leave that group
 * (`setsid`, `setpgid`: headless Chrome, a daemonizing server). Signalling the
 * job group alone misses it, and it outlives `^C` and Carto's end. Here the
 * job's descendants are found from the system's process list, and each one's
 * group is signalled too.
 *
 * The list comes from `/proc` (Linux, Android/Termux), read synchronously, or
 * else from a bounded `ps` call (macOS, the BSDs). On Windows, or when neither
 * works, the list is empty and only the job group is signalled. Nothing here
 * throws: a process that vanishes between the list and the signal is normal.
 *
 * Every process is named by its pid and its start time, so a pid the system
 * reused for another program is never signalled.
 *
 * Each job is also tagged: it is spawned with `CARTO_JOB=<tag>` in its
 * environment, and every descendant inherits it, one reparented to PID 1
 * (Chrome left by a script that exited, a double-forked daemon) included. On
 * Linux and Android a scan of `/proc/<pid>/environ` (the person's own
 * processes only) finds them. Elsewhere there is no such scan and only the
 * parent links are followed.
 *
 * A process found only by its tag or by an old parent link (a stray: not in
 * the running job's live tree) is never signalled when it, or a process under
 * it, has a controlling terminal (`holdsTerminal`): a tmux or screen server,
 * an editor, a shell someone uses.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";

import { groupMembers } from "./job-group.js";

export interface ProcessEntry {
  readonly ppid: number;
  readonly pgid: number;
  /** The start time as the system gives it: compared, never interpreted. */
  readonly start: string;
  /** The controlling terminal (`tty_nr`); 0 for none, and always 0 from `ps`. */
  readonly tty: number;
}

/** Every process the system shows: pid to entry. Empty when it cannot be read. */
export type ProcessList = ReadonlyMap<number, ProcessEntry>;

/** How long the `ps` fallback may run, the blocking `exit` hook included. */
const PS_TIMEOUT_MS = 500;

/** One `/proc/<pid>/stat` line: the fields after the command name, which may hold spaces and parentheses. */
function parseStat(text: string): ProcessEntry | undefined {
  const close = text.lastIndexOf(")");
  if (close < 0) return undefined;
  // After ")": state(3) ppid(4) pgrp(5) session(6) tty_nr(7) ... starttime(22), so field n is at n - 3.
  const fields = text.slice(close + 2).split(" ");
  const ppid = Number(fields[1]);
  const pgid = Number(fields[2]);
  const tty = Number(fields[4]);
  const start = fields[19];
  if (!Number.isInteger(ppid) || !Number.isInteger(pgid) || start === undefined) return undefined;
  return { ppid, pgid, start, tty: Number.isInteger(tty) ? tty : 0 };
}

function hasProc(): boolean {
  try {
    readFileSync("/proc/self/stat", "utf8");
    return true;
  } catch {
    return false;
  }
}

let procAvailable: boolean | undefined;

function listFromProc(): Map<number, ProcessEntry> {
  const out = new Map<number, ProcessEntry>();
  let names: string[];
  try {
    names = readdirSync("/proc");
  } catch {
    return out;
  }
  for (const name of names) {
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    try {
      const entry = parseStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
      if (entry !== undefined) out.set(pid, entry);
    } catch {
      // It ended between the directory read and this one.
    }
  }
  return out;
}

function listFromPs(): Map<number, ProcessEntry> {
  const out = new Map<number, ProcessEntry>();
  try {
    const result = spawnSync("ps", ["-A", "-o", "pid=,ppid=,pgid=,lstart="], { encoding: "utf8", timeout: PS_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"] });
    if (result.status !== 0 || typeof result.stdout !== "string") return out;
    for (const line of result.stdout.split("\n")) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
      if (match === null) continue;
      out.set(Number(match[1]), { ppid: Number(match[2]), pgid: Number(match[3]), start: match[4] ?? "", tty: 0 });
    }
  } catch {
    // No `ps`: the caller signals the job group only.
  }
  return out;
}

/** The system's processes now. Empty on Windows or when nothing can be read. */
function listProcesses(): ProcessList {
  if (process.platform === "win32") return new Map();
  procAvailable ??= hasProc();
  return procAvailable ? listFromProc() : listFromPs();
}

/** The environment variable that tags a job's processes. */
export const JOB_TAG_VAR = "CARTO_JOB";

/**
 * This Carto run's part of every tag: its pid and a random part, so a tag
 * from another Carto, or from an earlier run whose pid was reused, never matches.
 */
export const RUN_TAG = `${process.pid}-${randomBytes(4).toString("hex")}`;

let tagCount = 0;

/** A new job's tag: unique in this run, and starting with `RUN_TAG`. */
export function newJobTag(): string {
  tagCount += 1;
  return `${RUN_TAG}-${tagCount}`;
}

/** One reading of the system's processes, for one round of signals. */
export interface ProcessScan {
  readonly list: ProcessList;
  /** Each process carrying a tag of this run: pid to tag. */
  readonly tagged: ReadonlyMap<number, string>;
  readonly children: ReadonlyMap<number, readonly number[]>;
  readonly groups: ReadonlyMap<number, readonly number[]>;
  /** `holdsTerminal`'s answers so far. */
  readonly terminal: Map<number, boolean>;
}

/** Whether tags can be read here (`/proc`): when not, only parent links find a job's processes. */
export function canReadTags(): boolean {
  if (process.platform === "win32") return false;
  procAvailable ??= hasProc();
  return procAvailable;
}

/**
 * Read the tag of this run from each of the person's own processes in `list`.
 * One that cannot be read (another user's, or ended) is skipped.
 */
function scanTags(list: ProcessList): Map<number, string> {
  const out = new Map<number, string>();
  if (!canReadTags() || list.size === 0) return out;
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const needle = `${JOB_TAG_VAR}=${RUN_TAG}-`;
  for (const pid of list.keys()) {
    if (pid <= 1 || pid === process.pid) continue;
    try {
      if (uid !== undefined && statSync(`/proc/${pid}`).uid !== uid) continue;
      const environ = readFileSync(`/proc/${pid}/environ`, "latin1");
      let at = environ.indexOf(needle);
      while (at > 0 && environ[at - 1] !== "\0") at = environ.indexOf(needle, at + 1);
      if (at < 0) continue;
      const end = environ.indexOf("\0", at);
      out.set(pid, environ.slice(at + JOB_TAG_VAR.length + 1, end < 0 ? undefined : end));
    } catch {
      // Not ours to read, or it ended.
    }
  }
  return out;
}

/** Read the process list, the tags of this run and the parent and group links, once. */
export function scanProcesses(): ProcessScan {
  const list = listProcesses();
  const children = new Map<number, number[]>();
  const groups = new Map<number, number[]>();
  for (const [pid, entry] of list) {
    const siblings = children.get(entry.ppid);
    if (siblings === undefined) children.set(entry.ppid, [pid]);
    else siblings.push(pid);
    const members = groups.get(entry.pgid);
    if (members === undefined) groups.set(entry.pgid, [pid]);
    else members.push(pid);
  }
  return { list, tagged: scanTags(list), children, groups, terminal: new Map() };
}

/** Whether `pid`, or any process under it, has a controlling terminal. */
export function holdsTerminal(scan: ProcessScan, pid: number): boolean {
  const known = scan.terminal.get(pid);
  if (known !== undefined) return known;
  const seen = new Set<number>([pid]);
  const stack = [pid];
  let holds = false;
  while (stack.length > 0 && !holds) {
    const next = stack.pop() as number;
    if ((scan.list.get(next)?.tty ?? 0) !== 0 || scan.terminal.get(next) === true) holds = true;
    for (const child of scan.children.get(next) ?? []) {
      if (!seen.has(child)) {
        seen.add(child);
        stack.push(child);
      }
    }
  }
  scan.terminal.set(pid, holds);
  return holds;
}

/** Each of `pids`, and every process above it, up to PID 1. */
export function withAncestors(scan: ProcessScan, pids: Iterable<number>): Set<number> {
  const out = new Set<number>();
  for (const pid of pids) {
    let at: number | undefined = pid;
    while (at !== undefined && at > 1 && !out.has(at)) {
      out.add(at);
      at = scan.list.get(at)?.ppid;
    }
  }
  return out;
}

/**
 * Signal every process carrying any tag of this run (Carto's end): one a
 * removed job or a finished command left behind. A process that holds a
 * terminal is left alone. Returns how many signals were sent.
 */
export function signalTagged(scan: ProcessScan, signal: NodeJS.Signals): number {
  const targets = new Set([...scan.tagged.keys()].filter((pid) => !holdsTerminal(scan, pid)));
  return signalProcesses(scan, targets, signal, new Set());
}

/** One process's start time, for a pid just spawned; only from `/proc`, so it costs one file read. */
function startTimeOf(pid: number): string | undefined {
  if (!canReadTags()) return undefined;
  try {
    return parseStat(readFileSync(`/proc/${pid}/stat`, "utf8"))?.start;
  } catch {
    return undefined;
  }
}

/**
 * A job's process tree, as far as it is known: the root (the job's shell)
 * and every descendant seen so far, each with its start time. Descendants are
 * remembered, so one whose parent already died (it is now a child of PID 1 or
 * a subreaper) is still reached at the next signal.
 */
export interface ProcessTree {
  readonly root: number;
  /** The job's `CARTO_JOB` value. */
  readonly tag: string;
  rootStart: string | undefined;
  readonly known: Map<number, string>;
  /** The folder of the job's systemd group, which names every process in it, also one that cleared its environment. */
  readonly group?: string;
}

export function createProcessTree(root: number, tag: string, group?: string): ProcessTree {
  return { root, tag, rootStart: startTimeOf(root), known: new Map(), ...(group === undefined ? {} : { group }) };
}

/** A job's processes now: its live tree, and the strays found otherwise. */
export interface JobProcesses {
  /** Under the root by parent links, now, while the root is the job's own. */
  readonly direct: ReadonlySet<number>;
  /** Remembered descendants, processes carrying the job's tag and those in its group, outside `direct`. */
  readonly strays: ReadonlySet<number>;
}

/**
 * Update `tree` from `scan` and return its processes: forget each known
 * process that ended or whose pid now names another program, then add every
 * process descending from the live root or from a known one.
 */
export function processesOf(tree: ProcessTree, scan: ProcessScan): JobProcesses {
  const list = scan.list;
  if (list.size === 0) return { direct: new Set(), strays: new Set() };
  for (const [pid, start] of tree.known) {
    if (list.get(pid)?.start !== start) tree.known.delete(pid);
  }
  const rootEntry = list.get(tree.root);
  if (tree.rootStart === undefined && rootEntry !== undefined && tree.known.size === 0) tree.rootStart = rootEntry.start;
  const rootIsOurs = rootEntry !== undefined && rootEntry.start === tree.rootStart;
  const walk = (from: readonly number[]): Set<number> => {
    const found = new Set<number>();
    const queue = [...from];
    while (queue.length > 0) {
      const parent = queue.pop() as number;
      for (const child of scan.children.get(parent) ?? []) {
        if (found.has(child) || child <= 1 || child === process.pid || child === tree.root) continue;
        const entry = list.get(child);
        if (entry === undefined) continue;
        found.add(child);
        tree.known.set(child, entry.start);
        queue.push(child);
      }
    }
    return found;
  };
  const direct = rootIsOurs ? walk([tree.root]) : new Set<number>();
  walk([...tree.known.keys()]);
  const strays = new Set<number>();
  for (const pid of tree.known.keys()) if (!direct.has(pid)) strays.add(pid);
  for (const [pid, tag] of scan.tagged) {
    if (tag === tree.tag && pid !== tree.root && !direct.has(pid) && list.has(pid)) strays.add(pid);
  }
  for (const pid of tree.group === undefined ? [] : groupMembers(tree.group)) {
    if (pid !== tree.root && !direct.has(pid) && list.has(pid)) strays.add(pid);
  }
  return { direct, strays };
}

/**
 * Signal `targets`: a whole group when every member of it is a target, else
 * each process alone. A group in `sentGroups` was signalled already and is
 * skipped. Never signals Carto, Carto's group, or PID 1. Returns how many
 * signals were sent.
 */
export function signalProcesses(scan: ProcessScan, targets: ReadonlySet<number>, signal: NodeJS.Signals, sentGroups: Set<number>): number {
  const ownGroup = scan.list.get(process.pid)?.pgid;
  let sent = 0;
  const send = (target: number): void => {
    try {
      process.kill(target, signal);
      sent += 1;
    } catch {
      // It ended already.
    }
  };
  for (const pid of targets) {
    if (pid <= 1 || pid === process.pid) continue;
    const pgid = scan.list.get(pid)?.pgid;
    if (pgid === undefined || sentGroups.has(pgid)) continue;
    const wholeGroup = pgid > 1 && pgid !== ownGroup && pgid !== process.pid && (scan.groups.get(pgid) ?? []).every((member) => targets.has(member));
    if (wholeGroup) {
      sentGroups.add(pgid);
      send(-pgid);
    } else {
      send(pid);
    }
  }
  return sent;
}
