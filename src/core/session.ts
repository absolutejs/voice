import { takeRecordingPermit } from "./managedRecordings";
import { guardVoiceAdapter } from "../spend";
import { Buffer } from "node:buffer";
import {
  recordVoiceFailure,
  recordVoiceSuccess,
  type VoiceHealthSeries,
  watchVoiceSessionStore,
} from "./healthLog";
import { conditionAudioChunk } from "./audioConditioning";
import { normalizeSpokenNumbers } from "./numberNormalizer";
import { logVoiceTiming } from "./debugTiming";
import {
  createVoiceBackchannelDriver,
  isBackchannelUtterance,
  type VoiceBackchannelDriver,
} from "./backchannel";
import {
  applyVoiceHandoffDeliveryResult,
  createVoiceHandoffDeliveryRecord,
  deliverVoiceHandoff,
} from "./handoff";
import { resolveLogger } from "./logger";
import {
  createId,
  createVoiceSessionRecord,
  resetVoiceSessionRecord,
} from "./store";
import {
  DEFAULT_MIN_SILENCE_MS,
  DEFAULT_SILENCE_MS,
  DEFAULT_SPEECH_THRESHOLD,
  buildTurnText,
  measureAudioLevel,
  selectPreferredTranscriptText,
} from "./turnDetection";
import type {
  CreateVoiceSessionOptions,
  AudioChunk,
  AudioFormat,
  RealtimeAdapterSession,
  STTAdapterSession,
  TTSAdapterSession,
  Transcript,
  VoiceCallLifecycleEvent,
  VoiceCallDisposition,
  VoicePhraseHint,
  VoiceFallbackDiagnostics,
  VoiceFallbackSelectionReason,
  VoiceResolvedSTTFallbackConfig,
  VoiceCloseEvent,
  VoiceTurnCostEstimate,
  VoiceEndOfTurnEvent,
  VoiceErrorEvent,
  VoiceServerMessage,
  VoiceSessionHandle,
  VoiceSessionRecord,
  VoiceTurnCitation,
  VoiceTurnCorrectionDiagnostics,
  VoiceTurnRecord,
  VoiceTranscriptQuality,
} from "./types";
import { ttsAdapterSessionCanCancel } from "./types";
import { computePcmDurationMs } from "./recordingStore";
import { resolveVoiceAssistantMode } from "./assistantMode";

const DEFAULT_RECONNECT_TIMEOUT = 30_000;
const DEFAULT_MAX_RECONNECT_ATTEMPTS = 10;
const DEFAULT_TRANSCRIPT_STABILITY_MS = 450;
const DEFAULT_FALLBACK_REPLAY_MS = 8_000;
const DEFAULT_FALLBACK_SETTLE_MS = 220;
const DEFAULT_FALLBACK_COMPLETION_TIMEOUT_MS = 2_500;
const DEFAULT_FALLBACK_CONFIDENCE_THRESHOLD = 0.6;
const DEFAULT_FALLBACK_MIN_TEXT_LENGTH = 2;
const DEFAULT_FALLBACK_MAX_ATTEMPTS_PER_TURN = 1;
const DEFAULT_DUPLICATE_TURN_WINDOW_MS = 5_000;
const FALLBACK_CONFIDENCE_SELECTION_DELTA = 0.05;
const FALLBACK_WORD_COUNT_SELECTION_MARGIN_RATIO = 0.12;
const EXTENDED_VENDOR_COMMIT_SILENCE_THRESHOLD_MS = 200;
const MAX_VENDOR_COMMIT_GRACE_MS = 1_200;
// A live call whose speech-to-text socket drops should re-establish the stream,
// not die. Providers (Deepgram) recycle their socket mid-call with a NORMAL
// (1000) close that the adapter flags `recoverable:false` — but for an active
// call that's just a dropped stream: closing our adapter lets the next audio
// packet lazily re-open a fresh STT session (the same path a `recoverable:true`
// close already uses). We only give up and fail the call when the socket FLAPS
// — closes repeatedly within a short window without any transcript progress
// (the signature of a genuinely fatal condition like a rejected API key),
// rather than on a single benign drop.
const STT_RECONNECT_FLAP_WINDOW_MS = 4_000;
const MAX_STT_RECONNECTS_IN_FLAP_WINDOW = 3;
// STT-health watchdog: a streaming STT (e.g. Deepgram) can go DEAD without ever
// emitting a close event — it idle-closes a half-open socket, or wedges, and the
// caller's speech vanishes into a stream that never transcribes. Unlike a clean
// close (handled by handleClose), nothing tells us. So we watch the truth signal:
// if the caller produces continuous speech energy for STT_HEALTH_STALE_MS without
// a SINGLE transcript landing, the stream is dead — force-reconnect it. A new
// speaking phase starts after a gap of STT_HEALTH_SPEECH_GAP_MS so brief pauses
// don't reset the window.
const STT_HEALTH_STALE_MS = 6_000;
const STT_HEALTH_SPEECH_GAP_MS = 2_000;
// Min gap between spoken STT-deaf recovery re-prompts. Longer than the stale
// window so a single deaf episode (which can trigger several reconnect attempts
// in a flap) re-prompts the caller only once, not on every attempt.
const STT_RECOVERY_COOLDOWN_MS = 15_000;

const DEFAULT_FORMAT = {
  channels: 1,
  container: "raw",
  encoding: "pcm_s16le",
  sampleRateHz: 16_000,
} as const;

const DEFAULT_REALTIME_FORMAT = {
  channels: 1,
  container: "raw",
  encoding: "pcm_s16le",
  sampleRateHz: 24_000,
} as const;

type BufferedAudioChunk = {
  chunk: Uint8Array;
  recordedAt: number;
};

const toError = (value: unknown) =>
  value instanceof Error ? value : new Error(String(value));

const createEmptyCurrentTurn = (): VoiceSessionRecord["currentTurn"] => ({
  finalText: "",
  lastSpeechAt: undefined,
  lastTranscriptAt: undefined,
  partialEndedAt: undefined,
  partialStartedAt: undefined,
  partialText: "",
  silenceStartedAt: undefined,
  transcripts: [],
});

const cloneTranscript = (transcript: Transcript): Transcript => ({
  ...transcript,
  words: transcript.words?.map((word) => ({ ...word })),
});
const encodeBase64 = (chunk: Uint8Array) =>
  Buffer.from(chunk).toString("base64");

const countWords = (text: string) =>
  text.trim().split(/\s+/).filter(Boolean).length;

const normalizeText = (text: string) => text.trim().replace(/\s+/g, " ");

const getAudioChunkDurationMs = (chunk: Uint8Array) =>
  (chunk.byteLength /
    (DEFAULT_FORMAT.sampleRateHz * DEFAULT_FORMAT.channels * 2)) *
  1_000;

const getBufferedAudioDurationMs = (chunks: Uint8Array[]) =>
  chunks.reduce((total, chunk) => total + getAudioChunkDurationMs(chunk), 0);

