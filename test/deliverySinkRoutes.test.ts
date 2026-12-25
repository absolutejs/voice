import { expect, test } from "bun:test";
import {
  buildVoiceDeliverySinkReport,
  createVoiceAuditEvent,
  createVoiceAuditSinkDeliveryRecord,
  createVoiceMemoryAuditSinkDeliveryStore,
  createVoiceMemoryTraceSinkDeliveryStore,
  createVoiceTraceEvent,
  createVoiceTraceSinkDeliveryRecord,
  renderVoiceDeliverySinkHTML,
} from "../src";

test("buildVoiceDeliverySinkReport summarizes audit and trace sink stores", async () => {
  const auditDeliveries = createVoiceMemoryAuditSinkDeliveryStore();
  const traceDeliveries = createVoiceMemoryTraceSinkDeliveryStore();
  await auditDeliveries.set(
    "audit-proof",
    createVoiceAuditSinkDeliveryRecord({
      deliveredAt: 100,
      deliveryStatus: "delivered",
      events: [
        createVoiceAuditEvent({
          action: "trace.export.delivered",
          type: "operator.action",
        }),
      ],
      id: "audit-proof",
    }),
  );
  await traceDeliveries.set(
    "trace-proof",
    createVoiceTraceSinkDeliveryRecord({
      deliveredAt: 100,
      deliveryStatus: "delivered",
      events: [
        createVoiceTraceEvent({
          at: 100,
          payload: {
            latencyMs: 100,
          },
          sessionId: "delivery-proof",
          type: "client.live_latency",
        }),
      ],
      id: "trace-proof",
    }),
  );
  const report = await buildVoiceDeliverySinkReport({
    auditDeliveries: {
      store: auditDeliveries,
    },
    sinks: [
      {
        id: "file",
        kind: "file",
        label: "File sink",
      },
    ],
    traceDeliveries: {
      store: traceDeliveries,
    },
  });

  expect(report.status).toBe("pass");
  expect(report.auditDeliveries?.summary.delivered).toBe(1);
  expect(report.traceDeliveries?.summary.delivered).toBe(1);
  expect(renderVoiceDeliverySinkHTML(report)).toContain("File sink");
});
