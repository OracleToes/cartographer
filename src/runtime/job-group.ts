/**
 * A systemd group for each command (§7), where there is systemd.
 *
 * When the machine runs out of memory the kernel ends the largest program, and
 * systemd then ends the rest of the group that program was in. A terminal pane
 * is one group, so a test that ran wild took Carto down with it (VoidRoids,
 * 2026-12-22). In a group of its own a command goes down alone, and Carto is
 * there to say why.
 */
import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const CGROUPS = "/sys/fs/cgroup";
const PROBE_LIMIT_MS = 2_000;
/** Asked when a machine may just have run out of memory, so it gets more time. */
const ANSWER_LIMIT_MS = 10_000;
const LOOK_AGAIN_MS = 60_000;
/**
 * End group `$2`, whose folder is or would be `$1`, unless a program is in it. systemd may not have read of it yet, so it
 * is told again after a while.
 */
const CALL_OFF = 'for wait in 0 1 5; do sleep $wait; read -r _ < "$1/cgroup.procs" && exit; systemctl --user stop --no-block "$2" && { systemctl --user reset-failed "$2"; exit; }; done';

/** `$$` and `%h` in a command are the shell's: systemd-run must not fill them in. */
const FLAGS = ["--user", "--scope", "--quiet", "--expand-environment=no", "--description=Carto command", "-p", "TimeoutStopSec=5s"];

/** Where commands can have a group of their own: the folder their groups are made in. */
export interface JobGroups {
  readonly folder: string;
}

/** Ask, with a command that does nothing: a system without systemd, a container and a phone all say no. */
export function findJobGroups(env: NodeJS.ProcessEnv = process.env): JobGroups | undefined {
  if (process.platform !== "linux") return undefined;
  const said = spawnSync("systemd-run", [...FLAGS, "--", "/bin/sh", "-c", "cat /proc/self/cgroup"], { env, encoding: "utf8", timeout: PROBE_LIMIT_MS });
  const path = said.status === 0 ? /^0::(\/.+)$/m.exec(said.stdout)?.[1] : undefined;
  return path === undefined ? undefined : { folder: join(CGROUPS, dirname(path)) };
}

/**
 * Remember what was found, but not for ever. The folder goes when the person's
 * systemd does, and a command given to it then would not run at all; and one
 * "no" from a busy machine must not leave Carto unprotected until it restarts.
 */
export function rememberGroups(find: () => JobGroups | undefined, now: () => number = Date.now): () => JobGroups | undefined {
  let last: { groups: JobGroups | undefined; at: number } | undefined;
  return () => {
    const holds = last !== undefined && (last.groups === undefined ? now() - last.at < LOOK_AGAIN_MS : existsSync(last.groups.folder));
    if (last === undefined || !holds) last = { groups: find(), at: now() };
    return last.groups;
  };
}
/** The groups of this machine, looked for at the first command. */
export const jobGroups = rememberGroups(findJobGroups);

/** The program and its arguments that run `command` in the group `unit`. The shell keeps the pid it is started with. */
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

/**
 * End the group of a command that was stopped, which systemd may only be starting. Done by a process of its own, because
 * Carto may end right after this.
 */
export function callOffGroup(folder: string): void {
  const caller = spawn("/bin/sh", ["-c", CALL_OFF, "carto", folder, basename(folder)], { detached: true, stdio: "ignore" });
  caller.on("error", () => undefined);
  caller.unref();
}

/**
 * After a command ended: whether its group ended because there was no memory
 * left. systemd keeps a group that failed, and one whose command was stopped
 * before the group was ready, until it is told to forget them. A command that
 * was `stopped` can be gone before systemd starts its group. A busy systemd
 * keeps that start waiting, for many seconds at times, and then it fails: so it
 * is called off.
 */
export function closeGroup(folder: string, unit: string, stopped: boolean): Promise<boolean> {
  const tell = (...args: string[]): void => { execFile("systemctl", ["--user", ...args, unit], { timeout: ANSWER_LIMIT_MS }, () => undefined); };
  if (stopped && !existsSync(folder)) callOffGroup(folder);
  return new Promise((resolve) => {
    execFile("systemctl", ["--user", "show", "-p", "Result", "--value", unit], { timeout: ANSWER_LIMIT_MS }, (error, stdout) => {
      const result = error === null ? stdout.trim() : "";
      // No answer in time: it may have failed, and to forget one that did not is harmless.
      if (result !== "success") tell("reset-failed");
      // A group that still holds a program (a tmux server is left alone) is not stopped.
      if ((result === "" || result === "success") && existsSync(folder) && groupMembers(folder).length === 0) tell("stop");
      resolve(result === "oom-kill");
    });
  });
}
