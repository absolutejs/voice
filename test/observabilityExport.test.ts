import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertVoiceObservabilityExportDeliveryEvidence,
  assertVoiceObservabilityExportRecord,
  assertVoiceObservabilityExportReplayEvidence,
  assertVoiceObservabilityExportSchema,
  buildVoiceIncidentBundle,
  buildVoiceObservabilityExport,
  buildVoiceObservabilityArtifactIndex,
  buildVoiceObservabilityExportDeliveryHistory,
  buildVoiceObservabilityExportReplayReport,
  createVoiceAuditEvent,
  createVoiceAuditSinkDeliveryRecord,
  createVoiceFileObservabilityExportDeliveryReceiptStore,
  createVoiceMemoryAuditEventStore,
  createVoiceMemoryObservabilityExportDeliveryReceiptStore,
  createVoiceMemoryTraceEventStore,
  createVoiceTraceEvent,
  createVoiceTraceSinkDeliveryRecord,
  evaluateVoiceObservabilityExportDeliveryEvidence,
  evaluateVoiceObservabilityExportReplayEvidence,
  replayVoiceObservabilityExport,
  renderVoiceObservabilityExportReplayHTML,
  renderVoiceObservabilityExportMarkdown,
  validateVoiceObservabilityExportRecord,
  voiceObservabilityExportSchemaId,
  voiceObservabilityExportSchemaVersion,
} from "../src";
import type {
  VoiceCallDebuggerReport,
  VoicePostgresClient,
  VoiceSessionSnapshot,
} from "../src";

const createFakeObservabilityS3Client = () => {
  const objects = new Map<
    string,
    { data: string | Uint8Array; type?: string }
  >();

  return {
    file: (key: string) => ({
      text: async () => {
        const object = objects.get(key);
        if (object === undefined) {
          throw new Error(`Missing fake S3 object: ${key}`);
        }
        return typeof object.data === "string"
          ? object.data
          : new TextDecoder().decode(object.data);
      },
      write: async (data: string | Uint8Array, options?: BlobPropertyBag) => {
        objects.set(key, { data, type: options?.type });
        return typeof data === "string" ? data.length : data.byteLength;
      },
    }),
    objects,
  };
};

const createFakeObservabilityPostgresClient = (): VoicePostgresClient & {
  rows: Map<string, Record<string, unknown>>;
} => {
  const rows = new Map<string, Record<string, unknown>>();

  return {
    rows,
    unsafe: async (query, parameters = []) => {
      const normalized = query.replace(/\s+/g, " ").trim().toUpperCase();
      if (normalized.startsWith("SELECT 1 FROM PG_NAMESPACE")) return [];
      if (
        normalized.startsWith("CREATE SCHEMA IF NOT EXISTS") ||
        normalized.startsWith("CREATE TABLE IF NOT EXISTS")
      ) {
        return [];
      }
      if (normalized.startsWith("INSERT INTO")) {
        const payload = JSON.parse(String(parameters[7]));
        rows.set(String(parameters[0]), {
          artifactCount: Number(parameters[4]),
          artifactIndex: JSON.parse(String(parameters[6])),
          checkedAt: Number(parameters[1]),
          exportStatus: String(parameters[3]),
          manifest: JSON.parse(String(parameters[5])),
          payload,
          runId: String(parameters[0]),
          schema: payload.schema,
          status: String(parameters[2]),
        });
        return [];
      }
      throw new Error(`Unsupported fake postgres query: ${query}`);
    },
  };
};

const readObservabilityExportFixture = async (file: string) =>
  JSON.parse(
    await Bun.file(
      join("test", "fixtures", "observability-export", "v1.0.0", file),
    ).text(),
  ) as Record<string, unknown>;

