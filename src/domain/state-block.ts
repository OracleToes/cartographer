/**
 * The state block (§5.3, §5.7, §6.1).
 *
 * Rendered where a run starts (a person's message, a continuation, a resume,
 * a wake) and kept in the body as real text, so every later request sends the
 * same bytes; what changes afterwards rides in the tool results' footers
 * (state-footer.ts). A block is identified by its shape — the same delimiters
 * every time — which the system prompt describes once. The block reports current observations and
 * gives condition-specific guidance; it is not a static workflow checklist.
 *
 * It is also the continuation (§5.7): a run that ends without a tool call ends,
 * and the block arrives as the next turn.
 *
 * The block is plain text, in the order §5.3 lists what it reports:
 *
 *   <carto-state>
 *   [EDIT MODE]
 *   context: ~25,410 / 32,768 tokens · the provider counted 22,841 input, tool work since +2,569
 *   context fill: ~77% · [COLLAPSE NEEDED] Write down what you need to continue, then collapse with obsolete records in `archive`.
 *   after collapse: ~12% · what the context would hold if you collapsed now
 *   space: system and tools ~5,900 · transcript ~3,800 · tool work ~2,700 · atlas ~1,200 · ledger ~640 · chat ~980
 *   session-observed writes (not exhaustive):
 *     A3 · created
 *     C1 · declared to the person
 *   stale:
 *     A5 · the file changed after this note
 *   skills (read a page with `skill`):
 *     last30days · Research what people said about a topic in the last 30 days
 *   scratch: /project/.scratch/carto
 *   pins:
 *     P A1 · placed by you
 *   marks:
 *     C3 · delete · the person
 *   </carto-state>
 *
 * The three fill lines (`context:`, `context fill:`, `after collapse:`) appear
 * only at or above the collapse warning percentage of a known window; below
 * it, and while the window is unknown, the block has none of them. When a
 * collapse now would not help (the forecast head is over the head limit), the
 * fill line says `[COLLAPSE WOULD NOT HELP]` and a fourth line, `largest
 * pins: …`, says what to remove first.
 *
 * Every item that names a record names it by handle, and a line adds only what
 * the handle does not already say: no line repeats the kind its letter gives.
 * Empty sections say `none` rather than lying by omission, and nothing is
 * omitted. Guidance is attached only to observations that call for it.
 */
import { isStateBlockText, userText } from "./chat-identity.js";
import { estimateSerialized, estimateTokens } from "./estimate.js";

export { isStateBlockText };
import { staleGuidance, type StaleKind, type StateCapability } from "./state-engine.js";

export const STATE_BLOCK_OPEN = "<carto-state>";
export const STATE_BLOCK_CLOSE = "</carto-state>";
/** What older sessions stored for a turn the block itself started; still stripped from every outgoing payload. Today the full block is kept instead. */
export const STATE_BLOCK_MARKER = "<carto-state/>";

export interface PendingWrite {
  /** The handle kind of the record, used to resolve the handle at render time. */
  kind: "ledger" | "chat" | "atlas";
  /** What happened, as a bare verb phrase: upsert, record, update, delete, pin… */
  action: string;
  /** The durable ID. Never rendered raw; always resolved to a handle here. */
  id: string;
}

/** One entry's pending mark (§4.1): what will happen to it at the next collapse, and who said so. */
export interface MarkLine {
  handle: string;
  action: "archive" | "restore" | "delete";
  author: "user" | "agent";
}

/** One persistent job's compact status line in `<carto-state>` (§5.3); never holds scrollback. */
export interface JobSummaryLine {
  readonly handle: string;
  readonly label: string;
  readonly status: "running" | "exited";
  readonly exitCode: number | null;
  readonly exitSignal: string | null;
  readonly unreadLines: number;
  readonly quietMs: number;
  readonly active: boolean;
  /** How long a running job has run; the footer reminds at each `jobReminderMinutes` mark. */
  readonly runningMs?: number;
  /** Programs an exited job left running, at the last count; shown when above 0. */
  readonly leftovers?: number;
  /** The file last edited after the job started; absent when no edit followed its start. */
  readonly editedSince?: string;
}

/**
 * Whether what a job shows may predate an edit: it started before one and is
 * still running, or it has exited with output not yet read. An exited job
 * already read has nothing left to mistake for a result of the edit.
 */
