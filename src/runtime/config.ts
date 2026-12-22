/**
 * Global configuration (`~/.carto/config.json`).
 *
 * The file names the model and, for llama-swap, where it serves and the
 * window Carto should use. The llama-swap server advertises the model's true
 * capacity only after it loads; the configured `contextWindow` always wins —
 * it is a hard override, not a ceiling, and may raise the server's number.
 * With no `contextWindow`, the advertised capacity is the truth, or unknown
 * until the server speaks.
 *
 * No keys: llama-swap is keyless (main's documented approach, rewritten
 * fresh). `localProviders` names more servers of the same kind, for example
 * one on another computer. Any other provider is refused plainly.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { cartoConfigPath, cartoHome } from "./paths.js";
import { DEFAULT_TREE_PAGE_SIZE, TREE_ENTRY_BUDGET } from "./project-tree.js";
import type { AtlasMode } from "../domain/projection.js";
import { COLLAPSE_WARNING_PERCENT, JOB_REMINDER_MINUTES } from "../domain/state-block.js";

export const DEFAULT_BASH_TIMEOUT_SECONDS = 10;
/** The most a single `bash` call may ask to wait with `wait`, unless the config says otherwise. */
export const DEFAULT_BASH_MAX_WAIT_SECONDS = 600;
// Pi's Node environment uses a timer whose maximum is 2^31 - 1 milliseconds.
export const MAX_BASH_TIMEOUT_SECONDS = 2_147_483_647 / 1000;
/**
 * How the head shows the Atlas when the config does not say. This is Carto's
 * default, applied where the config becomes a session's options (`atlasModeOf`);
 * a session opened without a mode of its own still shows every node whole.
 */
export const DEFAULT_ATLAS_MODE: AtlasMode = "index";

/** One more llama-swap or llama.cpp server, known by the name it has in `localProviders`. */
export interface LocalProviderConfig {
  /** The OpenAI-compatible base URL, e.g. "http://desktop:8888/v1". */
  endpoint: string;
  /** The window pin for this server's models. Unset or 0: the server's advertised capacity. The top-level `contextWindow` is not used. */
  contextWindow?: number;
  /** Exact model IDs of this server explicitly configured for image input. */
  visionModels?: string[];
}

/** Provider names with a meaning of their own; `localProviders` cannot use them. */
const RESERVED_PROVIDER_NAMES: readonly string[] = ["llama-swap", "anthropic"];
const PROVIDER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * True for a llama-swap or llama.cpp server: `llama-swap` itself or a name
 * from `localProviders`. Anthropic is the only other kind of provider, so
 * the name alone decides and no caller needs the config.
 */
export function isLocalProvider(provider: string): boolean {
  return provider !== "anthropic";
}

export interface GlobalConfig {
  version: 1;
  /** "provider/modelId", e.g. "llama-swap/ByteShape". Model ids may themselves contain "/". */
  model: string;
  /** The OpenAI-compatible base URL of the llama-swap server, e.g. "http://localhost:8888/v1". */
  llamaSwapEndpoint?: string;
  /** More local servers by name. A model on one is "name/modelId". */
  localProviders?: Record<string, LocalProviderConfig>;
  /** The pinned context window: it always wins (it can raise the server's advertised capacity). Unset: the server's advertised capacity is used. */
  contextWindow?: number;
  /**
   * The window pin for `anthropic/` models. It can only lower a model's window.
   * Unset: `contextWindow` is the pin. 0: no pin, whatever `contextWindow` says.
   */
  anthropicContextWindow?: number;
  /** Context fill percentage (1–100) that triggers `[COLLAPSE NEEDED]` in the state. Unset: 75. */
  collapseWarningPercent?: number;
  /** Exact llama-swap model IDs explicitly configured for image input. */
  visionModels?: string[];
  /** Maximum scanned tree entries shown per state-block page (default 100). */
  treePageSize?: number;
  /** How long a bash call waits when it names no `wait`, in seconds (default 10); a command still running then becomes a job. */
  bashTimeoutSeconds?: number;
  /** The longest `wait` a bash call may ask for, in seconds (default 600; never less than `bashTimeoutSeconds`). */
  bashMaxWaitSeconds?: number;
  /** Minutes between the footer's reminders that a job is still running (default 5). */
  jobReminderMinutes?: number;
  /**
   * How the head shows the Atlas. "index" (the default, `DEFAULT_ATLAS_MODE`):
   * each node as its title, first line and size; the agent reads a node's
   * text by its handle. "full": every node whole. Unset stays unset here, so
   * the file is not rewritten; `atlasModeOf` gives the mode a session runs in.
   */
  atlasMode?: AtlasMode;
  /**
   * What the agent calls the person at the keyboard. Unset: the account that
   * launched Carto, resolved at run time — a name, never a role word.
   */
  userName?: string;
}

