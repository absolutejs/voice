import { createVoiceSessionRecord } from "./store";
import { consumeVoiceContext, type VoiceTurnContext } from "./context";
import { protectVoiceTool, type VoiceExecution } from "./toolSafety";
import type {
  VoiceLLMUsage,
  VoiceOnTurnObjectHandler,
  VoiceRouteResult,
  VoiceSessionHandle,
  VoiceSessionRecord,
  VoiceTurnRecord,
} from "./types";

// Sum LLM usage across a turn's tool rounds (each round is a billed model call).
// Provider/model from the latest round; token counts summed.
const addVoiceUsage = (
  acc: VoiceLLMUsage | undefined,
  next: VoiceLLMUsage | undefined,
): VoiceLLMUsage | undefined => {
  if (!next) return acc;
  if (!acc) return next;
  const sum = (left?: number, right?: number) =>
    left === undefined && right === undefined
      ? undefined
      : (left ?? 0) + (right ?? 0);

  return {
    cachedInputTokens: sum(acc.cachedInputTokens, next.cachedInputTokens),
    inputTokens: sum(acc.inputTokens, next.inputTokens),
    model: next.model ?? acc.model,
    outputTokens: sum(acc.outputTokens, next.outputTokens),
    provider: next.provider ?? acc.provider,
  };
};
import type { VoiceTraceEventStore } from "./trace";
import type { VoiceToolRuntime } from "./toolRuntime";
import {
  createVoiceAuditLogger,
  type VoiceAuditEventStore,
  type VoiceAuditLogger,
  type VoiceAuditOutcome,
} from "./audit";
import { extractVoiceRAGCitations } from "./ragTool";
import { startVoiceTimer } from "./debugTiming";

export type VoiceAgentMessageRole = "assistant" | "system" | "tool" | "user";

type VoiceAgentImageMediaType =
  | "image/gif"
  | "image/jpeg"
  | "image/png"
  | "image/webp";

export type VoiceAgentMessageAttachment =
  | {
      data: string;
      kind: "image";
      mediaType: VoiceAgentImageMediaType;
    }
  | {
      data: string;
      kind: "document";
      mediaType: "application/pdf";
      name?: string;
    };

export type VoiceAgentMessage = {
  attachments?: VoiceAgentMessageAttachment[];
  content: string;
  metadata?: Record<string, unknown>;
  name?: string;
  role: VoiceAgentMessageRole;
  toolCallId?: string;
};

export type VoiceAgentToolCall<TArgs = Record<string, unknown>> = {
  args: TArgs;
  id?: string;
  name: string;
};

export type VoiceAgentToolResult<TResult = unknown> = {
  content?: string;
  error?: string;
  metadata?: Record<string, unknown>;
  result?: TResult;
  status: "error" | "ok";
  toolCallId?: string;
  toolName: string;
};

export type VoiceAgentToolPolicyDecision = {
  allowed: boolean;
  reason?: string;
};

export type VoiceAgentToolPolicy<
  TContext = unknown,
  TSession extends VoiceSessionRecord = VoiceSessionRecord,
  TResult = unknown,
> = (input: {
  api: VoiceSessionHandle<TContext, TSession, TResult>;
  assistantText?: string;
  context: TContext;
  messages: ReadonlyArray<VoiceAgentMessage>;
  round: number;
  session: TSession;
  toolCall: VoiceAgentToolCall;
  turn: VoiceTurnRecord;
}) => Promise<VoiceAgentToolPolicyDecision> | VoiceAgentToolPolicyDecision;

export type VoiceAgentTool<
  TContext = unknown,
  TSession extends VoiceSessionRecord = VoiceSessionRecord,
  TArgs = Record<string, unknown>,
  TToolResult = unknown,
  TRouteResult = unknown,
> = VoiceExecution & {
  description?: string;
  execute: (input: {
    signal?: AbortSignal;
    idempotencyKey?: string;
    api: VoiceSessionHandle<TContext, TSession, TRouteResult>;
    args: TArgs;
    context: TContext;
    session: TSession;
    turn: VoiceTurnRecord;
  }) => Promise<TToolResult> | TToolResult;
  name: string;
  parameters?: Record<string, unknown>;
  /** Authorize a model-requested side effect before `execute` runs. Unlike
   *  post-turn guardrails, this policy sees the assistant text produced in the
   *  same model round and can prevent an unsafe tool from mutating call state.
   *  A blocked terminal tool still ends the conversational turn so the already
   *  streamed reply is not followed by a second model response. */
  policy?: (input: {
    api: VoiceSessionHandle<TContext, TSession, TRouteResult>;
    args: TArgs;
    assistantText?: string;
    context: TContext;
    messages: ReadonlyArray<VoiceAgentMessage>;
    round: number;
    session: TSession;
    toolCall: VoiceAgentToolCall<TArgs>;
    turn: VoiceTurnRecord;
  }) => Promise<VoiceAgentToolPolicyDecision> | VoiceAgentToolPolicyDecision;
  resultToMessage?: (result: TToolResult) => string;
  /** End the turn after this tool runs — do NOT loop back to the model for
   *  another generation. Use for tools that wrap up the call (an app-defined
   *  end_call) where the closing line is already in the SAME response: without
   *  this the agent generates again off the tool result and the caller hears a
   *  SECOND closing. Built-in lifecycle tools (complete/transfer/…) are already
   *  terminal; this flag gives an app tool the same behavior. Default false. */
  endsTurn?: boolean;
};

export type VoiceAgentModelInput<
  TContext = unknown,
  TSession extends VoiceSessionRecord = VoiceSessionRecord,