test("observability export v1.0.0 fixture stays stable for customer ingestion", async () => {
  const originalNow = Date.now;
  Date.now = () => 1_710_000_000_000;
  try {
    const report = await buildVoiceObservabilityExport({
      artifacts: [
        {
          bytes: 325_396,
          contentType: "image/png",
          href: "/voice/provider-slos",
          id: "provider-slo-screenshot",
          kind: "screenshot",
          label: "Provider SLO screenshot",
          status: "pass",
        },
      ],
      events: [
        {
          at: 1_709_999_999_000,
          id: "trace-session-1-start",
          payload: { type: "start" },
          sessionId: "session-1",
          traceId: "trace-1",
          type: "call.lifecycle",
        },
        {
          at: 1_709_999_999_500,
          id: "trace-session-1-model",
          payload: {
            elapsedMs: 320,
            kind: "llm",
            provider: "openai",
            providerStatus: "success",
          },
          sessionId: "session-1",
          traceId: "trace-1",
          type: "agent.model",
        },
      ],
    });
    const artifactIndex = buildVoiceObservabilityArtifactIndex(report);

    expect(report).toEqual(
      await readObservabilityExportFixture("manifest.json"),
    );
    expect(artifactIndex).toEqual(
      await readObservabilityExportFixture("artifact-index.json"),
    );
    expect(report.schema).toEqual({
      id: voiceObservabilityExportSchemaId,
      version: voiceObservabilityExportSchemaVersion,
    });
  } finally {
    Date.now = originalNow;
  }
});

test("observability export includes session snapshot and call debugger artifacts", async () => {
  const sessionSnapshot: VoiceSessionSnapshot = {
    artifacts: [],
    capturedAt: 1_710_000_000_000,
    media: [],
    proofAssertions: [],
    proofSummary: {
      failed: 0,
      failures: [],
      ok: true,
      passed: 0,
      total: 0,
    },
    providerRoutingEvents: [],
    quality: [],
    schema: "absolute.voice.session.snapshot.v1",
    sessionId: "session-debug-export",
    status: "warn",
    telephonyOutcomes: [],
  };
  const callDebuggerReport = {
    checkedAt: 1_710_000_000_100,
    sessionId: "session-debug-export",
    status: "warning",
  } as VoiceCallDebuggerReport;
  const report = await buildVoiceObservabilityExport({
    callDebuggerReports: [callDebuggerReport],
    links: {
      callDebugger: (sessionId) => `/voice-call-debugger/${sessionId}`,
      sessionSnapshot: (sessionId) =>
        `/api/voice/session-snapshot/${sessionId}`,
    },
    sessionSnapshots: [sessionSnapshot],
  });
  const artifactIndex = buildVoiceObservabilityArtifactIndex(report);

  expect(report.status).toBe("pass");
  expect(report.sessionIds).toEqual(["session-debug-export"]);
  expect(report.artifacts).toEqual([
    expect.objectContaining({
      href: "/api/voice/session-snapshot/session-debug-export",
      id: "session-snapshot:session-debug-export",
      kind: "session-snapshot",
      metadata: {
        snapshotStatus: "warn",
      },
      status: "pass",
    }),
    expect.objectContaining({
      href: "/voice-call-debugger/session-debug-export",
      id: "call-debugger:session-debug-export",
      kind: "call-debugger",
      metadata: expect.objectContaining({
        callDebuggerStatus: "warning",
      }),
      status: "pass",
    }),
  ]);
  expect(artifactIndex.artifacts.map((artifact) => artifact.kind)).toEqual([
    "session-snapshot",
    "call-debugger",
  ]);
  expect(artifactIndex.summary).toMatchObject({
    total: 2,
    warn: 0,
  });
  expect(artifactIndex.artifacts).toEqual([
    expect.objectContaining({
      metadata: {
        snapshotStatus: "warn",
      },
      status: "pass",
    }),
    expect.objectContaining({
      metadata: expect.objectContaining({
        callDebuggerStatus: "warning",
      }),
      status: "pass",
    }),
  ]);
});

