import { spawnSync } from "node:child_process";
import { cp, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const home = resolve(process.env.CARTO_HOME ?? join(homedir(), ".carto"));

await mkdir(home, { recursive: true });
// Each copy deletes its target first, so a target that is the checkout itself would delete the source.
const isSource = async (target, source) => (await realpath(target).catch(() => target)) === (await realpath(source));
if (await isSource(home, root)) {
  process.stderr.write(`CARTO_HOME is this checkout (${root}). Choose another folder.\n`);
  process.exit(1);
}
for (const name of ["src", "dist", "bin"]) {
  await rm(join(home, name), { recursive: true, force: true });
  await cp(join(root, name), join(home, name), { recursive: true });
}
for (const name of ["package.json", "package-lock.json", "tsconfig.json"]) {
  await cp(join(root, name), join(home, name));
}

// The skills Carto ships with go beside the person's own, which are left alone.
// A skills folder that is a link to the checkout's is already current.
const skillsLinked = await isSource(join(home, "skills"), join(root, "skills"));
for (const entry of await readdir(join(root, "skills"), { withFileTypes: true })) {
  if (skillsLinked || !entry.isDirectory()) continue;
  await rm(join(home, "skills", entry.name), { recursive: true, force: true });
  await cp(join(root, "skills", entry.name), join(home, "skills", entry.name), { recursive: true });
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