export interface ModelRef {
  provider: string;
  modelId: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** "provider/modelId" — splits on the first "/"; the model id keeps the rest. */
export function parseModelRef(spec: string): ModelRef {
  const trimmed = spec.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) {
    throw new ConfigError(`A model must look like "provider/modelId" (e.g. "llama-swap/ByteShape"); got "${spec}".`);
  }
  return { provider: trimmed.slice(0, slash), modelId: trimmed.slice(slash + 1) };
}

/** True when `model` is on a server from `localProviders` (or on a name that is not configured). */
function onNamedProvider(provider: string): boolean {
  return !RESERVED_PROVIDER_NAMES.includes(provider);
}

/** The config key that `--context-window` pins for a run that starts on `model`. */
function windowPinKey(model: string): "contextWindow" | "anthropicContextWindow" {
  return model.trim().startsWith("anthropic/") ? "anthropicContextWindow" : "contextWindow";
}

function parseContextWindow(value: unknown, where: string, key = "contextWindow"): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new ConfigError(`${where}: ${key} must be an integer of at least 0 (0 = no pin — the server's advertised window, or unknown); got ${JSON.stringify(value)}.`);
  }
  return value;
}

function parseCollapseWarningPercent(value: unknown, where: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 1 || value > 100) {
    throw new ConfigError(`${where}: collapseWarningPercent must be an integer from 1 to 100 (default ${COLLAPSE_WARNING_PERCENT}); got ${JSON.stringify(value)}.`);
  }
  return value;
}

function parseTreePageSize(value: unknown, where: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > TREE_ENTRY_BUDGET) {
    throw new ConfigError(`${where}: treePageSize must be an integer from 1 to ${TREE_ENTRY_BUDGET} (default ${DEFAULT_TREE_PAGE_SIZE}); got ${JSON.stringify(value)}.`);
  }
  return value;
}

export function parseBashTimeoutSeconds(value: unknown, where: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0.001 || value > MAX_BASH_TIMEOUT_SECONDS) {
    throw new ConfigError(`${where}: bashTimeoutSeconds must be a number from 0.001 to ${MAX_BASH_TIMEOUT_SECONDS} seconds (default ${DEFAULT_BASH_TIMEOUT_SECONDS}); got ${JSON.stringify(value)}.`);
  }
  return value;
}

export function parseBashMaxWaitSeconds(value: unknown, where: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0.001 || value > MAX_BASH_TIMEOUT_SECONDS) {
    throw new ConfigError(`${where}: bashMaxWaitSeconds must be a number from 0.001 to ${MAX_BASH_TIMEOUT_SECONDS} seconds (default ${DEFAULT_BASH_MAX_WAIT_SECONDS}); got ${JSON.stringify(value)}.`);
  }
  return value;
}

/**
 * The two waits of a `bash` call: `wait` when the call names none, and the
 * most a call may ask for. The most is never below the default, so a config
 * that raises only `bashTimeoutSeconds` still works as it did.
 */