> = {
  agentId: string;
  context: TContext;
  messages: VoiceAgentMessage[];
  // Streaming adapters call this with prose deltas as they generate, so the
  // session can speak the first sentence before the model finishes. Adapters
  // that don't stream simply ignore it and return the full text.
  onTextDelta?: (delta: string) => void;
  session: TSession;
  system?: string;
  // When set, the adapter aborts the in-flight generation if the signal fires —
  // used to cancel a speculative reply that's been superseded (see runSpeculative)
  // so a wasted speculation never holds the model slot or delays the real turn.
  signal?: AbortSignal;
  tools: Array<{
    description?: string;
    name: string;
    parameters?: Record<string, unknown>;
  }>;
  turn: VoiceTurnRecord;
};

export type VoiceAgentModelOutput<TResult = unknown> =
  VoiceRouteResult<TResult> & {
    handoff?: {
      metadata?: Record<string, unknown>;
      reason?: string;
      targetAgentId: string;
    };
    toolCalls?: VoiceAgentToolCall[];
  };

export type VoiceAgentModel<
  TContext = unknown,
  TSession extends VoiceSessionRecord = VoiceSessionRecord,
  TResult = unknown,
> = {
  generate: (
    input: VoiceAgentModelInput<TContext, TSession>,
  ) => Promise<VoiceAgentModelOutput<TResult>> | VoiceAgentModelOutput<TResult>;
};

export type VoiceAgentSquadHandoffStatus =
  | "allowed"
  | "blocked"
  | "max-exceeded"
  | "unknown-target";

export type VoiceAgentSquadStateHandoff = {
  at: number;
  fromAgentId: string;
  metadata?: Record<string, unknown>;
  originalTargetAgentId?: string;
  reason?: string;
  status: VoiceAgentSquadHandoffStatus;
  summary?: string;
  targetAgentId: string;
  turnId: string;
};

export type VoiceAgentSquadState = {
  agentId: string;
  handoffCount: number;
  handoffs: VoiceAgentSquadStateHandoff[];
  lastHandoff?: VoiceAgentSquadStateHandoff;
  previousAgentId?: string;
};

export type VoiceAgentRunResult<TResult = unknown> =
  VoiceRouteResult<TResult> & {
    agentId: string;
    handoff?: VoiceAgentModelOutput<TResult>["handoff"];
    messages: VoiceAgentMessage[];
    squad?: VoiceAgentSquadState;
    toolResults: VoiceAgentToolResult[];
  };

export type VoiceAgentSquadHandoffPolicyResult<TResult = unknown> = {
  allow?: boolean;
  escalate?: VoiceRouteResult<TResult>["escalate"];
  metadata?: Record<string, unknown>;
  reason?: string;
  summary?: string;
  targetAgentId?: string;
};

export type VoiceAgentSquadContextPolicyResult = {
  messages?: VoiceAgentMessage[];
  metadata?: Record<string, unknown>;
  system?: string;
};

export type VoiceAgent<
  TContext = unknown,
  TSession extends VoiceSessionRecord = VoiceSessionRecord,
  TResult = unknown,
> = {
  id: string;
  onTurn: VoiceOnTurnObjectHandler<TContext, TSession, TResult>;
  run: (input: {
    signal?: AbortSignal;
    api: VoiceSessionHandle<TContext, TSession, TResult>;
    context: TContext;
    messages?: VoiceAgentMessage[];
    onTextDelta?: (delta: string) => void;
    session: TSession;
    system?: string;
    turn: VoiceTurnRecord;
  }) => Promise<VoiceAgentRunResult<TResult>>;
  /**
   * Speculative, side-effect-free generation for eager replies (P3). Runs a
   * SINGLE model round and returns the text the model would say — but executes
   * NOTHING: no tools, no streaming to TTS, no traces, no commit. Returns null
   * if the model wants any tool (the real turn must run so tools fire exactly
   * once) or on any error. Optional — agents that don't implement it simply
   * can't be speculated against. Honors no abort itself; the caller discards
   * the result if the user resumes.
   */
  runSpeculative?: (input: {
    api: VoiceSessionHandle<TContext, TSession, TResult>;
    context: TContext;
    messages?: VoiceAgentMessage[];
    session: TSession;
    system?: string;
    turn: VoiceTurnRecord;
    signal?: AbortSignal;
  }) => Promise<{ text: string } | null>;
};

export type VoiceAgentOptions<
  TContext = unknown,
  TSession extends VoiceSessionRecord = VoiceSessionRecord,
  TResult = unknown,
> = {
  contextAccess?: (input: {
    context: TContext;
    sessionId: string;
    turnId: string;
    signal?: AbortSignal;
  }) => Promise<VoiceTurnContext>;
  syntheticHistory?: true;
  audit?: VoiceAuditEventStore | VoiceAuditLogger;
  auditModel?: string;
  auditProvider?: string;
  id: string;
  maxToolRounds?: number;
  model: VoiceAgentModel<TContext, TSession, TResult>;
  system?:
    | string
    | ((input: {
        context: TContext;
        session: TSession;
        turn: VoiceTurnRecord;
      }) => Promise<string | undefined> | string | undefined);
  trace?: VoiceTraceEventStore;
  /** Authorize every model-requested tool before dispatch, including built-in
   *  lifecycle tools such as `complete` and `transfer_call`. */
  toolPolicy?: VoiceAgentToolPolicy<TContext, TSession, TResult>;
  toolRuntime?: VoiceToolRuntime<TContext, TSession, TResult>;
  tools?: Array<
    VoiceAgentTool<
      TContext,
      TSession,
      Record<string, unknown>,
      unknown,
      TResult
    >
  >;
};

export type VoiceAgentSquadOptions<
  TContext = unknown,
  TSession extends VoiceSessionRecord = VoiceSessionRecord,
  TResult = unknown,
