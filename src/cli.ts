/**
 * carto — the entry point.
 *
 * On a TTY, carto boots the workspace TUI (§8). Off a TTY — piped stdin, CI — it runs
 * the line driver instead, where the only words the person sees are the
 * agent's `chat` tool calls. `--headless` forces the line driver.
 */

import { dirname, join } from "node:path";
import { lstat } from "node:fs/promises";
import { parseArgs } from "node:util";

import { brainDatabasePath, prepareScratch, resolveProjectRoot, wipeProjectBrain, WIPE_REQUESTED } from "./runtime/paths.js";
import { walk } from "./runtime/scratch.js";
import { atlasModeOf, ConfigError, loadGlobalConfig, parseModelRef, updateConfigModel, type ModelRef } from "./runtime/config.js";
import { personName } from "./domain/person.js";
import { errorWithCauses } from "./runtime/error-text.js";
import { requireMinimumVersions } from "./runtime/versions.js";
import { COLLAPSE_WARNING_PERCENT } from "./domain/state-block.js";

const STATUS = "carto opens the workspace TUI on a terminal; --headless runs the line driver instead.";

function usage(): string {
  return [
    "Usage: carto [--help] [--model <provider/modelId>] [--endpoint <url>] [--context-window <n>] [--collapse-warning <n>] [--user <name>] [--root <dir>] [--headless]",
    "",
    "Configuration lives in ~/.carto/config.json (override the directory with CARTO_HOME).",
    "The endpoint in that file is where your llama.cpp server serves, through llama-swap;",
    "llama-swap advertises a model's capacity once it has loaded, and Carto uses that as the",
    "window. --context-window pins the window instead and always wins.",
    "",
    "Options:",
    "  --model <provider/modelId>  Model to use, e.g. llama-swap/ByteShape. Writes the config",
    "                              file when it is missing; applies in memory otherwise.",
    "                              Providers: llama-swap (keyless, needs --endpoint) and",
    "                              anthropic (e.g. anthropic/claude-sonnet-5-5; reads the key",
    "                              from ANTHROPIC_API_KEY, never from the config file),",
    "                              and every name in localProviders, e.g. desktop/ByteShape.",
    "  --endpoint <url>            The OpenAI-compatible base URL of the local server that --model",
    "                              names (llama-swap or a localProviders name),",
    "                              e.g. http://localhost:8888/v1.",
    "  --context-window <n>        Pin the context window (integer ≥ 0), and it always wins — it",
    "                              can raise the server's number. Without it, the advertised",
    "                              capacity is used and is unknown until the model loads.",
    "                              For anthropic it can only lower the model's window.",
    "                              It pins the provider of the model the run starts on.",
    "  --collapse-warning <n>      Context fill percentage (1–100, default 75) that triggers",
    "                              [COLLAPSE NEEDED] in the state (config: \"collapseWarningPercent\").",
    "                              The agent's collapse is refused when its new head would",
    "                              start less than 10 points under it (never below 20%).",
    "  --user <name>               What the agent calls you. Default: the account that launched",
    "                              Carto (config: \"userName\").",
    "  config: bashTimeoutSeconds   How long a bash call waits by default, in seconds (default 10);",
    "                              a command still running then becomes a job and keeps running.",
    "  config: bashMaxWaitSeconds   Longest wait a bash call may ask for, in seconds (default 600).",
    "  config: jobReminderMinutes   Minutes between reminders that a job still runs (default 5).",
    "  config: atlasMode            \"index\" (default): each Atlas node as title, first line and size;",
    "                              the agent reads a node by its handle. \"full\": every node whole",
    "                              in the head.",
    "  config: localProviders       More llama-swap or llama.cpp servers by name, all in the model",
    "                              picker: {\"desktop\": {\"endpoint\": \"http://desktop:8888/v1\"}}.",
    "                              Each may have its own contextWindow and visionModels.",
    "  config: visionModels         Array of exact llama-swap model IDs that support images.",
    "  config: anthropicContextWindow  The window pin for anthropic models. Unset: contextWindow",
    "                              is the pin. 0: no pin.",
    "  --root <dir>                Project root holding .brain/. Default: the current directory.",
    "  --headless                  Run the line driver instead of the workspace.",
    "  -h, --help                  Show this help.",
    "",
    "Quick start (ByteShape, port 8888, 75k window):",
    "  carto --model llama-swap/ByteShape --endpoint http://localhost:8888/v1 --context-window 75000",
    "",
    "Quick start (Anthropic, 200k window):",
    "  ANTHROPIC_API_KEY=... carto --model anthropic/claude-sonnet-5-5 --context-window 200000",
    "",
    "In the workspace, the agent's words reach you through its chat tool and nothing else:",
    "  f1          every key there is, where the cursor is; the footer lists the ones that matter now",
    "  ctrl+p      the palette — every command, searchable, with its key",
    "  ctrl+o      jump to a view · ctrl+x stop the run · shift+tab send mode (steer / after run / now)",
    "  ctrl+t      swap between the context layer and the archive layer · ctrl+h sidebar",
    "  ctrl+v      pause the run and hold it mid-reply · ctrl+g write the message in $EDITOR",
    "  ctrl+c      clear the line, or press it twice on an empty line to leave",
    "",
    "Line driver commands:",
    "  /collapse   collapse the context now — the Brain rebuilds it",
    "  /wipe       confirm permanent deletion of this project's Carto data and start fresh",
    "  /help       the commands · /quit  end the session",
    "",
    STATUS,
  ].join("\n");
}

