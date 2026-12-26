import { bindVoiceHTMX } from "./htmx";
import type { CaptureLease } from "../core/captureProtocol";
import type { MicrophoneInput } from "../core/types";
import { managedMicrophone } from "./microphone";
import { createVoiceStream } from "./createVoiceStream";
import { resolveVoiceRuntimePreset } from "../core/presets";
import type {
  VoiceController,
  VoiceControllerOptions,
  VoiceControllerState,
  VoiceHTMXBindingOptions,
} from "../core/types";

const createInitialState = <TResult>(
  stream: ReturnType<typeof createVoiceStream<TResult>>,
): VoiceControllerState<TResult> => ({
  assistantAudio: [...stream.assistantAudio],
  assistantStreamingText: stream.assistantStreamingText,
  assistantTexts: [...stream.assistantTexts],
  call: stream.call,
  error: stream.error,
  isConnected: stream.isConnected,
  isRecording: false,
  paused: stream.paused,
  pauseExpiresAt: stream.pauseExpiresAt,
  partial: stream.partial,
  playbackRate: stream.playbackRate,
  reconnect: stream.reconnect,
  recordingError: null,
  sessionId: stream.sessionId,
  sessionMetadata: stream.sessionMetadata,
  scenarioId: stream.scenarioId,
  status: stream.status,
  turns: [...stream.turns],
});