> = {
  audit?: VoiceAuditEventStore | VoiceAuditLogger;
  agents: Array<VoiceAgent<TContext, TSession, TResult>>;
  defaultAgentId: string;
  handoffPolicy?: (input: {
    context: TContext;
    fromAgentId: string;
    handoff: NonNullable<VoiceAgentModelOutput<TResult>["handoff"]>;
    messages: VoiceAgentMessage[];
    session: TSession;
    targetAgent?: VoiceAgent<TContext, TSession, TResult>;
    turn: VoiceTurnRecord;
  }) =>
    | Promise<VoiceAgentSquadHandoffPolicyResult<TResult> | void>
    | VoiceAgentSquadHandoffPolicyResult<TResult>
    | void;
  contextPolicy?: (input: {
    context: TContext;
    fromAgentId: string;
    handoff: VoiceAgentSquadStateHandoff;
    messages: VoiceAgentMessage[];
    session: TSession;
    summaryMessage: VoiceAgentMessage;
    targetAgent: VoiceAgent<TContext, TSession, TResult>;
    turn: VoiceTurnRecord;
  }) =>
    | Promise<VoiceAgentSquadContextPolicyResult | void>
    | VoiceAgentSquadContextPolicyResult
    | void;
  id: string;
  maxHandoffsPerTurn?: number;
  onHandoff?: (input: {
    context: TContext;
    fromAgentId: string;
    metadata?: Record<string, unknown>;
    reason?: string;
    session: TSession;
    summary?: string;
    targetAgentId: string;
    turn: VoiceTurnRecord;
  }) => Promise<void> | void;
  trace?: VoiceTraceEventStore;
  selectAgent?: (input: {
    context: TContext;
    session: TSession;
    turn: VoiceTurnRecord;
  }) => Promise<string | undefined> | string | undefined;
};

const normalizeText = (value: unknown) =>
  typeof value === "string" ? value.trim() : "";

const toErrorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const createHistoryMessages = <TResult>(
  session: VoiceSessionRecord<Record<string, never>, TResult>,
  turn: VoiceTurnRecord,
): VoiceAgentMessage[] => {
  const messages: VoiceAgentMessage[] = [];
  for (const previousTurn of session.turns) {
    if (previousTurn.id === turn.id) {
      continue;
    }

    const previousAttachments =
      previousTurn.attachments && previousTurn.attachments.length > 0
        ? previousTurn.attachments
        : undefined;
    if (previousTurn.text.trim() || previousAttachments) {
      messages.push({
        attachments: previousAttachments,
        content: previousTurn.text,
        role: "user",
      });
    }

    if (previousTurn.assistantText?.trim()) {
      messages.push({
        content: previousTurn.assistantText,
        role: "assistant",
      });
    }
  }

  const currentAttachments =
    turn.attachments && turn.attachments.length > 0
      ? turn.attachments
      : undefined;
  messages.push({
    attachments: currentAttachments,
    content: turn.text,
    role: "user",
  });

  return messages;
};

const formatToolResult = (result: unknown): string => {
  if (typeof result === "string") {
    return result;
  }

  if (result === undefined) {
    return "";
  }

  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
};

const appendVoiceAgentTrace = async (input: {
  agentId: string;
  event: Record<string, unknown>;
  session: VoiceSessionRecord;
  trace?: VoiceTraceEventStore;
  turn: VoiceTurnRecord;
  type:
    | "agent.context"
    | "agent.handoff"
    | "agent.model"
    | "agent.result"
    | "agent.tool";
}) => {
  await input.trace?.append({
    at: Date.now(),
    payload: {
      agentId: input.agentId,
      ...input.event,
    },
    scenarioId: input.session.scenarioId,
    sessionId: input.session.id,
    turnId: input.turn.id,
    type: input.type,
  });
};

const resolveVoiceAgentAuditLogger = (
  audit: VoiceAuditEventStore | VoiceAuditLogger | undefined,
) => {
  if (!audit) {
    return undefined;
  }

  return "append" in audit ? createVoiceAuditLogger(audit) : audit;
};

const toAuditOutcome = (status: string): VoiceAuditOutcome =>
  status === "allowed" ? "success" : status === "blocked" ? "skipped" : "error";

const createVoiceAgentSquadState = (input: {
  agentId: string;
  handoffs: VoiceAgentSquadStateHandoff[];
}): VoiceAgentSquadState => {
  const lastHandoff = input.handoffs.at(-1);

  return {
    agentId: input.agentId,
    handoffCount: input.handoffs.length,
    handoffs: [...input.handoffs],
    lastHandoff,
    previousAgentId:
      lastHandoff?.status === "allowed" ? lastHandoff.fromAgentId : undefined,
  };
};

const appendVoiceAgentSquadHandoff = async (input: {
  agentId: string;
  fromAgentId: string;
  handoffs: VoiceAgentSquadStateHandoff[];
  metadata?: Record<string, unknown>;
  originalTargetAgentId?: string;
  reason?: string;
  session: VoiceSessionRecord;
  status: VoiceAgentSquadHandoffStatus;
  summary?: string;
  targetAgentId: string;
  trace?: VoiceTraceEventStore;
  turn: VoiceTurnRecord;
}) => {
  const handoff: VoiceAgentSquadStateHandoff = {
    at: Date.now(),
    fromAgentId: input.fromAgentId,
    metadata: input.metadata,
    originalTargetAgentId: input.originalTargetAgentId,
    reason: input.reason,
    status: input.status,
    summary: input.summary,
    targetAgentId: input.targetAgentId,
    turnId: input.turn.id,
  };
  input.handoffs.push(handoff);
  await appendVoiceAgentTrace({
    agentId: input.agentId,
    event: {
      fromAgentId: handoff.fromAgentId,
      metadata: handoff.metadata,
      originalTargetAgentId: handoff.originalTargetAgentId,
      reason: handoff.reason,
      status: handoff.status,
      summary: handoff.summary,
      targetAgentId: handoff.targetAgentId,
    },
    session: input.session,
    trace: input.trace,
    turn: input.turn,
    type: "agent.handoff",
  });

  return handoff;
};

