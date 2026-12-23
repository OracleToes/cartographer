import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { saveGlobalConfig } from "../dist/runtime/config.js";

const frame = (choice) => `data: ${JSON.stringify({ choices: [{ index: 0, finish_reason: null, ...choice }] })}\n\n`;

const TERMINAL = String.raw`
import fcntl, glob, os, pty, re, select, signal, sqlite3, struct, sys, termios, time
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], [sys.argv[1], 'bin/carto.mjs', '--root', sys.argv[2]])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 30, 160, 0, 0))
seen, start, deadline = '', 0, time.monotonic() + 12
def until(needle):
    global seen, start
    while needle not in seen[start:]:
        if not select.select([fd], [], [], max(0, deadline - time.monotonic()))[0]:
            print('NOT SEEN: ' + needle + ' AFTER ' + seen[-1500:]); sys.exit(1)
        try: chunk = os.read(fd, 65536)
        except OSError: chunk = b''
        if not chunk:
            print('CLOSED BEFORE: ' + needle); sys.exit(1)
        seen += re.sub(r'\x1b\[[0-9;?]*[a-zA-Z]', '', chunk.decode('utf8', 'replace'))
try:
    until('message')
    idle = {'idle, a message': b'hello\r', 'idle, resume': b'\x12', 'paused, go on': b'\x16'}.get(sys.argv[3])
    if sys.argv[3] == 'paused, go on':
        # Only the end of a pause that ended a run writes to the store.
        os.write(fd, b'hello\r')
        until('· running')
        os.write(fd, b'\x16')
        until('● paused')
    if idle:
        time.sleep(0.3)
        db = sqlite3.connect(glob.glob(sys.argv[2] + '/.brain/context/*.sqlite')[0])
        db.execute("CREATE TRIGGER broken BEFORE INSERT ON live_document_revisions BEGIN SELECT RAISE(ABORT, 'the disk went away'); END")
        db.commit(); db.close()
    os.write(fd, idle or b'hello\r')
    until('● session failed')
    # A short message with the same words was drawn over the header for three seconds.
    if re.search('(the run|resume|pause) failed', seen): print('THE HEADER WAS COVERED'); sys.exit(1)
    if sys.argv[3] != 'try the keys':
        os.write(fd, b'\x03')
        until('press ^c again to leave')
        os.write(fd, b'\x03')
        until('cause: Error: the disk went away')
        print('LEFT WITH', os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
        sys.exit(0)
    until('The session failed, and the agent has stopped: the disk went away.')
    os.write(fd, b'kept words\r')
    until('not sent: the session failed')
    # The context view opens on what it last showed.
    start = len(seen)
    os.write(fd, b'\x0f')
    until('one letter lands')
    os.write(fd, b'x')
    until('Work in this loop:')
    os.write(fd, b'\x0f')
    until('one letter lands')
    os.write(fd, b'c')
    until('kept words')
    # The first ctrl+c only clears the words that were kept. The view opened after it shows that it was taken.
    start = len(seen)
    os.write(fd, b'\x03')
    os.write(fd, b'\x0f')
    until('one letter lands')
    if 'press ^c again' in seen[start:]: print('THE WORDS WERE LOST'); sys.exit(1)
    os.write(fd, b'c')
    os.write(fd, b'\x03')
    until('press ^c again to leave')
    os.write(fd, b'\x03')
    until('cause: Error: the disk went away')
    print('LEFT WITH', os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
finally:
    try: os.kill(pid, signal.SIGKILL)
    except ProcessLookupError: pass
`;

