import { expect, test } from "bun:test";
import {
  buildVoiceIncidentRecoveryOutcomeReport,
  buildVoiceIncidentRecoveryOutcomeReadinessCheck,
  buildVoiceIncidentRecoveryTrendReport,
  buildVoiceIncidentRecoveryTrendSLOReadinessCheck,
  buildVoiceIncidentTimelineReport,
  createVoiceMemoryAuditEventStore,
  createVoiceMemoryTraceEventStore,
  renderVoiceIncidentTimelineMarkdown,
} from "../src";
import type {
  VoiceFailureReplayReport,
  VoiceOperationsRecord,
  VoiceOperationalStatusReport,
} from "../src";

const operationalStatus: VoiceOperationalStatusReport = {
  checkedAt: 2_000,
  checks: [
    {
      detail: "Proof pack is stale.",
      href: "/voice/proof-pack",
      label: "Proof pack freshness",
      status: "warn",
      value: "90s old",
    },
    {
      detail: "Production readiness gate is open.",
      label: "Production readiness",
      status: "pass",
    },
  ],
  links: {},
  status: "warn",
  summary: {
    fail: 0,
    pass: 1,
    total: 2,
    warn: 1,
  },
};

const operationsRecord = {
  checkedAt: 3_000,
  guardrails: {
    decisions: [],
    findings: [],
    status: "pass",
    total: 0,
  },
  handoffs: [],
  outcome: {
    assistantReplies: 0,
    complete: false,
    escalated: false,
    noAnswer: false,
    transferred: false,
    voicemail: false,
  },
  providerDecisions: [],
  providerDecisionSummary: {
    recoveredFallbacks: 0,
    status: "failed",
    total: 0,
    unresolvedFailures: 1,
  },
  providers: [],
  replay: {
    events: [],
    sessionId: "session-1",
    turns: [],
  },
  sessionId: "session-1",
  status: "failed",
  summary: {
    counts: {},
    durationMs: 100,
    firstAt: 1_000,
    lastAt: 1_100,
    sessionId: "session-1",
    total: 0,
  },
  telephonyMedia: {
    events: [],
    inboundFrames: 0,
    outboundFrames: 0,
    status: "pass",
    streams: [],
    total: 0,
  },
  timeline: [],
  tools: [],
  traceEvents: [],
  transcript: [],
} as unknown as VoiceOperationsRecord;

const failureReplay: VoiceFailureReplayReport = {
  incidentMarkdown: "# Incident",
  media: {
    audioBytes: 0,
    clears: 0,
    errors: 0,
    issues: [],
    steps: [],
    total: 0,
  },
  ok: false,
  operationsRecordHref: "/voice-operations/session-1",
  providers: {
    degraded: 0,
    errors: 1,
    fallbacks: 0,
    recoveryStatus: "failed",
    selected: 1,
    steps: [
      {
        at: 4_000,
        error: "timeout",
        provider: "openai",
        userHeard: [],
      },
    ],
    total: 1,
  },
  sessionId: "session-1",
  status: "failed",
  summary: {
    issues: ["openai timed out"],
    userHeard: [],
  },
  turns: [],
};

test("buildVoiceIncidentTimelineReport merges operational status calls and replay", async () => {
  const report = await buildVoiceIncidentTimelineReport({
    failureReplays: [failureReplay],
    links: {
      callDebugger: (sessionId) => `/voice-call-debugger/${sessionId}`,
      operationsRecords: (sessionId) => `/voice-operations/${sessionId}`,
    },
    now: 5_000,
    operationalStatus,
    operationsRecords: [operationsRecord],
  });

  expect(report.status).toBe("fail");
  expect(report.summary).toMatchObject({
    critical: 2,
    total: 3,
    warn: 1,
  });
  expect(report.events.map((event) => event.id)).toEqual([
    "failure-replay:session-1",
    "operations-record:session-1",
    "operational:Proof pack freshness",
  ]);
  expect(report.events[1]?.action?.href).toBe("/voice-call-debugger/session-1");
  expect(report.actions.map((action) => action.id)).toContain("support.bundle");
  expect(report.actions.map((action) => action.id)).toContain("proof.rerun");
});

test("buildVoiceIncidentTimelineReport filters old events and resolved monitor issues", async () => {
  const report = await buildVoiceIncidentTimelineReport({
    monitorIssues: [
      {
        createdAt: 1_000,
        id: "resolved",
        impactedSessions: [],
        label: "Resolved issue",
        lastSeenAt: 1_000,
        monitorId: "latency",
        operationsRecordHrefs: [],
        resolvedAt: 1_500,
        severity: "critical",
        status: "resolved",
      },
      {
        createdAt: 4_500,
        id: "open",
        impactedSessions: ["session-2"],
        label: "Open issue",
        lastSeenAt: 4_500,
        monitorId: "latency",
        operationsRecordHrefs: [],
        severity: "warn",
        status: "open",
      },
    ],
    now: 5_000,
    operationalStatus,
    windowMs: 1_000,
  });

  expect(report.status).toBe("warn");
  expect(report.events).toHaveLength(1);
  expect(report.events[0]?.id).toBe("monitor:open");
});

test("buildVoiceIncidentTimelineReport appends extraEvents into the merged timeline", async () => {
  const report = await buildVoiceIncidentTimelineReport({
    extraEvents: async () => [
      {
        at: 4_900,
        category: "monitor",
        detail: "Jitter spike on demo-session",
        href: "/voice/media-pipeline",
        id: "media-pipeline:quality:media.quality_jitter:0",
        label: "Media quality warning: media.quality_jitter",
        severity: "warn",
        source: "media-pipeline-test",
        value: "media.quality_jitter",
      },
    ],
    now: 5_000,
  });

  expect(report.events).toHaveLength(1);
  expect(report.events[0]?.id).toBe(
    "media-pipeline:quality:media.quality_jitter:0",
  );
  expect(report.events[0]?.source).toBe("media-pipeline-test");
  expect(report.status).toBe("warn");
});