export function jobPredatesEdit(job: Pick<JobSummaryLine, "status" | "unreadLines" | "editedSince">): boolean {
  return job.editedSince !== undefined && (job.status === "running" || job.unreadLines > 0);
}

/** The clause a job's state line carries while `jobPredatesEdit`; the delta line uses it without the path. */
export const JOB_PREDATES_EDIT = "started before your last edit";

/** Why a collapse now would not get the next context under the warning (§5.3). */
export interface CollapseBlocked {
  /** The head limit, in percent of the window. */
  limitPercent: number;
  /** The largest pins the agent can remove, largest first: handle (and path), estimated tokens. */
  largest: ReadonlyArray<{ name: string; tokens: number }>;
}

export interface StateBlockInput {
  /**
   * The name the agent calls the person by: the configured name, or the
   * account that launched Carto. Every line that would have said "the person"
   * says this instead, so the block names somebody rather than a role.
   */
  person: string;
  /** The server's advertised window; 0 = unknown, never a made-up number. */
  contextWindow: number;
  /** Fill percentage (1–100) that triggers `[COLLAPSE NEEDED]`; defaults to COLLAPSE_WARNING_PERCENT (75). */
  collapseWarningPercent?: number;
  /**
   * Estimated tokens the context would hold immediately after a collapse run
   * now: system and tools, the Brain projection with pinned files re-read, and
   * a fresh block. Undefined when the host has not estimated it; the line is
   * shown only at the collapse warning, where collapse is available.
   */
  afterCollapseTokens?: number | undefined;
  /**
   * Set when a collapse now would not help: the forecast head would start
   * above the head limit (a fixed gap under the collapse warning, §4), and the
   * agent could change that. It replaces the order to collapse with what to
   * remove first. Never part of the frozen head.
   */
  collapseBlocked?: CollapseBlocked | undefined;
  /** Provider's own count for the last response, if one has arrived. */
  lastReportedInput?: number | undefined;
  /** Output of that response also occupies the context. */
  lastReportedOutput?: number | undefined;
  /** Estimated tokens the system message and tool declarations occupy. */
  systemTokens: number;
  /**
   * The part of systemTokens the frozen head occupies: the `carto-context`
   * system section carrying the Brain projection and the pinned files' text
   * (§5.1). A subset of systemTokens, split out so the space line and the
   * after-collapse prediction count the head once instead of twice.
   */
  frozenHeadTokens?: number | undefined;
  /** Estimated transcript tokens in the payload. */
  transcriptTokens: number;
  /** Estimated tool-work tokens in the payload in total. */
  toolWorkTokens: number;
  /** Estimated tool-work tokens added since the last provider report. */
  toolWorkSince: number;
  /** Estimated sizes of the Brain, by part — now, not at the freeze. */
  sizes: { atlas: number; ledger: number; chat: number; ephemera: number };
  /** The mode the project is in (§6.1). The person sets it; it is reported, never enforced, here. */
  mode: "edit" | "read only";
  /** Whether the active model is configured for image input, or unknown if unavailable. */
  vision?: boolean | undefined;
  /** Scope of read/edit; independent of edit vs read-only. */
  pathScope?: "strict" | "relaxed";
  /** Selected writes observed in memory, reset at collapse or reopening; not an exhaustive history. */
  pending: PendingWrite[];
  /**
   * Whatever has drifted, each with its own reason: an Atlas note whose file
   * moved on, a pinned file that is gone, a pinned `read` result gone stale
   * (§5.5). The reason belongs to the entry, so the block does not put one
   * sentence on three different facts.
   */
  /** `key`: what the footer names it by when `handle` is a tree handle (a file's path), so a handle assigned meanwhile is no change. */
  stale: Array<{ handle: string; why: string; kind?: StaleKind; key?: string }>;
  /** Tools available to this context; absent means the existing direct tool set. */
  capabilities?: readonly StateCapability[];
  /** Handles for the write-resolution of pending entries (the Brain's table). */
  resolveHandle: (kind: PendingWrite["kind"], id: string) => string | undefined;
  /** Whether live Brain contains any file pins. */
  hasFilePins?: boolean;
  /** Every record carrying a pin marker, as handle + who placed it, in template order. `held` marks the person's pin on a Brain record (a Chat record, §3.2, or an Atlas node): the agent cannot archive or delete it. */
  pinned: Array<{ handle: string; author: "user" | "agent"; key?: string; held?: true }>;
  /** Live body items addressable by the pin tool, in prompt order. */
  working?: Array<{ handle: string; kind: string; tool?: string | undefined; result?: string | undefined }>;
  /** Every entry carrying a mark, with its action and its author (§4.1). */
  marks: MarkLine[];
  /** Persistent piped jobs currently held in host RAM; omitted from the block when empty. */
  jobs?: readonly JobSummaryLine[];
  /** Minutes between the footer's reminders that a job is still running; default `JOB_REMINDER_MINUTES`. */
  jobReminderMinutes?: number;
  /** Skills the person turned on for this project; omitted from the block when none is on. */
  skills?: ReadonlyArray<{ name: string; description: string }>;
  /** State-reactive cues triggered by live observations right now; omitted when empty. */
  attention?: readonly string[];
  scratch?: { on: false; reason: string } | { on: true; dir: string; holds: boolean };
}

