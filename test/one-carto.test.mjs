import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { saveGlobalConfig } from "../dist/runtime/config.js";
import { lockProject } from "../dist/runtime/project-lock.js";

// Breaks caught: a second Carto opens on the project and takes over the run (VESSEL, 2026-12-22); a wipe drops the
// lock with `.brain`; a killed Carto leaves the project locked; `/quit` does not end
// Carto while its input is held open.
test("a second Carto on a project is refused and names the first, also after a wipe; a killed one leaves it free", { timeout: 20_000 }, async () => {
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
  const refused = async (first) => {
    const second = start();
    assert.equal(await Promise.race([second.ended, second.says("/quit").then(() => "opened", () => second.ended)]), 1);
    assert.match(second.errors, new RegExp(`^carto: Carto is already open on this project \\(process ${first.child.pid}, headless, open since [^)]+\\)\\. `));
    assert.equal(first.child.exitCode, null, "the first one goes on");
  };
  try {
    await saveGlobalConfig({ version: 1, model: "llama-swap/Swift", llamaSwapEndpoint: "http://127.0.0.1:9/v1" }, home);
    const first = start();
    await first.says("/quit");
    await refused(first);
    first.child.stdin.write("/wipe\n/wipe confirm\n");
    await first.says("fresh session ready");
    await refused(first);
    first.child.kill("SIGKILL");
    await first.ended;
    const next = start();
    await next.says("/quit");
    // The input stays open, as whoever drives Carto from outside may hold it.
    next.child.stdin.write("/quit\n");
    const stuck = new Promise((resolve) => { setTimeout(resolve, 5_000, "still alive").unref(); });
    assert.equal(await Promise.race([next.ended, stuck]), 0, next.errors);
  } finally {
    for (const child of children) child.kill("SIGKILL");
    rmSync(home, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

// Break caught: a Carto that waits for the lock while the first one wipes gets the deleted file's lock, and both are open.
test("a Carto that starts during a wipe is refused too", { timeout: 20_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "carto-one-wipe-"));
  const lock = lockProject(root, false);
  const code = `import { lockProject } from ${JSON.stringify(new URL("../dist/runtime/project-lock.js", import.meta.url).href)};
    console.log("waiting"); try { lockProject(${JSON.stringify(root)}, true); console.log("opened"); } catch (error) { console.log(error.message); }`;
  const second = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "inherit"] });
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
