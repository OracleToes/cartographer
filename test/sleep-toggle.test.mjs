/**
 * The per-project sleep toggle (§10): the setting, the generation's snapshot of
 * it, and what a generation whose snapshot is off is sent. Offline: the faux
 * provider scripts every response, and each case owns its project.
 */
import "./agent-reminder.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

import { openBrain } from "../dist/runtime/brain-store.js";
import { closeLiveSession, collapseLiveSession, openLiveSession, setProjectModes, submitInput } from "../dist/runtime/live-session.js";
import { readProjectSettings, writeProjectSettings } from "../dist/runtime/workspace.js";
import { carriesPlainTextNudge, plainTextNudge, withPlainTextNudge } from "../dist/domain/state-footer.js";
import { RestDoc } from "../dist/runtime/sleep-task.js";
import { createTools } from "../dist/runtime/tools.js";
import { cartoInstructions } from "../dist/runtime/carto-extension.js";
import { generationPaths, rewriteHeadSnapshot } from "../dist/runtime/collapse.js";
import { readGenerationFacts } from "../dist/runtime/projection-files.js";
import { runHeadless } from "../dist/runtime/headless.js";
import { PassThrough, Writable } from "node:stream";

const PERSON = "OracleToes";
const NOW = () => 1_700_000_000_000;

// Nothing in the fixture names sleep: a match in a request can only come from Carto.
const fixture = async () => {
  const root = mkdtempSync(join(tmpdir(), "carto-st-"));
  mkdirSync(join(root, ".brain"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "answer.ts"), "export const answer = 42;\n");
  const brain = await openBrain(":memory:");
  return { root, brain, cleanup: async () => { await brain.close(); rmSync(root, { recursive: true, force: true }); } };
};
const fauxFor = () => {
  const faux = fauxProvider({ provider: "faux-test", models: [{ id: "faux-model", contextWindow: 100_000 }] });
  const models = createModels();
  models.setProvider(faux.provider);
  // The whole request the model receives: system prompt, tools and messages.
  const requests = [];
  const factory = (build) => (context) => {
    requests.push(structuredClone({ systemPrompt: context.systemPrompt, tools: context.tools, messages: context.messages }));
    return build(context);
  };
  return { faux, models, requests, factory, ref: { provider: "faux-test", modelId: "faux-model" } };
};
const answer = (factory, parts) => factory(() => fauxAssistantMessage(parts, {}));
const call = (factory, name, args, id) => factory(() => fauxAssistantMessage([fauxToolCall(name, args, { id })], { stopReason: "toolUse" }));
const collapseCall = (factory, id) => call(factory, "collapse", { message: "Tidy and go on.", next: "Go on from the Ledger.", keep: [], archive: [] }, id);
const textOf = (message) => typeof message.content === "string" ? message.content : message.content.filter((part) => part.type === "text").map((part) => part.text).join("");
/** The system prompt and tool list as the model receives them, wherever the provider puts them. */
const systemOf = (request) => JSON.stringify({ systemPrompt: request.systemPrompt, tools: request.tools, system: request.messages.filter((message) => message.role === "system") });
const offersSleep = (request) => /"name":"sleep"/.test(systemOf(request));
const LINE = "When nothing is left to do, `sleep`.";
/** One answer with several calls in one round. */
const round = (factory, calls) => factory(() => fauxAssistantMessage(calls.map(([name, args, id]) => fauxToolCall(name, args, { id })), { stopReason: "toolUse" }));
const run = async (session, text) => (await submitInput(session, text)).wait(BACKGROUND_CONTEXT);