export const createVoiceController = <TResult = unknown>(
  path: string,
  options: VoiceControllerOptions = {},
): VoiceController<TResult> => {
  const preset = resolveVoiceRuntimePreset(options.preset);
  const stream = createVoiceStream<TResult>(path, {
    ...preset.connection,
    ...options.connection,
  });
  let disposed = false;
  let state = createInitialState(stream);
  const subscribers = new Set<() => void>();

  const notify = () => {
    for (const subscriber of subscribers) {
      subscriber();
    }
  };

  const sync = () => {
    state = {
      ...state,
      assistantAudio: [...stream.assistantAudio],
      assistantStreamingText: stream.assistantStreamingText,
      assistantTexts: [...stream.assistantTexts],
      call: stream.call,
      error: stream.error,
      isConnected: stream.isConnected,
      paused: stream.paused,
      pauseExpiresAt: stream.pauseExpiresAt,
      partial: stream.partial,
      playbackRate: stream.playbackRate,
      reconnect: stream.reconnect,
      sessionId: stream.sessionId,
      sessionMetadata: stream.sessionMetadata,
      scenarioId: stream.scenarioId,
      status: stream.status,
      turns: [...stream.turns],
    };

    if (
      state.status === "failed" ||
      state.status === "completed" ||
      state.reconnect.status === "reconnecting"
    ) {
      stopRecording();
      return;
    }
    notify();
  };

  const captures = new Set<AbortController>();
  let current: { lease: CaptureLease; abort: AbortController } | undefined;
  let acquiring = false;
  function stopRecording() {
    for (const a of [...captures]) a.abort();
    current = undefined;
    state = { ...state, isRecording: false };
    notify();
  }
  async function acquire(input: MicrophoneInput, switching: boolean) {
    if (
      disposed ||
      acquiring ||
      switching !== !!current ||
      !input.registration ||
      !input.deviceId
    )
      throw Error("Explicit microphone and current admission required");
    acquiring = true;
    const old = current,
      abort = new AbortController();
    captures.add(abort);
    let mic: ReturnType<typeof managedMicrophone> | undefined;
    let ready = false;
    const suppliedTracks = input.stream?.getAudioTracks();
    const releaseUnstarted = () => {
      if (!mic && suppliedTracks?.length === 1)
        try {
          suppliedTracks[0]!.stop();
        } catch {}
    };
    abort.signal.addEventListener(
      "abort",
      () => {
        captures.delete(abort);
        releaseUnstarted();
        mic?.stop();
        if (current?.abort === abort) {
          current = undefined;
          state = { ...state, isRecording: false };
          notify();
          for (const a of [...captures]) a.abort();
        }
      },
      { once: true },
    );
    try {
      const worklet = input.worklet ? { ...input.worklet } : undefined;
      const { deviceId, registration, stream: supplied } = input;
      if (suppliedTracks && suppliedTracks.length !== 1) throw Error();
      const lease = await stream.beginCapture(
        {
          kind: "microphone",
          registration,
          deviceId,
          ...(worklet
            ? { worklet: worklet.sha256 + "." + worklet.processorName }
            : {}),
        },
        abort.signal,
        old?.lease.id,
      );
      lease.signal.addEventListener("abort", () => abort.abort(), {
        once: true,
      });
      if (abort.signal.aborted || lease.signal.aborted) throw Error();
      const started = Promise.withResolvers<void>();
      mic = managedMicrophone({
        deviceId,
        stream: supplied,
        worklet,
        onLost: () => abort.abort(),
        onLevel: (n) => {
          if (ready && !abort.signal.aborted) options.capture?.onLevel?.(n);
        },
        onAudio: (audio) => {
          if (abort.signal.aborted) return;
          if (!ready) {
            started.resolve();
            return;
          }
          // A hook may forward this exact frame synchronously at most once.
          if (options.capture?.onAudio) {
            let allowed = true;
            try {
              options.capture.onAudio(audio, (value) => {
                if (!allowed || value !== audio || abort.signal.aborted) return;
                allowed = false;
                lease.send(value);
              });
            } finally {
              allowed = false;
            }
          } else lease.send(audio);
        },
      });
      const stopped = new Promise<never>((_, reject) =>
        abort.signal.addEventListener("abort", () => reject(Error()), {
          once: true,
        }),
      );
      await Promise.race([
        Promise.all([mic.start(), started.promise]),
        stopped,
      ]);
      await lease.activate();
      if (abort.signal.aborted || lease.signal.aborted || old !== current)
        throw Error();
      ready = true;
      current = { lease, abort };
      state = { ...state, isRecording: true, recordingError: null };
      notify();
    } catch {
      abort.abort();
      state = { ...state, recordingError: "Microphone admission failed" };
      notify();
      throw Error("Microphone admission failed");
    } finally {
      acquiring = false;
    }
  }
  const startRecording = (input?: MicrophoneInput) => {
    const chosen = input ?? options.capture;
    if (!chosen?.deviceId || !chosen.registration)
      return Promise.reject(Error("Select a registered microphone"));
    return acquire(
      {
        ...chosen,
        registration: chosen.registration,
        deviceId: chosen.deviceId,
      },
      false,
    );
  };
  const unsubscribeStream = stream.subscribe(sync);
  sync();
  const close = (reason?: string) => {
    disposed = true;
    unsubscribeStream();
    stopRecording();
    stream.close(reason);
  };

  const disconnect = () => {
    disposed = true;
    unsubscribeStream();
    stopRecording();
    stream.disconnect();
  };

  return {
    close,
    disconnect,
    startRecording,
    switchMicrophone: (input) => acquire(input, true),
    stopRecording,
    get assistantAudio() {
      return state.assistantAudio;
    },
    get assistantTexts() {
      return state.assistantTexts;
    },
    get assistantStreamingText() {
      return state.assistantStreamingText;
    },
    bindHTMX(bindingOptions: VoiceHTMXBindingOptions) {
      return bindVoiceHTMX(stream, bindingOptions);
    },
    get call() {
      return state.call;
    },
    callControl: (message) => stream.callControl(message),
    awaitingTurn: stream.awaitingTurn,
    interruptTurn: () => {
      const ack = stream.interruptTurn();
      stopRecording();
      return ack;
    },
    endTurn: () => stream.endTurn(),
    get error() {
      return state.error;
    },
    getServerSnapshot: () => state,
    getSnapshot: () => state,
    get isConnected() {
      return state.isConnected;
    },
    get isRecording() {
      return state.isRecording;
    },
    get partial() {
      return state.partial;
    },
    get playbackRate() {
      return state.playbackRate;
    },
    get paused() {
      return state.paused;
    },
    get pauseExpiresAt() {
      return state.pauseExpiresAt;
    },
    get reconnect() {
      return state.reconnect;
    },
    get recordingError() {
      return state.recordingError;
    },
    get scenarioId() {
      return state.scenarioId;
    },
    sendAudio: (audio) => stream.sendAudio(audio),
    get sessionId() {
      return state.sessionId;
    },
    get sessionMetadata() {
      return state.sessionMetadata;
    },
    simulateDisconnect: () => stream.simulateDisconnect(),
    get status() {
      return state.status;
    },
    subscribe: (subscriber) => {
      subscribers.add(subscriber);

      return () => {
        subscribers.delete(subscriber);
      };
    },
    toggleRecording: async () => {
      if (state.isRecording) {
        stopRecording();

        return;
      }

      await startRecording();
    },
    get turns() {
      return state.turns;
    },
  } as VoiceController<TResult> & {
    bindHTMX: (bindingOptions: VoiceHTMXBindingOptions) => () => void;
  };
};
