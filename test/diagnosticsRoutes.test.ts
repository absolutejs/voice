import { expect, test } from "bun:test";
import {
  buildVoiceDiagnosticsMarkdown,
  createVoiceTraceEvent,
  createVoiceMemoryTraceEventStore,
} from "../src";

const createTraceEvents = () => [
  createVoiceTraceEvent({
    at: 100,
    payload: { type: "start" },
    sessionId: "session-trace",
    type: "call.lifecycle",
  }),
  createVoiceTraceEvent({
    at: 120,
    payload: { isFinal: true, text: "order status" },
    sessionId: "session-trace",
    type: "turn.transcript",
  }),
  createVoiceTraceEvent({
    at: 140,
    payload: { text: "order status" },
    sessionId: "session-trace",
    turnId: "turn-1",
    type: "turn.committed",
  }),
  createVoiceTraceEvent({
    at: 160,
    payload: { text: "I can help." },
    sessionId: "session-trace",
    turnId: "turn-1",
    type: "turn.assistant",
  }),
];

test("buildVoiceDiagnosticsMarkdown renders a redacted bug report body", () => {
  const markdown = buildVoiceDiagnosticsMarkdown(createTraceEvents(), {
    title: "Debug Packet",
  });

  expect(markdown).toContain("# Debug Packet");
  expect(markdown).toContain("## Issues");
  expect(markdown).toContain("## Trace");
  expect(markdown).toContain("session-trace");
});