// ── Streaming-TTS sentence chunking ──────────────────────────────────────────
// When a route streams its reply (VoiceRouteResult.assistantTextStream), we
// forward speakable phrases to TTS as they form instead of waiting for the full
// reply. A chunk is flushed when a sentence terminator is followed by
// whitespace — requiring the trailing space avoids cutting mid-token while the
// model is still streaming (e.g. "3.5" or "U.S." never trigger a flush). A long
// run-on past MAX_TTS_CHUNK_CHARS is soft-cut at a clause boundary (see below)
// so latency stays bounded. The final partial chunk is flushed when the stream
// ends.
const STREAM_SENTENCE_BOUNDARY = /[.!?…]['")\]]*\s/;
// Clause-level breaks (comma/semicolon/colon followed by whitespace) — natural
// prosodic pause points where a forced soft-cut sounds clean. Cutting mid-clause
// and stranding a tiny tail fragment (e.g. flushing "...part of your " and
// leaving "playbook." as its own send) makes the streaming TTS model emit a
// garbled/foreign-sounding phoneme at the seam — the word before the split is
// synthesised without the following word's context. The threshold is set above a
// typical single sentence so a normal recap sentence flushes whole at its period
// rather than being split.
const STREAM_CLAUSE_BOUNDARY = /[,;:]\s/g;
const MAX_TTS_CHUNK_CHARS = 320;
// A complete sentence sitting in the buffer (terminator at the very end, no
// trailing space yet) — e.g. a whole short reply like "Go on." The normal flush
// needs a terminator FOLLOWED BY whitespace, which a short reply that IS the
// entire turn never gets, so it would wait for the stream to formally close.
// gpt-4.1 can hold a stream open ~4-5s after a tiny completion (slow stop / tool
// deliberation), so the caller hears a 2-word nudge 5s late ("Go on… then
// paused"). If the model goes quiet for STREAM_IDLE_FLUSH_MS with a complete
// sentence buffered, speak it instead of waiting for the close.
const STREAM_SENTENCE_END = /[.!?…]['")\]]*$/;
const STREAM_IDLE_FLUSH_MS = 350;
// P3 eager generation: speculate this long after the caller goes quiet. Earlier
// = more head start before the end-of-turn commit (so the speculation is more
// likely to FINISH before commit → an instant turn, esp. when Deepgram endpoints
// fast). A brief mid-sentence pause that fires this early just gets aborted when
// the caller resumes (the per-call AbortSignal cancels it), so firing eagerly is
// now cheap. Fires ONCE per pause (cleared on resume/commit).
const SPECULATIVE_DELAY_MS = 350;
// P3: hard cap on how long commit will wait to adopt an in-flight speculation.
// It's normally already done or seconds from done; this only fires if the
// speculative call has wedged — then we abort it and generate fresh, so a stuck
// speculation can never hang the turn (the bug behind "let me catch up" + silence).
const SPECULATION_ADOPT_TIMEOUT_MS = 6_000;
// P4: after a backchannel cue is suppressed mid-TTS, drop its matching STT final
// only if the final lands within this window (the final follows the partial by a
// few hundred ms). Past it, an incoming "yeah" is treated as a real answer.
const BACKCHANNEL_DROP_WINDOW_MS = 2_000;

const nextSpeakableBoundary = (buffer: string) => {
  const match = STREAM_SENTENCE_BOUNDARY.exec(buffer);

  return match ? match.index + match[0].length : -1;
};

const softCutBoundary = (buffer: string) => {
  if (buffer.length < MAX_TTS_CHUNK_CHARS) return -1;
  const window = buffer.slice(0, MAX_TTS_CHUNK_CHARS);
  // Prefer the last clause boundary in the window so the cut lands on a natural
  // pause and both halves stay whole phrases.
  let lastClause = -1;
  for (const match of window.matchAll(STREAM_CLAUSE_BOUNDARY)) {
    lastClause = match.index + match[0].length;
  }
  if (lastClause > 0) return lastClause;
  const lastSpace = window.lastIndexOf(" ");

  return lastSpace > 0 ? lastSpace + 1 : MAX_TTS_CHUNK_CHARS;
};

const calculateMeanConfidence = (transcripts: Transcript[]) => {
  let sum = 0;
  let total = 0;

  for (const transcript of transcripts) {
    if (typeof transcript.confidence === "number") {
      sum += transcript.confidence;
      total += 1;
    }
  }

  if (total === 0) {
    return 0;
  }

  return sum / total;
};

const collectTranscriptWords = (transcripts: Transcript[]) =>
  transcripts.flatMap((transcript) => transcript.words ?? []);

const collectWordConfidences = (transcripts: Transcript[]) =>
  collectTranscriptWords(transcripts)
    .map((word) => word.confidence)
    .filter(
      (confidence): confidence is number =>
        typeof confidence === "number" && Number.isFinite(confidence),
    );

const createTurnQuality = (
  transcripts: Transcript[],
  source: VoiceTranscriptQuality["source"],
  fallbackUsed: boolean,
  fallbackDiagnostics?: VoiceFallbackDiagnostics,
  correctionDiagnostics?: VoiceTurnCorrectionDiagnostics,
  costEstimate?: VoiceTurnCostEstimate,
): VoiceTranscriptQuality => {
  const sampledTranscripts = transcripts.filter(
    (transcript) => typeof transcript.confidence === "number",
  );
  const confidenceSampleCount = sampledTranscripts.length;
  const wordConfidences = collectWordConfidences(transcripts);

  return {
    averageConfidence:
      confidenceSampleCount > 0
        ? sampledTranscripts.reduce(
            (sum, transcript) => sum + transcript.confidence!,
            0,
          ) / confidenceSampleCount
        : undefined,
    confidenceSampleCount,
    correction: correctionDiagnostics,
    cost: costEstimate,
    fallback: fallbackDiagnostics,
    fallbackUsed,
    finalTranscriptCount: transcripts.filter((transcript) => transcript.isFinal)
      .length,
    partialTranscriptCount: transcripts.filter(
      (transcript) => !transcript.isFinal,
    ).length,
    selectedTranscriptCount: transcripts.length,
    source,
    lowestWordConfidence:
      wordConfidences.length > 0 ? Math.min(...wordConfidences) : undefined,
    wordConfidenceSampleCount: wordConfidences.length,
  };
};

const createTurnCostEstimate = (input: {
  fallbackAttemptCount: number;
  fallbackPassCostUnit?: number;
  fallbackReplayAudioMs: number;
  primaryAudioMs: number;
  primaryPassCostUnit?: number;
}): VoiceTurnCostEstimate => {
  const primaryMinutes = Math.max(0, input.primaryAudioMs) / 60_000;
  const fallbackMinutes = Math.max(0, input.fallbackReplayAudioMs) / 60_000;
  const primaryCostUnit = input.primaryPassCostUnit ?? 1;
  const fallbackCostUnit = input.fallbackPassCostUnit ?? primaryCostUnit;

  return {
    estimatedRelativeCostUnits:
      primaryMinutes * primaryCostUnit + fallbackMinutes * fallbackCostUnit,
    fallbackAttemptCount: input.fallbackAttemptCount,
    fallbackReplayAudioMs: Math.max(0, input.fallbackReplayAudioMs),
    primaryAudioMs: Math.max(0, input.primaryAudioMs),
    totalBillableAudioMs:
      Math.max(0, input.primaryAudioMs) +
      Math.max(0, input.fallbackReplayAudioMs),
  };
};

type TurnTranscriptionSelection = {
  diagnostics: VoiceFallbackDiagnostics;
  source: "fallback" | "primary";
  fallbackUsed: boolean;
  text: string;
  transcripts: Transcript[];
};

const normalizeCorrectionText = (text: string) => normalizeText(text);

const evaluateFallbackNeed = (
  candidate: {
    text: string;
    transcripts: Transcript[];
  },
  config: VoiceResolvedSTTFallbackConfig,
) => {
  const trimmed = normalizeText(candidate.text);
  const wordCount = countWords(trimmed);
  const averageConfidence = calculateMeanConfidence(candidate.transcripts);
  const words = collectTranscriptWords(candidate.transcripts);
  const wordConfidences = collectWordConfidences(candidate.transcripts);
  const lowestWordConfidence =
    wordConfidences.length > 0 ? Math.min(...wordConfidences) : undefined;
  const resolvedCandidate = {
    averageConfidence,
    lowestWordConfidence,
    text: candidate.text,
    transcripts: candidate.transcripts,
    wordCount,
    words,
  };

  if (config.trigger === "always") {
    return { needed: true, reason: "always" as const };
  }

  if (
    wordCount < config.minTextLength &&
    (config.trigger === "empty-turn" ||
      config.trigger === "empty-or-low-confidence")
  ) {
    return { needed: true, reason: "empty-turn" as const };
  }

  if (config.riskPolicy?.(resolvedCandidate)) {
    return { needed: true, reason: "risk-policy" as const };
  }

  if (
    config.wordConfidenceThreshold !== undefined &&
    lowestWordConfidence !== undefined &&
    lowestWordConfidence < config.wordConfidenceThreshold
  ) {
    return { needed: true, reason: "word-confidence" as const };
  }

  const checksConfidence =
    config.trigger === "low-confidence" ||
    config.trigger === "empty-or-low-confidence";
  if (
    checksConfidence &&
    averageConfidence > 0 &&
    averageConfidence < config.confidenceThreshold
  ) {
    return { needed: true, reason: "transcript-confidence" as const };
  }

  return { needed: false, reason: undefined };
};

const selectBetterTurnText = (
  candidate: {
    confidence: number;
    text: string;
    wordCount: number;
  },
  fallback: {
    confidence: number;
    text: string;
    wordCount: number;
  },
): {
  reason: VoiceFallbackSelectionReason;
  winner: typeof candidate | typeof fallback;
} => {
  if (!fallback.text) {
    return {
      reason: "fallback-empty",
      winner: candidate,
    };
  }

  if (!candidate.text) {
    return {
      reason: "primary-empty",
      winner: fallback,
    };
  }

  const largestWordCount = Math.max(candidate.wordCount, fallback.wordCount, 1);
  const wordCountDelta = fallback.wordCount - candidate.wordCount;
  const wordCountDeltaRatio = Math.abs(wordCountDelta) / largestWordCount;

  if (
    wordCountDeltaRatio >= FALLBACK_WORD_COUNT_SELECTION_MARGIN_RATIO &&
    wordCountDelta !== 0
  ) {
    return {
      reason: "word-count-margin",
      winner: wordCountDelta > 0 ? fallback : candidate,
    };
  }

  if (
    fallback.confidence >
    candidate.confidence + FALLBACK_CONFIDENCE_SELECTION_DELTA
  ) {
    return {
      reason: "confidence-margin",
      winner: fallback,
    };
  }

  if (
    candidate.confidence >
    fallback.confidence + FALLBACK_CONFIDENCE_SELECTION_DELTA
  ) {
    return {
      reason: "kept-primary",
      winner: candidate,
    };
  }

  if (fallback.wordCount > candidate.wordCount) {
    return {
      reason: "word-count-tiebreak",
      winner: fallback,
    };
  }

  return {
    reason: "kept-primary",
    winner: candidate,
  };
};

const setTurnResult = <TSession extends VoiceSessionRecord, TResult = unknown>(
  session: TSession,
  turnId: string,
  input: {
    assistantText?: string;
    result?: TResult;
    citations?: ReadonlyArray<VoiceTurnCitation>;
  },
) => {
  session.turns = session.turns.map((turn) =>
    turn.id === turnId
      ? {
          ...turn,
          assistantText: input.assistantText ?? turn.assistantText,
          result: input.result ?? turn.result,
          citations:
            input.citations && input.citations.length > 0
              ? [...input.citations]
              : turn.citations,
        }
      : turn,
  );
};

const ensureCallLifecycleState = <TSession extends VoiceSessionRecord>(
  session: TSession,
) => {
  const startedAt = session.createdAt;

  session.call ??= {
    events: [],
    lastEventAt: startedAt,
    startedAt,
  };

  return session.call;
};

const pushCallLifecycleEvent = <TSession extends VoiceSessionRecord>(
  session: TSession,
  input: {
    disposition?: VoiceCallDisposition;
    metadata?: Record<string, unknown>;
    reason?: string;
    target?: string;
    type:
      | "start"
      | "end"
      | "transfer"
      | "escalation"
      | "voicemail"
      | "no-answer";
  },
) => {
  const lifecycle = ensureCallLifecycleState(session);
  const at = Date.now();

  lifecycle.events = [
    ...lifecycle.events,
    {
      at,
      disposition: input.disposition,
      metadata: input.metadata,
      reason: input.reason,
      target: input.target,
      type: input.type,
    },
  ];
  lifecycle.lastEventAt = at;

  if (input.type === "end") {
    lifecycle.disposition = input.disposition;
    lifecycle.endedAt = at;
  }

  return lifecycle;
};

const getLatestCallLifecycleEvent = (
  session: VoiceSessionRecord,
): VoiceCallLifecycleEvent | undefined => session.call?.events.at(-1);

export const createVoiceSession = <
  TContext = unknown,
  TSession extends VoiceSessionRecord = VoiceSessionRecord,
  TResult = unknown,
>(
  options: CreateVoiceSessionOptions<TContext, TSession, TResult>,
): VoiceSessionHandle<TContext, TSession, TResult> => {
  const store = watchVoiceSessionStore(options.store);
  const logger = resolveLogger(options.logger);
  const reconnect = {
    maxAttempts:
      options.reconnect.maxAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS,
    strategy: options.reconnect.strategy ?? "resume-last-turn",
    timeout: options.reconnect.timeout ?? DEFAULT_RECONNECT_TIMEOUT,
  };
  const resolvedSilenceMs =
    options.turnDetection.silenceMs ?? DEFAULT_SILENCE_MS;
  const turnDetection = {
    silenceMs: resolvedSilenceMs,
    // Floor of the adaptive endpointing window. Defaults to the smaller of the
    // ceiling and DEFAULT_MIN_SILENCE_MS so existing callers (no minSilenceMs)
    // still get a snappy floor without ever exceeding their configured ceiling.
    minSilenceMs: Math.min(
      resolvedSilenceMs,
      options.turnDetection.minSilenceMs ?? DEFAULT_MIN_SILENCE_MS,
    ),
    speechThreshold:
      options.turnDetection.speechThreshold ?? DEFAULT_SPEECH_THRESHOLD,
    transcriptStabilityMs:
      options.turnDetection.transcriptStabilityMs ??
      DEFAULT_TRANSCRIPT_STABILITY_MS,
  };
  // Latest P(turn complete) from the semantic detector (its `confidence`), used
  // to scale the adaptive silence window. null until the detector has weighed in
  // on the current turn; reset when the turn commits or the caller speaks again.
  let lastTurnCompleteConfidence: number | null = null;

  // Adaptive endpointing: map the latest completion-confidence to a silence
  // window between the floor (commit fast when clearly done) and the ceiling
  // (wait longer when the caller looks mid-thought). No confidence yet → the
  // full ceiling, so we never commit faster than the caller's configured wait
  // until the detector says it's safe.
  const adaptiveSilenceMs = () => {
    const { minSilenceMs, silenceMs } = turnDetection;
    if (lastTurnCompleteConfidence === null || silenceMs <= minSilenceMs) {
      return silenceMs;
    }
    const complete = Math.max(0, Math.min(1, lastTurnCompleteConfidence));

    return Math.round(
      minSilenceMs + (silenceMs - minSilenceMs) * (1 - complete),
    );
  };

  // P3 eager generation: the IN-FLIGHT (or settled) speculative reply generation,
  // tagged with the pending text it was started on. On commit, if the committed
  // transcript still equals `pendingText`, onTurn ADOPTS this promise — it awaits
  // the already-running call instead of starting a second one (that adoption is
  // both the latency win and what avoids two concurrent per-session generations).
  // A resume discards it. The promise never rejects (errors resolve to null).
  let speculation: {
    pendingText: string;
    promise: Promise<{ text: string } | null>;
    // Aborts this speculation's model call when it's superseded (resume or a
    // divergent commit), so a wasted speculation never holds the model slot or
    // delays the real turn.
    controller: AbortController;
  } | null = null;
  // Guards "speculate once per pause" — set when speculation fires, cleared on
  // resume/commit so the next pause can speculate afresh.
  let speculationAttempted = false;
  const sttFallback: VoiceResolvedSTTFallbackConfig | undefined =
    options.sttFallback
      ? {
          adapter: options.sttFallback.adapter,
          completionTimeoutMs:
            options.sttFallback.completionTimeoutMs ??
            DEFAULT_FALLBACK_COMPLETION_TIMEOUT_MS,
          confidenceThreshold:
            options.sttFallback.confidenceThreshold ??
            DEFAULT_FALLBACK_CONFIDENCE_THRESHOLD,
          maxAttemptsPerTurn:
            options.sttFallback.maxAttemptsPerTurn ??
            DEFAULT_FALLBACK_MAX_ATTEMPTS_PER_TURN,
          minTextLength:
            options.sttFallback.minTextLength ??
            DEFAULT_FALLBACK_MIN_TEXT_LENGTH,
          replayWindowMs:
            options.sttFallback.replayWindowMs ?? DEFAULT_FALLBACK_REPLAY_MS,
          settleMs: options.sttFallback.settleMs ?? DEFAULT_FALLBACK_SETTLE_MS,
          trigger: options.sttFallback.trigger ?? "empty-or-low-confidence",
          wordConfidenceThreshold: options.sttFallback.wordConfidenceThreshold,
          riskPolicy: options.sttFallback.riskPolicy,
          preferFallbackOn: options.sttFallback.preferFallbackOn,
        }
      : undefined;

  const appendTrace = async (input: {
    at?: number;
    metadata?: Record<string, unknown>;
    payload: Record<string, unknown>;
    session?: TSession;
    turnId?: string;
    type:
      | "call.handoff"
      | "call.lifecycle"
      | "cost.ready"
      | "operator.action"
      | "recording.failed"
      | "recording.ready"
      | "session.error"
      | "turn.assistant"
      | "turn.committed"
      | "turn.cost"
      | "turn_latency.stage"
      | "turn.transcript";
  }) => {
    await options.trace?.append({
      at: input.at ?? Date.now(),
      metadata: input.metadata,
      payload: input.payload,
      scenarioId: input.session?.scenarioId ?? options.scenarioId,
      sessionId: options.id,
      turnId: input.turnId,
      type: input.type,
    });
  };
  const appendTurnLatencyStage = async (input: {
    at?: number;
    session?: TSession;
    stage: string;
    turnId?: string;
    /** Extra fields merged into the stage payload (e.g. `{reason: "barge-in"}`
     *  on a `tts_canceled` stage). Lets one event type carry per-cause
     *  debugging context without inflating the trace `type` union. */
    metadata?: Record<string, unknown>;
  }) =>
    appendTrace({
      at: input.at,
      payload: { stage: input.stage, ...(input.metadata ?? {}) },
      session: input.session,
      turnId: input.turnId,
      type: "turn_latency.stage",
    });
  const phraseHints = options.phraseHints ?? [];
  const lexicon = options.lexicon ?? [];

  let { socket } = options;
  let sttSession: STTAdapterSession | RealtimeAdapterSession | null = null;
  let ttsSession: TTSAdapterSession | null = null;
  let ttsSessionPromise: Promise<TTSAdapterSession | null> | null = null;
  let silenceTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingCommitReason: VoiceEndOfTurnEvent["reason"] | null = null;
  let speechDetected = false;
  let operationQueue = Promise.resolve();
  let adapterGenerationCounter = 0;
  let activeAdapterGeneration = 0;
  // STT-reconnect flap tracking (see STT_RECONNECT_FLAP_WINDOW_MS).
  let sttReconnectCount = 0;
  let lastSttReconnectAt = 0;
  // STT-health watchdog state (see STT_HEALTH_STALE_MS).
  let lastSpeechEnergyAt = 0;
  let sttHealthPhaseStart = 0;
  // Set only after the health watchdog observes a sustained speech phase with
  // no transcript. Raw audio energy alone is not proof of caller speech: echo,
  // line noise, and the tail of assistant playback can all cross the threshold.
  let sttDeafConfirmedAt = 0;
  const resetSttHealthWindow = () => {
    lastSpeechEnergyAt = 0;
    sttHealthPhaseStart = 0;
    sttDeafConfirmedAt = 0;
  };
  // Wall-clock of the last spoken STT-deaf recovery line, so we re-prompt at most
  // once per stale episode rather than on every reconnect attempt in a flap.
  let lastSttRecoverySpokenAt = 0;
  let activeTTSTurnId: string | undefined;
  // Estimated wall-clock time the client finishes PLAYING all assistant audio
  // we've sent so far (each chunk plays back-to-back in real time). A graceful
  // complete (end_call / intake done) waits for this so the closing line is
  // heard before the call tears down, instead of being cut mid-"goodbye".
  let assistantSpeechEndsAt = 0;
  // Wall-clock of the most recent assistant audio chunk RECEIVED from the TTS
  // provider. The drain uses this to detect when the provider has stopped
  // streaming (audio gone quiet) — `assistantSpeechEndsAt` alone is the
  // playback estimate for audio already received, which underestimates while a
  // closing line is still being rendered chunk-by-chunk after the text send
  // resolved. Without tracking arrival activity, the drain reads a near-empty
  // playback clock and tears the call down mid-closing.
  let lastAssistantAudioAt = 0;
  // Wall-clock of the most recent real-turn TTS text send (greeting, streamed
  // reply tail, or one-shot reply). The drain treats this as "a render is
  // pending": it waits for audio to actually start arriving for this send
  // before trusting the quiescence/playback clocks, so a provider's
  // text-sent→first-audio latency can't look like an already-drained stream.
  let lastTtsSendAt = 0;
  // Filler-phrase state (Boardy-style "the pause is character, not lag").
  // `fillerTimer` is the scheduled-but-not-yet-fired filler trigger.
  // `fillerActive` is true once a filler has been sent to TTS for the current
  // turn and not yet superseded by the real assistant audio. `fillerToken`
  // invalidates any in-flight timer if a new turn commits before the previous
  // filler logic resolves (token mismatch → skip).
  let fillerTimer: ReturnType<typeof setTimeout> | null = null;
  let fillerActive = false;
  let fillerToken = 0;
  const fillerPhrases = (options.fillerPhrases ?? []).filter(
    (p): p is string => typeof p === "string" && p.trim().length > 0,
  );
  const fillerDelayMs = options.fillerDelayMs ?? 250;
  // Minimum word count an STT partial must reach before barge-in cancels
  // the in-flight TTS. Default 1 keeps backwards-compat. Phone routes
  // typically set 2 — live-test 2026-05-27 had single-word partials
  // ("you", "am i") cutting the bot off mid-question.
  const bargeInMinPartialWords = Math.max(
    1,
    options.bargeInMinPartialWords ?? 1,
  );
  // P4: when on, a pure listening cue ("mm-hm", "yeah", "got it") spoken WHILE
  // the assistant is talking does not interrupt it (and is dropped so it never
  // becomes the caller's next turn). `backchannelSuppressedAt` timestamps the
  // last in-speech cue we suppressed; handleFinal drops the matching final only
  // within BACKCHANNEL_DROP_WINDOW_MS so a stale flag can never swallow a genuine
  // "yeah" answer spoken later (after the assistant has finished).
  const backchannelBargeInGuard = options.backchannelBargeInGuard ?? false;
  let backchannelSuppressedAt: number | null = null;
  // Latency Theater (content-aware filler): when the host wires `fillerFor`,
  // we race a per-turn cheap LLM call against `fillerForTimeoutMs` and
  // prefer its output over a random static phrase. The static phrases stay
  // wired as the fallback so a slow / failing acknowledgement call never
  // costs you a filler entirely.
  const fillerFor = options.fillerFor;
  const fillerForTimeoutMs = options.fillerForTimeoutMs ?? 600;
  const currentTurnAudio: BufferedAudioChunk[] = [];
  const pendingUserAttachments: import("./agent").VoiceAgentMessageAttachment[] =
    [];
  let fallbackAttemptsForCurrentTurn = 0;
  let fallbackReplayAudioMsForCurrentTurn = 0;

  const amdDetector = options.amd;
  let amdEvaluationTimer: ReturnType<typeof setInterval> | null = null;
  let amdFired = false;
  let amdFirstAudioAt: number | undefined;
  let amdLastTurnCommitAt: number | undefined;
  let amdLastAudioLevel: number | undefined;

  const clearAmdEvaluationTimer = () => {
    if (amdEvaluationTimer) {
      clearInterval(amdEvaluationTimer);
      amdEvaluationTimer = null;
    }
  };

  const evaluateAmd = async () => {
    if (!amdDetector || amdFired) {
      return;
    }
    let snapshot: TSession;
    try {
      snapshot = await readSession();
    } catch {
      return;
    }
    const now = Date.now();
    const verdict = await Promise.resolve(
      amdDetector.evaluate({
        api,
        audioLevel: amdLastAudioLevel,
        elapsedSinceFirstAudioMs:
          amdFirstAudioAt === undefined ? 0 : now - amdFirstAudioAt,
        elapsedSinceLastTurnCommitMs:
          amdLastTurnCommitAt === undefined ? 0 : now - amdLastTurnCommitAt,
        partialTranscript: snapshot.currentTurn.partialText,
        session: snapshot,
        transcripts: [
          ...snapshot.transcripts,
          ...snapshot.currentTurn.transcripts,
        ],
      }),
    );
    if (!verdict || amdFired) {
      return;
    }
    amdFired = true;
    clearAmdEvaluationTimer();
    try {
      await api.markVoicemail({
        metadata: verdict.metadata,
      });
    } catch (error) {
      logger.warn("voice amd markVoicemail failed", {
        error: toError(error).message,
        sessionId: options.id,
      });
    }
  };

  const startAmdEvaluationTimer = () => {
    if (!amdDetector || amdEvaluationTimer || amdFired) {
      return;
    }
    const intervalMs = amdDetector.intervalMs ?? 1_000;
    amdEvaluationTimer = setInterval(() => {
      void evaluateAmd();
    }, intervalMs);
  };

  const callSilenceTimeoutMs =
    options.callSilenceTimeoutMs && options.callSilenceTimeoutMs > 0
      ? options.callSilenceTimeoutMs
      : undefined;
  let callSilenceWatchdog: ReturnType<typeof setTimeout> | null = null;
  let callSilenceFired = false;
  const clearCallSilenceWatchdog = () => {
    if (callSilenceWatchdog) {
      clearTimeout(callSilenceWatchdog);
      callSilenceWatchdog = null;
    }
  };
  const fireCallSilenceTimeout = () => {
    callSilenceWatchdog = null;
    if (callSilenceFired) {
      return;
    }
    callSilenceFired = true;
    void api.close("silence-timeout");
  };
  const kickCallSilenceWatchdog = () => {
    if (callSilenceTimeoutMs === undefined || callSilenceFired) {
      return;
    }
    // A caller-paused session is INTENTIONALLY silent — no deadline may arm.
    if (callerPaused) {
      return;
    }
    clearCallSilenceWatchdog();
    callSilenceWatchdog = setTimeout(
      fireCallSilenceTimeout,
      callSilenceTimeoutMs,
    );
  };

  // ── Stuck-call graceful-close watchdog ─────────────────────────────────────
  // Distinct from callSilence (which hard-closes on TOTAL silence without saving):
  // this fires when a LIVE call makes no CALLER-side progress for `afterMs` — no
  // committed turn and no user partial transcript — which is the wedged/deaf case
  // (STT permanently deaf, or the caller walked away). On fire it speaks a warm
  // sign-off and COMPLETES the session (disposition "completed") so onComplete
  // still persists the result. Deliberately NOT reset by the assistant's own
  // speech, so repeated STT-recovery re-prompts can't keep deferring it forever.
  const stuckCloseConfig = options.stuckCallClose;
  const stuckCloseAfterMs =
    stuckCloseConfig && stuckCloseConfig.afterMs > 0
      ? stuckCloseConfig.afterMs
      : undefined;
  let stuckCloseWatchdog: ReturnType<typeof setTimeout> | null = null;
  let stuckCloseFired = false;
  let assistantTurnInProgress = false;
  const clearStuckCloseWatchdog = () => {
    if (stuckCloseWatchdog) {
      clearTimeout(stuckCloseWatchdog);
      stuckCloseWatchdog = null;
    }
  };
  const fireStuckClose = () => {
    stuckCloseWatchdog = null;
    if (stuckCloseFired) {
      return;
    }
    // Caller-idle time must not include time Voice itself spends generating or
    // speaking the response. In particular, route.onTurn can legitimately run
    // longer than this deadline (or hit its own hard timeout). Closing as soon
    // as that work leaves the serial queue cuts off an active conversation.
    if (assistantTurnInProgress) {
      stuckCloseWatchdog = setTimeout(fireStuckClose, stuckCloseAfterMs);

      return;
    }
    void runSerial("stuck-call-close", async () => {
      const snapshot = await readSession();
      if (
        snapshot.status === "completed" ||
        snapshot.status === "failed" ||
        snapshot.call?.endedAt
      ) {
        return;
      }
      const { lastSpeechAt, lastTranscriptAt } = snapshot.currentTurn;
      // A prior timer can already be queued when a fresh partial resets the
      // watchdog. Re-check authoritative transcript progress after entering the
      // serial section so that stale callback cannot close a caller who is
      // actively delivering a long answer.
      if (
        lastTranscriptAt !== undefined &&
        stuckCloseAfterMs !== undefined &&
        Date.now() - lastTranscriptAt < stuckCloseAfterMs
      ) {
        kickStuckCloseWatchdog();

        return;
      }
      stuckCloseFired = true;
      const reason = `no caller progress for ${stuckCloseAfterMs}ms`;
      const sttDeafConfirmed =
        sttDeafConfirmedAt > 0 &&
        (lastTranscriptAt === undefined ||
          sttDeafConfirmedAt > lastTranscriptAt);
      const diagnostic = {
        action: "stuck-call-close",
        classification: sttDeafConfirmed ? "stt-deaf" : "caller-idle",
        lastAudioAt: snapshot.currentTurn.lastAudioAt,
        lastSpeechAt,
        lastTranscriptAt,
        reason,
        turnCount: snapshot.turns.length,
      };
      // Confirmed STT deafness was already reported by the health watchdog at
      // the point it forced a reconnect. The eventual graceful close is an
      // outcome, not a second error. Brief untranscribed energy is caller-idle.
      await appendTrace({
        payload: diagnostic,
        session: snapshot,
        type: "call.lifecycle",
      });
      if (stuckCloseConfig?.line) {
        await speakResolvedLine(stuckCloseConfig.line, snapshot);
      }
      await completeInternal(undefined, {
        disposition: "completed",
        invokeOnComplete: stuckCloseConfig?.invokeOnComplete,
        reason: stuckCloseConfig?.reason ?? "stuck-call-close",
      });
    });
  };
  const kickStuckCloseWatchdog = () => {
    if (stuckCloseAfterMs === undefined || stuckCloseFired) {
      return;
    }
    // A caller-paused session is INTENTIONALLY silent — no deadline may arm.
    if (callerPaused) {
      return;
    }
    clearStuckCloseWatchdog();
    stuckCloseWatchdog = setTimeout(fireStuckClose, stuckCloseAfterMs);
  };

  // ── Idle re-prompt watchdog ────────────────────────────────────────────────
  // Before a silent call is given up on (stuckCallClose), gently re-engage: when
  // the caller makes no progress (no committed turn / user partial) for
  // `afterMs`, the assistant speaks a nudge and the close deadline is pushed out,
  // up to `maxReprompts` times. Caller speech resets the budget; assistant speech
  // does NOT (so this can only extend a bounded amount). Mirrors the
  // stuckCallClose reset points so the two share the same "caller progress" signal.
  const idleRepromptConfig = options.idleReprompt;
  const idleRepromptAfterMs =
    idleRepromptConfig && idleRepromptConfig.afterMs > 0
      ? idleRepromptConfig.afterMs
      : undefined;
  const idleRepromptMax = Math.max(1, idleRepromptConfig?.maxReprompts ?? 1);
  let idleRepromptsUsed = 0;
  let idleRepromptWatchdog: ReturnType<typeof setTimeout> | null = null;
  const clearIdleRepromptWatchdog = () => {
    if (idleRepromptWatchdog) {
      clearTimeout(idleRepromptWatchdog);
      idleRepromptWatchdog = null;
    }
  };
  // resetBudget=true on genuine caller progress (so a later idle gets fresh
  // nudges); the nudge's own restart passes false so the budget actually depletes.
  const kickIdleRepromptWatchdog = (resetBudget = false) => {
    if (idleRepromptAfterMs === undefined) {
      return;
    }
    if (resetBudget) {
      idleRepromptsUsed = 0;
    }
    clearIdleRepromptWatchdog();
    // A caller-paused session is INTENTIONALLY silent — never nudge it.
    if (callerPaused) {
      return;
    }
    if (idleRepromptsUsed >= idleRepromptMax) {
      return;
    }
    idleRepromptWatchdog = setTimeout(() => {
      idleRepromptWatchdog = null;
      if (
        idleRepromptConfig === undefined ||
        idleRepromptsUsed >= idleRepromptMax
      ) {
        return;
      }
      void runSerial("idle-reprompt", async () => {
        const snapshot = await readSession();
        if (
          snapshot.status === "completed" ||
          snapshot.status === "failed" ||
          snapshot.call?.endedAt
        ) {
          return;
        }
        idleRepromptsUsed += 1;
        await speakResolvedLine(idleRepromptConfig.line, snapshot);
        // The nudge is an active re-engagement attempt — push the give-up
        // deadline out so the caller has time to respond, then re-arm for the
        // next nudge (or, once the budget is spent, let stuckCallClose end it).
        kickStuckCloseWatchdog();
        kickIdleRepromptWatchdog();
      });
    }, idleRepromptAfterMs);
  };

  // ── Caller-driven pause ────────────────────────────────────────────────────
  // A REAL pause, not "hang up and resume later": the session stays live
  // (socket, state, transcript) but every idle/silence watchdog above is
  // suspended and turn processing is skipped, so a paused caller is never
  // nudged ("still there?") or hung up on. The client stops sending mic audio
  // while paused; on resume the next audio packet re-opens STT via the normal
  // reconnect path. Bounded by pauseMaxMs — past it the session closes
  // gracefully ("pause-timeout"): completed turns are already durably
  // persisted, so the host's draft/resume flow takes over from there.
  const PAUSE_MAX_MS_DEFAULT = 600_000;
  const pauseMaxMs =
    options.pause?.maxMs && options.pause.maxMs > 0
      ? options.pause.maxMs
      : PAUSE_MAX_MS_DEFAULT;
  let callerPaused = false;
  let pauseTimeout: ReturnType<typeof setTimeout> | null = null;
  const clearPauseTimeout = () => {
    if (pauseTimeout) {
      clearTimeout(pauseTimeout);
      pauseTimeout = null;
    }
  };
  const schedulePauseTimeout = (remainingMs: number) => {
    clearPauseTimeout();
    pauseTimeout = setTimeout(() => {
      pauseTimeout = null;
      void api.close("pause-timeout");
    }, remainingMs);
  };
  const pauseInternal = async () => {
    if (callerPaused) {
      return;
    }
    const snapshot = await readSession();
    if (
      snapshot.status === "completed" ||
      snapshot.status === "failed" ||
      snapshot.call?.endedAt
    ) {
      return;
    }
    callerPaused = true;
    clearCallSilenceWatchdog();
    clearStuckCloseWatchdog();
    clearIdleRepromptWatchdog();
    clearAmdEvaluationTimer();
    const pausedAt = Date.now();
    const expiresAt = pausedAt + pauseMaxMs;
    snapshot.pause = { expiresAt, pausedAt };
    snapshot.lastActivityAt = pausedAt;
    await store.set(options.id, snapshot);
    schedulePauseTimeout(pauseMaxMs);
    await appendTrace({
      payload: {
        action: "call.paused",
        expiresAt,
        maxMs: pauseMaxMs,
      },
      session: snapshot,
      type: "call.lifecycle",
    });
  };
  const resumeInternal = async () => {
    if (!callerPaused) {
      return;
    }
    callerPaused = false;
    clearPauseTimeout();
    kickCallSilenceWatchdog();
    kickStuckCloseWatchdog();
    kickIdleRepromptWatchdog(true);
    startAmdEvaluationTimer();
    const snapshot = await readSession();
    snapshot.pause = undefined;
    snapshot.lastActivityAt = Date.now();
    await store.set(options.id, snapshot);
    await appendTrace({
      payload: {
        action: "call.resumed",
      },
      session: snapshot,
      type: "call.lifecycle",
    });
  };

  const recordingConfig = options.recording
    ? { ...options.recording }
    : undefined;
  const capture =
    recordingConfig && recordingConfig.synthetic !== true
      ? takeRecordingPermit(recordingConfig.permit, options.id)
      : undefined;

  const recordingChannels = new Set<"assistant" | "user">(
    capture?.channels ?? recordingConfig?.channels ?? ["assistant", "user"],
  );
  const recordingMaxBytes =
    recordingConfig?.maxBytesPerChannel ?? 50 * 1024 * 1024;
  const recordingBuffers: Record<"assistant" | "user", Uint8Array[]> = {
    assistant: [],
    user: [],
  };
  const recordingByteTotals: Record<"assistant" | "user", number> = {
    assistant: 0,
    user: 0,
  };
  const recordingFormats: Partial<Record<"assistant" | "user", AudioFormat>> =
    {};
  const recordingStartedAt = Date.now();
  let assistantRecordingEndsAtMs = 0;
  let recordingPersisted = false;
  let monitor: ReturnType<typeof setInterval> | undefined;
  const clearCapture = () => {
    clearInterval(monitor);
    capture?.signal.removeEventListener("abort", discard);
    for (const channel of recordingChannels) {
      for (const bytes of recordingBuffers[channel]) bytes.fill(0);
      recordingBuffers[channel] = [];
      recordingByteTotals[channel] = 0;
    }
  };
  function discard() {
    if (recordingPersisted) return;
    recordingPersisted = true;
    clearCapture();
    if (capture)
      void capture
        .fail()
        .catch(() =>
          logger.warn("Recording audit pending", { sessionId: options.id }),
        );
  }
  if (capture) {
    capture.signal.addEventListener("abort", discard, { once: true });
    const valid = () => capture.channels.every(capture.check);
    if (
      !valid() ||
      !Number.isSafeInteger(recordingMaxBytes) ||
      recordingMaxBytes < 2 ||
      recordingMaxBytes > 50 * 1024 * 1024 ||
      (recordingChannels.has("user") && !recordingConfig?.userInputFormat)
    )
      discard();
    else {
      monitor = setInterval(() => {
        if (!valid()) discard();
      }, 1000);
      monitor.unref?.();
    }
  }
  const captureRecordingChunk = (
    channel: "assistant" | "user",
    bytes: Uint8Array,
    format: AudioFormat,
  ) => {
    if (!recordingConfig || recordingPersisted) {
      return;
    }
    if (!recordingChannels.has(channel)) {
      return;
    }
    const prior = recordingFormats[channel];
    if (
      (capture && !capture.check(channel)) ||
      format.container !== "raw" ||
      format.encoding !== "pcm_s16le" ||
      ![1, 2].includes(format.channels) ||
      !Number.isSafeInteger(format.sampleRateHz) ||
      format.sampleRateHz < 1 ||
      format.sampleRateHz > 384000 ||
      !bytes.length ||
      bytes.length % (2 * format.channels) ||
      (prior &&
        (prior.sampleRateHz !== format.sampleRateHz ||
          prior.channels !== format.channels)) ||
      recordingBuffers[channel].length >= 100000
    ) {
      discard();
      return;
    }
    const currentTotal = recordingByteTotals[channel];
    const bytesPerSample = 2 * format.channels;
    const bytesPerSecond = format.sampleRateHz * bytesPerSample;
    let chunkStartMs = (currentTotal / bytesPerSecond) * 1_000;
    if (channel === "assistant" || currentTotal === 0) {
      const wallClockOffsetMs = Math.max(0, Date.now() - recordingStartedAt);
      chunkStartMs =
        channel === "assistant"
          ? Math.max(wallClockOffsetMs, assistantRecordingEndsAtMs)
          : wallClockOffsetMs;
      const targetByteOffset =
        Math.floor((chunkStartMs * bytesPerSecond) / 1_000 / bytesPerSample) *
        bytesPerSample;
      const silenceByteLength = Math.min(
        Math.max(0, targetByteOffset - currentTotal),
        recordingMaxBytes - currentTotal,
      );
      if (silenceByteLength > 0) {
        recordingBuffers[channel].push(new Uint8Array(silenceByteLength));
        recordingByteTotals[channel] += silenceByteLength;
      }
      if (channel === "assistant") {
        assistantRecordingEndsAtMs =
          chunkStartMs + (bytes.byteLength / bytesPerSecond) * 1_000;
      }
    }
    if (recordingByteTotals[channel] + bytes.length > recordingMaxBytes) {
      discard();
      return;
    }
    recordingBuffers[channel].push(new Uint8Array(bytes));
    recordingByteTotals[channel] += bytes.length;
    recordingFormats[channel] = { ...format };
    return { byteLength: bytes.length, startMs: chunkStartMs };
  };

  const pruneTurnAudio = () => {
    const replayWindowMs =
      sttFallback?.replayWindowMs ?? DEFAULT_FALLBACK_REPLAY_MS;
    const cutoffAt = Date.now() - replayWindowMs;
    let index = 0;

    while (
      index < currentTurnAudio.length &&
      currentTurnAudio[index]!.recordedAt < cutoffAt
    ) {
      index += 1;
    }

    if (index > 0) {
      currentTurnAudio.splice(0, index);
    }
  };

  const pushTurnAudio = (audio: AudioChunk) => {
    const chunk =
      audio instanceof ArrayBuffer
        ? new Uint8Array(audio.slice(0))
        : new Uint8Array(
            audio.buffer.slice(
              audio.byteOffset,
              audio.byteOffset + audio.byteLength,
            ),
          );

    currentTurnAudio.push({
      chunk,
      recordedAt: Date.now(),
    });

    pruneTurnAudio();
  };

  const getFallbackWindowAudio = () => {
    if (!sttFallback?.adapter) {
      return [];
    }

    pruneTurnAudio();

    return currentTurnAudio.map((audio) => audio.chunk);
  };

  // The current turn's buffered user audio (PCM, oldest→newest) + its format, for
  // an audio-based semantic turn detector. Undefined when nothing's buffered.
  const turnAudioInputFormat =
    recordingConfig?.userInputFormat ??
    options.realtimeInputFormat ??
    DEFAULT_REALTIME_FORMAT;
  const getTurnAudioForDetector = () => {
    if (
      (!options.semanticTurnDetector && !options.bargeInDetector) ||
      currentTurnAudio.length === 0
    ) {
      return { turnAudio: undefined, turnAudioFormat: undefined };
    }
    const turnAudio = currentTurnAudio.map((audio) => {
      const c = audio.chunk;

      return c instanceof ArrayBuffer
        ? new Uint8Array(c)
        : new Uint8Array(c.buffer, c.byteOffset, c.byteLength);
    });

    return { turnAudio, turnAudioFormat: turnAudioInputFormat };
  };

  const clearSilenceTimer = () => {
    if (!silenceTimer) {
      return;
    }

    clearTimeout(silenceTimer);
    silenceTimer = null;
    pendingCommitReason = null;
  };

  const getVendorCommitDelayMs = () => {
    if (
      turnDetection.silenceMs < EXTENDED_VENDOR_COMMIT_SILENCE_THRESHOLD_MS ||
      turnDetection.transcriptStabilityMs <
        EXTENDED_VENDOR_COMMIT_SILENCE_THRESHOLD_MS
    ) {
      return turnDetection.transcriptStabilityMs;
    }

    return Math.max(
      turnDetection.transcriptStabilityMs,
      Math.min(MAX_VENDOR_COMMIT_GRACE_MS, turnDetection.silenceMs * 2),
    );
  };

  const send = async (message: VoiceServerMessage) => {
    try {
      await Promise.resolve(socket.send(JSON.stringify(message)));
    } catch (error) {
      logger.warn("voice socket send failed", {
        error: toError(error).message,
        sessionId: options.id,
        type: message.type,
      });
    }
  };

  const sendCallLifecycle = async (session: TSession) => {
    const event = getLatestCallLifecycleEvent(session);
    if (!event) {
      return;
    }

    await send({
      event,
      sessionId: options.id,
      type: "call_lifecycle",
    });
  };

  const sendReplay = async (session: TSession) => {
    await send({
      assistantTexts: session.turns.flatMap((turn) =>
        turn.assistantText ? [turn.assistantText] : [],
      ),
      call: session.call,
      partial: session.currentTurn.partialText,
      scenarioId: session.scenarioId,
      sessionId: options.id,
      sessionMetadata:
        session.metadata && typeof session.metadata === "object"
          ? session.metadata
          : undefined,
      status: session.status,
      turns: session.turns,
      type: "replay",
    });
  };

  const runHandoff = async (input: {
    action: "escalate" | "no-answer" | "transfer" | "voicemail";
    metadata?: Record<string, unknown>;
    reason?: string;
    result?: TResult;
    session: TSession;
    target?: string;
  }) => {
    const queuedDelivery = options.handoff?.deliveryQueue
      ? createVoiceHandoffDeliveryRecord({
          action: input.action,
          context: options.context,
          metadata: input.metadata,
          reason: input.reason,
          result: input.result,
          session: input.session,
          target: input.target,
        })
      : undefined;
    if (queuedDelivery) {
      await options.handoff?.deliveryQueue?.set(
        queuedDelivery.id,
        queuedDelivery,
      );
    }
    if (options.handoff?.enqueueOnly) {
      return;
    }

    const result = await deliverVoiceHandoff({
      config: options.handoff,
      handoff: {
        action: input.action,
        api,
        context: options.context,
        metadata: input.metadata,
        reason: input.reason,
        result: input.result,
        session: input.session,
        target: input.target,
      },
    });
    if (!result) {
      return;
    }
    if (queuedDelivery) {
      const updatedDelivery = applyVoiceHandoffDeliveryResult(
        queuedDelivery,
        result,
      );
      await options.handoff?.deliveryQueue?.set(
        updatedDelivery.id,
        updatedDelivery,
      );
    }

    await appendTrace({
      metadata: input.metadata,
      payload: {
        ...result,
        reason: input.reason,
        target: input.target,
      },
      session: input.session,
      type: "call.handoff",
    });
  };

  const readSession = async () => store.getOrCreate(options.id);

  const writeSession = async (mutate: (session: TSession) => void) => {
    const session = await store.getOrCreate(options.id);
    mutate(session);
    await store.set(options.id, session);

    return session;
  };

  const runSerial = <T>(
    phase: string,
    operation: () => Promise<T> | T,
  ): Promise<T> => {
    const result = operationQueue.then(async () => {
      logger.debug("voice session operation", {
        phase,
        sessionId: options.id,
      });

      return await operation();
    });

    operationQueue = result.then(
      () => undefined,
      () => undefined,
    );

    return result;
  };

  // Assistant audio delivery runs on its OWN serial chain, NOT the main
  // operationQueue. Routing audio through `runSerial` starves it behind the
  // turn-commit op that produced it: for a normal turn the audio merely bursts
  // out once the turn resolves, but a graceful complete runs the closing-drain
  // INSIDE that op, so the closing audio can never arrive in time to be drained
  // and the call tears down mid-"goodbye". A dedicated chain keeps chunks
  // strictly ordered relative to each other while letting them flow
  // concurrently with turn control (also why normal replies now stream in
  // real time instead of bursting after the turn).
  let assistantAudioQueue: Promise<void> = Promise.resolve();
  const runAudioSerial = (operation: () => Promise<void> | void): void => {
    const next = assistantAudioQueue.then(operation);
    assistantAudioQueue = next.then(
      () => undefined,
      () => undefined,
    );
  };

  const closeAdapter = async (reason?: string) => {
    if (!sttSession) {
      return;
    }

    const activeSession = sttSession;
    sttSession = null;
    activeAdapterGeneration = 0;

    try {
      await activeSession.close(reason);
    } catch (error) {
      logger.warn("voice stt close failed", {
        error: toError(error).message,
        sessionId: options.id,
      });
    }
  };

  const closeTTSSession = async (reason?: string) => {
    const activeSession = ttsSession;
    ttsSession = null;
    ttsSessionPromise = null;
    activeTTSTurnId = undefined;

    if (!activeSession) {
      return;
    }

    try {
      await activeSession.close(reason);
    } catch (error) {
      logger.warn("voice tts adapter close failed", {
        error: toError(error).message,
        reason,
        sessionId: options.id,
      });
    }
  };

  const persistRecordings = async () => {
    if (!recordingConfig || recordingPersisted) {
      return;
    }
    recordingPersisted = true;
    const tracks = Array.from(recordingChannels).flatMap((channel) => {
      const format = recordingFormats[channel];
      if (!format || !recordingByteTotals[channel]) return [];
      const pcm = new Uint8Array(recordingByteTotals[channel]);
      let offset = 0;
      for (const chunk of recordingBuffers[channel]) {
        pcm.set(chunk, offset);
        offset += chunk.length;
      }
      return [{ pcm, channel, format }];
    });
    clearCapture();
    let ok = false;
    try {
      if (capture) await capture.finish(tracks);
      else if (recordingConfig.synthetic === true)
        for (const { pcm, channel, format } of tracks)
          await recordingConfig.store.put({
            audioBytes: pcm,
            capturedAt: recordingStartedAt,
            channel,
            format,
            durationMs: computePcmDurationMs(pcm.length, format),
            sessionId: options.id,
          });
      ok = true;
    } catch {
      if (capture)
        await capture
          .fail()
          .catch(() =>
            logger.warn("Recording audit pending", { sessionId: options.id }),
          );
    } finally {
      if (capture) for (const t of tracks) t.pcm.fill(0);
    }
    for (const { channel, format, pcm } of tracks)
      try {
        await appendTrace({
          payload: {
            channel,
            durationMs: computePcmDurationMs(pcm.length, format),
            sessionId: options.id,
            sizeBytes: pcm.length,
          },
          type: ok ? "recording.ready" : "recording.failed",
        });
      } catch {
        logger.warn("Recording trace unavailable", { sessionId: options.id });
      }
  };

  const finalizeCostReport = async (session: TSession) => {
    if (!options.costAccountant) {
      return;
    }
    const lifecycle = session.call;
    if (lifecycle?.startedAt && lifecycle.endedAt) {
      const durationMs = Math.max(0, lifecycle.endedAt - lifecycle.startedAt);
      const minutes = durationMs / 60_000;
      if (minutes > 0) {
        options.costAccountant.recordTelephony({
          minutes,
          provider: options.costTelephony?.provider,
        });
      }
    }
    const breakdown = options.costAccountant.snapshot();
    await appendTrace({
      payload: {
        ...breakdown,
        sessionId: options.id,
      },
      session,
      type: "cost.ready",
    });
  };

  const cancelActiveTTS = async (reason: string) => {
    const activeSession = ttsSession;
    const cancelledTurnId = activeTTSTurnId;
    if (!activeSession || cancelledTurnId === undefined) {
      return;
    }
    activeTTSTurnId = undefined;
    // Barged-in audio won't finish playing — drop the pending playback estimate
    // so a later graceful complete doesn't wait on speech that got cut off.
    assistantSpeechEndsAt = Date.now();
    // Trace the cancel BEFORE doing the work so it lands even if the
    // adapter close hangs. Hosts use this to diagnose "got cut off
    // mid-question" complaints — the `reason` ("barge-in",
    // "filler-superseded", "barge-in clear") is the smoking gun.
    void appendTurnLatencyStage({
      metadata: { reason },
      stage: "tts_canceled",
      turnId: cancelledTurnId,
    }).catch(() => {});
    // Flush whatever is already buffered downstream (e.g. a telephony carrier's
    // outbound audio) so barge-in silences the assistant for the caller
    // immediately — even if the TTS adapter itself can't be cancelled.
    void Promise.resolve(socket.clear?.()).catch(() => {});
    if (!ttsAdapterSessionCanCancel(activeSession)) {
      return;
    }
    try {
      await activeSession.cancel(reason);
    } catch (error) {
      logger.warn("voice tts adapter cancel failed", {
        error: toError(error).message,
        reason,
        sessionId: options.id,
        turnId: cancelledTurnId,
      });
    }
    // RESET THE SHARED TTS SESSION after a barge-in cancel. Several adapters
    // (notably Deepgram Aura's streaming HTTP impl) leave the post-cancel
    // session in a state where the NEXT send() silently hangs forever — no
    // chunks, no errors. Closing the session + clearing the cache forces
    // ensureTTSSession() to open a fresh session for the next turn, which is
    // a clean state. Costs ~50-100ms of session-open latency on the next
    // turn vs total dead air; clear win.
    // Diagnosed 2026-05-27 live: Turn 1 worked, Turn 2 silent after barge-in;
    // see project_voice_tester_outbound_mode.md.
    try {
      ttsSession = null;
      ttsSessionPromise = null;
      await activeSession.close("post-cancel-reset");
    } catch (error) {
      logger.warn("voice tts adapter close-after-cancel failed", {
        error: toError(error).message,
        reason,
        sessionId: options.id,
      });
    }
  };

  const sendAssistantAudio = async (
    chunk: AudioChunk,
    input: {
      format: AudioFormat;
      receivedAt: number;
    },
  ) => {
    const normalizedChunk =
      chunk instanceof Uint8Array
        ? new Uint8Array(chunk)
        : chunk instanceof ArrayBuffer
          ? new Uint8Array(chunk.slice(0))
          : new Uint8Array(
              chunk.buffer.slice(
                chunk.byteOffset,
                chunk.byteOffset + chunk.byteLength,
              ),
            );

    const recordingChunk = captureRecordingChunk(
      "assistant",
      normalizedChunk,
      input.format,
    );
    kickCallSilenceWatchdog();

    await send({
      chunkBase64: encodeBase64(normalizedChunk),
      format: input.format,
      receivedAt: input.receivedAt,
      turnId: activeTTSTurnId,
      type: "audio",
    });
    // Extend the estimated playback-end clock by this chunk's real-time
    // duration. raw pcm_s16le = 2 bytes/sample; a/mulaw = 1 byte/sample.
    const bytesPerSample = input.format.encoding === "pcm_s16le" ? 2 : 1;
    const bytesPerSecond =
      input.format.sampleRateHz * input.format.channels * bytesPerSample;
    if (bytesPerSecond > 0) {
      const chunkMs = (normalizedChunk.byteLength / bytesPerSecond) * 1000;
      assistantSpeechEndsAt =
        Math.max(assistantSpeechEndsAt, Date.now()) + chunkMs;
    }
    // Mark that audio is still actively arriving so the graceful-complete drain
    // can tell "provider still streaming the closing" from "stream finished".
    lastAssistantAudioAt = Date.now();
    if (activeTTSTurnId) {
      await appendTurnLatencyStage({
        at: input.receivedAt,
        metadata: recordingChunk
          ? {
              recordingByteLength: recordingChunk.byteLength,
              recordingStartMs: recordingChunk.startMs,
            }
          : undefined,
        stage: "assistant_audio_received",
        turnId: activeTTSTurnId,
      });
    }
  };

  const scheduleTurnCommit = (
    delayMs: number,
    reason: VoiceEndOfTurnEvent["reason"],
    reset = true,
  ) => {
    if (!reset && silenceTimer) {
      return;
    }

    if (reset) {
      clearSilenceTimer();
    }

    pendingCommitReason = reason;
    silenceTimer = setTimeout(() => {
      silenceTimer = null;
      pendingCommitReason = null;
      void runScheduledCommit(reason);
    }, delayMs);
  };

  // P3: discard any stored speculation (aborting its in-flight model call) and
  // allow the next pause to speculate.
  const clearSpeculation = () => {
    speculation?.controller.abort();
    speculation = null;
    speculationAttempted = false;
  };

  // P3: kick off the route's speculate hook on the caller's utterance-so-far and
  // STORE THE PROMISE (don't await) — onTurn adopts it at commit if the text
  // still matches. Pure: the route generates text only; we never play it here.
  const runSpeculation = async () => {
    if (!options.route.speculate || speculation) {
      return;
    }
    const session = await readSession();
    const pendingText = buildTurnText(
      session.currentTurn.transcripts,
      session.currentTurn.partialText,
      {
        partialEndedAtMs: session.currentTurn.partialEndedAt,
        partialStartedAtMs: session.currentTurn.partialStartedAt,
      },
    );
    if (!pendingText) {
      return;
    }
    const provisionalTurn: VoiceTurnRecord<TResult> = {
      committedAt: Date.now(),
      id: createId(),
      text: pendingText,
      transcripts: session.currentTurn.transcripts,
    };
    const speculate = options.route.speculate;
    const controller = new AbortController();
    const promise = Promise.resolve(
      speculate({
        api,
        context: options.context,
        session,
        turn: provisionalTurn,
        signal: controller.signal,
      }),
    )
      // No per-speculation log here: many speculations are wasted (mid-utterance
      // pauses / divergence) and would flood the journal. The outcomes that
      // actually shape a call ARE logged — a reuse is recorded at commit
      // (p3.adopted-speculation timing + the route's "reused eager reply"), and
      // every turn's latency/text is in the per-turn diag + the call transcript.
      .then((result) =>
        result && result.text.trim() ? { text: result.text } : null,
      )
      .catch((error) => {
        // A speculation failure is non-fatal — the turn regenerates — but it IS
        // worth surfacing (a recurring error would silently kill the latency win).
        console.info(
          `[voice][p3] speculate error session=${session.id}: ${error instanceof Error ? error.message : String(error)}`,
        );

        return null;
      });
    speculation = { controller, pendingText, promise };
  };

  const scheduleSilenceCommit = (
    delayMs = adaptiveSilenceMs(),
    reset = true,
  ) => {
    scheduleTurnCommit(delayMs, "silence", reset);
  };

  // The silence window is now adaptive (see adaptiveSilenceMs): the detector's
  // completion-confidence already lengthens the wait for a mid-thought pause and
  // shortens it when the caller is clearly done, so the timer firing IS the
  // decision — no separate binary veto/defer loop.
  const runScheduledCommit = async (reason: VoiceEndOfTurnEvent["reason"]) => {
    await api.commitTurn(reason);
  };

  const requestTurnCommit = async (reason: VoiceEndOfTurnEvent["reason"]) => {
    const session = await readSession();
    const text = buildTurnText(
      session.currentTurn.transcripts,
      session.currentTurn.partialText,
      {
        partialEndedAtMs: session.currentTurn.partialEndedAt,
        partialStartedAtMs: session.currentTurn.partialStartedAt,
      },
    );

    if (!text) {
      return;
    }

    const transcriptStabilityAge =
      session.currentTurn.lastTranscriptAt !== undefined
        ? Date.now() - session.currentTurn.lastTranscriptAt
        : undefined;

    if (reason === "vendor") {
      scheduleTurnCommit(getVendorCommitDelayMs(), reason);

      return;
    }

    if (
      reason !== "manual" &&
      typeof transcriptStabilityAge === "number" &&
      transcriptStabilityAge < turnDetection.transcriptStabilityMs
    ) {
      scheduleTurnCommit(
        turnDetection.transcriptStabilityMs - transcriptStabilityAge,
        reason,
      );

      return;
    }

    await commitTurnInternal(reason);
  };

  const failInternal = async (error: unknown, code?: string) => {
    clearSilenceTimer();
    let didFail = false;

    const session = await writeSession((currentSession) => {
      // Completed and failed are both terminal. A provider can deliver a late
      // error after its stream has been closed; never rewrite a successfully
      // completed call as failed or emit a second terminal lifecycle event.
      if (
        currentSession.status === "completed" ||
        currentSession.status === "failed"
      ) {
        return;
      }

      didFail = true;
      currentSession.lastActivityAt = Date.now();
      currentSession.status = "failed";
      if (!currentSession.call?.endedAt) {
        pushCallLifecycleEvent(currentSession, {
          disposition: "failed",
          reason: toError(error).message,
          type: "end",
        });
      }
    });
    if (!didFail) {
      return;
    }
    const resolvedError = toError(error);
    recordVoiceFailure("calls", code ?? "failed", resolvedError);
    await appendTrace({
      payload: {
        ...(code === undefined ? {} : { code }),
        error: resolvedError.message,
        recoverable: false,
      },
      session,
      type: "session.error",
    });
    await appendTrace({
      payload: {
        disposition: "failed",
        reason: resolvedError.message,
        type: "end",
      },
      session,
      type: "call.lifecycle",
    });

    await send({
      message: resolvedError.message,
      recoverable: false,
      type: "error",
    });
    clearCallSilenceWatchdog();
    clearStuckCloseWatchdog();
    clearIdleRepromptWatchdog();
    clearPauseTimeout();
    clearAmdEvaluationTimer();
    await closeTTSSession("failed");
    await closeAdapter("failed");
    await persistRecordings();
    speechDetected = false;
    rewindFallbackTurnAudio();
    await options.route.onError?.({
      api,
      context: options.context,
      error: resolvedError,
      session,
      sessionId: options.id,
    });
    await options.route.onCallEnd?.({
      api,
      context: options.context,
      disposition: "failed",
      reason: resolvedError.message,
      session,
    });
  };

  // Wait for the assistant's closing line to finish playing on the client
  // before a graceful teardown, so "talk to you soon!" is heard instead of cut
  // off. The naive version — "return once the playback clock drains" — cut the
  // closing because streaming TTS sends the text in `finish()` but the audio
  // chunks arrive ASYNCHRONOUSLY afterward: at complete-time the playback clock
  // only reflects the first chunk or two, reads as nearly drained, and the call
  // tears down while the provider is still rendering the rest. The drain now
  // waits on three conditions, re-checked each tick:
  //   1. render started — audio for the just-sent closing has begun arriving
  //      (or a startup cap elapsed), so a provider's text→first-audio latency
  //      isn't mistaken for an empty stream;
  //   2. stream quiet — no new audio chunk for DRAIN_QUIET_MS, i.e. the provider
  //      finished streaming the closing;
  //   3. playback drained — the received audio has played out (+ a tail buffer).
  // The caps below guard ONLY the unbounded failure modes (a stream that never
  // renders, or one that never stops streaming). A healthy closing that is still
  // playing out is NOT cut off, however long it is: once the stream has gone
  // quiet, `assistantSpeechEndsAt` is fixed and the remaining wait is finite, so
  // we let it finish. Previously a single absolute 20s ceiling guillotined any
  // closing whose spoken audio ran past 20s — a long recap + sign-off would
  // render fully on screen (text is one block) but get torn down mid-speech.
  const DRAIN_POLL_MS = 100;
  const DRAIN_TAIL_BUFFER_MS = 300;
  const DRAIN_QUIET_MS = 600;
  const DRAIN_RENDER_START_MS = 4_000;
  // Cap on the unbounded cases only: how long we wait while audio has NOT yet
  // started, or is STILL actively streaming (provider never goes quiet). Does
  // not bound healthy playback of an already-received closing.
  const DRAIN_STREAMING_MAX_MS = 20_000;
  // Absolute safety net for all cases (e.g. a corrupt playback clock). Set far
  // above any real closing so it never truncates a genuine goodbye.
  const DRAIN_HARD_MAX_MS = 120_000;
  const drainAssistantSpeech = async (renderPendingSince: number) => {
    const startedAt = Date.now();
    const sleep = (delayMs: number) =>
      new Promise((resolve) => {
        setTimeout(resolve, delayMs);
      });
    while (Date.now() - startedAt < DRAIN_HARD_MAX_MS) {
      const now = Date.now();
      const renderStarted =
        lastAssistantAudioAt >= renderPendingSince ||
        now - renderPendingSince >= DRAIN_RENDER_START_MS;
      if (!renderStarted) {
        // No audio has rendered yet. Give the provider its startup window, then
        // bail rather than hold the call open on a stream that never began.
        if (now - startedAt >= DRAIN_STREAMING_MAX_MS) return;
        await sleep(DRAIN_POLL_MS);
        continue;
      }
      const streamQuiet = now - lastAssistantAudioAt >= DRAIN_QUIET_MS;
      const playbackDrained =
        assistantSpeechEndsAt + DRAIN_TAIL_BUFFER_MS <= now;
      if (streamQuiet && playbackDrained) return;
      // Backstop the only remaining unbounded case: a stream that keeps arriving
      // and never goes quiet (runaway/stuck provider). Once the stream IS quiet,
      // the wait is bounded by the fixed `assistantSpeechEndsAt`, so a long-but-
      // finite closing is allowed to play out fully.
      if (!streamQuiet && now - startedAt >= DRAIN_STREAMING_MAX_MS) return;
      await sleep(DRAIN_POLL_MS);
    }
  };

  const completeInternal = async (
    result?: unknown,
    input: {
      disposition?: VoiceCallDisposition;
      invokeOnComplete?: boolean;
      metadata?: Record<string, unknown>;
      reason?: string;
      target?: string;
    } = {},
  ) => {
    clearSilenceTimer();
    const disposition = input.disposition ?? "completed";
    const shouldInvokeOnComplete =
      input.invokeOnComplete ?? disposition === "completed";
    let didComplete = false;

    const session = await writeSession((currentSession) => {
      if (
        currentSession.status === "completed" ||
        currentSession.status === "failed"
      ) {
        return;
      }

      didComplete = true;

      currentSession.lastActivityAt = Date.now();
      currentSession.status = "completed";

      if (result !== undefined && currentSession.turns.length > 0) {
        const lastTurn = currentSession.turns.at(-1);
        if (lastTurn) {
          setTurnResult(currentSession, lastTurn.id, {
            result,
          });
        }
      }

      if (!currentSession.call?.endedAt) {
        pushCallLifecycleEvent(currentSession, {
          disposition,
          metadata: input.metadata,
          reason: input.reason,
          target: input.target,
          type: "end",
        });
      }
    });

    if (didComplete && disposition !== "failed") {
      recordVoiceSuccess("calls");
    }
    if (!didComplete) {
      return;
    }

    // Kick off the durable save NOW, concurrently with the closing-audio drain.
    // onComplete is the route's persistence hook (e.g. extract + write the
    // intake); it has no reason to wait out the ~20s+ of closing playback, and
    // gating it behind the drain meant a caller who navigated away during the
    // goodbye lost their result. Starting it here (not awaiting yet) makes the
    // save prompt and independent of whether the client survives — WITHOUT
    // delaying the client-facing "complete" below (that fires at drain-end), so a
    // slow extraction never extends the perceived call. Awaited before onCallEnd.
    const onCompletePromise = shouldInvokeOnComplete
      ? Promise.resolve(
          options.route.onComplete({
            api,
            context: options.context,
            session,
          }),
        )
      : Promise.resolve();

    // Only a graceful end (intake done / end_call) waits out the closing line —
    // a caller hangup / transfer / failure should tear down immediately.
    if (disposition === "completed") {
      await drainAssistantSpeech(lastTtsSendAt);
      // Settle any in-flight audio delivery on the dedicated chain before the
      // teardown lifecycle is sent, so the closing line lands before "end".
      await assistantAudioQueue;
    }

    await appendTrace({
      payload: {
        disposition,
        metadata: input.metadata,
        reason: input.reason,
        target: input.target,
        type: "end",
      },
      session,
      type: "call.lifecycle",
    });
    await sendCallLifecycle(session);
    await send({
      sessionId: options.id,
      type: "complete",
    });
    clearCallSilenceWatchdog();
    clearStuckCloseWatchdog();
    clearIdleRepromptWatchdog();
    clearPauseTimeout();
    clearAmdEvaluationTimer();
    await closeTTSSession("complete");
    await closeAdapter("complete");
    await persistRecordings();
    speechDetected = false;
    rewindFallbackTurnAudio();
    if (disposition === "transferred" && input.target) {
      await options.route.onTransfer?.({
        api,
        context: options.context,
        metadata: input.metadata,
        reason: input.reason,
        session,
        target: input.target,
      });
    }
    if (disposition === "escalated" && input.reason) {
      await options.route.onEscalation?.({
        api,
        context: options.context,
        metadata: input.metadata,
        reason: input.reason,
        session,
      });
    }
    if (disposition === "voicemail") {
      await options.route.onVoicemail?.({
        api,
        context: options.context,
        metadata: input.metadata,
        session,
      });
    }
    if (disposition === "no-answer") {
      await options.route.onNoAnswer?.({
        api,
        context: options.context,
        metadata: input.metadata,
        session,
      });
    }
    // Ensure the durable save (started concurrently with the drain above)
    // finished before the final teardown / onCallEnd.
    await onCompletePromise;
    await options.route.onCallEnd?.({
      api,
      context: options.context,
      disposition,
      metadata: input.metadata,
      reason: input.reason,
      session,
      target: input.target,
    });
  };

  const transferInternal = async (input: {
    metadata?: Record<string, unknown>;
    reason?: string;
    result?: TResult;
    target: string;
    transferMode?: "cold" | "warm";
  }) => {
    const transferMetadata =
      input.transferMode === undefined
        ? input.metadata
        : { ...(input.metadata ?? {}), transferMode: input.transferMode };
    const session = await writeSession((currentSession) => {
      pushCallLifecycleEvent(currentSession, {
        metadata: transferMetadata,
        reason: input.reason,
        target: input.target,
        type: "transfer",
      });
    });
    await appendTrace({
      metadata: transferMetadata,
      payload: {
        reason: input.reason,
        target: input.target,
        transferMode: input.transferMode,
        type: "transfer",
      },
      session,
      type: "call.lifecycle",
    });
    await sendCallLifecycle(session);
    await runHandoff({
      action: "transfer",
      metadata: input.metadata,
      reason: input.reason,
      result: input.result,
      session,
      target: input.target,
    });
    await completeInternal(input.result, {
      disposition: "transferred",
      invokeOnComplete: false,
      metadata: input.metadata,
      reason: input.reason,
      target: input.target,
    });
  };

  const escalateInternal = async (input: {
    metadata?: Record<string, unknown>;
    reason: string;
    result?: TResult;
  }) => {
    const session = await writeSession((currentSession) => {
      pushCallLifecycleEvent(currentSession, {
        metadata: input.metadata,
        reason: input.reason,
        type: "escalation",
      });
    });
    await appendTrace({
      metadata: input.metadata,
      payload: {
        reason: input.reason,
        type: "escalation",
      },
      session,
      type: "call.lifecycle",
    });
    await sendCallLifecycle(session);
    await runHandoff({
      action: "escalate",
      metadata: input.metadata,
      reason: input.reason,
      result: input.result,
      session,
    });
    await completeInternal(input.result, {
      disposition: "escalated",
      invokeOnComplete: false,
      metadata: input.metadata,
      reason: input.reason,
    });
  };

  const markNoAnswerInternal = async (input?: {
    metadata?: Record<string, unknown>;
    result?: TResult;
  }) => {
    const session = await writeSession((currentSession) => {
      pushCallLifecycleEvent(currentSession, {
        metadata: input?.metadata,
        type: "no-answer",
      });
    });
    await appendTrace({
      metadata: input?.metadata,
      payload: {
        type: "no-answer",
      },
      session,
      type: "call.lifecycle",
    });
    await sendCallLifecycle(session);
    await runHandoff({
      action: "no-answer",
      metadata: input?.metadata,
      result: input?.result,
      session,
    });
    await completeInternal(input?.result, {
      disposition: "no-answer",
      invokeOnComplete: false,
      metadata: input?.metadata,
    });
  };

  const markVoicemailInternal = async (input?: {
    metadata?: Record<string, unknown>;
    result?: TResult;
  }) => {
    const session = await writeSession((currentSession) => {
      pushCallLifecycleEvent(currentSession, {
        metadata: input?.metadata,
        type: "voicemail",
      });
    });
    await appendTrace({
      metadata: input?.metadata,
      payload: {
        type: "voicemail",
      },
      session,
      type: "call.lifecycle",
    });
    await sendCallLifecycle(session);
    await runHandoff({
      action: "voicemail",
      metadata: input?.metadata,
      result: input?.result,
      session,
    });
    await completeInternal(input?.result, {
      disposition: "voicemail",
      invokeOnComplete: false,
      metadata: input?.metadata,
    });
  };

  /* The speech provider behind a series, when its adapter names itself, so
   * health judges each provider by itself. */
  const speechProvider = (series: VoiceHealthSeries) => {
    const adapter =
      series === "speech_output"
        ? (options.tts ?? options.realtime)
        : (options.realtime ?? options.stt);
    const name: unknown =
      adapter instanceof Object ? Reflect.get(adapter, "name") : undefined;

    const named: Record<string, string> =
      typeof name === "string" && name ? { provider: name } : {};

    return named;
  };

  const handleError = async (
    event: VoiceErrorEvent,
    series: VoiceHealthSeries = "speech_input",
  ) => {
    recordVoiceFailure(
      series,
      event.recoverable ? "error" : "terminal-error",
      event.error,
      {
        ...speechProvider(series),
        ...(event.code === undefined ? {} : { code: event.code }),
      },
    );
    // An unrecoverable adapter error is terminal. Let failInternal own its one
    // session.error trace, client error message, and route onError callback.
    // Emitting here first used to report the same provider failure twice before
    // the host application's onError boundary saw it a third time.
    if (!event.recoverable) {
      await failInternal(event.error, event.code);

      return;
    }

    await appendTrace({
      payload: {
        code: event.code,
        error: event.error.message,
        recoverable: event.recoverable,
      },
      type: "session.error",
    });
    await send({
      message: event.error.message,
      recoverable: event.recoverable,
      type: "error",
    });
  };

  const handleClose = async (event: VoiceCloseEvent) => {
    const session = await readSession();
    const callLive =
      session.status !== "completed" && session.status !== "failed";

    // For a still-live call, treat ANY STT close — even one the adapter flags
    // unrecoverable — as a dropped stream we should re-establish, not a fatal
    // error. closeAdapter() nulls the session so the next inbound audio packet
    // re-opens a fresh STT stream via ensureAdapter(). Only when the socket is
    // FLAPPING (repeated closes inside the flap window, no transcript progress
    // resetting the count) do we stop and fail — that's a real fatal condition.
    if (callLive && (options.stt || options.realtime)) {
      const now = Date.now();
      sttReconnectCount =
        now - lastSttReconnectAt < STT_RECONNECT_FLAP_WINDOW_MS
          ? sttReconnectCount + 1
          : 1;
      lastSttReconnectAt = now;

      if (sttReconnectCount <= MAX_STT_RECONNECTS_IN_FLAP_WINDOW) {
        await appendTrace({
          payload: {
            action: "stt-reconnect",
            attempt: sttReconnectCount,
            reason: event.reason ?? "stt stream closed",
            recoverable: event.recoverable,
          },
          session,
          type: "session.error",
        });
        await closeAdapter(event.reason ?? "stt stream closed; reconnecting");

        return;
      }
      recordVoiceFailure(
        "speech_input",
        "flapping",
        event.reason ?? "speech recognition stream kept closing",
        {
          ...speechProvider("speech_input"),
          reconnects: String(sttReconnectCount),
        },
      );
    }

    if (event.recoverable === false) {
      await failInternal(
        new Error(event.reason ?? "Speech-to-text session closed"),
      );

      return;
    }

    if (!event.reason) {
      await closeAdapter("provider stream closed");

      return;
    }

    await closeAdapter(event.reason);
  };

  const rewindFallbackTurnAudio = () => {
    fallbackAttemptsForCurrentTurn = 0;
    fallbackReplayAudioMsForCurrentTurn = 0;
    currentTurnAudio.length = 0;
  };

  const runFallbackTranscription = async (
    primaryText: string,
    primaryTranscripts: Transcript[],
  ): Promise<TurnTranscriptionSelection | null> => {
    if (
      !sttFallback?.adapter ||
      fallbackAttemptsForCurrentTurn >= sttFallback.maxAttemptsPerTurn
    ) {
      return null;
    }

    const candidate = {
      text: primaryText,
      transcripts: primaryTranscripts,
    };
    const fallbackNeed = evaluateFallbackNeed(candidate, sttFallback);
    if (!fallbackNeed.needed) {
      return null;
    }

    fallbackAttemptsForCurrentTurn += 1;
    const replayAudio = getFallbackWindowAudio();
    if (replayAudio.length === 0) {
      return null;
    }

    let fallbackSession: STTAdapterSession | null = null;
    const fallbackTranscripts: Transcript[] = [];
    let fallbackClosed = false;
    let fallbackEndOfTurnReceived = false;
    let fallbackFinalReceived = false;
    let lastFallbackTranscriptAt = 0;

    try {
      fallbackSession = await guardVoiceAdapter(
        sttFallback.adapter,
        "sttFallback.adapter",
      ).open({
        format: DEFAULT_FORMAT,
        languageStrategy: options.languageStrategy,
        lexicon,
        phraseHints,
        sessionId: `${options.id}:fallback:${fallbackAttemptsForCurrentTurn}`,
      });
    } catch (error) {
      logger.warn("voice stt fallback open failed", {
        error: toError(error).message,
        sessionId: options.id,
      });

      return null;
    }

    const unsubscribers = [
      fallbackSession.on("final", ({ transcript }) => {
        fallbackFinalReceived = true;
        lastFallbackTranscriptAt = Date.now();
        const next = options.redact ? options.redact(transcript) : transcript;
        fallbackTranscripts.push(cloneTranscript(next));
      }),
      fallbackSession.on("partial", ({ transcript }) => {
        lastFallbackTranscriptAt = Date.now();
        const next = options.redact ? options.redact(transcript) : transcript;
        fallbackTranscripts.push(cloneTranscript(next));
      }),
      fallbackSession.on("endOfTurn", () => {
        fallbackEndOfTurnReceived = true;
      }),
      fallbackSession.on("error", (event) => {
        logger.warn("voice stt fallback error", {
          error: toError(event.error).message,
          sessionId: options.id,
        });
      }),
      fallbackSession.on("close", () => {
        fallbackClosed = true;
      }),
    ];

    const closeFallback = async (reason: string) => {
      if (!fallbackSession) {
        return;
      }

      try {
        await fallbackSession.close(reason);
      } catch (error) {
        logger.warn("voice stt fallback close failed", {
          error: toError(error).message,
          sessionId: options.id,
        });
      } finally {
        fallbackSession = null;
      }
    };

    try {
      for (const chunk of replayAudio) {
        await fallbackSession.send(chunk);
      }

      const replayDurationMs = getBufferedAudioDurationMs(replayAudio);
      fallbackReplayAudioMsForCurrentTurn += replayDurationMs;
      const completionTimeoutMs = Math.max(
        sttFallback.completionTimeoutMs,
        Math.min(
          4_000,
          Math.max(
            sttFallback.settleMs * 4,
            Math.round(replayDurationMs * 0.18),
          ),
        ),
      );
      const waitStartedAt = Date.now();

      while (Date.now() - waitStartedAt < completionTimeoutMs) {
        const idleMs =
          lastFallbackTranscriptAt > 0
            ? Date.now() - lastFallbackTranscriptAt
            : Date.now() - waitStartedAt;

        if (fallbackEndOfTurnReceived && idleMs >= sttFallback.settleMs) {
          break;
        }

        if (fallbackFinalReceived && idleMs >= sttFallback.settleMs) {
          break;
        }

        if (
          fallbackClosed &&
          (lastFallbackTranscriptAt === 0 || idleMs >= sttFallback.settleMs)
        ) {
          break;
        }

        await Bun.sleep(Math.min(75, Math.max(25, sttFallback.settleMs / 2)));
      }
    } catch (error) {
      logger.warn("voice stt fallback failed", {
        error: toError(error).message,
        sessionId: options.id,
      });
    } finally {
      await closeFallback("fallback-complete");
      for (const unsubscribe of unsubscribers) {
        unsubscribe();
      }
    }

    if (fallbackTranscripts.length === 0) {
      return null;
    }

    const fallbackText = buildTurnText(fallbackTranscripts, "", {});
    const fallbackConfidence = calculateMeanConfidence(fallbackTranscripts);
    const fallbackCandidate = {
      confidence: fallbackConfidence,
      text: fallbackText,
      wordCount: countWords(normalizeText(fallbackText)),
    };
    const primaryCandidate = {
      confidence: calculateMeanConfidence(primaryTranscripts),
      text: primaryText,
      wordCount: countWords(normalizeText(primaryText)),
    };
    const policyPrefersFallback =
      fallbackCandidate.text.length > 0 &&
      fallbackNeed.reason !== undefined &&
      sttFallback.preferFallbackOn?.includes(fallbackNeed.reason);
    const selection = policyPrefersFallback
      ? {
          reason: "policy-preference" as const,
          winner: fallbackCandidate,
        }
      : selectBetterTurnText(primaryCandidate, fallbackCandidate);
    const diagnostics: VoiceFallbackDiagnostics = {
      attempted: true,
      fallbackConfidence: fallbackCandidate.confidence,
      fallbackText: fallbackCandidate.text,
      fallbackWordCount: fallbackCandidate.wordCount,
      primaryConfidence: primaryCandidate.confidence,
      primaryText,
      primaryWordCount: primaryCandidate.wordCount,
      selected: selection.winner.text === fallbackCandidate.text,
      selectionReason: selection.reason,
      trigger: sttFallback.trigger,
      triggerReason: fallbackNeed.reason,
    };
    if (selection.winner.text === primaryCandidate.text) {
      return {
        diagnostics,
        fallbackUsed: false,
        source: "primary",
        text: primaryText,
        transcripts: primaryTranscripts.map((transcript) => ({
          ...transcript,
          isFinal: true,
        })),
      };
    }

    const candidateTranscripts =
      fallbackText === fallbackCandidate.text ? fallbackTranscripts : [];

    return {
      diagnostics,
      fallbackUsed: true,
      source: "fallback",
      text: selection.winner.text,
      transcripts:
        candidateTranscripts.length > 0
          ? candidateTranscripts.map((transcript) => ({
              ...transcript,
              isFinal: true,
            }))
          : [{ id: createId(), isFinal: false, text: selection.winner.text }],
    };
  };

  const getFinalTranscriptIds = (transcripts: Transcript[]) => {
    const finalTranscriptIds = transcripts
      .filter((transcript) => transcript.isFinal)
      .map((transcript) => transcript.id);
    const fallbackIds = transcripts.map((transcript) => transcript.id);

    return finalTranscriptIds.length > 0 ? finalTranscriptIds : fallbackIds;
  };

  const runTurnCorrection = async (input: {
    fallbackDiagnostics?: VoiceFallbackDiagnostics;
    fallbackUsed: boolean;
    session: TSession;
    source: "fallback" | "primary";
    text: string;
    transcripts: Transcript[];
  }) => {
    if (!options.route.correctTurn) {
      return undefined;
    }

    const originalText = input.text;
    const result = await options.route.correctTurn({
      api,
      context: options.context,
      fallback: input.fallbackDiagnostics,
      lexicon,
      phraseHints,
      session: input.session,
      text: originalText,
      transcripts: input.transcripts.map(cloneTranscript),
    });

    const nextText =
      typeof result === "string"
        ? result
        : typeof result?.text === "string"
          ? result.text
          : originalText;
    const correctedText = normalizeCorrectionText(nextText);
    const normalizedOriginal = normalizeCorrectionText(originalText);

    return {
      diagnostics: {
        attempted: true,
        changed:
          correctedText.length > 0 && correctedText !== normalizedOriginal,
        correctedText:
          correctedText.length > 0 ? correctedText : normalizedOriginal,
        metadata: typeof result === "object" ? result.metadata : undefined,
        originalText,
        provider: typeof result === "object" ? result.provider : undefined,
        reason: typeof result === "object" ? result.reason : undefined,
      } satisfies VoiceTurnCorrectionDiagnostics,
      text: correctedText.length > 0 ? correctedText : originalText,
    };
  };

  const ensureCommittedTurnGuard = (session: TSession) => {
    if (!session.lastCommittedTurn) {
      session.lastCommittedTurn = {
        committedAt: 0,
        signature: "",
        text: "",
        transcriptIds: [],
      };
    }

    return session;
  };

  const buildTurnSignature = (
    session: TSession,
    finalText: string,
    transcriptIdsOverride?: string[],
  ) => {
    const finalTranscriptIds =
      transcriptIdsOverride ??
      getFinalTranscriptIds(session.currentTurn.transcripts);

    return `${normalizeText(finalText)}|${finalTranscriptIds.join(",")}`;
  };

  const isDuplicateTurnCommit = (session: TSession, finalText: string) => {
    const signature = buildTurnSignature(session, finalText);
    const committedTurn = session.lastCommittedTurn;
    const isRecent =
      committedTurn &&
      committedTurn.committedAt > 0 &&
      Date.now() - committedTurn.committedAt < DEFAULT_DUPLICATE_TURN_WINDOW_MS;
    const committedSignature = committedTurn?.signature ?? "";
    const committedTranscriptIds = committedTurn?.transcriptIds ?? [];
    const committedText = normalizeText(committedTurn?.text ?? "");
    const isSameText = normalizeText(finalText) === committedText;
    const hasNoNewAudioSinceCommit =
      (session.currentTurn.lastAudioAt ?? 0) <=
      (committedTurn?.committedAt ?? 0);

    if (!isRecent) {
      return false;
    }

    if (isSameText && hasNoNewAudioSinceCommit) {
      return true;
    }

    if (signature !== committedSignature) {
      return false;
    }

    const lastSignatureIds = new Set(committedTranscriptIds);
    const hasNoNewFinalIds = session.currentTurn.transcripts.every(
      (transcript) =>
        !transcript.isFinal || lastSignatureIds.has(transcript.id),
    );

    return isRecent && hasNoNewFinalIds;
  };

  const markTurnCommitted = (
    session: TSession,
    finalText: string,
    committedTranscripts: Transcript[],
  ) => {
    session.lastCommittedTurn = {
      ...(session.lastCommittedTurn ?? {}),
      committedAt: Date.now(),
      signature: buildTurnSignature(
        session,
        finalText,
        getFinalTranscriptIds(committedTranscripts),
      ),
      text: normalizeText(finalText),
      transcriptIds: getFinalTranscriptIds(committedTranscripts),
    };
  };

  const handlePartial = async (transcript: Transcript) => {
    sttDeafConfirmedAt = 0;
    recordVoiceSuccess("speech_input", speechProvider("speech_input"));
    // A partial with real text means STT is alive and the caller is getting
    // through — reset the wedged-call deadline (raw audio energy does not, so a
    // deaf stream that produces no transcripts still trips it).
    if (transcript.text.trim()) {
      kickStuckCloseWatchdog();
      kickIdleRepromptWatchdog(true);
    }
    // Speech-gated barge-in: the first partial transcript while the assistant is
    // speaking is real words (Deepgram doesn't transcribe noise), so interrupt
    // now — cancelActiveTTS also flushes the carrier's buffered playback.
    // bargeInMinPartialWords gates short fragments (default 1 = any
    // non-empty partial). Phone routes set 2+ to ignore single-word
    // breath / filler mistranscriptions ("you", "am i") that were
    // cutting the bot off mid-question per live-test 2026-05-27.
    if (activeTTSTurnId !== undefined) {
      const triggeringText = transcript.text.trim();
      if (triggeringText) {
        const wordCount = triggeringText.split(/\s+/).length;
        if (wordCount < bargeInMinPartialWords) {
          // Below threshold — trace that we SAW a partial but suppressed
          // barge-in (the word floor ignores single-word breath/filler
          // mistranscriptions). Useful for the inverse complaint ("I started
          // talking and the bot kept going").
          void appendTurnLatencyStage({
            metadata: {
              partial: triggeringText.slice(0, 200),
              reason: "below_min_words",
              wordCount,
            },
            stage: "barge_in_suppressed",
            turnId: activeTTSTurnId,
          }).catch(() => {});
        } else {
          // At/above the word floor: decide real interruption vs backchannel.
          // An acoustic detector (if provided) reads the user's audio for this
          // window — duration + onset energy — which catches cues the text
          // lexicon misses and lets an emphatic short burst through. Without one,
          // fall back to the transcript-only backchannel guard.
          const isBackchannelByText =
            backchannelBargeInGuard && isBackchannelUtterance(triggeringText);
          const verdict = options.bargeInDetector
            ? await Promise.resolve(
                options.bargeInDetector.evaluate({
                  isBackchannelByText,
                  partialText: triggeringText,
                  wordCount,
                  ...getTurnAudioForDetector(),
                }),
              )
            : {
                metrics: undefined,
                reason: undefined,
                shouldCancel: !isBackchannelByText,
              };
          const reason =
            verdict.reason ??
            (verdict.shouldCancel ? "stt_partial" : "backchannel");
          if (verdict.shouldCancel) {
            // A real interruption — cancel the in-flight TTS. Any earlier
            // suppressed cue is now part of a genuine turn, so stop dropping.
            backchannelSuppressedAt = null;
            void appendTurnLatencyStage({
              metadata: {
                ...verdict.metrics,
                partial: triggeringText.slice(0, 200),
                source: reason,
                wordCount,
              },
              stage: "barge_in",
              turnId: activeTTSTurnId,
            }).catch(() => {});
            void cancelActiveTTS("barge-in");
          } else {
            // A listening cue — keep talking. Timestamp it so handleFinal drops
            // the matching final and the cue never becomes the caller's turn.
            backchannelSuppressedAt = Date.now();
            void appendTurnLatencyStage({
              metadata: {
                ...verdict.metrics,
                partial: triggeringText.slice(0, 200),
                reason,
                wordCount,
              },
              stage: "barge_in_suppressed",
              turnId: activeTTSTurnId,
            }).catch(() => {});
          }
        }
      }
    }
    const session = await writeSession((session) => {
      const nextPartialStartedAt =
        transcript.startedAtMs ?? session.currentTurn.partialStartedAt;
      const nextPartialEndedAt =
        transcript.endedAtMs ?? session.currentTurn.partialEndedAt;
      const preferredPartial = selectPreferredTranscriptText(
        session.currentTurn.partialText,
        transcript.text,
      );

      session.currentTurn.lastTranscriptAt = Date.now();
      session.currentTurn.partialStartedAt = nextPartialStartedAt;
      session.currentTurn.partialEndedAt = nextPartialEndedAt;
      session.currentTurn.partialText = buildTurnText(
        session.currentTurn.transcripts,
        preferredPartial,
        {
          partialEndedAtMs: nextPartialEndedAt,
          partialStartedAtMs: nextPartialStartedAt,
        },
      );
      session.lastActivityAt = Date.now();
      session.status = "active";
    });

    if (silenceTimer && pendingCommitReason === "vendor") {
      scheduleTurnCommit(getVendorCommitDelayMs(), "vendor");
    }

    await send({
      transcript,
      type: "partial",
    });
    await appendTrace({
      payload: {
        confidence: transcript.confidence,
        isFinal: false,
        language: transcript.language,
        receivedAt: Date.now(),
        speaker: transcript.speaker,
        text: transcript.text,
        transcriptId: transcript.id,
        vendor: transcript.vendor,
      },
      session,
      type: "turn.transcript",
    });
  };

  const handleFinal = async (transcript: Transcript) => {
    recordVoiceSuccess("speech_input", speechProvider("speech_input"));
    // A real final transcript means STT is healthy again — clear the reconnect
    // flap budget so an earlier benign drop never counts against a later one.
    sttReconnectCount = 0;
    sttDeafConfirmedAt = 0;

    // P4: this is the final for a listening cue we suppressed mid-TTS (and it's
    // still a pure cue, within the drop window) — discard it entirely so it never
    // lands in the caller's transcript or becomes a turn. The barge-in was
    // already suppressed in handlePartial; this just keeps the books clean.
    if (
      backchannelBargeInGuard &&
      backchannelSuppressedAt !== null &&
      Date.now() - backchannelSuppressedAt < BACKCHANNEL_DROP_WINDOW_MS &&
      isBackchannelUtterance(transcript.text.trim())
    ) {
      backchannelSuppressedAt = null;

      return;
    }
    backchannelSuppressedAt = null;
    const session = await writeSession((session) => {
      const alreadyPresent = session.currentTurn.transcripts.some(
        (existing) => existing.id === transcript.id,
      );

      if (!alreadyPresent) {
        session.currentTurn.transcripts = [
          ...session.currentTurn.transcripts,
          cloneTranscript(transcript),
        ];
        session.transcripts = [
          ...session.transcripts,
          cloneTranscript(transcript),
        ];
      }

      session.currentTurn.finalText = buildTurnText(
        session.currentTurn.transcripts,
        session.currentTurn.partialText,
        {
          partialEndedAtMs: session.currentTurn.partialEndedAt,
          partialStartedAtMs: session.currentTurn.partialStartedAt,
        },
      );
      session.currentTurn.lastTranscriptAt = Date.now();
      session.lastActivityAt = Date.now();
      session.status = "active";
    });

    // The caller produced more words — drop the stale completion-confidence so
    // the adaptive window widens again until the detector re-weighs in, and
    // discard any speculation (it was generated for the shorter utterance).
    lastTurnCompleteConfidence = null;
    clearSpeculation();

    if (silenceTimer && pendingCommitReason === "vendor") {
      scheduleTurnCommit(getVendorCommitDelayMs(), "vendor");
    }

    await send({
      transcript,
      type: "final",
    });
    await appendTrace({
      payload: {
        confidence: transcript.confidence,
        isFinal: true,
        language: transcript.language,
        receivedAt: Date.now(),
        speaker: transcript.speaker,
        text: transcript.text,
        transcriptId: transcript.id,
        vendor: transcript.vendor,
      },
      session,
      type: "turn.transcript",
    });

    if (options.semanticTurnDetector) {
      const verdict = await Promise.resolve(
        options.semanticTurnDetector.evaluate({
          lastFinalTranscript: transcript,
          partialText: session.currentTurn.partialText,
          silenceMs:
            session.currentTurn.silenceStartedAt !== undefined
              ? Date.now() - session.currentTurn.silenceStartedAt
              : 0,
          transcripts: session.currentTurn.transcripts,
          ...getTurnAudioForDetector(),
        }),
      );
      // Feed the detector's completion-confidence into the adaptive silence
      // window (see adaptiveSilenceMs), and re-arm any pending silence timer at
      // the freshly-computed window so a high-confidence verdict commits sooner.
      if (typeof verdict.confidence === "number") {
        lastTurnCompleteConfidence = verdict.confidence;
        if (silenceTimer && pendingCommitReason === "silence") {
          scheduleSilenceCommit();
        }
      }
      if (verdict.endOfTurn) {
        clearSilenceTimer();
        await requestTurnCommit("vendor");
      }
    }
  };

  const resumePendingTurnCommit = (session: TSession) => {
    const pendingText = buildTurnText(
      session.currentTurn.transcripts,
      session.currentTurn.partialText,
      {
        partialEndedAtMs: session.currentTurn.partialEndedAt,
        partialStartedAtMs: session.currentTurn.partialStartedAt,
      },
    );

    if (!pendingText) {
      speechDetected = false;

      return;
    }

    speechDetected = true;

    const audioAge =
      session.currentTurn.silenceStartedAt !== undefined
        ? Date.now() - session.currentTurn.silenceStartedAt
        : session.currentTurn.lastSpeechAt !== undefined
          ? Date.now() - session.currentTurn.lastSpeechAt
          : 0;
    const transcriptAge =
      session.currentTurn.lastTranscriptAt !== undefined
        ? Date.now() - session.currentTurn.lastTranscriptAt
        : turnDetection.transcriptStabilityMs;
    const delayMs = Math.max(
      0,
      turnDetection.silenceMs - audioAge,
      turnDetection.transcriptStabilityMs - transcriptAge,
    );

    scheduleSilenceCommit(delayMs);
  };

  const ensureAdapter = async () => {
    if (sttSession) {
      return sttSession;
    }

    const inputAdapter = options.realtime ?? options.stt;
    if (!inputAdapter) {
      throw new Error(
        "Voice session requires either an stt or realtime adapter.",
      );
    }

    // Opened inside a promise, so an adapter whose open throws at once is
    // recorded like one that rejects.
    const openedSession = await Promise.resolve()
      .then(() =>
        options.realtime
          ? guardVoiceAdapter(options.realtime, "options.realtime").open({
              format: options.realtimeInputFormat ?? DEFAULT_REALTIME_FORMAT,
              languageStrategy: options.languageStrategy,
              lexicon,
              modalities: options.modalities,
              phraseHints,
              sessionId: options.id,
            })
          : guardVoiceAdapter(inputAdapter, "inputAdapter").open({
              format: DEFAULT_FORMAT,
              languageStrategy: options.languageStrategy,
              lexicon,
              phraseHints,
              sessionId: options.id,
            }),
      )
      .catch((error: unknown) => {
        recordVoiceFailure("speech_input", "open-failed", error, {
          ...speechProvider("speech_input"),
          adapter: options.realtime ? "realtime" : "stt",
        });
        throw error;
      });
    const generation = ++adapterGenerationCounter;
    sttSession = openedSession;
    activeAdapterGeneration = generation;

    const runAdapterEvent = (
      phase: string,
      handler: () => Promise<void> | void,
    ) => {
      void runSerial(phase, async () => {
        if (activeAdapterGeneration !== generation) {
          return;
        }

        await handler();
      });
    };

    try {
      openedSession.on("partial", ({ transcript }) => {
        const next = options.redact ? options.redact(transcript) : transcript;
        runAdapterEvent("adapter.partial", () => handlePartial(next));
      });
      openedSession.on("final", ({ transcript }) => {
        const next = options.redact ? options.redact(transcript) : transcript;
        runAdapterEvent("adapter.final", () => handleFinal(next));
      });
      openedSession.on("endOfTurn", ({ reason }) => {
        runAdapterEvent("adapter.endOfTurn", async () => {
          clearSilenceTimer();
          await requestTurnCommit(reason);
        });
      });
      openedSession.on("error", (event) => {
        runAdapterEvent("adapter.error", () => handleError(event));
      });
      openedSession.on("close", (event) => {
        runAdapterEvent("adapter.close", () => handleClose(event));
      });
      if (options.realtime) {
        (openedSession as RealtimeAdapterSession).on(
          "audio",
          ({ chunk, format, receivedAt }) => {
            // Same dedicated audio chain as the TTS bridge — keep the realtime
            // adapter's stale-generation guard so audio from a superseded STT
            // session is dropped.
            runAudioSerial(async () => {
              if (activeAdapterGeneration !== generation) {
                return;
              }

              await sendAssistantAudio(chunk, {
                format,
                receivedAt,
              });
            });
          },
        );
      }
    } catch (error) {
      await closeAdapter("initialization-failed");
      throw error;
    }

    return openedSession;
  };

  const ensureTTSSession = async () => {
    const ttsAdapter = options.tts;
    if (!ttsAdapter) {
      return null;
    }

    if (ttsSession) {
      return ttsSession;
    }

    if (ttsSessionPromise) {
      return ttsSessionPromise;
    }

    ttsSessionPromise = (async () => {
      const openedSession = await Promise.resolve()
        .then(() =>
          guardVoiceAdapter(ttsAdapter, "ttsAdapter").open({
            lexicon,
            prosody: options.prosody,
            sessionId: options.id,
          }),
        )
        .catch((error: unknown) => {
          recordVoiceFailure(
            "speech_output",
            "open-failed",
            error,
            speechProvider("speech_output"),
          );
          throw error;
        });
      ttsSession = openedSession;

      openedSession.on("audio", ({ chunk, format, receivedAt }) => {
        recordVoiceSuccess("speech_output", speechProvider("speech_output"));
        runAudioSerial(async () => {
          if (ttsSession !== openedSession) {
            return;
          }

          await sendAssistantAudio(chunk, {
            format,
            receivedAt,
          });
        });
      });
      openedSession.on("error", (event) => {
        void runSerial("tts.error", async () => {
          if (ttsSession !== openedSession) {
            return;
          }

          // TTS errors have the same terminal/recoverable contract as STT.
          // Sending only the browser error left the server active, so a later
          // disconnect mislabeled a provider failure as an abandoned call.
          await handleError(event, "speech_output");
        });
      });
      openedSession.on("close", () => {
        void runSerial("tts.close", async () => {
          if (ttsSession === openedSession) {
            ttsSession = null;
            ttsSessionPromise = null;
            activeTTSTurnId = undefined;
          }
        });
      });

      return openedSession;
    })().catch((error) => {
      ttsSessionPromise = null;
      throw error;
    });

    return ttsSessionPromise;
  };

  const warmTTSSession = () => {
    if (!options.tts || ttsSession || ttsSessionPromise) {
      return;
    }

    void ensureTTSSession().catch((error) => {
      logger.warn("voice tts prewarm failed", {
        error: toError(error).message,
        sessionId: options.id,
      });
    });
  };

  // Backchannel: short "mm-hm"/"right" cues played while the CALLER is mid-turn
  // (a long answer) so they feel heard, the way a human listener interjects.
  // Reuses the same non-turn TTS path as fillers (ensureTTSSession + send, never
  // setting activeTTSTurnId), so a cue never registers as the assistant's turn
  // or trips barge-in. Fired ONLY while the assistant is silent and no filler is
  // mid-flight, so it can't collide with a real reply. Off unless enabled.
  const emitBackchannelCue = (text: string | undefined) => {
    if (!text || !options.tts) return;
    if (activeTTSTurnId !== undefined || fillerActive) return;
    void runSerial("backchannel.send", async () => {
      // Re-check inside the queue: a real turn may have started between the
      // driver firing and this send running.
      if (activeTTSTurnId !== undefined || fillerActive) return;
      const adapterSession = await ensureTTSSession();
      if (!adapterSession) return;
      try {
        await adapterSession.send(text);
      } catch {
        // A dropped cue is non-fatal — the turn is unaffected.
      }
    });
  };

  const backchannelDriver: VoiceBackchannelDriver | null =
    options.backchannel?.enabled && options.tts
      ? createVoiceBackchannelDriver({
          ...(options.backchannel.cueIntervalMs !== undefined
            ? { cueIntervalMs: options.backchannel.cueIntervalMs }
            : {}),
          ...(options.backchannel.cues
            ? {
                cues: options.backchannel.cues
                  .filter(
                    (cue): cue is string =>
                      typeof cue === "string" && cue.trim().length > 0,
                  )
                  .map((cue) => ({ text: cue })),
              }
            : {}),
          ...(options.backchannel.minSpeechMs !== undefined
            ? { minSpeechMs: options.backchannel.minSpeechMs }
            : {}),
          onCue: (cue) => emitBackchannelCue(cue.text),
        })
      : null;

  // Stream an assistant reply to TTS as the model generates it. The run pushes
  // prose deltas via `push`, which flushes complete sentences to the TTS adapter
  // in order (sends are serialized) so the caller hears the first phrase before
  // the model finishes. `finish` flushes the tail and waits for pending sends,
  // returning the full text + whether anything was streamed. Sends stop once a
  // barge-in (cancelActiveTTS clears activeTTSTurnId) takes over the channel.
  const createTurnTTSStreamer = (
    turn: VoiceTurnRecord<TResult>,
    session: TSession,
  ) => {
    let buffer = "";
    let full = "";
    let charsSent = 0;
    let started = false;
    let streamed = false;
    let idleFlushTimer: ReturnType<typeof setTimeout> | null = null;
    let sendChain: Promise<void> = Promise.resolve();
    let ttsSessionRequest: Promise<TTSAdapterSession | null> | null = null;
    const ttsStartedAt = Date.now();

    const ensure = () => {
      if (!ttsSessionRequest) {
        ttsSessionRequest = ensureTTSSession().catch((error) => {
          recordVoiceFailure(
            "speech_output",
            "send-failed",
            error,
            speechProvider("speech_output"),
          );
          logger.warn("voice assistant audio send failed", {
            error: toError(error).message,
            sessionId: options.id,
            turnId: turn.id,
          });

          return null;
        });
      }

      return ttsSessionRequest;
    };

    const flush = (text: string) => {
      if (!text.trim()) return;
      const previous = sendChain;
      sendChain = (async () => {
        await previous;
        // Stop once a barge-in (or a newer turn) has taken over the channel.
        if (started && activeTTSTurnId !== turn.id) return;
        const ttsSession = await ensure();
        if (!ttsSession || (started && activeTTSTurnId !== turn.id)) return;
        if (!started) {
          // Real streamed assistant audio is about to start — invalidate any
          // pending filler timer + flush any in-flight filler TTS via the
          // carrier clear, so the caller hears the filler-end then the real
          // reply instead of stacked overlap. Without this the streaming
          // path leaves the filler TTS running concurrently with the real
          // response on the same ttsSession, which on Aura silently jams
          // the second-and-later turn's send (observed prod 2026-05-27 —
          // Turn 1 works, Turn 2 sends never returns audio).
          fillerToken += 1;
          if (fillerTimer) {
            clearTimeout(fillerTimer);
            fillerTimer = null;
          }
          if (fillerActive) {
            await cancelActiveTTS("filler-superseded").catch(() => {});
            fillerActive = false;
          }
          activeTTSTurnId = turn.id;
          await appendTurnLatencyStage({
            at: ttsStartedAt,
            session,
            stage: "tts_send_started",
            turnId: turn.id,
          });
          started = true;
        }
        try {
          await ttsSession.send(text);
          charsSent += text.length;
          // A render is now pending for this turn — the drain must wait for its
          // audio to arrive before completing, not just for prior audio.
          lastTtsSendAt = Date.now();
        } catch (error) {
          logger.warn("voice assistant audio send failed", {
            error: toError(error).message,
            sessionId: options.id,
            turnId: turn.id,
          });
        }
      })();
    };

    const clearIdleFlush = () => {
      if (idleFlushTimer) {
        clearTimeout(idleFlushTimer);
        idleFlushTimer = null;
      }
    };

    // The model has paused mid-stream. If a COMPLETE sentence is buffered, speak
    // it now rather than waiting for the (possibly slow) stream close — only a
    // whole sentence, so we never split mid-clause and seam-garble the audio.
    const flushOnIdle = () => {
      idleFlushTimer = null;
      const pending = buffer.trim();
      if (pending && STREAM_SENTENCE_END.test(pending)) {
        flush(buffer);
        buffer = "";
      }
    };

    return {
      finish: async () => {
        clearIdleFlush();
        if (buffer.trim()) {
          flush(buffer);
        }
        buffer = "";
        await sendChain;
        if (started) {
          if (options.costAccountant) {
            options.costAccountant.recordTTS({ characters: charsSent });
          }
          await appendTurnLatencyStage({
            session,
            stage: "tts_send_completed",
            turnId: turn.id,
          });
          await appendTrace({
            payload: {
              elapsedMs: Date.now() - ttsStartedAt,
              status: "sent",
              streamed: true,
            },
            session,
            turnId: turn.id,
            type: "turn.assistant",
          });
        }

        return { fullText: full, streamed };
      },
      push: (delta: string) => {
        if (!delta) return;
        streamed = true;
        full += delta;
        void send({ delta, turnId: turn.id, type: "assistant_delta" });
        buffer += delta;
        let boundary = nextSpeakableBoundary(buffer);
        while (boundary !== -1) {
          flush(buffer.slice(0, boundary));
          buffer = buffer.slice(boundary);
          boundary = nextSpeakableBoundary(buffer);
        }
        const cut = softCutBoundary(buffer);
        if (cut !== -1) {
          flush(buffer.slice(0, cut));
          buffer = buffer.slice(cut);
        }
        // Arm the idle-flush so a complete-but-unterminated-by-space sentence
        // (a short whole reply) doesn't wait on a slow stream close. Re-armed on
        // every delta, so it only fires once the model has actually gone quiet.
        clearIdleFlush();
        if (buffer.trim()) {
          idleFlushTimer = setTimeout(flushOnIdle, STREAM_IDLE_FLUSH_MS);
        }
      },
    };
  };

  const completeTurnInternal = async (
    session: TSession,
    turn: VoiceTurnRecord<TResult>,
  ) => {
    console.error(
      `[voice] completeTurn ENTER session=${options.id} turn=${turn.id} textLen=${turn.text?.length ?? 0}`,
    );
    // Digitize spelled-out numbers/currency/percent in the user's utterance so
    // the LLM + post-call extraction read metrics consistently (Flux STT emits
    // them as words). Applied once here, before the text feeds anything.
    if (options.normalizeNumbers && turn.text) {
      turn.text = normalizeSpokenNumbers(turn.text);
    }
    // A committed turn is real conversational progress. The caller-idle clock
    // stays suspended until this assistant turn finishes below.
    clearStuckCloseWatchdog();
    kickIdleRepromptWatchdog(true);
    // Caller-driven pause: the client stops sending audio, but if a straggler
    // turn commits anyway (in-flight VAD/silence timer), don't answer it —
    // a paused call must stay quiet.
    if (callerPaused) {
      await appendTrace({
        payload: {
          action: "turn.skipped",
          reason: "caller-paused",
          status: "skipped",
        },
        session,
        turnId: turn.id,
        type: "call.lifecycle",
      });

      return;
    }
    const liveOpsControl = await options.liveOps?.getControl(options.id);
    if (liveOpsControl?.assistantPaused || liveOpsControl?.operatorTakeover) {
      await appendTrace({
        metadata: {
          source: "voice-live-ops",
        },
        payload: {
          action: "turn.skipped",
          control: liveOpsControl,
          reason: liveOpsControl.operatorTakeover
            ? "operator-takeover"
            : "assistant-paused",
          status: "skipped",
        },
        session,
        turnId: turn.id,
        type: "operator.action",
      });

      return;
    }
    const injectedInstruction = liveOpsControl?.injectedInstruction?.trim();
    // Stream the reply to TTS: the model pushes prose deltas through
    // ttsStreamer.push (via onTextDelta) during the run, so the caller hears the
    // first sentence while the model is still generating.
    const ttsStreamer = options.tts
      ? createTurnTTSStreamer(turn, session)
      : undefined;

    // Schedule a filler ("Hmm.", "Got it.") to bridge the silence while the
    // LLM is generating. Fires once after fillerDelayMs; on the first real
    // assistant audio chunk (below) we invalidate the token + cancel any
    // in-flight filler TTS so the caller hears a brief filler then the real
    // response, with the carrier-buffer flush ensuring a clean transition.
    if (fillerPhrases.length > 0 && options.tts && !ttsStreamer) {
      // ttsStreamer path streams deltas directly — no LLM gap to fill in
      // that mode. Fillers only help the non-streaming path where we wait
      // for the full assistant text before TTS starts.
    }
    if ((fillerPhrases.length > 0 || fillerFor) && options.tts) {
      fillerToken += 1;
      const myToken = fillerToken;
      if (fillerTimer) clearTimeout(fillerTimer);
      // Kick the content-aware acknowledgement call off RIGHT NOW (parallel
      // to the main LLM call) so by the time the static-filler timer fires
      // it's typically already resolved. Race against fillerForTimeoutMs so
      // a slow / hung acknowledgement call never blocks the filler audio.
      const fillerForPromise: Promise<string | null> | null = fillerFor
        ? Promise.race<string | null>([
            (async () => {
              try {
                const v = await fillerFor({
                  sessionId: options.id,
                  turnId: turn.id,
                  userText: turn.text ?? "",
                });

                return v && v.trim().length > 0 ? v : null;
              } catch {
                return null;
              }
            })(),
            new Promise<null>((resolve) =>
              setTimeout(() => resolve(null), fillerForTimeoutMs),
            ),
          ])
        : null;

      fillerTimer = setTimeout(() => {
        fillerTimer = null;
        // Token mismatch means a newer turn started; abandon this filler.
        if (myToken !== fillerToken) return;
        // If real TTS for this turn has already started flowing, skip.
        if (activeTTSTurnId === turn.id) return;
        void runSerial("filler.send", async () => {
          // Re-check inside the queue — between schedule and run the real
          // assistant TTS may have started.
          if (myToken !== fillerToken || activeTTSTurnId === turn.id) return;
          // Prefer the content-aware phrase. If it's still pending we wait
          // for the remaining timeout budget; if it returned null we fall
          // through to a static random phrase.
          let phrase: string | null = null;
          let source: "fillerFor" | "static" = "static";
          if (fillerForPromise) {
            phrase = await fillerForPromise;
            if (phrase) source = "fillerFor";
            if (myToken !== fillerToken || activeTTSTurnId === turn.id) return;
          }
          if (!phrase && fillerPhrases.length > 0) {
            phrase =
              fillerPhrases[Math.floor(Math.random() * fillerPhrases.length)] ??
              null;
            source = "static";
          }
          if (!phrase) return;
          const adapterSession = await ensureTTSSession();
          if (!adapterSession) return;
          fillerActive = true;
          // Trace BEFORE the send so hosts can correlate against
          // tts_send_started / barge_in events even if the send itself
          // throws. `phrase` is small (≤ ~30 chars) — fine to inline.
          void appendTurnLatencyStage({
            metadata: { phrase, source },
            stage: "filler_sent",
            turnId: turn.id,
          }).catch(() => {});
          try {
            await adapterSession.send(phrase);
          } catch {
            // TTS errors on a filler are non-fatal — the real response still plays.
            fillerActive = false;
          }
        });
      }, fillerDelayMs);
    }

    // Wrap onTurn in try/catch + a HARD TIMEOUT + log to stderr so a
    // thrown/hung LLM call is VISIBLE (silent failures here mean the caller
    // sits in dead air). Anything we catch here also lets the safeguard
    // below fire its default ack rather than just leaving the turn
    // dangling.
    //
    // The hard timeout (default 45s) is defensive — the OpenAI/Anthropic
    // model layers have their own 60s timeouts, but those have been
    // observed to NOT fire in some hang scenarios (operationQueue
    // serialization races, AbortController-doesn't-propagate-to-stream
    // edge cases). This outer race guarantees a turn always resolves,
    // pass or fail, within `routeOnTurnTimeoutMs` so the safeguard can
    // speak. Set to 0 to disable.
    const onTurnTimeoutMs = options.routeOnTurnTimeoutMs ?? 45_000;
    let committedOutput:
      | Awaited<ReturnType<typeof options.route.onTurn>>
      | undefined;
    const onTurnStartedAt = Date.now();
    // How long between the user's turn committing and us actually invoking the
    // route — if THIS is the slow part, the delay is upstream of the model (e.g.
    // operationQueue serialization behind the greeting audio), not the LLM.
    logVoiceTiming(
      session.id,
      "session.commit-to-onturn",
      onTurnStartedAt - (turn.committedAt || onTurnStartedAt),
      { fillerScheduled: fillerTimer !== null },
    );
    // P3: if eager generation ran on this exact utterance (the caller stayed
    // quiet — committed text equals what we speculated on), ADOPT it: await the
    // single already-running generation and hand its text to onTurn, which skips
    // its own model call. This is the latency win AND it keeps one generation per
    // turn. On any other outcome we ABORT the speculation so a wasted/stuck call
    // never holds the model slot or delays onTurn's fresh generation.
    const pendingSpeculation = speculation;
    // Detach from state WITHOUT aborting (the adopt path below needs it alive).
    speculation = null;
    speculationAttempted = false;
    let reusableSpeculation: { text: string } | undefined;
    if (pendingSpeculation && pendingSpeculation.pendingText === turn.text) {
      // Adopt — but never wait forever: a wedged speculation is aborted and the
      // turn generates fresh instead of hanging.
      const speculated = await Promise.race([
        pendingSpeculation.promise,
        new Promise<null>((resolve) => {
          setTimeout(() => resolve(null), SPECULATION_ADOPT_TIMEOUT_MS);
        }),
      ]);
      if (speculated?.text) {
        reusableSpeculation = { text: speculated.text };
        logVoiceTiming(session.id, "p3.adopted-speculation", 0, {
          chars: speculated.text.length,
        });
      } else {
        // Timed out or produced nothing — cancel it, onTurn generates fresh.
        pendingSpeculation.controller.abort();
      }
    } else if (pendingSpeculation) {
      // Diverged — the caller said more. Cancel the wasted speculation so it
      // doesn't run concurrently with / queue ahead of onTurn's real generation.
      pendingSpeculation.controller.abort();
    }
    try {
      const onTurnPromise = options.route.onTurn({
        api: api,
        context: options.context,
        liveOps: liveOpsControl
          ? {
              control: liveOpsControl,
              injectedInstruction,
            }
          : undefined,
        onTextDelta: ttsStreamer?.push,
        session,
        speculativeReply: reusableSpeculation,
        turn,
      });
      if (onTurnTimeoutMs > 0) {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const timeoutPromise = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(
              new Error(`route.onTurn hard-timeout after ${onTurnTimeoutMs}ms`),
            );
          }, onTurnTimeoutMs);
        });
        try {
          committedOutput = await Promise.race([onTurnPromise, timeoutPromise]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      } else {
        committedOutput = await onTurnPromise;
      }
      recordVoiceSuccess("replies");
    } catch (error) {
      const message = toError(error).message;
      recordVoiceFailure("replies", "turn-failed", error);
      logger.warn("voice route.onTurn failed", {
        elapsedMs: Date.now() - onTurnStartedAt,
        error: message,
        sessionId: options.id,
        turnId: turn.id,
      });
      // Also log to console.error so the failure shows up in stdout-only
      // hosting (systemd journals, Docker logs) where the structured logger
      // backend may swallow it.
      console.error(
        `[voice] onTurn failed for session ${options.id} turn ${turn.id} after ${Date.now() - onTurnStartedAt}ms:`,
        message,
      );
      await appendTrace({
        payload: {
          elapsedMs: Date.now() - onTurnStartedAt,
          error: message,
          stage: "route.onTurn",
        },
        session,
        turnId: turn.id,
        type: "session.error",
      });
      committedOutput = undefined;
      // Don't rethrow — fall through to the audio-wasn't-sent safeguard
      // below so the caller hears the defaultSilentTurnAck instead of dead
      // air.
    }
    // Meter the conversational LLM cost for this turn. The model adapter reports
    // token usage on the turn result; record it into the per-session cost
    // accountant (correct attribution) so it lands in the `llm` cost channel —
    // previously never recorded, so voice conversation spend was invisible.
    if (options.costAccountant && committedOutput?.usage) {
      options.costAccountant.recordLLM(committedOutput.usage);
    }
    const output = {
      assistantText: committedOutput?.assistantText,
      citations: committedOutput?.citations,
      complete: committedOutput?.complete,
      escalate: committedOutput?.escalate,
      noAnswer: committedOutput?.noAnswer,
      result: committedOutput?.result,
      transfer: committedOutput?.transfer,
      voicemail: committedOutput?.voicemail,
    };

    if (output.citations && output.citations.length > 0) {
      const turnCitations = output.citations;
      await writeSession((currentSession) => {
        setTurnResult(currentSession, turn.id, { citations: turnCitations });
      });
    }

    // Flush the streamed reply (tail + pending sends). `streamed` is false when
    // the model never called onTextDelta (a non-streaming adapter) — those fall
    // through to the one-shot send below.
    const streamResult = ttsStreamer ? await ttsStreamer.finish() : undefined;

    if (streamResult?.streamed) {
      output.assistantText = streamResult.fullText || output.assistantText;
      if (output.assistantText) {
        const finalText = output.assistantText;
        await writeSession((currentSession) => {
          setTurnResult(currentSession, turn.id, { assistantText: finalText });
        });
        await send({ text: finalText, turnId: turn.id, type: "assistant" });
        await appendTrace({
          payload: {
            assistantMode: resolveVoiceAssistantMode(options),
            realtimeConfigured: Boolean(options.realtime),
            text: finalText,
            ttsConfigured: Boolean(options.tts),
          },
          session,
          turnId: turn.id,
          type: "turn.assistant",
        });
      }
    } else if (output?.assistantText) {
      const assistantTextStartedAt = Date.now();
      await writeSession((currentSession) => {
        setTurnResult(currentSession, turn.id, {
          assistantText: output.assistantText,
        });
      });
      await send({
        text: output.assistantText,
        turnId: turn.id,
        type: "assistant",
      });
      await appendTurnLatencyStage({
        at: assistantTextStartedAt,
        session,
        stage: "assistant_text_started",
        turnId: turn.id,
      });
      await appendTrace({
        payload: {
          assistantMode: resolveVoiceAssistantMode(options),
          realtimeConfigured: Boolean(options.realtime),
          text: output.assistantText,
          ttsConfigured: Boolean(options.tts),
        },
        session,
        turnId: turn.id,
        type: "turn.assistant",
      });

      try {
        const activeTTSSession = await ensureTTSSession();
        if (activeTTSSession) {
          // Real assistant audio is about to start — invalidate any pending
          // filler timer + flush any in-flight filler TTS via the carrier
          // clear, so the caller hears the filler-end then the real reply
          // instead of a stacked overlap. fillerActive is also cleared.
          fillerToken += 1;
          if (fillerTimer) {
            clearTimeout(fillerTimer);
            fillerTimer = null;
          }
          if (fillerActive) {
            await cancelActiveTTS("filler-superseded").catch(() => {});
            fillerActive = false;
          }
          const ttsStartedAt = Date.now();
          activeTTSTurnId = turn.id;
          await appendTurnLatencyStage({
            at: ttsStartedAt,
            session,
            stage: "tts_send_started",
            turnId: turn.id,
          });
          await activeTTSSession.send(output.assistantText);
          lastTtsSendAt = Date.now();
          if (options.costAccountant) {
            options.costAccountant.recordTTS({
              characters: output.assistantText.length,
            });
          }
          await appendTurnLatencyStage({
            session,
            stage: "tts_send_completed",
            turnId: turn.id,
          });
          await appendTrace({
            payload: {
              elapsedMs: Date.now() - ttsStartedAt,
              status: "sent",
            },
            session,
            turnId: turn.id,
            type: "turn.assistant",
          });
        } else if (options.realtime) {
          const activeRealtimeSession =
            (await ensureAdapter()) as RealtimeAdapterSession;
          const realtimeStartedAt = Date.now();
          activeTTSTurnId = turn.id;
          await appendTurnLatencyStage({
            at: realtimeStartedAt,
            session,
            stage: "tts_send_started",
            turnId: turn.id,
          });
          await activeRealtimeSession.send(output.assistantText);
          await appendTurnLatencyStage({
            session,
            stage: "tts_send_completed",
            turnId: turn.id,
          });
          await appendTrace({
            payload: {
              elapsedMs: Date.now() - realtimeStartedAt,
              mode: "realtime",
              status: "sent",
            },
            session,
            turnId: turn.id,
            type: "turn.assistant",
          });
        }
      } catch (error) {
        logger.warn("voice assistant audio send failed", {
          error: toError(error).message,
          sessionId: options.id,
          turnId: turn.id,
        });
        await appendTrace({
          payload: {
            error: toError(error).message,
            status: options.realtime
              ? "realtime-send-failed"
              : "tts-send-failed",
          },
          session,
          turnId: turn.id,
          type: "session.error",
        });
      }
    }

    // SAFEGUARD: NEVER leave a turn with no spoken response.
    //
    // If the model returned ONLY tool calls (no assistantText, no streamed
    // text) AND isn't ending the call (no complete/transfer/escalate/
    // voicemail/noAnswer signal), the caller would hear silence after their
    // turn — which they always read as "the line dropped" and bail out of
    // the conversation. Speak a minimal default ack so there's something on
    // the wire. Operators can configure this via `defaultSilentTurnAck`
    // (default "Sorry, one moment.") — set to "" to opt out.
    const audioWasSent =
      Boolean(streamResult?.streamed) || Boolean(output?.assistantText?.trim());
    const turnIsEnding =
      Boolean(output?.complete) ||
      Boolean(output?.transfer) ||
      Boolean(output?.escalate) ||
      Boolean(output?.voicemail) ||
      Boolean(output?.noAnswer);
    if (!audioWasSent && !turnIsEnding) {
      const fallback =
        typeof options.defaultSilentTurnAck === "string"
          ? options.defaultSilentTurnAck
          : "Sorry, one moment.";
      if (fallback.trim() && options.tts) {
        try {
          const activeTTSSession = await ensureTTSSession();
          if (activeTTSSession) {
            // Same filler-cancel dance as the normal text path — we're now
            // about to send real audio, so any in-flight filler should yield.
            fillerToken += 1;
            if (fillerTimer) {
              clearTimeout(fillerTimer);
              fillerTimer = null;
            }
            if (fillerActive) {
              await cancelActiveTTS("filler-superseded").catch(() => {});
              fillerActive = false;
            }
            activeTTSTurnId = turn.id;
            await activeTTSSession.send(fallback);
            await appendTrace({
              payload: {
                assistantMode: resolveVoiceAssistantMode(options),
                fallback: true,
                realtimeConfigured: Boolean(options.realtime),
                reason: "model-returned-no-text",
                text: fallback,
                ttsConfigured: Boolean(options.tts),
              },
              session,
              turnId: turn.id,
              type: "turn.assistant",
            });
            if (options.costAccountant) {
              options.costAccountant.recordTTS({
                characters: fallback.length,
              });
            }
          }
        } catch (error) {
          logger.warn("voice default-silent-turn-ack fallback send failed", {
            error: toError(error).message,
            sessionId: options.id,
            turnId: turn.id,
          });
        }
      }
    }

    if (output?.result !== undefined) {
      await writeSession((currentSession) => {
        setTurnResult(currentSession, turn.id, {
          result: output.result,
        });
      });
    }

    if (output?.transfer) {
      await transferInternal({
        metadata: output.transfer.metadata,
        reason: output.transfer.reason,
        result: output.result,
        target: output.transfer.target,
      });

      return;
    }

    if (output?.escalate) {
      await escalateInternal({
        metadata: output.escalate.metadata,
        reason: output.escalate.reason,
        result: output.result,
      });

      return;
    }

    if (output?.voicemail) {
      await markVoicemailInternal({
        metadata: output.voicemail.metadata,
        result: output.result,
      });

      return;
    }

    if (output?.noAnswer) {
      await markNoAnswerInternal({
        metadata: output.noAnswer.metadata,
        result: output.result,
      });

      return;
    }

    if (output?.complete) {
      await completeInternal(output.result);
    }
  };

  const completeTurn = async (
    session: TSession,
    turn: VoiceTurnRecord<TResult>,
  ) => {
    assistantTurnInProgress = true;
    clearStuckCloseWatchdog();
    try {
      await completeTurnInternal(session, turn);
    } finally {
      assistantTurnInProgress = false;
      const latest = await readSession();
      if (
        latest.status !== "completed" &&
        latest.status !== "failed" &&
        !latest.call?.endedAt
      ) {
        // Give the caller a full response window measured from when Voice
        // finishes its own work, not from when their previous turn committed.
        kickStuckCloseWatchdog();
      }
    }
  };

  const commitTurnInternal = async (
    reason: VoiceEndOfTurnEvent["reason"] = "manual",
  ) => {
    clearSilenceTimer();
    lastTurnCompleteConfidence = null;
    // The caller's turn is ending — clear the backchannel speech window so cues
    // don't carry over into (or fire at the seam of) the next turn.
    backchannelDriver?.reset();
    amdLastTurnCommitAt = Date.now();

    const session = await readSession();
    if (session.status === "completed" || session.status === "failed") {
      return;
    }

    const text = buildTurnText(
      session.currentTurn.transcripts,
      session.currentTurn.partialText,
      {
        partialEndedAtMs: session.currentTurn.partialEndedAt,
        partialStartedAtMs: session.currentTurn.partialStartedAt,
      },
    );
    let transcripts = session.currentTurn.transcripts.length
      ? session.currentTurn.transcripts.map(cloneTranscript)
      : [];
    let finalText = text;
    const transcriptStabilityAge =
      session.currentTurn.lastTranscriptAt !== undefined
        ? Date.now() - session.currentTurn.lastTranscriptAt
        : undefined;

    const fallbackSelection = await runFallbackTranscription(
      text,
      session.currentTurn.transcripts,
    );

    const source: "fallback" | "primary" =
      fallbackSelection?.source ?? "primary";
    const fallbackUsed = fallbackSelection?.fallbackUsed ?? false;
    const fallbackDiagnostics = fallbackSelection?.diagnostics;
    if (fallbackSelection) {
      finalText = fallbackSelection.text;
      transcripts = fallbackSelection.transcripts.length
        ? fallbackSelection.transcripts.map(cloneTranscript)
        : transcripts.length
          ? transcripts
          : [
              {
                id: createId(),
                isFinal: false,
                text: finalText,
              },
            ];

      if (fallbackSelection.fallbackUsed) {
        logger.info("voice fallback turn selected", {
          reason,
          sessionId: options.id,
          text: finalText,
        });
      }
    }

    const correctionSelection = await runTurnCorrection({
      fallbackDiagnostics,
      fallbackUsed,
      session,
      source,
      text: finalText,
      transcripts,
    });
    const correctionDiagnostics = correctionSelection?.diagnostics;
    if (correctionSelection) {
      finalText = correctionSelection.text;
    }

    if (!finalText) {
      return;
    }

    if (isDuplicateTurnCommit(session, finalText)) {
      logger.debug("voice turn commit deduped", {
        reason,
        sessionId: options.id,
      });

      return;
    }

    if (
      typeof transcriptStabilityAge === "number" &&
      transcriptStabilityAge < turnDetection.transcriptStabilityMs &&
      reason !== "manual"
    ) {
      scheduleTurnCommit(
        turnDetection.transcriptStabilityMs - transcriptStabilityAge,
        reason,
        false,
      );

      return;
    }

    const costEstimate = createTurnCostEstimate({
      fallbackAttemptCount: fallbackAttemptsForCurrentTurn,
      fallbackPassCostUnit: options.costTelemetry?.fallbackPassCostUnit,
      fallbackReplayAudioMs: fallbackReplayAudioMsForCurrentTurn,
      primaryAudioMs: getBufferedAudioDurationMs(
        currentTurnAudio.map((audio) => audio.chunk),
      ),
      primaryPassCostUnit: options.costTelemetry?.primaryPassCostUnit,
    });
    if (options.costAccountant && costEstimate.totalBillableAudioMs > 0) {
      options.costAccountant.recordSTT({
        audioMs: costEstimate.totalBillableAudioMs,
      });
    }

    const drainedAttachments =
      pendingUserAttachments.length > 0
        ? pendingUserAttachments.splice(0, pendingUserAttachments.length)
        : undefined;
    const turn: VoiceTurnRecord<TResult> = {
      attachments: drainedAttachments,
      committedAt: Date.now(),
      id: createId(),
      text: finalText,
      quality: createTurnQuality(
        transcripts,
        source,
        fallbackUsed,
        fallbackDiagnostics,
        correctionDiagnostics,
        costEstimate,
      ),
      transcripts:
        transcripts.length > 0
          ? transcripts
          : [
              {
                id: createId(),
                isFinal: false,
                text: finalText,
              },
            ],
    };

    const updatedSession = await writeSession((currentSession) => {
      currentSession.committedTurnIds = [
        ...currentSession.committedTurnIds,
        turn.id,
      ];
      currentSession.currentTurn = createEmptyCurrentTurn();
      currentSession.lastActivityAt = Date.now();
      currentSession.status = "active";
      currentSession.turns = [...currentSession.turns, turn];
      markTurnCommitted(currentSession, finalText, transcripts);
    });
    speechDetected = false;
    // `currentTurn` was replaced above, including lastTranscriptAt. A health
    // phase from the committed turn must not survive that reset: otherwise the
    // next packet compares an old phase start with an empty new turn and falsely
    // declares STT deaf immediately after a healthy transcript.
    resetSttHealthWindow();
    rewindFallbackTurnAudio();

    logger.info("voice turn committed", {
      reason,
      sessionId: options.id,
      turnId: turn.id,
    });

    await options.costTelemetry?.onTurnCost?.({
      api,
      context: options.context,
      estimate: costEstimate,
      session: updatedSession,
      turn,
    });
    await appendTrace({
      payload: {
        correctionChanged: correctionDiagnostics?.changed,
        correctionProvider: correctionDiagnostics?.provider,
        fallbackUsed,
        reason,
        source,
        text: turn.text,
        transcriptCount: turn.transcripts.length,
      },
      session: updatedSession,
      turnId: turn.id,
      type: "turn.committed",
    });
    await appendTrace({
      payload: {
        ...costEstimate,
      },
      session: updatedSession,
      turnId: turn.id,
      type: "turn.cost",
    });
    const firstTranscriptAt = turn.transcripts
      .map((transcript) => transcript.endedAtMs ?? transcript.startedAtMs)
      .filter((value): value is number => typeof value === "number")
      .sort((left, right) => left - right)[0];
    const finalTranscriptAt = turn.transcripts
      .filter((transcript) => transcript.isFinal)
      .map((transcript) => transcript.endedAtMs ?? transcript.startedAtMs)
      .filter((value): value is number => typeof value === "number")
      .sort((left, right) => left - right)[0];
    if (firstTranscriptAt !== undefined) {
      await appendTurnLatencyStage({
        at: firstTranscriptAt,
        session: updatedSession,
        stage: "speech_detected",
        turnId: turn.id,
      });
    }
    if (finalTranscriptAt !== undefined) {
      await appendTurnLatencyStage({
        at: finalTranscriptAt,
        session: updatedSession,
        stage: "final_transcript",
        turnId: turn.id,
      });
    }
    await appendTurnLatencyStage({
      at: turn.committedAt,
      session: updatedSession,
      stage: "turn_committed",
      turnId: turn.id,
    });

    await send({
      turn,
      type: "turn",
    });
    if (options.stt && options.sttLifecycle === "turn-scoped") {
      await closeAdapter("turn-commit");
    }
    await completeTurn(updatedSession, turn);
  };

  // Emit one assistant-spoken line (greeting, resume re-orientation, or STT-deaf
  // recovery) as an assistant message + synthesize it, out of band from the turn
  // loop. Closure-scoped so both connectInternal and the STT-health watchdog can
  // use it. A synthesis failure must never abort the session.
  const speakAssistantLine = async (text: string) => {
    if (!text.trim()) {
      return;
    }

    const lineTurnId = createId();
    await send({ text, turnId: lineTurnId, type: "assistant" });
    try {
      const lineTTSSession = await ensureTTSSession();
      if (lineTTSSession) {
        activeTTSTurnId = lineTurnId;
        await lineTTSSession.send(text);
        lastTtsSendAt = Date.now();
      } else if (options.realtime) {
        const lineRealtimeSession =
          (await ensureAdapter()) as RealtimeAdapterSession;
        activeTTSTurnId = lineTurnId;
        await lineRealtimeSession.send(text);
        lastTtsSendAt = Date.now();
      }
    } catch {
      // A synthesis failure must not abort the session.
    }
  };

  const resolveSessionLine = async (
    line: string | ((input: { session: TSession }) => string | Promise<string>),
    sessionForLine: TSession,
  ) => (typeof line === "function" ? line({ session: sessionForLine }) : line);

  // Resolve + speak a configured line, swallowing any error from the resolver
  // itself (speakAssistantLine already swallows synthesis errors).
  const speakResolvedLine = async (
    line: string | ((input: { session: TSession }) => string | Promise<string>),
    sessionForLine: TSession,
  ) => {
    try {
      await speakAssistantLine(await resolveSessionLine(line, sessionForLine));
    } catch {
      // Never abort the session over a recovery/greeting line.
    }
  };

  // Fire the configured STT-deaf recovery re-prompt, cooldown-guarded so a single
  // stale episode (which can trigger several reconnect attempts in a flap) only
  // re-prompts once. Extracted so the watchdog call site stays a flat statement.
  const maybeSpeakSttRecovery = (nowMs: number, sessionForLine: TSession) => {
    if (!options.sttRecoveryLine) return;
    if (nowMs - lastSttRecoverySpokenAt < STT_RECOVERY_COOLDOWN_MS) return;
    lastSttRecoverySpokenAt = nowMs;
    void speakResolvedLine(options.sttRecoveryLine, sessionForLine);
  };

  const connectInternal = async (nextSocket: {
    close: (code?: number, reason?: string) => void | Promise<void>;
    send: (data: string | Uint8Array | ArrayBuffer) => void | Promise<void>;
  }) => {
    socket = nextSocket;

    const existingSession = await store.get(options.id);
    let session =
      existingSession ??
      createVoiceSessionRecord<TSession>(options.id, options.scenarioId);

    if (options.scenarioId && session.scenarioId !== options.scenarioId) {
      session.scenarioId = options.scenarioId;
    }

    if (options.sessionMetadata) {
      session.metadata = {
        ...((session.metadata && typeof session.metadata === "object"
          ? session.metadata
          : {}) as Record<string, unknown>),
        ...options.sessionMetadata,
      } as TSession["metadata"];
    }

    ensureCommittedTurnGuard(session);
    let shouldFireOnSession = !existingSession;
    if (
      existingSession?.scenarioId &&
      options.scenarioId &&
      existingSession.scenarioId !== options.scenarioId
    ) {
      session = resetVoiceSessionRecord<TSession>(
        options.id,
        existingSession,
        options.scenarioId,
      );
      shouldFireOnSession = true;
    }
    rewindFallbackTurnAudio();

    if (existingSession?.status === "reconnecting") {
      const nextAttempts = existingSession.reconnect.attempts + 1;
      const reconnectExpired =
        existingSession.reconnect.lastDisconnectAt !== undefined &&
        Date.now() - existingSession.reconnect.lastDisconnectAt >
          reconnect.timeout;
      const tooManyAttempts = nextAttempts > reconnect.maxAttempts;

      if (
        reconnect.strategy === "fail" &&
        (reconnectExpired || tooManyAttempts)
      ) {
        await failInternal(
          new Error("Voice session reconnect policy exhausted"),
        );

        return;
      }

      if (
        reconnect.strategy === "restart" &&
        (reconnectExpired || tooManyAttempts)
      ) {
        session = resetVoiceSessionRecord<TSession>(
          options.id,
          existingSession,
          options.scenarioId,
        );
        shouldFireOnSession = true;
      } else {
        session = {
          ...existingSession,
          reconnect: {
            ...existingSession.reconnect,
            attempts: nextAttempts,
          },
          status: "active",
        };
      }
    }

    const pauseRemainingMs = session.pause
      ? session.pause.expiresAt - Date.now()
      : 0;
    callerPaused = pauseRemainingMs > 0;
    if (!callerPaused) {
      session.pause = undefined;
    }

    if (session.status === "completed" || session.status === "failed") {
      await store.set(options.id, session);
      await send({
        pauseExpiresAt: session.pause?.expiresAt,
        paused: Boolean(session.pause),
        sessionId: options.id,
        status: session.status,
        sessionMetadata:
          session.metadata && typeof session.metadata === "object"
            ? session.metadata
            : undefined,
        scenarioId: session.scenarioId,
        type: "session",
      });
      if (session.status === "completed") {
        await send({
          sessionId: options.id,
          type: "complete",
        });
      }

      return;
    }

    // Provider setup is transactional from the caller's perspective: persist a
    // resumable initializing snapshot, but do not emit an active session or
    // lifecycle start until every provider listener is installed successfully.
    session.status = "reconnecting";
    await store.set(options.id, session);
    await ensureAdapter();
    session.status = "active";
    if (shouldFireOnSession) {
      pushCallLifecycleEvent(session, {
        type: "start",
      });
    }
    await store.set(options.id, session);
    if (shouldFireOnSession) {
      await appendTrace({
        payload: {
          type: "start",
        },
        session,
        type: "call.lifecycle",
      });
      await sendCallLifecycle(session);
    }
    await send({
      pauseExpiresAt: session.pause?.expiresAt,
      paused: callerPaused,
      sessionId: options.id,
      status: session.status,
      sessionMetadata:
        session.metadata && typeof session.metadata === "object"
          ? session.metadata
          : undefined,
      scenarioId: session.scenarioId,
      type: "session",
    });
    await sendReplay(session);

    // shouldFireOnSession === false means we're CONTINUING an existing session
    // (a reconnect, or a fresh process resuming it from a persistent store).
    const isResume = !shouldFireOnSession;
    if (shouldFireOnSession) {
      await options.route.onCallStart?.({
        api,
        context: options.context,
        session,
      });
      await options.route.onSession?.({
        api,
        context: options.context,
        session,
      });
    } else {
      // onCallStart/onSession don't re-fire on a resume — give the app a chance
      // to rebuild per-session in-memory state (caller context, paced flags)
      // that didn't survive a process restart, BEFORE any resume re-greeting.
      await options.route.onResume?.({
        api,
        context: options.context,
        session,
      });
    }

    resumePendingTurnCommit(session);

    warmTTSSession();
    if (callerPaused) {
      schedulePauseTimeout(pauseRemainingMs);
    } else {
      kickCallSilenceWatchdog();
      // Start the wedged-call deadline at connect so the greeting + first answer
      // window is covered; real caller progress (partials / committed turns)
      // resets it, the assistant's own speech does not.
      kickStuckCloseWatchdog();
      kickIdleRepromptWatchdog(true);
    }
    if (!callerPaused) {
      startAmdEvaluationTimer();
    }

    // Persist the initial greeting claim before emitting it. A transport flap
    // before the caller's first answer must not replay the full introduction on
    // every reconnect; the persisted marker survives both socket replacement and
    // process restart. Mark-before-send gives the greeting at-most-once semantics
    // even when the socket drops during delivery.
    if (
      !callerPaused &&
      options.greeting &&
      session.greetingDeliveredAt === undefined
    ) {
      session.greetingDeliveredAt = Date.now();
      await store.set(options.id, session);
      await speakResolvedLine(options.greeting, session);
    } else if (
      !callerPaused &&
      isResume &&
      options.resumeGreeting &&
      session.turns.length > 0
    ) {
      await speakResolvedLine(options.resumeGreeting, session);
    }
  };

  const disconnectInternal = async (event?: VoiceCloseEvent) => {
    clearSilenceTimer();
    clearStuckCloseWatchdog();
    clearIdleRepromptWatchdog();
    await closeTTSSession(event?.reason);
    await closeAdapter(event?.reason);
    rewindFallbackTurnAudio();

    if (reconnect.strategy === "fail") {
      await failInternal(
        new Error(event?.reason ?? "Voice socket disconnected"),
      );

      return;
    }

    await writeSession((session) => {
      if (session.status === "completed" || session.status === "failed") {
        return;
      }

      session.lastActivityAt = Date.now();
      session.reconnect.lastDisconnectAt = Date.now();
      session.status = "reconnecting";
    });
    speechDetected = false;
  };

  const receiveAudioInternal = async (audio: ArrayBuffer | ArrayBufferView) => {
    const session = await readSession();
    if (session.status === "completed" || session.status === "failed") {
      return;
    }
    if (callerPaused) {
      return;
    }

    const adapter = await ensureAdapter();
    let inboundAudio = audio;
    if (options.noiseSuppressor) {
      try {
        const suppressed = await options.noiseSuppressor.process({
          format: options.noiseSuppressorFormat ?? DEFAULT_FORMAT,
          pcm: audio,
        });
        inboundAudio = suppressed.bytes;
      } catch (error) {
        options.logger?.warn?.(
          `noise suppression failed, passing raw audio through: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    const conditionedAudio = conditionAudioChunk(
      inboundAudio,
      options.audioConditioning,
    );
    const audioLevel = measureAudioLevel(conditionedAudio);
    const shouldStoreAudio =
      speechDetected || audioLevel >= turnDetection.speechThreshold;

    let silenceElapsedMs: number | undefined;
    await writeSession((currentSession) => {
      currentSession.currentTurn.lastAudioAt = Date.now();
      currentSession.lastActivityAt = Date.now();
      currentSession.status = "active";

      if (audioLevel >= turnDetection.speechThreshold) {
        currentSession.currentTurn.lastSpeechAt = Date.now();
        currentSession.currentTurn.silenceStartedAt = undefined;
      } else if (
        speechDetected &&
        currentSession.currentTurn.silenceStartedAt === undefined
      ) {
        currentSession.currentTurn.silenceStartedAt = Date.now();
      }
      const startedAt = currentSession.currentTurn.silenceStartedAt;
      silenceElapsedMs =
        startedAt === undefined ? undefined : Date.now() - startedAt;
    });

    // P3 eager generation: the caller spoke and has now gone quiet for a beat —
    // generate the reply NOW so the model overlaps the rest of the silence + the
    // commit, regardless of which commit path (vendor early-commit or silence)
    // ultimately fires. Once per pause; cleared on resume/commit.
    if (
      options.route.speculate &&
      !speculationAttempted &&
      speechDetected &&
      silenceElapsedMs !== undefined &&
      silenceElapsedMs >= SPECULATIVE_DELAY_MS
    ) {
      speculationAttempted = true;
      void runSpeculation();
    }

    if (shouldStoreAudio) {
      pushTurnAudio(conditionedAudio);
    }

    if (recordingConfig?.userInputFormat) {
      const userBytes =
        conditionedAudio instanceof Uint8Array
          ? conditionedAudio
          : conditionedAudio instanceof ArrayBuffer
            ? new Uint8Array(conditionedAudio)
            : new Uint8Array(
                conditionedAudio.buffer,
                conditionedAudio.byteOffset,
                conditionedAudio.byteLength,
              );
      captureRecordingChunk("user", userBytes, recordingConfig.userInputFormat);
    }

    amdLastAudioLevel = audioLevel;
    if (audioLevel >= turnDetection.speechThreshold) {
      if (amdFirstAudioAt === undefined) {
        amdFirstAudioAt = Date.now();
      }
      // Barge-in (interrupting the assistant) is gated on a real STT partial
      // below, NOT on raw audio energy: a telephony line's continuous comfort
      // noise crosses speechThreshold and would falsely flush the assistant's
      // current utterance (e.g. cut the greeting). Energy still drives turn
      // detection (speechDetected / silence timers) here.
      speechDetected = true;
      kickCallSilenceWatchdog();
      // Track the caller's ongoing speech so a backchannel cue can fire once
      // they've been talking long enough (no-op unless backchannel is enabled).
      backchannelDriver?.noteSpeech();
      // Energy above threshold normally means the caller is mid-utterance, so we
      // clear the pending silence commit to defer end-of-turn. But raw energy
      // WITHOUT new STT words is almost always background/line noise — on a noisy
      // mic it crosses the threshold continuously and would defer the commit for
      // many seconds (observed: 12–13s after a terse answer like "no"). So only
      // treat energy as "still talking" while STT is actually producing words:
      // once we already have turn text and STT has gone quiet (no new transcript)
      // for >= silenceMs, the turn is over even though noise persists — fire the
      // silence commit instead of clearing it. STT word cadence (Deepgram emits
      // partials every ~100-300ms during real speech) is the truth signal; a
      // >= silenceMs gap in transcripts means they stopped, noise or not.
      const latest = await readSession();
      const sttQuietMs =
        latest.currentTurn.lastTranscriptAt !== undefined
          ? Date.now() - latest.currentTurn.lastTranscriptAt
          : Number.POSITIVE_INFINITY;
      const hasTurnTextDespiteNoise = Boolean(
        buildTurnText(
          latest.currentTurn.transcripts,
          latest.currentTurn.partialText,
          {
            partialEndedAtMs: latest.currentTurn.partialEndedAt,
            partialStartedAtMs: latest.currentTurn.partialStartedAt,
          },
        ),
      );
      if (hasTurnTextDespiteNoise && sttQuietMs >= turnDetection.silenceMs) {
        if (!silenceTimer) {
          scheduleSilenceCommit(0);
        }
      } else {
        clearSilenceTimer();
      }

      // ── STT-health watchdog ──────────────────────────────────────────────
      // The caller is producing speech energy. Track the continuous-speech phase
      // (a gap > STT_HEALTH_SPEECH_GAP_MS starts a new one), and if the phase has
      // run STT_HEALTH_STALE_MS with NO transcript landing in it, the STT stream
      // is dead — not merely quiet. Force-reconnect it (flap-budgeted, shared with
      // handleClose): closeAdapter nulls the session so the next inbound packet
      // re-opens a fresh stream, and we skip this chunk's send into the dead one.
      // Only the discrete-STT path can wedge like this; realtime adapters manage
      // their own transport.
      const nowMs = Date.now();
      // Assistant work is not caller speech. Some transports feed silence or
      // echo energy through the inbound stream during TTS; neither may advance
      // an STT-deaf window or trigger a recovery prompt over the active reply.
      if (assistantTurnInProgress) {
        resetSttHealthWindow();
      } else {
        if (nowMs - lastSpeechEnergyAt > STT_HEALTH_SPEECH_GAP_MS) {
          sttHealthPhaseStart = nowMs;
        }
        lastSpeechEnergyAt = nowMs;
        const lastTranscriptAt = latest.currentTurn.lastTranscriptAt ?? 0;
        if (
          !options.realtime &&
          sttSession &&
          lastTranscriptAt < sttHealthPhaseStart &&
          nowMs - sttHealthPhaseStart >= STT_HEALTH_STALE_MS
        ) {
          sttDeafConfirmedAt = nowMs;
          sttReconnectCount =
            nowMs - lastSttReconnectAt < STT_RECONNECT_FLAP_WINDOW_MS
              ? sttReconnectCount + 1
              : 1;
          lastSttReconnectAt = nowMs;
          sttHealthPhaseStart = nowMs; // give the fresh stream a clean window
          // Audibly re-prompt the caller so a deaf stream doesn't leave them
          // talking into silence. This cannot overlap a normal assistant turn:
          // assistantTurnInProgress resets the window above.
          maybeSpeakSttRecovery(nowMs, latest);
          recordVoiceFailure(
            "speech_input",
            "deaf",
            `no transcript for ${STT_HEALTH_STALE_MS}ms of continuous speech`,
            speechProvider("speech_input"),
          );
          if (sttReconnectCount <= MAX_STT_RECONNECTS_IN_FLAP_WINDOW) {
            await appendTrace({
              payload: {
                action: "stt-health-reconnect",
                attempt: sttReconnectCount,
                classification: "stt-deaf",
                recoverable: true,
                reason: `no transcript for ${STT_HEALTH_STALE_MS}ms of continuous speech`,
              },
              session: latest,
              type: "session.error",
            });
            await closeAdapter("stt stale; health-reconnect");

            return; // skip the send into the now-closed stream; next packet re-opens
          }
        }
      }
    } else if (speechDetected) {
      backchannelDriver?.noteSilence();
      const currentSession = await readSession();
      const hasTurnText = Boolean(
        buildTurnText(
          currentSession.currentTurn.transcripts,
          currentSession.currentTurn.partialText,
          {
            partialEndedAtMs: currentSession.currentTurn.partialEndedAt,
            partialStartedAtMs: currentSession.currentTurn.partialStartedAt,
          },
        ),
      );

      if (hasTurnText) {
        scheduleSilenceCommit(turnDetection.silenceMs, false);
      }
    }

    await adapter.send(conditionedAudio);
  };

  const closeInternal = async (
    reason: string | undefined,
    disposition: VoiceCallDisposition = "closed",
  ) => {
    const session = await writeSession((currentSession) => {
      if (
        currentSession.status !== "completed" &&
        currentSession.status !== "failed" &&
        !currentSession.call?.endedAt
      ) {
        currentSession.lastActivityAt = Date.now();
        currentSession.status = "completed";
        pushCallLifecycleEvent(currentSession, {
          disposition,
          reason,
          type: "end",
        });
      }
    });
    clearSilenceTimer();
    clearCallSilenceWatchdog();
    clearStuckCloseWatchdog();
    clearIdleRepromptWatchdog();
    clearPauseTimeout();
    clearAmdEvaluationTimer();
    if (options.noiseSuppressor?.close) {
      try {
        await options.noiseSuppressor.close();
      } catch {
        // suppressor teardown is best-effort
      }
    }
    await closeTTSSession(reason);
    await closeAdapter(reason);
    await persistRecordings();
    await finalizeCostReport(session);
    await Promise.resolve(socket.close(1000, reason));
    if (session.call?.endedAt && session.call.disposition === disposition) {
      await appendTrace({
        payload: {
          disposition,
          reason,
          type: "end",
        },
        session,
        type: "call.lifecycle",
      });
      await options.route.onCallEnd?.({
        api,
        context: options.context,
        disposition,
        reason,
        session,
      });
    }
  };

  const api: VoiceSessionHandle<TContext, TSession, TResult> = {
    id: options.id,
    attachUserMedia: async (attachment) => {
      pendingUserAttachments.push(attachment);
    },
    close: async (reason?: string) => {
      await runSerial("api.close", async () => {
        const disposition: VoiceCallDisposition =
          reason === "silence-timeout" ? "silence-timeout" : "closed";
        await closeInternal(reason, disposition);
      });
    },
    commitTurn: async (reason: VoiceEndOfTurnEvent["reason"] = "manual") =>
      runSerial("api.commitTurn", async () => {
        await commitTurnInternal(reason);
      }),
    configureSTT: async (configuration) =>
      runSerial("api.configureSTT", async () => {
        const adapter = await ensureAdapter();
        await adapter.configure?.(configuration);
      }),
    complete: async (result?: unknown) =>
      runSerial("api.complete", async () => {
        await completeInternal(result);
      }),
    connect: async (nextSocket) =>
      runSerial("api.connect", async () => {
        await connectInternal(nextSocket);
      }),
    disconnect: async (event?: VoiceCloseEvent) =>
      runSerial("api.disconnect", async () => {
        await disconnectInternal(event);
      }),
    escalate: async (input) =>
      runSerial("api.escalate", async () => {
        await escalateInternal(input);
      }),
    fail: async (error: unknown) =>
      runSerial("api.fail", async () => {
        await failInternal(error);
      }),
    markNoAnswer: async (input) =>
      runSerial("api.markNoAnswer", async () => {
        await markNoAnswerInternal(input);
      }),
    markVoicemail: async (input) =>
      runSerial("api.markVoicemail", async () => {
        await markVoicemailInternal(input);
      }),
    pause: async () =>
      runSerial("api.pause", async () => {
        await pauseInternal();
      }),
    receiveAudio: async (audio: ArrayBuffer | ArrayBufferView) =>
      runSerial("api.receiveAudio", async () => {
        await receiveAudioInternal(audio);
      }),
    resume: async () =>
      runSerial("api.resume", async () => {
        await resumeInternal();
      }),
    snapshot: async () => runSerial("api.snapshot", async () => readSession()),
    transfer: async (input) =>
      runSerial("api.transfer", async () => {
        await transferInternal(input);
      }),
    // Live-mutate turn detection. `turnDetection` is a mutable object held in
    // closure; every silence-timer scheduler reads through it, so the patch
    // takes effect on the next schedule. We clamp values defensively — a
    // tool-call gone rogue shouldn't be able to set silenceMs to 0 (instant
    // cut-off) or 5 minutes (effectively dead bot).
    setTurnDetection: async (patch) =>
      runSerial("api.setTurnDetection", async () => {
        if (patch.silenceMs !== undefined && Number.isFinite(patch.silenceMs)) {
          turnDetection.silenceMs = Math.max(
            300,
            Math.min(15000, Math.round(patch.silenceMs)),
          );
        }
        if (
          patch.speechThreshold !== undefined &&
          Number.isFinite(patch.speechThreshold)
        ) {
          turnDetection.speechThreshold = Math.max(
            0,
            Math.min(1, patch.speechThreshold),
          );
        }
        if (
          patch.transcriptStabilityMs !== undefined &&
          Number.isFinite(patch.transcriptStabilityMs)
        ) {
          turnDetection.transcriptStabilityMs = Math.max(
            0,
            Math.min(5000, Math.round(patch.transcriptStabilityMs)),
          );
        }

        return {
          silenceMs: turnDetection.silenceMs,
          speechThreshold: turnDetection.speechThreshold,
          transcriptStabilityMs: turnDetection.transcriptStabilityMs,
        };
      }),
    // This is deliberately not queued through runSerial: assistant tools run
    // inside the session's serialized turn and must be able to await this
    // transport-only control without deadlocking behind themselves.
    setPlaybackRate: async (rate) => {
      const clamped = Math.max(0.5, Math.min(2, Number(rate) || 1));
      await send({ rate: clamped, type: "playback_rate" });

      return clamped;
    },
  };

  return api;
};
