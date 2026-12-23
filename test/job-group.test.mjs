// The systemd group of each command. The break this names: a test that fills the
// memory takes the terminal pane, and Carto in it, down with it.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeGroup, findJobGroups, rememberGroups } from "../dist/runtime/job-group.js";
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
  for (let i = 0; i < 40 && now.length > 0; i += 1) { await new Promise((next) => setTimeout(next, 50)); now = left(); }
  assert.deepEqual(now, []);
});

// Break caught: a busy systemd keeps the start of a stopped command's group waiting, for 14 seconds once; then the start
// fails, and systemd lists the failed group until the machine restarts. The test above meets this only now and then, so
// here the start waits behind another unit.
test("the waiting start of a group whose command was stopped is called off", { skip }, async () => {
  const unit = `carto-test-${process.pid}.scope`;
  const slow = `carto-test-slow-${process.pid}.service`;
  const state = () => spawnSync("systemctl", ["--user", "show", "-p", "Job", "-p", "ActiveState", unit], { encoding: "utf8" }).stdout;
  const until = async (ready) => { for (let i = 0; i < 100 && !ready(); i += 1) await new Promise((next) => setTimeout(next, 20)); };
  spawnSync("systemd-run", ["--user", "--quiet", "--no-block", `--unit=${slow}`, "-p", "Type=oneshot", "/bin/sleep", "300"]);
  try {
    const starting = spawn("systemd-run", ["--user", "--scope", "--quiet", "-p", `After=${slow}`, `--unit=${unit}`, "--", "/bin/sh", "-c", "sleep 300"], { stdio: "ignore" });
    await until(() => /Job=[1-9]/.test(state()));
    assert.match(state(), /Job=[1-9]/, "its start waits");
    const ended = new Promise((resolve) => { starting.on("close", resolve); });
    starting.kill();
    await ended;
    assert.equal(await closeGroup(join(findJobGroups().folder, unit), unit, true), false);
    await until(() => !/Job=[1-9]/.test(state()));
  } finally {
    // What still waits can start now, and fails.
    spawnSync("systemctl", ["--user", "stop", slow]);
  }
  await new Promise((next) => setTimeout(next, 100));
  const after = state();
  spawnSync("systemctl", ["--user", "reset-failed", unit, slow]);
  assert.match(after, /ActiveState=inactive/);
});

// Breaks caught: systemd has not even read of the group when it is told, and is not told again; Carto ends right after
// the stop, and nothing is called off; a signal ends Carto with the command, and its group is left to systemd.
for (const [ending, code] of [["right after the stop", 'await stopJob(jobs, "J1"); process.exit(0);'], ["by a signal", 'process.kill(process.pid, "SIGTERM");']])
test(`the start of a stopped command's group is called off again when systemd did not know it, also when Carto ends ${ending}`, { skip: process.platform === "win32" }, async (t) => {
  const bin = mkdtempSync(join(tmpdir(), "carto-systemctl-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  // It answers nothing about the group for a while, and knows it only the second time.
  writeFileSync(join(bin, "systemctl"), `#!/bin/sh\ncase "$2" in show) exec sleep 5;; esac\necho "$2 $4" >> '${bin}/log'\ntest "$(grep -c "$4" '${bin}/log')" = 2\n`, { mode: 0o755 });
  const carto = `
    import { createJobTable, startJob, stopJob } from ${JSON.stringify(new URL("../dist/runtime/jobs.js", import.meta.url).href)};
    const jobs = createJobTable({ root: ${JSON.stringify(bin)}, groups: { folder: ${JSON.stringify(join(bin, "gone"))} } });
    await startJob(jobs, { command: "sleep 300", waitMs: 0 });
    console.log(jobs.entries.get("J1").tree.tag);
    ${code}`;
  // systemd-run is a stand-in too: no group is made.
  writeFileSync(join(bin, "systemd-run"), "#!/bin/sh\nwhile [ \"$1\" != -- ]; do shift; done; shift; exec \"$@\"\n", { mode: 0o755 });
  const said = spawnSync(process.execPath, ["--input-type=module", "-e", carto], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  assert.ok(said.status === 0 || said.signal === "SIGTERM", said.stderr);
  const told = () => (existsSync(join(bin, "log")) ? readFileSync(join(bin, "log"), "utf8").trim().split("\n") : []);
  for (let i = 0; i < 80 && told().length < 3; i += 1) await new Promise((next) => setTimeout(next, 25));
  const unit = `carto-${said.stdout.trim()}.scope`;
  assert.deepEqual(told(), [`stop ${unit}`, `stop ${unit}`, "reset-failed"]);
});

// Break caught: a signal ends Carto, and the tmux server a command started, which is left alone, goes with its group.
test("a group that still has a program in it when a signal ends Carto is not ended", { skip: process.platform === "win32" }, async (t) => {
  const bin = mkdtempSync(join(tmpdir(), "carto-systemctl-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, "systemctl"), `#!/bin/sh\necho "$2 $4" >> '${bin}/log'\n`, { mode: 0o755 });
  writeFileSync(join(bin, "systemd-run"), "#!/bin/sh\nwhile [ \"$1\" != -- ]; do shift; done; shift; exec \"$@\"\n", { mode: 0o755 });
  // Two groups, one of them with a program in it: a number no process has, so nothing is signalled for it.
  const carto = `
    import { mkdirSync, writeFileSync } from "node:fs";
    import { createJobTable, startJob } from ${JSON.stringify(new URL("../dist/runtime/jobs.js", import.meta.url).href)};
    const jobs = createJobTable({ root: ${JSON.stringify(bin)}, groups: { folder: ${JSON.stringify(bin)} } });
    for (const members of ["", "999999999\\n"]) {
      const { handle } = await startJob(jobs, { command: "sleep 300", waitMs: 0 });
      const unit = "carto-" + jobs.entries.get(handle).tree.tag + ".scope";
      mkdirSync(${JSON.stringify(bin)} + "/" + unit);
      writeFileSync(${JSON.stringify(bin)} + "/" + unit + "/cgroup.procs", members);
      console.log(unit);
    }
    process.kill(process.pid, "SIGTERM");`;
  const said = spawnSync(process.execPath, ["--input-type=module", "-e", carto], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(said.signal, "SIGTERM", said.stderr);
  const [empty] = said.stdout.trim().split("\n");
  const told = () => (existsSync(join(bin, "log")) ? readFileSync(join(bin, "log"), "utf8").trim().split("\n") : []);
  for (let i = 0; i < 80 && told().length < 2; i += 1) await new Promise((next) => setTimeout(next, 25));
  // Both were looked at when the empty one was ended, or a moment later.
  await new Promise((next) => setTimeout(next, 150));
  assert.deepEqual(told(), [`stop ${empty}`, "reset-failed"]);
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
