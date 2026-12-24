/**
 * The terminal bell (§8): the workspace rings it once when Carto goes from working to waiting for the person.
 * The real program runs in a real terminal, because the bell is a byte that must reach it outside every sequence.
 */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { saveGlobalConfig } from "../dist/runtime/config.js";

const frame = (choice) => `data: ${JSON.stringify({ choices: [{ index: 0, finish_reason: null, ...choice }] })}\n\n`;

// Every bell is listed with the number of requests the model had received when the terminal got it: `BELLS [3]` is one
// bell, after the third request. A BEL that ends a control sequence (a title, a link, a copy) is not a bell.
// A scenario ends by drawing the screen again while Carto waits: no bell may follow.
const TERMINAL = String.raw`
import fcntl, glob, os, pty, re, select, signal, sqlite3, struct, sys, termios, time
node, root, scenario, counter, go = sys.argv[1:6]
pid, fd = pty.fork()
if pid == 0:
    os.execv(node, [node, 'bin/carto.mjs', '--root', root])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 30, 160, 0, 0))
STRING = re.compile(r'\x1b[\]_PX^][^\x07\x1b]*(?:\x07|\x1b\\)')
OPEN = re.compile(r'\x1b(?:[\]_PX^]|$)')
seen, tail, start, rang, deadline = '', '', 0, [], time.monotonic() + 14
requests = lambda: os.path.getsize(counter) if os.path.exists(counter) else 0
def read(wait):
    global seen, tail
    if not select.select([fd], [], [], max(0, wait))[0]: return False
    try: chunk = os.read(fd, 65536)
    except OSError: chunk = b''
    if not chunk: print('CLOSED', rang); sys.exit(1)
    text = STRING.sub('', tail + chunk.decode('utf8', 'replace'))
    cut = OPEN.search(text)
    text, tail = (text, '') if cut is None else (text[:cut.start()], text[cut.start():])
    rang.extend(requests() for _ in range(text.count('\x07')))
    seen += re.sub(r'\x1b\[[0-9;?]*[a-zA-Z]', '', text)
    return True
def until(what):
    met = what if callable(what) else lambda: what in seen[start:]
    while not met():
        if not read(deadline - time.monotonic()):
            print('NOT MET:', what if isinstance(what, str) else 'a condition', 'BELLS', rang, 'REQUESTS', requests(), 'AFTER', seen[-1200:]); sys.exit(1)
def mark():
    global start
    start = len(seen)
def linger(seconds):
    end = time.monotonic() + seconds
    while time.monotonic() < end: read(end - time.monotonic())
key = lambda data: os.write(fd, data)
try:
    until('message')
    key(b'hello\r')
    if scenario == 'rests':
        until(lambda: len(rang) > 0)
        key(b'tidy\r'); until('collapse stopped'); until(lambda: len(rang) > 1)
        key(b'by hand\r'); until(lambda: requests() == 5); until('· running')
    elif scenario == 'own acts':
        until('· running')
        key(b'\x18'); until('interrupt sent'); linger(0.3)
        key(b'again\r'); until(lambda: requests() == 2)
        key(b'\x1b[Z'); until('send mode: after the run')
        key(b'more\r'); until('you · sends after the run'); mark()
        open(go, 'w').close()
        until(lambda: requests() == 3); until('· running')
        key(b'\x16'); until('● paused'); linger(0.3)
        key(b'last\r'); until(lambda: requests() == 4 and len(rang) > 0)
    elif scenario == 'failures':
        until('the model did not answer'); until(lambda: len(rang) > 0)
        db = sqlite3.connect(glob.glob(root + '/.brain/context/*.sqlite')[0])
        db.execute("CREATE TRIGGER broken BEFORE INSERT ON live_document_revisions BEGIN SELECT RAISE(ABORT, 'the disk went away'); END")
        db.commit(); db.close()
        key(b'again\r'); until('● session failed'); until(lambda: len(rang) > 1)
    # The screen is drawn again, and Carto keeps waiting: no bell may follow.
    key(b'\x0f'); until('one letter lands'); key(b'x')
    # In the Context view the key c collapses by hand: it stops the run, and the agent does not start again.
    if scenario == 'rests': key(b'c'); until('collapsed and rebuilt')
    linger(0.5)
    print('BELLS', rang)
finally:
    try: os.kill(pid, signal.SIGKILL)
    except ProcessLookupError: pass
`;

