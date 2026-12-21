/**
 * The product tools (§7).
 *
 * Plain model text is not Chat. Every tool is scoped and unique; a tool's own
 * description is the authority on what it does and on any bound it carries
 * (§1, §7). A Brain write appears here as the tool's result and as a line in
 * the state's list of session-observed writes — never as a patch to
 * the frozen projection (§5.6).
 */
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";

import { arr, int, lit, obj, oneOf, opt, str, union } from "@earendil-works/pi-schema";
import type { ToolExecutionApi, ToolExecutionResult, ToolRegistration } from "@earendil-works/pi-durable";
import { defineTool, InboxDoc } from "@earendil-works/pi-durable";
// The file tools are the package's, not a layer beside them (§7): scoping is
// the env's cwd, and the two things Carto adds are the `.brain` wall and the
// existence check on `create` that the package's `write` does not offer.
import { createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { getOrThrow } from "@earendil-works/pi-durable/env";

import type { AtlasNode, CartoBrain, Attachment, ChatRecord, PinnedEphemeral } from "../domain/records.js";
import type { PromptItem } from "../ui/prompt-handles.js";
import { findByHandle, handleOf } from "../domain/handles.js";
import { NEXT_LEDGER_ID, atlasNodeLines, type AtlasMode } from "../domain/projection.js";
import { assignShownHandles, projectTreeView, renderTreeBlock } from "./project-tree.js";
import { treeKey, type TreeHandleLookup } from "./tree-handles.js";
import type { BrainStore } from "./brain-store.js";
import { assertFileScope, assertPinnableFile, canonicalUnderRoot, lexicalProjectPath, type PathScope } from "./workspace.js";
import { RestCallDoc, RestDoc, SleepTask } from "./sleep-task.js";
import type { PendingWrite } from "../domain/state-block.js";
import { applyWrite, type BrainWrite } from "../domain/brain.js";
import { COLLAPSE_WARNING_PERCENT, thousands, treeLabel } from "../domain/state-block.js";
import { forecastCollapse } from "./collapse.js";
import { headCosts, headLimitPercent, headLimitSentence, largestCosts, unremovableTokens } from "./head-limit.js";
import { enabledSkills } from "./skills.js";
import { createJobTable, hasJob, jobWaitRefusal, missingJobMessage, noteFileEdit, refuseJobWaitOnce, watchJob, type JobTable, type JobWatchEnd } from "./jobs.js";

const TREE_DEFAULT_DEPTH = 2;

export interface ToolSession {
  /**
   * What the agent calls the person: the configured name, or the account that
   * launched Carto. Every string a tool shows the agent names this person.
   */
  person: string;
  /**
   * How the head shows the Atlas (config `atlasMode`). Absent: "full". Every
   * head built or forecast for this session is built in this mode.
   */
  atlasMode?: AtlasMode;
  /** Active Pi model image-input capability, looked up at use time. */
  modelSupportsImages?: () => boolean | undefined;
  /** Pending Brain writes since the last rebuild; ephemeral, cleared at collapse. */
  pending: PendingWrite[];
  /** Where the `tree` tool last looked: the person's Tree view follows it. It is not a default for the next call. */
  tree: { anchor: string; depth: number; limit?: number; offset?: number };
  /** Set by the collapse tool; the host ends the generation and rebuilds when the run settles. */
  collapseRequested: string | null;
  /** Who triggered the pending collapse request (`agent` tool call vs forced `automatic` limit). */
  collapseTrigger?: "agent" | "automatic" | null;
  /** The context window in tokens. 0 or absent: unknown, and the head limit is not checked. */
  contextWindow?: number;
  /**
   * The collapse warning (config `collapseWarningPercent`), in percent of the
   * window. The head limit of the agent's `collapse` sits a fixed gap under it
   * (§4). Absent: the default, COLLAPSE_WARNING_PERCENT.
   */
  collapseWarningPercent?: number;
  /**
   * What the context holds beside the head, from the last state render: system,
   * tools and a state block, in estimated tokens. The after-collapse line adds
   * the forecast head to it, and so does the head limit. Absent: no render yet,
   * and the head limit is not checked.
   */
  collapseBesideHeadTokens?: number;
  /** J handles in the agent's `collapse` `keep`: those exited jobs are exempt from the next collapse's job sweep (§5.3). */
  collapseKeepJobs?: string[];

  /** Edit mode or read only mode (§6.1). The person sets it; `create` and `edit` refuse in read only mode. */
  readOnly: boolean;
  /** Strict keeps file tools in the project; relaxed lets read/edit use outside paths. */
  pathScope?: PathScope;
  /** Names of the skills the person has turned on for this project. */
  skills?: string[];
  /** The generation this context belongs to; recorded on context-sourced pins. */
  generation: string;
  /** Where this generation's `X`/`R`/`S` numbering starts: every number an earlier generation used is at or below it. */
  handleBase?: import("../domain/item-handles.js").HandleBase;
  /** The frozen head's pinned items by the handle they landed with, and the items exposed in the last request. */
  headEphemera?: Map<string, PinnedEphemeral>;
  liveEphemera?: Map<string, PinnedEphemeral>;
  loadPromptItems?: () => Promise<PromptItem[]>;
  refreshHeadEphemera?: () => Promise<void>;
  /**
   * The length of the longest plain-text part the agent wrote since the
   * person's last message, trimmed, over every run since then (a timed rest
   * and its wake do not clear it). The person never sees plain text, so a rest
   * until they write checks it (§10). 0 or absent: none.
   */
  unsentText?: number;
  /** A rest was already refused for unsent text since the person's last message; the next `sleep` rests, so it cannot loop. */
  restRefused?: boolean;
}

/**
 * The shortest plain text that counts as something the person may be waiting
 * for. It only skips an empty closing word ("Done."); a one-sentence answer is
 * longer. Length does not tell an answer from a closing remark: what does is
 * that the person's last message has no chat reply (docs/rest-unsent-answer-breaks.md).
 */
export const REST_UNSENT_TEXT_MIN = 50;

/** What `sleep` answers when it does not rest because the person's last message got plain text and no `chat`. */
export const restUnsentRefusal = (them: string): string =>
  `Not resting: ${them}'s last message has no reply in chat, and ${them} cannot see the plain text you wrote. Send what is for them with \`chat\`, then sleep. If none of it is for them, call sleep again.`;

/**
 * Whether the person's last message is still without a chat reply: the newest
 * Chat record written by the person or the agent is the person's. A system
 * notice is neither a message nor a reply.
 */
export const personAwaitsReply = (chat: readonly ChatRecord[]): boolean => {
  for (let index = chat.length - 1; index >= 0; index -= 1) {
    const author = chat[index]!.author;
    if (author !== "system") return author === "user";
  }
  return false;
};

export interface ToolDeps {
  root: string;
  brain: BrainStore;
  session: ToolSession;
  jobs?: JobTable;
  /** Where skills are looked for; absent means the person's and Carto's own. */
  skillRoots?: readonly string[];
  /**
   * The generation's snapshot of the sleep setting (§10). False leaves the
   * `sleep` tool out of the list, so a call to it fails as an unknown tool.
   * Absent: on.
   */
  sleep?: boolean;
}

// §1 and §2.5: no length limit the person did not set. An empty entry is the
// agent's own business — the prompt asks it to size what it writes — so these
// are plain strings and nothing here refuses on a count of characters.
const Text = str();
const HandleRef = str();
/** A handle is what a handle-taking tool acts on, so it cannot be empty (§1). */
const ExistingHandle = str({ minLength: 1, description: "A handle from your context, such as A3, L1, C2, F4." });

const normalizeHandle = (handle: string): string => handle.trim().toUpperCase();

/** `U` handles are gone: a person's message is its Chat record, named by its `C`. */
const retiredPersonHandle = (handle: string): string =>
  `${normalizeHandle(handle)} is not a handle any more: the person's messages are Chat records and carry their C handle (for example C3). Use that handle with mark, or as an atlas attachment (kind "record"); only the person can pin a Chat record.`;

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

/** One Brain record by handle, and the kind it lives under. */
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

/** The refusal for an agent mark on a Chat record the person pinned (§3.2). */
const personPinned = (handle: string, them: string): string =>
  `${normalizeHandle(handle)} is pinned by ${them}, so it stays: you cannot archive or delete it. Only ${them} can unpin it or retire it.`;

/** What a pin names: an ephemeral item by its id, a file by its canonical path, or an Atlas node by its id. */
type PinTarget = { kind: "ephemeral"; id: string } | { kind: "file"; path: string } | { kind: "atlas"; id: string };
/** One planned `pin` action: the write to apply (none when nothing changes), the reply, and what it names. */
interface PinPlan { write?: BrainWrite; reply: string; target: PinTarget }

const pendingWrite = (session: ToolSession, write: PendingWrite): void => {
  session.pending.push(write);
};

/**
 * Resolve one attachment: a file path that stays inside the project root
 * (scoped, never required to exist — the stale mark is what notices it), or
 * a handle naming any other record. The caller carries the resolved value.
 */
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

/**
 * The seam a model leaves when it writes one parameter twice in a call: the
 * first value's closing tag, then the opening tag of the next. The server's
 * parser keeps both, markup included, as one string (§7).
 */
const REPEATED_PARAMETER = /<\/parameter>\s*<parameter(?:=|\s+name=)["']?([\w.-]*)/;

/**
 * Arguments that carry file text or a shell line, where this markup can be
 * what the agent means to write. `true` exempts the whole tool.
 */
const MARKUP_ALLOWED: Record<string, true | readonly string[]> = { read: true, edit: true, create: true, bash: ["command"] };

/** The top-level argument whose value holds the seam, and the parameter it repeats. */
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

/**
 * The tool, refusing a call whose argument holds a repeated parameter before
 * anything runs: such a call would store or act on the markup and every copy
 * of the value (§7).
 */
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

/** `f3`, `F03` and ` F3 ` all name F3; anything that is not a D/F handle comes back trimmed and upper-cased. */
function canonicalTreeHandle(handle: string): string {
  const match = /^([DF])0*(\d+)$/i.exec(handle.trim());
  return match === null ? handle.trim().toUpperCase() : `${match[1]!.toUpperCase()}${match[2]}`;
}

const looksLikeTreeHandle = (text: string): boolean => /^\s*[DF]\d+\s*$/i.test(text);

const looksLikeAtlasHandle = (text: string): boolean => /^\s*A\d+\s*$/i.test(text);

/** Whether the project root holds a regular file with literally this name. */
function isRealFile(root: string, name: string): boolean {
  try { return statSync(resolve(root, name.trim())).isFile(); } catch { return false; }
}

/**
 * The Atlas node a `read` path names, when it is an Atlas handle. A real file
 * of that name is still the file, so this returns undefined for it, as for any
 * other path. A name shaped like an Atlas handle that names no node is an
 * error which says so: the package's "no such file" would send the agent
 * looking for a file.
 */
/**
 * The live Atlas node a `read` result quotes, by the path the read was given,
 * or undefined when the read was of a file. Never throws: a pin asks this of a
 * result that already exists.
 */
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
  // An archived or deleted node has no handle any more, so it is unknown too.
  if (node === undefined) {
    throw new Error(`No Atlas node here has the handle ${named}, and no file is named ${named}. Take a handle from the Atlas in your context.`);
  }
  return node;
}

/** A node's whole unit, as a `full` head holds it: header, text, links, attachments. */
const atlasNodeText = (current: CartoBrain, node: AtlasNode): string => atlasNodeLines(current, node).join("\n");

/** What the project's table says a handle names. A vanished path comes back retired. */
async function lookupTreeHandle(root: string, brain: BrainStore, handle: string): Promise<TreeHandleLookup> {
  return (await brain.treeHandles(root)).resolve(canonicalTreeHandle(handle));
}

/** The error for a handle that is not active: retired names the path it last had, unknown says what to use instead. */
function refusedTreeHandle(found: Exclude<TreeHandleLookup, { state: "active" }>, raw: string): Error {
  if (found.state === "retired") {
    return new Error(`${found.handle} named ${found.rel}, which was deleted or moved, so the handle is retired and is never reused. Use \`tree\` to find it (a moved file has a new handle), or give a path.`);
  }
  const named = canonicalTreeHandle(raw);
  return new Error(
    `${named} is an unknown handle (a typo, or one from an older session, which no longer resolves). Give a path, or call \`tree\` to see current handles (a file literally named ${named} is \`./${raw.trim()}\`).`,
  );
}

/**
 * The handle of a file or directory, assigned when this is its first touch;
 * undefined for a path outside the project, inside `.brain` or `.git`, or one
 * that cannot be keyed.
 */
async function handleOfTouched(root: string, brain: BrainStore, absolute: string, kind: "file" | "dir" = "file"): Promise<string | undefined> {
  try {
    // A path that is not on the disk gets no handle: nothing is there to name.
    try { lstatSync(absolute); } catch { return undefined; }
    const key = treeKey(root, absolute);
    if (key.split("/").some((part) => part === ".brain" || part === ".git")) return undefined;
    const [handle] = await (await brain.treeHandles(root)).assign([absolute], kind);
    return handle;
  } catch {
    return undefined;
  }
}

/** The handle of the file a tool just served, found through the package env's own path rule. */
async function handleOfPathArg(root: string, brain: BrainStore, scoped: ToolExecutionApi, path: string, context: Parameters<NonNullable<ToolExecutionApi["env"]>["absolutePath"]>[1]): Promise<string | undefined> {
  try {
    const env = scoped.env;
    if (env === undefined) return undefined;
    const normalized = path.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/^@/, "");
    return await handleOfTouched(root, brain, getOrThrow(await env.absolutePath(normalized, context)));
  } catch {
    return undefined;
  }
}

