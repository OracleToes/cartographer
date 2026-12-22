/**
 * A systemd group for each command (§7), where there is systemd.
 *
 * When the machine runs out of memory the kernel ends the largest program, and
 * systemd then ends the rest of the group that program was in. A terminal pane
 * is one group, so a test that ran wild took Carto down with it (VoidRoids,
 * 2026-12-22). In a group of its own a command goes down alone, and Carto is
 * there to say why.
 */
import { execFile, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const CGROUPS = "/sys/fs/cgroup";
const PROBE_LIMIT_MS = 2_000;

/** `$$` and `%h` in a command are the shell's: systemd-run must not fill them in. */
const FLAGS = ["--user", "--scope", "--quiet", "--expand-environment=no", "--description=Carto command", "-p", "TimeoutStopSec=5s"];

/** Where commands can have a group of their own: the folder their groups are made in. */
export interface JobGroups {
  readonly folder: string;
}

/** Ask once, with a command that does nothing: a system without systemd, a container and a phone all say no. */
export function findJobGroups(env: NodeJS.ProcessEnv = process.env): JobGroups | undefined {
  if (process.platform !== "linux") return undefined;
  const said = spawnSync("systemd-run", [...FLAGS, "--", "/bin/sh", "-c", "cat /proc/self/cgroup"], { env, encoding: "utf8", timeout: PROBE_LIMIT_MS });
  const path = said.status === 0 ? /^0::(\/.+)$/m.exec(said.stdout)?.[1] : undefined;
  return path === undefined ? undefined : { folder: join(CGROUPS, dirname(path)) };
}

let found: { groups: JobGroups | undefined } | undefined;
/** The groups of this machine, looked for at the first command. */
export const jobGroups = (): JobGroups | undefined => (found ??= { groups: findJobGroups() }).groups;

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
 * After a command ended: whether its group ended because there was no memory
 * left. systemd keeps a group that failed, and one whose command was stopped
 * before the group was ready, until it is told to forget them.
 */
export function closeGroup(folder: string, unit: string): Promise<boolean> {
  const tell = (...args: string[]): void => { execFile("systemctl", ["--user", ...args, unit], { timeout: PROBE_LIMIT_MS }, () => undefined); };
  return new Promise((resolve) => {
    execFile("systemctl", ["--user", "show", "-p", "Result", "--value", unit], { timeout: PROBE_LIMIT_MS }, (error, stdout) => {
      const result = error === null ? stdout.trim() : "";
      if (result !== "" && result !== "success") tell("reset-failed");
      // A group that still holds a program (a tmux server is left alone) is not stopped.
      else if (existsSync(folder) && groupMembers(folder).length === 0) tell("stop");
      resolve(result === "oom-kill");
    });
  });
}
