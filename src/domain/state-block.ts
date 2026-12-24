// -> ADR-0004 -- §1: what the block reports, in which order, with an example
import { isStateBlockText, userText } from "./chat-identity.js";
import { estimateSerialized, estimateTokens } from "./estimate.js";

export { isStateBlockText };
import { staleGuidance, type StaleKind, type StateCapability } from "./state-engine.js";

export const STATE_BLOCK_OPEN = "<carto-state>";
export const STATE_BLOCK_CLOSE = "</carto-state>";
/** Asks for a block at a start. One that was stored is stripped before the model could read it. */
export const STATE_BLOCK_MARKER = "<carto-state/>";

export interface PendingWrite {
  /** The handle kind of `id`. */
  kind: "ledger" | "chat" | "atlas";
  /** What was done, such as `create`, `update`, `record` or `mark archive`. */
  action: string;
  /** The durable id, never shown: the line has the record's handle. */
  id: string;
}

/** One record's pending mark: what the next collapse does to it, and who placed it. */
export interface MarkLine {
  handle: string;
  action: "archive" | "restore" | "delete";
  author: "user" | "agent";
}

// -> SPEC.md -- §5.3: one line for each job, never the lines it printed
export interface JobSummaryLine {
  readonly handle: string;
  readonly label: string;
  readonly status: "running" | "exited";
  readonly exitCode: number | null;
  readonly exitSignal: string | null;
  readonly unreadLines: number;
  readonly quietMs: number;
  readonly active: boolean;
  /** 0 for an exited job. The footer reminds at each `jobReminderMinutes` mark of it. */
  readonly runningMs?: number;
  /** Programs an exited job left running, at the last count; shown when above 0. */
  readonly leftovers?: number;
  /** The file the agent last edited or created after the job started; absent when there is none. */
  readonly editedSince?: string;
}

// -> ADR-0004 -- §4: an exited job already read has nothing left to mistake
/** Whether what a job shows may be older than the agent's last edit. */
export function jobPredatesEdit(job: Pick<JobSummaryLine, "status" | "unreadLines" | "editedSince">): boolean {
  return job.editedSince !== undefined && (job.status === "running" || job.unreadLines > 0);
}

/** On a job's line while `jobPredatesEdit`, followed by the path; the delta line has no path. */
export const JOB_PREDATES_EDIT = "started before your last edit";

/** Why a collapse now would not get the next context under the head limit. */
export interface CollapseBlocked {
  /** The head limit, in percent of the window. */
  limitPercent: number;
  /** The largest pins the agent can remove, largest first: handle (and path), estimated tokens. */
  largest: ReadonlyArray<{ name: string; tokens: number }>;
}