test("observability export resolves latest support artifacts lazily", async () => {
  const sessionSnapshot: VoiceSessionSnapshot = {
    artifacts: [],
    capturedAt: 1_710_000_000_000,
    media: [],
    proofAssertions: [],
    proofSummary: {
      failed: 0,
      failures: [],
      ok: true,
      passed: 0,
      total: 0,
    },
    providerRoutingEvents: [],
    quality: [],
    schema: "absolute.voice.session.snapshot.v1",
    sessionId: "session-lazy-export",
    status: "pass",
    telephonyOutcomes: [],
  };
  const callDebuggerReport = {
    checkedAt: 1_710_000_000_100,
    sessionId: "session-lazy-export",
    status: "pass",
  } as VoiceCallDebuggerReport;
  const report = await buildVoiceObservabilityExport({
    callDebuggerReports: async () => [callDebuggerReport],
    links: {
      callDebugger: (sessionId) => `/voice-call-debugger/${sessionId}`,
      sessionSnapshot: (sessionId) =>
        `/api/voice/session-snapshot/${sessionId}`,
    },
    sessionSnapshots: async () => [sessionSnapshot],
  });
  const artifactIndex = buildVoiceObservabilityArtifactIndex(report);

  expect(report.sessionIds).toEqual(["session-lazy-export"]);
  expect(artifactIndex.artifacts.map((artifact) => artifact.kind)).toEqual([
    "session-snapshot",
    "call-debugger",
  ]);
  expect(artifactIndex.summary).toMatchObject({
    failed: 0,
    total: 2,
    warn: 0,
  });
});

test("validateVoiceObservabilityExportRecord validates customer-ingested export records", async () => {
  const manifest = await readObservabilityExportFixture("manifest.json");
  const artifactIndex = await readObservabilityExportFixture(
    "artifact-index.json",
  );
  const databaseRecord = {
    artifactCount: 1,
    artifactIndex,
    checkedAt: 1_710_000_000_000,
    exportStatus: "pass",
    manifest,
    runId: "run-1",
    schema: manifest.schema,
    status: "pass",
  };
  const deliveryReceipt = {
    checkedAt: 1_710_000_000_000,
    destinations: [
      {
        artifactCount: 1,
        deliveredAt: 1_710_000_000_000,
        destinationId: "warehouse",
        destinationKind: "postgres",
        label: "Warehouse",
        manifestBytes: 1024,
        schema: manifest.schema,
        status: "delivered",
        target: "postgres://public/voice_observability_exports",
      },
    ],
    exportStatus: "pass",
    id: "observability-export:run-1",
    runId: "run-1",
    status: "pass",
    summary: {
      delivered: 1,
      failed: 0,
      total: 1,
    },
  };

  expect(validateVoiceObservabilityExportRecord(manifest)).toMatchObject({
    kind: "manifest",
    ok: true,
    schema: {
      id: voiceObservabilityExportSchemaId,
      version: voiceObservabilityExportSchemaVersion,
    },
  });
  expect(validateVoiceObservabilityExportRecord(artifactIndex)).toMatchObject({
    kind: "artifact-index",
    ok: true,
  });
  expect(
    validateVoiceObservabilityExportRecord(databaseRecord, {
      kind: "database-record",
    }),
  ).toMatchObject({
    kind: "database-record",
    ok: true,
  });
  expect(validateVoiceObservabilityExportRecord(deliveryReceipt)).toMatchObject(
    {
      kind: "delivery-receipt",
      ok: true,
    },
  );
  expect(
    validateVoiceObservabilityExportRecord({
      ...manifest,
      schema: { id: voiceObservabilityExportSchemaId, version: "0.9.0" },
    }),
  ).toMatchObject({
    issues: [
      expect.objectContaining({
        code: "voice.observability.export.unsupported_schema",
        path: "$.schema",
      }),
    ],
    ok: false,
  });
  expect(() =>
    assertVoiceObservabilityExportRecord({
      ...artifactIndex,
      artifacts: undefined,
    }),
  ).toThrow("Invalid voice observability export record");
});

