import type { VoiceTraceEvent } from "./trace";
import type { VoiceTurnRecord } from "./types";

export type VoiceZeroDataRetentionMode = "off" | "strict" | "custom";

export type VoiceZeroDataRetentionRetainFlags = {
  /** Persist committed/partial transcript text. */
  transcriptText: boolean;
  /** Persist assistant response text. */
  assistantText: boolean;
  /** Persist recorded audio artifacts. */
  recordings: boolean;
  /** Persist free-text payloads on trace events. */
  traceText: boolean;
  /** Persist arbitrary session/turn metadata. */
  metadata: boolean;
};

export type VoiceZeroDataRetentionPolicy = {
  mode: VoiceZeroDataRetentionMode;
  retain: VoiceZeroDataRetentionRetainFlags;
};

export type CreateVoiceZeroDataRetentionPolicyOptions = {
  mode?: VoiceZeroDataRetentionMode;
  /** Per-flag overrides; only meaningful with mode "custom". */
  retain?: Partial<VoiceZeroDataRetentionRetainFlags>;
};

const RETAIN_ALL: VoiceZeroDataRetentionRetainFlags = {
  assistantText: true,
  metadata: true,
  recordings: true,
  traceText: true,
  transcriptText: true,
};

const RETAIN_NONE: VoiceZeroDataRetentionRetainFlags = {
  assistantText: false,
  metadata: false,
  recordings: false,
  traceText: false,
  transcriptText: false,
};

const REDACTED = "[redacted:zdr]";

export const VOICE_ZERO_DATA_RETENTION_REDACTION_MARKER = REDACTED;
export const createVoiceZeroDataRetentionPolicy = (
  options: CreateVoiceZeroDataRetentionPolicyOptions = {},
): VoiceZeroDataRetentionPolicy => {
  const mode = options.mode ?? "off";
  if (
    mode === "strict" &&
    Object.values(options.retain ?? {}).some((v) => v !== false)
  )
    throw Error("Strict retention forbids content");
  const base =
    mode === "strict" ? RETAIN_NONE : mode === "off" ? RETAIN_ALL : RETAIN_ALL;

  return {
    mode,
    retain: Object.freeze({ ...base, ...(options.retain ?? {}) }),
  };
};
export const isVoiceZeroDataRetentionActive = (
  policy: VoiceZeroDataRetentionPolicy,
): boolean =>
  policy.mode !== "off" &&
  Object.values(policy.retain).some((retain) => retain === false);
export const scrubVoiceTraceForZeroDataRetention = (
  event: VoiceTraceEvent,
  policy: VoiceZeroDataRetentionPolicy,
): VoiceTraceEvent => {
  if (policy.mode === "strict")
    return {
      at: event.at,
      sessionId: event.sessionId,
      type: event.type,
      payload: { text: REDACTED },
    };
  if (!isVoiceZeroDataRetentionActive(policy) || policy.retain.traceText) {
    return event;
  }
  const { payload } = event;
  if (!payload || typeof payload !== "object") return event;
  const scrubbedPayload: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    scrubbedPayload[key] = typeof value === "string" ? REDACTED : value;
  }

  return { ...event, payload: scrubbedPayload };
};
export const scrubVoiceTurnForZeroDataRetention = <TResult = unknown>(
  turn: VoiceTurnRecord<TResult>,
  policy: VoiceZeroDataRetentionPolicy,
): VoiceTurnRecord<TResult> => {
  if (policy.mode === "strict")
    return {
      id: turn.id,
      committedAt: turn.committedAt,
      text: REDACTED,
      assistantText: REDACTED,
      transcripts: turn.transcripts.map(({ id, isFinal }) => ({
        id,
        isFinal,
        text: REDACTED,
      })),
    };
  if (!isVoiceZeroDataRetentionActive(policy)) return turn;
  const scrubbed: VoiceTurnRecord<TResult> = {
    ...turn,
    text: policy.retain.transcriptText ? turn.text : REDACTED,
    transcripts: policy.retain.transcriptText
      ? turn.transcripts
      : turn.transcripts.map((transcript) => ({
          ...transcript,
          text: REDACTED,
        })),
  };
  if (!policy.retain.assistantText && scrubbed.assistantText !== undefined) {
    scrubbed.assistantText = REDACTED;
  }
  if (!policy.retain.metadata) {
    delete (scrubbed as { attachments?: unknown }).attachments;
  }

  return scrubbed;
};
export const shouldRetainVoiceRecording = (
  policy: VoiceZeroDataRetentionPolicy,
): boolean => policy.retain.recordings;
export const shouldRetainVoiceTranscript = (
  policy: VoiceZeroDataRetentionPolicy,
): boolean => policy.retain.transcriptText;
