import { isRoutingTrace } from "./routingTrace";
import { escapeHtml } from "../internal/html";
import { Elysia } from "elysia";
import {
  buildVoiceTraceReplay,
  filterVoiceTraceEvents,
  type StoredVoiceTraceEvent,
  type VoiceTraceEvaluationOptions,
  type VoiceTraceEventStore,
  type VoiceTraceRedactionConfig,
  type VoiceTraceSummary,
  type VoiceTraceEvaluation,
} from "./trace";

export type VoiceSessionReplayTurn = {
  assistantReplies: string[];
  committedText?: string;
  errors: Array<Record<string, unknown>>;
  id: string;
  modelCalls: Array<Record<string, unknown>>;
  tools: Array<Record<string, unknown>>;
  transcripts: Array<{
    isFinal: boolean;
    text?: string;
  }>;
};

export type VoiceSessionReplay = {
  evaluation: VoiceTraceEvaluation;
  events: StoredVoiceTraceEvent[];
  html: string;
  markdown: string;
  sessionId: string;
  summary: VoiceTraceSummary;
  timeline: Array<{
    at: number;
    offsetMs?: number;
    payload: Record<string, unknown>;
    turnId?: string;
    type: StoredVoiceTraceEvent["type"];
  }>;
  turns: VoiceSessionReplayTurn[];
};

export type VoiceSessionListStatus = "failed" | "healthy";

export type VoiceSessionListItem = {
  endedAt?: number;
  errorCount: number;
  eventCount: number;
  latestOutcome?: string;
  operationsRecordHref?: string;
  providerErrors: Record<string, number>;
  providers: string[];
  replayHref: string;
  sessionId: string;
  startedAt?: number;
  status: VoiceSessionListStatus;
  transcriptCount: number;
  turnCount: number;
};

export type VoiceProviderFallbackRecoverySummary = {
  recovered: number;
  recoveredSessions: number;
  recoveredTurns: number;
  status: "fail" | "pass";
  total: number;
  unresolvedErrors: number;
  unresolvedSessions: number;
};

export type VoiceSessionListOptions = {
  events?: StoredVoiceTraceEvent[];
  limit?: number;
  operationsRecordHref?:
    | false
    | string
    | ((
        session: Omit<
          VoiceSessionListItem,
          "operationsRecordHref" | "replayHref"
        >,
      ) => string);
  provider?: string;
  q?: string;
  replayHref?:
    | false
    | string
    | ((session: Omit<VoiceSessionListItem, "replayHref">) => string);
  status?: VoiceSessionListStatus | "all";
  store?: VoiceTraceEventStore;
};

export type VoiceSessionListHTMLHandlerOptions = VoiceSessionListOptions & {
  headers?: HeadersInit;
  render?: (sessions: VoiceSessionListItem[]) => string | Promise<string>;
};

export type VoiceSessionListRoutesOptions =
  VoiceSessionListHTMLHandlerOptions & {
    htmlPath?: false | string;
    name?: string;
    path?: string;
  };

export type VoiceSessionReplayOptions = {
  evaluation?: VoiceTraceEvaluationOptions;
  events?: StoredVoiceTraceEvent[];
  redact?: VoiceTraceRedactionConfig;
  sessionId: string;
  store?: VoiceTraceEventStore;
  title?: string;
};

export type VoiceSessionReplayHTMLHandlerOptions = Omit<
  VoiceSessionReplayOptions,
  "sessionId"
> & {
  headers?: HeadersInit;
  render?: (replay: VoiceSessionReplay) => string | Promise<string>;
};

export type VoiceSessionReplayRoutesOptions =
  VoiceSessionReplayHTMLHandlerOptions & {
    htmlPath?: false | string;
    name?: string;
    path?: string;
  };

const getString = (value: unknown) =>
  typeof value === "string" ? value : undefined;

const increment = (record: Record<string, number>, key: string) => {
  record[key] = (record[key] ?? 0) + 1;
};

const resolveSessionHref = (
  value:
    | false
    | string
    | ((
        session: Omit<
          VoiceSessionListItem,
          "operationsRecordHref" | "replayHref"
        >,
      ) => string)
    | undefined,
  session: Omit<VoiceSessionListItem, "operationsRecordHref" | "replayHref">,
) => {
  if (value === false) {
    return undefined;
  }
  if (typeof value === "function") {
    return value(session);
  }
  if (typeof value === "string") {
    const encoded = encodeURIComponent(session.sessionId);

    return value.includes(":sessionId")
      ? value.replace(":sessionId", encoded)
      : `${value.replace(/\/$/, "")}/${encoded}`;
  }

  return undefined;
};

