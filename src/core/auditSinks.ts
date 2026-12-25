import type { S3Client, S3Options } from "bun";
import { recordVoiceFailure, recordVoiceSuccess } from "./healthLog";
import type {
  StoredVoiceAuditEvent,
  VoiceAuditEventStore,
  VoiceAuditEventType,
} from "./audit";
import { redactVoiceAuditEvents } from "./auditExport";
import type {
  VoiceIdempotencyStore,
  VoiceRedisTaskLeaseCoordinator,
} from "./queue";
import type { VoiceTraceRedactionConfig } from "./trace";

export type VoiceAuditSinkDeliveryStatus = "delivered" | "failed" | "skipped";
export type VoiceAuditSinkDeliveryQueueStatus =
  | VoiceAuditSinkDeliveryStatus
  | "pending";

export type VoiceAuditSinkDeliveryResult = {
  attempts: number;
  deliveredAt?: number;
  deliveredTo?: string;
  error?: string;
  eventCount: number;
  responseBody?: unknown;
  status: VoiceAuditSinkDeliveryStatus;
};

export type VoiceAuditSink = {
  deliver: (input: {
    events: StoredVoiceAuditEvent[];
  }) => Promise<VoiceAuditSinkDeliveryResult> | VoiceAuditSinkDeliveryResult;
  eventTypes?: VoiceAuditEventType[];
  id: string;
  kind?: string;
};

export type VoiceAuditSinkFanoutResult = {
  deliveredAt: number;
  eventCount: number;
  sinkDeliveries: Record<string, VoiceAuditSinkDeliveryResult>;
  status: VoiceAuditSinkDeliveryStatus;
};

export type VoiceAuditSinkDeliveryRecord = {
  createdAt: number;
  deliveredAt?: number;
  deliveryAttempts?: number;
  deliveryError?: string;
  deliveryStatus: VoiceAuditSinkDeliveryQueueStatus;
  events: StoredVoiceAuditEvent[];
  id: string;
  sinkDeliveries?: Record<string, VoiceAuditSinkDeliveryResult>;
  updatedAt: number;
};

export type VoiceAuditSinkDeliveryStore<
  TDelivery extends VoiceAuditSinkDeliveryRecord = VoiceAuditSinkDeliveryRecord,
> = {
  get: (id: string) => Promise<TDelivery | undefined> | TDelivery | undefined;
  list: () => Promise<TDelivery[]> | TDelivery[];
  remove: (id: string) => Promise<void> | void;
  set: (id: string, delivery: TDelivery) => Promise<void> | void;
};

export type VoiceAuditHTTPSinkOptions<
  TBody extends Record<string, unknown> = Record<string, unknown>,
> = {
  backoffMs?: number;
  body?: (input: { events: StoredVoiceAuditEvent[] }) => Promise<TBody> | TBody;
  eventTypes?: VoiceAuditEventType[];
  fetch?: typeof fetch;
  headers?: Record<string, string>;
  id: string;
  kind?: string;
  method?: "POST" | "PUT" | "PATCH";
  retries?: number;
  signingSecret?: string;
  timeoutMs?: number;
  url: string;
};

export type VoiceS3AuditSinkFile = {
  write: (data: string, options?: BlobPropertyBag) => Promise<number> | number;
};

export type VoiceS3AuditSinkClient = Pick<S3Client, "file">;

export type VoiceAuditS3SinkOptions<
  TBody extends Record<string, unknown> = Record<string, unknown>,
> = S3Options & {
  body?: (input: {
    events: StoredVoiceAuditEvent[];
    key: string;
  }) => Promise<TBody> | TBody;
  client?: VoiceS3AuditSinkClient;
  contentType?: string;
  eventTypes?: VoiceAuditEventType[];
  id: string;
  keyPrefix?: string;
  kind?: string;
};

export type VoiceAuditSinkStoreOptions<
  TEvent extends StoredVoiceAuditEvent = StoredVoiceAuditEvent,
> = {
  awaitDelivery?: boolean;
  deliveryQueue?: VoiceAuditSinkDeliveryStore;
  onDelivery?: (result: VoiceAuditSinkFanoutResult) => Promise<void> | void;
  onError?: (error: unknown) => Promise<void> | void;
  redact?: VoiceTraceRedactionConfig;
  sinks: VoiceAuditSink[];
  store: VoiceAuditEventStore<TEvent>;
};