test("buildVoiceObservabilityExportReplayReport reports replay health from ingested records", async () => {
  const manifest = await readObservabilityExportFixture("manifest.json");
  const artifactIndex = await readObservabilityExportFixture(
    "artifact-index.json",
  );

  expect(
    buildVoiceObservabilityExportReplayReport({
      artifactIndex,
      manifest,
    }),
  ).toMatchObject({
    status: "pass",
    summary: {
      artifacts: 1,
      failedArtifacts: 0,
      validationIssues: 0,
    },
  });

  expect(
    buildVoiceObservabilityExportReplayReport({
      artifactIndex: {
        ...artifactIndex,
        artifacts: [
          {
            id: "provider-slo-screenshot",
            kind: "screenshot",
            label: "Provider SLO screenshot",
            status: "fail",
          },
        ],
      },
      manifest: {
        ...manifest,
        schema: { id: voiceObservabilityExportSchemaId, version: "0.9.0" },
        status: "fail",
      },
    }),
  ).toMatchObject({
    issues: expect.arrayContaining([
      expect.objectContaining({
        code: "voice.observability.export_replay.validation_failed",
      }),
      expect.objectContaining({
        code: "voice.observability.export_replay.export_failed",
      }),
      expect.objectContaining({
        code: "voice.observability.export_replay.artifact_failed",
      }),
    ]),
    status: "fail",
  });
});

test("evaluateVoiceObservabilityExportDeliveryEvidence verifies fresh successful delivery history", () => {
  const checkedAt = 1_000_000;
  const history = buildVoiceObservabilityExportDeliveryHistory({
    list: () => [
      {
        checkedAt,
        destinations: [
          {
            artifactCount: 2,
            deliveredAt: checkedAt,
            destinationId: "file-archive",
            destinationKind: "file",
            label: "File archive",
            manifestBytes: 1024,
            schema: {
              id: voiceObservabilityExportSchemaId,
              version: voiceObservabilityExportSchemaVersion,
            },
            status: "delivered",
            target: ".voice-runtime/export",
          },
        ],
        exportStatus: "pass",
        id: "observability-export:run-1",
        runId: "run-1",
        status: "pass",
        summary: {
          delivered: 1,
          failed: 0,
          total: 1,
        },
      },
      {
        checkedAt: checkedAt - 120_000,
        destinations: [
          {
            artifactCount: 2,
            deliveredAt: checkedAt - 120_000,
            destinationId: "file-archive",
            destinationKind: "file",
            label: "File archive",
            manifestBytes: 1024,
            schema: {
              id: voiceObservabilityExportSchemaId,
              version: voiceObservabilityExportSchemaVersion,
            },
            status: "delivered",
            target: ".voice-runtime/export",
          },
        ],
        exportStatus: "fail",
        id: "observability-export:stale-failed",
        runId: "stale-failed",
        status: "fail",
        summary: {
          delivered: 1,
          failed: 0,
          total: 1,
        },
      },
    ],
    get: () => undefined,
    remove: () => undefined,
    set: () => undefined,
  });

  return expect(history).resolves.toMatchObject({
    status: "fail",
  });
});

