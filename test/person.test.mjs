/**
 * What the agent calls the person.
 *
 * The model reads strings, not a data model: a tool description, a tool
 * result, a state block line. Those said "the person" and "the user", which is
 * a placeholder standing where somebody's name belongs. Every one of them now
 * names the person at the keyboard — the account that launched Carto, or the
 * name a configuration setting gives — so these tests hold two things at once:
 * the resolution order, and the fact that the old words are gone from every
 * string the model can reach.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { personName, launchingUserName, UNNAMED_PERSON } from "../dist/domain/person.js";
import { parseConfig, ConfigError } from "../dist/runtime/config.js";
import { renderStateBlock } from "../dist/domain/state-block.js";
import { projectContext } from "../dist/domain/projection.js";
import { emptyBrain } from "../dist/domain/records.js";
import { createTools } from "../dist/runtime/tools.js";
import { cartoInstructions } from "../dist/runtime/carto-extension.js";

const tempDir = () => mkdtempSync(join(tmpdir(), "carto-person-"));

// The old words, in the forms that used to appear. Matched as whole phrases so
// a name that happens to contain "user" is not a false failure.
const OLD_WORDS = /\b(the person|the user|person's|user's|personMessage|the human|the operator)\b/;

test("the configured name wins; without one, the launching account is used", () => {
  const nobody = () => ({ username: "" });
  assert.equal(personName("OracleToes"), "OracleToes");
  assert.equal(personName("  padded  "), "padded", "the name is trimmed");
  // A setting that is only whitespace is not a name: fall back rather than
  // calling somebody "".
  assert.equal(personName("   ", { USER: "from-env" }, nobody), "from-env");
  assert.equal(personName(undefined, { USER: "from-env" }, nobody), "from-env");
  assert.equal(personName("OracleToes", { USER: "from-env" }, nobody), "OracleToes", "the setting beats the login");
});

test("the login name is read from the OS first, then the environment it falls back to", () => {
  // Whatever this machine says is the launching account; the point is that it
  // is a real name and never the empty string.
  const real = launchingUserName();
  assert.ok(real.length > 0, "a name, even if the last resort is the neutral noun");

  const nobody = () => ({ username: "" });
  assert.equal(launchingUserName({ USER: "alice", LOGNAME: "bob", USERNAME: "carol" }, nobody), "alice", "USER first");
  assert.equal(launchingUserName({ LOGNAME: "bob", USERNAME: "carol" }, nobody), "bob", "then LOGNAME");
  assert.equal(launchingUserName({ USERNAME: "carol" }, nobody), "carol", "then USERNAME (Windows)");
  assert.equal(launchingUserName({}, nobody), UNNAMED_PERSON, "nothing anywhere leaves the neutral noun");

  // A uid with no passwd entry must not crash the boot: it reads the environment.
  const throws = () => {
    throw new Error("no such user");
  };
  assert.equal(launchingUserName({ USER: "alice" }, throws), "alice", "a failed lookup falls through");

  // The OS name beats the environment, because it is the account that ran.
  assert.equal(launchingUserName({ USER: "from-env" }, () => ({ username: "from-os" })), "from-os");
});

test("userName is validated like every other config field", () => {
  assert.equal(parseConfig({ version: 1, model: "llama-swap/x", userName: "OracleToes" }).userName, "OracleToes");
  assert.equal(parseConfig({ version: 1, model: "llama-swap/x", userName: "  OracleToes  " }).userName, "OracleToes");
  assert.throws(() => parseConfig({ version: 1, model: "llama-swap/x", userName: 42 }),
    (error) => error instanceof ConfigError && /userName must be a string/.test(error.message));
  assert.throws(() => parseConfig({ version: 1, model: "llama-swap/x", userName: "  " }), /must not be empty/);
  assert.equal(parseConfig({ version: 1, model: "llama-swap/x" }).userName, undefined, "unset is the launching account");
});

test("the instructions name the person, and never the old words", () => {
  const text = cartoInstructions("OracleToes");
  assert.match(text, /working on one project for OracleToes\./);
  assert.match(text, /OracleToes sees only what you send with `chat`\. Your plain text is private\./);
  assert.match(text, /\bin the Ledger\b/);
  assert.ok(text.endsWith("\n\nThe loop is for work OracleToes asks for. A question is not work: answer it in `chat`, and change nothing unless asked.\nWhen nothing is left to do, `sleep`.\nIn read-only mode, change no project files except in scratch."), "the prompt ends with the three agreed lines");
  assert.doesNotMatch(text, /\bU is\b|, U\)/, "there is no U handle");
  assert.doesNotMatch(text, OLD_WORDS);
  assert.ok(text.includes("\n\nBefore you start a step, look at the skills in the state. If one fits, read its page first.\n\nWork in this loop:\n"), "the skills are looked at before the loop starts");
  assert.equal(text.split("Then call `collapse`").length - 1, 2, "plan and tidy each name the collapse call");
  assert.ok(text.includes("\n2. Plan: write the goal in Atlas. Split the work into steps you can build and check one at a time. A step is one part, such as one function or one section, also when every part goes in the same file. Write each step as its own Atlas node. Size each step by what you found. Then call `collapse`, so you start building lean.\n"), "step 2 is exact");
  assert.ok(text.includes("\n3. Build: take the next step of the plan and build only that step. Start a new file as a skeleton, then add one step at a time with `edit`. A long write comes out with mistakes and has to be done again. Read a file before you edit it.\n"), "step 3 is exact");
  assert.ok(text.includes("\n5. Record: first take your own throwaway code out of the project, and delete large copies you made in scratch and no longer need. Keep the tests, your one tool, and anything you are not sure is yours. If you changed the code or the check after a check ran, run that check again before you quote its result. Then, in the Ledger, write what is done, how you know (the command you ran and what it printed), what you did not check, and what might break. A cause you have not tested is a guess: call it one. If the project is a git repository, commit what the step changed.\n6. Tidy: make Atlas and Ledger match what is true now. When something you said in Chat was wrong, say so in `chat`. Then call `collapse`: name the next step, what to keep, and what to archive, a wrong Chat record too.\n\n"), "steps 5 and 6 are exact");
  assert.ok(text.includes("\n\nRepeat steps 3 to 6 for each step of the plan.\nAfter a collapse, read the Ledger and go on from where it says. Do not start again at step 1.\nBefore you say the work is done, read what OracleToes asked for again, in the message or the plan file itself, and check each point. Say which points you did not check and which are not met.\nNever skip a step of the loop, and never reason your way around one, even when skipping looks faster or more efficient.\n\nThe loop is for work OracleToes asks for."), "the repeat paragraph is exact and set apart by blank lines");
});

// Breaks caught: the no-skipping line reads as covering a question too, so a
// question starts a plan; the commit is asked for in a project with no repository.
test("the instructions put a question outside the loop, and ask for a commit only in a git repository", () => {
  const text = cartoInstructions("OracleToes");
  const never = text.indexOf("Never skip a step of the loop");
  const question = text.indexOf("A question is not work: answer it in `chat`, and change nothing unless asked.");
  assert.ok(never > 0 && question > never, "the question rule is read after the no-skipping line, so it is the last word on the loop");
  assert.match(text, /The loop is for work OracleToes asks for\. A question is not work/, "the rule names the loop it sets aside");
  assert.equal(text.split("commit").length - 1, 1, "git is named once");
  assert.match(text, /\n5\. Record: [^\n]*If the project is a git repository, commit what the step changed\.\n/, "the commit is part of Record and conditional");
});

// Breaks caught: an index head with no word that its Atlas entries are cut, so
// the agent works from a first line as if it were the node; and the index
// words leaking into a full-mode prompt, which must stay byte for byte what it
// was (the benchmark compares the two modes).
test("only an index session's instructions say the Atlas is an index to read from", () => {
  const full = cartoInstructions("OracleToes");
  assert.equal(cartoInstructions("OracleToes", true, "full"), full, "full mode named is full mode absent");
  assert.doesNotMatch(full, /index/, "a full-mode prompt never names an index");
  const INDEX_WORDS = "The Atlas in your context is an index: it shows each node's title and first line, not its whole text. `read` a node by its handle, such as `read A3`, before you rely on it or rewrite it. Start each node with one line that says what the node holds.\n\n";
  const index = cartoInstructions("OracleToes", true, "index");
  assert.equal(index.replace(INDEX_WORDS, ""), full, "the index prompt is the full one plus one paragraph");
  assert.ok(index.includes(`are not part of the text.\n\n${INDEX_WORDS}Before you start a step, look at the skills`), "the paragraph sits after the handles and before the skills and the loop");
  assert.equal(cartoInstructions("OracleToes", false, "index").replace(INDEX_WORDS, ""), cartoInstructions("OracleToes", false), "the sleep setting and the mode do not disturb each other");
});

test("the state block names the person on pending, pins and marks", () => {
  const block = renderStateBlock({
    person: "OracleToes",
    contextWindow: 32_768,
    lastReportedInput: undefined,
    systemTokens: 1,
    transcriptTokens: 1,
    toolWorkTokens: 1,
    toolWorkSince: 0,
    sizes: { atlas: 0, ledger: 0, chat: 0, ephemera: 0 },
    pending: [{ kind: "chat", action: "record", id: "c7" }],
    pinned: [{ handle: "L2", author: "user" }],
    marks: [{ handle: "A8", action: "archive", author: "user" }],
    stale: [],
    resolveHandle: () => "C7",
    mode: "edit",
    tree: { root: "/project", depth: 1, lines: [] },
  });
  assert.match(block, /C7 · said to OracleToes/);
  assert.match(block, /P L2 · placed by OracleToes/);
  assert.match(block, /marked by OracleToes/);
  assert.doesNotMatch(block, OLD_WORDS);
});

test("the frozen head names the person who pinned and kept things", () => {
  let brain = emptyBrain();
  brain = {
    ...brain,
    files: [{ path: "notes.md", pinned: "user", createdAt: 1 }],
    ephemera: [{ id: "e1", text: "kept", kind: "reasoning", pinned: "user", createdAt: 1 }],
  };
  const text = projectContext(brain, new Map([["notes.md", "notes"]]), "OracleToes").text;
  assert.match(text, /Pinned — what OracleToes kept in front of you/);
  assert.match(text, /notes\.md · pinned by OracleToes/);
  assert.doesNotMatch(text, OLD_WORDS);
});

test("every tool the agent sees is written in the person's name, not a role word", () => {
  const root = tempDir();
  try {
    const session = {
      person: "OracleToes",
      pending: [],
      
      collapseRequested: null,
      generation: "gen-test",
      readOnly: false,
    };
    const tools = createTools({ root, brain: { read: async () => emptyBrain() }, session });
    assert.ok(tools.length > 0);
    for (const tool of tools) {
      assert.doesNotMatch(tool.description, OLD_WORDS, `${tool.name}'s description speaks in a name`);
    }
    // The one description that used to open with the placeholder now opens
    // with the name, and the sleep parameters read the same way.
    const chat = tools.find((tool) => tool.name === "chat");
    assert.match(chat.description, /^Say something to OracleToes\./);
    const sleep = tools.find((tool) => tool.name === "sleep");
    assert.match(sleep.parameters.properties.seconds.description, /until OracleToes messages you/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// CLI help and --user persistence are covered in the end-to-end config suite,
// alongside the other flags, without starting duplicate Carto processes.
