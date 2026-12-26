import { test, expect } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  checkPlayVerdict,
  verifyCaptureProof,
  enrollVoiceAppAttest,
} from "../src/core/captureProof";
import {
  createMicrophoneCapture,
  managedMicrophone,
} from "../src/client/microphone";
import { captureClient } from "../src/client/captureClient";
import { encode } from "cbor2";

test("Play Integrity binds package, app, certificate, device, timestamp and request", () => {
  const p = {
    platform: "android" as const,
    packageName: "org.test.app",
    version: "3",
    certificate: "cert",
    credential: async () => "offline",
  };
  const v = {
    requestDetails: {
      timestampMillis: String(Date.now()),
      requestPackageName: p.packageName,
      requestHash: createHash("sha256").update("exact").digest("base64url"),
    },
    appIntegrity: {
      appRecognitionVerdict: "PLAY_RECOGNIZED",
      certificateSha256Digest: ["cert"],
      versionCode: "3",
      packageName: p.packageName,
    },
    deviceIntegrity: { deviceRecognitionVerdict: ["MEETS_DEVICE_INTEGRITY"] },
    accountDetails: { appLicensingVerdict: "LICENSED" },
  };
  checkPlayVerdict(p, "exact", v);
  expect(() => checkPlayVerdict(p, "other", v)).toThrow();
  expect(() =>
    checkPlayVerdict({ ...p, certificate: "wrong" }, "exact", v),
  ).toThrow();
  v.deviceIntegrity.deviceRecognitionVerdict = [];
  expect(() => checkPlayVerdict(p, "exact", v)).toThrow();
});
test("Apple assertion binds application, challenge and increasing counter", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const policy = {
    platform: "ios" as const,
    publicKey: publicKey.export({ format: "pem", type: "spki" }).toString(),
    teamIdentifier: "TEAM",
    bundleIdentifier: "test.app",
    signCount: 0,
  };
  const digest = (x: string | Buffer) =>
    createHash("sha256").update(x).digest();
  const authenticatorData = Buffer.concat([
    digest("TEAM.test.app"),
    Buffer.from([0, 0, 0, 0, 1]),
  ]);
  const signature = sign(
    "sha256",
    digest(Buffer.concat([authenticatorData, digest("exact")])),
    privateKey,
  );
  const proof = Buffer.from(
    encode({
      authenticatorData: new Uint8Array(authenticatorData),
      signature: new Uint8Array(signature),
    }),
  ).toString("base64");
  expect(await verifyCaptureProof(policy, "exact", proof)).toEqual({
    signCount: 1,
  });
  await expect(
    verifyCaptureProof({ ...policy, signCount: 1 }, "exact", proof),
  ).rejects.toThrow();
  await expect(verifyCaptureProof(policy, "wrong", proof)).rejects.toThrow();
  await expect(
    enrollVoiceAppAttest({
      ...policy,
      keyId: "bad",
      challenge: "a".repeat(64),
      attestation: proof,
    }),
  ).rejects.toThrow();
});
test("manual sends require activation, order, and original socket", async () => {
  let connectionId = "connection";
  const frames: Uint8Array[] = [];
  const ws = {
    readyState: 1,
    send(x: string | Uint8Array) {
      if (typeof x !== "string") {
        frames.push(x);
        return;
      }
      const m = JSON.parse(x);
      if (m.type !== "capture_stop")
        queueMicrotask(() =>
          client.message({
            ...m,
            grant: "a".repeat(64),
            expiresAt: Date.now() + 10000,
            activateBy: Date.now() + 5000,
            type:
              m.type === "capture_request" ? "capture_grant" : "capture_active",
          }),
        );
    },
  } as unknown as WebSocket;
  const client = captureClient(
    async () => "proof",
    () => ({ connectionId, ws, sessionId: "session" }),
  );
  const get = () =>
    client.begin(
      { deviceId: "manual", kind: "manual", registration: "reg" },
      new AbortController().signal,
    );
  const a = await get();
  expect(() => a.send(new Uint8Array(2))).toThrow();
  const b = await get();
  await b.activate();
  b.send(new Uint8Array(2));
  b.send(new Uint8Array(2));
  connectionId = "replacement";
  expect(() => b.send(new Uint8Array(2))).toThrow();
  expect(frames.map((f) => new DataView(f.buffer).getUint32(64))).toEqual([
    1, 2,
  ]);
});
test("stale callbacks, permission withdrawal, startup stop and mixed track ownership", async () => {
  expect(() => createMicrophoneCapture({} as never)).toThrow();
  const win = globalThis.window,
    nav = globalThis.navigator;
  let processor: any,
    frames = 0,
    closed = 0,
    video = 0,
    tracks = 0,
    stalled = false;
  const gate = Promise.withResolvers<void>();
  const permission = Object.assign(new EventTarget(), { state: "granted" });
  class Context extends EventTarget {
    state = stalled ? "suspended" : "running";
    sampleRate = 16000;
    resume() {
      return gate.promise;
    }
    createMediaStreamSource() {
      return { connect() {}, disconnect() {} };
    }
    createScriptProcessor() {
      return (processor = {
        connect() {},
        disconnect() {
          throw Error();
        },
      });
    }
    async close() {
      closed++;
    }
  }
  const devices = new EventTarget();
  Object.assign(globalThis, {
    window: Object.assign(new EventTarget(), { AudioContext: Context }),
    navigator: {
      permissions: { query: async () => permission },
      mediaDevices: devices,
    },
  });
  try {
    const track = Object.assign(new EventTarget(), {
      enabled: true,
      muted: false,
      readyState: "live",
      getSettings: () => ({ deviceId: "device" }),
      stop() {
        tracks++;
      },
    });
    const stream = Object.assign(new EventTarget(), {
      getTracks: () => [
        track,
        {
          stop() {
            video++;
          },
        },
      ],
      getAudioTracks: () => [track],
    }) as unknown as MediaStream;
    const mic = () =>
      managedMicrophone({
        stream,
        deviceId: "device",
        onAudio() {
          frames++;
        },
      });
    const event = {
      inputBuffer: { getChannelData: () => new Float32Array(4) },
    };
    for (const kind of ["stop", "mute", "devicechange", "ended", "change"]) {
      const c = mic();
      await c.start();
      const queued = processor.onaudioprocess;
      queued(event);
      if (kind === "stop") c.stop();
      else if (kind === "change") {
        permission.state = "denied";
        permission.dispatchEvent(new Event("change"));
      } else
        (kind === "devicechange" ? devices : track).dispatchEvent(
          new Event(kind),
        );
      queued(event);
      c.stop();
    }
    expect(frames).toBe(5);
    expect(video).toBe(0);
    stalled = true;
    permission.state = "granted";
    const c = mic(),
      start = c.start();
    await Bun.sleep(1);
    c.stop();
    expect(tracks).toBe(6);
    expect(closed).toBe(6);
    gate.resolve();
    await expect(start).rejects.toThrow();
  } finally {
    Object.assign(globalThis, { window: win, navigator: nav });
  }
});
