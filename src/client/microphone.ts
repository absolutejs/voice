import type { VoiceCaptureOptions } from "../core/types";

type MicrophoneCaptureOptions = {
  channelCount?: VoiceCaptureOptions["channelCount"];
  onLevel?: VoiceCaptureOptions["onLevel"];
  onAudio: (audio: Uint8Array) => void;
  sampleRateHz?: VoiceCaptureOptions["sampleRateHz"];
  stream?: VoiceCaptureOptions["stream"];
};

type MicrophoneCapture = {
  start: () => Promise<void>;
  stop: () => void;
};

type WindowWithWebkitAudioContext = Window &
  typeof globalThis & {
    webkitAudioContext?: typeof AudioContext;
  };

const clampSample = (value: number) => Math.max(-1, Math.min(1, value));

const floatTo16BitPCM = (input: Float32Array) => {
  const output = new Int16Array(input.length);

  for (let index = 0; index < input.length; index += 1) {
    const sample = clampSample(input[index] ?? 0);
    output[index] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }

  return new Uint8Array(output.buffer);
};

const getPcmLevel = (audio: Uint8Array | ArrayBuffer) => {
  const bytes = audio instanceof Uint8Array ? audio : new Uint8Array(audio);

  if (bytes.byteLength < 2) {
    return 0;
  }

  const samples = new Int16Array(
    bytes.buffer,
    bytes.byteOffset,
    Math.floor(bytes.byteLength / 2),
  );

  if (samples.length === 0) {
    return 0;
  }

  let sumSquares = 0;
  for (const sample of samples) {
    const normalized = sample / 0x8000;
    sumSquares += normalized * normalized;
  }

  return Math.min(1, Math.max(0, Math.sqrt(sumSquares / samples.length) * 5.5));
};

const downsampleBuffer = (
  input: Float32Array,
  sourceRate: number,
  targetRate: number,
) => {
  if (sourceRate === targetRate) {
    return input;
  }

  const ratio = sourceRate / targetRate;
  const length = Math.round(input.length / ratio);
  const output = new Float32Array(length);

  let offsetResult = 0;
  let offsetBuffer = 0;

  while (offsetResult < output.length) {
    const nextOffsetBuffer = Math.round((offsetResult + 1) * ratio);
    let accum = 0;
    let count = 0;

    for (
      let index = offsetBuffer;
      index < nextOffsetBuffer && index < input.length;
      index += 1
    ) {
      accum += input[index] ?? 0;
      count += 1;
    }

    output[offsetResult] = count > 0 ? accum / count : 0;
    offsetResult += 1;
    offsetBuffer = nextOffsetBuffer;
  }

  return output;
};

export function createMicrophoneCapture(
  options: MicrophoneCaptureOptions & { synthetic: true },
): MicrophoneCapture {
  if (options.synthetic !== true) throw Error("Managed microphone required");
  return managedMicrophone(options);
}

