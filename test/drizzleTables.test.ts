import { expect, test } from "bun:test";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import {
  voiceAssistantMemoryTable,
  voiceAuditDeliveriesTable,
  voiceAuditTable,
  voiceCampaignsTable,
  voiceDocumentTable,
  voiceDrizzleSchema,
  voiceEvalBaselineTable,
  voiceEventsTable,
  voiceExternalObjectsTable,
  voiceHandoffDeliveriesTable,
  voiceIncidentBundlesTable,
  voiceObservabilityExportDeliveryReceiptsTable,
  voiceRealCallProfileEvidenceTable,
  voiceRealCallProfileRecoveryJobsTable,
  voiceReviewsTable,
  voiceRuntimeStorageDrizzleSchema,
  voiceSessionsTable,
  voiceTasksTable,
  voiceTelephonyWebhookIdempotencyTable,
  voiceTraceDeliveriesTable,
  voiceTracesTable,
  type VoiceDrizzleDocumentTable,
} from "../src/drizzle";

// Every exported table must be a PgTable under the drizzle-orm this package
// peers on; a table declared against an older drizzle fails this assignment
// at typecheck time (drizzle 1.0.0-rc.5 added `isAlias` to the table config).
const documentTable: VoiceDrizzleDocumentTable = voiceDocumentTable(
  "voice_document_probe",
);
const exportedTables: PgTable[] = [
  documentTable,
  voiceAssistantMemoryTable,
  voiceAuditDeliveriesTable,
  voiceAuditTable,
  voiceCampaignsTable,
  voiceEvalBaselineTable,
  voiceEventsTable,
  voiceExternalObjectsTable,
  voiceHandoffDeliveriesTable,
  voiceIncidentBundlesTable,
  voiceObservabilityExportDeliveryReceiptsTable,
  voiceRealCallProfileEvidenceTable,
  voiceRealCallProfileRecoveryJobsTable,
  voiceReviewsTable,
  voiceSessionsTable,
  voiceTasksTable,
  voiceTelephonyWebhookIdempotencyTable,
  voiceTraceDeliveriesTable,
  voiceTracesTable,
];
const schemaTables: PgTable[] = Object.values(voiceDrizzleSchema);
const runtimeSchemaTables: PgTable[] = Object.values(
  voiceRuntimeStorageDrizzleSchema,
);

test("every exported voice table is a drizzle PgTable", () => {
  for (const table of [
    ...exportedTables,
    ...schemaTables,
    ...runtimeSchemaTables,
  ]) {
    expect(getTableConfig(table).name.startsWith("voice_")).toBe(true);
  }
  expect(schemaTables).toHaveLength(exportedTables.length - 1);
});
