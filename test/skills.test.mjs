import "./agent-reminder.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { emptyBrain } from "../dist/domain/records.js";
import { renderStateBlock } from "../dist/domain/state-block.js";
import { enabledSkills, scanSkills, skillRoots, toggledSkills } from "../dist/runtime/skills.js";
import { createTools } from "../dist/runtime/tools.js";
import { readProjectSettings, writeProjectSettings } from "../dist/runtime/workspace.js";

const page = (name, description, body) => `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "carto-skills-"));
  const mine = join(base, "mine");
  const shipped = join(base, "shipped");
  const put = (root, folder, text) => {
    mkdirSync(join(root, folder), { recursive: true });
    writeFileSync(join(root, folder, "SKILL.md"), text);
  };
  put(mine, "owner/repo/skills/alpha", page("alpha", '"Does alpha things."', "# Alpha\nRun `alpha`."));
  put(mine, "owner/repo/skills/alpha/nested", page("hidden", "inside another skill", "never listed"));
  put(mine, "node_modules/junk", page("junk", "not a skill folder", "never listed"));
  put(mine, "beta", page("beta", "mine", "my beta"));
  put(shipped, "beta", page("beta", "shipped", "shipped beta"));
  put(shipped, "gamma", "no frontmatter here");
  return { base, roots: [mine, shipped] };
}

test("skills are found by SKILL.md, the person's wins a shared name, and a toggle is per project", async () => {
  const { base, roots } = fixture();
  try {
    const found = scanSkills(roots);
    assert.deepEqual(found.map((skill) => [skill.name, skill.description]), [
      ["alpha", "Does alpha things."],
      ["beta", "mine"],
      ["gamma", ""],
    ]);
    assert.equal(found[0].body, "# Alpha\nRun `alpha`.");
    assert.equal(found[2].body, "no frontmatter here");

    assert.deepEqual(toggledSkills(undefined, "beta"), ["beta"]);
    assert.deepEqual(toggledSkills(["beta"], "alpha"), ["alpha", "beta"]);
    assert.deepEqual(toggledSkills(["alpha", "beta"], "alpha"), ["beta"]);
    assert.deepEqual(enabledSkills(["beta", "gone"], roots).map((skill) => skill.name), ["beta"]);

    // The setting is stored with the project's modes and leaves them alone.
    const root = join(base, "project");
    mkdirSync(root);
    assert.deepEqual(readProjectSettings(root).skills, []);
    writeProjectSettings(root, { skills: ["alpha"] });
    writeProjectSettings(root, { readOnly: true });
    assert.deepEqual(readProjectSettings(root), { readOnly: true, pathScope: "strict", skills: ["alpha"], sleep: true });
    writeProjectSettings(root, { skills: [] });
    assert.deepEqual(JSON.parse(readFileSync(join(root, ".brain", "settings.json"), "utf8")), { version: 1, readOnly: true, pathScope: "strict" });

    // The agent reads only a page that is on.
    const session = { person: "OracleToes", pending: [], tree: { anchor: root, depth: 2 }, collapseRequested: null, generation: "gen-test", readOnly: false, skills: ["alpha"] };
    const skill = createTools({ root, brain: { read: async () => emptyBrain() }, session, skillRoots: roots }).find((tool) => tool.name === "skill");
    const read = await skill.execute({ name: "alpha" }, {}, {});
    assert.equal(read.isError, undefined);
    assert.match(read.output[0].text, /Run `alpha`\./);
    const refused = await skill.execute({ name: "beta" }, {}, {});
    assert.equal(refused.isError, true);
    assert.match(refused.output[0].text, /The ones that are: alpha\./);
    session.skills = [];
    assert.match((await skill.execute({ name: "alpha" }, {}, {})).output[0].text, /No skill is turned on/);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("the state block lists the skills that are on, and nothing when none is", () => {
  const input = {
    person: "OracleToes", contextWindow: 0, systemTokens: 0, transcriptTokens: 0, toolWorkTokens: 0, toolWorkSince: 0,
    sizes: { atlas: 0, ledger: 0, chat: 0, ephemera: 0 }, mode: "edit", pending: [], stale: [], pinned: [], marks: [],
    resolveHandle: () => undefined, tree: { root: ".", depth: 1, lines: [] },
  };
  assert.doesNotMatch(renderStateBlock(input), /skills/);
  const block = renderStateBlock({ ...input, skills: [{ name: "alpha", description: "Does alpha things." }, { name: "gamma", description: "" }] });
  assert.match(block, /\nskills \(read a page with `skill`\):\n  alpha · Does alpha things\.\n  gamma\npins:/);
});

test("Carto ships a last30days page the scanner can read", () => {
  const shipped = resolve(dirname(fileURLToPath(import.meta.url)), "..", "skills");
  assert.ok(skillRoots("/nonexistent-carto-home").includes(shipped));
  const skill = scanSkills([shipped]).find((candidate) => candidate.name === "last30days");
  assert.ok(skill, "the shipped skill is found");
  assert.match(skill.description, /last 30 days/);
  assert.match(skill.body, /last30days "<topic>"/);
});

test("every shipped skill folder is a page named after its folder, with a description", () => {
  const shipped = resolve(dirname(fileURLToPath(import.meta.url)), "..", "skills");
  const folders = readdirSync(shipped, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort((left, right) => left.localeCompare(right));
  const skills = scanSkills([shipped]);
  assert.deepEqual(skills.map((skill) => skill.name), folders);
  for (const skill of skills) assert.notEqual(skill.description, "", `${skill.name} has a description`);
});

for (const script of ["install.sh", "scripts/install.sh"]) {
  test(`${script} installs every shipped skill and keeps the person's files`, () => {
    const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const base = mkdtempSync(join(tmpdir(), "carto-install-"));
    try {
      // npm would build and download; the copy is what is under test.
      const stubs = join(base, "stubs");
      mkdirSync(stubs);
      writeFileSync(join(stubs, "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const home = join(base, "home");
      for (const folder of ["mine", "cli-tools"]) mkdirSync(join(home, "skills", folder), { recursive: true });
      writeFileSync(join(home, "skills", "mine", "SKILL.md"), "mine");
      writeFileSync(join(home, "skills", "cli-tools", "SKILL.md"), "old");
      writeFileSync(join(home, "skills", "cli-tools", "stale.md"), "old");
      writeFileSync(join(home, "config.json"), "{}");

      const run = spawnSync(join(repo, script), [], {
        cwd: base,
        encoding: "utf8",
        env: { ...process.env, HOME: base, CARTO_HOME: home, PATH: `${stubs}:${process.env.PATH}` },
      });
      assert.equal(run.status, 0, run.stderr);
      const shipped = readdirSync(join(repo, "skills"));
      assert.deepEqual(readdirSync(join(home, "skills")).sort(), [...shipped, "mine"].sort());
      for (const name of shipped) {
        assert.equal(readFileSync(join(home, "skills", name, "SKILL.md"), "utf8"), readFileSync(join(repo, "skills", name, "SKILL.md"), "utf8"));
      }
      assert.equal(readFileSync(join(home, "skills", "mine", "SKILL.md"), "utf8"), "mine");
      assert.equal(readFileSync(join(home, "config.json"), "utf8"), "{}");
      assert.ok(!existsSync(join(home, "skills", "cli-tools", "stale.md")), "a shipped skill is replaced whole");
      assert.ok(existsSync(join(home, "dist", "cli.js")), "the program is installed");
      assert.ok(statSync(join(home, "bin", "carto")).mode & 0o100, "the launcher can be run");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}

test("an install never deletes the checkout it copies from", () => {
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const base = mkdtempSync(join(tmpdir(), "carto-install-"));
  try {
    // A small stand-in checkout: a failure here must not delete the real one.
    const checkout = join(base, "checkout");
    for (const folder of ["src", "dist", "bin", "scripts", "skills/one"]) mkdirSync(join(checkout, folder), { recursive: true });
    for (const file of ["package.json", "package-lock.json", "tsconfig.json", "src/kept", "skills/one/SKILL.md"]) writeFileSync(join(checkout, file), "{}");
    cpSync(join(repo, "scripts", "install-home.mjs"), join(checkout, "scripts", "install-home.mjs"));
    const stubs = join(base, "stubs");
    mkdirSync(stubs);
    writeFileSync(join(stubs, "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const install = (home) => spawnSync(process.execPath, [join(checkout, "scripts", "install-home.mjs")], {
      cwd: checkout,
      encoding: "utf8",
      env: { ...process.env, HOME: base, CARTO_HOME: home, PATH: `${stubs}:${process.env.PATH}` },
    });

    const home = join(base, "home");
    mkdirSync(home);
    symlinkSync(join(checkout, "skills"), join(home, "skills"));
    const linked = install(home);
    assert.equal(linked.status, 0, linked.stderr);
    assert.ok(existsSync(join(checkout, "skills", "one", "SKILL.md")), "a linked skills folder is left alone");

    // An empty CARTO_HOME resolves to the working directory, which is the checkout.
    for (const same of [checkout, ""]) {
      const refused = install(same);
      assert.equal(refused.status, 1);
      assert.match(refused.stderr, /CARTO_HOME is this checkout/);
      assert.ok(existsSync(join(checkout, "src", "kept")));
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("the skills view groups by repository, toggles, arms and folds", async () => {
  const { SkillsView } = await import("../dist/ui/skills-view.js");
  const { base, roots } = fixture();
  try {
    const skills = scanSkills(roots);
    assert.deepEqual(skills.map((skill) => [skill.name, skill.group]), [["alpha", "owner/repo"], ["beta", ""], ["gamma", ""]]);
    const view = new SkillsView();
    const toggled = [];
    const used = [];
    view.onToggle = (name) => toggled.push(name);
    view.onUse = (name) => used.push(name);
    view.setData({ skills, enabled: ["beta"], armed: "alpha", roots });
    const plain = (lines) => lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "")).join("\n");
    const drawn = plain(view.render(100));
    assert.match(drawn, /SKILLS · 3 found · 1 on · next message carries alpha/);
    assert.match(drawn, /▾ on their own\s+● beta\s+on\s+mine\s+○ gamma\s+off/);
    assert.match(drawn, /▾ owner\/repo\s+○ alpha\s+off · next message/);
    // The view opens on the first skill, not on its heading.
    assert.equal(view.selectedSkill()?.name, "beta");
    assert.match(drawn, /my beta/);
    view.handleInput(" ");
    view.handleInput("u");
    assert.deepEqual([toggled, used], [["beta"], ["beta"]]);
    view.handleInput("h");
    assert.equal(view.selectedSkill(), undefined);
    assert.doesNotMatch(plain(view.render(100)), /beta/);
    view.handleInput(" ");
    assert.match(plain(view.render(100)), /beta/);
    view.setData({ skills: [], enabled: [], roots });
    assert.match(plain(view.render(100)), /No skills found\./);
  } finally { rmSync(base, { recursive: true, force: true }); }
});
