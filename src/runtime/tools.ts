// -> SPEC.md -- §7: what each tool does; its description is the authority on that and on its bounds
import { lstatSync, realpathSync, type Stats, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";

import { arr, int, lit, obj, oneOf, opt, str, union } from "@earendil-works/pi-schema";
import type { ToolExecutionApi, ToolExecutionResult, ToolRegistration } from "@earendil-works/pi-durable";
import { defineTool, InboxDoc } from "@earendil-works/pi-durable";
// -> ADR-0007 -- §12: the file tools are pi's, with a wall and one check added
import { createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { getOrThrow } from "@earendil-works/pi-durable/env";

import type { AtlasNode, CartoBrain, Attachment, ChatRecord, PinnedEphemeral } from "../domain/records.js";
import type { PromptItem } from "../ui/prompt-handles.js";
import { findByHandle, handleOf } from "../domain/handles.js";
import { NEXT_LEDGER_ID, atlasNodeLines, type AtlasMode } from "../domain/projection.js";
import { treeKey, type TreeHandleLookup } from "./tree-handles.js";
import type { BrainStore } from "./brain-store.js";
import { assertFileScope, assertPinnableFile, canonicalUnderRoot, lexicalProjectPath, resolveToolFile, type PathScope } from "./workspace.js";
import { RestCallDoc, RestDoc, SleepTask } from "./sleep-task.js";
import type { PendingWrite } from "../domain/state-block.js";
import { applyWrite, type BrainWrite } from "../domain/brain.js";
import { COLLAPSE_WARNING_PERCENT, thousands } from "../domain/state-block.js";
import { forecastCollapse } from "./collapse.js";
import { headCosts, headLimitPercent, headLimitSentence, largestCosts, unremovableTokens } from "./head-limit.js";
import { enabledSkills } from "./skills.js";
import { createJobTable, hasJob, jobWaitRefusal, missingJobMessage, noteFileEdit, refuseJobWaitOnce, watchJob, type JobTable, type JobWatchEnd } from "./jobs.js";


export interface ToolSession {
  /** What the agent calls the person, in every text a tool shows it: the configured name, or the account. */
  person: string;
  /** How every head of this session is built or forecast. Absent: "full". */
  atlasMode?: AtlasMode;
  /** Whether the active model takes images, asked when it is used; undefined when the model is not known. */
  modelSupportsImages?: () => boolean | undefined;
  /** The agent's Brain writes since this session was opened; in memory only. */
  pending: PendingWrite[];
  /** Why a collapse was asked for, by the tool or by a limit; the host acts on it when the run settles. Null: none. */
  collapseRequested: string | null;
  collapseTrigger?: "agent" | "automatic" | null;
  /** In tokens. 0 or absent: unknown, and the head limit is not checked. */
  contextWindow?: number;
  // -> SPEC.md -- §4: the head limit sits a fixed gap under it
  /** In percent of the window. Absent: `COLLAPSE_WARNING_PERCENT`. */
  collapseWarningPercent?: number;
  // -> ADR-0007 -- §4: the head limit and the `after collapse:` line are one sum
  /** Estimated tokens of prompt, tools and a state block. Absent: no state yet, and the head limit is not checked. */
  collapseBesideHeadTokens?: number;
  /** The J handles in `keep`: the next collapse does not remove these exited jobs. */
  collapseKeepJobs?: string[];

  /** The person sets it; `create` and `edit` then refuse, except in the scratch folder. */
  readOnly: boolean;
  /** With "relaxed", `read` and `edit` take paths outside the project too; `create` never does. Absent: "strict". */
  pathScope?: PathScope;
  /** Names of the skills that are on for this project. */
  skills?: string[];
  generation: string;
  /** The last `X`, `R` and `S` numbers of earlier generations; this one goes on from there. */
  handleBase?: import("../domain/item-handles.js").HandleBase;
  /** The pinned items in the frozen head, by handle; `liveEphemera` has the items of the last request. */
  headEphemera?: Map<string, PinnedEphemeral>;
  liveEphemera?: Map<string, PinnedEphemeral>;
  loadPromptItems?: () => Promise<PromptItem[]>;
  refreshHeadEphemera?: () => Promise<void>;
  // -> SPEC.md -- §10: a timed rest and its wake do not clear it
  /** Characters in the agent's longest plain-text part since the person's last message, trimmed. */
  unsentText?: number;
  // -> SPEC.md -- §10: once for each message of the person, so it cannot loop
  restRefused?: boolean;
  // -> ADR-0007 -- §9: which ends of a run are not noted here
  /** Runs that failed since the session was opened: why, and the entry each stands after. In memory only. */
  runFailures?: Array<{ readonly after: number; readonly text: string }>;
  /** Called when a run failed and no collapse was asked for; sends what waits behind it. */
  onRunFailed?: () => void;
  /** Called after each `chat`, so a host that prints lines prints it before the run ends. */
  onChat?: () => Promise<void>;
}

// -> ADR-0007 -- §14: it only skips an empty closing word; length does not tell an answer
/** In characters. */
export const REST_UNSENT_TEXT_MIN = 50;

export const restUnsentRefusal = (them: string): string =>
  `Not resting: ${them}'s last message has no reply in chat, and ${them} cannot see the plain text you wrote. Send what is for them with \`chat\`, then sleep. If none of it is for them, call sleep again.`;

// -> SPEC.md -- §10: a system notice is neither a message nor a reply
/** Whether the newest Chat record of the person or the agent is the person's. */
export const personAwaitsReply = (chat: readonly ChatRecord[]): boolean => {
  return chat.findLast((record) => record.author !== "system")?.author === "user";
};

export interface ToolDeps {
  root: string;
  brain: BrainStore;
  session: ToolSession;
  jobs?: JobTable;
  /** Where skills are looked for. Absent: the person's folder and Carto's own. */
  skillRoots?: readonly string[];
  /** False leaves `sleep` out of the list, so a call to it fails as an unknown tool. Absent: on. */
  sleep?: boolean;
}

// -> ADR-0007 -- §13: no limit on length, because the person set none
const Text = str();
const HandleRef = str();

const normalizeHandle = (handle: string): string => handle.trim().toUpperCase();

// -> ADR-0007 -- §13: an older Brain may still name a `U` handle
const retiredPersonHandle = (handle: string): string =>
  `${normalizeHandle(handle)} is not a handle any more: the person's messages are Chat records and carry their C handle (for example C3). Use that handle in \`collapse\`'s \`archive\` or \`delete\`, or as an atlas attachment (kind "record"); only the person can pin a Chat record.`;

function resolveKnown(brain: CartoBrain, handle: string, kinds: readonly string[], what: string): { kind: string; id: string } {
  if (/^U\d+$/.test(normalizeHandle(handle))) throw new Error(retiredPersonHandle(handle));
  const found = findByHandle(brain.handles, normalizeHandle(handle));
  if (found === undefined || !kinds.includes(found.kind)) {
    throw new Error(
      `No ${what} here has the handle ${normalizeHandle(handle)}. Handles are minted from what is in your context; take one from there, or leave the handle out to create a new record.`,
    );
  }
  return { kind: found.kind, id: found.id };
}

/** The record and its kind. Throws for an unknown handle, and for one that names no record any more. */
function resolveRecord(
  brain: CartoBrain,
  handle: string,
): { kind: "ledger" | "chat" | "atlas"; id: string; mark?: { action: string; author: "user" | "agent" }; pinned?: "user" | "agent" } {
  const target = resolveKnown(brain, handle, ["ledger", "chat", "atlas"], "Brain record");
  const kind = target.kind as "ledger" | "chat" | "atlas";
  const record =
    kind === "ledger"
      ? brain.ledger.find((entry) => entry.id === target.id)
      : kind === "atlas"
        ? brain.atlas.find((node) => node.id === target.id)
        : brain.chat.find((entry) => entry.id === target.id);
  if (record === undefined) {
    throw new Error(`${normalizeHandle(handle)} is not in the Brain any more, so no tool can reach it. Nothing to do: it is gone.`);
  }
  return {
    kind,
    id: target.id,
    ...(record.mark === undefined ? {} : { mark: record.mark }),
    ...("pinned" in record && record.pinned !== undefined ? { pinned: record.pinned } : {}),
  };
}

// -> SPEC.md -- §3.2: the person's pin holds a record against the agent
const personPinned = (handle: string, them: string): string =>
  `${normalizeHandle(handle)} is pinned by ${them}, so it stays: you cannot archive or delete it. Only ${them} can unpin it or retire it.`;

/** An item or an Atlas node by its id, a file by its canonical path. */
type PinTarget = { kind: "ephemeral"; id: string } | { kind: "file"; path: string } | { kind: "atlas"; id: string };
/** What one `keep` handle asks for; no `write` when nothing changes. */
interface PinPlan { write?: BrainWrite; target: PinTarget }
/** A record that `collapse` archives or deletes, with the handle the call named it by. */
type RetireTarget = ReturnType<typeof resolveRecord> & { handle: string };

const pendingWrite = (session: ToolSession, write: PendingWrite): void => {
  session.pending.push(write);
};

// -> ADR-0007 -- §13: the file need not exist, and the stale mark notices it
/** Throws for a path outside the project or in `.brain`, and for an unknown handle. */
function resolveAttachment(
  current: CartoBrain,
  root: string,
  attachment: { kind: "file"; path: string } | { kind: "record"; handle: string },
): Attachment {
  if (attachment.kind === "file") {
    lexicalProjectPath(root, attachment.path);
    assertFileScope(root, attachment.path, "strict");
    return { kind: "file", path: attachment.path };
  }
  const found = findByHandle(current.handles, normalizeHandle(attachment.handle));
  if (/^U\d+$/.test(normalizeHandle(attachment.handle))) throw new Error(retiredPersonHandle(attachment.handle));
  if (found === undefined) {
    throw new Error(
      `No record has the handle ${normalizeHandle(attachment.handle)}. Attach by the handle of a record in your context, or give a file path with \`kind: "file"\`.`,
    );
  }
  return { kind: "record", id: found.id };
}

const textOutput = (text: string): ToolExecutionResult => ({ output: [{ type: "text", text }] });
const errorOutput = (text: string): ToolExecutionResult => ({ output: [{ type: "text", text }], isError: true });

// -> SPEC.md -- §7: a parameter written twice arrives as one string, with the markup between the two values
const REPEATED_PARAMETER = /<\/parameter>\s*<parameter(?:=|\s+name=)["']?([\w.-]*)/;

// -> SPEC.md -- §7: file text and a shell line may hold this markup on purpose
/** The arguments that are not checked; `true` is the whole tool. */
const MARKUP_ALLOWED: Record<string, true | readonly string[]> = { read: true, edit: true, create: true, bash: ["command"] };

/** The top-level argument that holds the markup, and the parameter written twice; undefined when there is none. */
export function repeatedParameterIn(toolName: string, args: unknown): { argument: string; repeated: string } | undefined {
  const allowed = MARKUP_ALLOWED[toolName];
  if (allowed === true || args === null || typeof args !== "object") return undefined;
  const seam = (value: unknown): string | undefined => {
    if (typeof value === "string") return REPEATED_PARAMETER.exec(value)?.[1];
    if (value === null || typeof value !== "object") return undefined;
    for (const inner of Object.values(value)) {
      const found = seam(inner);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  for (const [argument, value] of Object.entries(args)) {
    if (allowed?.includes(argument)) continue;
    const repeated = seam(value);
    if (repeated !== undefined) return { argument, repeated: repeated.length === 0 ? argument : repeated };
  }
  return undefined;
}

// -> SPEC.md -- §7: such a call would store or act on the markup and every copy of the value
export function refusingRepeatedParameters(tool: ToolRegistration): ToolRegistration {
  return {
    ...tool,
    execute: async (args, api, context) => {
      const found = repeatedParameterIn(tool.name, args);
      if (found !== undefined) {
        throw new Error(
          `This \`${tool.name}\` call was malformed: \`${found.argument}\` holds the markup \`</parameter><parameter=${found.repeated}>\`, so the parameter \`${found.repeated}\` was written more than once. Nothing was done. Send the call again with each parameter written once.`,
        );
      }
      return tool.execute(args, api, context);
    },
  };
}

/** `f3`, `F03` and ` F3 ` all give F3; anything that is no D or F handle comes back trimmed, in upper case. */
function canonicalTreeHandle(handle: string): string {
  const [, kind, number] = /^([DF])0*(\d+)$/i.exec(handle.trim()) ?? [];
  return kind === undefined ? handle.trim().toUpperCase() : `${kind.toUpperCase()}${number}`;
}

const looksLikeTreeHandle = (text: string): boolean => /^\s*[DF]\d+\s*$/i.test(text);

const looksLikeAtlasHandle = (text: string): boolean => /^\s*A\d+\s*$/i.test(text);

/** Whether the project root holds a regular file with exactly this name, or a link to one. */
function isRealFile(root: string, name: string): boolean {
  try { return statSync(resolve(root, name.trim())).isFile(); } catch { return false; }
}

// -> ADR-0007 -- §13: a pin on a read of a node goes on the node
/** The live node that a `read` of this path quotes; undefined when the read was of a file. Never throws. */
export function atlasNodeQuoted(root: string, current: Pick<CartoBrain, "handles" | "atlas">, path: string | undefined): { id: string; handle: string } | undefined {
  if (path === undefined || !looksLikeAtlasHandle(path) || isRealFile(root, path)) return undefined;
  const handle = normalizeHandle(path);
  const found = findByHandle(current.handles, handle);
  if (found?.kind !== "atlas" || !current.atlas.some((candidate) => candidate.id === found.id)) return undefined;
  return { id: found.id, handle };
}

function atlasNodeRead(root: string, current: CartoBrain, path: string): AtlasNode | undefined {
  if (!looksLikeAtlasHandle(path) || isRealFile(root, path)) return undefined;
  const named = normalizeHandle(path);
  const found = findByHandle(current.handles, named);
  const node = found?.kind === "atlas" ? current.atlas.find((candidate) => candidate.id === found.id) : undefined;
  // -> ADR-0007 -- §12: pi's "no such file" would send the agent looking for a file
  if (node === undefined) {
    throw new Error(`No Atlas node here has the handle ${named}, and no file is named ${named}. Take a handle from the Atlas in your context.`);
  }
  return node;
}

/** The node as a full head holds it: header, text, links and attachments. */
const atlasNodeText = (current: CartoBrain, node: AtlasNode): string => atlasNodeLines(current, node).join("\n");

async function lookupTreeHandle(root: string, brain: BrainStore, handle: string): Promise<TreeHandleLookup> {
  return (await brain.treeHandles(root)).resolve(canonicalTreeHandle(handle));
}

/** A retired handle names the path it last had; an unknown one says what to use instead. */
function refusedTreeHandle(found: Exclude<TreeHandleLookup, { state: "active" }>, raw: string): Error {
  if (found.state === "retired") {
    return new Error(`${found.handle} named ${found.rel}, which was deleted or moved, so the handle is retired and is never reused. Give a path: find the file with \`rg --files\` in \`bash\` (a moved file gets a new handle).`);
  }
  const named = canonicalTreeHandle(raw);
  return new Error(
    `${named} is an unknown handle (a typo, or one from an older session, which no longer resolves). Give a path; \`rg --files\` in \`bash\` lists them (a file literally named ${named} is \`./${raw.trim()}\`).`,
  );
}

// -> SPEC.md -- §5.4: which paths never get a handle
/** The handle, given now if there is none yet; undefined when the path cannot have one. */
async function handleOfTouched(root: string, brain: BrainStore, absolute: string, kind: "file" | "dir" = "file"): Promise<string | undefined> {
  try {
    try { lstatSync(absolute); } catch { return undefined; }
    const key = treeKey(root, absolute);
    if (key.split("/").some((part) => part === ".brain" || part === ".git")) return undefined;
    const [handle] = await (await brain.treeHandles(root)).assign([absolute], kind);
    return handle;
  } catch {
    return undefined;
  }
}

// -> resolveToolFile -- finds the file by the rule of pi's own tools
async function handleOfPathArg(root: string, brain: BrainStore, scope: PathScope, path: string): Promise<string | undefined> {
  try {
    return await handleOfTouched(root, brain, resolveToolFile(root, path, scope));
  } catch {
    return undefined;
  }
}

function withHandleNote<T extends { output?: ToolExecutionResult["output"] }>(result: T, handle: string | undefined): T {
  if (handle === undefined || result.output === undefined) return result;
  return { ...result, output: [...result.output, { type: "text" as const, text: `(${handle})` }] };
}

// -> ADR-0007 -- §12: a real file with the name of a handle is still the file, unless that handle is active
/** The path a D or F handle names, or `path` itself when it is none. Throws for a retired or unknown handle. */
async function fileToolPath(root: string, path: string, brain: BrainStore): Promise<string> {
  if (!looksLikeTreeHandle(path)) return path;
  const found = await lookupTreeHandle(root, brain, path);
  if (found.state === "active") return found.path;
  try {
    if (statSync(resolve(root, path.trim())).isFile()) return path;
  } catch { /* not a file: fall through to the explanation */ }
  throw refusedTreeHandle(found, path);
}

// -> ADR-0007 -- §12: checked at the file operations, on the path pi really uses
function fileToolApi<T extends ToolExecutionApi>(api: T, root: string, scope: PathScope, readOnly = false): T {
  const env = api.env;
  if (env === undefined) return api;
  const operations = new Set(["exists", "openBinaryReader", "fileInfo", "readTextFile", "writeFile"]);
  const scoped = new Proxy(env, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (key === "absolutePath") {
        return async (...args: unknown[]) => {
          const result = await Reflect.apply(value, target, args) as { ok: boolean; value?: string };
          if (result.ok && result.value !== undefined) assertFileScope(root, result.value, scope);
          return result;
        };
      }
      if (typeof key === "string" && operations.has(key)) {
        return (path: string, ...args: unknown[]) => {
          assertFileScope(root, path, scope);
          // -> ADR-0007 -- §12: pi may have found the file under another spelling, so the write itself is judged
          if (readOnly && key === "writeFile" && !scratchWriteAllowed(root, path)) refuseWhenReadOnly(true);
          return Reflect.apply(value, target, [path, ...args]);
        };
      }
      return value.bind(target);
    },
  });
  return new Proxy(api, {
    get(target, key) {
      if (key === "env") return scoped;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function scopedRead(root: string, session: ToolSession, brain: BrainStore): ToolRegistration {
  const base = createReadTool();
  return defineTool({
    ...base,
    // -> ADR-0007 -- §12: pi's sentence states the bounds; the one on Atlas handles is for an index head only
    description: `${base.description ?? ""} Name the file by its handle (F, stable for the project) or a path; strict scope stays in the project, relaxed scope permits outside paths. The reply notes the file's handle. Use \`offset\` and \`limit\` to read only the slice you need.${session.atlasMode === "index" ? " An Atlas handle (such as A3) returns that node's full text." : ""}`,
    async execute(args, api, context) {
      // -> SPEC.md -- §7: in both modes, the whole node, with no slice and no file handle
      const current = await brain.read();
      const node = atlasNodeRead(root, current, pathOf(args));
      if (node !== undefined) return { output: [{ type: "text", text: atlasNodeText(current, node) }] };
      const path = await fileToolPath(root, pathOf(args), brain);
      const scope = session.pathScope ?? "strict";
      const result = await base.execute({ ...args, path }, fileToolApi(api, root, scope), context);
      if (result.output?.some((part) => part.type === "image")) {
        const ref = (await api.agent(context)).model;
        const model = ref === undefined ? undefined : api.models.getModel(ref.provider, ref.modelId);
        if (model?.input.includes("image") !== true) {
          return { output: [{ type: "text", text: "This is an image, but vision is not enabled for the current model. Configure a vision-capable model before reading it." }], isError: true };
        }
      }
      return withHandleNote(result, await handleOfPathArg(root, brain, scope, path));
    },
  });
}

// -> SPEC.md -- §7: all replacements or none, and never a new file
function scopedEdit(root: string, session: ToolSession, brain: BrainStore, readOnly: () => boolean, jobs: JobTable): ToolRegistration {
  const base = createEditTool();
  // -> ADR-0002 -- §9: a job that started before this edit runs the file as it was
  const written = <T extends { isError?: boolean }>(result: T, named: string): T => {
    if (result.isError !== true) noteFileEdit(jobs, named);
    return result;
  };
  return defineTool({
    ...base,
    // -> ADR-0007 -- §12: pi's own sentence states the bounds, and stays
    description: `${base.description ?? ""} Name the file by its handle (F, stable for the project) or a path; strict scope stays in the project, relaxed scope permits outside paths (must already exist; use \`create\` for a new file). All replacements match the current file and apply all-or-nothing. Errors in read only mode, except in the scratch folder.`,
    async execute(args, api, context) {
      const scope = session.pathScope ?? "strict";
      const scoped = fileToolApi(api, root, scope, readOnly());
      const path = await fileToolPath(root, pathOf(args), brain);
      if (!readOnly()) return withHandleNote(written(await base.execute({ ...args, path }, scoped, context), path), await handleOfPathArg(root, brain, scope, path));
      const absolute = resolveToolFile(root, path, scope);
      if (!scratchWriteAllowed(root, absolute)) refuseWhenReadOnly(true);
      return withHandleNote(written(await base.execute({ ...args, path: absolute }, scoped, context), path), await handleOfTouched(root, brain, absolute));
    },
  });
}

// -> ADR-0007 -- §12: pi's `write` overwrites, and refusing that is the one check Carto adds
function createFile(envRoot: string, brain: BrainStore, readOnly: () => boolean, jobs: JobTable): ToolRegistration {
  const write = createWriteTool();
  return defineTool({
    ...write,
    name: "create",
    description:
      "Create a new file at a path that is free. Never overwrites an existing path; parent directories are made as needed. The reply notes the new file's handle. Errors in read only mode, except in the scratch folder.",
    async execute(args, api, context) {
      const path = pathOf(args);
      const scoped = fileToolApi(api, envRoot, "strict", readOnly());
      const env = scoped.env;
      if (env === undefined) throw new Error("create needs the project environment");
      const absolute = getOrThrow(await env.absolutePath(path, context));
      if (readOnly() && !scratchWriteAllowed(envRoot, absolute)) refuseWhenReadOnly(true);
      if (getOrThrow(await env.exists(absolute, context))) {
        throw new Error(`${path} already exists, and creating a file never overwrites one. Change it with \`edit\`, or choose a path that is free.`);
      }
      const result = await write.execute({ ...args, path: absolute }, scoped, context);
      // -> ADR-0002 -- §9: a new file changes what a running job would load
      if ((result as { isError?: boolean }).isError !== true) noteFileEdit(jobs, path);
      return withHandleNote(result, await handleOfTouched(envRoot, brain, absolute));
    },
  });
}

const pathOf = (args: object): string => String((args as { path?: unknown }).path ?? "");

function resolveRealPath(absolute: string): string | undefined {
  const parts = absolute.split(sep);
  let current = parts[0] === "" ? sep : parts[0] ?? "";
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    if (part === undefined || part === "" || part === ".") continue;
    const candidate = join(current, part);
    let stats: Stats;
    try {
      stats = lstatSync(candidate);
    } catch {
      return join(candidate, ...parts.slice(i + 1).filter((p) => p !== "" && p !== "."));
    }
    if (stats.isSymbolicLink()) {
      try {
        current = realpathSync(candidate);
      } catch {
        return undefined;
      }
      continue;
    }
    current = candidate;
  }
  return current;
}

function scratchWriteAllowed(root: string, absolute: string): boolean {
  try {
    const scratchDir = join(resolve(root, ".scratch"), "carto");
    const stats = lstatSync(scratchDir);
    if (stats.isSymbolicLink() || !stats.isDirectory()) return false;
    const realBase = realpathSync(scratchDir);
    const real = resolveRealPath(absolute);
    if (real === undefined) return false;
    return real.startsWith(realBase + sep);
  } catch {
    return false;
  }
}

// -> SPEC.md -- §6.1: the tools stay offered, so this refusal is what the agent meets
function refuseWhenReadOnly(readOnly: boolean): void {
  if (readOnly) {
    throw new Error(
      "The project is in read only mode: you make no edit and no other destructive change while it is on. Read, answer, and say what you would change when you are asked for it. There is nothing to queue or to ask permission for.",
    );
  }
}

/** How many units of the head a refusal names. */
const HEAD_LIMIT_LISTED = 8;

// -> ADR-0007 -- §13: goes on when what the agent cannot remove is alone above the limit
/** Why this collapse is refused; undefined when it goes on, also with an unknown window or no state yet. */
async function headLimitRefusal(root: string, brain: BrainStore, session: ToolSession, planned: CartoBrain, messageId: string, them: string): Promise<string | undefined> {
  const window = session.contextWindow ?? 0;
  const beside = session.collapseBesideHeadTokens;
  if (window <= 0 || beside === undefined) return undefined;
  const warningPercent = session.collapseWarningPercent ?? COLLAPSE_WARNING_PERCENT;
  const limit = (window * headLimitPercent(warningPercent)) / 100;
  const forecast = forecastCollapse(root, planned, session.person, {
    archive: await brain.readArchive(),
    ...(session.atlasMode === undefined ? {} : { atlasMode: session.atlasMode }),
  });
  const total = beside + forecast.projection.total;
  if (total <= limit) return undefined;

  const table = forecast.brain.files.length === 0 ? undefined : await brain.treeHandles(root).catch(() => undefined);
  const costs = await headCosts(forecast, them, async (path) => table?.handleOfPath(path), messageId);
  if (unremovableTokens(beside, costs) > limit) return undefined;

  const percent = Math.ceil((total / window) * 100);
  const sizes = forecast.projection.sizes;
  const parts = [
    ["pinned files", sizes.files],
    ["atlas", sizes.atlas],
    ["chat", sizes.chat],
    ["ledger", sizes.ledger],
    ["pinned items", sizes.ephemera],
  ] as const;
  return [
    `The context did not collapse, and nothing was written. After this collapse, the new head would start the next context at ~${percent}% of the window (~${thousands(total)} of ${thousands(window)} tokens). ${headLimitSentence(warningPercent)}`,
    "What takes the space, largest first:",
    ...largestCosts(costs, HEAD_LIMIT_LISTED).map((cost) => `- ${cost.name} · ${cost.kind} · ~${thousands(cost.tokens)} tokens${cost.fixed === undefined ? "" : ` (${cost.fixed})`}`),
    `Parts: ${parts.filter(([, tokens]) => tokens > 0).map(([label, tokens]) => `${label} ~${thousands(tokens)}`).join(" · ")}${parts.some(([, tokens]) => tokens > 0) ? " · " : ""}system, tools and state ~${thousands(beside)}.`,
    "To get under the limit:",
    "- Leave out of `keep` each file you do not need whole. Read the lines you need when you need them.",
    "- List finished or stale records (A, L, C) in `archive`.",
    "- Keep fewer items in `keep`.",
    `Then call \`collapse\` again. What ${them} pinned stays and is counted: you cannot archive it or unpin it.`,
  ].join("\n");
}

export function createTools(deps: ToolDeps): ToolRegistration[] {
  const { root, brain, session } = deps;
  const jobs = deps.jobs ?? createJobTable({ root });
  // -> ADR-0007 -- §13: a description names the person, and not a role
  const them = session.person;

  const atlasKeepWords = session.atlasMode === "index" ? ", or A for an Atlas node the head must hold whole" : "";

  // -> SPEC.md -- §3.2: the agent's pin goes at the next `collapse` that does not list it
  const planAtlasPin = (current: CartoBrain, id: string, named: string): PinPlan => {
    const node = current.atlas.find((candidate) => candidate.id === id);
    if (node === undefined) throw new Error(`${named} is not in the Brain any more, so it cannot be kept.`);
    // -> ADR-0007 -- §13: a full head holds every node whole, so a pin would change nothing
    const nothing = node.pinned !== undefined || session.atlasMode !== "index";
    return {
      ...(nothing ? {} : { write: { kind: "atlas.pin", id, pinned: "agent", author: "agent" } as BrainWrite }),
      target: { kind: "atlas", id },
    };
  };

  // -> ADR-0007 -- §13: nothing is written here, so one wrong handle stops the whole call
  /** What a `keep` handle asks for. Throws when it names nothing that the agent can pin. */
  const planPin = async (current: CartoBrain, handle: string): Promise<PinPlan> => {
    const named = normalizeHandle(handle);
    if (/^U\d+$/.test(named)) throw new Error(retiredPersonHandle(named));
    if (findByHandle(current.handles, named)?.kind === "chat") {
      throw new Error(`${named} is a Chat record: it stays in the Brain until it is archived, so \`keep\` does not take it. Only ${them} can pin a Chat record.`);
    }
    // -> ADR-0007 -- §12: a real file with that name is still the file
    const atlasNamed = looksLikeAtlasHandle(named) && !isRealFile(root, handle) ? findByHandle(current.handles, named) : undefined;
    if (atlasNamed?.kind === "atlas") return planAtlasPin(current, atlasNamed.id, named);
    const item = session.headEphemera?.get(named) ?? session.liveEphemera?.get(named);
    if (item !== undefined) {
      // -> ADR-0007 -- §13: the item that was shown, not what took its number after an edit
      if (!session.headEphemera?.has(named) && session.loadPromptItems !== undefined) {
        const stillVisible = (await session.loadPromptItems()).some((candidate) => candidate.item?.id === item.id);
        if (!stillVisible) throw new Error(`${named} is no longer in the live context.`);
      }
      const target: PinTarget = { kind: "ephemeral", id: item.id };
      if (current.ephemeralDeletes?.includes(item.id)) throw new Error(`${named} is marked for deletion; the person must withdraw that mark before it can be kept.`);
      if (current.ephemera.find((candidate) => candidate.id === item.id)?.pinned === "user") return { target };
      // -> ADR-0007 -- §13: the path is the identity of the pin, because the collapse reads the file again
      const path = item.kind === "readResult" ? item.entity?.path : undefined;
      // -> ADR-0007 -- §13: a pin on the quotation would be read again as a file named "A3"
      const quotedNode = atlasNodeQuoted(root, current, path);
      if (quotedNode !== undefined) return planAtlasPin(current, quotedNode.id, quotedNode.handle);
      let resolved = path;
      if (path !== undefined && looksLikeTreeHandle(path)) {
        const found = await lookupTreeHandle(root, brain, path);
        if (found.state === "active") resolved = found.path;
        else {
          // -> ADR-0007 -- §12: this handle is not active, so a real file with its name is still the file
          let real = false;
          try { real = statSync(resolve(root, path.trim())).isFile(); } catch { /* absent */ }
          if (!real) throw refusedTreeHandle(found, path);
        }
      }
      if (item.containsImage) throw new Error(`${named} contains an image; image results cannot be pinned yet.`);
      const pinned: PinnedEphemeral = { ...item, pinned: "agent", ...(item.entity === undefined ? {} : { entity: { ...item.entity, ...(resolved === undefined ? {} : { path: resolved }) } }) };
      return { write: { kind: "ephemeral.pin", item: pinned }, target };
    }
    // -> ADR-0007 -- §13: compared by real path, stored under the root as it was given
    const canon = (path: string): string => canonicalUnderRoot(root, path);
    let filePath: string | undefined;
    if (looksLikeTreeHandle(named)) {
      const found = await lookupTreeHandle(root, brain, named);
      if (found.state === "active") filePath = found.path;
      else if (found.state === "retired") throw refusedTreeHandle(found, handle);
    }
    if (filePath === undefined) {
      const real = lexicalProjectPath(root, handle.trim());
      const lexical = canon(real);
      let isFile = false;
      try { isFile = statSync(real).isFile(); } catch { /* absent */ }
      if (isFile || current.files.some((file) => canon(file.path) === canon(lexical))) filePath = lexical;
    }
    if (filePath !== undefined) {
      const wanted = canon(filePath);
      const held = current.files.find((file) => canon(file.path) === wanted);
      const pinPath = held?.path ?? filePath;
      const target: PinTarget = { kind: "file", path: canon(pinPath) };
      if (held?.pinned === "user") return { target };
      assertPinnableFile(root, filePath);
      return { write: { kind: "file.pin", path: pinPath, pinned: "agent" }, target };
    }
    throw new Error(
      looksLikeTreeHandle(named)
        ? refusedTreeHandle({ state: "unknown", handle: canonicalTreeHandle(named) }, handle).message
        : looksLikeAtlasHandle(named)
          ? `No Atlas node here has the handle ${named}, and no file is named ${named}. Take a handle from the Atlas in your context.`
          : `${named} is not a file path or a visible ephemeral item. Brain records stay until they are archived or deleted.`,
    );
  };

  // -> ADR-0007 -- §13: a small change does not mean typing the whole record again
  /** The text to store. Throws for both `text` and `append`, for `append` on a new record, and for no text at all. */
  const writtenText = (what: string, text: string | undefined, append: string | undefined, previous: string | undefined): string => {
    if (text !== undefined && append !== undefined) {
      throw new Error("Give `text` (the complete text) or `append` (a line added to the end), not both. Nothing was written.");
    }
    if (append !== undefined) {
      if (previous === undefined) throw new Error(`\`append\` adds to an existing ${what}: pass its \`handle\`. For a new one, give \`text\`.`);
      return previous.length === 0 ? append : `${previous}\n${append}`;
    }
    if (text !== undefined) return text;
    if (previous === undefined) throw new Error(`A new ${what} needs \`text\`. To update one, pass its \`handle\`.`);
    return previous;
  };

  /** The record to archive or delete, checked. The caller must leave out the one that holds `next`. */
  const planRetire = (current: CartoBrain, handle: string): RetireTarget => {
    const named = normalizeHandle(handle);
    if (/^[XRS]\d+$/.test(named)) {
      throw new Error(`${named} is an ephemeral item: it leaves the context at this collapse unless it is in \`keep\`. \`archive\` and \`delete\` are for Brain records (A, L, C).`);
    }
    const target = resolveRecord(current, handle);
    if (target.pinned === "user") throw new Error(personPinned(handle, them));
    return { ...target, handle: named };
  };

  const tools: ToolRegistration[] = [
    defineTool({
      name: "chat",
      description:
        `Say something to ${them}. This is the only channel ${them} sees.`,
      parameters: obj({ text: Text }),
      replay: "safe",
      execute: async (args, api) => {
        const id = `chat:${api.callId}`;
        await brain.apply({ kind: "chat.record", record: { id, author: "agent", text: args.text, createdAt: api.now(), updatedAt: api.now() } }, api.now());
        pendingWrite(session, { kind: "chat", action: "record", id });
        await session.onChat?.();
        return textOutput(`Said to ${them}.`);
      },
    }),

    defineTool({
      name: "atlas",
      description:
        'Create or update an Atlas node: either lasting project understanding or a plan. A new node needs `title` and `text`, for example: {"title":"Parser design","text":"The parser checks input."}. Pass `handle` to update a node in place: give only what changes, and everything left out stays as it is, links and attachments too. Attach a node to the files it describes: when one of them changes, the state says that the node may be out of date. `append` adds a line to the end of the text, for example: {"handle":"A3","append":"Step 2 is done."}. `links` or `attachments`, when given, is the complete new set; an empty list clears it. Nodes need not connect to anything.' +
        (session.atlasMode === "index"
          ? " The index in your context shows a node's title and the first line of its text: make that line say what the node holds. `text` on an update replaces the whole text, so `read` the node first; `append` keeps what is there."
          : ""),
      parameters: obj({
        handle: opt(str({ description: "The node to update, such as A3. Leave out for a new node." })),
        title: opt(str({ description: "The node's name, describing the understanding or task. Needed for a new node; an update keeps it when left out." })),
        text: opt(str({ description: "The complete node text. Needed for a new node; an update keeps the text when left out." })),
        append: opt(str({ description: "Update only: a line added after the existing text. Not together with `text`." })),
        links: opt(arr(HandleRef, { description: "The complete set of Atlas handles this node links to. An update keeps the links when left out; [] clears them." })),
        attachments: opt(
          arr(
            union([
              obj({ kind: lit("file"), path: str() }),
              obj({ kind: lit("record"), handle: HandleRef }),
            ]),
            { description: "The complete set of attachments. An update keeps them when left out; [] clears them." },
          ),
        ),
      }),
      replay: "safe",
      execute: async (args, api) => {
        const current = await brain.read();
        const handleArg = args.handle;
        const updateTarget = handleArg === undefined ? undefined : resolveKnown(current, handleArg, ["atlas"], "Atlas record");
        const previous = updateTarget === undefined ? undefined : current.atlas.find((node) => node.id === updateTarget.id);
        const id = previous?.id ?? `atlas:${api.callId}`;
        // -> ADR-0007 -- §13: a model asks for a node's text this way
        if (previous !== undefined && args.title === undefined && args.text === undefined && args.append === undefined && args.links === undefined && args.attachments === undefined) {
          const handle = handleOf(current.handles, "atlas", previous.id) ?? normalizeHandle(handleArg ?? "");
          return textOutput(`Nothing was changed: the call gave only the handle. To read a node, use \`read\` with its handle. ${handle} in full:\n${atlasNodeText(current, previous)}`);
        }
        const title = args.title ?? previous?.title;
        if (title === undefined) throw new Error("A new Atlas node needs `title`. To update a node, pass its `handle`.");
        const text = writtenText("Atlas node", args.text, args.append, previous?.text);
        const links = args.links === undefined
          ? previous?.links ?? []
          : args.links.map((link) => resolveKnown(current, link, ["atlas"], "Atlas record").id);
        const attachments = args.attachments === undefined
          ? previous?.attachments ?? []
          : args.attachments.map((attachment) => resolveAttachment(current, root, attachment));
        const next = await brain.apply(
          {
            kind: "atlas.upsert",
            node: {
              id,
              title,
              text,
              links,
              attachments,
              createdAt: previous?.createdAt ?? api.now(),
              updatedAt: api.now(),
            },
          },
          api.now(),
        );
        pendingWrite(session, { kind: "atlas", action: previous === undefined ? "create" : "update", id });
        return textOutput(`Atlas node ${handleOf(next.handles, "atlas", id) ?? "(unnamed)"} is written.`);
      },
    }),

    defineTool({
      name: "ledger",
      description:
        `Create or update a lightweight Ledger record (goal, note, question, instruction, or progress) holding where you are now. A new record needs \`kind\` and \`text\`, for example: {"kind":"progress","text":"What is being worked on."}. Pass \`handle\` to update a record in place: give only what changes, and everything left out stays as it is, for example: {"handle":"L3","status":"closed"}. \`append\` adds a line to the end of the text. \`answer\` answers a question ${them} asked. The record set by \`collapse\`'s \`next\` cannot be edited here.`,
      parameters: obj({
        handle: opt(str({ description: "The record to update, such as L3. Leave out for a new record." })),
        kind: opt(oneOf(["goal", "note", "question", "instruction", "progress"] as const, { description: "What the record is. Needed for a new record; an update keeps it when left out." })),
        text: opt(str({ description: "The complete record text. Needed for a new record; an update keeps the text when left out." })),
        append: opt(str({ description: "Update only: a line added after the existing text. Not together with `text`." })),
        status: opt(oneOf(["open", "answered", "closed"] as const, { description: "A new record is open. An update keeps the status when left out; giving `answer` makes it answered." })),
        answer: opt(Text),
      }),
      replay: "safe",
      execute: async (args, api) => {
        const current = await brain.read();
        const handleArg = args.handle;
        const updateTarget = handleArg === undefined ? undefined : resolveKnown(current, handleArg, ["ledger"], "Ledger record");
        if (updateTarget?.id === NEXT_LEDGER_ID) {
          throw new Error(`${normalizeHandle(handleArg as string)} is the next step, set by \`collapse\`. Write your notes in a new Ledger record (leave \`handle\` out), and name the next step in \`collapse\`'s \`next\`.`);
        }
        const previous = updateTarget === undefined ? undefined : current.ledger.find((entry) => entry.id === updateTarget.id);
        const id = previous?.id ?? `ledger:${api.callId}`;
        const kind = args.kind ?? previous?.kind;
        if (kind === undefined) {
          throw new Error("A new Ledger record needs `kind`: goal, note, question, instruction, or progress. To update a record, pass its `handle`.");
        }
        const text = writtenText("Ledger record", args.text, args.append, previous?.text);
        const answer = args.answer === undefined ? previous?.answer ?? null : { text: args.answer };
        const status = args.status ?? (args.answer === undefined ? previous?.status ?? "open" : "answered");
        const next = await brain.apply(
          {
            kind: "ledger.upsert",
            entry: {
              id,
              kind,
              text,
              status,
              answer,
              createdAt: previous?.createdAt ?? api.now(),
              updatedAt: api.now(),
            },
          },
          api.now(),
        );
        pendingWrite(session, { kind: "ledger", action: previous === undefined ? "create" : "update", id });
        return textOutput(`Ledger record ${handleOf(next.handles, "ledger", id) ?? "(unnamed)"} is written.`);
      },
    }),

    scopedRead(root, session, brain),

    scopedEdit(root, session, brain, () => session.readOnly, jobs),

    createFile(root, brain, () => session.readOnly, jobs),

    defineTool({
      name: "skill",
      description:
        `Read the page of a skill ${them} has turned on for this project. The state lists those skills by name with one line on what each is for; the page says how to use it. Reading it changes nothing.`,
      parameters: obj({ name: str({ description: "A skill's name from the state's `skills` list." }) }),
      replay: "safe",
      execute: async (args) => {
        const on = enabledSkills(session.skills, deps.skillRoots);
        const skill = on.find((candidate) => candidate.name === args.name.trim());
        if (skill === undefined) {
          return errorOutput(
            on.length === 0
              ? `No skill is turned on for this project, so there is no page to read. ${them} turns skills on and off.`
              : `No skill named ${args.name.trim()} is turned on. The ones that are: ${on.map((candidate) => candidate.name).join(", ")}.`,
          );
        }
        return textOutput(`${skill.name} — ${skill.path}\n\n${skill.body}`);
      },
    }),

    defineTool({
      name: "collapse",
      description:
        `End this context and rebuild cleanly from the Brain and pinned files; everything unpinned outside the Brain is swept. \`message\` (at least 1 character) is a brief Chat update to ${them}: why you collapse and what comes next. \`next\` (at least 1 character) is the next step of the plan, or that the work is done; Carto keeps it in one Ledger record. \`keep\` lists the handles the next step needs (F or a project path, X, R, S${atlasKeepWords}): they are pinned, and every pin of yours not listed is removed; an exited job leaves at this collapse unless its J is listed (one with unread output, at the next). \`archive\` lists finished or stale Brain records (A, L, C) to archive at this collapse; either list may be empty. \`delete\` (optional) lists Brain records to remove for good instead of archiving; say in \`message\` what you delete. If a handle is wrong, nothing happens and the error lists each one.`,
      parameters: obj({
        message: str({
          minLength: 1,
          description: `Brief Chat message to ${them} explaining why you are collapsing and what comes next (at least 1 character). After a report with \`chat\`, one short line: do not repeat the report.`,
        }),
        next: str({
          minLength: 1,
          description: "The next step of the plan, or that the work is done (at least 1 character). It is written to the Ledger, so the rebuilt context has it.",
        }),
        keep: arr(str(), {
          description: `Handles the next step needs held through the collapse: F (or a project path), X, R, S${atlasKeepWords}. Exactly these stay pinned by you; your other pins are removed. A J keeps an exited job through this collapse. May be empty.`,
        }),
        archive: arr(str(), {
          description: "Handles of finished or stale Brain records (A, L, C) to archive at this collapse, your own old reports in Chat too; not a Chat record the person pinned. May be empty.",
        }),
        delete: opt(arr(str(), {
          description: "Handles of Brain records (A, L, C) to delete for good at this collapse, such as a wrong note. They are not in the archive afterwards. Leave out when there is none.",
        })),
      }),
      replay: "safe",
      execute: async (args, api) => {
        const message = args.message.trim();
        if (message.length === 0) {
          throw new Error(`\`collapse\` requires a non-empty \`message\` for ${them} explaining why you are collapsing and what comes next.`);
        }
        const nextStep = args.next.trim();
        if (nextStep.length === 0) {
          throw new Error("`collapse` requires a non-empty `next`: the next step of the plan, or that the work is done.");
        }
        // -> ADR-0007 -- §13: a wrong handle costs one more try and changes nothing
        const existing = await brain.read();
        const problems: string[] = [];
        const shownHandle = (handle: string): string => (handle.trim().length === 0 ? '""' : handle.trim());
        const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));
        const kept: PinPlan[] = [];
        // -> ADR-0002 -- §9: a J is not pinned, only spared by one sweep
        const keptJobs: string[] = [];
        for (const handle of args.keep) {
          if (/^J\d+$/i.test(handle.trim())) {
            const job = handle.trim().toUpperCase();
            if (hasJob(jobs, job)) keptJobs.push(job);
            else problems.push(`keep ${job}: ${missingJobMessage(jobs, job)}`);
            continue;
          }
          try { kept.push(await planPin(existing, handle)); }
          catch (error) { problems.push(`keep ${shownHandle(handle)}: ${reason(error)}`); }
        }
        const archived: RetireTarget[] = [];
        const deleted: RetireTarget[] = [];
        // -> ADR-0007 -- §13: left out and not refused, because this call writes the record again
        const leftOut = new Set<string>();
        const retire = (field: "archive" | "delete", handles: readonly string[], into: RetireTarget[]): void => {
          for (const handle of handles) {
            try {
              const target = planRetire(existing, handle);
              const { mark } = target;
              if (target.kind === "ledger" && target.id === NEXT_LEDGER_ID) leftOut.add(`${target.handle} was left in place: it holds \`next\`, which this collapse wrote again.`);
              // -> SPEC.md -- §4: a record the person marked keeps their mark, and the reply says so
              else if (mark?.author === "user") {
                if (mark.action !== field) leftOut.add(`${target.handle} keeps ${them}'s mark: ${mark.action}, not ${field}.`);
              }
              else into.push(target);
            }
            catch (error) { problems.push(`${field} ${shownHandle(handle)}: ${reason(error)}`); }
          }
        };
        retire("archive", args.archive, archived);
        retire("delete", args.delete ?? [], deleted);
        // -> ADR-0007 -- §13: a deletion cannot be undone, so nothing is guessed
        for (const target of deleted) {
          if (kept.some((pin) => pin.target.kind === "atlas" && target.kind === "atlas" && pin.target.id === target.id)) {
            problems.push(`delete ${target.handle}: it is in \`keep\` too. Name it in one list.`);
          }
          if (archived.some((other) => other.kind === target.kind && other.id === target.id)) {
            problems.push(`delete ${target.handle}: it is in \`archive\` too. Name it in one list.`);
          }
        }
        if (problems.length > 0) {
          throw new Error(
            `Nothing was written and the context did not collapse. Fix these handles, then call \`collapse\` again:\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
          );
        }

        // -> ADR-0007 -- §13: worked out on a copy, so a refused collapse leaves the Brain as it was
        const steps: Array<{ write: BrainWrite; pending?: PendingWrite }> = [];
        let planned = existing;
        const plan = (write: BrainWrite, pending?: PendingWrite): void => {
          planned = applyWrite(planned, write, api.now());
          steps.push({ write, ...(pending === undefined ? {} : { pending }) });
        };

        // -> ADR-0007 -- §13: a replay finds its record by the id of the call
        const id = `chat:${api.callId}`;
        if (!existing.chat.some((record) => record.id === id)) {
          plan(
            { kind: "chat.record", record: { id, author: "agent", text: message, createdAt: api.now(), updatedAt: api.now() } },
            { kind: "chat", action: "record", id },
          );
        }

        // -> SPEC.md -- §4.1: the collapse this call asks for applies the marks
        for (const [action, targets] of [["archive", archived], ["delete", deleted]] as const) {
          for (const target of targets) {
            if (target.mark?.action === action && target.mark.author === "agent") continue;
            plan({ kind: "mark.set", target: target.kind, id: target.id, action, author: "agent" }, { kind: target.kind, action: `mark ${action}`, id: target.id });
          }
        }

        // -> SPEC.md -- §3.2: exactly `keep` is pinned by the agent, and the person's pins stay
        for (const pin of kept) {
          if (pin.write !== undefined) plan(pin.write);
        }
        const keptItems = new Set(kept.flatMap((pin) => (pin.target.kind === "ephemeral" ? [pin.target.id] : [])));
        const keptFiles = new Set(kept.flatMap((pin) => (pin.target.kind === "file" ? [pin.target.path] : [])));
        const pinned = planned;
        for (const item of pinned.ephemera) {
          if (item.pinned === "agent" && !keptItems.has(item.id)) plan({ kind: "ephemeral.unpin", id: item.id, author: "agent" });
        }
        for (const file of pinned.files) {
          if (file.pinned === "agent" && !keptFiles.has(canonicalUnderRoot(root, file.path))) plan({ kind: "file.pin", path: file.path, pinned: null });
        }
        // -> ADR-0007 -- §13: so the index head does not grow back
        const keptNodes = new Set(kept.flatMap((pin) => (pin.target.kind === "atlas" ? [pin.target.id] : [])));
        for (const node of pinned.atlas) {
          if (node.pinned === "agent" && !keptNodes.has(node.id)) plan({ kind: "atlas.pin", id: node.id, pinned: null, author: "agent" });
        }

        // -> SPEC.md -- §4: one record, updated in place, so it keeps its handle
        const text = `Next: ${nextStep}`;
        const previous = pinned.ledger.find((entry) => entry.id === NEXT_LEDGER_ID);
        if (previous === undefined || previous.text !== text || previous.status !== "open" || previous.kind !== "progress") {
          plan(
            {
              kind: "ledger.upsert",
              entry: {
                id: NEXT_LEDGER_ID,
                kind: "progress",
                text,
                status: "open",
                answer: null,
                createdAt: previous?.createdAt ?? api.now(),
                updatedAt: api.now(),
                // -> SPEC.md -- §4.1: an update keeps the person's mark
                ...(previous?.mark?.author === "user" ? { mark: previous.mark } : {}),
              },
            },
            { kind: "ledger", action: previous === undefined ? "create" : "update", id: NEXT_LEDGER_ID },
          );
        }

        // -> SPEC.md -- §4: a head above the limit is refused, before anything is written
        const refusal = await headLimitRefusal(root, brain, session, planned, id, them);
        if (refusal !== undefined) return errorOutput(refusal);

        for (const step of steps) {
          await brain.apply(step.write, api.now());
          if (step.pending !== undefined) pendingWrite(session, step.pending);
        }

        session.collapseRequested = "the agent collapsed";
        session.collapseTrigger = "agent";
        session.collapseKeepJobs = keptJobs;
        return {
          output: [{ type: "text" as const, text: `Said to ${them}. This run ends here. The context rebuilds from the Brain, and the state block is your next turn.${[...leftOut].map((line) => ` ${line}`).join("")}` }],
          control: { terminate: true },
        };
      },
    }),

    defineTool({
      name: "sleep",
      description:
        `End the turn and rest. Omit \`seconds\` to rest until ${them} messages you, or pass whole seconds (at least 1) to wake on your own to a state update. A message from ${them} wakes you early. A rest does no work: while a job runs, first do the work that does not need its result. When nothing else can go on until the job ends, pass \`job\` with \`seconds\` as the longest rest (refused once if you did nothing else since it started; the same call again rests): you wake when the job exits, or, with \`until\`, when one line of its output contains that text, and the state update says which happened. To wait for anything else, start a job that ends when it is true (such as \`until test -f out.txt; do sleep 5; done\`) and rest on that job.`,
      parameters: obj({
        seconds: opt(int({ minimum: 1, description: `Whole seconds to rest before starting again. Omit to rest until ${them} messages you. With \`job\`: the longest to rest.` })),
        job: opt(str({ description: 'A running job\'s handle, such as "J3": wake when it exits. Needs `seconds`.' })),
        until: opt(str({ description: 'With `job`: wake when one line of the job\'s output contains this exact text (such as "listening on"), or when the job exits.' })),
      }),
      replay: "safe",
      execute: async (args, api, context) => {
        // -> SPEC.md -- §10: `until: "exit"` is the same as no `until`
        const job = args.job === undefined || args.job.trim() === "" ? undefined : normalizeHandle(args.job);
        const until = args.until === undefined || args.until.trim() === "" || args.until.trim().toLowerCase() === "exit" ? undefined : args.until.trim();
        if (job === undefined && until !== undefined) {
          throw new Error("`until` needs `job`: it is a text to wait for in a job's output. Give `job` (such as \"J1\") and `seconds` too, or leave `until` out.");
        }
        if (job !== undefined && args.seconds === undefined) {
          // -> ADR-0007 -- §14: a small model sleeps on a text that never comes
          throw new Error(`Give \`seconds\` too: the longest to rest if ${job} never ${until === undefined ? "exits" : `prints ${JSON.stringify(until)}`}. You wake earlier when it does.`);
        }
        if (args.seconds === undefined) {
          // -> SPEC.md -- §10: refused once when the person's last message has no reply but got plain text
          if (!session.restRefused && (session.unsentText ?? 0) >= REST_UNSENT_TEXT_MIN && personAwaitsReply((await brain.read()).chat)) {
            session.restRefused = true;
            session.unsentText = 0;
            return { output: [{ type: "text" as const, text: restUnsentRefusal(them) }] };
          }
          return { output: [{ type: "text" as const, text: `Resting until ${them} messages you.` }], control: { terminate: true } };
        }
        // -> ADR-0007 -- §14: the receipt and the rest are committed together, so a replay makes no second rest
        const seconds = args.seconds;
        // -> ADR-0007 -- §14: set only when the rest was not made
        let already: JobWatchEnd | undefined;
        // -> ADR-0002 -- §8: the first wait on a running job is refused
        let workFirst = false;
        await api.commit(async (tx) => {
          const receipt = await tx.doc(RestCallDoc, api.taskId);
          if (receipt.handled) return;
          if (job !== undefined) {
            // -> ADR-0007 -- §14: after the receipt, because a restart empties the job table
            watchJob(jobs, job, until, (end) => { already = end; })();
            if (already !== undefined) return;
            // -> ADR-0007 -- §14: this body can run a second time, so the flag holds the answer
            if (workFirst || refuseJobWaitOnce(jobs, job)) { workFirst = true; return; }
          }
          const rest = await tx.doc(RestDoc, api.conversationId);
          const inbox = await tx.doc(InboxDoc, api.conversationId);
          // -> ADR-0007 -- §14: any queued input ends the rest; its text may equal the marker
          const hasInput = inbox.items.some((item) => item.mode !== "write");
          rest.legacyAllowed = false;
          if (!hasInput) {
            const input = { seconds, tracked: true, ...(job === undefined ? {} : { job }), ...(until === undefined ? {} : { until }) };
            rest.active = await tx.createTask(SleepTask, input, { ownership: { kind: "conversation" }, background: true });
          } else {
            rest.active = null;
          }
          receipt.handled = true;
        }, context);
        const span = `${seconds} second${seconds === 1 ? "" : "s"}`;
        if (job !== undefined) {
          const found = already as JobWatchEnd | undefined;
          if (found?.kind === "gone") throw new Error(missingJobMessage(jobs, job));
          // -> ADR-0007 -- §14: nothing to wait for is a result, not an error
          if (found?.kind === "exited") {
            return { output: [{ type: "text" as const, text: `Not resting: ${job} already exited (${found.exit}). Read its output with \`bash\` and job ${job}.` }] };
          }
          if (workFirst) {
            return { output: [{ type: "text" as const, text: jobWaitRefusal(job, "Not resting", "call sleep again") }] };
          }
          if (found?.kind === "seen") {
            return { output: [{ type: "text" as const, text: `Not resting: the output of ${job} that you have not read already contains ${JSON.stringify(until)}. Read it with \`bash\` and job ${job}.` }] };
          }
          return {
            output: [{ type: "text" as const, text: `Resting until ${job} ${until === undefined ? "exits" : `prints ${JSON.stringify(until)} or exits`}, or ${span} at most, then starting again with a state update as your next turn.` }],
            control: { terminate: true },
          };
        }
        return {
          output: [{ type: "text" as const, text: `Resting ${span}, then starting again with a state update as your next turn.` }],
          control: { terminate: true },
        };
      },
    }),
  ];
  // -> SPEC.md -- §10: nothing the model is sent may name `sleep` when it is off
  return (deps.sleep === false ? tools.filter((tool) => tool.name !== "sleep") : tools).map(refusingRepeatedParameters);
}
