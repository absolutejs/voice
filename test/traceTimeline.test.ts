import { expect, test } from "bun:test";
import {
  createVoiceMemoryTraceEventStore,
  createVoiceTraceEvent,
  summarizeVoiceTraceTimeline,
} from "../src";

const createTimelineEvents = () => [
  createVoiceTraceEvent({
    at: 100,
    payload: { type: "start" },
    sessionId: "session-timeline",
    type: "call.lifecycle",
  }),
  createVoiceTraceEvent({
    at: 130,
    payload: {
      elapsedMs: 30,
      provider: "deepgram",
      providerStatus: "success",
    },
    sessionId: "session-timeline",
    type: "turn.transcript",
  }),
  createVoiceTraceEvent({
    at: 160,
    payload: {
      elapsedMs: 42,
      provider: "openai",
      providerStatus: "fallback",
      selectedProvider: "gemini",
    },
    sessionId: "session-timeline",
    turnId: "turn-1",
    type: "assistant.run",
  }),
  createVoiceTraceEvent({
    at: 200,
    payload: {
      disposition: "completed",
      type: "end",
    },
    sessionId: "session-timeline",
    type: "call.lifecycle",
  }),
];

test("summarizeVoiceTraceTimeline groups sessions with provider latency", () => {
  const report = summarizeVoiceTraceTimeline(createTimelineEvents(), {
    operationsRecordHref: "/voice-operations/:sessionId",
  });

  expect(report).toMatchObject({
    failed: 0,
    total: 1,
  });
  expect(report.sessions[0]).toMatchObject({
    sessionId: "session-timeline",
    operationsRecordHref: "/voice-operations/session-timeline",
    status: "warning",
    summary: {
      callDurationMs: 100,
      eventCount: 4,
    },
  });
  expect(report.sessions[0]?.providers).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        averageElapsedMs: 42,
        fallbackCount: 1,
        provider: "openai",
      }),
      expect.objectContaining({
        averageElapsedMs: 30,
        provider: "deepgram",
        successCount: 1,
      }),
    ]),
  );
  expect(report.sessions[0]?.events[1]).toMatchObject({
    offsetMs: 30,
    provider: "deepgram",
  });
});