const calls = (res, name, args) => {
  const call = { index: 0, id: `call-${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } };
  res.end(`${frame({ delta: { role: "assistant", tool_calls: [call] } })}${frame({ delta: {}, finish_reason: "tool_calls" })}data: [DONE]\n\n`);
};
const rest = (res) => calls(res, "sleep", {});
const longCommand = (res) => calls(res, "bash", { command: "sleep 15" });

/** A project whose fake model answers request `n` with `answer(res, n, paths)`. */
const project = async (answer, scenario) => {
  const home = mkdtempSync(join(tmpdir(), "carto-bell-home-"));
  const root = mkdtempSync(join(tmpdir(), "carto-bell-project-"));
  const paths = { counter: join(home, "requests"), go: join(home, "go") };
  const server = createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "Swift", context_length: 32000 }] }));
      return;
    }
    req.resume();
    req.on("end", () => {
      appendFileSync(paths.counter, ".");
      answer(res, statSync(paths.counter).size, paths);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const env = { ...process.env, CARTO_HOME: home, TERM: "xterm-256color" };
  const children = [];
  const terminal = (then) => new Promise((resolve) => {
    execFile("python3", ["-c", TERMINAL, process.execPath, root, then, paths.counter, paths.go], { env },
      (error, stdout, stderr) => resolve({ missing: error?.code === "ENOENT", output: stdout + stderr }));
  });
  const headless = (lines) => new Promise((resolve) => {
    const child = spawn(process.execPath, ["bin/carto.mjs", "--headless", "--root", root], { cwd: process.cwd(), env, stdio: ["pipe", "pipe", "pipe"] });
    children.push(child);
    let output = "";
    child.stdout.on("data", (part) => { output += part; });
    child.stderr.on("data", (part) => { output += part; });
    child.on("close", (code) => resolve({ code, output }));
    child.stdin.end(lines);
  });
  try {
    await saveGlobalConfig({ version: 1, model: "llama-swap/Swift", llamaSwapEndpoint: `http://127.0.0.1:${server.address().port}/v1` }, home);
    await scenario({ terminal, headless });
  } finally {
    for (const child of children) child.kill("SIGKILL");
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(home, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
};

const ok = (res) => res.writeHead(200, { "content-type": "text/event-stream" });

/** What the fake model answers to request `n`, for each thing the person does in the terminal. */
const SCENARIOS = {
  // A timed rest, a rest for good, then a collapse of the agent, and a second one at once that Carto stops (§4).
  rests: (res, n) => {
    ok(res);
    if (n === 1) calls(res, "sleep", { seconds: 1 });
    else if (n === 2) rest(res);
    else if (n < 5) calls(res, "collapse", { message: "tidy", next: "go on", keep: [], archive: [] });
    else longCommand(res);
  },
  "own acts": (res, n, paths) => {
    ok(res);
    if (n === 1 || n === 3) return longCommand(res);
    if (n > 3) return rest(res);
    // The answer to `again` waits until `more` is queued behind it.
    const held = setInterval(() => { if (existsSync(paths.go)) { clearInterval(held); rest(res); } }, 20);
    res.on("close", () => clearInterval(held));
  },
  failures: (res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "no such key" } }));
  },
};

describe("the terminal bell", { concurrency: true }, () => {
  // Breaks caught, by the bells each terminal must get:
  // - rests: a bell when Carto starts, at a rest that ends by itself, at the agent's collapse, or at a collapse by hand
  //   that stops a run; no bell when a run that nobody's message started ends in a rest for good, or when Carto stops
  //   a collapse and waits.
  // - own acts: a bell for a stop or a pause of the person; a bell between a run and the message queued behind it; no
  //   bell for the answer to a message sent after a stop or during a pause.
  // - failures: no bell for a run that fails, or for a session that fails at the person's next message (the store is
  //   broken before it is sent, so there is no second request).
  // In all three: a second bell while Carto keeps waiting and the screen is drawn again.
  test("the workspace rings once when Carto comes to wait for the person, and not for a rest that ends, a collapse or the person's own acts", { timeout: 20_000 }, async (t) => {
    if (process.platform === "win32") return t.skip("POSIX PTYs are unavailable on Windows");
    const bells = { rests: "[2, 4]", "own acts": "[4]", failures: "[1, 1]" };
    await Promise.all(Object.entries(SCENARIOS).map(([name, answer]) => project(answer, async ({ terminal }) => {
      const { missing, output } = await terminal(name);
      if (missing) return t.skip("python3 is needed for the POSIX PTY test");
      assert.equal(output, `BELLS ${bells[name]}\n`, name);
    })));
  });

  // Break caught: the bell reaches headless Carto, whose output a program reads.
  test("headless rings no bell", { timeout: 20_000 }, async () => {
    await project((res) => { ok(res); rest(res); }, async ({ headless }) => {
      const { code, output } = await headless("hello\n/quit\n");
      assert.equal(code, 0, output);
      assert.match(output, /carto ·/);
      assert.ok(!output.includes("\x07"), JSON.stringify(output));
    });
  });
});