export function formatJobSummary(job: JobSummaryLine, canRead: boolean): string {
  const unread =
    job.unreadLines > 0
      ? `${job.unreadLines} unread line${job.unreadLines === 1 ? "" : "s"}`
      : null;
  const guidance = unread !== null && canRead ? ` · \`bash\` job ${job.handle} with an empty command reads it` : "";
  const stale = jobPredatesEdit(job) ? ` · ${JOB_PREDATES_EDIT} to ${job.editedSince}` : "";
  if (job.status === "exited") {
    const code = job.exitSignal !== null ? job.exitSignal : job.exitCode === null ? "?" : String(job.exitCode);
    const left = (job.leftovers ?? 0) > 0 ? ` · ${job.leftovers} program${job.leftovers === 1 ? "" : "s"} left` : "";
    return `  ${job.handle} "${job.label}" · exited(${code})${left}${unread === null ? "" : ` · ${unread}`}${stale}${guidance}`;
  }
  if (unread !== null) {
    const activity = job.active ? "active" : `quiet ${Math.max(1, Math.round(job.quietMs / 1000))}s`;
    return `  ${job.handle} "${job.label}" · running · ${unread} (${activity})${stale}${guidance}`;
  }
  return `  ${job.handle} "${job.label}" · running · idle${stale}`;
}

export const thousands = (value: number): string => Math.round(value).toLocaleString("en-US");

/** Who placed a pin or a mark, in the block's own voice: the person by name, or the agent reading it. */
/**
 * What a Chat pin means, said on its state line (§3.2). An ephemeral pin keeps
 * an item in front of the agent; a Chat pin holds the record against the agent.
 */
export const CHAT_PIN_CLAUSE = " · you cannot archive or delete it";

export const authorName = (author: "user" | "agent", person: string): string => (author === "user" ? person : "you");

/**
 * What a pending line adds beyond the handle: the write, in words a reader
 * understands without decoding a kind it can already read off the letter.
 */
export const pendingWord = (write: PendingWrite, person: string): string => {
  switch (`${write.kind} ${write.action}`) {
    case "atlas create":
    case "atlas upsert":
      return "written";
    case "atlas update":
      return "updated";
    case "ledger create":
    case "ledger upsert":
      return "written";
    case "ledger update":
      return "updated";
    case "chat record":
      return `said to ${person}`;
    case "unmark":
      return "mark withdrawn";
    default:
      return write.action.startsWith("mark ") ? `marked for ${write.action.slice(5)}` : write.action;
  }
};

/** A path as the agent thinks of it: `.` at the root, else the path inside it. */
export const treeLabel = (root: string, projectRoot: string | undefined): string => {
  if (projectRoot === undefined) return root;
  const inside = root.startsWith(projectRoot);
  if (!inside) return root;
  const rest = root.slice(projectRoot.length).replace(/^[/\\]/, "");
  return rest === "" ? "." : rest;
};

/** The estimate that the block, the percentage and the collapse warning share. */
export function estimatedContextTokens(input: StateBlockInput): number {
  return input.lastReportedInput === undefined
    ? input.systemTokens + input.transcriptTokens + input.toolWorkTokens
    : input.lastReportedInput + (input.lastReportedOutput ?? 0) + input.toolWorkSince;
}

/** Estimated percentage of a known window; undefined while the window is unknown. */
export function contextFillPercent(input: StateBlockInput): number | undefined {
  return input.contextWindow > 0 ? estimatedContextTokens(input) / input.contextWindow * 100 : undefined;
}