export function bashWaitLimits(timeout: number | undefined, maxWait: number | undefined): { defaultSeconds: number; maxSeconds: number } {
  const defaultSeconds = parseBashTimeoutSeconds(timeout, "bash") ?? DEFAULT_BASH_TIMEOUT_SECONDS;
  const maxSeconds = Math.max(defaultSeconds, parseBashMaxWaitSeconds(maxWait, "bash") ?? DEFAULT_BASH_MAX_WAIT_SECONDS);
  return { defaultSeconds, maxSeconds };
}

export function parseJobReminderMinutes(value: unknown, where: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new ConfigError(`${where}: jobReminderMinutes must be a number of minutes above 0 (default ${JOB_REMINDER_MINUTES}); got ${JSON.stringify(value)}.`);
  }
  return value;
}

export function parseAtlasMode(value: unknown, where: string): AtlasMode | undefined {
  if (value === undefined) return undefined;
  if (value !== "full" && value !== "index") {
    throw new ConfigError(`${where}: atlasMode must be "full" (every Atlas node whole in the head) or "index" (title, first line and size; the text is read by handle; the default); got ${JSON.stringify(value)}.`);
  }
  return value;
}

/** The Atlas mode a session started from this config runs in: the config's own, or Carto's default. */
export function atlasModeOf(config: Pick<GlobalConfig, "atlasMode">): AtlasMode {
  return config.atlasMode ?? DEFAULT_ATLAS_MODE;
}

function parseEndpoint(value: unknown, where: string, key = "llamaSwapEndpoint"): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new ConfigError(`${where}: ${key} must be a string URL; got ${typeof value}.`);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`${where}: ${key} is not a valid URL: "${value}".`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ConfigError(`${where}: ${key} must be http(s); got "${url.protocol}".`);
  }
  return value.replace(/\/+$/, "");
}

function parseVisionModels(value: unknown, where: string, key = "visionModels"): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || id.trim() === "" || id !== id.trim())) {
    throw new ConfigError(`${where}: ${key} must be an array of exact, non-empty llama-swap model IDs.`);
  }
  return value as string[];
}

function parseLocalProviders(value: unknown, where: string): Record<string, LocalProviderConfig> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigError(`${where}: localProviders must be an object of name to { "endpoint": URL }.`);
  }
  const providers: Record<string, LocalProviderConfig> = {};
  for (const [name, entry] of Object.entries(value)) {
    if (!PROVIDER_NAME_PATTERN.test(name)) {
      throw new ConfigError(`${where}: localProviders name "${name}" must be lower-case letters, digits, "-" and "_", and start with a letter or digit.`);
    }
    if (RESERVED_PROVIDER_NAMES.includes(name)) {
      throw new ConfigError(`${where}: localProviders cannot use the name "${name}"; it is a provider of its own.`);
    }
    const key = `localProviders.${name}`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new ConfigError(`${where}: ${key} must be an object with an endpoint.`);
    }
    const record = entry as Record<string, unknown>;
    const endpoint = parseEndpoint(record.endpoint, where, `${key}.endpoint`);
    if (endpoint === undefined) throw new ConfigError(`${where}: ${key} needs an endpoint, e.g. "http://localhost:8888/v1".`);
    const contextWindow = parseContextWindow(record.contextWindow, where, `${key}.contextWindow`);
    const visionModels = parseVisionModels(record.visionModels, where, `${key}.visionModels`);
    providers[name] = {
      endpoint,
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(visionModels === undefined ? {} : { visionModels }),
    };
  }
  return providers;
}

function parseUserName(value: unknown, where: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new ConfigError(`${where}: userName must be a string, the name the agent calls you; got ${typeof value}.`);
  }
  if (value.trim().length === 0) {
    throw new ConfigError(`${where}: userName must not be empty — leave it out to use the account that launched Carto, or give a name.`);
  }
  return value.trim();
}

