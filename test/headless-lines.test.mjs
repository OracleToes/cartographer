import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { describe, test } from "node:test";

import { openBrain } from "../dist/runtime/brain-store.js";
import { runHeadless } from "../dist/runtime/headless.js";
import { configuredModels } from "../dist/runtime/llama-swap-model.js";

const chunk = (delta, finish_reason = null) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "Lines", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
const call = (res, name, args) => {
  res.end(`${chunk({ role: "assistant", tool_calls: [{ index: 0, id: `c${Math.random()}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })}${chunk({}, "tool_calls")}data: [DONE]\n\n`);
};

/** Headless Carto on a model server the test answers for: each request waits until the test takes it. */
async function carto(scenario) {
  const root = mkdtempSync(join(tmpdir(), "carto-lines-"));
  mkdirSync(join(root, ".brain"));
  let brain = await openBrain(":memory:");
  const requests = [];
  let wake = () => undefined;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (part) => { body += part; });
    req.on("end", () => {
      if (req.method !== "POST") return res.end(JSON.stringify({ data: [{ id: "Lines" }] }));
      res.writeHead(200, { "content-type": "text/event-stream" });
      requests.push({ body, res });
      wake();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  let text = "";
  const sink = () => new Writable({ write(part, _encoding, done) { text += part; wake(); done(); } });
  const until = async (ready, what) => {
    const late = setTimeout(() => wake(new Error(`not seen: ${what}\n${text.split("end the session").at(-1)}`)), 5_000);
    try {
      for (;;) {
        const found = ready();
        if (found) return found;
        await new Promise((resolve, reject) => { wake = (error) => (error ? reject(error) : resolve()); });
      }
    } finally { clearTimeout(late); }
  };
  const input = new PassThrough();
  const model = { provider: "llama-swap", modelId: "Lines" };
  const models = configuredModels({ version: 1, model: "llama-swap/Lines", llamaSwapEndpoint: `http://127.0.0.1:${server.address().port}/v1` }, model);
  const done = runHeadless({ root, brain, models, model, input, output: sink(), error: sink(), resetProjectBrain: async () => {
    await brain.close();
    // As the program does: the conversation goes with the Brain.
    rmSync(join(root, ".brain"), { recursive: true, force: true });
    mkdirSync(join(root, ".brain"));
    brain = await openBrain(":memory:");
    return { brain };
  } });
  let taken = 0;
  try {
    await scenario({
      send: (...lines) => input.write(`${lines.join("\n")}\n`),
      request: async () => { const index = taken++; return until(() => requests[index], `request ${index + 1}`); },
      requests: () => requests.length,
      sees: (words) => until(() => text.includes(words), words),
      text: () => text,
      said: async () => (await brain.read()).chat.map((record) => record.text),
      end: () => input.end(),
      ended: () => Promise.race([done, new Promise((_, reject) => { setTimeout(() => reject(new Error(`Carto did not end after ${requests.length} requests\n${text.split("end the session").at(-1)}`)), 5_000).unref(); })]),
    });
  } finally {
    input.end("/quit\n");
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    // A Carto that hangs must fail its test, not keep the suite waiting.
    await Promise.race([done.catch(() => undefined), new Promise((resolve) => { setTimeout(resolve, 5_000).unref(); })]);
    await brain.close();
    rmSync(root, { recursive: true, force: true });
  }
}