describe("the sleep setting", () => {
  test("defaults on, keeps off, writes only off, and refuses a value that is not a boolean", () => {
    const root = mkdtempSync(join(tmpdir(), "carto-st-"));
    try {
      const path = join(root, ".brain", "settings.json");
      assert.equal(readProjectSettings(root).sleep, true, "no file: on");
      writeProjectSettings(root, { readOnly: true });
      assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { version: 1, readOnly: true, pathScope: "strict" }, "on is not written");
      assert.equal(readProjectSettings(root).sleep, true, "a file without the key: on");
      writeProjectSettings(root, { sleep: false });
      assert.equal(JSON.parse(readFileSync(path, "utf8")).sleep, false);
      assert.equal(readProjectSettings(root).sleep, false, "off round-trips");
      assert.equal(readProjectSettings(root).readOnly, true, "the other modes are left alone");
      writeProjectSettings(root, { sleep: true });
      assert.equal("sleep" in JSON.parse(readFileSync(path, "utf8")), false, "turned back on, the key leaves the file");
      writeFileSync(path, JSON.stringify({ version: 1, sleep: "no" }));
      assert.throws(() => readProjectSettings(root), /Invalid project settings/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("the nudge names sleep only when the generation has it, and both wordings are recognised", () => {
    assert.equal(plainTextNudge(PERSON), `your last answer was plain text; ${PERSON} cannot see it — if you meant to tell them something, call chat now, else sleep`);
    assert.equal(plainTextNudge(PERSON, false), `your last answer was plain text; ${PERSON} cannot see it — if you meant to tell them something, call chat now`);
    const state = "<carto-state-delta>\nnothing new\n</carto-state-delta>";
    assert.ok(carriesPlainTextNudge(withPlainTextNudge(state, PERSON, true)));
    assert.ok(carriesPlainTextNudge(withPlainTextNudge(state, PERSON, false)));
    assert.equal(carriesPlainTextNudge(state), false);
  });

  test("an old sidecar without the key reads as on; one that cannot be read too", () => {
    const dir = mkdtempSync(join(tmpdir(), "carto-st-"));
    try {
      const path = join(dir, "g.projection.json");
      writeFileSync(path, JSON.stringify({ generation: "g", units: [] }));
      assert.deepEqual(readGenerationFacts(path), { sleep: true });
      writeFileSync(path, JSON.stringify({ generation: "g", sleep: false }));
      assert.deepEqual(readGenerationFacts(path), { sleep: false });
      assert.deepEqual(readGenerationFacts(join(dir, "missing.json")), { sleep: true });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("headless /mode sleep-off and sleep-on save the setting and say it takes effect at the next collapse", async () => {
    const env = await fixture();
    const { models, ref } = fauxFor();
    let text = "";
    const output = new Writable({ write(chunk, _encoding, callback) { text += chunk.toString(); callback(); } });
    const input = new PassThrough();
    input.end(["/mode sleep-off", "/mode", "/mode sleep-on", "/mode", "/quit"].join("\n") + "\n");
    try {
      const code = await runHeadless({ root: env.root, brain: env.brain, models, model: ref, person: PERSON, input, output, now: NOW });
      assert.equal(code, 0);
      assert.match(text, /sleep off — the agent loses it at the next collapse/);
      assert.match(text, /mode: edit · file scope: strict · sleep: on \(off at the next collapse\)/);
      assert.match(text, /sleep on — the agent gets it at the next collapse/);
      assert.match(text, /mode: edit · file scope: strict · sleep: on\n/);
      assert.equal(readProjectSettings(env.root).sleep, true);
    } finally { await env.cleanup(); }
  });

  test("the tool list and prompt the Context view shows follow the snapshot it is given", () => {
    const session = { pending: [], tree: { anchor: "/", depth: 2 }, collapseRequested: null, generation: "g", person: PERSON, readOnly: false };
    const names = (sleep) => createTools({ root: "/", brain: {}, session, ...(sleep === undefined ? {} : { sleep }) }).map((tool) => tool.name);
    assert.ok(names(undefined).includes("sleep"), "absent: on");
    assert.ok(names(true).includes("sleep"));
    assert.equal(names(false).includes("sleep"), false);
    assert.deepEqual(names(false), names(true).filter((name) => name !== "sleep"), "nothing else changes");
    assert.match(cartoInstructions(PERSON), /When nothing is left to do, `sleep`\./);
    assert.doesNotMatch(cartoInstructions(PERSON, false), /sleep/i);
    assert.match(cartoInstructions(PERSON, false), /change nothing unless asked\.\nIn read-only mode/);
  });
});

describe("a generation and its snapshot of the sleep setting", { concurrency: 4 }, () => {
  // Plain text twice in a row, then an answer with only reasoning: none ends
  // the run; each is continued. Only the last response ends it.
  const noToolAnswers = (factory) => [
    answer(factory, [fauxText("first plain answer")]),
    answer(factory, [fauxText("second plain answer")]),
    answer(factory, [fauxThinking("nothing to say")]),
  ];

  test("off: nothing the model is sent names sleep, and a no-tool answer still continues the run", async () => {
    const env = await fixture();
    writeProjectSettings(env.root, { sleep: false });
    const { faux, models, requests, factory, ref } = fauxFor();
    faux.setResponses([...noToolAnswers(factory), collapseCall(factory, "call-c1")]);
    const session = await openLiveSession({ root: env.root, brain: env.brain, models, model: ref, person: PERSON, now: NOW });
    try {
      assert.equal(session.state.sleep, false);
      assert.equal((await run(session, "look at the answer")).status, "done");
      assert.equal(requests.length, 4, "three no-tool answers, each continued, then the collapse ends the run");
      for (const [index, request] of requests.entries()) {
        assert.doesNotMatch(JSON.stringify(request), /sleep/i, `request ${index + 1} names sleep`);
      }
      assert.doesNotMatch(requests[0].systemPrompt ?? systemOf(requests[0]), /When nothing is left to do/);
      assert.match(systemOf(requests[0]), /change nothing unless asked\.\\nIn read-only mode/, "the line is gone and nothing takes its place");
      const last = requests[1].messages.at(-1);
      assert.match(textOf(last), new RegExp(`\\n\\nyour last answer was plain text; ${PERSON} cannot see it — if you meant to tell them something, call chat now$`));
      assert.ok(carriesPlainTextNudge(textOf(last)));
      // One-shot per run: the second plain answer is continued without a second nudge.
      assert.equal(requests[3].messages.filter((message) => message.role === "user" && textOf(message).includes("your last answer was plain text")).length, 1);
    } finally {
      await closeLiveSession(session).catch(() => undefined);
      await env.cleanup();
    }
  });

  test("on: the tool and the prompt line are there, a no-tool answer continues, and only sleep ends the run", async () => {
    const env = await fixture();
    const { faux, models, requests, factory, ref } = fauxFor();
    faux.setResponses([...noToolAnswers(factory), call(factory, "sleep", {}, "call-s1")]);
    const session = await openLiveSession({ root: env.root, brain: env.brain, models, model: ref, person: PERSON, now: NOW });
    try {
      assert.equal(session.state.sleep, true);
      assert.equal((await run(session, "look at the answer")).status, "done");
      assert.equal(requests.length, 4, "three no-tool answers, each continued, then sleep ends the run");
      assert.ok(offersSleep(requests[0]), "the sleep tool is offered");
      assert.ok(systemOf(requests[0]).includes(LINE), "the prompt line is there");
      assert.match(textOf(requests[1].messages.at(-1)), /call chat now, else sleep$/);
    } finally {
      await closeLiveSession(session).catch(() => undefined);
      await env.cleanup();
    }
  });

  test("off: a sleep call fails as a tool that was not offered, and nothing rests", async () => {
    const env = await fixture();
    writeProjectSettings(env.root, { sleep: false });
    const { faux, models, requests, factory, ref } = fauxFor();
    faux.setResponses([call(factory, "sleep", { seconds: 60 }, "call-s2"), collapseCall(factory, "call-c2")]);
    const session = await openLiveSession({ root: env.root, brain: env.brain, models, model: ref, person: PERSON, now: NOW });
    try {
      assert.equal((await run(session, "go")).status, "done");
      assert.equal(requests.length, 2, "the failed call did not end the run");
      const result = requests[1].messages.find((message) => message.role === "toolResult" && message.toolCallId === "call-s2");
      assert.ok(result?.isError, "the call is an error");
      assert.doesNotMatch(textOf(result), /Resting/);
      const rest = await session.harness.snapshot(RestDoc, session.conversation.id, BACKGROUND_CONTEXT);
      assert.equal(rest?.active ?? null, null, "no timed rest was created");
    } finally {
      await closeLiveSession(session).catch(() => undefined);
      await env.cleanup();
    }
  });

  test("a toggle mid-generation changes nothing the model is sent: the next request has the same system prompt and tools", async () => {
    const env = await fixture();
    const { faux, models, requests, factory, ref } = fauxFor();
    let session;
    faux.setResponses([
      factory(() => { setProjectModes(session, { sleep: false }); return fauxAssistantMessage([fauxText("plain answer")], {}); }),
      call(factory, "sleep", {}, "call-s3"),
    ]);
    session = await openLiveSession({ root: env.root, brain: env.brain, models, model: ref, person: PERSON, now: NOW });
    try {
      assert.equal((await run(session, "go")).status, "done", "the snapshot still has sleep, so the call ends the run");
      assert.equal(requests.length, 2);
      assert.equal(session.state.sleepSetting, false, "the setting changed");
      assert.equal(session.state.sleep, true, "the snapshot did not");
      assert.equal(systemOf(requests[1]), systemOf(requests[0]), "system prompt and tools are byte-identical");
      assert.match(textOf(requests[1].messages.at(-1)), /else sleep$/, "the nudge follows the snapshot");
    } finally {
      await closeLiveSession(session).catch(() => undefined);
      await env.cleanup();
    }
  });

  test("a collapse takes the setting; a resume keeps its generation's snapshot; collapsing again brings sleep back", async () => {
    const env = await fixture();
    const { faux, models, requests, factory, ref } = fauxFor();
    const options = { root: env.root, brain: env.brain, models, model: ref, person: PERSON, now: NOW };
    let session = await openLiveSession(options);
    try {
      setProjectModes(session, { sleep: false });
      session = (await collapseLiveSession(session, options, "person collapse")).session;
      assert.equal(session.state.sleep, false, "the new generation took the setting");
      faux.setResponses([collapseCall(factory, "call-c3")]);
      await run(session, "go");
      assert.doesNotMatch(JSON.stringify(requests.at(-1)), /sleep/i);

      // The setting goes back on, but the generation is resumed, not rebuilt.
      setProjectModes(session, { sleep: true });
      await closeLiveSession(session);
      session = await openLiveSession(options);
      assert.equal(session.state.sleep, false, "the resumed generation keeps its snapshot");
      assert.equal(session.state.sleepSetting, true);
      faux.setResponses([collapseCall(factory, "call-c4")]);
      await run(session, "again");
      assert.doesNotMatch(JSON.stringify(requests.at(-1)), /sleep/i, "nothing in the resumed generation names sleep");

      session = (await collapseLiveSession(session, options, "person collapse")).session;
      assert.equal(session.state.sleep, true, "the next collapse brings it back");
      faux.setResponses([call(factory, "sleep", {}, "call-s4")]);
      assert.equal((await run(session, "and again")).status, "done");
      assert.ok(offersSleep(requests.at(-1)));
      assert.ok(systemOf(requests.at(-1)).includes(LINE));
    } finally {
      await closeLiveSession(session).catch(() => undefined);
      await env.cleanup();
    }
  });

  test("the after-collapse forecast counts the next generation's tool list, not this one's", async () => {
    const env = await fixture();
    const { models, ref } = fauxFor();
    const session = await openLiveSession({ root: env.root, brain: env.brain, models, model: ref, person: PERSON, now: NOW });
    const contextLine = (text) => /^context: ~[\d,]+ /m.exec(text)?.[0];
    try {
      const on = await session.state.renderBlock();
      const besideOn = session.state.collapseBesideHeadTokens;
      setProjectModes(session, { sleep: false });
      const off = await session.state.renderBlock();
      const besideOff = session.state.collapseBesideHeadTokens;
      assert.equal(contextLine(off.text), contextLine(on.text), "the current fill still counts this generation's list");
      assert.ok(besideOn - besideOff >= 50, `the forecast drops the sleep tool and line (~${besideOn} vs ~${besideOff} tokens)`);
      setProjectModes(session, { sleep: true });
      await session.state.renderBlock();
      assert.equal(session.state.collapseBesideHeadTokens, besideOn, "back on: the same forecast as before");
    } finally {
      await closeLiveSession(session).catch(() => undefined);
      await env.cleanup();
    }
  });
});

describe("a mixed round ends the run only when a call really asked to", { concurrency: 4 }, () => {
  const open = async (sleep) => {
    const env = await fixture();
    if (!sleep) writeProjectSettings(env.root, { sleep: false });
    const f = fauxFor();
    const session = await openLiveSession({ root: env.root, brain: env.brain, models: f.models, model: f.ref, person: PERSON, now: NOW });
    return { env, ...f, session };
  };

  test("off: another call and sleep in one round goes on, because sleep is not offered", async () => {
    const { env, faux, requests, factory, session } = await open(false);
    faux.setResponses([round(factory, [["bash", { command: "true" }, "m-t1"], ["sleep", {}, "m-s1"]]), collapseCall(factory, "m-c1")]);
    try {
      assert.equal((await run(session, "go")).status, "done");
      assert.equal(requests.length, 2, "the round did not end the run");
    } finally { await closeLiveSession(session).catch(() => undefined); await env.cleanup(); }
  });

  test("on: a sleep or a collapse that failed beside another call does not end the run", async () => {
    const { env, faux, requests, factory, session } = await open(true);
    faux.setResponses([
      round(factory, [["bash", { command: "true" }, "m-t2"], ["sleep", { seconds: 0 }, "m-s2"]]),
      round(factory, [["bash", { command: "true" }, "m-t3"], ["collapse", { message: "", next: "Go on.", keep: [], archive: [] }, "m-c3"]]),
      call(factory, "sleep", {}, "m-s3"),
    ]);
    try {
      assert.equal((await run(session, "go")).status, "done");
      assert.equal(requests.length, 3, "neither failed call ended the run; the valid sleep did");
      for (const id of ["m-s2", "m-c3"]) {
        assert.ok(requests[2].messages.find((message) => message.role === "toolResult" && message.toolCallId === id)?.isError, `${id} failed`);
      }
      assert.equal(session.state.collapseRequested, null);
    } finally { await closeLiveSession(session).catch(() => undefined); await env.cleanup(); }
  });

  test("on: a valid sleep beside another call still ends the run", async () => {
    const { env, faux, requests, factory, session } = await open(true);
    faux.setResponses([round(factory, [["bash", { command: "true" }, "m-t4"], ["sleep", {}, "m-s4"]]), call(factory, "sleep", {}, "m-s5")]);
    try {
      assert.equal((await run(session, "go")).status, "done");
      assert.equal(requests.length, 1, "the round's sleep ended the run");
    } finally { await closeLiveSession(session).catch(() => undefined); await env.cleanup(); }
  });

  test("on: a valid collapse beside another call still ends the run", async () => {
    const { env, faux, requests, factory, session } = await open(true);
    faux.setResponses([round(factory, [["bash", { command: "true" }, "m-t6"], ["collapse", { message: "Tidy and go on.", next: "Go on.", keep: [], archive: [] }, "m-c6"]]), call(factory, "sleep", {}, "m-s6")]);
    try {
      assert.equal((await run(session, "go")).status, "done");
      assert.equal(requests.length, 1, "the round's collapse ended the run");
      assert.equal(session.state.collapseRequested, "the agent collapsed");
    } finally { await closeLiveSession(session).catch(() => undefined); await env.cleanup(); }
  });

  test("an apply-now re-freeze keeps the generation's snapshot in the sidecar", async () => {
    const { env, session } = await open(false);
    try {
      const { sidecar } = generationPaths(env.root, session.generation);
      assert.equal(JSON.parse(readFileSync(sidecar, "utf8")).sleep, false);
      writeProjectSettings(env.root, { sleep: true });
      rewriteHeadSnapshot(env.root, session.generation, await env.brain.read(), PERSON, NOW());
      assert.equal(JSON.parse(readFileSync(sidecar, "utf8")).sleep, false, "the re-frozen head is the same generation");
    } finally { await closeLiveSession(session).catch(() => undefined); await env.cleanup(); }
  });
});
