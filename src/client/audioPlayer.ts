import { createTimeStretcher, type TimeStretcher } from "./timeStretch";
import type {
  AudioFormat,
  VoiceAudioIntegrity,
  VoiceAudioPlayer,
  VoiceAudioPlayerOptions,
  VoiceAudioPlayerSource,
  VoiceAudioPlayerState,
  VoiceStreamState,
} from "../core/types";

// Process-wide registry of audio players that are live AT ONCE. For a single
// voice call there should only ever be ONE assistant player; 2+ means two
// streams are playing together = the "overlapping voices" garble. The set holds
// each live player's re-sample callback so that when one goes active, EVERY live
// player records the new peak (otherwise an already-playing player wouldn't
// notice a second one starting after it).
const activeAudioPlayers = new Set<() => void>();

const DEFAULT_LOOKAHEAD_MS = 15;
const DEFAULT_VOLUME = 1;
const DEFAULT_PLAYBACK_RATE = 1;
const MIN_PLAYBACK_RATE = 0.5;
const MAX_PLAYBACK_RATE = 2;
// Within this of 1.0 we skip the time-stretcher and play the decoded buffer
// untouched, so the default (un-adjusted) path is byte-for-byte unchanged.
const STRETCH_BYPASS_EPSILON = 0.01;
// Small FFT — we only need a coarse RMS amplitude for a visualizer, cheaply.
const ANALYSER_FFT_SIZE = 256;
const PCM_BYTE_MIDPOINT = 128;
// A scheduling lag larger than this (between when a chunk could start and where
// the queue ended) counts as an audible gap/underrun, not normal jitter.
const GAP_EPSILON_S = 0.03;

type VoiceAudioChunk = VoiceStreamState["assistantAudio"][number];

type MinimalAudioBuffer = {
  duration: number;
  getChannelData: (channel: number) => Float32Array;
};

type MinimalAudioBufferSourceNode = {
  buffer: MinimalAudioBuffer | null;
  connect: (destination: unknown) => void;
  disconnect?: () => void;
  onended: (() => void) | null;
  playbackRate?: { value: number };
  start: (when?: number) => void;
  stop?: () => void;
};

type MinimalGainNode = {
  connect?: (destination: unknown) => void;
  disconnect?: () => void;
  gain: {
    setValueAtTime?: (value: number, time: number) => void;
    value: number;
  };
};

type MinimalAnalyserNode = {
  connect?: (destination: unknown) => void;
  disconnect?: () => void;
  fftSize: number;
  getByteTimeDomainData: (array: Uint8Array) => void;
};

type MinimalAudioContext = {
  baseLatency?: number;
  close: () => Promise<void>;
  createAnalyser?: () => MinimalAnalyserNode;
  createBuffer: (
    numberOfChannels: number,
    length: number,
    sampleRate: number,
  ) => MinimalAudioBuffer;
  createBufferSource: () => MinimalAudioBufferSourceNode;
  createGain?: () => MinimalGainNode;
  currentTime: number;
  destination: unknown;
  outputLatency?: number;
  resume: () => Promise<void>;
  state: "closed" | "running" | "suspended";
  suspend: () => Promise<void>;
};

type WindowWithWebkitAudioContext = Window &
  typeof globalThis & {
    webkitAudioContext?: typeof AudioContext;
  };

const createInitialState = (): VoiceAudioPlayerState => ({
  activeSourceCount: 0,
  error: null,
  isActive: false,
  isPlaying: false,
  lastInterruptLatencyMs: undefined,
  lastPlaybackStopLatencyMs: undefined,
  processedChunkCount: 0,
  queuedChunkCount: 0,
});

const getAudioContextCtor = () => {
  if (typeof window === "undefined") {
    return typeof AudioContext === "undefined" ? undefined : AudioContext;
  }

  return (
    (window as WindowWithWebkitAudioContext).AudioContext ??
    (window as WindowWithWebkitAudioContext).webkitAudioContext
  );
};

const clampVolume = (volume: number | undefined) => {
  if (typeof volume !== "number" || !Number.isFinite(volume)) {
    return DEFAULT_VOLUME;
  }

  return Math.min(1, Math.max(0, volume));
};

const clampPlaybackRate = (rate: number | undefined) => {
  if (typeof rate !== "number" || !Number.isFinite(rate)) {
    return DEFAULT_PLAYBACK_RATE;
  }

  return Math.min(MAX_PLAYBACK_RATE, Math.max(MIN_PLAYBACK_RATE, rate));
};