export function managedMicrophone(
  options: MicrophoneCaptureOptions & {
    deviceId?: string;
    onLost?: () => void;
    worklet?: { processorName: string; path: string; sha256: string };
  },
): MicrophoneCapture {
  let pending: Promise<void> | undefined,
    closed = false,
    started = false;
  let context: AudioContext | undefined,
    track: MediaStreamTrack | undefined,
    stream: MediaStream | undefined;
  const nodes: AudioNode[] = [];
  const lifetime = new AbortController();
  const safe = (fn: () => unknown) => {
    try {
      fn();
    } catch {}
  };
  function stop() {
    if (closed) return;
    closed = true;
    lifetime.abort();
    for (const node of nodes) {
      if ("onaudioprocess" in node)
        safe(() => {
          (node as ScriptProcessorNode).onaudioprocess = null;
        });
      if ("port" in node) safe(() => (node as AudioWorkletNode).port.close());
      safe(() => node.disconnect());
    }
    safe(() => track?.stop());
    safe(() => context?.close().catch(() => {}));
    safe(() => options.onLevel?.(0));
  }
  const lost = () => {
    if (!closed) {
      stop();
      options.onLost?.();
    }
  };
  const assert = () => {
    if (closed) throw Error("Microphone capture stopped during startup.");
  };
  async function open() {
    const managed = !!options.deviceId;
    const intended = options.deviceId;
    let permission: PermissionStatus | undefined;
    const valid = () =>
      !closed &&
      (!managed ||
        (permission?.state === "granted" &&
          track?.readyState === "live" &&
          !track.muted &&
          track.enabled &&
          track.getSettings().deviceId === intended &&
          stream?.getAudioTracks().length === 1 &&
          stream.getAudioTracks()[0] === track));
    const watch = (target: EventTarget, name: string, fn: () => void = lost) =>
      target.addEventListener(name, fn, { signal: lifetime.signal });
    const verify = () => {
      assert();
      if (!valid()) throw Error("Microphone no longer available");
    };
    try {
      if (managed) {
        watch(navigator.mediaDevices, "devicechange");
        watch(window, "pagehide");
      }
      const input =
        options.stream ??
        (await navigator.mediaDevices.getUserMedia({
          audio: {
            autoGainControl: true,
            channelCount: 1,
            echoCancellation: true,
            noiseSuppression: true,
            ...(intended ? { deviceId: { exact: intended } } : {}),
          },
        }));
      const tracks = input.getAudioTracks?.() ?? input.getTracks();
      if (tracks.length !== 1 || closed) {
        if (!options.stream || tracks.length === 1)
          for (const t of tracks) safe(() => t.stop());
        assert();
        throw Error("Expected one microphone");
      }
      stream = input;
      track = tracks[0]!;
      if (managed) {
        watch(track, "ended");
        watch(track, "mute");
        watch(input, "addtrack");
        watch(input, "removetrack");
        permission = await navigator.permissions.query({
          name: "microphone" as PermissionName,
        });
        watch(permission, "change", () => {
          if (permission?.state !== "granted") lost();
        });
      }
      verify();
      const C =
        window.AudioContext ??
        (window as WindowWithWebkitAudioContext).webkitAudioContext!;
      const ctx = (context = new C());
      if (ctx.state === "suspended") await ctx.resume();
      verify();
      if (managed && ctx.state !== "running") throw Error("Audio unavailable");
      if (managed)
        watch(ctx, "statechange", () => {
          if (ctx.state !== "running") lost();
        });
      let source: AudioNode = ctx.createMediaStreamSource(input);
      nodes.push(source);
      if (options.worklet) {
        const w = options.worklet,
          url = new URL(w.path, location.origin);
        if (
          url.protocol !== "https:" ||
          url.origin !== location.origin ||
          url.username ||
          url.password ||
          !/^[a-f0-9]{64}$/.test(w.sha256)
        )
          throw Error();
        const res = await fetch(url, {
          mode: "same-origin",
          credentials: "omit",
          redirect: "error",
          signal: lifetime.signal,
        });
        if (!res.ok || !res.body) throw Error();
        const reader = res.body.getReader(),
          chunks: BlobPart[] = [];
        let size = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.length;
            if (size > 1048576) throw Error();
            chunks.push(new Uint8Array(value));
          }
        } finally {
          await reader.cancel();
        }
        const blob = new Blob(chunks, { type: "text/javascript" });
        const hash = Array.from(
          new Uint8Array(
            await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()),
          ),
          (b) => b.toString(16).padStart(2, "0"),
        ).join("");
        verify();
        if (hash !== w.sha256) throw Error();
        const script = URL.createObjectURL(blob);
        try {
          await ctx.audioWorklet.addModule(script);
        } finally {
          URL.revokeObjectURL(script);
        }
        verify();
        const worklet = new AudioWorkletNode(ctx, w.processorName);
        nodes.push(worklet);
        watch(worklet, "processorerror");
        source.connect(worklet);
        source = worklet;
      }
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      nodes.push(processor);
      processor.onaudioprocess = (event) => {
        try {
          verify();
          const pcm = floatTo16BitPCM(
            downsampleBuffer(
              event.inputBuffer.getChannelData(0),
              ctx.sampleRate,
              options.sampleRateHz ?? 16000,
            ),
          );
          options.onLevel?.(getPcmLevel(pcm));
          verify();
          options.onAudio(pcm);
        } catch {
          lost();
        }
      };
      source.connect(processor);
      processor.connect(ctx.destination);
      verify();
      started = true;
    } catch (e) {
      stop();
      throw managed ? Error("Microphone unavailable") : e;
    }
  }
  return {
    stop,
    start() {
      if (closed)
        return Promise.reject(
          Error("Microphone capture stopped during startup."),
        );
      if (started) return Promise.resolve();
      return (pending ??= open());
    },
  };
}