/** The default fill at which the block asks the agent to collapse. */
export const COLLAPSE_WARNING_PERCENT = 75;

/** Minutes between the footer's reminders that a job is still running (config `jobReminderMinutes`). */
export const JOB_REMINDER_MINUTES = 5;

/**
 * The three fill lines the block and the footer share: the context line, the
 * percentage (with its warning while it holds) and the after-collapse
 * prediction. One computation, so the two surfaces cannot drift.
 *
 * `shown` says whether the model sees them at all: only at or above the
 * collapse warning percentage of a known window. The agent collapses at step
 * boundaries, not by fullness, so below the warning it gets no numbers to
 * judge fullness by; the numbers return with the warning. The person's views
 * compute fullness on their own and do not read these lines.
 */
export function contextFillLines(input: StateBlockInput): { shown: boolean; fullness: string; percentageLine: string[]; blockedLine: string[]; afterCollapseLine: string[] } {
  const reported = input.lastReportedInput;
  const output = input.lastReportedOutput ?? 0;
  const estimated = estimatedContextTokens(input);
  const percentage = contextFillPercent(input);
  const warningPercent = input.collapseWarningPercent ?? COLLAPSE_WARNING_PERCENT;
  const capabilities = new Set<StateCapability>(input.capabilities ?? ["read", "collapse", "bash"]);
  // The provider's own count is the only number here that is not an estimate,
  // and a window nobody advertised is unknown rather than a made-up figure.
  const fullness =
    input.contextWindow <= 0
      ? reported === undefined
        ? `context: ~${thousands(input.systemTokens + input.transcriptTokens + input.toolWorkTokens)} tokens · the window is unknown until the server advertises one`
        : `context: ~${thousands(estimated)} tokens · the provider counted ${thousands(reported)} input${output > 0 ? `, ${thousands(output)} output` : ""}, tool work since +${thousands(input.toolWorkSince)} · the window is unknown`
      : reported === undefined
        ? `context: ~${thousands(estimated)} / ${thousands(input.contextWindow)} tokens · no provider count yet`
        : `context: ~${thousands(estimated)} / ${thousands(input.contextWindow)} tokens · the provider counted ${thousands(reported)} input${output > 0 ? `, ${thousands(output)} output` : ""}, tool work since +${thousands(input.toolWorkSince)}`;
  // The prediction: what the context would carry if a collapse ran now (§5.3).
  // Shown beside the fill it predicts, and only where a collapse is possible;
  // an unknown window gets no invented percentage, like every other figure.
  const afterCollapsePercent =
    input.afterCollapseTokens === undefined || input.contextWindow <= 0 || !capabilities.has("collapse")
      ? undefined
      : (input.afterCollapseTokens / input.contextWindow) * 100;
  const afterCollapseLine =
    afterCollapsePercent === undefined
      ? []
      : [`after collapse: ~${Math.floor(afterCollapsePercent)}% · what the context would hold if you collapsed now${afterCollapsePercent >= 100 ? " · the head alone would exceed the window" : ""}`];
  // When the head a collapse would build is itself over the head limit, an
  // order to collapse would loop: the warning fires again at once. The order
  // is replaced by what to remove first (§5.3).
  const blocked = afterCollapsePercent === undefined ? undefined : input.collapseBlocked;
  const order = blocked !== undefined
    ? ` · [COLLAPSE WOULD NOT HELP] The new head would start at ~${Math.ceil(afterCollapsePercent ?? 0)}%, above the ${blocked.limitPercent}% limit (${blocked.limitPercent < warningPercent ? `${warningPercent - blocked.limitPercent} points under the ${warningPercent}% warning` : `the lowest limit; the warning is ${warningPercent}%`}). \`collapse\` will refuse it.`
    : capabilities.has("collapse")
      ? " · [COLLAPSE NEEDED] Write down what you need to continue, then collapse with obsolete records in `archive`."
      : " · [CONTEXT WARNING] The context is approaching its limit.";
  const percentageLine = percentage === undefined ? [] : [`context fill: ~${Math.floor(percentage)}%${percentage >= warningPercent ? order : ""}`];
  const shown = percentage !== undefined && percentage >= warningPercent;
  const blockedLine = !shown || blocked === undefined ? [] : [collapseBlockedAdvice(blocked)];
  return { shown, fullness, percentageLine, blockedLine, afterCollapseLine };
}

