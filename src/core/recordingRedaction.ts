import {
  applyAudioRedaction,
  mergeAudioRedactionRanges,
  type AudioRedactionFill,
} from "@absolutejs/media";
import type { AudioFormat, Transcript } from "./types";
import {
  DEFAULT_VOICE_REDACTION_PATTERNS,
  type VoiceRedactionPattern,
} from "./redaction";

export type VoiceRecordingRedactionRange = {
  endMs: number;
  label?: string;
  startMs: number;
};

export type DeriveVoiceRecordingRedactionRangesInput = {
  synthetic: true;
  /** When the recording starts in epoch ms; used to convert absolute timestamps if transcripts use them. */
  recordingStartedAtEpochMs?: number;
  /** Optional padding around redaction ranges, in ms (default 100). */
  paddingMs?: number;
  /** Patterns to test against transcripts. Defaults to DEFAULT_VOICE_REDACTION_PATTERNS. */
  patterns?: ReadonlyArray<VoiceRedactionPattern>;
  /** Transcripts to scan. */
  transcripts: ReadonlyArray<Transcript>;
};

const matchesAnyPattern = (
  text: string,
  patterns: ReadonlyArray<VoiceRedactionPattern>,
): VoiceRedactionPattern | undefined => {
  for (const pattern of patterns) {
    pattern.regex.lastIndex = 0;
    if (pattern.regex.test(text)) {
      pattern.regex.lastIndex = 0;

      return pattern;
    }
  }

  return undefined;
};

export const deriveVoiceRecordingRedactionRanges = (
  input: DeriveVoiceRecordingRedactionRangesInput,
): VoiceRecordingRedactionRange[] => {
  if (input.synthetic !== true) throw Error("Use reviewed recording export");
  const patterns = input.patterns ?? DEFAULT_VOICE_REDACTION_PATTERNS;
  const padding = input.paddingMs ?? 100;
  if (
    !Number.isFinite(padding) ||
    padding < 0 ||
    !Array.isArray(input.transcripts) ||
    !input.transcripts.length
  )
    throw Error("Invalid timing");
  const baseEpoch = input.recordingStartedAtEpochMs;
  const out: VoiceRecordingRedactionRange[] = [];
  for (const transcript of input.transcripts) {
    const { startedAtMs: a, endedAtMs: b } = transcript;
    const epoch = baseEpoch ?? 0;
    if (
      transcript.isFinal !== true ||
      typeof a !== "number" ||
      typeof b !== "number" ||
      !Number.isFinite(a) ||
      !Number.isFinite(b) ||
      !Number.isFinite(epoch) ||
      epoch < 0 ||
      a < epoch ||
      b <= a ||
      typeof transcript.text !== "string"
    )
      throw Error("Incomplete transcript timing");
    const start = a - epoch,
      end = b - epoch;
    const matched = matchesAnyPattern(transcript.text, patterns);
    if (!matched) continue;
    out.push({
      endMs: end + padding,
      label: matched.label,
      startMs: Math.max(0, start - padding),
    });
  }

  return out;
};

export type RedactVoiceRecordingInput = {
  synthetic: true;
  /** Raw pcm_s16le bytes of the recorded artifact. */
  pcm: ArrayBuffer | ArrayBufferView;
  /** Format of the recording (must be raw pcm_s16le). */
  format: AudioFormat;
  /** Final transcripts with timing, scanned for sensitive content. */
  transcripts: ReadonlyArray<Transcript>;
  recordingStartedAtEpochMs?: number;
  paddingMs?: number;
  patterns?: ReadonlyArray<VoiceRedactionPattern>;
  /** Bleep style — silence (default) or a tone. */
  fill?: AudioRedactionFill;
};

export type RedactVoiceRecordingResult = {
  /** The redacted pcm_s16le bytes. */
  bytes: Uint8Array;
  /** The merged ranges that were bleeped. */
  ranges: VoiceRecordingRedactionRange[];
  /** How many ranges were redacted. */
  redactedCount: number;
};

/**
 * End-to-end recording redaction: derives sensitive ranges from final
 * transcripts, merges overlaps, and applies the audio bleep via
 * `@absolutejs/media`'s `applyAudioRedaction`. Returns the redacted bytes
 * for offline processing. Only the managed export API verifies coverage.
 */
export const redactVoiceRecording = (
  input: RedactVoiceRecordingInput,
): RedactVoiceRecordingResult => {
  if (input.synthetic !== true) throw Error("Use reviewed recording export");
  const duration =
    (input.pcm.byteLength * 1000) /
    (2 * input.format.channels * input.format.sampleRateHz);
  if (
    input.transcripts.some(
      (t) => t.endedAtMs! - (input.recordingStartedAtEpochMs ?? 0) > duration,
    )
  )
    throw Error("Timing outside recording");
  const derived = deriveVoiceRecordingRedactionRanges({
    synthetic: true,
    transcripts: input.transcripts,
    ...(input.recordingStartedAtEpochMs !== undefined
      ? { recordingStartedAtEpochMs: input.recordingStartedAtEpochMs }
      : {}),
    ...(input.paddingMs !== undefined ? { paddingMs: input.paddingMs } : {}),
    ...(input.patterns !== undefined ? { patterns: input.patterns } : {}),
  });
  const ranges = mergeAudioRedactionRanges(
    derived.map((r) => ({ ...r, endMs: Math.min(duration, r.endMs) })),
  );
  const bytes = applyAudioRedaction(input.pcm, input.format, ranges, {
    ...(input.fill !== undefined ? { fill: input.fill } : {}),
  });

  return {
    bytes,
    ranges,
    redactedCount: ranges.length,
  };
};
