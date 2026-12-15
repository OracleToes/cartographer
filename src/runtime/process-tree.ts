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
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";

export interface ProcessEntry {
  readonly ppid: number;
  readonly pgid: number;
  /** The start time as the system gives it: compared, never interpreted. */
  readonly start: string;
}

/** Every process the system shows: pid to entry. Empty when it cannot be read. */
export type ProcessList = ReadonlyMap<number, ProcessEntry>;

/** How long the `ps` fallback may run, the blocking `exit` hook included. */
const PS_TIMEOUT_MS = 500;

/** One `/proc/<pid>/stat` line: the fields after the command name, which may hold spaces and parentheses. */
function parseStat(text: string): ProcessEntry | undefined {
  const close = text.lastIndexOf(")");
  if (close < 0) return undefined;
  // After ")": state(3) ppid(4) pgrp(5) ... starttime(22), so field n is at n - 3.
  const fields = text.slice(close + 2).split(" ");
  const ppid = Number(fields[1]);
  const pgid = Number(fields[2]);
  const start = fields[19];
  if (!Number.isInteger(ppid) || !Number.isInteger(pgid) || start === undefined) return undefined;
  return { ppid, pgid, start };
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
      out.set(Number(match[1]), { ppid: Number(match[2]), pgid: Number(match[3]), start: match[4] ?? "" });
    }
  } catch {
    // No `ps`: the caller signals the job group only.
  }
  return out;
}

/** The system's processes now. Empty on Windows or when nothing can be read. */
export function listProcesses(): ProcessList {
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

/** The process list, and each process in it that carries a tag of this run: pid to tag. */
export interface ProcessScan {
  readonly list: ProcessList;
  readonly tagged: ReadonlyMap<number, string>;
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

/** The process list and this run's tagged processes, read once for one round of signals. */
export function scanProcesses(): ProcessScan {
  const list = listProcesses();
  return { list, tagged: scanTags(list) };
}

/**
 * Signal every process that carries any tag of this run: Carto's end, for a
 * process whose job left the table (removed, or a command that exited within
 * its wait). Its group is signalled when the group's leader is tagged too.
 * Returns how many signals were sent.
 */
export function signalTagged(scan: ProcessScan, signal: NodeJS.Signals): number {
  const ownGroup = scan.list.get(process.pid)?.pgid;
  const groups = new Set<number>();
  let sent = 0;
  for (const pid of scan.tagged.keys()) {
    const pgid = scan.list.get(pid)?.pgid;
    const group = pgid !== undefined && pgid > 1 && pgid !== ownGroup && pgid !== process.pid && scan.tagged.has(pgid);
    if (group && groups.has(pgid)) continue;
    if (group) groups.add(pgid);
    try {
      process.kill(group ? -pgid : pid, signal);
      sent += 1;
    } catch {
      // It ended already.
    }
  }
  return sent;
}

/** One process's start time, for a pid just spawned; only from `/proc`, so it costs one file read. */
export function startTimeOf(pid: number): string | undefined {
  if (process.platform === "win32") return undefined;
  procAvailable ??= hasProc();
  if (!procAvailable) return undefined;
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
}

export function createProcessTree(root: number, tag: string): ProcessTree {
  return { root, tag, rootStart: startTimeOf(root), known: new Map() };
}

/**
 * Update `tree` from `scan`: forget each known process that ended or whose
 * pid now names another program, add every process carrying the job's tag,
 * then every process now descending from the root (while the root is still
 * the job's own) or from a known one.
 */
export function refreshTree(tree: ProcessTree, scan: ProcessScan): void {
  const list = scan.list;
  if (list.size === 0) return;
  for (const [pid, start] of tree.known) {
    if (list.get(pid)?.start !== start) tree.known.delete(pid);
  }
  for (const [pid, tag] of scan.tagged) {
    const entry = list.get(pid);
    if (tag === tree.tag && entry !== undefined && pid !== tree.root) tree.known.set(pid, entry.start);
  }
  const rootEntry = list.get(tree.root);
  if (tree.rootStart === undefined && rootEntry !== undefined && tree.known.size === 0) tree.rootStart = rootEntry.start;
  const rootIsOurs = rootEntry !== undefined && rootEntry.start === tree.rootStart;
  const children = new Map<number, number[]>();
  for (const [pid, entry] of list) {
    const siblings = children.get(entry.ppid);
    if (siblings === undefined) children.set(entry.ppid, [pid]);
    else siblings.push(pid);
  }
  const queue = [...(rootIsOurs ? [tree.root] : []), ...tree.known.keys()];
  const seen = new Set(queue);
  while (queue.length > 0) {
    const parent = queue.pop() as number;
    for (const child of children.get(parent) ?? []) {
      if (seen.has(child) || child <= 1 || child === process.pid) continue;
      seen.add(child);
      const entry = list.get(child);
      if (entry === undefined) continue;
      tree.known.set(child, entry.start);
      queue.push(child);
    }
  }
}

/**
 * Signal every known descendant: its whole group when the group's leader is
 * the root or a known descendant, else the process alone. With
 * `jobGroupSent`, the caller already signalled the job group (the root's), so
 * it is not signalled again; without it, the job group is signalled only while
 * a known descendant is in it (the system does not reuse a group's id while
 * the group has a member). Never signals Carto, Carto's group, or PID 1.
 * Returns how many signals were sent.
 */
export function signalDescendants(tree: ProcessTree, list: ProcessList, signal: NodeJS.Signals, jobGroupSent: boolean): number {
  const ownGroup = list.get(process.pid)?.pgid;
  const groups = new Set<number>(jobGroupSent ? [tree.root] : []);
  let sent = 0;
  const send = (target: number): void => {
    try {
      process.kill(target, signal);
      sent += 1;
    } catch {
      // It ended already.
    }
  };
  for (const pid of tree.known.keys()) {
    if (pid <= 1 || pid === process.pid) continue;
    const pgid = list.get(pid)?.pgid;
    const groupIsOurs = pgid !== undefined && pgid > 1 && pgid !== ownGroup && pgid !== process.pid && (pgid === tree.root || tree.known.has(pgid));
    if (groupIsOurs) {
      if (groups.has(pgid)) continue;
      groups.add(pgid);
      send(-pgid);
    } else {
      send(pid);
    }
  }
  return sent;
}