/** A result with a short mention of the handle its file now has. */
function withHandleNote<T extends { output?: ToolExecutionResult["output"] }>(result: T, handle: string | undefined): T {
  if (handle === undefined || result.output === undefined) return result;
  return { ...result, output: [...result.output, { type: "text" as const, text: `(${handle})` }] };
}

/**
 * A handle names its path through the project's table: active gives the path,
 * retired says it was deleted or moved, unknown says what to use. A name
 * shaped like a handle that is a real file is still a path, so a real file is
 * never shadowed. The walls and scope are enforced on the path afterwards,
 * exactly as for a typed one.
 */
async function fileToolPath(root: string, path: string, brain: BrainStore): Promise<string> {
  if (!looksLikeTreeHandle(path)) return path;
  const found = await lookupTreeHandle(root, brain, path);
  if (found.state === "active") return found.path;
  try {
    if (statSync(resolve(root, path.trim())).isFile()) return path;
  } catch { /* not a file: fall through to the explanation */ }
  throw refusedTreeHandle(found, path);
}

/** Wrap the package environment at the actual filesystem operations, after Pi
 * has normalized paths and selected read-path variants. Shell is unaffected. */
function fileToolApi<T extends ToolExecutionApi>(api: T, root: string, scope: PathScope): T {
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

/**
 * `read`, from the package, with Carto's `.brain` wall in front of it. The
 * arguments are the package's — a path, an offset, and a limit — and the
 * package's own bounds are the tool's bounds (§1). `wrapTool` keeps the
 * package tool's types, so nothing here restates its schema.
 */
function scopedRead(root: string, session: ToolSession, brain: BrainStore): ToolRegistration {
  const base = createReadTool();
  return defineTool({
    ...base,
    // The package's sentence states the tool's own bounds (§1) and stays; what
    // Carto adds is how the file is named and how to keep reads slim.
    // The Atlas sentence is said only where the head holds an index: in a
    // `full` head every node is whole already, and the words stay as they were.
    description: `${base.description ?? ""} Name the file by its tree handle (F/D, stable for the project) or a path; strict scope stays in the project, relaxed scope permits outside paths. The reply notes the file's handle. Use \`offset\` and \`limit\` to read only the slice you need.${session.atlasMode === "index" ? " An Atlas handle (such as A3) returns that node's full text." : ""}`,
    async execute(args, api, context) {
      // An Atlas handle reads the node from the Brain, in either mode: the
      // whole unit, with no slice and no file handle.
      const current = await brain.read();
      const node = atlasNodeRead(root, current, pathOf(args));
      if (node !== undefined) return { output: [{ type: "text", text: atlasNodeText(current, node) }] };
      const path = await fileToolPath(root, pathOf(args), brain);
      const scoped = fileToolApi(api, root, session.pathScope ?? "strict");
      const result = await base.execute({ ...args, path }, scoped, context);
      if (result.output?.some((part) => part.type === "image")) {
        const ref = (await api.agent(context)).model;
        const model = ref === undefined ? undefined : api.models.getModel(ref.provider, ref.modelId);
        if (model?.input.includes("image") !== true) {
          return { output: [{ type: "text", text: "This is an image, but vision is not enabled for the current model. Configure a vision-capable model before reading it." }], isError: true };
        }
      }
      return withHandleNote(result, await handleOfPathArg(root, brain, scoped, path, context));
    },
  });
}

/**
 * `edit`, from the package: ordered replacements matched against the original
 * file, all or nothing, and a path that must be an existing file. Creating is
 * `create`'s job, so the package tool's behaviour is the spec's (§7).
 */
function scopedEdit(root: string, session: ToolSession, brain: BrainStore, readOnly: () => boolean, jobs: JobTable): ToolRegistration {
  const base = createEditTool();
  // A job started before this edit runs the file as it was: the job table is
  // told, after the write only, so a refused edit marks nothing (§5.3).
  const written = <T extends { isError?: boolean }>(result: T, named: string): T => {
    if (result.isError !== true) noteFileEdit(jobs, named);
    return result;
  };
  return defineTool({
    ...base,
    // The package's sentence states the tool's own bounds (§1) and stays; what
    // Carto adds is how the file is named, and read-only mode.
    description: `${base.description ?? ""} Name the file by its tree handle (F, stable for the project) or a path; strict scope stays in the project, relaxed scope permits outside paths (must already exist; use \`create\` for a new file). All replacements match the current file and apply all-or-nothing. Errors in read only mode, except in the scratch folder.`,
    async execute(args, api, context) {
      const scoped = fileToolApi(api, root, session.pathScope ?? "strict");
      const path = await fileToolPath(root, pathOf(args), brain);
      if (!readOnly()) return withHandleNote(written(await base.execute({ ...args, path }, scoped, context), path), await handleOfPathArg(root, brain, scoped, path, context));
      const env = scoped.env;
      if (env === undefined) throw new Error("edit needs the project environment");
      const normalized = path.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/^@/, "");
      const absolute = getOrThrow(await env.absolutePath(normalized, context));
      if (!scratchWriteAllowed(root, absolute)) refuseWhenReadOnly(true);
      return withHandleNote(written(await base.execute({ ...args, path: absolute }, scoped, context), path), await handleOfTouched(root, brain, absolute));
    },
  });
}