// Built-in lifecycle tools. The model signals call lifecycle (Option B) by
// CALLING these rather than returning JSON fields, so it can stream natural
// prose for speech while still controlling the call. The agent maps a lifecycle
// tool call onto the VoiceRouteResult outcome and never dispatches it to a user
// tool. These are always offered to the model alongside the user's tools.
const LIFECYCLE_TOOLS: ReadonlyArray<{
  description: string;
  name: string;
  parameters: Record<string, unknown>;
}> = [
  {
    description:
      "Transfer the call to a human agent or phone number. Say a short handoff line to the caller first, then call this.",
    name: "transfer_call",
    parameters: {
      additionalProperties: false,
      properties: {
        reason: { description: "Why you are transferring", type: "string" },
        target: {
          description: "Agent id or phone number to transfer to",
          type: "string",
        },
      },
      required: ["target"],
      type: "object",
    },
  },
  {
    description:
      "Escalate to a supervisor or human when you cannot resolve the caller's request.",
    name: "escalate",
    parameters: {
      additionalProperties: false,
      properties: {
        reason: { description: "Why you are escalating", type: "string" },
      },
      required: ["reason"],
      type: "object",
    },
  },
  {
    description:
      "Record that the call reached voicemail or an answering machine.",
    name: "leave_voicemail",
    parameters: { additionalProperties: false, properties: {}, type: "object" },
  },
  {
    description:
      "Record that no one answered or the call could not proceed to a conversation.",
    name: "mark_no_answer",
    parameters: { additionalProperties: false, properties: {}, type: "object" },
  },
  {
    description:
      "End the conversation once its goal is met. Optionally include a structured result.",
    name: "complete",
    parameters: {
      additionalProperties: true,
      properties: {
        result: { description: "Structured outcome of the call, if any" },
      },
      type: "object",
    },
  },
];

const LIFECYCLE_TOOL_NAMES: ReadonlySet<string> = new Set(
  LIFECYCLE_TOOLS.map((tool) => tool.name),
);

const applyLifecycleToolCall = <TResult>(
  output: VoiceAgentModelOutput<TResult>,
  toolCall: VoiceAgentToolCall,
) => {
  const args = toolCall.args ?? {};
  switch (toolCall.name) {
    case "transfer_call":
      output.transfer = {
        reason: typeof args.reason === "string" ? args.reason : undefined,
        target: typeof args.target === "string" ? args.target : "",
      };
      break;
    case "escalate":
      output.escalate = {
        reason:
          typeof args.reason === "string"
            ? args.reason
            : "escalation requested",
      };
      break;
    case "leave_voicemail":
      output.voicemail = {};
      break;
    case "mark_no_answer":
      output.noAnswer = {};
      break;
    case "complete":
      output.complete = true;
      if ("result" in args) {
        output.result = args.result as TResult;
      }
      break;
    default:
      break;
  }
};

const isLifecycleRequested = <TResult>(
  output: VoiceAgentModelOutput<TResult>,
) =>
  Boolean(output.complete) ||
  Boolean(output.transfer) ||
  Boolean(output.escalate) ||
  Boolean(output.voicemail) ||
  Boolean(output.noAnswer);

// Split a round's tool calls: apply built-in lifecycle calls to the outcome,
// return the user tool calls to dispatch + loop back to the model.
const partitionAppToolCalls = <TResult>(
  output: VoiceAgentModelOutput<TResult>,
  toolCalls: VoiceAgentToolCall[] | undefined,
) => {
  const appToolCalls: VoiceAgentToolCall[] = [];
  for (const toolCall of toolCalls ?? []) {
    if (LIFECYCLE_TOOL_NAMES.has(toolCall.name)) {
      applyLifecycleToolCall(output, toolCall);
    } else {
      appToolCalls.push(toolCall);
    }
  }

  return appToolCalls;
};

export const createVoiceAgent = <
  TContext = unknown,
  TSession extends VoiceSessionRecord = VoiceSessionRecord,
  TResult = unknown,