export type VoiceAuditSinkDeliveryWorkerOptions<
  TDelivery extends VoiceAuditSinkDeliveryRecord = VoiceAuditSinkDeliveryRecord,
> = {
  deadLetters?: VoiceAuditSinkDeliveryStore<TDelivery>;
  deliveries: VoiceAuditSinkDeliveryStore<TDelivery>;
  idempotency?: VoiceIdempotencyStore;
  idempotencyTtlSeconds?: number;
  leaseMs?: number;
  leases: VoiceRedisTaskLeaseCoordinator;
  maxFailures?: number;
  onDeadLetter?: (delivery: TDelivery) => Promise<void> | void;
  redact?: VoiceTraceRedactionConfig;
  sinks: VoiceAuditSink[];
  statuses?: VoiceAuditSinkDeliveryQueueStatus[];
  workerId: string;
};

export type VoiceAuditSinkDeliveryWorkerResult = {
  alreadyProcessed: number;
  attempted: number;
  deadLettered: number;
  delivered: number;
  failed: number;
  skipped: number;
};

export type VoiceAuditSinkDeliveryWorkerLoopOptions<
  TDelivery extends VoiceAuditSinkDeliveryRecord = VoiceAuditSinkDeliveryRecord,
> = {
  onError?: (error: unknown) => Promise<void> | void;
  pollIntervalMs?: number;
  worker: never;
};

export type VoiceAuditSinkDeliveryWorkerLoop = {
  isRunning: () => boolean;
  start: () => void;
  stop: () => void;
  tick: () => Promise<VoiceAuditSinkDeliveryWorkerResult>;
};

export type VoiceAuditSinkDeliveryQueueSummary = {
  deadLettered: number;
  delivered: number;
  failed: number;
  pending: number;
  retryEligible: number;
  skipped: number;
  total: number;
};

const sleep = async (delayMs: number) => {
  if (delayMs <= 0) {
    return;
  }

  await new Promise((resolve) => setTimeout(resolve, delayMs));
};

const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const signVoiceAuditSinkBody = async (input: {
  body: string;
  secret: string;
  timestamp: string;
}) => {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(input.secret),
    {
      hash: "SHA-256",
      name: "HMAC",
    },
    false,
    ["sign"],
  );
  const payload = encoder.encode(`${input.timestamp}.${input.body}`);
  const signature = await crypto.subtle.sign("HMAC", key, payload);

  return `sha256=${toHex(new Uint8Array(signature))}`;
};

const createVoiceAuditSinkDeliveryError = (input: {
  attempt: number;
  error?: unknown;
  response?: Response;
}) => {
  if (input.response) {
    const statusText = input.response.statusText?.trim();

    return `Attempt ${input.attempt} failed with audit sink response ${input.response.status}${statusText ? ` ${statusText}` : ""}.`;
  }

  if (input.error instanceof Error) {
    return `Attempt ${input.attempt} failed: ${input.error.message}`;
  }

  return `Attempt ${input.attempt} failed: ${String(input.error)}`;
};

const normalizeVoiceAuditS3KeyPrefix = (prefix?: string) =>
  prefix?.trim().replace(/^\/+|\/+$/g, "") ?? "voice/audit-deliveries";

const createVoiceAuditS3ObjectKey = (
  prefix: string,
  events: StoredVoiceAuditEvent[],
) => {
  const firstEvent = events[0];
  const safeSessionId = encodeURIComponent(firstEvent?.sessionId ?? "audit");
  const safeEventId = encodeURIComponent(firstEvent?.id ?? crypto.randomUUID());

  return `${prefix}/${safeSessionId}/${Date.now()}-${safeEventId}.json`;
};

const resolveVoiceS3DeliveredTo = (options: S3Options, key: string) => {
  const { bucket } = options as { bucket?: string };

  return bucket ? `s3://${bucket}/${key}` : `s3://${key}`;
};