/**
 * What to remove before a collapse can help: the largest pins, then the way
 * out. `collapse` pins exactly what `keep` lists, so the way to drop a pin is
 * to leave it out of `keep`, as the refusal says.
 */
export function collapseBlockedAdvice(blocked: CollapseBlocked): string {
  return blocked.largest.length === 0
    ? "List finished or stale records (A, L, C) in `archive`, then collapse."
    : `largest pins: ${blocked.largest.map((pin) => `${pin.name} ~${thousands(pin.tokens)} tokens`).join(" · ")}. Leave them out of \`keep\` and read the lines you need when you need them. List finished or stale records (A, L, C) in \`archive\`. Then collapse.`;
}

export function renderStateBlock(input: StateBlockInput): string {
  const capabilities = new Set<StateCapability>(input.capabilities ?? ["read", "collapse", "bash"]);
  const { shown, fullness, percentageLine, blockedLine, afterCollapseLine } = contextFillLines(input);
  // The frozen head rides in the system message, so it is split out and named
  // rather than hiding inside "system and tools" (§5.1).
  const frozenHeadTokens = input.frozenHeadTokens ?? 0;
  const space =
    `space: system and tools ~${thousands(input.systemTokens - frozenHeadTokens)}` +
    (frozenHeadTokens === 0 ? "" : ` · frozen head ~${thousands(frozenHeadTokens)}`) +
    ` · transcript ~${thousands(input.transcriptTokens)} · ` +
    `tool work ~${thousands(input.toolWorkTokens)} · atlas ~${thousands(input.sizes.atlas)} · ledger ~${thousands(input.sizes.ledger)} · ` +
    `chat ~${thousands(input.sizes.chat)}` +
    // Only when something is pinned: a cost of zero is not worth a clause, and
    // the line is already the longest in the block.
    (input.sizes.ephemera === 0 ? "" : ` · pinned ~${thousands(input.sizes.ephemera)}`);
  // One line per write observed in this session, named by handle. The line says what
  // the write was; the letter already says which book holds it.
  const pending: string =
    input.pending.length === 0
      ? "session-observed writes (not exhaustive): none"
      : ["session-observed writes (not exhaustive):", ...input.pending.map((write) => `  ${input.resolveHandle(write.kind, write.id) ?? `${write.kind} (handle unavailable)`} · ${pendingWord(write, input.person)}`)].join("\n");
  // Staleness is a fact about the note, not about the file: the file moved on
  // after the note was written.
  const stale: string =
    input.stale.length === 0
      ? "stale: nothing"
      : ["stale:", ...input.stale.map((item) => {
        const guidance = staleGuidance(item.kind, capabilities);
        return `  ${item.handle} · ${item.why}${guidance === undefined ? "" : `; ${guidance}`}`;
      })].join("\n");
  const pinned: string =
    input.pinned.length === 0
      ? "pins: none"
      : ["pins:", ...input.pinned.map((item) => `  P ${item.handle} · placed by ${authorName(item.author, input.person)}${item.held === true ? CHAT_PIN_CLAUSE : ""}`)].join("\n");
  const working = input.working === undefined || input.working.length === 0 ? [] : [
    "live items:",
    ...input.working.map((item) => `  ${item.handle} · ${item.kind}`),
  ];
  const marks: string =
    input.marks.length === 0
      ? "marks: none"
      : ["marks:", ...input.marks.map((mark) => `  ${mark.handle} · ${mark.action} at the next collapse · marked by ${authorName(mark.author, input.person)}`)].join("\n");
  const jobsLines: string[] =
    input.jobs !== undefined && input.jobs.length > 0
      ? ["jobs:", ...input.jobs.map((job) => formatJobSummary(job, capabilities.has("bash")))]
      : [];
  const skillLines: string[] =
    input.skills !== undefined && input.skills.length > 0
      ? ["skills (read a page with `skill`):", ...input.skills.map((skill) => `  ${skill.name}${skill.description === "" ? "" : ` · ${skill.description}`}`)]
      : [];
  const attentionLines: string[] =
    input.attention !== undefined && input.attention.length > 0
      ? ["attention:", ...input.attention.map((line) => `  - ${line}`)]
      : [];
  const scratchLines: string[] =
    input.scratch === undefined ? []
    : !input.scratch.on ? [`scratch: off — ${input.scratch.reason}`]
    : input.scratch.holds ? [`scratch: ${input.scratch.dir}`]
    : [];
  const mode = input.mode === "read only" ? "[READ ONLY MODE]" : "[EDIT MODE]";
  return [
    STATE_BLOCK_OPEN,
    mode,
    input.vision === undefined ? "vision: unknown (model unavailable)" : input.vision ? "vision: enabled for this model; use `read` to see images" : "vision: not enabled for this model; image reads cannot be seen",
    input.pathScope === "relaxed" ? "file scope: relaxed (read/edit may access outside the project; create stays inside)" : "file scope: strict (read/edit/create stay inside the project)",
    ...(shown ? [fullness, ...percentageLine, ...blockedLine, ...afterCollapseLine] : []),
    space,
    pending,
    stale,
    ...jobsLines,
    ...skillLines,
    ...scratchLines,
    ...working,
    pinned,
    ...(input.hasFilePins ? [`file pins: the frozen head may differ from live pins${capabilities.has("collapse") ? "; collapse refreshes it" : ""}`] : []),
    marks,
    ...attentionLines,
    // The one static steering line, and a deliberate rarity (§5.3): it is in
    // full blocks only (a generation start or resume), never in a footer or a
    // delta, because the block is kept and not re-rendered per request. A rare
    // exception to the no-static-prompt rule.
    `channel: all text response you want ${input.person} to see must go through chat; plain text is for problem solving, metacognition, and self-steering`,
    STATE_BLOCK_CLOSE,
  ].join("\n");
}