export function parseConfig(input: unknown, where = "config.json"): GlobalConfig {
  if (typeof input !== "object" || input === null) {
    throw new ConfigError(`${where}: expected a JSON object.`);
  }
  const record = input as Record<string, unknown>;
  if (record.version !== 1) {
    throw new ConfigError(`${where}: version must be 1; got ${JSON.stringify(record.version)}.`);
  }
  if (typeof record.model !== "string") {
    throw new ConfigError(`${where}: model must be a string like "llama-swap/ByteShape".`);
  }
  parseModelRef(record.model); // validates shape
  const llamaSwapEndpoint = parseEndpoint(record.llamaSwapEndpoint, where);
  const localProviders = parseLocalProviders(record.localProviders, where);
  const contextWindow = parseContextWindow(record.contextWindow, where);
  const anthropicContextWindow = parseContextWindow(record.anthropicContextWindow, where, "anthropicContextWindow");
  const collapseWarningPercent = parseCollapseWarningPercent(record.collapseWarningPercent, where);
  const userName = parseUserName(record.userName, where);
  const treePageSize = parseTreePageSize(record.treePageSize, where);
  const bashTimeoutSeconds = parseBashTimeoutSeconds(record.bashTimeoutSeconds, where);
  const bashMaxWaitSeconds = parseBashMaxWaitSeconds(record.bashMaxWaitSeconds, where);
  const jobReminderMinutes = parseJobReminderMinutes(record.jobReminderMinutes, where);
  const atlasMode = parseAtlasMode(record.atlasMode, where);
  const visionModels = parseVisionModels(record.visionModels, where);
  return {
    version: 1,
    model: record.model,
    ...(llamaSwapEndpoint === undefined ? {} : { llamaSwapEndpoint }),
    ...(localProviders === undefined ? {} : { localProviders }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(anthropicContextWindow === undefined ? {} : { anthropicContextWindow }),
    ...(collapseWarningPercent === undefined ? {} : { collapseWarningPercent }),
    ...(userName === undefined ? {} : { userName }),
    ...(treePageSize === undefined ? {} : { treePageSize }),
    ...(bashTimeoutSeconds === undefined ? {} : { bashTimeoutSeconds }),
    ...(bashMaxWaitSeconds === undefined ? {} : { bashMaxWaitSeconds }),
    ...(jobReminderMinutes === undefined ? {} : { jobReminderMinutes }),
    ...(atlasMode === undefined ? {} : { atlasMode }),
    ...(visionModels === undefined ? {} : { visionModels }),
  };
}

async function saveTo(path: string, config: GlobalConfig): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

export async function saveGlobalConfig(config: GlobalConfig, home: string = cartoHome()): Promise<string> {
  const path = cartoConfigPath(home);
  await saveTo(path, parseConfig(config, path));
  return path;
}

export interface LoadOptions {
  home?: string;
  /** "provider/modelId"; creates the file when missing, applied in memory otherwise. */
  modelOverride?: string;
  /**
   * Applies in memory; written to disk only when the file is being created.
   * It is the endpoint of the provider of the model the run starts on when
   * that is a name for `localProviders`, `llamaSwapEndpoint` otherwise.
   */
  llamaSwapEndpointOverride?: string;
  /**
   * Applies in memory; written to disk only when the file is being created.
   * It pins the provider of the model the run starts on: `anthropicContextWindow`
   * for an `anthropic/` model, the server's own `contextWindow` for a model of
   * a `localProviders` server, the top-level `contextWindow` otherwise.
   */
  contextWindowOverride?: number;
  /** Applies in memory; written to disk only when the file is being created. Overrides `collapseWarningPercent`. */
  collapseWarningPercentOverride?: number;
  /** Applies in memory; written to disk only when the file is being created. Overrides `userName`. */
  userNameOverride?: string;
  environment?: NodeJS.ProcessEnv;
}

/** The error for a model whose provider this configuration does not know. */
export function unknownProvider(provider: string, config: Pick<GlobalConfig, "localProviders">): ConfigError {
  const names = Object.keys(config.localProviders ?? {});
  return new ConfigError(
    `No provider named "${provider}" is configured. Use "llama-swap/<modelId>", "anthropic/<modelId>"` +
      `${names.length === 0 ? "" : `, or one of localProviders (${names.join(", ")})`}. ` +
      `To add a local server under this name, put it in localProviders in the global config, or give its address with --endpoint (see --help).`,
  );
}

/** `localProviders` with the command line's endpoint and window on one server; a name without an endpoint is left unknown. */
function withProviderOverrides(
  providers: Record<string, LocalProviderConfig> | undefined,
  name: string,
  endpoint: string | undefined,
  contextWindow: number | undefined,
): Record<string, LocalProviderConfig> | undefined {
  const current = providers !== undefined && Object.hasOwn(providers, name) ? providers[name] : undefined;
  const address = endpoint ?? current?.endpoint;
  if (address === undefined) return providers;
  // The same rules as the file: a name from the command line is checked too.
  return parseLocalProviders(
    { ...providers, [name]: { ...current, endpoint: address, ...(contextWindow === undefined ? {} : { contextWindow }) } },
    "command line",
  );
}

/**
 * Load the global config. When it is missing and a model override is given,
 * the file is created from the overrides. When it is missing and no model is
 * given, the error says exactly how to create it.
 */
export async function loadGlobalConfig(options: LoadOptions = {}): Promise<{ config: GlobalConfig; path: string; created: boolean }> {
  const home = options.home ?? cartoHome(options.environment);
  const path = cartoConfigPath(home);

  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (!isMissingFile(error)) {
      throw new ConfigError(`${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (options.modelOverride === undefined) {
      throw new ConfigError(
        `No Carto configuration exists at ${path}.\n` +
          `Create it with: carto --model llama-swap/ByteShape --endpoint http://localhost:8888/v1 --context-window 75000`,
      );
    }
    const { provider } = parseModelRef(options.modelOverride);
    if (onNamedProvider(provider) && options.llamaSwapEndpointOverride === undefined) throw unknownProvider(provider, {});
    const config = parseConfig(
      {
        version: 1,
        model: options.modelOverride,
        ...(onNamedProvider(provider)
          ? {
              localProviders: {
                [provider]: {
                  endpoint: options.llamaSwapEndpointOverride,
                  ...(options.contextWindowOverride === undefined ? {} : { contextWindow: options.contextWindowOverride }),
                },
              },
            }
          : {
              ...(options.llamaSwapEndpointOverride === undefined ? {} : { llamaSwapEndpoint: options.llamaSwapEndpointOverride }),
              ...(options.contextWindowOverride === undefined
                ? {}
                : { [windowPinKey(options.modelOverride)]: options.contextWindowOverride }),
            }),
        ...(options.collapseWarningPercentOverride === undefined ? {} : { collapseWarningPercent: options.collapseWarningPercentOverride }),
        ...(options.userNameOverride === undefined ? {} : { userName: options.userNameOverride }),
      },
      path,
    );
    await saveTo(path, config);
    return { config, path, created: true };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new ConfigError(`${path}: not valid JSON — ${error instanceof Error ? error.message : String(error)}`);
  }
  const config = parseConfig(parsed, path);
  let model = config.model;
  if (options.modelOverride !== undefined) {
    const trimmed = options.modelOverride.trim();
    parseModelRef(trimmed);
    model = trimmed;
  }
  const endpoint = options.llamaSwapEndpointOverride === undefined ? undefined : parseEndpoint(options.llamaSwapEndpointOverride, "--endpoint");
  const contextWindow = options.contextWindowOverride === undefined ? undefined : parseContextWindow(options.contextWindowOverride, "--context-window");
  const collapseWarningPercent =
    options.collapseWarningPercentOverride === undefined
      ? undefined
      : parseCollapseWarningPercent(options.collapseWarningPercentOverride, "--collapse-warning");
  const userName = options.userNameOverride === undefined ? undefined : parseUserName(options.userNameOverride, "--user");
  const merged: GlobalConfig = { version: 1, model };
  const { provider } = parseModelRef(model);
  const named = onNamedProvider(provider);
  const llamaSwapEndpoint = named ? config.llamaSwapEndpoint : endpoint ?? config.llamaSwapEndpoint;
  const localProviders = named ? withProviderOverrides(config.localProviders, provider, endpoint, contextWindow) : config.localProviders;
  const pinKey = named ? undefined : windowPinKey(model);
  const effectiveWindow = pinKey === "contextWindow" ? contextWindow ?? config.contextWindow : config.contextWindow;
  const effectiveAnthropicWindow = pinKey === "anthropicContextWindow" ? contextWindow ?? config.anthropicContextWindow : config.anthropicContextWindow;
  const effectiveCollapseWarning = collapseWarningPercent ?? config.collapseWarningPercent;
  if (llamaSwapEndpoint !== undefined) merged.llamaSwapEndpoint = llamaSwapEndpoint;
  if (localProviders !== undefined) merged.localProviders = localProviders;
  if (effectiveWindow !== undefined) merged.contextWindow = effectiveWindow;
  if (effectiveAnthropicWindow !== undefined) merged.anthropicContextWindow = effectiveAnthropicWindow;
  if (effectiveCollapseWarning !== undefined) merged.collapseWarningPercent = effectiveCollapseWarning;
  if (config.treePageSize !== undefined) merged.treePageSize = config.treePageSize;
  if (config.bashTimeoutSeconds !== undefined) merged.bashTimeoutSeconds = config.bashTimeoutSeconds;
  if (config.bashMaxWaitSeconds !== undefined) merged.bashMaxWaitSeconds = config.bashMaxWaitSeconds;
  if (config.jobReminderMinutes !== undefined) merged.jobReminderMinutes = config.jobReminderMinutes;
  if (config.atlasMode !== undefined) merged.atlasMode = config.atlasMode;
  if (config.visionModels !== undefined) merged.visionModels = config.visionModels;
  const effectiveName = userName ?? config.userName;
  if (effectiveName !== undefined) merged.userName = effectiveName;
  return { config: merged, path, created: false };
}