export interface StateBlockInput {
  /** What the agent calls the person: the configured name, or the account that launched Carto. */
  person: string;
  /** The window the server advertised; 0 while it is unknown, never a made-up number. */
  contextWindow: number;
  /** The fill (1 to 100) that starts the warning; absent means `COLLAPSE_WARNING_PERCENT`. */
  collapseWarningPercent?: number;
  // -> SPEC.md -- §5.3: system and tools, the head with pinned files read again, and a fresh block
  /** Estimated tokens right after a collapse now; undefined when the host has not estimated it. */
  afterCollapseTokens?: number | undefined;
  /** Set when a collapse now would start above the head limit and the agent could change that. */
  collapseBlocked?: CollapseBlocked | undefined;
  /** The provider's input count for the last response, cached tokens included; undefined before one. */
  lastReportedInput?: number | undefined;
  /** The output of that response, which occupies the context too. */
  lastReportedOutput?: number | undefined;
  /** Estimated tokens of the system message and the tool declarations, the frozen head included. */
  systemTokens: number;
  // -> ADR-0004 -- §3: split out, so that the head is counted once
  /** The part of `systemTokens` that is the frozen head: the `carto-context` section. */
  frozenHeadTokens?: number | undefined;
  /** Estimated tokens of the messages that are neither system nor tool work. */
  transcriptTokens: number;
  /** Estimated tokens of all tool work in the payload. */
  toolWorkTokens: number;
  /** Estimated tool work added since the last provider count. */
  toolWorkSince: number;
  /** Estimated sizes of the Brain's parts now, not at the freeze. */
  sizes: { atlas: number; ledger: number; chat: number; ephemera: number };
  /** The person sets it; here it is reported, never enforced. */
  mode: "edit" | "read only";
  /** Whether the active model is configured for images; undefined when it is unavailable. */
  vision?: boolean | undefined;
  /** Where `read` and `edit` may reach; independent of `mode`. */
  pathScope?: "strict" | "relaxed";
  // -> SPEC.md -- §5.3: selected writes, reset at a collapse or a reopen; not a full history
  pending: PendingWrite[];
  // -> ADR-0004 -- §4: each entry has a reason of its own
  /** `key`: a file's path, by which the footer names it, so a handle given meanwhile is no change. */
  stale: Array<{ handle: string; why: string; kind?: StaleKind; key?: string }>;
  /** Absent means `read`, `collapse` and `bash`. */
  capabilities?: readonly StateCapability[];
  /** The handle of a pending write's record; undefined when it has none. */
  resolveHandle: (kind: PendingWrite["kind"], id: string) => string | undefined;
  /** Whether the live Brain, not the frozen head, has a file pin. */
  hasFilePins?: boolean;
  /** `held`: the person's pin on a Chat record or an Atlas node. `key`: a file's path, for the footer. */
  pinned: Array<{ handle: string; author: "user" | "agent"; key?: string; held?: true }>;
  /** Live body items in prompt order, by the handle that `collapse`'s `keep` takes. */
  working?: Array<{ handle: string; kind: string; tool?: string | undefined; result?: string | undefined }>;
  /** Every Brain record that carries a mark. */
  marks: MarkLine[];
  /** Jobs held in the host's memory; left out of the block when there is none. */
  jobs?: readonly JobSummaryLine[];
  /** Minutes between the footer's job reminders; absent means `JOB_REMINDER_MINUTES`. */
  jobReminderMinutes?: number;
  /** Skills the person turned on for this project; left out of the block when there is none. */
  skills?: ReadonlyArray<{ name: string; description: string }>;
  /** Cues from what holds right now, such as a failed tool call; left out when there is none. */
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

// -> ADR-0004 -- §4: such a pin holds the record against the agent
export const CHAT_PIN_CLAUSE = " · you cannot archive or delete it";

/** Who placed a pin or a mark, as the block says it: the person's name, or `you` for the agent. */
export const authorName = (author: "user" | "agent", person: string): string => (author === "user" ? person : "you");

/** What a write did, in words; the handle's letter already gives the kind of record. */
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

/** The one estimate that the block, the percentage and the collapse warning share. */
export function estimatedContextTokens(input: StateBlockInput): number {
  return input.lastReportedInput === undefined
    ? input.systemTokens + input.transcriptTokens + input.toolWorkTokens
    : input.lastReportedInput + (input.lastReportedOutput ?? 0) + input.toolWorkSince;
}

/** Estimated percentage of the window; undefined while the window is unknown. */
export function contextFillPercent(input: StateBlockInput): number | undefined {
  return input.contextWindow > 0 ? estimatedContextTokens(input) / input.contextWindow * 100 : undefined;
}

/** The default fill at which the state asks the agent to collapse. */
export const COLLAPSE_WARNING_PERCENT = 75;

/** The default of the config's `jobReminderMinutes`. */
export const JOB_REMINDER_MINUTES = 5;

// -> ADR-0004 -- §2: one computation for the block and the footer; no numbers below the warning
/** `shown`: whether the agent sees these lines, only at or above the warning of a known window. */
export function contextFillLines(input: StateBlockInput): { shown: boolean; fullness: string; percentageLine: string[]; blockedLine: string[]; afterCollapseLine: string[] } {
  const reported = input.lastReportedInput;
  const output = input.lastReportedOutput ?? 0;
  const estimated = estimatedContextTokens(input);
  const percentage = contextFillPercent(input);
  const warningPercent = input.collapseWarningPercent ?? COLLAPSE_WARNING_PERCENT;
  const capabilities = new Set<StateCapability>(input.capabilities ?? ["read", "collapse", "bash"]);
  const fullness =
    input.contextWindow <= 0
      ? reported === undefined
        ? `context: ~${thousands(input.systemTokens + input.transcriptTokens + input.toolWorkTokens)} tokens · the window is unknown until the server advertises one`
        : `context: ~${thousands(estimated)} tokens · the provider counted ${thousands(reported)} input${output > 0 ? `, ${thousands(output)} output` : ""}, tool work since +${thousands(input.toolWorkSince)} · the window is unknown`
      : reported === undefined
        ? `context: ~${thousands(estimated)} / ${thousands(input.contextWindow)} tokens · no provider count yet`
        : `context: ~${thousands(estimated)} / ${thousands(input.contextWindow)} tokens · the provider counted ${thousands(reported)} input${output > 0 ? `, ${thousands(output)} output` : ""}, tool work since +${thousands(input.toolWorkSince)}`;
  const afterCollapsePercent =
    input.afterCollapseTokens === undefined || input.contextWindow <= 0 || !capabilities.has("collapse")
      ? undefined
      : (input.afterCollapseTokens / input.contextWindow) * 100;
  const afterCollapseLine =
    afterCollapsePercent === undefined
      ? []
      : [`after collapse: ~${Math.floor(afterCollapsePercent)}% · what the context would hold if you collapsed now${afterCollapsePercent >= 100 ? " · the head alone would exceed the window" : ""}`];
  // -> ADR-0004 -- §2: an order to collapse would loop here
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

// -> ADR-0004 -- §2: `collapse` pins exactly what `keep` lists
/** What to remove before a collapse can help. */
export function collapseBlockedAdvice(blocked: CollapseBlocked): string {
  return blocked.largest.length === 0
    ? "List finished or stale records (A, L, C) in `archive`, then collapse."
    : `largest pins: ${blocked.largest.map((pin) => `${pin.name} ~${thousands(pin.tokens)} tokens`).join(" · ")}. Leave them out of \`keep\` and read the lines you need when you need them. List finished or stale records (A, L, C) in \`archive\`. Then collapse.`;
}

export function renderStateBlock(input: StateBlockInput): string {
  const capabilities = new Set<StateCapability>(input.capabilities ?? ["read", "collapse", "bash"]);
  const { shown, fullness, percentageLine, blockedLine, afterCollapseLine } = contextFillLines(input);
  // -> ADR-0004 -- §3: the head is named, not hidden in "system and tools"
  const frozenHeadTokens = input.frozenHeadTokens ?? 0;
  const space =
    `space: system and tools ~${thousands(input.systemTokens - frozenHeadTokens)}` +
    (frozenHeadTokens === 0 ? "" : ` · frozen head ~${thousands(frozenHeadTokens)}`) +
    ` · transcript ~${thousands(input.transcriptTokens)} · ` +
    `tool work ~${thousands(input.toolWorkTokens)} · atlas ~${thousands(input.sizes.atlas)} · ledger ~${thousands(input.sizes.ledger)} · ` +
    `chat ~${thousands(input.sizes.chat)}` +
    // -> ADR-0004 -- §3: a cost of zero is not worth a clause
    (input.sizes.ephemera === 0 ? "" : ` · pinned ~${thousands(input.sizes.ephemera)}`);
  const pending: string =
    input.pending.length === 0
      ? "session-observed writes (not exhaustive): none"
      : ["session-observed writes (not exhaustive):", ...input.pending.map((write) => `  ${input.resolveHandle(write.kind, write.id) ?? `${write.kind} (handle unavailable)`} · ${pendingWord(write, input.person)}`)].join("\n");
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
    // -> SPEC.md -- §5.3: the one static line, in a full block only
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

// -> ADR-0004 -- §3: a message is counted whole on one side, so that the parts add up
/** `frozenHeadTokens` is a part of `systemTokens`, not a figure beside it. */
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

/** Whether a user message is `STATE_BLOCK_MARKER` and nothing else. */
export function isMarkerMessage(message: MessageLike): boolean {
  return messageText(message)?.trim() === STATE_BLOCK_MARKER;
}

/** Whether a user message is a block, a delta or the marker, and not the person's words. */
export function isStateBlockMessage(message: MessageLike): boolean {
  const text = messageText(message);
  return text !== undefined && isStateBlockText(text);
}

/** The messages without `STATE_BLOCK_MARKER`, which must never reach the model as a literal. */
export function stripLegacyMarkers<T extends MessageLike>(messages: readonly T[]): T[] {
  return messages.filter((message) => !isMarkerMessage(message));
}
