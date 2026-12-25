import { expect, test } from "bun:test";
import {
  createVoiceMemoryTraceEventStore,
  createVoiceTraceEvent,
  renderVoiceSessionsHTML,
  summarizeVoiceSessions,
  summarizeVoiceSessionReplay,
} from "../src";

const createReplayEvents = () => [
  createVoiceTraceEvent({
    at: 1_000,
    payload: {
      isFinal: true,
      text: "hello",
    },
    sessionId: "session-replay",
    turnId: "turn-1",
    type: "turn.transcript",
  }),
  createVoiceTraceEvent({
    at: 1_010,
    payload: {
      text: "hello",
    },
    sessionId: "session-replay",
    turnId: "turn-1",
    type: "turn.committed",
  }),
  createVoiceTraceEvent({
    at: 1_020,
    payload: {
      assistantId: "support",
      elapsedMs: 20,
      outcome: "completed",
      variantId: "openai",
    },
    sessionId: "session-replay",
    turnId: "turn-1",
    type: "assistant.run",
  }),
  createVoiceTraceEvent({
    at: 1_030,
    payload: {
      text: "done",
    },
    sessionId: "session-replay",
    turnId: "turn-1",
    type: "turn.assistant",
  }),
  createVoiceTraceEvent({
    at: 1_040,
    payload: {
      error: "OpenAI voice assistant model failed: HTTP 429",
      provider: "openai",
      providerStatus: "error",
    },
    sessionId: "session-replay",
    turnId: "turn-1",
    type: "session.error",
  }),
  createVoiceTraceEvent({
    at: 2_000,
    payload: {
      text: "other session",
    },
    sessionId: "session-other",
    turnId: "turn-1",
    type: "turn.committed",
  }),
  createVoiceTraceEvent({
    at: 2_010,
    payload: {
      provider: "openai",
      providerStatus: "success",
    },
    sessionId: "session-other",
    turnId: "turn-1",
    type: "session.error",
  }),
];

test("summarizeVoiceSessionReplay builds a per-session timeline and turn summary", async () => {
  const replay = await summarizeVoiceSessionReplay({
    events: createReplayEvents(),
    sessionId: "session-replay",
  });

  expect(replay.summary).toMatchObject({
    errorCount: 1,
    sessionId: "session-replay",
    turnCount: 1,
  });
  expect(replay.events).toHaveLength(5);
  expect(replay.timeline[0]).toMatchObject({
    offsetMs: 0,
    type: "turn.transcript",
  });
  expect(replay.turns).toMatchObject([
    {
      assistantReplies: ["done"],
      committedText: "hello",
      errors: [
        {
          provider: "openai",
        },
      ],
      id: "turn-1",
      transcripts: [
        {
          isFinal: true,
          text: "hello",
        },
      ],
    },
  ]);
});

test("summarizeVoiceSessions lists searchable sessions with replay links", async () => {
  const sessions = await summarizeVoiceSessions({
    events: createReplayEvents(),
    operationsRecordHref: "/voice-operations/:sessionId",
    q: "replay",
  });

  expect(sessions).toMatchObject([
    {
      errorCount: 1,
      eventCount: 5,
      providerErrors: {
        openai: 1,
      },
      operationsRecordHref: "/voice-operations/session-replay",
      providers: ["openai"],
      replayHref: "/api/voice-sessions/session-replay/replay/htmx",
      sessionId: "session-replay",
      status: "failed",
      turnCount: 1,
    },
  ]);
  expect(
    await summarizeVoiceSessions({
      events: createReplayEvents(),
      provider: "openai",
      status: "failed",
    }),
  ).toHaveLength(1);
  expect(
    await summarizeVoiceSessions({
      events: createReplayEvents(),
      q: "session-other",
    }),
  ).toMatchObject([
    {
      errorCount: 0,
      sessionId: "session-other",
      status: "healthy",
    },
  ]);
});

test("summarizeVoiceSessions treats recovered provider fallback as healthy", async () => {
  const events = [
    createVoiceTraceEvent({
      at: 1_000,
      payload: {
        error: "OpenAI voice assistant model failed: HTTP 400",
        provider: "openai",
        providerStatus: "error",
      },
      sessionId: "session-recovered-fallback",
      turnId: "turn-1",
      type: "session.error",
    }),
    createVoiceTraceEvent({
      at: 1_050,
      payload: {
        fallbackProvider: "anthropic",
        provider: "anthropic",
        providerStatus: "fallback",
        recovered: true,
        selectedProvider: "openai",
        status: "fallback",
      },
      sessionId: "session-recovered-fallback",
      turnId: "turn-1",
      type: "session.error",
    }),
    createVoiceTraceEvent({
      at: 1_100,
      payload: {
        text: "fallback answer",
      },
      sessionId: "session-recovered-fallback",
      turnId: "turn-1",
      type: "turn.assistant",
    }),
  ];
  const sessions = await summarizeVoiceSessions({ events });

  expect(sessions).toMatchObject([
    {
      errorCount: 0,
      providerErrors: {},
      providers: ["anthropic", "openai"],
      sessionId: "session-recovered-fallback",
      status: "healthy",
    },
  ]);
});

test("renderVoiceSessionsHTML renders replay links", async () => {
  const sessions = await summarizeVoiceSessions({
    events: createReplayEvents(),
    operationsRecordHref: "/voice-operations/:sessionId",
  });

  expect(renderVoiceSessionsHTML(sessions)).toContain("Open replay");
  expect(renderVoiceSessionsHTML(sessions)).toContain("Open operations record");
});
