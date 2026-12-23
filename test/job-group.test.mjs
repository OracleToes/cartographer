// The systemd group of each command. The break this names: a test that fills the
// memory takes the terminal pane, and Carto in it, down with it.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findJobGroups, rememberGroups } from "../dist/runtime/job-group.js";
import { createJobTable, runCommand, startJob, stopJob, stopAllJobs } from "../dist/runtime/jobs.js";

// Asked of systemd and not of the code under test: when that finds no groups any more, these must fail, not be skipped.
const systemd = Number.parseInt(spawnSync("systemctl", ["--user", "show", "-p", "Version", "--value"], { encoding: "utf8" }).stdout ?? "", 10);
const skip = systemd >= 254 ? false : "no systemd of the person's own here, or one older than 254";
const rig = (t, options = {}) => {
  const root = mkdtempSync(join(tmpdir(), "carto-group-"));
  const jobs = createJobTable({ root, ...options });
  t.after(async () => { await stopAllJobs(jobs); rmSync(root, { recursive: true, force: true }); });
  return { root, jobs, run: async (command) => runCommand(jobs, { command, waitMs: 20_000 }) };
};
const OWN_GROUP = existsSync("/proc/self/cgroup") ? readFileSync("/proc/self/cgroup", "utf8").trim() : undefined;

test("a command runs in a group that is not Carto's, and is otherwise the command that was asked for", { skip }, async (t) => {
  const { run } = rig(t);
  const { output, exitCode } = await run("cat /proc/self/cgroup; test $$ = $(cut -d' ' -f1 /proc/$$/stat) && echo \"own pid, 100%h\"; exit 7");
  const [group, ...rest] = output.trim().split("\n");
  assert.match(group, /\/carto-[^/]+\.scope$/);
  assert.notEqual(group, OWN_GROUP);
  assert.deepEqual([rest, exitCode], [["own pid, 100%h"], 7]);
});

// No memory is filled here, and no limit is set: on a group that is not the command's own, either would hit the
// terminal the tests run in. A stand-in for systemctl gives the answer that systemd gives after such an end.
test("a command the system ended for its memory says so, also when a pipe makes the exit code 0", { skip }, async (t) => {
  // The table's clock goes on a second at each look: systemd is asked only about a command that ran that long.
  let time = 0;
  const { root, run } = rig(t, { now: () => (time += 1_000) });
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  const answer = (text) => writeFileSync(join(root, "systemctl"), `#!/bin/sh\necho "$@" >> ${root}/asked\necho ${text}\n`, { mode: 0o755 });
  process.env.PATH = `${root}:${path}`;
  answer("oom-kill");
  const { output, exitCode } = await run("true | tail -3");
  assert.match(output, /^out of memory: the system ended this command/m);
  assert.equal(exitCode, 0);
  const asked = () => readFileSync(join(root, "asked"), "utf8");
  for (let i = 0; i < 40 && !asked().includes("reset-failed"); i += 1) await new Promise((next) => setTimeout(next, 25));
  assert.match(asked(), /^--user show -p Result --value carto-\S+\.scope\n--user reset-failed carto-\S+\.scope\n$/, "and the group's failure is forgotten");
  // One that is only slow, or that fails, is not called that.
  answer("success");
  assert.doesNotMatch((await run("exit 1")).output, /out of memory/);
});

test("a command stopped as it starts leaves no group behind", { skip }, async (t) => {
  const { jobs } = rig(t);
  const units = [];
  for (let i = 1; i <= 12; i += 1) {
    await startJob(jobs, { command: "sleep 300", waitMs: 0 });
    units.push(`carto-${jobs.entries.get(`J${i}`).tree.tag}.scope`);
    await new Promise((next) => setTimeout(next, i % 6));
    await stopJob(jobs, `J${i}`);
  }
  const left = () => units.filter((unit) => !/^inactive/.test(spawnSync("systemctl", ["--user", "show", "-p", "ActiveState", "--value", unit], { encoding: "utf8" }).stdout));
  let now = left();
  for (let i = 0; i < 20 && now.length > 0; i += 1) { await new Promise((next) => setTimeout(next, 50)); now = left(); }
  assert.deepEqual(now, []);
});

test("stopping a job reaches a program that left its session and cleared its environment", { skip }, async (t) => {
  const { jobs } = rig(t);
  await startJob(jobs, { command: "(setsid env -i sleep 300 & echo $! ) ; sleep 300", waitMs: 500 });
  const pid = Number([...jobs.entries.values()][0].lines[0].text);
  assert.doesNotThrow(() => process.kill(pid, 0));
  await stopJob(jobs, "J1");
  for (let i = 0; i < 40; i += 1) { try { process.kill(pid, 0); } catch { return; } await new Promise((next) => setTimeout(next, 50)); }
  process.kill(pid, "SIGKILL");
  assert.fail("it still ran");
});

test("groups are found where there is systemd, and looked for again when they went or were not found in time", { skip }, () => {
  const real = findJobGroups();
  assert.ok(existsSync(real?.folder ?? ""), "this machine has them");
  const answers = [undefined, real, { folder: "/gone" }, undefined];
  let time = 0;
  let asked = 0;
  const groups = rememberGroups(() => answers[asked++], () => time);
  assert.deepEqual([groups(), groups(), asked], [undefined, undefined, 1], "a no holds for a while");
  time = 60_000;
  assert.deepEqual([groups(), groups(), asked], [real, real, 2]);
  const lost = rememberGroups(() => answers[asked++]);
  assert.deepEqual([lost()?.folder, lost(), asked], ["/gone", undefined, 4], "systemd went: the next command runs without it");
});

test("without systemd a command runs as it did", { skip: OWN_GROUP === undefined }, async (t) => {
  assert.equal(findJobGroups({ PATH: "/nowhere" }), undefined);
  const { run } = rig(t, { groups: null });
  assert.equal((await run("cat /proc/self/cgroup")).output.trim(), OWN_GROUP);
});
