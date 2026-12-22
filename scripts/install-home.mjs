import { spawnSync } from "node:child_process";
import { cp, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const home = resolve(process.env.CARTO_HOME ?? join(homedir(), ".carto"));

await mkdir(home, { recursive: true });
const programFolders = ["src", "dist", "bin"];
const shippedSkills = (await readdir(join(root, "skills"), { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);

// Each copy deletes its target first. The checkout must not be a target, or inside one.
const checkout = await realpath(root);
const real = (path) => realpath(path).catch(() => path);
// The parent is resolved and the last part is not: deleting a link leaves what it points to.
const deleted = await Promise.all([
  ...programFolders.map((name) => join(home, name)),
  ...shippedSkills.map((name) => join(home, "skills", name)),
].map(async (path) => join(await real(dirname(path)), basename(path))));
if ((await real(home)) === checkout || deleted.some((path) => `${checkout}${sep}`.startsWith(`${path}${sep}`))) {
  process.stderr.write(`Carto cannot be installed over its own checkout (${root}).\nMove the checkout, or set CARTO_HOME to another folder.\n`);
  process.exit(1);
}

for (const name of programFolders) {
  await rm(join(home, name), { recursive: true, force: true });
  await cp(join(root, name), join(home, name), { recursive: true });
}
for (const name of ["package.json", "package-lock.json", "tsconfig.json"]) {
  await cp(join(root, name), join(home, name));
}

// The skills Carto ships with go beside the person's own, which are left alone.
// A skills folder that is a link to the checkout's is already current.
if ((await real(join(home, "skills"))) !== join(checkout, "skills")) {
  for (const name of shippedSkills) {
    await rm(join(home, "skills", name), { recursive: true, force: true });
    await cp(join(root, "skills", name), join(home, "skills", name), { recursive: true });
  }
}

const installed = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["ci", "--omit=dev"], {
  cwd: home,
  stdio: "inherit",
});
if (installed.status !== 0) process.exit(installed.status ?? 1);

const bin = join(home, "bin");
process.stdout.write(`Installed Carto in ${home}\n`);
process.stdout.write(`For this shell, run: export PATH="${bin}:$PATH"\n`);
process.stdout.write("Then run: hash -r\n");
process.stdout.write(`On first use, run carto --model provider/model to create ${join(home, "config.json")}.\n`);
process.stdout.write("For keyless llama-swap (ByteShape, 75k), use: carto --model llama-swap/ByteShape --endpoint http://localhost:8888/v1 --context-window 75000\n");