test("observability export delivery assertion catches failed stale receipts and freshness gaps", async () => {
  const now = 1_000_000;
  const history = await buildVoiceObservabilityExportDeliveryHistory({
    list: () => [
      {
        checkedAt: now - 2_000,
        destinations: [
          {
            artifactCount: 1,
            deliveredAt: now - 2_000,
            destinationId: "file-archive",
            destinationKind: "file",
            label: "File archive",
            manifestBytes: 256,
            schema: {
              id: voiceObservabilityExportSchemaId,
              version: voiceObservabilityExportSchemaVersion,
            },
            status: "delivered",
            target: ".voice-runtime/export",
          },
        ],
        exportStatus: "pass",
        id: "observability-export:run-1",
        runId: "run-1",
        status: "pass",
        summary: {
          delivered: 1,
          failed: 0,
          total: 1,
        },
      },
    ],
    get: () => undefined,
    remove: () => undefined,
    set: () => undefined,
  });

  expect(
    evaluateVoiceObservabilityExportDeliveryEvidence(history, {
      maxLatestSuccessAgeMs: 5_000,
      now,
      requiredDestinationKinds: ["file"],
    }),
  ).toMatchObject({
    failedExportReceipts: 0,
    failedReceipts: 0,
    latestSuccessAgeMs: 2_000,
    ok: true,
  });
  expect(
    assertVoiceObservabilityExportDeliveryEvidence(history, {
      maxLatestSuccessAgeMs: 5_000,
      now,
    }).ok,
  ).toBe(true);

  const failed = await buildVoiceObservabilityExportDeliveryHistory({
    list: () => [
      ...history.receipts,
      {
        checkedAt: now,
        destinations: [
          {
            artifactCount: 1,
            deliveredAt: now,
            destinationId: "file-archive",
            destinationKind: "file",
            label: "File archive",
            manifestBytes: 256,
            schema: {
              id: voiceObservabilityExportSchemaId,
              version: voiceObservabilityExportSchemaVersion,
            },
            status: "delivered",
            target: ".voice-runtime/export",
          },
        ],
        exportStatus: "fail",
        id: "observability-export:failed",
        runId: "failed",
        status: "fail",
        summary: {
          delivered: 1,
          failed: 0,
          total: 1,
        },
      },
    ],
    get: () => undefined,
    remove: () => undefined,
    set: () => undefined,
  });
  const report = evaluateVoiceObservabilityExportDeliveryEvidence(failed, {
    maxLatestSuccessAgeMs: 1_000,
    now,
    requiredDestinationKinds: ["sqlite"],
  });

  expect(report).toMatchObject({
    failedExportReceipts: 1,
    failedReceipts: 1,
    ok: false,
  });
  expect(report.issues).toEqual(
    expect.arrayContaining([
      expect.stringContaining("failed observability export delivery receipt"),
      expect.stringContaining("failed observability export receipt manifest"),
      expect.stringContaining(
        "latest successful observability export delivery age",
      ),
      expect.stringContaining("destination kind: sqlite"),
    ]),
  );
  expect(() =>
    assertVoiceObservabilityExportDeliveryEvidence(failed, { now }),
  ).toThrow("Voice observability export delivery assertion failed");
});

test("observability export replay assertion catches failed artifacts and missing records", async () => {
  const manifest = await readObservabilityExportFixture("manifest.json");
  const artifactIndex = await readObservabilityExportFixture(
    "artifact-index.json",
  );
  const replay = buildVoiceObservabilityExportReplayReport({
    artifactIndex,
    manifest,
  });

  expect(
    evaluateVoiceObservabilityExportReplayEvidence(replay, {
      minArtifacts: 1,
      requiredRecordKinds: ["artifact-index", "manifest"],
    }),
  ).toMatchObject({
    ok: true,
    recordKinds: ["artifact-index", "manifest"],
    status: "pass",
  });
  expect(assertVoiceObservabilityExportReplayEvidence(replay).ok).toBe(true);

  const failed = buildVoiceObservabilityExportReplayReport({
    artifactIndex: {
      ...artifactIndex,
      artifacts: [
        {
          id: "latest-proof-trends",
          kind: "proof-pack",
          label: "Latest proof trends",
          status: "fail",
        },
      ],
    },
    manifest: {
      ...manifest,
      artifacts: [
        {
          id: "latest-proof-trends",
          kind: "proof-pack",
          label: "Latest proof trends",
          status: "fail",
        },
      ],
      status: "fail",
    },
  });
  const report = evaluateVoiceObservabilityExportReplayEvidence(failed, {
    requiredRecordKinds: ["delivery-receipt"],
  });

  expect(report).toMatchObject({
    failedArtifacts: 2,
    ok: false,
    replayIssues: 3,
    status: "fail",
  });
  expect(report.issues).toEqual(
    expect.arrayContaining([
      expect.stringContaining("replay status pass"),
      expect.stringContaining("replay issue"),
      expect.stringContaining("failed observability export artifact"),
      expect.stringContaining("record kind: delivery-receipt"),
    ]),
  );
  expect(() => assertVoiceObservabilityExportReplayEvidence(failed)).toThrow(
    "Voice observability export replay assertion failed",
  );
});