/**
 * `create`: a file that must not exist. The package's `write` creates or
 * overwrites; refusing the overwrite is the one check Carto adds (§7).
 */
function createFile(envRoot: string, session: ToolSession, brain: BrainStore, readOnly: () => boolean, jobs: JobTable): ToolRegistration {
  const write = createWriteTool();
  return defineTool({
    ...write,
    name: "create",
    description:
      "Create a new file at a path that is free. Never overwrites an existing path; parent directories are made as needed. The reply notes the new file's handle. Errors in read only mode, except in the scratch folder.",
    async execute(args, api, context) {
      const path = pathOf(args);
      const scoped = fileToolApi(api, envRoot, "strict");
      const env = scoped.env;
      if (env === undefined) throw new Error("create needs the project environment");
      // Match the package's path normalization before checking for overwrite.
      const normalized = path.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/^@/, "");
      const absolute = getOrThrow(await env.absolutePath(normalized, context));
      if (readOnly() && !scratchWriteAllowed(envRoot, absolute)) refuseWhenReadOnly(true);
      if (getOrThrow(await env.exists(absolute, context))) {
        throw new Error(`${path} already exists, and creating a file never overwrites one. Change it with \`edit\`, or choose a path that is free.`);
      }
      const result = await write.execute({ ...args, path: absolute }, scoped, context);
      // A new file changes what a running job would load, as an edit does (§5.3).
      if ((result as { isError?: boolean }).isError !== true) noteFileEdit(jobs, path);
      return withHandleNote(result, await handleOfTouched(envRoot, brain, absolute));
    },
  });
}