describe("headless reads lines while the agent works", { concurrency: true }, () => {
  // Break caught: a steer waits until the whole run is over (VESSEL, 2026-12-22: 40 minutes).
  test("`/steer` reaches the run at its next step; a message and `/quit` wait for its end, in order", async () => {
    await carto(async ({ send, request, ended, requests }) => {
      send("start the work");
      const first = await request();
      send("PLAIN_LINE", "/steer STEER_LINE", "/quit");
      // The steer is admitted before the step it is to be read after has ended.
      await new Promise((resolve) => { setTimeout(resolve, 150); });
      call(first.res, "bash", { command: "echo step" });
      const second = await request();
      assert.match(second.body, /STEER_LINE/);
      assert.doesNotMatch(second.body, /PLAIN_LINE/, "an ordinary message waits");
      call(second.res, "sleep", {});
      const third = await request();
      assert.match(third.body, /PLAIN_LINE/);
      call(third.res, "sleep", {});
      assert.equal(await ended(), 0);
      assert.equal(requests(), 3);
    });
  });

  // Break caught: `/pause` is read when nothing is left to pause, or what waited goes out during the pause.
  test("`/pause` holds a reply in its stream, keeps what waits, and `/pause off` lets both go on", async () => {
    await carto(async ({ send, request, sees, requests, ended }) => {
      send("start the work");
      const first = await request();
      first.res.write(chunk({ role: "assistant", content: "Part one " }));
      send("WAITING_LINE");
      await new Promise((resolve) => { setTimeout(resolve, 100); });
      send("/pause on", "/jobs");
      await sees("/pause off lets it continue");
      await sees("no persistent jobs");
      send("/pause off");
      await sees("on again");
      call(first.res, "sleep", {});
      const second = await request();
      assert.match(second.body, /WAITING_LINE/);
      assert.match(second.body, /Part one/, "the held reply was kept");
      call(second.res, "sleep", {});
      send("/quit");
      assert.equal(await ended(), 0);
      assert.equal(requests(), 2);
    });
  });

  // Breaks caught: what waits goes out during the pause; `/pause off` leaves the work the pause cut off lying, so a
  // `/quit` behind it ends Carto with the message unanswered.
  test("a pause between two steps ends the run; `/pause off` starts it again, and then what waited is sent", async () => {
    await carto(async ({ send, request, sees, requests, ended }) => {
      send("start the work", "WAITING_LINE");
      call((await request()).res, "bash", { command: "sleep 20" });
      await new Promise((resolve) => { setTimeout(resolve, 150); });
      send("/pause on");
      await sees("the agent is interrupted where it stands");
      await new Promise((resolve) => { setTimeout(resolve, 200); });
      assert.equal(requests(), 1, "nothing goes out during the pause");
      send("/pause off", "/quit");
      const second = await request();
      assert.doesNotMatch(second.body, /WAITING_LINE/, "the work goes on first");
      call(second.res, "sleep", {});
      const third = await request();
      assert.match(third.body, /WAITING_LINE/);
      call(third.res, "sleep", {});
      assert.equal(await ended(), 0);
    });
  });

  // Break caught: the end of the pause also starts the agent by itself, and the message or the steer comes only after that.
  for (const lines of [["NEW_LINE"], ["/steer NEW_LINE", "/pause off"]]) {
    test(`${lines.join(" and ")} after a pause that ended the run is the next thing the agent reads`, async () => {
      await carto(async ({ send, request, sees, requests, ended }) => {
        send("start the work");
        call((await request()).res, "bash", { command: "sleep 20" });
        await new Promise((resolve) => { setTimeout(resolve, 150); });
        send("/pause");
        await sees("the agent is interrupted where it stands");
        send(...lines, "/quit");
        const next = await request();
        assert.match(next.body, /NEW_LINE/);
        call(next.res, "sleep", {});
        assert.equal(await ended(), 0);
        assert.equal(requests(), 2);
      });
    });
  }

  // Break caught: the line behind a run that a steer started was taken from the queue early, and went out in the pause.
  for (const line of ["WAITING_LINE", "/collapse", "/quit"]) {
    test(`a pause also holds ${line} behind a run that a steer started`, async () => {
      await carto(async ({ send, request, sees, text, requests, ended }) => {
        send("/steer STEER_LINE");
        call((await request()).res, "bash", { command: "sleep 20" });
        send(line);
        await new Promise((resolve) => { setTimeout(resolve, 150); });
        send("/pause on");
        await sees("the agent is interrupted where it stands");
        await new Promise((resolve) => { setTimeout(resolve, 200); });
        assert.equal(requests(), 1);
        assert.doesNotMatch(text(), /context collapsed/);
        send("/pause off", "/quit");
        call((await request()).res, "sleep", {});
        if (line === "WAITING_LINE") call((await request()).res, "sleep", {});
        assert.equal(await ended(), 0);
        if (line === "/collapse") assert.match(text(), /context collapsed/);
      });
    });
  }

  // Break caught: a steer waits behind a message, because nothing says that the agent's own run is a run to steer.
  // And: the message is kept only in memory until that run ends, so it is lost when Carto is killed.
  test("a steer goes past a waiting message to a run that the agent started itself, and both are stored at once", async () => {
    await carto(async ({ send, request, said, ended }) => {
      send("start the work");
      call((await request()).res, "sleep", { seconds: 1 });
      const own = await request();
      send("WAITING_LINE", "/steer STEER_LINE", "/quit");
      await new Promise((resolve) => { setTimeout(resolve, 150); });
      const stored = await said();
      assert.ok(stored.includes("WAITING_LINE") && stored.includes("STEER_LINE"), stored.join(" | "));
      call(own.res, "bash", { command: "echo step" });
      const next = await request();
      assert.match(next.body, /STEER_LINE/);
      assert.doesNotMatch(next.body, /WAITING_LINE/);
      call(next.res, "sleep", {});
      const last = await request();
      assert.match(last.body, /WAITING_LINE/);
      call(last.res, "sleep", {});
      assert.equal(await ended(), 0);
    });
  });

  // Break caught: `/use` waits for a moment to place the skill's page, and nothing behind it is heard until then.
  test("`/pause` acts at once behind a `/use` line sent during a run the agent started itself", async () => {
    await carto(async ({ send, request, sees, ended }) => {
      send("start the work");
      call((await request()).res, "sleep", { seconds: 1 });
      const own = await request();
      own.res.write(chunk({ role: "assistant", content: "Part one " }));
      send("/use running-apps WAITING_LINE");
      await new Promise((resolve) => { setTimeout(resolve, 150); });
      send("/pause");
      await sees("held in its stream");
      send("/pause off", "/quit");
      await sees("on again");
      call(own.res, "sleep", {});
      const last = await request();
      assert.match(last.body, /WAITING_LINE/);
      call(last.res, "sleep", {});
      assert.equal(await ended(), 0);
    });
  });

  // Break caught: a message that waited for a run the agent started itself went out when the pause ended that run.
  test("a pause also holds a message behind a run the agent started itself", async () => {
    await carto(async ({ send, request, sees, requests, ended }) => {
      send("start the work");
      call((await request()).res, "sleep", { seconds: 1 });
      call((await request()).res, "bash", { command: "sleep 20" });
      send("WAITING_LINE");
      await new Promise((resolve) => { setTimeout(resolve, 150); });
      send("/pause on");
      await sees("the agent is interrupted where it stands");
      await new Promise((resolve) => { setTimeout(resolve, 200); });
      assert.equal(requests(), 2);
      send("/pause off", "/quit");
      const last = await request();
      assert.match(last.body, /WAITING_LINE/);
      call(last.res, "sleep", {});
      assert.equal(await ended(), 0);
    });
  });

  // Break caught: `/pause` right behind `/resume` says it is on, and the agent works all the same.
  test("`/pause` right behind `/resume` holds, and `/resume` starts the agent again", async () => {
    await carto(async ({ send, request, sees, requests, ended }) => {
      send("start the work");
      call((await request()).res, "bash", { command: "sleep 20" });
      await new Promise((resolve) => { setTimeout(resolve, 150); });
      send("/pause", "/resume", "/pause", "/jobs");
      await sees("J1 ");
      // The agent may have asked in between; then that request was cut off.
      const before = requests();
      await new Promise((resolve) => { setTimeout(resolve, 200); });
      assert.equal(requests(), before);
      send("/resume", "/quit");
      for (let cut = 1; cut < before; cut += 1) await request();
      call((await request()).res, "sleep", {});
      assert.equal(await ended(), 0);
    });
  });

  // Break caught: a command with an argument, typed during a pause, is dropped without a word.
  test("during a pause `/model` changes the model, and a line that only looks like a command goes to the agent", async () => {
    await carto(async ({ send, request, sees, ended }) => {
      send("/pause", "/model nothing-of-the-kind");
      await sees("run /model to list indexed models");
      send("/jobs of the LOOKALIKE kind", "/quit");
      const first = await request();
      assert.match(first.body, /LOOKALIKE/);
      call(first.res, "sleep", {});
      assert.equal(await ended(), 0);
    });
  });

  // Break caught: a line between the question and the confirmation did not call the wipe off.
  for (const between of ["/pause", "/pause x", "/steer STEER_LINE", "/steer", "/scratch clear", "/scratch confirm", "/jobs"]) {
    test(`${between} between \`/wipe\` and \`/wipe confirm\` cancels the wipe`, async () => {
      await carto(async ({ send, request, sees, text, ended }) => {
        send("/wipe", between, "/wipe confirm", "/quit");
        if (between === "/steer STEER_LINE") call((await request()).res, "sleep", {});
        await sees("(wipe cancelled)");
        assert.equal(await ended(), 0);
        assert.match(text(), /run \/wipe first; confirmation was not armed/);
        assert.doesNotMatch(text(), /fresh session ready/);
      });
    });
  }

  test("`/wipe` between `/scratch clear` and `/scratch confirm` cancels the clear", async () => {
    await carto(async ({ send, sees, text, ended }) => {
      send("/scratch clear", "/wipe", "/scratch confirm", "/quit");
      await sees("(scratch clear cancelled)");
      assert.equal(await ended(), 0);
      assert.match(text(), /run \/scratch clear first; confirmation was not armed/);
      assert.doesNotMatch(text(), /the folder is empty again/);
    });
  });

  // Break caught: a line that acts at once during a run came before the question it had to call off.
  for (const between of ["/steer STEER_LINE", "/steer", "/pause x", "/resume"]) {
    test(`${between} during a run cancels a wipe that still waits for the run to end`, async () => {
      await carto(async ({ send, request, sees, text, ended }) => {
        send("start the work");
        const first = await request();
        send("/wipe", between, "/wipe confirm", "/quit");
        await new Promise((resolve) => { setTimeout(resolve, 100); });
        call(first.res, "sleep", {});
        // These two start a run of their own when their turn comes.
        if (between === "/steer STEER_LINE" || between === "/resume") call((await request()).res, "sleep", {});
        await sees("(wipe cancelled)");
        assert.equal(await ended(), 0);
        assert.doesNotMatch(text(), /fresh session ready/);
      });
    });
  }

  test("`/wipe confirm` right after `/wipe` wipes, once", async () => {
    await carto(async ({ send, sees, text, ended }) => {
      send("/wipe", "", "/wipe confirm", "/wipe confirm", "/quit");
      await sees("fresh session ready");
      assert.equal(await ended(), 0);
      assert.equal(text().split("fresh session ready").length, 2);
      assert.match(text(), /confirmation was not armed/, "the second confirmation has no question");
    });
  });

  // Break caught: the wipe waited for a message that waited for the held run, and Carto hung for good.
  test("a wipe during a pause of a run the agent started itself drops the message behind it", async () => {
    await carto(async ({ send, request, sees, ended }) => {
      send("start the work");
      call((await request()).res, "sleep", { seconds: 1 });
      (await request()).res.write(chunk({ role: "assistant", content: "Part one " }));
      await new Promise((resolve) => { setTimeout(resolve, 100); });
      send("WAITING_LINE");
      await new Promise((resolve) => { setTimeout(resolve, 100); });
      send("/pause", "/steer STEER_LINE", "/wipe", "/wipe confirm");
      await sees("2 waiting lines are dropped");
      await sees("fresh session ready");
      send("NEW_LINE", "/quit");
      const fresh = await request();
      assert.match(fresh.body, /NEW_LINE/);
      assert.doesNotMatch(fresh.body, /WAITING_LINE|STEER_LINE/);
      call(fresh.res, "sleep", {});
      assert.equal(await ended(), 0);
    });
  });

  // Break caught: a reply held by a pause keeps Carto alive with nobody left to end the pause.
  for (const how of ["/quit", "the end of the input"]) {
    test(`${how} during a pause lets go of the held reply and ends Carto`, async () => {
      await carto(async ({ send, end, request, requests, sees, ended }) => {
        send("start the work");
        (await request()).res.write(chunk({ role: "assistant", content: "Part one " }));
        await new Promise((resolve) => { setTimeout(resolve, 100); });
        send("/pause on");
        await sees("held in its stream");
        if (how === "/quit") send("/quit"); else end();
        assert.equal(await ended(), 0);
        assert.equal(requests(), 1, "the reply is not asked for again");
      });
    });
  }

  // Break caught: a message that waits behind a run the agent started itself blocks the pause sent after it.
  test("`/pause` and `/steer` reach a run that follows a collapse on the agent's own time, past a waiting message", async () => {
    await carto(async ({ send, request, sees, ended }) => {
      send("start the work");
      call((await request()).res, "sleep", { seconds: 1 });
      call((await request()).res, "collapse", { message: "a step is done", next: "go on", keep: [], archive: [] });
      const own = await request();
      await sees("context collapsed and rebuilt");
      own.res.write(chunk({ role: "assistant", content: "Part one " }));
      await new Promise((resolve) => { setTimeout(resolve, 100); });
      send("WAITING_LINE", "/pause on");
      await sees("held in its stream");
      send("/steer STEER_LINE", "/pause off");
      await sees("on again");
      call(own.res, "bash", { command: "echo step" });
      const next = await request();
      assert.match(next.body, /STEER_LINE/);
      assert.doesNotMatch(next.body, /WAITING_LINE/);
      call(next.res, "sleep", {});
      const last = await request();
      assert.match(last.body, /WAITING_LINE/);
      call(last.res, "sleep", {});
      send("/quit");
      assert.equal(await ended(), 0);
    });
  });

  // Breaks caught: a message ends a pause, but the next `/pause` says it is on already; what was steered before the pause
  // is lost when `/quit` ends it.
  test("a message ends a pause for good, and a steer sent before a pause is answered before `/quit`", async () => {
    await carto(async ({ send, request, sees, ended }) => {
      const part = async () => {
        const next = await request();
        next.res.write(chunk({ role: "assistant", content: "Part one " }));
        await new Promise((resolve) => { setTimeout(resolve, 100); });
        return next;
      };
      send("start the work");
      await part();
      send("/pause on", "NEW_LINE");
      await sees("the held reply ends here");
      const second = await part();
      assert.match(second.body, /NEW_LINE/);
      send("/steer STEER_LINE", "/pause", "/quit");
      const third = await request();
      assert.match(third.body, /STEER_LINE/);
      call(third.res, "chat", { text: "answered the steer" });
      call((await request()).res, "sleep", {});
      await sees("carto: answered the steer");
      assert.equal(await ended(), 0);
    });
  });

  // Break caught: `/wipe` during a pause is cancelled by a message that waited, which then goes to the fresh session.
  test("a wipe during a pause is carried out at once and drops what waited", async () => {
    await carto(async ({ send, request, sees, requests, ended }) => {
      send("start the work", "WAITING_LINE");
      (await request()).res.write(chunk({ role: "assistant", content: "Part one " }));
      await new Promise((resolve) => { setTimeout(resolve, 100); });
      send("/pause on", "/wipe", "/wipe confirm", "NEW_LINE", "/quit");
      await sees("1 waiting line is dropped");
      await sees("fresh session ready");
      const fresh = await request();
      assert.match(fresh.body, /NEW_LINE/);
      assert.doesNotMatch(fresh.body, /WAITING_LINE/);
      call(fresh.res, "sleep", {});
      assert.equal(await ended(), 0);
      assert.equal(requests(), 2);
    });
  });

  // Breaks caught: a steer written right behind a line overtakes it and starts a run that the line then waits for; the
  // `/collapse` in front of it stops that run, and the steer is never answered.
  for (const line of ["FIRST_LINE", "/collapse", "/resume"]) {
    test(`a steer written right behind ${line} does not overtake it`, async () => {
      await carto(async ({ send, request, requests, ended }) => {
        send("/steer EARLIER");
        call((await request()).res, "sleep", {});
        await new Promise((resolve) => { setTimeout(resolve, 100); });
        send(line, "/steer STEER_LINE", "/quit");
        let next = await request();
        if (line === "FIRST_LINE") assert.match(next.body, /FIRST_LINE/);
        await new Promise((resolve) => { setTimeout(resolve, 100); });
        if (!next.body.includes("STEER_LINE")) {
          assert.notEqual(line, "/collapse", "the first request after the collapse has the steer");
          call(next.res, "bash", { command: "echo step" });
          next = await request();
        }
        assert.match(next.body, /STEER_LINE/, "it joins the run of the line in front of it");
        call(next.res, "sleep", {});
        assert.equal(await ended(), 0);
        assert.ok(requests() <= 3);
      });
    });
  }

  // Break caught: a steer with no run to steer is lost, or Carto ends before it is answered.
  for (const how of ["/quit", "the end of the input"]) {
    test(`\`/steer\` with nothing running starts a run, and ${how} waits for it, also for one sent during a pause`, async () => {
      await carto(async ({ send, end, request, sees, ended }) => {
        const leave = () => (how === "/quit" ? send("/quit") : end());
        send("/steer", "/steer STEER_LINE");
        const first = await request();
        assert.match(first.body, /STEER_LINE/);
        assert.doesNotMatch(first.body, /\/steer STEER_LINE/);
        send("/steer JOINS_THE_RUN");
        await new Promise((resolve) => { setTimeout(resolve, 100); });
        send("/pause", "/steer SENT_IN_THE_PAUSE");
        leave();
        const second = await request();
        assert.match(second.body, /JOINS_THE_RUN/);
        call(second.res, "bash", { command: "echo step" });
        const third = await request();
        assert.match(third.body, /SENT_IN_THE_PAUSE/);
        call(third.res, "sleep", {});
        await sees("(/steer <message>)");
        assert.equal(await ended(), 0);
      });
    });
  }

  // Breaks caught: a message waits and nothing says so (VESSEL, 2026-12-24: two messages, 90 minutes); an order that is
  // out of date cannot be taken back; the list gives another order than the one in which the lines go out.
  test("a line that waits for the run is named at once, and `/waiting` lists, drops and steers it", async () => {
    await carto(async ({ send, request, sees, text, requests, ended }) => {
      send("start the work");
      const first = await request();
      send("OLD_ORDER", "SECOND_LINE", "/jobs", "THIRD_LINE", "/quit");
      await sees("(line 1 waits until the run has ended: OLD_ORDER · /waiting steer 1 sends it now, as /steer <message> does · /waiting drop 1 takes it back)");
      await sees("(line 5 waits until the run has ended: /quit · /waiting drop 5 takes it back)");
      send("/waiting drop 1", "/waiting drop 1", "/waiting steer 3", "/waiting steer 2", "/waiting drop", "/waiting");
      await sees("line 5 waits: /quit");
      const shown = text();
      assert.match(shown, /\(line 1 is dropped: OLD_ORDER\)\n\(no line 1 waits/);
      assert.match(shown, /\(line 3 stays as it is/);
      assert.match(shown, /\(line 2 is a steer now: SECOND_LINE\)\n\(\/waiting, \/waiting drop <number>/);
      assert.match(shown, /\nline 2 waits: \/steer SECOND_LINE\nline 3 waits: \/jobs\nline 4 waits: THIRD_LINE\nline 5 waits: \/quit\n/);
      assert.doesNotMatch(shown, /waits[^\n]*start the work/, "the first line went out at once");
      call(first.res, "bash", { command: "echo step" });
      const second = await request();
      assert.match(second.body, /SECOND_LINE/);
      assert.doesNotMatch(second.body, /OLD_ORDER|THIRD_LINE/);
      call(second.res, "sleep", {});
      const third = await request();
      assert.match(third.body, /THIRD_LINE/);
      assert.doesNotMatch(third.body, /OLD_ORDER/);
      call(third.res, "sleep", {});
      assert.equal(await ended(), 0);
      assert.equal(requests(), 3);
    });
  });

  // Breaks caught: behind a run that the agent started itself the session has the message already, so `/waiting` does not
  // know it; a dropped one stays in Chat, or is reported as a run that was stopped.
  for (const how of ["drop", "steer"]) {
    test(`\`/waiting ${how}\` also reaches a message that the session holds behind the agent's own run`, async () => {
      await carto(async ({ send, request, sees, text, said, ended }) => {
        send("start the work");
        call((await request()).res, "sleep", { seconds: 1 });
        const own = await request();
        send("FIRST_LINE", "SECOND_LINE");
        await sees("(line 1 waits until the run has ended: FIRST_LINE");
        await sees("(line 2 waits until the run has ended: SECOND_LINE");
        send("/waiting");
        await sees("line 1 waits: FIRST_LINE\nline 2 waits: SECOND_LINE\n");
        assert.ok((await said()).includes("FIRST_LINE"), "it is stored already");
        send(`/waiting ${how} 1`, "/quit");
        await sees(how === "drop" ? "(line 1 is dropped: FIRST_LINE)" : "(line 1 is a steer now: FIRST_LINE)");
        assert.equal((await said()).includes("FIRST_LINE"), how === "steer");
        call(own.res, "bash", { command: "echo step" });
        const next = await request();
        assert.equal(next.body.includes("FIRST_LINE"), how === "steer");
        call(next.res, "sleep", {});
        const last = await request();
        assert.match(last.body, /SECOND_LINE/);
        assert.equal(last.body.includes("FIRST_LINE"), how === "steer");
        call(last.res, "sleep", {});
        assert.equal(await ended(), 0);
        assert.doesNotMatch(text(), /the run was stopped/);
      });
    });
  }

  // Break caught: `/collapse` stops the agent's own run at once, and is said to wait for its end.
  test("`/collapse` during the agent's own run is not said to wait", async () => {
    await carto(async ({ send, request, sees, text, ended }) => {
      send("start the work");
      call((await request()).res, "sleep", { seconds: 1 });
      await request();
      send("/collapse");
      await sees("context collapsed and rebuilt");
      send("/quit");
      assert.equal(await ended(), 0);
      assert.doesNotMatch(text(), /\(line 1 waits/);
    });
  });

  // Breaks caught: after a collapse on the agent's own time the lines wait for the whole rest of the work, unsaid; the
  // line that the worker was shown already goes out although it was taken back.
  test("lines sent after a collapse on the agent's own time are named as waiting, and can be taken back", async () => {
    await carto(async ({ send, request, sees, requests, ended }) => {
      send("start the work");
      call((await request()).res, "sleep", { seconds: 1 });
      call((await request()).res, "collapse", { message: "a step is done", next: "go on", keep: [], archive: [] });
      const own = await request();
      send("/collapse", "WAITING_LINE", "/quit");
      await sees("(line 1 waits until the run has ended: /collapse");
      await sees("(line 2 waits until the run has ended: WAITING_LINE");
      send("/waiting drop all");
      await sees("(line 3 is dropped: /quit)");
      call(own.res, "sleep", {});
      send("/quit");
      assert.equal(await ended(), 0);
      assert.equal(requests(), 3);
    });
  });

  // Break caught: the question is taken back and its confirmation stays, and wipes without having asked.
  test("a `/wipe confirm` whose `/wipe` was taken back wipes nothing", async () => {
    await carto(async ({ send, request, sees, text, ended }) => {
      send("start the work");
      const first = await request();
      send("/wipe", "/wipe confirm", "/waiting drop 1", "/quit");
      await sees("(line 3 waits");
      call(first.res, "sleep", {});
      assert.equal(await ended(), 0);
      assert.match(text(), /run \/wipe first; confirmation was not armed/);
      assert.doesNotMatch(text(), /fresh session ready/);
    });
  });

  // Breaks caught: `/waiting` ends the pause or waits for its end; a steer sent during the pause cannot be taken back.
  test("`/waiting` during a pause leaves it on, and takes back a line from before it and a steer sent in it", async () => {
    await carto(async ({ send, end, request, sees, requests, ended }) => {
      send("start the work");
      const first = await request();
      first.res.write(chunk({ role: "assistant", content: "Part one " }));
      send("OLD_ORDER", "NEW_STEER");
      await sees("(line 2 waits");
      await new Promise((resolve) => { setTimeout(resolve, 100); });
      send("/pause on", "/steer OLD_STEER", "/waiting steer 2", "/waiting");
      await sees("line 1 waits: OLD_ORDER");
      await sees("line 3 waits: /steer OLD_STEER\nline 2 waits: /steer NEW_STEER\n");
      send("/waiting drop 1", "/waiting drop 3", "/pause off");
      await sees("on again — the agent goes on with its stream");
      call(first.res, "bash", { command: "echo step" });
      const second = await request();
      assert.match(second.body, /NEW_STEER/);
      assert.doesNotMatch(second.body, /OLD_ORDER|OLD_STEER/);
      end();
      call(second.res, "sleep", {});
      assert.equal(await ended(), 0);
      assert.equal(requests(), 2);
    });
  });
});