test("renderVoiceObservabilityExportReplayHTML makes replay proof readable", async () => {
  const manifest = await readObservabilityExportFixture("manifest.json");
  const artifactIndex = await readObservabilityExportFixture(
    "artifact-index.json",
  );
  const replay = buildVoiceObservabilityExportReplayReport({
    artifactIndex,
    manifest,
  });
  const html = renderVoiceObservabilityExportReplayHTML(replay);

  expect(html).toContain("Voice Observability Export Replay");
  expect(html).toContain("Customer-owned observability proof");
  expect(html).toContain("Artifacts");
  expect(html).toContain("Status: pass");
  expect(html).toContain("not present");
});

test("buildVoiceObservabilityExport creates customer-owned evidence manifest", async () => {
  const trace = createVoiceMemoryTraceEventStore();
  const audit = createVoiceMemoryAuditEventStore();
  const started = await trace.append(
    createVoiceTraceEvent({
      at: 1_000,
      payload: { type: "start" },
      sessionId: "session-1",
      traceId: "trace-1",
      type: "call.lifecycle",
    }),
  );
  const model = await trace.append(
    createVoiceTraceEvent({
      at: 1_100,
      payload: {
        elapsedMs: 320,
        kind: "llm",
        provider: "openai",
        providerStatus: "success",
      },
      sessionId: "session-1",
      traceId: "trace-1",
      type: "agent.model",
    }),
  );
  await trace.append(
    createVoiceTraceEvent({
      at: 1_200,
      payload: { text: "Need help with billing." },
      sessionId: "session-1",
      traceId: "trace-1",
      type: "turn.transcript",
    }),
  );
  await trace.append(
    createVoiceTraceEvent({
      at: 1_300,
      payload: { text: "Need help with billing." },
      sessionId: "session-1",
      traceId: "trace-1",
      turnId: "turn-1",
      type: "turn.committed",
    }),
  );
  await trace.append(
    createVoiceTraceEvent({
      at: 1_400,
      payload: { text: "I can help route that." },
      sessionId: "session-1",
      traceId: "trace-1",
      turnId: "turn-1",
      type: "turn.assistant",
    }),
  );
  await trace.append(
    createVoiceTraceEvent({
      at: 1_500,
      payload: { type: "end" },
      sessionId: "session-1",
      traceId: "trace-1",
      type: "call.lifecycle",
    }),
  );
  const auditEvent = await audit.append(
    createVoiceAuditEvent({
      action: "provider.call",
      at: 1_125,
      outcome: "success",
      payload: {
        kind: "llm",
        provider: "openai",
      },
      sessionId: "session-1",
      traceId: "trace-1",
      type: "provider.call",
    }),
  );

  const report = await buildVoiceObservabilityExport({
    artifacts: [
      {
        bytes: 325_396,
        href: "/voice/provider-slos",
        id: "provider-slo-screenshot",
        kind: "screenshot",
        label: "Provider SLO screenshot",
        status: "pass",
      },
    ],
    audit,
    auditDeliveries: [
      createVoiceAuditSinkDeliveryRecord({
        deliveredAt: 1_300,
        deliveryStatus: "delivered",
        events: [auditEvent],
        id: "audit-delivery-1",
      }),
    ],
    links: {
      operationsRecord: (sessionId) => `/voice-operations/${sessionId}`,
    },
    includeOperationsRecords: true,
    store: trace,
    traceDeliveries: [
      createVoiceTraceSinkDeliveryRecord({
        deliveredAt: 1_600,
        deliveryStatus: "delivered",
        events: [started, model],
        id: "trace-delivery-1",
      }),
    ],
  });

  expect(report.status).toBe("pass");
  expect(report.schema).toEqual({
    id: voiceObservabilityExportSchemaId,
    version: voiceObservabilityExportSchemaVersion,
  });
  expect(() => assertVoiceObservabilityExportSchema(report)).not.toThrow();
  expect(() =>
    assertVoiceObservabilityExportSchema({
      schema: { id: voiceObservabilityExportSchemaId, version: "0.0.0" },
    }),
  ).toThrow("Unsupported voice observability export schema");
  expect(report.sessionIds).toEqual(["session-1"]);
  expect(report.operationsRecords).toHaveLength(1);
  expect(report.artifacts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        href: "/voice-operations/session-1",
        kind: "operations-record",
        sessionId: "session-1",
      }),
      expect.objectContaining({
        id: "provider-slo-screenshot",
        kind: "screenshot",
      }),
    ]),
  );
  expect(report.envelopes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        eventId: model.id,
        operationsRecordHref: "/voice-operations/session-1",
        provider: "openai",
        providerKind: "llm",
      }),
      expect.objectContaining({
        eventId: auditEvent.id,
        kind: "audit",
        provider: "openai",
      }),
    ]),
  );
  expect(renderVoiceObservabilityExportMarkdown(report)).toContain(
    "Provider SLO screenshot",
  );
});