const calls = (res, name, args) => {
  const call = { index: 0, id: `call-${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } };
  res.end(`${frame({ delta: { role: "assistant", tool_calls: [call] } })}${frame({ delta: {}, finish_reason: "tool_calls" })}data: [DONE]\n\n`);
};

const breakStore = (context) => store(context, "CREATE TRIGGER broken BEFORE INSERT ON live_document_revisions BEGIN SELECT RAISE(ABORT, 'the disk went away'); END");

/** The agent runs a command that is still running when it is paused. */
const longCommand = (res) => calls(res, "bash", { command: "sleep 15" });

/** The store fails in the middle of an answer. */
const broken = (res, context) => {
  breakStore(context);
  // The answer never ends: only the failure can end the run.
  const more = setInterval(() => res.write(frame({ delta: { role: "assistant", content: "words " } })), 50);
  res.on("close", () => clearInterval(more));
};

/** The agent rests for a second, wakes by itself, and then the store fails: no line waits for that run. */
const brokenAlone = () => {
  let rested = false;
  return (res, context) => {
    if (rested) breakStore(context);
    calls(res, "sleep", rested ? {} : { seconds: 1 });
    rested = true;
  };
};

/** A project whose fake model runs `answer(res, context)`; `run` starts the real program with its input held open. */
const project = async (answer, scenario) => {
  const home = mkdtempSync(join(tmpdir(), "carto-failed-home-"));
  const root = mkdtempSync(join(tmpdir(), "carto-failed-project-"));
  const context = join(root, ".brain", "context");
  const server = createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "Swift", context_length: 32000 }] }));
      return;
    }
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      answer(res, context);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const children = [];
  const run = async (line, { readerLeaves = false } = {}) => {
    const child = spawn(process.execPath, ["bin/carto.mjs", "--headless", "--root", root], {
      cwd: process.cwd(), env: { ...process.env, CARTO_HOME: home }, stdio: ["pipe", readerLeaves ? "pipe" : "ignore", "pipe"],
    });
    children.push(child);
    if (readerLeaves) child.stdout.once("data", () => { child.stdout.destroy(); child.stdin.end(); });
    let errors = "";
    child.stderr.on("data", (part) => { errors += part; });
    child.stdin.write(`${line}\n`);
    const code = await new Promise((resolve) => {
      child.on("close", resolve);
      setTimeout(resolve, 8_000, "still alive").unref();
    });
    return { code, errors };
  };
  // The workspace in a real terminal: `hello` is sent, and no key is pressed until it says that the session has failed.
  const terminal = (then = "try the keys") => new Promise((resolve) => {
    execFile("python3", ["-c", TERMINAL, process.execPath, root, then], { env: { ...process.env, CARTO_HOME: home, TERM: "xterm-256color" } },
      (error, stdout, stderr) => resolve({ missing: error?.code === "ENOENT", output: stdout + stderr }));
  });
  try {
    await saveGlobalConfig({ version: 1, model: "llama-swap/Swift", llamaSwapEndpoint: `http://127.0.0.1:${server.address().port}/v1` }, home);
    await scenario(run, context, terminal, root);
  } finally {
    for (const child of children) child.kill("SIGKILL");
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    chmodSync(context, 0o755);
    rmSync(home, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
};

const store = (context, sql) => {
  const db = new DatabaseSync(join(context, readdirSync(context).find((file) => file.endsWith(".sqlite"))));
  try { db.exec(sql); } finally { db.close(); }
};

describe("a failed session", { concurrency: true }, () => {
  // Breaks caught: a failed session leaves the process alive and silent while its input is held open (VESSEL,
  // 2026-12-22, 12 minutes), when a line was being answered, when the agent worked on its own, or when its own collapse
  // could not build the next generation; the cause is not said.
  test("headless ends with exit code 1 and names the cause when its session fails, with the input still open", { timeout: 24_000 }, async () => {
    await Promise.all([
      project(broken, async (run) => {
        const answering = await run("hello");
        assert.equal(answering.code, 1, answering.errors);
        assert.match(answering.errors, /carto: Session failed after a storage error[^\n]*\n {2}cause: Error: the disk went away\n\s+at /);
      }),
      project(brokenAlone(), async (run) => {
        const alone = await run("hello");
        assert.equal(alone.code, 1, alone.errors);
        assert.match(alone.errors, /cause: Error: the disk went away/);
      }),
      project((res, context) => {
        chmodSync(context, 0o555);
        calls(res, "collapse", { message: "tidy", next: "go on", keep: [], archive: [] });
      }, async (run) => {
        const collapse = await run("hello");
        assert.equal(collapse.code, 1, collapse.errors);
        assert.match(collapse.errors, /carto: Session failed[^\n]*\n {2}cause: Error: EACCES/);
      }),
    ]);
  });

  // Breaks caught: the workspace goes on showing "working" after the session failed and says nothing; a message sent
  // then is lost; leaving hides the cause; a note about the message that was being answered covers the header.
  test("the workspace says at once that its session failed, keeps a message sent then, and leaves with the cause", { timeout: 20_000 }, async (t) => {
    if (process.platform === "win32") return t.skip("POSIX PTYs are unavailable on Windows");
    await Promise.all([[brokenAlone(), "try the keys"], [broken, "leave"], [() => undefined, "idle, a message"], [() => undefined, "idle, resume"], [longCommand, "paused, go on"]].map(([answer, then]) => project(answer, async (_run, _context, terminal) => {
      const { missing, output } = await terminal(then);
      if (missing) return t.skip("python3 is needed for the POSIX PTY test");
      assert.match(output, /LEFT WITH 1/);
    })));
  });

  // Break caught: the first message the agent sends after the reader left ends Carto in the middle of the run.
  test("a run goes on when whoever read the output has gone", { timeout: 20_000 }, async () => {
    let round = 0;
    const steps = [["chat", { text: "nobody hears this" }], ["bash", { command: "echo done > went-on.txt" }], ["sleep", {}]];
    await project((res) => {
      calls(res, ...steps[Math.min(round++, steps.length - 1)]);
    }, async (run, _context, _terminal, root) => {
      const { code, errors } = await run("hello", { readerLeaves: true });
      assert.equal(code, 0, errors);
      assert.equal(readFileSync(join(root, "went-on.txt"), "utf8"), "done\n");
    });
  });

  // Break caught: `/quit` ends the process before a slow reader has taken what was written.
  test("`/quit` delivers everything to a reader that starts late", { timeout: 20_000 }, async (t) => {
    if (process.platform === "win32") return t.skip("a POSIX shell is needed");
    const home = mkdtempSync(join(tmpdir(), "carto-slow-home-"));
    const root = mkdtempSync(join(tmpdir(), "carto-slow-project-"));
    try {
      await saveGlobalConfig({ version: 1, model: "llama-swap/Swift", llamaSwapEndpoint: "http://127.0.0.1:9/v1" }, home);
      // More than a pipe holds, and nobody takes any of it before Carto has started on the lines.
      const script = `"$0" bin/carto.mjs --headless --root "$1" | (read started <&3; cat)`;
      const child = spawn("sh", ["-c", script, process.execPath, root], { env: { ...process.env, CARTO_HOME: home }, stdio: ["pipe", "pipe", "inherit", "pipe"] });
      let output = "";
      child.stdout.on("data", (part) => { output += part; });
      const ended = new Promise((resolve) => { child.on("close", resolve); });
      // The input stays open: `/quit` ends Carto, not the end of its input.
      child.stdin.write(`/mode read-only\n${"/help\n".repeat(150)}/quit\n`);
      while (!existsSync(join(root, ".brain", "settings.json"))) await new Promise((resolve) => setTimeout(resolve, 10));
      await new Promise((resolve) => setTimeout(resolve, 200));
      child.stdio[3].end("now\n");
      await ended;
      assert.equal(output.split("/quit      end the session").length - 1, 151, "one at the start and one for each /help");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });
});