export { estimateSerialized };

export interface MessageLike {
  readonly role: string;
  readonly content?: unknown;
  readonly toolCallId?: string;
  readonly isError?: boolean;
  readonly sections?: Record<string, string | null>;
  readonly toolsAdded?: readonly unknown[];
  readonly timestamp?: number;
}

/**
 * Split the payload into the estimates the block reports. The system
 * message is read as the flattened prompt the model sees: content, named
 * sections, and tool declarations — and the frozen head's `carto-context`
 * section is split out of it as `frozenHeadTokens`, a subset of systemTokens,
 * so callers that add a fresh projection (the after-collapse prediction) do
 * not count the head twice. An assistant message carrying a tool
 * call counts as tool work, as does every tool-result message; everything
 * else is transcript. Whole-message attribution keeps the parts additive.
 */
export function splitContextMessages(messages: readonly MessageLike[]): {
  systemTokens: number;
  transcriptTokens: number;
  toolWorkTokens: number;
  frozenHeadTokens: number;
} {
  let systemTokens = 0;
  let transcriptTokens = 0;
  let toolWorkTokens = 0;
  let frozenHeadTokens = 0;
  for (const message of messages) {
    if (message.role === "system") {
      systemTokens += estimateSerialized(message);
      const head = message.sections?.["carto-context"];
      if (typeof head === "string") frozenHeadTokens += estimateTokens(head);
      continue;
    }
    const toolWork =
      message.role === "toolResult" ||
      message.role === "tool" ||
      (message.role === "assistant" &&
        Array.isArray(message.content) &&
        (message.content as readonly unknown[]).some(
          (block) => block !== null && typeof block === "object" && (block as { type?: unknown }).type === "toolCall",
        ));
    if (toolWork) toolWorkTokens += estimateSerialized(message);
    else transcriptTokens += estimateSerialized(message);
  }
  return { systemTokens, transcriptTokens, toolWorkTokens, frozenHeadTokens };
}

function messageText(message: MessageLike): string | undefined {
  return message.role === "user" && (typeof message.content === "string" || Array.isArray(message.content)) ? userText(message.content) : undefined;
}

/** The legacy byte-sized marker older sessions stored for a turn the block itself started. */
export function isMarkerMessage(message: MessageLike): boolean {
  return messageText(message)?.trim() === STATE_BLOCK_MARKER;
}

/** A user message that is the state block (kept in the body) or the legacy marker: not the person's words. */
export function isStateBlockMessage(message: MessageLike): boolean {
  const text = messageText(message);
  return text !== undefined && isStateBlockText(text);
}

/** Drop legacy marker user messages from a payload: a stored marker must never reach the model as a literal. */
export function stripLegacyMarkers<T extends MessageLike>(messages: readonly T[]): T[] {
  return messages.filter((message) => !isMarkerMessage(message));
}
