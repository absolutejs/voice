export type CaptureSource = {
  registration: string;
  deviceId: string;
  kind: "microphone" | "manual";
  worklet?: string;
};
export type CaptureClaim = CaptureSource & {
  connectionId: string;
  sessionId: string;
  requestId: string;
  previous: string | null;
};
export type CaptureGrant = CaptureClaim & {
  id: string;
  expiresAt: number;
  activateBy: number;
  sequence: number;
};
export type CaptureLease = {
  readonly id: string;
  readonly signal: AbortSignal;
  activate(): Promise<void>;
  send(audio: Uint8Array | ArrayBuffer): void;
  stop(): void;
};
export type CaptureProof = (
  claim: CaptureClaim,
  challenge: string,
  signal: AbortSignal,
) => Promise<string>;
export type BeginCapture = (
  input: CaptureSource,
  signal: AbortSignal,
  previous?: string,
) => Promise<CaptureLease>;
export function normalizeClaim(input: CaptureClaim): CaptureClaim {
  const {
    connectionId,
    sessionId,
    requestId,
    registration,
    deviceId,
    kind,
    previous,
    worklet,
  } = input;
  const key = (v: unknown) =>
    typeof v === "string" && /^[a-zA-Z0-9_.:@-]{1,192}$/.test(v);
  if (
    !key(connectionId) ||
    !key(sessionId) ||
    !key(requestId) ||
    !key(registration) ||
    typeof deviceId !== "string" ||
    !/^[a-zA-Z0-9_.:+/=@-]{1,256}$/.test(deviceId) ||
    !["manual", "microphone"].includes(kind) ||
    (previous !== null && !key(previous)) ||
    (worklet !== undefined && !key(worklet))
  )
    throw Error("Invalid capture identity");
  return {
    connectionId,
    sessionId,
    requestId,
    registration,
    deviceId,
    kind,
    previous,
    ...(worklet ? { worklet } : {}),
  };
}
export function challengeInput(c: CaptureClaim) {
  return JSON.stringify(["voice-capture-v1", normalizeClaim(c)]);
}
export function encodeFrame(
  id: string,
  seq: number,
  audio: Uint8Array | ArrayBuffer,
) {
  const bytes = new Uint8Array(audio);
  if (
    !bytes.length ||
    bytes.length % 2 ||
    bytes.length > 64000 ||
    !/^[a-f0-9]{64}$/.test(id) ||
    !Number.isSafeInteger(seq) ||
    seq < 1 ||
    seq > 0xffffffff
  )
    throw Error("Invalid PCM frame");
  const out = new Uint8Array(68 + bytes.length);
  out.set(new TextEncoder().encode(id));
  new DataView(out.buffer).setUint32(64, seq);
  out.set(bytes, 68);
  return out;
}