test("buildVoiceObservabilityExport indexes incident bundles and recovery outcomes", async () => {
  const bundle = await buildVoiceIncidentBundle({
    events: [
      createVoiceTraceEvent({
        at: 1_000,
        payload: { error: "provider unavailable" },
        sessionId: "session-incident",
        type: "session.error",
      }),
    ],
    recoveryOutcomes: {
      checkedAt: 1_500,
      entries: [
        {
          actionId: "delivery.retry",
          afterStatus: "warn",
          at: 1_450,
          beforeStatus: "fail",
          eventId: "audit-recovery-1",
          outcome: "improved",
        },
        {
          actionId: "support.bundle",
          afterStatus: "fail",
          at: 1_475,
          beforeStatus: "warn",
          eventId: "audit-recovery-2",
          outcome: "regressed",
        },
      ],
      failed: 0,
      improved: 1,
      regressed: 1,
      total: 2,
      unchanged: 0,
    },
    sessionId: "session-incident",
  });
  const report = await buildVoiceObservabilityExport({
    incidentBundles: [bundle],
    incidentRecoveryOutcomeReports: [bundle.recoveryOutcomes!],
  });
  const artifactIndex = buildVoiceObservabilityArtifactIndex(report);

  expect(report.status).toBe("fail");
  expect(report.sessionIds).toEqual(["session-incident"]);
  expect(report.artifacts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: "incident-bundle:session-incident",
        kind: "incident",
        sessionId: "session-incident",
        status: "fail",
      }),
      expect.objectContaining({
        kind: "incident-recovery-outcomes",
        metadata: expect.objectContaining({
          improved: 1,
          regressed: 1,
          total: 2,
        }),
        status: "fail",
      }),
    ]),
  );
  expect(artifactIndex.artifacts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "incident-recovery-outcomes",
        metadata: expect.objectContaining({
          regressed: 1,
        }),
      }),
    ]),
  );
  expect(renderVoiceObservabilityExportMarkdown(report)).toContain(
    "Incident recovery outcomes",
  );
});

test("buildVoiceObservabilityExport fails stale customer-owned delivery proof", async () => {
  const trace = createVoiceMemoryTraceEventStore();
  const event = await trace.append(
    createVoiceTraceEvent({
      at: 1_000,
      payload: { type: "start" },
      sessionId: "session-1",
      type: "call.lifecycle",
    }),
  );

  const report = await buildVoiceObservabilityExport({
    store: trace,
    traceDeliveries: [
      createVoiceTraceSinkDeliveryRecord({
        deliveryAttempts: 2,
        deliveryError: "warehouse unavailable",
        deliveryStatus: "failed",
        events: [event],
        id: "trace-delivery-failed",
      }),
    ],
  });

  expect(report.status).toBe("fail");
  expect(report.issues).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: "voice.observability.trace_delivery_failed",
        severity: "fail",
        value: 1,
      }),
    ]),
  );
});