const isProviderErrorEvent = (event: StoredVoiceTraceEvent) =>
  isRoutingTrace(event) &&
  (event.payload.providerStatus === "error" ||
    (event.payload.providerStatus === undefined &&
      typeof event.payload.error === "string"));
const isRecoveredProviderFallbackEvent = (event: StoredVoiceTraceEvent) =>
  isRoutingTrace(event) &&
  (event.payload.providerStatus === "fallback" ||
    event.payload.status === "fallback") &&
  (event.payload.recovered === true ||
    (event.type === "provider.decision" && event.payload.recovered !== false));
const turnRecoveryKey = (event: StoredVoiceTraceEvent) =>
  JSON.stringify([event.sessionId, event.turnId ?? null]);

// A fallback can resolve earlier failures of the same route only. A later
// error, a different operation or another call with the same turn ID survives.
const unresolvedFailures = (sorted: StoredVoiceTraceEvent[]) => {
  const failures = new Set<StoredVoiceTraceEvent>();
  const pending = new Map<string, StoredVoiceTraceEvent[]>();
  // Stores break timestamp ties by opaque ID. Use attempt order for
  // simultaneous router events and put legacy fallback markers last.
  const rank = (event: StoredVoiceTraceEvent) => {
    const attempt = event.payload.attempt;
    return typeof attempt === "number" && Number.isSafeInteger(attempt)
      ? attempt
      : 0;
  };
  const ordered = [...sorted].sort(
    (a, b) =>
      (a.at ?? 0) - (b.at ?? 0) ||
      rank(a) - rank(b) ||
      Number(isRecoveredProviderFallbackEvent(a)) -
        Number(isRecoveredProviderFallbackEvent(b)),
  );
  for (const event of ordered) {
    const { kind, operation, selectedProvider, provider } = event.payload;
    const selected = selectedProvider ?? provider;
    const key = JSON.stringify([
      turnRecoveryKey(event),
      Number.isFinite(event.at),
      kind ?? "llm",
      operation ?? null,
      selected,
    ]);
    if (isRecoveredProviderFallbackEvent(event)) {
      if (typeof selected !== "string" || typeof provider !== "string")
        continue;
      const chain = pending.get(key);
      if (!chain) continue;
      const expected = chain.at(-1)?.payload.fallbackProvider;
      if (expected !== undefined && expected !== provider) continue;
      for (const failure of chain) failures.delete(failure);
      pending.delete(key);
    } else if (isProviderErrorEvent(event)) {
      failures.add(event);
      if (typeof provider !== "string" || event.payload.recoverable === false) {
        pending.delete(key);
        continue;
      }
      const chain = pending.get(key);
      if (chain && chain.at(-1)?.payload.fallbackProvider === provider)
        chain.push(event);
      else pending.set(key, [event]);
    } else if (event.payload.providerStatus === "success") pending.delete(key);
  }
  return failures;
};

export const summarizeVoiceProviderFallbackRecovery = (
  events: StoredVoiceTraceEvent[],
): VoiceProviderFallbackRecoverySummary => {
  const sorted = filterVoiceTraceEvents(events);
  const recoveredEvents = sorted.filter(isRecoveredProviderFallbackEvent);
  const recoveredKeys = new Set(
    recoveredEvents.map((event) => turnRecoveryKey(event)),
  );
  const recoveredSessions = new Set(
    recoveredEvents.map((event) => event.sessionId),
  );
  const unresolvedErrorEvents = [...unresolvedFailures(sorted)];
  const unresolvedSessions = new Set(
    unresolvedErrorEvents.map((event) => event.sessionId),
  );

  return {
    recovered: recoveredEvents.length,
    recoveredSessions: recoveredSessions.size,
    recoveredTurns: recoveredKeys.size,
    status: unresolvedErrorEvents.length > 0 ? "fail" : "pass",
    total: recoveredEvents.length + unresolvedErrorEvents.length,
    unresolvedErrors: unresolvedErrorEvents.length,
    unresolvedSessions: unresolvedSessions.size,
  };
};

const buildReplayTurns = (
  events: StoredVoiceTraceEvent[],
): VoiceSessionReplayTurn[] => {
  const turns = new Map<string, VoiceSessionReplayTurn>();
  const getTurn = (turnId: string) => {
    const existing = turns.get(turnId);
    if (existing) {
      return existing;
    }
    const turn: VoiceSessionReplayTurn = {
      assistantReplies: [],
      errors: [],
      id: turnId,
      modelCalls: [],
      tools: [],
      transcripts: [],
    };
    turns.set(turnId, turn);

    return turn;
  };

  for (const event of events) {
    const turnId = event.turnId ?? "session";
    const turn = getTurn(turnId);
    switch (event.type) {
      case "turn.transcript":
        turn.transcripts.push({
          isFinal: event.payload.isFinal === true,
          text: getString(event.payload.text),
        });
        break;
      case "turn.committed":
        turn.committedText = getString(event.payload.text);
        break;
      case "turn.assistant": {
        const text = getString(event.payload.text);
        if (text) {
          turn.assistantReplies.push(text);
        }
        break;
      }
      case "agent.model":
      case "assistant.run":
        turn.modelCalls.push(event.payload);
        break;
      case "agent.tool":
        turn.tools.push(event.payload);
        break;
      case "session.error":
        turn.errors.push(event.payload);
        break;
    }
  }

  return [...turns.values()];
};