const decodePCM16LEChunk = (
  audioContext: MinimalAudioContext,
  chunk: VoiceAudioChunk,
) => {
  const { format } = chunk;
  if (format.container !== "raw" || format.encoding !== "pcm_s16le") {
    throw new Error(
      `Unsupported assistant audio format: ${format.container}/${format.encoding}`,
    );
  }

  const bytes = chunk.chunk;
  const channels = Math.max(1, format.channels);
  const sampleCount = Math.floor(bytes.byteLength / 2);
  const frameCount = Math.max(1, Math.floor(sampleCount / channels));
  const audioBuffer = audioContext.createBuffer(
    channels,
    frameCount,
    format.sampleRateHz,
  );
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  for (let channelIndex = 0; channelIndex < channels; channelIndex += 1) {
    const channelData = audioBuffer.getChannelData(channelIndex);
    for (let frameIndex = 0; frameIndex < frameCount; frameIndex += 1) {
      const sampleIndex = frameIndex * channels + channelIndex;
      const sampleOffset = sampleIndex * 2;
      if (sampleOffset + 1 >= bytes.byteLength) {
        channelData[frameIndex] = 0;
        continue;
      }

      channelData[frameIndex] = view.getInt16(sampleOffset, true) / 32_768;
    }
  }

  return audioBuffer;
};