const aggregateVoiceAuditSinkDeliveryStatus = (
  deliveries: Record<string, VoiceAuditSinkDeliveryResult>,
): VoiceAuditSinkDeliveryStatus => {
  const statuses = Object.values(deliveries).map((delivery) => delivery.status);
  if (
    statuses.length === 0 ||
    statuses.every((status) => status === "skipped")
  ) {
    return "skipped";
  }

  if (statuses.some((status) => status === "failed")) {
    return "failed";
  }

  return "delivered";
};
export const createVoiceAuditSinkDeliveryId = (
  events: StoredVoiceAuditEvent[],
) => {
  const firstEvent = events[0];

  return [
    firstEvent?.sessionId ?? "audit",
    firstEvent?.traceId ?? "sink",
    String(firstEvent?.at ?? Date.now()),
    crypto.randomUUID(),
  ]
    .map(encodeURIComponent)
    .join(":");
};
export const createVoiceAuditSinkDeliveryRecord = (
  input: {
    createdAt?: number;
    events: StoredVoiceAuditEvent[];
    id?: string;
  } & Partial<
    Omit<VoiceAuditSinkDeliveryRecord, "createdAt" | "events" | "id">
  >,
): VoiceAuditSinkDeliveryRecord => {
  const createdAt = input.createdAt ?? Date.now();

  return {
    createdAt,
    deliveredAt: input.deliveredAt,
    deliveryAttempts: input.deliveryAttempts,
    deliveryError: input.deliveryError,
    deliveryStatus: input.deliveryStatus ?? "pending",
    events: input.events,
    id: input.id ?? createVoiceAuditSinkDeliveryId(input.events),
    sinkDeliveries: input.sinkDeliveries,
    updatedAt: input.updatedAt ?? createdAt,
  };
};
export const createVoiceMemoryAuditSinkDeliveryStore = <
  TDelivery extends VoiceAuditSinkDeliveryRecord = VoiceAuditSinkDeliveryRecord,
>(): VoiceAuditSinkDeliveryStore<TDelivery> => {
  const deliveries = new Map<string, TDelivery>();

  return {
    get: async (id) => deliveries.get(id),
    list: async () =>
      [...deliveries.values()].sort(
        (left, right) =>
          left.createdAt - right.createdAt || left.id.localeCompare(right.id),
      ),
    remove: async (id) => {
      deliveries.delete(id);
    },
    set: async (id, delivery) => {
      deliveries.set(id, delivery);
    },
  };
};

const shouldProcessAuditDeliveryStatus = (
  status: VoiceAuditSinkDeliveryQueueStatus,
  allowed: VoiceAuditSinkDeliveryQueueStatus[],
) => allowed.includes(status);

const shouldDeadLetterAuditDelivery = (
  delivery: VoiceAuditSinkDeliveryRecord,
  maxFailures: number | undefined,
) =>
  typeof maxFailures === "number" &&
  maxFailures > 0 &&
  (delivery.deliveryAttempts ?? 0) >= maxFailures;
export const summarizeVoiceAuditSinkDeliveries = <
  TDelivery extends VoiceAuditSinkDeliveryRecord = VoiceAuditSinkDeliveryRecord,
>(
  deliveries: TDelivery[],
  input: {
    deadLetters?: VoiceAuditSinkDeliveryStore<TDelivery>;
  } = {},
):
  | Promise<VoiceAuditSinkDeliveryQueueSummary>
  | VoiceAuditSinkDeliveryQueueSummary => {
  const buildSummary = async () => {
    const deadLetterIds = new Set(
      input.deadLetters
        ? (await input.deadLetters.list()).map((delivery) => delivery.id)
        : [],
    );
    const summary: VoiceAuditSinkDeliveryQueueSummary = {
      deadLettered: 0,
      delivered: 0,
      failed: 0,
      pending: 0,
      retryEligible: 0,
      skipped: 0,
      total: deliveries.length,
    };

    for (const delivery of deliveries) {
      if (deadLetterIds.has(delivery.id)) {
        summary.deadLettered += 1;
      }

      switch (delivery.deliveryStatus) {
        case "delivered":
          summary.delivered += 1;
          break;
        case "failed":
          summary.failed += 1;
          if ((delivery.deliveryAttempts ?? 0) > 0) {
            summary.retryEligible += 1;
          }
          break;
        case "skipped":
          summary.skipped += 1;
          break;
        case "pending":
          summary.pending += 1;
          break;
      }
    }

    return summary;
  };

  return input.deadLetters ? buildSummary() : buildSummary();
};