/** A reader that takes nothing for this long is not waited for any more. */
const DRAIN_MS = 10_000;

/** End now, whatever else is still open, but not before what was written has reached whoever reads it. */
async function endWith(code: number): Promise<never> {
  const written = [process.stdout, process.stderr].map((stream) => new Promise<void>((resolve) => { stream.write("", () => resolve()); }));
  await Promise.race([Promise.all(written), new Promise((resolve) => { setTimeout(resolve, DRAIN_MS); })]);
  process.exit(code);
}

const parsed = parseArgs({
  args: process.argv.slice(2),
  options: {
    help: { type: "boolean", short: "h" },
    model: { type: "string" },
    endpoint: { type: "string" },
    "context-window": { type: "string" },
    "collapse-warning": { type: "string" },
    user: { type: "string" },
    root: { type: "string" },
    headless: { type: "boolean" },
  },
  allowPositionals: false,
});

const values = parsed.values;

if (values.help) {
  process.stdout.write(`${usage()}\n`);
  process.exit(0);
}

try {
  // Before the config file or the Brain is touched.
  await requireMinimumVersions();

  let contextWindow: number | undefined;
  if (values["context-window"] !== undefined) {
    const parsedNumber = Number(values["context-window"]);
    if (!Number.isInteger(parsedNumber) || parsedNumber < 0) {
      throw new ConfigError(`--context-window must be an integer of at least 0 (0 = no pin — the server's advertised window, or unknown); got "${values["context-window"]}".`);
    }
    contextWindow = parsedNumber;
  }

  let collapseWarningPercent: number | undefined;
  if (values["collapse-warning"] !== undefined) {
    const raw = values["collapse-warning"].trim();
    const parsedNumber = raw === "" ? Number.NaN : Number(raw);
    if (!Number.isInteger(parsedNumber) || parsedNumber < 1 || parsedNumber > 100) {
      throw new ConfigError(`--collapse-warning must be an integer from 1 to 100 (default ${COLLAPSE_WARNING_PERCENT}); got "${values["collapse-warning"]}".`);
    }
    collapseWarningPercent = parsedNumber;
  }

  const { config, path: configPath, created } = await loadGlobalConfig({
    ...(values.model === undefined ? {} : { modelOverride: values.model }),
    ...(values.endpoint === undefined ? {} : { llamaSwapEndpointOverride: values.endpoint }),
    ...(contextWindow === undefined ? {} : { contextWindowOverride: contextWindow }),
    ...(collapseWarningPercent === undefined ? {} : { collapseWarningPercentOverride: collapseWarningPercent }),
    ...(values.user === undefined ? {} : { userNameOverride: values.user }),
  });
  const model = parseModelRef(config.model);
  // One resolution, at the entry point, so the TUI, the line driver, the tool
  // descriptions and the state block all name the same person.
  const person = personName(config.userName);

  // Help and configuration errors do not need the durable runtime, model
  // providers, or terminal UI. Load those only once a session is requested.
  const { openBrain } = await import("./runtime/brain-store.js");
  const { lockProject } = await import("./runtime/project-lock.js");
  const root = resolveProjectRoot(values.root);
  const headless = values.headless === true || (process.stdin as { isTTY?: boolean }).isTTY !== true;
  const lock = lockProject(root, headless);
  let brain = await openBrain(brainDatabasePath(root));
  let scratch = prepareScratch(root);
  if (created) {
    process.stderr.write(`carto: wrote ${configPath} (model ${config.model})\n`);
  }

  const { configuredModels, localServers } = await import("./runtime/llama-swap-model.js");
  let activeModel: ModelRef = model;
  const models = configuredModels(config, model, {
    activeModelId: (provider) => (activeModel.provider === provider ? activeModel.modelId : undefined),
  });
  // Only a local server advertises capacity at run time; a run can switch to one later, so the config decides.
  const refreshCapacity = localServers(config).length === 0 ? undefined : true;
  const onModelChange = async (next: ModelRef): Promise<void> => {
    activeModel = { ...next };
    await updateConfigModel(`${next.provider}/${next.modelId}`, dirname(configPath));
  };

  // Both hosts hand off only after their live generation and jobs are closed.
  // Keep the active Brain owned here, replacing it before any new session opens.
  const resetProjectBrain = async () => {
    await brain.close();
    let brainRefusable = false;
    try {
      const stat = await lstat(join(root, ".brain"));
      if (!stat.isDirectory() || stat.isSymbolicLink()) brainRefusable = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") brainRefusable = true;
    }
    const errors: string[] = [];
    if (!brainRefusable) {
      try {
        const result = await walk(join(root, ".scratch", "carto"));
        if (result.left.length > 0) {
          errors.push(`scratch entries could not be removed: ${result.left.map((entry) => entry.path).join(", ")}`);
        }
      } catch (err) { errors.push(err instanceof Error ? err.message : String(err)); }
    }
    try { await wipeProjectBrain(root); }
    catch (err) { errors.push(err instanceof Error ? err.message : String(err)); }
    // The wipe took the lock's file with it: the new `.brain` needs a lock of its own.
    lock.renew();
    brain = await openBrain(brainDatabasePath(root));
    scratch = prepareScratch(root);
    const error = errors.length > 0 ? errors.join("; ") : undefined;
    return { brain, ...(error === undefined ? {} : { error }) };
  };
  const common = () => ({
    root, brain, scratch, models, model: activeModel, person, onModelChange,
    ...(config.collapseWarningPercent === undefined ? {} : { collapseWarningPercent: config.collapseWarningPercent }),
    ...(config.bashTimeoutSeconds === undefined ? {} : { bashTimeoutSeconds: config.bashTimeoutSeconds }),
    ...(config.bashMaxWaitSeconds === undefined ? {} : { bashMaxWaitSeconds: config.bashMaxWaitSeconds }),
    ...(config.jobReminderMinutes === undefined ? {} : { jobReminderMinutes: config.jobReminderMinutes }),
    atlasMode: atlasModeOf(config),
    ...(refreshCapacity === undefined ? {} : { refreshCapacity }),
  });
  let code: number;
  if (headless) {
    // Whoever read the output has gone. The agent's work does not depend on it, so it goes on.
    for (const stream of [process.stdout, process.stderr]) {
      stream.on("error", (error: NodeJS.ErrnoException) => { if (error.code !== "EPIPE") throw error; });
    }
    code = await (await import("./runtime/headless.js")).runHeadless({
      ...common(), input: process.stdin, output: process.stdout, error: process.stderr, resetProjectBrain,
    });
  } else {
    const { runTui } = await import("./ui/app.js");
    let startupNotice: string | undefined;
    for (;;) {
      code = await runTui({ ...common(), ...(startupNotice === undefined ? {} : { startupNotice }) });
      if (code !== WIPE_REQUESTED) break;
      const result = await resetProjectBrain();
      startupNotice = result.error === undefined
        ? "project session wiped — fresh session ready"
        : `wipe failed: ${result.error} — reopened remaining project state`;
    }
  }
  await brain.close();
  lock.release();
  // `/quit` ends Carto also while something still holds its input open.
  if (headless) await endWith(code);
  process.exitCode = code;
} catch (error) {
  if (error instanceof ConfigError) {
    process.stderr.write(`carto: ${error.message}\n`);
  } else {
    process.stderr.write(`carto: ${errorWithCauses(error)}\n`);
  }
  // Not only an exit code: an input pipe someone holds open, or work the failure
  // left behind, would keep the process alive with nobody reading it.
  await endWith(1);
}