test("buildVoiceIncidentRecoveryOutcomeReadinessCheck gates failed and regressed recovery outcomes", () => {
  const check = buildVoiceIncidentRecoveryOutcomeReadinessCheck({
    checkedAt: 1_000,
    entries: [],
    failed: 1,
    improved: 2,
    regressed: 1,
    total: 4,
    unchanged: 0,
  });
  const warnOnly = buildVoiceIncidentRecoveryOutcomeReadinessCheck(
    {
      checkedAt: 1_000,
      entries: [],
      failed: 0,
      improved: 1,
      regressed: 0,
      total: 3,
      unchanged: 2,
    },
    { maxUnchanged: 1 },
  );

  expect(check).toMatchObject({
    label: "Incident recovery outcomes",
    status: "fail",
    value: "2/4 improved",
  });
  expect(check.actions?.[0]?.href).toBe(
    "/api/voice/incident-timeline/recovery-outcomes",
  );
  expect(warnOnly.status).toBe("warn");
  expect(warnOnly.gateExplanation?.thresholdLabel).toBe(
    "Incident recovery outcome budget",
  );
});

test("buildVoiceIncidentRecoveryTrendSLOReadinessCheck passes for healthy recovery trends", () => {
  const check = buildVoiceIncidentRecoveryTrendSLOReadinessCheck(
    {
      checkedAt: 1_000,
      summary: {
        cycles: 2,
        failed: 0,
        failureRate: 0,
        improved: 3,
        improvementRate: 0.75,
        regressed: 1,
        regressionRate: 0.25,
        total: 4,
        unchanged: 0,
        unchangedRate: 0,
      },
      cycles: [
        {
          checkedAt: 1,
          failed: 0,
          failureRate: 0,
          improved: 1,
          improvementRate: 0.5,
          regressed: 1,
          regressionRate: 0.5,
          total: 2,
          unchanged: 0,
          unchangedRate: 0,
        },
        {
          checkedAt: 2,
          failed: 0,
          failureRate: 0,
          improved: 2,
          improvementRate: 0.5,
          regressed: 0,
          regressionRate: 0,
          total: 2,
          unchanged: 0,
          unchangedRate: 0,
        },
      ],
      status: "pass",
      latest: {
        checkedAt: 2,
        failed: 0,
        failureRate: 0,
        improved: 2,
        improvementRate: 0.5,
        regressed: 0,
        regressionRate: 0,
        total: 2,
        unchanged: 0,
        unchangedRate: 0,
      },
    },
    {
      minActions: 1,
      minCycles: 1,
      minImprovementRate: 0.4,
    },
  );

  expect(check.status).toBe("pass");
  expect(check.label).toBe("Incident recovery trend SLO");
  expect(check.value).toContain("50% improved");
});

test("buildVoiceIncidentRecoveryTrendSLOReadinessCheck warns on insufficient trend data", () => {
  const check = buildVoiceIncidentRecoveryTrendSLOReadinessCheck(
    {
      checkedAt: 1_000,
      summary: {
        cycles: 0,
        failed: 0,
        failureRate: 0,
        improved: 0,
        improvementRate: 0,
        regressed: 0,
        regressionRate: 0,
        total: 0,
        unchanged: 0,
        unchangedRate: 0,
      },
      cycles: [],
      status: "empty",
    },
    {
      warnWhenEmpty: true,
      minCycles: 1,
      minActions: 1,
    },
  );

  expect(check.status).toBe("warn");
  expect(check.gateExplanation).toBeUndefined();
  expect(check.detail).toContain("empty");
});

test("buildVoiceIncidentRecoveryTrendSLOReadinessCheck fails on hard recovery budgets", () => {
  const check = buildVoiceIncidentRecoveryTrendSLOReadinessCheck(
    {
      checkedAt: 1_000,
      summary: {
        cycles: 1,
        failed: 1,
        failureRate: 0.4,
        improved: 1,
        improvementRate: 0.2,
        regressed: 0,
        regressionRate: 0,
        total: 5,
        unchanged: 4,
        unchangedRate: 0.8,
      },
      cycles: [
        {
          checkedAt: 1,
          failed: 1,
          failureRate: 0.4,
          improved: 1,
          improvementRate: 0.2,
          regressed: 0,
          regressionRate: 0,
          total: 5,
          unchanged: 4,
          unchangedRate: 0.8,
        },
      ],
      status: "fail",
      latest: {
        checkedAt: 1,
        failed: 1,
        failureRate: 0.4,
        improved: 1,
        improvementRate: 0.2,
        regressed: 0,
        regressionRate: 0,
        total: 5,
        unchanged: 4,
        unchangedRate: 0.8,
      },
    },
    {
      maxFailureRate: 0.2,
      maxUnchangedRate: 0.5,
      minImprovementRate: 0.3,
    },
  );

  expect(check.status).toBe("fail");
  expect(check.actions?.[0]?.href).toBe(
    "/api/voice/incident-timeline/recovery-trends",
  );
  expect(check.gateExplanation?.observed).toContain("%");
});

test("renderVoiceIncidentTimelineMarkdown renders empty reports", async () => {
  const report = await buildVoiceIncidentTimelineReport({
    now: 5_000,
  });

  expect(renderVoiceIncidentTimelineMarkdown(report)).toContain(
    "No incident timeline events",
  );
});