/**
 * Update only `model` in an existing global config file, preserving all other
 * fields on disk. No-op if the config file does not exist. Refused for a local
 * server the file has no address for.
 */
export async function updateConfigModel(
  model: string,
  home: string = cartoHome(),
): Promise<boolean> {
  const trimmed = model.trim();
  parseModelRef(trimmed);
  const path = cartoConfigPath(home);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw new ConfigError(`${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new ConfigError(`${path}: not valid JSON — ${error instanceof Error ? error.message : String(error)}`);
  }
  const current = parseConfig(parsed, path);
  if (current.model === trimmed) return false;
  // A server given with --endpoint is known to this run only. Saved as the
  // model of a file that does not name it, it would stop the next start.
  const { provider } = parseModelRef(trimmed);
  if (onNamedProvider(provider) && !Object.hasOwn(current.localProviders ?? {}, provider)) {
    throw new ConfigError(`${trimmed} is for this run only. To keep it, add "${provider}" to localProviders in ${path}.`);
  }
  // The same for llama-swap, unless the file is on llama-swap without an address already.
  if (provider === "llama-swap" && current.llamaSwapEndpoint === undefined && parseModelRef(current.model).provider !== provider) {
    throw new ConfigError(`${trimmed} is for this run only. To keep it, add llamaSwapEndpoint to ${path}.`);
  }
  await saveTo(path, { ...current, model: trimmed });
  return true;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT";
}