export const createVoiceSessionListRoutes = (
  options: VoiceSessionListRoutesOptions = {},
) => {
  const path = options.path ?? "/api/voice-sessions";
  const htmlPath =
    options.htmlPath === undefined ? `${path}/htmx` : options.htmlPath;
  const routes = new Elysia({
    name: options.name ?? "absolutejs-voice-session-list",
  }).get(path, createVoiceSessionsJSONHandler(options));

  if (htmlPath) {
    routes.get(htmlPath, createVoiceSessionsHTMLHandler(options));
  }

  return routes;
};
export const createVoiceSessionReplayHTMLHandler =
  (options: VoiceSessionReplayHTMLHandlerOptions) =>
  async ({ params }: { params: Record<string, string | undefined> }) => {
    const replay = await summarizeVoiceSessionReplay({
      ...options,
      sessionId: params.sessionId ?? "",
    });
    const body = await (options.render?.(replay) ?? replay.html);

    return new Response(body, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        ...options.headers,
      },
    });
  };
export const createVoiceSessionReplayJSONHandler =
  (options: Omit<VoiceSessionReplayOptions, "sessionId">) =>
  async ({ params }: { params: Record<string, string | undefined> }) =>
    summarizeVoiceSessionReplay({
      ...options,
      sessionId: params.sessionId ?? "",
    });
export const createVoiceSessionReplayRoutes = (
  options: VoiceSessionReplayRoutesOptions,
) => {
  const path = options.path ?? "/api/voice-sessions/:sessionId/replay";
  const htmlPath =
    options.htmlPath === undefined ? `${path}/htmx` : options.htmlPath;
  const routes = new Elysia({
    name: options.name ?? "absolutejs-voice-session-replay",
  }).get(path, createVoiceSessionReplayJSONHandler(options));

  if (htmlPath) {
    routes.get(htmlPath, createVoiceSessionReplayHTMLHandler(options));
  }

  return routes;
};
export const createVoiceSessionsHTMLHandler =
  (options: VoiceSessionListHTMLHandlerOptions = {}) =>
  async ({ query }: { query?: Record<string, string | undefined> }) => {
    const sessions = await summarizeVoiceSessions({
      ...options,
      limit:
        typeof query?.limit === "string" ? Number(query.limit) : options.limit,
      provider: query?.provider ?? options.provider,
      q: query?.q ?? options.q,
      status:
        query?.status === "failed" ||
        query?.status === "healthy" ||
        query?.status === "all"
          ? query.status
          : options.status,
    });
    const body = await (options.render?.(sessions) ??
      renderVoiceSessionsHTML(sessions));

    return new Response(body, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        ...options.headers,
      },
    });
  };
export const createVoiceSessionsJSONHandler =
  (options: VoiceSessionListOptions = {}) =>
  async ({ query }: { query?: Record<string, string | undefined> }) =>
    summarizeVoiceSessions({
      ...options,
      limit:
        typeof query?.limit === "string" ? Number(query.limit) : options.limit,
      provider: query?.provider ?? options.provider,
      q: query?.q ?? options.q,
      status:
        query?.status === "failed" ||
        query?.status === "healthy" ||
        query?.status === "all"
          ? query.status
          : options.status,
    });
export const renderVoiceSessionsHTML = (sessions: VoiceSessionListItem[]) =>
  sessions.length === 0
    ? '<p class="voice-sessions-empty">No voice sessions found.</p>'
    : [
        '<div class="voice-sessions-list">',
        ...sessions.map((session) =>
          [
            `<article class="voice-session-card ${escapeHtml(session.status)}">`,
            '<div class="voice-session-card-header">',
            `<strong>${escapeHtml(session.sessionId)}</strong>`,
            `<span>${escapeHtml(session.status)}</span>`,
            "</div>",
            "<dl>",
            `<div><dt>Events</dt><dd>${String(session.eventCount)}</dd></div>`,
            `<div><dt>Turns</dt><dd>${String(session.turnCount)}</dd></div>`,
            `<div><dt>Transcripts</dt><dd>${String(session.transcriptCount)}</dd></div>`,
            `<div><dt>Errors</dt><dd>${String(session.errorCount)}</dd></div>`,
            "</dl>",
            session.latestOutcome
              ? `<p>Outcome: ${escapeHtml(session.latestOutcome)}</p>`
              : "",
            session.providers.length
              ? `<p>Providers: ${session.providers.map(escapeHtml).join(", ")}</p>`
              : "",
            session.replayHref
              ? `<p>${session.operationsRecordHref ? `<a href="${escapeHtml(session.operationsRecordHref)}">Open operations record</a> · ` : ""}<a href="${escapeHtml(session.replayHref)}">Open replay</a></p>`
              : "",
            "</article>",
          ].join(""),
        ),
        "</div>",
      ].join("");
