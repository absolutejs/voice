import { describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import {} from "../src/core/htmxDashboardRoutes";
import {
  renderVoiceCostDashboardHTMX,
  renderVoiceLiveCallViewerHTMX,
  renderVoiceReplayTimelineHTMX,
  resolveVoiceDashboardRenderers,
} from "../src/client/htmxDashboardRenderers";
import { createLiveCallViewer } from "../src/client/liveCallViewer";
import type { StoredVoiceTraceEvent } from "../src/core/trace";
import type { VoiceCallReviewArtifact } from "../src/testing/review";

const costEvent = (at: number, totalUsd: number): StoredVoiceTraceEvent => ({
  at,
  id: `cost-${at}`,
  payload: {
    llm: {
      cachedInputTokens: 0,
      inputTokens: 100,
      outputTokens: 50,
      usd: totalUsd * 0.6,
    },
    sessionId: "s",
    stt: { audioMs: 30_000, usd: totalUsd * 0.1 },
    telephony: { minutes: 1, usd: totalUsd * 0.1 },
    totalUsd,
    tts: { audioMs: 0, characters: 200, usd: totalUsd * 0.2 },
  },
  sessionId: "s",
  type: "cost.ready",
});

describe("renderVoiceCostDashboardHTMX", () => {
  test("renders an aria-labeled section with the formatted total", () => {
    const html = renderVoiceCostDashboardHTMX({
      report: {
        buckets: [],
        generatedAt: 0,
        grandTotal: {
          bucketKey: "total",
          callCount: 0,
          llmUsd: 0,
          sttUsd: 0,
          telephonyMinutes: 0,
          telephonyUsd: 0,
          totalUsd: 0,
          ttsUsd: 0,
        },
        windowEndMs: 0,
        windowStartMs: 0,
      },
    });
    expect(html).toContain('aria-label="voice-cost-dashboard"');
    expect(html).toContain("grand total");
  });

  test("emits hx-get + hx-trigger when poll attributes are set", () => {
    const html = renderVoiceCostDashboardHTMX({
      attributes: {
        poll: true,
        pollIntervalMs: 5_000,
        refreshUrl: "/voice/htmx/cost-dashboard",
      },
      report: {
        buckets: [],
        generatedAt: 0,
        grandTotal: {
          bucketKey: "total",
          callCount: 0,
          llmUsd: 0,
          sttUsd: 0,
          telephonyMinutes: 0,
          telephonyUsd: 0,
          totalUsd: 0,
          ttsUsd: 0,
        },
        windowEndMs: 0,
        windowStartMs: 0,
      },
    });
    expect(html).toContain('hx-get="/voice/htmx/cost-dashboard"');
    expect(html).toContain('hx-trigger="every 5s"');
    expect(html).toContain('hx-swap="outerHTML"');
  });
});

describe("renderVoiceReplayTimelineHTMX", () => {
  test("escapes user-controlled detail text", () => {
    const html = renderVoiceReplayTimelineHTMX({
      report: {
        duration: 0,
        events: [
          {
            at: 0,
            category: "user",
            detail: "<script>alert(1)</script>",
            label: "stt.final",
          },
        ],
        metadata: { artifactId: "a", title: "T" },
        startedAt: 0,
        summary: { agentTurns: 0, toolCalls: 0, userTurns: 1 },
      },
    });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });
});

describe("renderVoiceLiveCallViewerHTMX", () => {
  test("includes data-agent-state attribute from the view state", () => {
    const viewer = createLiveCallViewer({ sessionId: "abc" });
    viewer.notePartial("hello", 100);
    const html = renderVoiceLiveCallViewerHTMX({ state: viewer.getState() });
    expect(html).toMatch(
      /data-agent-state="(idle|listening|thinking|speaking)"/,
    );
    expect(html).toContain("hello");
  });
});

describe("resolveVoiceDashboardRenderers", () => {
  test("custom renderers override defaults; missing ones fall back", () => {
    const renderers = resolveVoiceDashboardRenderers({
      costDashboard: () => "<custom-cost />",
    });
    expect(renderers.costDashboard({} as never)).toBe("<custom-cost />");
    expect(typeof renderers.replayTimeline).toBe("function");
    expect(typeof renderers.liveCallViewer).toBe("function");
  });
});

describe("createVoiceCostDashboardHTMXRoute (Elysia)", () => {});

describe("createVoiceReplayTimelineHTMXRoute", () => {});

describe("createVoiceLiveCallViewerHTMXRoute", () => {});