export const createVoiceAudioPlayer = (
  source: VoiceAudioPlayerSource,
  options: VoiceAudioPlayerOptions = {},
): VoiceAudioPlayer => {
  const subscribers = new Set<() => void>();
  const sourceNodes = new Set<MinimalAudioBufferSourceNode>();
  const lookaheadSeconds =
    (options.lookaheadMs ?? DEFAULT_LOOKAHEAD_MS) / 1_000;

  let state = createInitialState();
  let audioContext: MinimalAudioContext | null = null;
  let outputNode: MinimalGainNode | null = null;
  // Side-tap on the assistant output so callers can drive a visualizer from the
  // ACTUAL voice amplitude (not the mic). The analyser only observes; audio
  // still flows outputNode -> destination.
  let analyserNode: MinimalAnalyserNode | null = null;
  let analyserBuffer: Uint8Array | null = null;
  let volume = clampVolume(options.volume);
  let playbackRate = clampPlaybackRate(options.playbackRate);
  let stretcher: TimeStretcher | null = null;
  let queueEndTime = 0;
  let syncPromise = Promise.resolve();
  let epoch = 0,
    closed = false,
    interrupted = false;
  const fenced = new Set<string>();
  function retire() {
    epoch++;
    interrupted = true;
    pendingFrameBytes = new Uint8Array();
    pendingFrameFormat = null;
    pendingFrameTurnId = undefined;
    for (const chunk of source.assistantAudio)
      if (chunk.turnId) fenced.add(chunk.turnId);
    if (audioContext) muteOutputGain(audioContext);
  }
  const playable = (chunk: VoiceAudioChunk) =>
    !interrupted || (!!chunk.turnId && !fenced.has(chunk.turnId));

  let interruptStartedAt: number | null = null;
  let interruptPromise: Promise<void> | null = null;
  let resolveInterruptPromise: (() => void) | null = null;
  let interruptFallbackTimer: ReturnType<typeof setTimeout> | null = null;

  // --- Playback-integrity tracking (see getIntegritySummary) ---
  let concurrencyCounted = false;
  let observedPeakConcurrency = 0;
  let scheduledDurationMs = 0;
  let gapCount = 0;
  let totalGapMs = 0;
  let maxGapMs = 0;
  let errorCount = 0;
  let hasScheduledAnyChunk = false;
  let buffersScheduled = 0;
  let lastScheduledTurnId: string | undefined;
  const audioFormats = new Set<string>();
  let lastAudioFormat: string | null = null;
  let formatChangeCount = 0;
  let incompleteFrameChunkCount = 0;
  let discardedPartialFrameBytes = 0;
  let pendingFrameBytes = new Uint8Array();
  let pendingFrameFormat: string | null = null;
  let pendingFrameTurnId: string | undefined;

  const formatKey = (format: AudioFormat) =>
    `${format.container}/${format.encoding}/${String(format.channels)}ch/${String(format.sampleRateHz)}hz`;

  const frameAlignedChunk = (chunk: VoiceAudioChunk) => {
    const format = formatKey(chunk.format);
    audioFormats.add(format);
    if (lastAudioFormat !== null && lastAudioFormat !== format) {
      formatChangeCount += 1;
    }
    lastAudioFormat = format;

    if (
      pendingFrameBytes.byteLength > 0 &&
      (pendingFrameFormat !== format || pendingFrameTurnId !== chunk.turnId)
    ) {
      discardedPartialFrameBytes += pendingFrameBytes.byteLength;
      pendingFrameBytes = new Uint8Array();
    }

    const joined =
      pendingFrameBytes.byteLength === 0
        ? chunk.chunk
        : (() => {
            const bytes = new Uint8Array(
              pendingFrameBytes.byteLength + chunk.chunk.byteLength,
            );
            bytes.set(pendingFrameBytes);
            bytes.set(chunk.chunk, pendingFrameBytes.byteLength);

            return bytes;
          })();
    const frameBytes = Math.max(1, chunk.format.channels) * 2;
    const completeBytes = joined.byteLength - (joined.byteLength % frameBytes);
    const remainderBytes = joined.byteLength - completeBytes;
    if (remainderBytes > 0) {
      incompleteFrameChunkCount += 1;
      pendingFrameBytes = joined.slice(completeBytes);
      pendingFrameFormat = format;
      pendingFrameTurnId = chunk.turnId;
    } else {
      pendingFrameBytes = new Uint8Array();
      pendingFrameFormat = null;
      pendingFrameTurnId = undefined;
    }

    return completeBytes > 0
      ? { ...chunk, chunk: joined.subarray(0, completeBytes) }
      : null;
  };

  const sampleConcurrency = () => {
    if (activeAudioPlayers.size > observedPeakConcurrency) {
      observedPeakConcurrency = activeAudioPlayers.size;
    }
  };
  const markPlayerActive = () => {
    if (concurrencyCounted) {
      return;
    }
    concurrencyCounted = true;
    activeAudioPlayers.add(sampleConcurrency);
    // Re-sample EVERY live player so an already-playing one notices this start.
    for (const sample of activeAudioPlayers) {
      sample();
    }
  };
  const markPlayerInactive = () => {
    if (!concurrencyCounted) {
      return;
    }
    concurrencyCounted = false;
    activeAudioPlayers.delete(sampleConcurrency);
  };

  const notify = () => {
    for (const subscriber of subscribers) {
      subscriber();
    }
  };

  const setState = (next: Partial<VoiceAudioPlayerState>) => {
    state = {
      ...state,
      ...next,
    };
    notify();
  };

  const clearError = () => {
    if (state.error !== null) {
      setState({ error: null });
    }
  };

  const clearInterruptTimer = () => {
    if (interruptFallbackTimer !== null) {
      clearTimeout(interruptFallbackTimer);
      interruptFallbackTimer = null;
    }
  };

  const resolveInterrupt = (latencyMs: number) => {
    clearInterruptTimer();
    interruptStartedAt = null;
    // Drop any audio the stretcher buffered for the interrupted turn so it can't
    // bleed into the next utterance.
    stretcher?.reset();
    setState({
      activeSourceCount: sourceNodes.size,
      isPlaying: false,
      lastInterruptLatencyMs: latencyMs,
      lastPlaybackStopLatencyMs: state.lastPlaybackStopLatencyMs ?? latencyMs,
    });
    resolveInterruptPromise?.();
    resolveInterruptPromise = null;
    interruptPromise = null;
  };

  const estimateOutputStopLatencyMs = (context: MinimalAudioContext | null) => {
    if (!context) {
      return 0;
    }

    return Math.max(
      0,
      ((context.baseLatency ?? 0) + (context.outputLatency ?? 0)) * 1_000,
    );
  };

  const applyOutputGain = (context: MinimalAudioContext | null) => {
    if (!outputNode) {
      return;
    }

    const gainValue = volume;
    if (outputNode.gain.setValueAtTime) {
      outputNode.gain.setValueAtTime(gainValue, context?.currentTime ?? 0);

      return;
    }

    outputNode.gain.value = gainValue;
  };

  const muteOutputGain = (context: MinimalAudioContext | null) => {
    if (!outputNode) {
      return;
    }

    const gainValue = 0;
    if (outputNode.gain.setValueAtTime) {
      outputNode.gain.setValueAtTime(gainValue, context?.currentTime ?? 0);

      return;
    }

    outputNode.gain.value = gainValue;
  };

  const maybeResolveInterrupt = () => {
    if (interruptStartedAt === null || sourceNodes.size > 0) {
      return;
    }

    resolveInterrupt(Date.now() - interruptStartedAt);
  };

  const ensureAudioContext = async () => {
    if (audioContext) {
      return audioContext;
    }

    if (options.createAudioContext) {
      audioContext =
        options.createAudioContext() as unknown as MinimalAudioContext;
    } else {
      const AudioContextCtor = getAudioContextCtor();
      if (!AudioContextCtor) {
        throw new Error(
          "Assistant audio playback requires AudioContext support.",
        );
      }

      audioContext = new AudioContextCtor() as unknown as MinimalAudioContext;
    }

    if (audioContext.createGain) {
      outputNode = audioContext.createGain();
      outputNode.connect?.(audioContext.destination);
      if (audioContext.createAnalyser) {
        analyserNode = audioContext.createAnalyser();
        analyserNode.fftSize = ANALYSER_FFT_SIZE;
        analyserBuffer = new Uint8Array(analyserNode.fftSize);
        outputNode.connect?.(analyserNode);
      }
    }

    queueEndTime = audioContext.currentTime;

    return audioContext;
  };

  // Schedule a ready-to-play buffer back-to-back on the lookahead timeline.
  // `rate` is the AudioBufferSourceNode playbackRate: 1 for time-stretched audio
  // (the duration is already adjusted in software) or the raw speed on the
  // bypass path.
  const scheduleBuffer = (
    context: MinimalAudioContext,
    buffer: MinimalAudioBuffer,
    rate: number,
    turnId: string | undefined,
  ) => {
    const node = context.createBufferSource();
    node.buffer = buffer;
    if (node.playbackRate) {
      node.playbackRate.value = rate;
    }
    node.connect(outputNode ?? context.destination);
    node.onended = () => {
      sourceNodes.delete(node);
      node.disconnect?.();
      setState({
        activeSourceCount: sourceNodes.size,
        isPlaying: sourceNodes.size > 0 && state.isActive,
      });
      maybeResolveInterrupt();
    };

    const earliestStart = context.currentTime + lookaheadSeconds;
    const startAt = Math.max(earliestStart, queueEndTime);
    // Integrity: if the queue had already drained (earliestStart is past where
    // the last chunk ended) AND we'd played before, there was an audible gap —
    // a late/dropped packet. (First chunk has no preceding audio, so skip it.)
    if (
      hasScheduledAnyChunk &&
      turnId !== undefined &&
      turnId === lastScheduledTurnId &&
      earliestStart > queueEndTime + GAP_EPSILON_S
    ) {
      const gapMs = (earliestStart - queueEndTime) * 1_000;
      gapCount += 1;
      totalGapMs += gapMs;
      maxGapMs = Math.max(maxGapMs, gapMs);
    }
    hasScheduledAnyChunk = true;
    lastScheduledTurnId = turnId;
    buffersScheduled += 1;
    scheduledDurationMs += (buffer.duration / rate) * 1_000;
    sampleConcurrency();
    // At rate r the buffer plays in buffer.duration / r real seconds, so the
    // next chunk must be queued against that wall-clock span — otherwise faster
    // playback would leave gaps and slower would overlap.
    queueEndTime = startAt + buffer.duration / rate;
    sourceNodes.add(node);
    setState({
      activeSourceCount: sourceNodes.size,
      isPlaying: true,
    });
    node.start(startAt);
  };

  const scheduleChunk = async (chunk: VoiceAudioChunk) => {
    const context = await ensureAudioContext();
    if (closed || !state.isActive || !playable(chunk)) return;
    const alignedChunk = frameAlignedChunk(chunk);
    if (!alignedChunk) return;
    const buffer = decodePCM16LEChunk(context, alignedChunk);

    // Bypass: at (near) unity speed play the decoded buffer as-is so the common
    // case is untouched. Resampling via playbackRate would shift pitch, so any
    // real speed change instead time-stretches below at a fixed node rate of 1.
    if (Math.abs(playbackRate - 1) <= STRETCH_BYPASS_EPSILON) {
      stretcher?.reset();
      scheduleBuffer(context, buffer, playbackRate, chunk.turnId);

      return;
    }

    const channels = Math.max(1, chunk.format.channels);
    const input: Float32Array[] = [];
    for (let channelIndex = 0; channelIndex < channels; channelIndex += 1) {
      input.push(buffer.getChannelData(channelIndex));
    }

    stretcher ??= createTimeStretcher();
    const stretched = stretcher.process(
      input,
      playbackRate,
      chunk.format.sampleRateHz,
    );
    const outLength = stretched[0]?.length ?? 0;
    // The stretcher buffers across chunks; a short chunk may yield no finished
    // grains yet. Nothing to schedule until enough input has accumulated.
    if (outLength === 0) {
      return;
    }

    const outBuffer = context.createBuffer(
      channels,
      outLength,
      chunk.format.sampleRateHz,
    );
    for (let channelIndex = 0; channelIndex < channels; channelIndex += 1) {
      const channelOut = stretched[channelIndex];
      if (!channelOut) continue;
      outBuffer.getChannelData(channelIndex).set(channelOut);
    }
    scheduleBuffer(context, outBuffer, 1, chunk.turnId);
  };

  const stopQueuedPlayback = (options?: { forceClear?: boolean }) => {
    for (const node of [...sourceNodes]) {
      node.stop?.();
    }
    queueEndTime = audioContext ? audioContext.currentTime : 0;
    lastScheduledTurnId = undefined;

    if (options?.forceClear) {
      for (const node of sourceNodes) {
        node.disconnect?.();
      }
      sourceNodes.clear();
      maybeResolveInterrupt();
    }
  };

  const sync = async () => {
    if (!state.isActive) {
      return;
    }

    const ticket = epoch;
    const size = source.assistantAudio.length;
    const nextChunks = source.assistantAudio.slice(
      state.processedChunkCount,
      size,
    );
    if (nextChunks.length === 0) {
      return;
    }

    try {
      clearError();
      for (const chunk of nextChunks) {
        if (ticket !== epoch || closed) return;
        await scheduleChunk(chunk);
        if (ticket !== epoch || closed) return;
      }

      setState({
        processedChunkCount: size,
        queuedChunkCount: state.queuedChunkCount + nextChunks.length,
      });
    } catch (error) {
      errorCount += 1;
      setState({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const queueSync = () => {
    syncPromise = syncPromise.then(
      () => sync(),
      () => sync(),
    );

    return syncPromise;
  };

  let seenAudio = false;
  const unsubscribeSource = source.subscribe(() => {
    if (!source.assistantAudio.length && seenAudio) {
      seenAudio = false;
      retire();
      stopQueuedPlayback({ forceClear: true });
      stretcher?.reset();
      markPlayerInactive();
      setState({
        processedChunkCount: 0,
        activeSourceCount: 0,
        isActive: false,
        isPlaying: false,
      });
      return;
    }
    if (source.assistantAudio.length) seenAudio = true;
    if (
      options.autoStart &&
      !state.isActive &&
      source.assistantAudio.length > 0 &&
      !closed &&
      source.assistantAudio.slice(state.processedChunkCount).some(playable)
    ) {
      void player.start();

      return;
    }

    if (state.isActive) {
      void queueSync();
    }
  });

  const player: VoiceAudioPlayer = {
    get activeSourceCount() {
      return state.activeSourceCount;
    },
    close: async () => {
      closed = true;
      retire();
      markPlayerInactive();
      unsubscribeSource();
      stopQueuedPlayback({ forceClear: true });
      clearInterruptTimer();
      resolveInterruptPromise?.();
      resolveInterruptPromise = null;
      interruptPromise = null;
      interruptStartedAt = null;

      if (audioContext && audioContext.state !== "closed") {
        await audioContext.close();
      }

      audioContext = null;
      outputNode?.disconnect?.();
      outputNode = null;
      analyserNode?.disconnect?.();
      analyserNode = null;
      analyserBuffer = null;
      queueEndTime = 0;
      setState({
        activeSourceCount: 0,
        isActive: false,
        isPlaying: false,
      });
    },
    get error() {
      return state.error;
    },
    // Instantaneous RMS amplitude (0..1) of the assistant's audio output, for
    // driving a visualizer that tracks the actual VOICE. Returns 0 when nothing
    // is playing or the analyser isn't available (SSR/tests).
    getOutputLevel: () => {
      if (!analyserNode || !analyserBuffer) {
        return 0;
      }
      analyserNode.getByteTimeDomainData(analyserBuffer);
      let sumSquares = 0;
      for (const sample of analyserBuffer) {
        const centered = (sample - PCM_BYTE_MIDPOINT) / PCM_BYTE_MIDPOINT;
        sumSquares += centered * centered;
      }

      return Math.sqrt(sumSquares / analyserBuffer.length);
    },
    getSnapshot: () => state,
    getIntegritySummary: (): VoiceAudioIntegrity => {
      const chunksReceived = source.assistantAudio.length;
      const chunksScheduled = state.processedChunkCount;
      return {
        audioFormatCount: audioFormats.size,
        buffersScheduled,
        chunksReceived,
        chunksScheduled,
        discardedPartialFrameBytes,
        errorCount,
        formatChangeCount,
        gapCount,
        incompleteFrameChunkCount,
        maxConcurrentPlayers: observedPeakConcurrency,
        maxGapMs: Math.round(maxGapMs),
        pendingPartialFrameBytes: pendingFrameBytes.byteLength,
        // All-clear for delivery/scheduling only. Waveform quality requires a
        // playback-path recording and must not be inferred from this flag.
        ok:
          observedPeakConcurrency <= 1 &&
          errorCount === 0 &&
          chunksScheduled >= chunksReceived &&
          discardedPartialFrameBytes === 0 &&
          pendingFrameBytes.byteLength === 0,
        scheduledDurationMs: Math.round(scheduledDurationMs),
        totalGapMs: Math.round(totalGapMs),
      };
    },
    interrupt: async () => {
      if (closed) return;
      retire();
      if (interruptPromise) return interruptPromise;
      const startedAt = Date.now();
      const context = await ensureAudioContext();
      if (closed) return;
      interruptStartedAt = startedAt;
      muteOutputGain(context);
      const playbackStopLatencyMs =
        Date.now() - startedAt + estimateOutputStopLatencyMs(context);
      setState({
        isActive: false,
        isPlaying: sourceNodes.size > 0,
        lastPlaybackStopLatencyMs: playbackStopLatencyMs,
      });

      if (sourceNodes.size === 0) {
        resolveInterrupt(playbackStopLatencyMs);

        return;
      }

      if (!interruptPromise) {
        interruptPromise = new Promise<void>((resolve) => {
          resolveInterruptPromise = resolve;
        });
      }

      clearInterruptTimer();
      interruptFallbackTimer = setTimeout(() => {
        for (const node of sourceNodes) {
          node.disconnect?.();
        }
        sourceNodes.clear();
        resolveInterrupt(Date.now() - startedAt);
      }, 250);

      stopQueuedPlayback();
      await interruptPromise;
    },
    get isActive() {
      return state.isActive;
    },
    get isPlaying() {
      return state.isPlaying;
    },
    get lastInterruptLatencyMs() {
      return state.lastInterruptLatencyMs;
    },
    get lastPlaybackStopLatencyMs() {
      return state.lastPlaybackStopLatencyMs;
    },
    pause: async () => {
      if (!audioContext) {
        setState({
          activeSourceCount: 0,
          isActive: false,
          isPlaying: false,
        });

        return;
      }

      await audioContext.suspend();
      markPlayerInactive();
      setState({
        activeSourceCount: sourceNodes.size,
        isActive: false,
        isPlaying: false,
      });
    },
    get playbackRate() {
      return playbackRate;
    },
    get processedChunkCount() {
      return state.processedChunkCount;
    },
    get queuedChunkCount() {
      return state.queuedChunkCount;
    },
    setPlaybackRate: (nextRate: number) => {
      playbackRate = clampPlaybackRate(nextRate);
    },
    setVolume: (nextVolume: number) => {
      volume = clampVolume(nextVolume);
      applyOutputGain(audioContext);
    },
    start: async () => {
      if (closed || interruptPromise) return;
      const ticket = epoch;
      try {
        clearError();
        const context = await ensureAudioContext();
        if (ticket !== epoch || closed) return;
        applyOutputGain(context);
        if (context.state === "suspended") {
          await context.resume();
        }

        if (ticket !== epoch || closed) return;
        markPlayerActive();
        setState({
          activeSourceCount: sourceNodes.size,
          isActive: true,
          isPlaying: context.state === "running",
        });
        await queueSync();
      } catch (error) {
        errorCount += 1;
        markPlayerInactive();
        setState({
          error: error instanceof Error ? error.message : String(error),
          isActive: false,
          isPlaying: false,
        });
        throw error;
      }
    },
    subscribe: (subscriber) => {
      subscribers.add(subscriber);

      return () => {
        subscribers.delete(subscriber);
      };
    },
    get volume() {
      return volume;
    },
  };

  return player;
};

export const decodeVoiceAudioChunk = (
  audioContext: Pick<MinimalAudioContext, "createBuffer">,
  chunk: {
    chunk: Uint8Array;
    format: AudioFormat;
  },
) =>
  decodePCM16LEChunk(
    audioContext as MinimalAudioContext,
    chunk as VoiceAudioChunk,
  );