export const summarizeVoiceSessionReplay = async (
  options: VoiceSessionReplayOptions,
): Promise<VoiceSessionReplay> => {
  const sourceEvents =
    options.events ??
    (await options.store?.list({ sessionId: options.sessionId })) ??
    [];
  const events = filterVoiceTraceEvents(sourceEvents, {
    sessionId: options.sessionId,
  });
  const replay = buildVoiceTraceReplay(events, {
    evaluation: options.evaluation,
    redact: options.redact,
    title: options.title ?? `Voice Session ${options.sessionId}`,
  });
  const { startedAt } = replay.summary;

  return {
    evaluation: replay.evaluation,
    events,
    html: replay.html,
    markdown: replay.markdown,
    sessionId: options.sessionId,
    summary: replay.summary,
    timeline: events.map((event) => ({
      at: event.at,
      offsetMs:
        startedAt === undefined ? undefined : Math.max(0, event.at - startedAt),
      payload: event.payload,
      turnId: event.turnId,
      type: event.type,
    })),
    turns: buildReplayTurns(events),
  };
};
export const summarizeVoiceSessions = async (
  options: VoiceSessionListOptions = {},
): Promise<VoiceSessionListItem[]> => {
  const events = options.events ?? (await options.store?.list()) ?? [];
  const grouped = new Map<string, StoredVoiceTraceEvent[]>();

  for (const event of events) {
    grouped.set(event.sessionId, [
      ...(grouped.get(event.sessionId) ?? []),
      event,
    ]);
  }

  const sessions = [...grouped.entries()].map(([sessionId, sessionEvents]) => {
    const sorted = filterVoiceTraceEvents(sessionEvents);
    const { summary } = buildVoiceTraceReplay(sorted, {
      evaluation: {
        requireAssistantReply: false,
        requireCompletedCall: false,
        requireTranscript: false,
        requireTurn: false,
      },
    });
    const providerErrors: Record<string, number> = {};
    const providers = new Set<string>();
    let latestOutcome: string | undefined;
    let errorCount = 0;
    const unresolved = unresolvedFailures(sorted);
    for (const event of sorted) {
      const provider = getString(event.payload.provider);
      if (provider) {
        providers.add(provider);
      }
      if (unresolved.has(event)) {
        errorCount += 1;
        increment(providerErrors, provider ?? "unknown");
      }
      const outcome = getString(event.payload.outcome);
      if (outcome) {
        latestOutcome = outcome;
      }
    }

    const item: Omit<
      VoiceSessionListItem,
      "operationsRecordHref" | "replayHref"
    > = {
      endedAt: summary.endedAt,
      errorCount,
      eventCount: summary.eventCount,
      latestOutcome,
      providerErrors,
      providers: [...providers].sort(),
      sessionId,
      startedAt: summary.startedAt,
      status: errorCount > 0 ? "failed" : "healthy",
      transcriptCount: summary.transcriptCount,
      turnCount: summary.turnCount,
    };
    const replayHref =
      options.replayHref === false
        ? ""
        : typeof options.replayHref === "function"
          ? options.replayHref(item)
          : `${options.replayHref ?? "/api/voice-sessions"}/${encodeURIComponent(sessionId)}/replay/htmx`;

    return {
      ...item,
      operationsRecordHref: resolveSessionHref(
        options.operationsRecordHref,
        item,
      ),
      replayHref,
    };
  });
  const search = options.q?.trim().toLowerCase();

  return sessions
    .filter((session) => {
      if (
        options.status &&
        options.status !== "all" &&
        session.status !== options.status
      ) {
        return false;
      }
      if (options.provider && !session.providers.includes(options.provider)) {
        return false;
      }
      if (!search) {
        return true;
      }

      return [
        session.sessionId,
        session.latestOutcome,
        session.status,
        ...session.providers,
      ].some((value) => value?.toLowerCase().includes(search));
    })
    .sort(
      (left, right) =>
        (right.endedAt ?? right.startedAt ?? 0) -
        (left.endedAt ?? left.startedAt ?? 0),
    )
    .slice(0, options.limit ?? 50);
};