test("buildVoiceObservabilityExport adds artifact checksum and freshness proof", async () => {
  const dir = await mkdtemp(join(tmpdir(), "voice-observability-export-"));
  const path = join(dir, "proof-pack.md");
  await writeFile(path, "# Proof Pack\n\nfresh evidence\n");

  const report = await buildVoiceObservabilityExport({
    artifactIntegrity: {
      checksum: "sha256",
      maxAgeMs: 60_000,
      now: 2_000,
    },
    artifacts: [
      {
        generatedAt: 1_000,
        id: "proof-pack",
        kind: "proof-pack",
        label: "Proof pack",
        path,
        required: true,
      },
    ],
  });

  expect(report.status).toBe("pass");
  expect(report.artifacts[0]).toMatchObject({
    checksum: {
      algorithm: "sha256",
    },
    freshness: {
      ageMs: 1_000,
      maxAgeMs: 60_000,
      status: "pass",
    },
  });
  expect(report.artifacts[0]?.bytes).toBeGreaterThan(0);
  expect(report.artifacts[0]?.checksum?.value).toHaveLength(64);
  expect(buildVoiceObservabilityArtifactIndex(report)).toMatchObject({
    schema: {
      id: voiceObservabilityExportSchemaId,
      version: voiceObservabilityExportSchemaVersion,
    },
    summary: {
      downloadable: 0,
      required: 1,
      total: 1,
    },
  });
  expect(renderVoiceObservabilityExportMarkdown(report)).toContain("sha256");
});

test("buildVoiceObservabilityExport fails stale required artifact proof", async () => {
  const dir = await mkdtemp(join(tmpdir(), "voice-observability-export-"));
  const path = join(dir, "proof-pack.md");
  await writeFile(path, "# Proof Pack\n\nstale evidence\n");

  const report = await buildVoiceObservabilityExport({
    artifactIntegrity: {
      maxAgeMs: 500,
      now: 2_000,
    },
    artifacts: [
      {
        generatedAt: 1_000,
        id: "proof-pack",
        kind: "proof-pack",
        label: "Proof pack",
        path,
        required: true,
      },
    ],
  });

  expect(report.status).toBe("fail");
  expect(report.issues).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: "voice.observability.artifact_stale",
        severity: "fail",
        value: "proof-pack",
      }),
    ]),
  );
});

test("buildVoiceObservabilityExport skips artifact checksums unless requested", async () => {
  const dir = await mkdtemp(join(tmpdir(), "voice-observability-export-"));
  const path = join(dir, "proof-pack.md");
  await writeFile(path, "# Proof Pack\n\nfresh evidence\n");

  const report = await buildVoiceObservabilityExport({
    artifactIntegrity: {
      maxAgeMs: 60_000,
      now: 2_000,
    },
    artifacts: [
      {
        generatedAt: 1_000,
        id: "proof-pack",
        kind: "proof-pack",
        label: "Proof pack",
        path,
        required: true,
      },
    ],
  });

  expect(report.status).toBe("pass");
  expect(report.artifacts[0]).toMatchObject({
    bytes: expect.any(Number),
    freshness: {
      ageMs: 1_000,
      maxAgeMs: 60_000,
      status: "pass",
    },
  });
  expect(report.artifacts[0]?.checksum).toBeUndefined();
});

test("buildVoiceObservabilityExport fails missing required artifact proof", async () => {
  const report = await buildVoiceObservabilityExport({
    artifactIntegrity: {
      now: 2_000,
    },
    artifacts: [
      {
        id: "proof-pack",
        kind: "proof-pack",
        label: "Proof pack",
        path: "/tmp/absolutejs-voice-missing-proof-pack.md",
        required: true,
      },
    ],
  });

  expect(report.status).toBe("fail");
  expect(report.issues).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: "voice.observability.artifact_missing",
        severity: "fail",
        value: "proof-pack",
      }),
    ]),
  );
});

test("file observability export delivery receipt store persists receipt history", async () => {
  const dir = await mkdtemp(join(tmpdir(), "voice-observability-receipts-"));
  const receipts = createVoiceFileObservabilityExportDeliveryReceiptStore({
    directory: dir,
  });
  await receipts.set("receipt-1", {
    checkedAt: 2_000,
    destinations: [],
    exportStatus: "pass",
    id: "receipt-1",
    runId: "run-1",
    status: "pass",
    summary: {
      delivered: 1,
      failed: 0,
      total: 1,
    },
  });

  const loaded = await receipts.get("receipt-1");
  const history = await buildVoiceObservabilityExportDeliveryHistory(receipts);

  expect(loaded?.runId).toBe("run-1");
  expect(history.summary.receipts).toBe(1);
  expect(history.summary.delivered).toBe(1);
});