>(
  options: VoiceAgentOptions<TContext, TSession, TResult>,
): VoiceAgent<TContext, TSession, TResult> => {
  const toolMap = new Map(
    options.tools?.map((tool) => [tool.name, protectVoiceTool(tool)]) ?? [],
  );
  if (toolMap.size !== (options.tools?.length ?? 0))
    throw Error("Duplicate voice tools");
  const maxToolRounds = Math.max(0, options.maxToolRounds ?? 2);
  const audit = resolveVoiceAgentAuditLogger(options.audit);

  async function prepare(
    input: Parameters<VoiceAgent<TContext, TSession, TResult>["run"]>[0],
  ) {
    const access = await options.contextAccess?.({
      context: input.context,
      sessionId: input.session.id,
      turnId: input.turn.id,
      signal: input.signal,
    });
    if (options.contextAccess && !access) throw Error("Missing voice context");
    if (access)
      consumeVoiceContext(access, options.id, input.session.id, input.turn.id);
    const messages: VoiceAgentMessage[] =
      options.syntheticHistory === true && !access
        ? (input.messages ?? createHistoryMessages(input.session, input.turn))
        : [
            ...(access?.history ?? []),
            ...createHistoryMessages(
              { ...input.session, turns: [] },
              input.turn,
            ),
          ];
    const tools = new Map(toolMap);
    if (access) {
      const name = "searchKnowledgeBase";
      if (tools.has(name)) throw Error("Reserved retrieval tool");
      tools.set(name, {
        name,
        execution: "read-only",
        description: "Find current authorized sources",
        parameters: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
          additionalProperties: false,
        },
        execute: async ({ args }) => {
          if (Object.keys(args).length !== 1 || typeof args.query !== "string")
            throw Error("Invalid search");
          return access.search(args.query);
        },
        resultToMessage: String,
      });
    }
    const session =
      options.syntheticHistory === true && !access
        ? input.session
        : ({
            ...createVoiceSessionRecord(input.session.id),
            scenarioId: input.session.scenarioId,
            status: input.session.status,
            createdAt: input.session.createdAt,
          } as TSession);
    return { access, messages, tools, session };
  }
  const run: VoiceAgent<TContext, TSession, TResult>["run"] = async (input) => {
    const stamp = startVoiceTimer(input.session.id);
    const { access, messages, tools, session } = await prepare(input);
    stamp("agent.history-built", { messages: messages.length });
    const toolResults: VoiceAgentToolResult[] = [];
    const baseSystem =
      typeof options.system === "function"
        ? await options.system({
            context: input.context,
            session,
            turn: input.turn,
          })
        : options.system;
    const system =
      [baseSystem, input.system]
        .filter((value): value is string => Boolean(value?.trim()))
        .join("\n\n") || undefined;
    stamp("agent.system-resolved", { systemChars: system?.length ?? 0 });
    const recordPolicyBlock = async (
      toolCall: VoiceAgentToolCall,
      reason: string,
    ) => {
      const blockedResult: VoiceAgentToolResult = {
        error: reason,
        status: "error",
        toolCallId: toolCall.id,
        toolName: toolCall.name,
      };
      toolResults.push(blockedResult);
      await appendVoiceAgentTrace({
        agentId: options.id,
        event: {
          error: reason,
          policyBlocked: true,
          status: "error",
          toolCallId: toolCall.id,
          toolName: toolCall.name,
        },
        session,
        trace: options.trace,
        turn: input.turn,
        type: "agent.tool",
      });
      await audit?.toolCall({
        actor: {
          id: options.id,
          kind: "agent",
        },
        error: reason,
        metadata: { policyBlocked: true },
        outcome: "error",
        sessionId: input.session.id,
        toolCallId: toolCall.id,
        toolName: toolCall.name,
      });
      messages.push({
        content: reason,
        name: toolCall.name,
        role: "tool",
        toolCallId: toolCall.id,
      });
    };
    let output: VoiceAgentModelOutput<TResult> = {};
    // Sum LLM token usage across every tool round so the session meters the whole
    // turn's conversational cost, not just the final round.
    const ids = new Map<string, string>();
    let turnUsage: VoiceLLMUsage | undefined;

    for (let round = 0; round <= maxToolRounds; round += 1) {
      const modelStartedAt = Date.now();
      stamp(`agent.round${round}.generate-start`);
      try {
        input.signal?.throwIfAborted();
        await access?.check();
        input.signal?.throwIfAborted();
        output = await options.model.generate({
          signal: input.signal,
          agentId: options.id,
          context: input.context,
          messages: access ? structuredClone(messages) : messages,
          onTextDelta: access ? undefined : input.onTextDelta,
          session,
          system,
          tools: [...LIFECYCLE_TOOLS, ...tools.values()].map((tool) => ({
            description: tool.description,
            name: tool.name,
            parameters: tool.parameters,
          })),
          turn: input.turn,
        });
        await access?.check();
        turnUsage = addVoiceUsage(turnUsage, output.usage);
        stamp(`agent.round${round}.generate-done`, {
          ms: Date.now() - modelStartedAt,
          textChars: output.assistantText?.length ?? 0,
          toolCalls: output.toolCalls?.length ?? 0,
        });
        await audit?.providerCall({
          actor: {
            id: options.id,
            kind: "agent",
          },
          elapsedMs: Date.now() - modelStartedAt,
          kind: "llm",
          model: options.auditModel,
          outcome: "success",
          provider: options.auditProvider ?? options.id,
          sessionId: input.session.id,
        });
      } catch (error) {
        stamp(`agent.round${round}.generate-error`, {
          ms: Date.now() - modelStartedAt,
        });
        await audit?.providerCall({
          actor: {
            id: options.id,
            kind: "agent",
          },
          elapsedMs: Date.now() - modelStartedAt,
          error: toErrorMessage(error),
          kind: "llm",
          model: options.auditModel,
          outcome: "error",
          provider: options.auditProvider ?? options.id,
          sessionId: input.session.id,
        });
        throw error;
      }
      await appendVoiceAgentTrace({
        agentId: options.id,
        event: {
          elapsedMs: Date.now() - modelStartedAt,
          messageCount: messages.length,
          round,
          toolCallCount: output.toolCalls?.length ?? 0,
        },
        session,
        trace: options.trace,
        turn: input.turn,
        type: "agent.model",
      });

      input.signal?.throwIfAborted();
      if (output.toolCalls) {
        if (output.toolCalls.length > 128)
          throw Error("Too many voice tool calls");
        output.toolCalls = output.toolCalls.filter((call) => {
          if (call.id === undefined) return true;
          if (typeof call.id !== "string" || !call.id.trim())
            throw Error("Invalid voice tool ID");
          const fingerprint = JSON.stringify([call.name, call.args]);
          const prior = ids.get(call.id);
          if (prior && prior !== fingerprint)
            throw Error("Conflicting voice tool call");
          ids.set(call.id, fingerprint);
          return !prior;
        });
      }
      if (options.toolPolicy && output.toolCalls?.length) {
        const allowedToolCalls: VoiceAgentToolCall[] = [];
        for (const toolCall of output.toolCalls) {
          const decision = await options.toolPolicy({
            api: input.api,
            assistantText: output.assistantText,
            context: input.context,
            messages,
            round,
            session,
            toolCall,
            turn: input.turn,
          });
          if (decision.allowed) {
            allowedToolCalls.push(toolCall);
          } else {
            await recordPolicyBlock(
              toolCall,
              decision.reason ??
                `Voice agent tool policy blocked ${toolCall.name}.`,
            );
          }
        }
        output.toolCalls = allowedToolCalls;
      }

      if (output.assistantText?.trim()) {
        messages.push({
          content: output.assistantText,
          metadata: output.toolCalls?.length
            ? {
                toolCalls: output.toolCalls,
              }
            : undefined,
          role: "assistant",
        });
      } else if (output.toolCalls?.length) {
        messages.push({
          content: "",
          metadata: {
            toolCalls: output.toolCalls,
          },
          role: "assistant",
        });
      }

      // Built-in lifecycle tools set the call outcome and end the turn; only
      // the user's own tools get dispatched + looped back to the model.
      const appToolCalls = partitionAppToolCalls(output, output.toolCalls);

      if (
        appToolCalls.length === 0 ||
        isLifecycleRequested(output) ||
        round === maxToolRounds
      ) {
        break;
      }

      // An app tool flagged endsTurn (e.g. an app-defined end_call whose closing
      // line is already in this response) terminates the turn after dispatch,
      // so the model isn't asked to generate again — which would emit a SECOND
      // closing.
      let endTurnAfterDispatch = false;
      for (const toolCall of appToolCalls) {
        await access?.check();
        const tool = tools.get(toolCall.name);
        if (!tool) {
          const missingResult: VoiceAgentToolResult = {
            error: `Unknown voice agent tool: ${toolCall.name}`,
            status: "error",
            toolCallId: toolCall.id,
            toolName: toolCall.name,
          };
          toolResults.push(missingResult);
          await appendVoiceAgentTrace({
            agentId: options.id,
            event: {
              error: missingResult.error,
              status: "error",
              toolCallId: toolCall.id,
              toolName: toolCall.name,
            },
            session,
            trace: options.trace,
            turn: input.turn,
            type: "agent.tool",
          });
          await audit?.toolCall({
            actor: {
              id: options.id,
              kind: "agent",
            },
            error: missingResult.error,
            outcome: "error",
            sessionId: input.session.id,
            toolCallId: toolCall.id,
            toolName: toolCall.name,
          });
          messages.push({
            content: missingResult.error ?? "",
            name: toolCall.name,
            role: "tool",
            toolCallId: toolCall.id,
          });
          continue;
        }

        const policyDecision = await tool.policy?.({
          api: input.api,
          args: toolCall.args,
          assistantText: output.assistantText,
          context: input.context,
          messages,
          round,
          session,
          toolCall,
          turn: input.turn,
        });
        if (policyDecision && !policyDecision.allowed) {
          const error =
            policyDecision.reason ??
            `Voice agent tool policy blocked ${tool.name}.`;
          await recordPolicyBlock(toolCall, error);
          if (tool.endsTurn) {
            endTurnAfterDispatch = true;
          }
          continue;
        }

        try {
          const toolStartedAt = Date.now();
          const runtimeResult =
            options.toolRuntime &&
            !(access && tool.name === "searchKnowledgeBase")
              ? await options.toolRuntime.execute({
                  api: input.api,
                  args: toolCall.args,
                  context: input.context,
                  session,
                  tool,
                  toolCallId: toolCall.id,
                  signal: input.signal,
                  turn: input.turn,
                })
              : undefined;
          if (runtimeResult?.status === "error") {
            throw new Error(runtimeResult.error);
          }
          const result = runtimeResult
            ? runtimeResult.result
            : await tool.execute({
                signal: input.signal,
                api: input.api,
                args: toolCall.args,
                context: input.context,
                session,
                turn: input.turn,
              });
          const content =
            runtimeResult?.content ??
            tool.resultToMessage?.(result) ??
            formatToolResult(result);
          toolResults.push({
            content,
            metadata: runtimeResult
              ? {
                  attempts: runtimeResult.attempts,
                  elapsedMs: runtimeResult.elapsedMs,
                  idempotencyKey: runtimeResult.idempotencyKey,
                  timedOut: runtimeResult.timedOut,
                }
              : undefined,
            result,
            status: "ok",
            toolCallId: toolCall.id,
            toolName: tool.name,
          });
          await appendVoiceAgentTrace({
            agentId: options.id,
            event: {
              elapsedMs: Date.now() - toolStartedAt,
              runtimeElapsedMs: runtimeResult?.elapsedMs,
              attempts: runtimeResult?.attempts,
              idempotencyKey: runtimeResult?.idempotencyKey,
              status: "ok",
              timedOut: runtimeResult?.timedOut,
              toolCallId: toolCall.id,
              toolName: tool.name,
            },
            session,
            trace: options.trace,
            turn: input.turn,
            type: "agent.tool",
          });
          await audit?.toolCall({
            actor: {
              id: options.id,
              kind: "agent",
            },
            elapsedMs: Date.now() - toolStartedAt,
            metadata: runtimeResult
              ? {
                  attempts: runtimeResult.attempts,
                  idempotencyKey: runtimeResult.idempotencyKey,
                  timedOut: runtimeResult.timedOut,
                }
              : undefined,
            outcome: "success",
            sessionId: input.session.id,
            toolCallId: toolCall.id,
            toolName: tool.name,
          });
          messages.push({
            content,
            name: tool.name,
            role: "tool",
            toolCallId: toolCall.id,
          });
          if (tool.endsTurn) {
            endTurnAfterDispatch = true;
          }
        } catch (error) {
          const errorMessage = "Voice tool failed";
          toolResults.push({
            error: errorMessage,
            status: "error",
            toolCallId: toolCall.id,
            toolName: tool.name,
          });
          await appendVoiceAgentTrace({
            agentId: options.id,
            event: {
              error: errorMessage,
              status: "error",
              toolCallId: toolCall.id,
              toolName: tool.name,
            },
            session,
            trace: options.trace,
            turn: input.turn,
            type: "agent.tool",
          });
          await audit?.toolCall({
            actor: {
              id: options.id,
              kind: "agent",
            },
            error: errorMessage,
            outcome: "error",
            sessionId: input.session.id,
            toolCallId: toolCall.id,
            toolName: tool.name,
          });
          messages.push({
            content: errorMessage,
            name: tool.name,
            role: "tool",
            toolCallId: toolCall.id,
          });
        }
      }

      if (endTurnAfterDispatch) {
        break;
      }
    }

    await appendVoiceAgentTrace({
      agentId: options.id,
      event: {
        complete: output.complete,
        escalated: Boolean(output.escalate),
        handoffTarget: output.handoff?.targetAgentId,
        hasAssistantText: Boolean(output.assistantText?.trim()),
        noAnswer: Boolean(output.noAnswer),
        transferred: Boolean(output.transfer),
        voicemail: Boolean(output.voicemail),
      },
      session,
      trace: options.trace,
      turn: input.turn,
      type: "agent.result",
    });

    await access?.check();
    const citations = extractVoiceRAGCitations(toolResults);

    return {
      agentId: options.id,
      assistantText: output.assistantText,
      ...(citations.length > 0 ? { citations } : {}),
      complete: output.complete,
      escalate: output.escalate,
      handoff: output.handoff,
      messages,
      noAnswer: output.noAnswer,
      result: output.result,
      toolResults,
      transfer: output.transfer,
      ...(turnUsage ? { usage: turnUsage } : {}),
      voicemail: output.voicemail,
    };
  };

  // P3: pure, single-round generation for eager/speculative replies. Produces the
  // text the model WOULD say but executes NOTHING — no tools, no streaming to TTS,
  // no traces, no commit. If the model wants any tool (app OR lifecycle), the
  // speculation is unusable (the real turn must run so tools fire exactly once).
  const runSpeculative: NonNullable<
    VoiceAgent<TContext, TSession, TResult>["runSpeculative"]
  > = async (input) => {
    let output: VoiceAgentModelOutput<TResult>;
    try {
      const { access, messages, tools, session } = await prepare(input);
      const baseSystem =
        typeof options.system === "function"
          ? await options.system({
              context: input.context,
              session,
              turn: input.turn,
            })
          : options.system;
      const system =
        [baseSystem, input.system]
          .filter((value): value is string => Boolean(value?.trim()))
          .join("\n\n") || undefined;
      await access?.check();
      input.signal?.throwIfAborted();
      output = await options.model.generate({
        agentId: options.id,
        context: input.context,
        messages,
        session,
        signal: input.signal,
        system,
        tools: [...LIFECYCLE_TOOLS, ...tools.values()].map((tool) => ({
          description: tool.description,
          name: tool.name,
          parameters: tool.parameters,
        })),
        turn: input.turn,
      });
      await access?.check();
    } catch {
      // Aborted (superseded speculation) or any error → unusable; the real turn
      // generates normally.
      return null;
    }
    if (output.toolCalls?.length) {
      return null;
    }
    const text = output.assistantText?.trim();

    return text ? { text } : null;
  };

  return {
    id: options.id,
    run,
    runSpeculative,
    onTurn: async (input) => run(input),
  };
};
export const createVoiceAgentSquad = <
  TContext = unknown,
  TSession extends VoiceSessionRecord = VoiceSessionRecord,
  TResult = unknown,
