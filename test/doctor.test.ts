import { test, expect } from "bun:test";
import {
  createVoiceTraceEvent,
  createVoiceMemoryTraceEventStore,
  buildVoiceProductionReadinessReport,
  inspectVoiceReadiness,
  listVoiceRoutingEvents,
  summarizeVoiceProviderFallbackRecovery,
  summarizeVoiceSessions,
} from "../src";
import { summarizeVoiceProviderHealthByModality } from "../src/core/providerHealth";
const event = (
  at: number,
  status: string,
  kind: string,
  sessionId = "PRIVATE_MARKER",
  selectedProvider = "main",
) =>
  createVoiceTraceEvent({
    at,
    sessionId,
    turnId: "same",
    type: status === "error" ? "session.error" : "provider.decision",
    payload: {
      providerStatus: status,
      kind,
      selectedProvider,
      provider: status === "fallback" ? "backup" : selectedProvider,
      ...(status === "error"
        ? { fallbackProvider: "backup", error: "PRIVATE_MARKER" }
        : {}),
    },
  });
test("router decisions count once, scoped to the correct modality", async () => {
  const events = [
    event(1, "success", "stt"),
    event(2, "success", "tts"),
    event(3, "success", "llm"),
  ];
  expect(listVoiceRoutingEvents(events)).toHaveLength(3);
  const providers = await summarizeVoiceProviderHealthByModality(events, {});
  expect(providers.map((p) => p.runCount)).toEqual([1, 1, 1]);
});
test("fallback cannot erase a later error, another session, provider or modality", async () => {
  const events = [
    event(1, "error", "stt"),
    event(2, "error", "tts"),
    event(3, "error", "stt", "other"),
    event(4, "error", "stt", "PRIVATE_MARKER", "another"),
    event(5, "fallback", "stt"),
    event(6, "error", "stt"),
  ];
  expect(summarizeVoiceProviderFallbackRecovery(events)).toMatchObject({
    recovered: 1,
    unresolvedErrors: 4,
    unresolvedSessions: 2,
  });
  expect(
    (await summarizeVoiceSessions({ events, status: "all" }))
      .map((s) => s.errorCount)
      .sort(),
  ).toEqual([1, 3]);
});
test("redacted gate preserves observation time, failures and coverage", async () => {
  const store = createVoiceMemoryTraceEventStore();
  await store.append(event(Date.now(), "success", "stt"));
  const report = await buildVoiceProductionReadinessReport({
    store,
    additionalChecks: [
      { label: "PRIVATE_MARKER", status: "fail", detail: "PRIVATE_MARKER" },
    ],
  });
  const result = inspectVoiceReadiness(report);
  expect(result).toMatchObject({
    observedAt: report.checkedAt,
    outcome: "fail",
    providers: 1,
    active: 1,
    media: false,
    routing: false,
  });
  expect(result.failures).toContain("other");
  expect(JSON.stringify(result)).not.toContain("PRIVATE_MARKER");
});

test("old trace data cannot prove recent provider activity", async () => {
  const store = createVoiceMemoryTraceEventStore();
  await store.append(event(Date.now() - 90_000, "success", "stt"));
  const result = inspectVoiceReadiness(
    await buildVoiceProductionReadinessReport({ store }),
  );
  expect(result).toMatchObject({ providers: 1, active: 0 });
});

test("recovery is independent of random trace ID order within one clock tick", async () => {
  for (const [first, second] of [
    ["a", "z"],
    ["z", "a"],
  ] as const) {
    const failure = { ...event(100, "error", "stt"), id: first };
    const fallback = { ...event(100, "fallback", "stt"), id: second };
    for (const events of [
      [failure, fallback],
      [fallback, failure],
    ]) {
      expect(
        summarizeVoiceProviderFallbackRecovery(events).unresolvedErrors,
      ).toBe(0);
      expect(
        (await summarizeVoiceSessions({ events, status: "all" }))[0]
          ?.errorCount,
      ).toBe(0);
    }
    const later = { ...event(101, "error", "stt"), id: "later" };
    expect(
      summarizeVoiceProviderFallbackRecovery([later, failure, fallback])
        .unresolvedErrors,
    ).toBe(1);
  }
});
