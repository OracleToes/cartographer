import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { saveGlobalConfig } from "../dist/runtime/config.js";
import { lockProject } from "../dist/runtime/project-lock.js";

/** Another process that only asks for the project, as a starting Carto does, and prints the answer. `hold`: it stays open. */
const asking = (root, hold = false) => {
  const code = `import { lockProject } from ${JSON.stringify(new URL("../dist/runtime/project-lock.js", import.meta.url).href)};
    console.log("waiting"); try { lockProject(${JSON.stringify(root)}, true); console.log("opened"); ${hold ? "setInterval(() => {}, 1000);" : ""} } catch (error) { console.log(error.message); }`;
  return spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "inherit"] });
};

// A refusal takes a second: that is how long a starting Carto waits for one that is just closing.
describe("one Carto on a project", { concurrency: true }, () => {
// Breaks caught: a second Carto opens on the project and takes over the run (VESSEL, 2026-12-22); a wipe drops the
// lock with `.brain`; `/quit` does not end Carto while its input is held open.
test("a second Carto on a project is refused and names the first, also after a wipe", { timeout: 20_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "carto-one-home-"));
  const root = mkdtempSync(join(tmpdir(), "carto-one-project-"));
  const children = [];
  const start = () => {
    const child = spawn(process.execPath, ["bin/carto.mjs", "--headless", "--root", root], {
      cwd: process.cwd(), env: { ...process.env, CARTO_HOME: home }, stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(child);
    const seen = { child, output: "", errors: "" };
    const waiting = [];
    child.stdout.on("data", (part) => { seen.output += part; for (const check of waiting) check(); });
    child.stderr.on("data", (part) => { seen.errors += part; });
    seen.ended = new Promise((resolve) => { child.on("close", (code) => resolve(code)); });
    seen.says = (text) => Promise.race([
      new Promise((resolve) => { const check = () => { if (seen.output.includes(text)) resolve(); }; waiting.push(check); check(); }),
      seen.ended.then((code) => { throw new Error(`ended with ${code} before it said "${text}": ${seen.errors}`); }),
    ]);
    return seen;
  };
  try {
    await saveGlobalConfig({ version: 1, model: "llama-swap/Swift", llamaSwapEndpoint: "http://127.0.0.1:9/v1" }, home);
    const first = start();
    await first.says("/quit");
    const named = `Carto is already open on this project \\(process ${first.child.pid}, headless, open since [^)]+\\)\\. `;
    const other = asking(root);
    children.push(other);
    let answer = "";
    other.stdout.on("data", (part) => { answer += part; });
    await new Promise((resolve) => { other.on("close", resolve); });
    assert.match(answer, new RegExp(`^waiting\\n${named}`));
    first.child.stdin.write("/wipe\n/wipe confirm\n");
    await first.says("fresh session ready");
    const second = start();
    assert.equal(await Promise.race([second.ended, second.says("/quit").then(() => "opened", () => second.ended)]), 1);
    assert.match(second.errors, new RegExp(`^carto: ${named}`));
    assert.equal(first.child.exitCode, null, "the first one goes on");
    // The input stays open, as whoever drives Carto from outside may hold it.
    first.child.stdin.write("/quit\n");
    const stuck = new Promise((resolve) => { setTimeout(resolve, 5_000, "still alive").unref(); });
    assert.equal(await Promise.race([first.ended, stuck]), 0, first.errors);
  } finally {
    for (const child of children) child.kill("SIGKILL");
    rmSync(home, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

// Break caught: a Carto that was killed leaves the project locked.
test("a killed Carto leaves the project free", { timeout: 20_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "carto-one-killed-"));
  const holder = asking(root, true);
  try {
    let output = "";
    const ended = new Promise((resolve) => { holder.on("close", resolve); });
    await Promise.race([ended, new Promise((resolve) => { holder.stdout.on("data", (part) => { output += part; if (output.includes("opened")) resolve(); }); })]);
    assert.equal(output, "waiting\nopened\n");
    holder.kill("SIGKILL");
    await ended;
    lockProject(root, false).release();
  } finally {
    holder.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});

// Break caught: a Carto that waits for the lock while the first one wipes gets the deleted file's lock, and both are open.
test("a Carto that starts during a wipe is refused too", { timeout: 20_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "carto-one-wipe-"));
  const lock = lockProject(root, false);
  const second = asking(root);
  try {
    let output = "";
    const ended = new Promise((resolve) => { second.on("close", resolve); });
    await new Promise((resolve) => { second.stdout.on("data", (part) => { output += part; if (output.includes("waiting")) resolve(); }); });
    // It waits up to a second for the lock; the wipe comes inside that second.
    await new Promise((resolve) => setTimeout(resolve, 200));
    rmSync(join(root, ".brain"), { recursive: true });
    lock.renew();
    await ended;
    assert.match(output, new RegExp(`^waiting\\nCarto is already open on this project \\(process ${process.pid}, open since `));
  } finally {
    second.kill("SIGKILL");
    lock.release();
    rmSync(root, { recursive: true, force: true });
  }
});
});