>(
  options: VoiceAgentSquadOptions<TContext, TSession, TResult>,
): VoiceAgent<TContext, TSession, TResult> => {
  const agents = new Map(options.agents.map((agent) => [agent.id, agent]));
  const defaultAgent = agents.get(options.defaultAgentId);
  const audit = resolveVoiceAgentAuditLogger(options.audit);
  if (!defaultAgent) {
    throw new Error(
      `createVoiceAgentSquad defaultAgentId not found: ${options.defaultAgentId}`,
    );
  }

  const run: VoiceAgent<TContext, TSession, TResult>["run"] = async (input) => {
    let agentId =
      normalizeText(
        await options.selectAgent?.({
          context: input.context,
          session: input.session,
          turn: input.turn,
        }),
      ) || options.defaultAgentId;
    let agent = agents.get(agentId) ?? defaultAgent;
    const messages = createHistoryMessages(
      { ...input.session, turns: [] },
      input.turn,
    );
    const toolResults: VoiceAgentToolResult[] = [];
    const handoffs: VoiceAgentSquadStateHandoff[] = [];
    const maxHandoffs = Math.max(0, options.maxHandoffsPerTurn ?? 2);
    let result = await agent.run({
      ...input,
      messages,
    });

    toolResults.push(...result.toolResults);

    for (
      let handoffCount = 0;
      result.handoff && handoffCount < maxHandoffs;
      handoffCount += 1
    ) {
      const originalTargetAgentId = result.handoff.targetAgentId;
      const policy = await options.handoffPolicy?.({
        context: input.context,
        fromAgentId: agent.id,
        handoff: result.handoff,
        messages,
        session: input.session,
        targetAgent: agents.get(originalTargetAgentId),
        turn: input.turn,
      });
      const targetAgentId =
        normalizeText(policy?.targetAgentId) || originalTargetAgentId;
      const nextAgent = agents.get(targetAgentId);
      const handoffReason =
        policy?.summary ?? policy?.reason ?? result.handoff.reason;
      const handoffSummary =
        policy?.summary ?? result.handoff.reason ?? policy?.reason;
      const handoffMetadata = {
        ...result.handoff.metadata,
        ...policy?.metadata,
      };
      const metadata =
        Object.keys(handoffMetadata).length > 0 ? handoffMetadata : undefined;

      if (policy?.allow === false) {
        await appendVoiceAgentSquadHandoff({
          agentId: options.id,
          fromAgentId: agent.id,
          handoffs,
          metadata,
          originalTargetAgentId:
            originalTargetAgentId === targetAgentId
              ? undefined
              : originalTargetAgentId,
          reason: handoffReason,
          session: input.session,
          status: "blocked",
          summary: handoffSummary,
          targetAgentId,
          trace: options.trace,
          turn: input.turn,
        });
        await audit?.handoff({
          actor: {
            id: options.id,
            kind: "agent",
          },
          fromAgentId: agent.id,
          metadata,
          outcome: "skipped",
          reason: handoffReason,
          sessionId: input.session.id,
          toAgentId: targetAgentId,
        });

        return {
          ...result,
          escalate: result.escalate ??
            policy.escalate ?? {
              metadata,
              reason: handoffReason ?? `Blocked handoff to ${targetAgentId}`,
            },
          handoff: undefined,
          squad: createVoiceAgentSquadState({
            agentId: agent.id,
            handoffs,
          }),
          toolResults,
        };
      }

      if (!nextAgent) {
        await appendVoiceAgentSquadHandoff({
          agentId: options.id,
          fromAgentId: agent.id,
          handoffs,
          metadata,
          originalTargetAgentId:
            originalTargetAgentId === targetAgentId
              ? undefined
              : originalTargetAgentId,
          reason: handoffReason,
          session: input.session,
          status: "unknown-target",
          summary: handoffSummary,
          targetAgentId,
          trace: options.trace,
          turn: input.turn,
        });
        await audit?.handoff({
          actor: {
            id: options.id,
            kind: "agent",
          },
          fromAgentId: agent.id,
          metadata,
          outcome: "error",
          reason: handoffReason,
          sessionId: input.session.id,
          toAgentId: targetAgentId,
        });

        return {
          ...result,
          escalate: result.escalate ?? {
            metadata,
            reason: `Unknown handoff target: ${targetAgentId}`,
          },
          handoff: undefined,
          squad: createVoiceAgentSquadState({
            agentId: agent.id,
            handoffs,
          }),
          toolResults,
        };
      }

      await options.onHandoff?.({
        context: input.context,
        fromAgentId: agent.id,
        metadata,
        reason: handoffReason,
        session: input.session,
        summary: handoffSummary,
        targetAgentId: nextAgent.id,
        turn: input.turn,
      });
      const handoff = await appendVoiceAgentSquadHandoff({
        agentId: options.id,
        fromAgentId: agent.id,
        handoffs,
        metadata,
        originalTargetAgentId:
          originalTargetAgentId === nextAgent.id
            ? undefined
            : originalTargetAgentId,
        reason: handoffReason,
        session: input.session,
        status: "allowed",
        summary: handoffSummary,
        targetAgentId: nextAgent.id,
        trace: options.trace,
        turn: input.turn,
      });
      await audit?.handoff({
        actor: {
          id: options.id,
          kind: "agent",
        },
        fromAgentId: agent.id,
        metadata,
        outcome: toAuditOutcome("allowed"),
        reason: handoffReason,
        sessionId: input.session.id,
        toAgentId: nextAgent.id,
      });
      const summaryMessage: VoiceAgentMessage = {
        content:
          handoffSummary ?? handoffReason ?? `Handoff to ${nextAgent.id}`,
        metadata,
        name: nextAgent.id,
        role: "system",
      };
      messages.push(summaryMessage);
      const contextPolicy = await options.contextPolicy?.({
        context: input.context,
        fromAgentId: agent.id,
        handoff,
        messages,
        session: input.session,
        summaryMessage,
        targetAgent: nextAgent,
        turn: input.turn,
      });
      if (
        contextPolicy?.metadata &&
        Object.keys(contextPolicy.metadata).length > 0
      ) {
        handoff.metadata = {
          ...handoff.metadata,
          ...contextPolicy.metadata,
        };
        const latest = handoffs.at(-1);
        if (latest === handoff) {
          latest.metadata = handoff.metadata;
        }
      }
      await appendVoiceAgentTrace({
        agentId: options.id,
        event: {
          fromAgentId: handoff.fromAgentId,
          messageCount: messages.length,
          nextMessageCount: contextPolicy?.messages?.length ?? messages.length,
          status: contextPolicy ? "applied" : "default",
          summaryIncluded: (contextPolicy?.messages ?? messages).some(
            (message) => message === summaryMessage,
          ),
          targetAgentId: nextAgent.id,
        },
        session: input.session,
        trace: options.trace,
        turn: input.turn,
        type: "agent.context",
      });
      agent = nextAgent;
      agentId = nextAgent.id;
      result = await agent.run({
        ...input,
        messages: contextPolicy?.messages ?? messages,
        system: contextPolicy?.system ?? input.system,
      });
      toolResults.push(...result.toolResults);
    }

    if (result.handoff) {
      await appendVoiceAgentSquadHandoff({
        agentId: options.id,
        fromAgentId: agent.id,
        handoffs,
        metadata: result.handoff.metadata,
        reason: result.handoff.reason,
        session: input.session,
        status: "max-exceeded",
        summary: result.handoff.reason,
        targetAgentId: result.handoff.targetAgentId,
        trace: options.trace,
        turn: input.turn,
      });
      await audit?.handoff({
        actor: {
          id: options.id,
          kind: "agent",
        },
        fromAgentId: agent.id,
        metadata: result.handoff.metadata,
        outcome: "error",
        reason: result.handoff.reason,
        sessionId: input.session.id,
        toAgentId: result.handoff.targetAgentId,
      });

      return {
        ...result,
        escalate: result.escalate ?? {
          metadata: result.handoff.metadata,
          reason: `Max handoffs exceeded: ${maxHandoffs}`,
        },
        handoff: undefined,
        squad: createVoiceAgentSquadState({
          agentId: agent.id,
          handoffs,
        }),
        toolResults,
      };
    }

    return {
      ...result,
      agentId,
      squad: createVoiceAgentSquadState({
        agentId,
        handoffs,
      }),
      toolResults,
    };
  };

  return {
    id: options.id,
    run,
    onTurn: async (input) => run(input),
  };
};
export const createVoiceAgentTool = <
  TContext = unknown,
  TSession extends VoiceSessionRecord = VoiceSessionRecord,
  TArgs = Record<string, unknown>,
  TToolResult = unknown,
  TRouteResult = unknown,
>(
  tool: VoiceAgentTool<TContext, TSession, TArgs, TToolResult, TRouteResult>,
): VoiceAgentTool<TContext, TSession, TArgs, TToolResult, TRouteResult> =>
  protectVoiceTool(tool);
