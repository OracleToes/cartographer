import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { saveGlobalConfig } from "../dist/runtime/config.js";

// Breaks caught: a failed session leaves the process alive and silent while its input is held open (VESSEL,
// 2026-12-22, 12 minutes), when a line was being answered or when the agent worked on its own; the cause is not said.
test("headless ends with exit code 1 and names the cause when its session fails, with the input still open", { timeout: 20_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "carto-failed-home-"));
  const root = mkdtempSync(join(tmpdir(), "carto-failed-project-"));
  const store = (sql) => {
    const context = join(root, ".brain", "context");
    const db = new DatabaseSync(join(context, readdirSync(context).find((file) => file.endsWith(".sqlite"))));
    try { db.exec(sql); } finally { db.close(); }
  };
  const server = createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "Swift", context_length: 32000 }] }));
      return;
    }
    req.resume();
    req.on("end", () => {
      store("CREATE TRIGGER broken BEFORE INSERT ON live_document_revisions BEGIN SELECT RAISE(ABORT, 'the disk went away'); END");
      res.writeHead(200, { "content-type": "text/event-stream" });
      // The answer never ends: only the failure can end the run.
      const more = setInterval(() => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "words " }, finish_reason: null }] })}\n\n`), 50);
      res.on("close", () => clearInterval(more));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const children = [];
  const run = async (line) => {
    const child = spawn(process.execPath, ["bin/carto.mjs", "--headless", "--root", root], {
      cwd: process.cwd(), env: { ...process.env, CARTO_HOME: home }, stdio: ["pipe", "ignore", "pipe"],
    });
    children.push(child);
    let errors = "";
    child.stderr.on("data", (part) => { errors += part; });
    if (line !== undefined) child.stdin.write(`${line}\n`);
    const code = await new Promise((resolve) => {
      child.on("close", resolve);
      setTimeout(resolve, 6_000, "still alive").unref();
    });
    return { code, errors };
  };
  try {
    await saveGlobalConfig({ version: 1, model: "llama-swap/Swift", llamaSwapEndpoint: `http://127.0.0.1:${server.address().port}/v1` }, home);
    const answering = await run("hello");
    assert.equal(answering.code, 1, answering.errors);
    assert.match(answering.errors, /carto: Session failed after a storage error[^\n]*\n {2}cause: Error: the disk went away\n\s+at /);
    // Started again on the same store, the agent goes on with its run and no line is sent.
    store("DROP TRIGGER broken");
    const alone = await run();
    assert.equal(alone.code, 1, alone.errors);
    assert.match(alone.errors, /cause: Error: the disk went away/);
  } finally {
    for (const child of children) child.kill("SIGKILL");
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(home, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
