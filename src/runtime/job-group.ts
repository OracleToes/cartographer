// -> SPEC.md -- §7: when memory runs out, a command in a group of its own goes down alone
import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const CGROUPS = "/sys/fs/cgroup";
const PROBE_LIMIT_MS = 2_000;
// -> ADR-0002 -- §15: asked when memory may just have run out, so it gets more time
const ANSWER_LIMIT_MS = 10_000;
const LOOK_AGAIN_MS = 60_000;
// -> ADR-0002 -- §15: systemd may not have read of the group yet, so it is told again
/** Ends group `$2`, whose folder is or would be `$1`, unless a program is in it. */
const CALL_OFF = 'for wait in 0 1 5; do sleep $wait; read -r _ < "$1/cgroup.procs" && exit; systemctl --user stop --no-block "$2" && { systemctl --user reset-failed "$2"; exit; }; done';

// -> ADR-0002 -- §15: `$$` and `%h` in a command are the shell's
const FLAGS = ["--user", "--scope", "--quiet", "--expand-environment=no", "--description=Carto command", "-p", "TimeoutStopSec=5s"];

/** Where commands can have a group of their own: the folder their groups are made in. */
export interface JobGroups {
  readonly folder: string;
}

// -> ADR-0002 -- §15: asked with a command that does nothing
/** Undefined where commands cannot have groups: no systemd, a container, a phone. */
export function findJobGroups(env: NodeJS.ProcessEnv = process.env): JobGroups | undefined {
  if (process.platform !== "linux") return undefined;
  const said = spawnSync("systemd-run", [...FLAGS, "--", "/bin/sh", "-c", "cat /proc/self/cgroup"], { env, encoding: "utf8", timeout: PROBE_LIMIT_MS });
  const path = said.status === 0 ? /^0::(\/.+)$/m.exec(said.stdout)?.[1] : undefined;
  return path === undefined ? undefined : { folder: join(CGROUPS, dirname(path)) };
}

// -> ADR-0002 -- §15: the folder can go, and a busy machine can say no once
/** `find`, remembered: a folder for as long as it is there, a "no" for `LOOK_AGAIN_MS`. */
export function rememberGroups(find: () => JobGroups | undefined, now: () => number = Date.now): () => JobGroups | undefined {
  let last: { groups: JobGroups | undefined; at: number } | undefined;
  return () => {
    const holds = last !== undefined && (last.groups === undefined ? now() - last.at < LOOK_AGAIN_MS : existsSync(last.groups.folder));
    if (last === undefined || !holds) last = { groups: find(), at: now() };
    return last.groups;
  };
}
/** The groups of this machine, first looked for at the first command. */
export const jobGroups = rememberGroups(findJobGroups);

/** The program and arguments that run `command` in group `unit`. The shell keeps the pid it is started with. */
export const inGroup = (unit: string, command: string): [string, string[]] =>
  ["systemd-run", [...FLAGS, `--unit=${unit}`, "--", "/bin/sh", "-c", command]];

/** The processes in a group now; none when it has ended. */
export function groupMembers(folder: string): number[] {
  try {
    return readFileSync(join(folder, "cgroup.procs"), "utf8").split("\n").filter((line) => line !== "").map(Number);
  } catch {
    return [];
  }
}

// -> ADR-0002 -- §15: a process of its own, because Carto may end right after this
/** Ends the group of a command that was stopped, which systemd may only be starting. */
export function callOffGroup(folder: string): void {
  const caller = spawn("/bin/sh", ["-c", CALL_OFF, "carto", folder, basename(folder)], { detached: true, stdio: "ignore" });
  caller.on("error", () => undefined);
  caller.unref();
}

// -> ADR-0002 -- §15: what systemd keeps until it is told to forget
/** Whether an ended command's group ended because memory ran out; false when systemd gives no answer. */
export function closeGroup(folder: string, unit: string, stopped: boolean): Promise<boolean> {
  const tell = (...args: string[]): void => { execFile("systemctl", ["--user", ...args, unit], { timeout: ANSWER_LIMIT_MS }, () => undefined); };
  if (stopped && !existsSync(folder)) callOffGroup(folder);
  return new Promise((resolve) => {
    execFile("systemctl", ["--user", "show", "-p", "Result", "--value", unit], { timeout: ANSWER_LIMIT_MS }, (error, stdout) => {
      const result = error === null ? stdout.trim() : "";
      // -> ADR-0002 -- §15: no answer may be a failure, and to forget one that did not fail is harmless
      if (result !== "success") tell("reset-failed");
      // -> ADR-0002 -- §15: a group that still holds a program is not stopped
      if ((result === "" || result === "success") && existsSync(folder) && groupMembers(folder).length === 0) tell("stop");
      resolve(result === "oom-kill");
    });
  });
}