/** The `path` argument of a file tool, as a string. */
const pathOf = (args: object): string => String((args as { path?: unknown }).path ?? "");

function resolveRealPath(absolute: string): string | undefined {
  const parts = absolute.split(sep);
  let current = parts[0] === "" ? sep : parts[0] ?? "";
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    if (part === undefined || part === "" || part === ".") continue;
    const candidate = join(current, part);
    let stats;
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

/**
 * Read only mode is enforced at `create` and `edit` and nowhere else (§6.1).
 * The tools stay offered — withholding them would re-define the schema, and
 * the head is frozen — so the refusal is what the agent meets.
 */
function refuseWhenReadOnly(readOnly: boolean): void {
  if (readOnly) {
    throw new Error(
      "The project is in read only mode: you make no edit and no other destructive change while it is on. Read, answer, and say what you would change when you are asked for it. There is nothing to queue or to ask permission for.",
    );
  }
}

/** How many units of the forecast head a head-limit refusal names. */
const HEAD_LIMIT_LISTED = 8;

/**
 * The head limit of the agent's `collapse` (§4). The head this collapse would
 * build is forecast the way the state's after-collapse line is: the Brain as
 * this call would leave it, the collapse's own writes applied, pinned files
 * read fresh, plus what the last state render counted beside the head. When
 * that would start the next context above the limit (a fixed gap under the
 * collapse warning, see head-limit.ts), the refusal says so and names what
 * takes the space; undefined means the collapse goes on.
 *
 * The collapse goes on in three cases: the window is unknown, no state has
 * been rendered yet, or what the agent cannot remove (system, tools, the
 * state, what the person pinned, the `next` record and this call's message)
 * is itself above the limit. In the last case no change by the agent can get
 * under the limit, so a refusal would only repeat.
 */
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
  // Said once, then read from here: a tool description is something the agent
  // reads, so it names the person it works for rather than a role.
  const them = session.person;

  /**
   * A pin on an Atlas node: an index head holds a pinned node whole. It is one
   * of the agent's pins, so `collapse` removes it unless `keep` lists it.
   * `quoted` is the `read` result the call named, when it named one.
   */
  // Said only where the head holds an index: a full head holds every node
  // whole, a pin there does nothing, and the tool words stay as they were.
  const atlasPinWords = session.atlasMode === "index"
    ? " An A handle pins an Atlas node: after the next collapse the head holds its whole text, not an index entry. Pin the node that holds your rules and the plan step you are building."
    : "";
  const atlasKeepWords = session.atlasMode === "index" ? ", or A for an Atlas node the head must hold whole" : "";

  const planAtlasPin = (current: CartoBrain, id: string, named: string, action: "pin" | "unpin", keep: boolean, quoted?: string): PinPlan => {
    const node = current.atlas.find((candidate) => candidate.id === id);
    if (node === undefined) throw new Error(`${named} is not in the Brain any more, so it cannot be pinned.`);
    const target: PinTarget = { kind: "atlas", id };
    const lead = quoted === undefined ? "" : `${quoted} is a read of the Atlas node ${named}, so the pin goes on the node. `;
    if (node.pinned === "user") {
      if (keep || action === "pin") return { reply: `${lead}${named} carries ${them}'s pin and stays whole in the head.`, target };
      throw new Error(`${named} carries ${them}'s pin, and only ${them} can remove it.`);
    }
    if (action === "unpin") {
      return {
        ...(node.pinned === undefined ? {} : { write: { kind: "atlas.pin", id, pinned: null, author: "agent" } as BrainWrite }),
        reply: session.atlasMode === "index"
          ? `${named} is unpinned: after the next collapse the head shows it as an index entry. Read it with \`read ${named}\` when you need its text.`
          : `${named} is unpinned.`,
        target,
      };
    }
    // A full head holds every node whole, so a pin would change nothing there.
    if (session.atlasMode !== "index") {
      return { reply: `${lead}Nothing was pinned: the head already holds every Atlas node whole, and ${named} stays until it is archived.`, target };
    }
    return {
      ...(node.pinned === "agent" ? {} : { write: { kind: "atlas.pin", id, pinned: "agent", author: "agent" } as BrainWrite }),
      reply: keep
        ? `${lead}${named} is pinned: the next head holds its whole text.`
        : `${lead}${named} is pinned: after the next collapse the head holds its whole text, not an index entry. List ${named} in \`keep\` when you call \`collapse\`, or that collapse removes the pin.`,
      target,
    };
  };

  /**
   * What `pin` does with one handle, checked against the Brain as it stands.
   * Nothing is written here: the caller applies `write`. `collapse` plans its
   * `keep` list with this before it writes anything, so a bad handle stops the
   * whole call. With `keep`, a pin the person placed counts as held, and no
   * tree handle is assigned; `pin` refuses that pin instead.
   */
  const planPin = async (current: CartoBrain, handle: string, action: "pin" | "unpin", keep = false): Promise<PinPlan> => {
    // A file is pinned by its project handle or its path (§5.1, §5.4): pinning
    // a file means "read it again every collapse", which is how the head
    // holds the file rather than a quotation of a read of it.
    const named = normalizeHandle(handle);
    if (/^U\d+$/.test(named)) throw new Error(retiredPersonHandle(named));
    if (findByHandle(current.handles, named)?.kind === "chat") {
      throw new Error(`${named} is a Chat record. Only ${them} can pin or unpin a Chat record; you can use \`mark\` to retire one that is not pinned.`);
    }
    // An Atlas node by its handle. A real file of that name is still the file, as it is for `read`.
    const atlasNamed = looksLikeAtlasHandle(named) && !isRealFile(root, handle) ? findByHandle(current.handles, named) : undefined;
    if (atlasNamed?.kind === "atlas") return planAtlasPin(current, atlasNamed.id, named, action, keep);
    const item = session.headEphemera?.get(named) ?? session.liveEphemera?.get(named);
    if (item !== undefined) {
      // A request's handle names the exact item shown in that request, not
      // whatever happens to take its number after a later edit.
      if (!session.headEphemera?.has(named) && session.loadPromptItems !== undefined) {
        const stillVisible = (await session.loadPromptItems()).some((candidate) => candidate.item?.id === item.id);
        if (!stillVisible) throw new Error(`${named} is no longer in the live context.`);
      }
      const target: PinTarget = { kind: "ephemeral", id: item.id };
      const held = current.ephemera.find((candidate) => candidate.id === item.id);
      if (action === "pin" && current.ephemeralDeletes?.includes(item.id)) throw new Error(`${named} is marked for deletion; the person must withdraw that mark before it can be kept.`);
      if (held?.pinned === "user") {
        if (keep) return { reply: `${named} carries ${them}'s pin and stays pinned.`, target };
        throw new Error(`${named} carries ${them}'s pin, and only ${them} can remove it.`);
      }
      if (action === "unpin") {
        return {
          ...(held === undefined ? {} : { write: { kind: "ephemeral.unpin", id: item.id, author: "agent" } as BrainWrite }),
          reply: `${named} is unpinned; it will not be carried through the next collapse.`,
          target,
        };
      }
      // A read named by an F handle is pinned by its path: collapse must
      // reread the file, and the pin identity is the path.
      const path = item.kind === "readResult" ? item.entity?.path : undefined;
      // A read of an Atlas node quotes a Brain record: a pin on the quotation
      // would be re-read as a file named "A3", found missing, and called
      // stale. The pin goes on the node, which the head then holds whole.
      const quotedNode = atlasNodeQuoted(root, current, path);
      if (quotedNode !== undefined) return planAtlasPin(current, quotedNode.id, quotedNode.handle, "pin", keep, named);
      let resolved = path;
      if (path !== undefined && looksLikeTreeHandle(path)) {
        const found = await lookupTreeHandle(root, brain, path);
        if (found.state === "active") resolved = found.path;
        else {
          // The literal name would be pinned as the path: a real file of that name, or nothing.
          let real = false;
          try { real = statSync(resolve(root, path.trim())).isFile(); } catch { /* absent */ }
          if (!real) throw refusedTreeHandle(found, path);
        }
      }
      if (item.containsImage) throw new Error(`${named} contains an image; image results cannot be pinned yet.`);
      const pinned: PinnedEphemeral = { ...item, pinned: "agent", ...(item.entity === undefined ? {} : { entity: { ...item.entity, ...(resolved === undefined ? {} : { path: resolved }) } }) };
      return { write: { kind: "ephemeral.pin", item: pinned }, reply: `${named} is pinned; it will be carried into the next context.`, target };
    }
    // A path is the fallback for a handle (§5.4): footers name pinned files
    // by path, so the same path unpins them. A pin held at that path, or a
    // file that exists there, is what it names; anything else is unknown.
    // A path the walls refuse (`.brain`, outside the project) says why.
    // Pins are compared by real path, since a symlinked root is the same
    // project as its real directory; a new pin is stored under the root as
    // given, the form the tree and the person's pins use.
    // Only the root is canonicalised: two links to one file stay two pins.
    const canon = (path: string): string => canonicalUnderRoot(root, path);
    let byPath = false;
    let filePath: string | undefined;
    if (looksLikeTreeHandle(named)) {
      const found = await lookupTreeHandle(root, brain, named);
      if (found.state === "active") filePath = found.path;
      // A stale pin is cleaned up by the handle seen: unpin works on a retired one, by its last path.
      else if (found.state === "retired" && action === "unpin") filePath = found.path;
      else if (found.state === "retired") throw refusedTreeHandle(found, handle);
    }
    if (filePath === undefined) {
      const real = lexicalProjectPath(root, handle.trim());
      const lexical = canon(real);
      let isFile = false;
      try { isFile = statSync(real).isFile(); } catch { /* absent */ }
      if (isFile || current.files.some((file) => canon(file.path) === canon(lexical))) { filePath = lexical; byPath = true; }
    }
    if (filePath !== undefined) {
      const held = current.files.find((file) => canon(file.path) === canon(filePath!));
      const pinPath = held?.path ?? filePath;
      const target: PinTarget = { kind: "file", path: canon(pinPath) };
      const shown = byPath ? handle.trim() : canonicalTreeHandle(named);
      if (held?.pinned === "user") {
        if (keep) return { reply: `${shown} carries ${them}'s pin and stays pinned.`, target };
        throw new Error(
          `${shown} carries ${them}'s pin, and a pin ${them} placed is theirs to remove. Leave it where it is.`,
        );
      }
      if (action === "pin") assertPinnableFile(root, filePath);
      const touched = byPath && !keep ? await handleOfTouched(root, brain, filePath) : undefined;
      // A pin is not a Brain write, so it has no pending line: the state
      // block lists pins separately, by handle, and a second line would be
      // the same fact twice.
      return {
        write: { kind: "file.pin", path: pinPath, pinned: action === "pin" ? "agent" : null },
        reply: action === "pin"
          ? `${shown}${touched === undefined ? "" : ` (${touched})`} is pinned: the head holds this file, read again at every collapse, so you always see it as it is.`
          : `${shown}${touched === undefined ? "" : ` (${touched})`} is unpinned: the head stops holding a copy of that file.`,
        target,
      };
    }
    throw new Error(
      looksLikeTreeHandle(named)
        ? refusedTreeHandle({ state: "unknown", handle: canonicalTreeHandle(named) }, handle).message
        : looksLikeAtlasHandle(named)
          ? `No Atlas node here has the handle ${named}, and no file is named ${named}. Take a handle from the Atlas in your context.`
          : `${named} is not a file path or a visible ephemeral item. Brain records stay until marked for archive or deletion.`,
    );
  };

  /**
   * The text an `atlas` or `ledger` call writes. An update keeps the text it
   * has when the call gives none, and `append` adds a line to it, so a
   * small change does not mean typing the whole record again.
   */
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

  /**
   * The Brain record `mark` would mark for archive, checked without writing.
   * `collapse` plans its `archive` list with this. The record that holds
   * `collapse`'s `next` is refused: the next collapse writes it again.
   */
  const planArchive = (current: CartoBrain, handle: string): { kind: "ledger" | "chat" | "atlas"; id: string; mark?: { action: string; author: "user" | "agent" } } => {
    if (/^[XRS]\d+$/.test(normalizeHandle(handle))) {
      throw new Error(`${normalizeHandle(handle)} is an ephemeral item: it leaves the context at a collapse (\`collapse\`), and \`mark\` is for Brain records (A, L, C). Use \`pin\` to keep it through the collapse.`);
    }
    const target = resolveRecord(current, handle);
    if (target.kind === "ledger" && target.id === NEXT_LEDGER_ID) {
      throw new Error(`${normalizeHandle(handle)} holds \`next\`, and every collapse writes it again. Leave it out of \`archive\`.`);
    }
    if (target.pinned === "user") throw new Error(personPinned(handle, them));
    return target;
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
        return textOutput(`Said to ${them}.`);
      },
    }),

    defineTool({
      name: "atlas",
      description:
        'Create or update an Atlas node: either lasting project understanding or a plan. A new node needs `title` and `text`, for example: {"title":"Parser design","text":"The parser checks input."}. Pass `handle` to update a node in place: give only what changes, and everything left out stays as it is, links and attachments too. `append` adds a line to the end of the text, for example: {"handle":"A3","append":"Step 2 is done."}. `links` or `attachments`, when given, is the complete new set; an empty list clears it. Nodes need not connect to anything.' +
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
        // A handle and nothing else changes nothing. It is how a model asks
        // for a node's text, so it gets the text and not "is written".
        if (previous !== undefined && args.title === undefined && args.text === undefined && args.append === undefined && args.links === undefined && args.attachments === undefined) {
          const handle = handleOf(current.handles, "atlas", previous.id) ?? normalizeHandle(handleArg ?? "");
          return textOutput(`Nothing was changed: the call gave only the handle. To read a node, use \`read\` with its handle. ${handle} in full:\n${atlasNodeText(current, previous)}`);
        }
        // An update keeps what the call leaves out; a new node has nothing to
        // keep, so it names what is missing.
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
        // An update keeps what the call leaves out; a new record has nothing
        // to keep, so it names what is missing.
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

    defineTool({
      name: "pin",
      description:
        `Pin or unpin a file or an ephemeral item by its handle (at least 1 character). Use F for files (or a project path; the reply notes its handle, and \`unpin\` also accepts a retired handle), X for working and R or S for results. A D handle cannot be pinned, and neither can a C: only ${them} pins Chat records. Image files and image results cannot be pinned yet. Pinned files and read results are re-read at collapse (a read of a slice re-reads the same offset and limit); other pinned items retain their text. Only ${them} can remove a pin ${them} placed.${atlasPinWords}`,
      parameters: obj({
        action: oneOf(["pin", "unpin"] as const),
        handle: ExistingHandle,
      }),
      replay: "safe",
      execute: async (args, api) => {
        const plan = await planPin(await brain.read(), args.handle, args.action);
        if (plan.write !== undefined) await brain.apply(plan.write, api.now());
        return textOutput(plan.reply);
      },
    }),

    defineTool({
      name: "mark",
      description:
        `Mark a Brain record (A, L or C) by handle (at least 1 character) for \`archive\` or \`delete\` at the next collapse, or \`none\` to withdraw your own mark. When marking for \`delete\`, tell ${them} in \`chat\` first. X, R and S items are ephemeral and leave the context at a collapse (\`collapse\`), so \`mark\` does not take them. Only ${them} can withdraw a mark ${them} placed. A Chat record ${them} pinned cannot be marked.`,
      parameters: obj({
        handle: ExistingHandle,
        action: oneOf(["archive", "delete", "none"] as const),
      }),
      replay: "safe",
      execute: async (args, api) => {
        if (/^[XRS]\d+$/.test(normalizeHandle(args.handle))) {
          throw new Error(`${normalizeHandle(args.handle)} is an ephemeral item: it leaves the context at a collapse (\`collapse\`), and \`mark\` is for Brain records (A, L, C). Use \`pin\` to keep it through the collapse.`);
        }
        const current = await brain.read();
        const target = resolveRecord(current, args.handle);
        if (target.kind === "ledger" && target.id === NEXT_LEDGER_ID) {
          throw new Error(`${normalizeHandle(args.handle)} is the next step, set by \`collapse\`, and cannot be marked.`);
        }
        // Withdrawing a mark the person placed is refused by the Brain (§4.1),
        // which is the same rule the person's own operations go through. The
        // refusal is turned into a sentence here, because a tool's error is
        // something the agent reads and acts on.
        if (args.action === "none") {
          try {
            await brain.apply({ kind: "mark.clear", target: target.kind, id: target.id, author: "agent" }, api.now());
          } catch {
            throw new Error(
              `${normalizeHandle(args.handle)} is marked by ${them}, and only ${them} withdraws that mark. Leave it; it is applied at the next collapse.`,
            );
          }
          pendingWrite(session, { kind: target.kind, action: "unmark", id: target.id });
          return textOutput(`The mark on ${normalizeHandle(args.handle)} is withdrawn.`);
        }
        if (target.pinned === "user") throw new Error(personPinned(args.handle, them));
        await brain.apply({ kind: "mark.set", target: target.kind, id: target.id, action: args.action, author: "agent" }, api.now());
        pendingWrite(session, { kind: target.kind, action: `mark ${args.action}`, id: target.id });
        return textOutput(
          `${normalizeHandle(args.handle)} is marked for ${args.action}. It stays in the context until the next collapse, and another mark before then replaces this one.`,
        );
      },
    }),

    scopedRead(root, session, brain),

    scopedEdit(root, session, brain, () => session.readOnly, jobs),

    createFile(root, session, brain, () => session.readOnly, jobs),

    defineTool({
      name: "tree",
      description:
        "List the project's files and directories as a tree, returned as this result. Optional `anchor` (a path) or `handle` (a `D` handle; it wins if both are given) picks the directory, default the project root; `depth` is how many levels below it (default 2); `offset` pages from the first page (default 0). Omitted arguments always mean those defaults, not the previous call's. Scans stop at depth 64 or 2000 encountered entries; >= sizes are partial. Long listings page: use the offset in the page note, or anchor at a directory. Every entry shown carries an `F`/`D` handle you can pass to `read`, `edit`, `pin`, and `tree` once this call has finished, in the same round or later. A handle is stable for the project: assigned when the file is first shown or touched, never changed or reused; a deleted or moved file's handle errors (a moved file has a new one). A file below the depth has none until a tree shows it. Atlas handles attached to files are shown beside them. Pages may change as the filesystem changes.",
      parameters: obj({
        handle: opt(str({ description: "A directory's handle, such as D2. The tree anchors there." })),
        anchor: opt(str()),
        depth: opt(int({ description: "How many levels below the anchor to render. One is the anchor's own contents, and less than one renders the same as one." })),
        offset: opt(int({ description: "A non-negative, zero-based offset into the scanned entries; use the next offset in the page note to see another page." })),
      }),
      replay: "safe",
      execute: async (args, api) => {
        // A directory is addressable by its handle (§5.4), the same way a file is.
        let anchoredByHandle: string | undefined;
        if (args.handle !== undefined) {
          const found = await lookupTreeHandle(root, brain, args.handle);
          if (found.state !== "active") throw refusedTreeHandle(found, args.handle);
          // Only a directory can anchor the tree; a file handle is not an anchor.
          if (found.kind !== "dir" || !existsSync(found.path) || !statSync(found.path).isDirectory()) {
            throw new Error(
              `${found.handle} is not a directory, so there is nothing to anchor there. Take a \`D\` handle from a tree result, or name an anchor by path.`,
            );
          }
          anchoredByHandle = found.path;
        }
        // Omitted arguments mean the defaults — the project root, depth 2, the
        // first page — never what the last call or the person's Tree view left
        // in the session: a call says what it wants.
        const anchor = anchoredByHandle ?? args.anchor ?? root;
        const depth = args.depth ?? TREE_DEFAULT_DEPTH;
        const offset = args.offset ?? 0;
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("tree offset must be a non-negative integer.");
        const projection = projectTreeView(root, anchor, depth, await brain.read(), { ...session.tree, offset });
        // Every entry shown gets its handle from the project table, in display
        // order, and is kept for good: the same handle on any later call.
        const { handles } = await assignShownHandles(await brain.treeHandles(root), projection);
        const block = renderTreeBlock(projection, handles);
        session.tree = { anchor: block.root, depth: block.depth, offset: block.page.offset,
          ...(session.tree.limit === undefined ? {} : { limit: session.tree.limit }) };
        const shownRoot = treeLabel(block.root, root);
        return {
          output: [
            {
              type: "text" as const,
              text: [`tree: ${shownRoot} (depth ${block.depth})`, ...block.lines.map((line) => `  ${line}`)].join("\n"),
            },
          ],
        };
      },
    }),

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
        `End this context and rebuild cleanly from the Brain and pinned files; everything unpinned outside the Brain is swept. \`message\` (at least 1 character) is a brief Chat update to ${them}: why you collapse and what comes next. \`next\` (at least 1 character) is the next step of the plan, or that the work is done; Carto keeps it in one Ledger record. \`keep\` lists the handles the next step needs (F or a project path, X, R, S${atlasKeepWords}): they are pinned, and every pin of yours not listed is removed; an exited job leaves at this collapse unless its J is listed (one with unread output, at the next). \`archive\` lists finished or stale Brain records (A, L, C) to archive at this collapse; either list may be empty. If a handle is wrong, nothing happens and the error lists each one.`,
      parameters: obj({
        message: str({
          minLength: 1,
          description: `Brief Chat message to ${them} explaining why you are collapsing and what comes next (at least 1 character).`,
        }),
        next: str({
          minLength: 1,
          description: "The next step of the plan, or that the work is done (at least 1 character). It is written to the Ledger, so the rebuilt context has it.",
        }),
        keep: arr(str(), {
          description: `Handles the next step needs held through the collapse: F (or a project path), X, R, S${atlasKeepWords}. Exactly these stay pinned by you; your other pins are removed. A J keeps an exited job through this collapse. May be empty.`,
        }),
        archive: arr(str(), {
          description: "Handles of finished or stale Brain records (A, L, C) to archive at this collapse; not a Chat record the person pinned. May be empty.",
        }),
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
        // Every handle is checked before anything is written, so a wrong one
        // costs one retry and leaves the Brain, the pins and the run as they were.
        const existing = await brain.read();
        const problems: string[] = [];
        const shownHandle = (handle: string): string => (handle.trim().length === 0 ? '""' : handle.trim());
        const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));
        const kept: PinPlan[] = [];
        // A J handle is not pinned: it only exempts an exited job from this
        // collapse's job sweep (§5.3). A running job is unaffected by the sweep.
        const keptJobs: string[] = [];
        for (const handle of args.keep) {
          if (/^J\d+$/i.test(handle.trim())) {
            const job = handle.trim().toUpperCase();
            if (hasJob(jobs, job)) keptJobs.push(job);
            else problems.push(`keep ${job}: ${missingJobMessage(jobs, job)}`);
            continue;
          }
          try { kept.push(await planPin(existing, handle, "pin", true)); }
          catch (error) { problems.push(`keep ${shownHandle(handle)}: ${reason(error)}`); }
        }
        const archived: Array<ReturnType<typeof planArchive>> = [];
        // The record that holds `next` is left out of the archive, not
        // refused: this call writes it again, and a refusal would cost the
        // whole call a second time for a handle that changes nothing.
        const leftOut: string[] = [];
        for (const handle of args.archive) {
          try {
            if (!/^[XRS]\d+$/.test(normalizeHandle(handle))) {
              const target = resolveRecord(existing, handle);
              if (target.kind === "ledger" && target.id === NEXT_LEDGER_ID) {
                leftOut.push(normalizeHandle(handle));
                continue;
              }
            }
            archived.push(planArchive(existing, handle));
          }
          catch (error) { problems.push(`archive ${shownHandle(handle)}: ${reason(error)}`); }
        }
        if (problems.length > 0) {
          throw new Error(
            `Nothing was written and the context did not collapse. Fix these handles, then call \`collapse\` again:\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
          );
        }

        // Every write this call makes is worked out first, on a copy of the
        // Brain, so the head the collapse would build can be checked before
        // anything is written: a refused collapse leaves the Brain as it was.
        const steps: Array<{ write: BrainWrite; pending?: PendingWrite }> = [];
        let planned = existing;
        const plan = (write: BrainWrite, pending?: PendingWrite): void => {
          planned = applyWrite(planned, write, api.now());
          steps.push({ write, ...(pending === undefined ? {} : { pending }) });
        };

        // The Chat message. A replay finds its record by the call id and does not write it twice.
        const id = `chat:${api.callId}`;
        if (!existing.chat.some((record) => record.id === id)) {
          plan(
            { kind: "chat.record", record: { id, author: "agent", text: message, createdAt: api.now(), updatedAt: api.now() } },
            { kind: "chat", action: "record", id },
          );
        }

        // The archive marks, by `mark`'s rules (§4.1). The collapse this call
        // requests reads the Brain when it runs, so it applies them.
        for (const target of archived) {
          if (target.mark?.action === "archive" && target.mark.author === "agent") continue;
          plan({ kind: "mark.set", target: target.kind, id: target.id, action: "archive", author: "agent" }, { kind: target.kind, action: "mark archive", id: target.id });
        }

        // The pins: exactly `keep` is pinned by the agent. A pin the person
        // placed is never removed (§2.4, §3.2).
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
        // An Atlas pin of the agent's is a pin like the others: kept when
        // listed, removed when not, so the index head does not grow back.
        const keptNodes = new Set(kept.flatMap((pin) => (pin.target.kind === "atlas" ? [pin.target.id] : [])));
        for (const node of pinned.atlas) {
          if (node.pinned === "agent" && !keptNodes.has(node.id)) plan({ kind: "atlas.pin", id: node.id, pinned: null, author: "agent" });
        }

        // The next step: one Ledger record, updated in place, so it keeps its L handle.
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
                // A mark the person placed stays; only they withdraw it (§4.1).
                ...(previous?.mark?.author === "user" ? { mark: previous.mark } : {}),
              },
            },
            { kind: "ledger", action: previous === undefined ? "create" : "update", id: NEXT_LEDGER_ID },
          );
        }

        // The head limit (§4): a collapse whose head would start the next
        // context above it is refused, and nothing above is written.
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
          output: [{ type: "text" as const, text: `Said to ${them}. This run ends here. The context rebuilds from the Brain, and the state block is your next turn.${leftOut.length === 0 ? "" : ` ${leftOut.join(", ")} was not archived: it holds \`next\`, which this collapse wrote again.`}` }],
          control: { terminate: true },
        };
      },
    }),

    defineTool({
      name: "sleep",
      description:
        `End the turn and rest. Omit \`seconds\` to rest until ${them} messages you, or pass whole seconds (at least 1) to wake on your own to a state update. A message from ${them} wakes you early. A rest does no work: while a job runs, first do the work that does not need its result. When nothing else can go on until the job ends, pass \`job\` with \`seconds\` as the longest rest (refused once for each job; the same call again rests): you wake when the job exits, or, with \`until\`, when one line of its output contains that text, and the state update says which happened. To wait for anything else, start a job that ends when it is true (such as \`until test -f out.txt; do sleep 5; done\`) and rest on that job.`,
      parameters: obj({
        seconds: opt(int({ minimum: 1, description: `Whole seconds to rest before starting again. Omit to rest until ${them} messages you. With \`job\`: the longest to rest.` })),
        job: opt(str({ description: 'A running job\'s handle, such as "J3": wake when it exits. Needs `seconds`.' })),
        until: opt(str({ description: 'With `job`: wake when one line of the job\'s output contains this exact text (such as "listening on"), or when the job exits.' })),
      }),
      replay: "safe",
      execute: async (args, api, context) => {
        // A rest on a job (§10): `job` alone waits for the exit, `until` for a
        // line with that text. Blank is absent; `exit` is the bash word for the exit.
        const job = args.job === undefined || args.job.trim() === "" ? undefined : normalizeHandle(args.job);
        const until = args.until === undefined || args.until.trim() === "" || args.until.trim().toLowerCase() === "exit" ? undefined : args.until.trim();
        if (job === undefined && until !== undefined) {
          throw new Error("`until` needs `job`: it is a text to wait for in a job's output. Give `job` (such as \"J1\") and `seconds` too, or leave `until` out.");
        }
        if (job !== undefined && args.seconds === undefined) {
          // The cap is not optional: a small model sleeps on a text that never comes.
          throw new Error(`Give \`seconds\` too: the longest to rest if ${job} never ${until === undefined ? "exits" : `prints ${JSON.stringify(until)}`}. You wake earlier when it does.`);
        }
        if (args.seconds === undefined) {
          // No time: stop, and stay stopped until the person says something. A
          // turn from the person is the only thing that starts the next run, so
          // nothing is stored and nothing is pending (§10).
          //
          // One thing stops it, once per message of the person: their last message has no
          // chat reply and the agent wrote plain text, which they cannot see.
          // The words are a stored tool result, so no later request changes.
          if (!session.restRefused && (session.unsentText ?? 0) >= REST_UNSENT_TEXT_MIN && personAwaitsReply((await brain.read()).chat)) {
            session.restRefused = true;
            session.unsentText = 0;
            return { output: [{ type: "text" as const, text: restUnsentRefusal(them) }] };
          }
          return { output: [{ type: "text" as const, text: `Resting until ${them} messages you.` }], control: { terminate: true } };
        }
        // The receipt and the conversation-owned task are committed together.
        // A replay after a crash cannot create a second timed rest. If a person
        // already queued a line for this boundary, it ends this rest instead.
        const seconds = args.seconds;
        // What a rest on a job found when it looked: set only when the rest was not made.
        let already: JobWatchEnd | undefined;
        // A rest on a running job that is refused, once for each job: the agent is sent to other work first.
        let workFirst = false;
        await api.commit(async (tx) => {
          const receipt = await tx.doc(RestCallDoc, api.taskId);
          if (receipt.handled) return;
          if (job !== undefined) {
            // After the receipt, so a replay of a rest already made does not
            // look at a job table a restart has emptied. The watch tells at
            // once when the end is already true, and is removed either way.
            watchJob(jobs, job, until, (end) => { already = end; })();
            if (already !== undefined) return;
            // A running job, and the first wait asked for it: not made (§10).
            // The flag holds the answer if this body runs a second time.
            if (workFirst || refuseJobWaitOnce(jobs, job)) { workFirst = true; return; }
          }
          const rest = await tx.doc(RestDoc, api.conversationId);
          const inbox = await tx.doc(InboxDoc, api.conversationId);
          // Any queued input already starts or continues a turn. Do not
          // distinguish by content: a person's text may equal the marker.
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
          // Nothing to wait for: a result, not an error, and the turn goes on.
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
  // Off: the tool is not offered at all, so nothing the model is sent names it.
  return (deps.sleep === false ? tools.filter((tool) => tool.name !== "sleep") : tools).map(refusingRepeatedParameters);
}
