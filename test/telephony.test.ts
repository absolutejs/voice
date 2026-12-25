import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  assertVoiceTelephonyWebhookNormalizationEvidence,
  createVoiceMemoryTraceEventStore,
  evaluateVoiceTelephonyWebhookNormalizationEvidence,
} from "../src";
import { runVoiceTelephonyMediaOperationsSmoke } from "../src/testing/telephony";
import {
  createTwilioMediaStreamBridge,
  createTwilioVoiceRoutes,
  createTwilioVoiceResponse,
  encodeTwilioMulawBase64,
  transcodePCMToTwilioOutboundPayload,
  transcodeTwilioInboundPayloadToPCM16,
} from "../src/telephony/twilio";
import { createVoiceMemoryStore } from "../src/core/memoryStore";
import { signVoiceTwilioWebhook } from "../src/core/telephonyOutcome";
import type {
  AudioChunk,
  AudioFormat,
  STTAdapter,
  STTAdapterOpenOptions,
  STTAdapterSession,
  TTSAdapter,
  TTSAdapterSession,
  Transcript,
} from "../src/core/types";

const DEFAULT_PCM16_FORMAT: AudioFormat = {
  channels: 1,
  container: "raw",
  encoding: "pcm_s16le",
  sampleRateHz: 16_000,
};

const TWILIO_AUTH_TOKEN = "twilio-test-auth-token";
const TWILIO_PUBLIC_ORIGIN = "https://voice.example.test";

const DEFAULT_MULAW_FORMAT: AudioFormat = {
  channels: 1,
  container: "raw",
  encoding: "mulaw",
  sampleRateHz: 8_000,
};

const createFakeSTTAdapter = (inputSpy: Uint8Array[]) => {
  return {
    kind: "stt",
    open: (_options: STTAdapterOpenOptions): STTAdapterSession => {
      const listeners = {
        close: new Set<(payload: { type: "close" }) => void>(),
        endOfTurn: new Set<
          (payload: {
            reason: "vendor";
            receivedAt: number;
            type: "endOfTurn";
          }) => void
        >(),
        error: new Set<
          (payload: {
            error: Error;
            recoverable: boolean;
            type: "error";
          }) => void
        >(),
        final: new Set<
          (payload: {
            receivedAt: number;
            transcript: Transcript;
            type: "final";
          }) => void
        >(),
        partial: new Set<
          (payload: {
            receivedAt: number;
            transcript: Transcript;
            type: "partial";
          }) => void
        >(),
      };
      let sendCount = 0;

      return {
        close: async () => {
          for (const handler of listeners.close) {
            handler({ type: "close" });
          }
        },
        on: (event, handler) => {
          (listeners[event] as Set<typeof handler>).add(handler as never);
          return () => {
            (listeners[event] as Set<typeof handler>).delete(handler as never);
          };
        },
        send: async (audio: AudioChunk) => {
          const normalized =
            audio instanceof Uint8Array
              ? audio
              : audio instanceof ArrayBuffer
                ? new Uint8Array(audio)
                : new Uint8Array(
                    audio.buffer,
                    audio.byteOffset,
                    audio.byteLength,
                  );
          inputSpy.push(normalized);
          sendCount += 1;

          // First utterance → final transcript + end of turn (one reply).
          if (sendCount === 1) {
            const receivedAt = Date.now();
            for (const handler of listeners.final) {
              handler({
                receivedAt,
                transcript: {
                  id: "telephony-final-1",
                  isFinal: true,
                  text: "hello from the phone",
                },
                type: "final",
              });
            }
            for (const handler of listeners.endOfTurn) {
              handler({
                receivedAt,
                reason: "vendor",
                type: "endOfTurn",
              });
            }

            return;
          }

          // Second utterance → a partial transcript while the assistant is
          // speaking is the speech-gated barge-in signal.
          if (sendCount === 2) {
            for (const handler of listeners.partial) {
              handler({
                receivedAt: Date.now(),
                transcript: {
                  id: "telephony-partial-1",
                  isFinal: false,
                  text: "actually wait",
                },
                type: "partial",
              });
            }
          }
        },
      };
    },
  } satisfies STTAdapter;
};

const createFakeTTSAdapter = () => {
  return {
    kind: "tts",
    open: (): TTSAdapterSession => {
      const listeners = {
        audio: new Set<
          (payload: {
            chunk: Uint8Array;
            format: AudioFormat;
            receivedAt: number;
            type: "audio";
          }) => void
        >(),
        close: new Set<(payload: { type: "close" }) => void>(),
        error: new Set<
          (payload: {
            error: Error;
            recoverable: boolean;
            type: "error";
          }) => void
        >(),
      };

      return {
        close: async () => {
          for (const handler of listeners.close) {
            handler({ type: "close" });
          }
        },
        on: (event, handler) => {
          (listeners[event] as Set<typeof handler>).add(handler as never);
          return () => {
            (listeners[event] as Set<typeof handler>).delete(handler as never);
          };
        },
        send: async () => {
          const chunk = new Uint8Array(320);
          for (let index = 0; index < chunk.length; index += 2) {
            chunk[index] = 0xff;
            chunk[index + 1] = 0x1f;
          }
          for (const handler of listeners.audio) {
            handler({
              chunk,
              format: DEFAULT_PCM16_FORMAT,
              receivedAt: Date.now(),
              type: "audio",
            });
          }
        },
      };
    },
  } satisfies TTSAdapter;
};

const waitFor = async (
  check: () => boolean,
  timeoutMs = 200,
  intervalMs = 10,
) => {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (check()) {
      return;
    }
    await Bun.sleep(intervalMs);
  }
};

test("evaluateVoiceTelephonyWebhookNormalizationEvidence gates carrier decisions", () => {
  const decisions = [
    {
      applied: true,
      decision: {
        action: "no-answer",
        disposition: "no-answer",
        source: "sip",
      },
      idempotencyKey: "twilio:no-answer:busy",
      provider: "twilio",
      routeResult: {
        noAnswer: {},
      },
      sessionId: "twilio-no-answer",
    },
    {
      applied: true,
      decision: {
        action: "no-answer",
        disposition: "no-answer",
        source: "sip",
      },
      duplicate: true,
      campaignOutcome: {
        applied: false,
        reason: "terminal-attempt",
      },
      idempotencyKey: "twilio:no-answer:busy",
      provider: "twilio",
      routeResult: {
        noAnswer: {},
      },
      sessionId: "twilio-no-answer",
    },
    {
      applied: true,
      decision: {
        action: "voicemail",
        disposition: "voicemail",
        source: "answered-by",
      },
      idempotencyKey: "telnyx:voicemail:completed",
      provider: "telnyx",
      routeResult: {
        voicemail: {},
      },
      sessionId: "telnyx-voicemail",
    },
    {
      applied: true,
      decision: {
        action: "voicemail",
        disposition: "voicemail",
        source: "answered-by",
      },
      duplicate: true,
      campaignOutcome: {
        applied: false,
        reason: "terminal-attempt",
      },
      idempotencyKey: "telnyx:voicemail:completed",
      provider: "telnyx",
      routeResult: {
        voicemail: {},
      },
      sessionId: "telnyx-voicemail",
    },
    {
      applied: true,
      decision: {
        action: "transfer",
        disposition: "transferred",
        source: "status",
      },
      provider: "plivo",
      routeResult: {
        transfer: {
          target: "billing",
        },
      },
      sessionId: "plivo-transfer",
    },
    {
      applied: true,
      decision: {
        action: "complete",
        disposition: "completed",
        source: "status",
      },
      provider: "twilio",
      routeResult: {
        complete: true,
      },
      sessionId: "twilio-complete",
    },
  ];

  const assertion = evaluateVoiceTelephonyWebhookNormalizationEvidence({
    decisions,
    maxMissingSessionIds: 0,
    maxDuplicateCampaignOutcomesApplied: 0,
    minApplied: 4,
    minDecisions: 4,
    minDuplicateIdempotencyKeys: 2,
    minDuplicates: 2,
    maxRejectedVerificationSideEffects: 0,
    minRejectedVerificationAttempts: 1,
    minReplayRejectedVerificationAttempts: 1,
    requiredActions: ["complete", "no-answer", "transfer", "voicemail"],
    requiredDispositions: [
      "completed",
      "no-answer",
      "transferred",
      "voicemail",
    ],
    requiredDuplicateProviders: ["telnyx", "twilio"],
    requiredProviders: ["plivo", "telnyx", "twilio"],
    requiredReplayRejectedVerificationProviders: ["telnyx"],
    requiredRejectedVerificationProviders: ["twilio"],
    requireRouteResults: true,
    verificationAttempts: [
      {
        provider: "twilio",
        rejected: true,
        sideEffects: 0,
        status: 401,
        verification: {
          ok: false,
          reason: "invalid-signature",
        },
      },
      {
        provider: "telnyx",
        rejected: true,
        replayRejected: true,
        sideEffects: 0,
        status: 401,
        verification: {
          ok: false,
          reason: "invalid-signature",
        },
      },
    ],
  });

  expect(assertion.ok).toBe(true);
  expect(assertion.duplicates).toBe(2);
  expect(assertion.duplicateCampaignOutcomesApplied).toBe(0);
  expect(assertion.duplicateOutcomeReasons).toEqual(["terminal-attempt"]);
  expect(assertion.duplicateIdempotencyKeys).toBe(2);
  expect(assertion.duplicateProviders).toEqual(["telnyx", "twilio"]);
  expect(assertion.rejectedVerificationAttempts).toBe(2);
  expect(assertion.rejectedVerificationProviders).toEqual(["telnyx", "twilio"]);
  expect(assertion.rejectedVerificationSideEffects).toBe(0);
  expect(assertion.replayRejectedVerificationAttempts).toBe(1);
  expect(assertion.replayRejectedVerificationProviders).toEqual(["telnyx"]);
  expect(assertion.providers).toEqual(["plivo", "telnyx", "twilio"]);
  expect(assertion.actions).toEqual([
    "complete",
    "no-answer",
    "transfer",
    "voicemail",
  ]);
  expect(() =>
    assertVoiceTelephonyWebhookNormalizationEvidence({
      decisions,
      requiredProviders: ["generic"],
    }),
  ).toThrow("Missing telephony webhook provider: generic.");
});

test("createTwilioVoiceResponse emits TwiML with stream parameters", () => {
  const xml = createTwilioVoiceResponse({
    parameters: {
      scenarioId: "intake",
      sessionId: "voice-123",
    },
    streamName: "absolute-voice",
    streamUrl: "wss://example.com/voice/phone",
    track: "both_tracks",
  });

  expect(xml).toContain("<Connect>");
  expect(xml).toContain("wss://example.com/voice/phone");
  expect(xml).toContain("sessionId");
  expect(xml).toContain("voice-123");
});

test("createTwilioVoiceRoutes exposes TwiML and signed webhook routes together", async () => {
  const decisions: Array<{ action: string; disposition?: string }> = [];
  const routes = createTwilioVoiceRoutes({
    synthetic: true,
    context: {},
    onComplete: async () => {},
    onTurn: async () => undefined,
    security: {
      authToken: TWILIO_AUTH_TOKEN,
      publicOrigin: TWILIO_PUBLIC_ORIGIN,
    },
    session: createVoiceMemoryStore({ synthetic: true }),
    stt: createFakeSTTAdapter([]),
    twiml: {
      parameters: ({ query }) => ({
        scenarioId: String(query.scenarioId ?? "default"),
        sessionId: String(query.sessionId ?? "phone-session"),
      }),
      path: "/voice/twilio",
      streamName: "absolute-voice",
    },
    webhook: {
      onDecision: ({ decision }) => {
        decisions.push({
          action: decision.action,
          disposition: decision.disposition,
        });
      },
      path: "/voice/twilio/webhook",
    },
  });

  const twimlUrl =
    "https://voice.example.test/voice/twilio?scenarioId=demo&sessionId=CA123";
  const twiml = await routes.handle(
    new Request(twimlUrl, {
      headers: {
        "x-forwarded-host": "attacker.example",
        "x-twilio-signature": await signVoiceTwilioWebhook({
          authToken: TWILIO_AUTH_TOKEN,
          url: twimlUrl,
        }),
      },
    }),
  );
  const xml = await twiml.text();

  expect(twiml.headers.get("content-type")).toContain("text/xml");
  expect(xml).toContain("wss://voice.example.test/api/voice/twilio/stream");
  expect(xml).toContain("scenarioId");
  expect(xml).toContain("demo");

  const webhook = await routes.handle(
    new Request("https://voice.example.test/voice/twilio/webhook", {
      body: new URLSearchParams({
        CallSid: "CA123",
        CallStatus: "busy",
        SipResponseCode: "486",
      }),
      headers: {
        "content-type": "application/x-www-form-urlencoded",
      },
      method: "POST",
    }),
  );
  const body = await webhook.json();

  expect(body).toMatchObject({
    decision: {
      action: "no-answer",
      disposition: "no-answer",
    },
    sessionId: "CA123",
  });
  expect(decisions).toEqual([
    {
      action: "no-answer",
      disposition: "no-answer",
    },
  ]);
});

test("createTwilioVoiceRoutes verifies inbound form fields in Twilio case-sensitive order", async () => {
  const routes = createTwilioVoiceRoutes({
    synthetic: true,
    context: {},
    onComplete: async () => {},
    onTurn: async () => undefined,
    security: {
      authToken: TWILIO_AUTH_TOKEN,
      expectedAccountSid: "AC11111111111111111111111111111111",
      publicOrigin: TWILIO_PUBLIC_ORIGIN,
    },
    session: createVoiceMemoryStore({ synthetic: true }),
    stt: createFakeSTTAdapter([]),
  });
  const url = `${TWILIO_PUBLIC_ORIGIN}/api/voice/twilio`;
  // Independent signing input. A round trip through our own signer would mask ordering bugs.
  const signature = createHmac("sha1", TWILIO_AUTH_TOKEN)
    .update(
      url +
        "AccountSidAC11111111111111111111111111111111CallSidCA123CallStatusringingCalled+12025550101Caller+12025550102",
    )
    .digest("base64");
  const post = (caller: string) =>
    routes.handle(
      new Request(url, {
        method: "POST",
        headers: {
          "x-twilio-signature": signature,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          Called: "+12025550101",
          Caller: caller,
          CallStatus: "ringing",
          CallSid: "CA123",
          AccountSid: "AC11111111111111111111111111111111",
        }),
      }),
    );
  const valid = await post("+12025550102");
  expect(valid.status).toBe(200);
  expect(await valid.text()).toContain("<Stream");
  expect((await post("+12025550103")).status).toBe(403);
});

test("createTwilioVoiceRoutes rejects untrusted TwiML ingress", async () => {
  const expectedAccountSid = `AC${"1".repeat(32)}`;
  const routes = createTwilioVoiceRoutes({
    synthetic: true,
    context: {},
    onComplete: async () => {},
    onTurn: async () => undefined,
    security: {
      authToken: TWILIO_AUTH_TOKEN,
      expectedAccountSid,
      publicOrigin: TWILIO_PUBLIC_ORIGIN,
    },
    session: createVoiceMemoryStore({ synthetic: true }),
    stt: createFakeSTTAdapter([]),
  });
  const url = `${TWILIO_PUBLIC_ORIGIN}/api/voice/twilio`;
  const unsigned = await routes.handle(new Request(url));
  expect(unsigned.status).toBe(403);

  const wrongAccountBody = {
    AccountSid: `AC${"2".repeat(32)}`,
    CallSid: "CA123",
  };
  const wrongAccount = await routes.handle(
    new Request(url, {
      body: new URLSearchParams(wrongAccountBody),
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": await signVoiceTwilioWebhook({
          authToken: TWILIO_AUTH_TOKEN,
          body: wrongAccountBody,
          url,
        }),
      },
      method: "POST",
    }),
  );
  expect(wrongAccount.status).toBe(403);

  const oversized = await routes.handle(
    new Request(url, {
      body: "x=1",
      headers: {
        "content-length": String(65 * 1024),
        "content-type": "application/x-www-form-urlencoded",
      },
      method: "POST",
    }),
  );
  expect(oversized.status).toBe(413);
});

test("createTwilioVoiceRoutes exposes carrier setup status", async () => {
  const routes = createTwilioVoiceRoutes({
    synthetic: true,
    context: {},
    onComplete: async () => {},
    onTurn: async () => undefined,
    security: {
      authToken: TWILIO_AUTH_TOKEN,
      publicOrigin: TWILIO_PUBLIC_ORIGIN,
    },
    session: createVoiceMemoryStore({ synthetic: true }),
    setup: {
      path: "/voice/twilio/setup",
      requiredEnv: {
        TWILIO_AUTH_TOKEN: "present",
        TWILIO_PHONE_NUMBER: undefined,
      },
      title: "Demo Twilio setup",
    },
    stt: createFakeSTTAdapter([]),
    twiml: {
      path: "/voice/twilio",
      streamUrl: "wss://stream.example.test/twilio",
    },
    webhook: {
      path: "/voice/twilio/webhook",
      signingSecret: "secret",
      verificationUrl: "https://voice.example.test/voice/twilio/webhook",
    },
  });

  const response = await routes.handle(
    new Request("https://voice.example.test/voice/twilio/setup"),
  );
  const status = await response.json();

  expect(status).toMatchObject({
    missing: ["TWILIO_PHONE_NUMBER"],
    provider: "twilio",
    ready: false,
    signing: {
      configured: true,
      mode: "twilio-signature",
      verificationUrl: "https://voice.example.test/voice/twilio/webhook",
    },
    urls: {
      stream: "wss://stream.example.test/twilio",
      twiml: "https://voice.example.test/voice/twilio",
      webhook: "https://voice.example.test/voice/twilio/webhook",
    },
  });

  const html = await routes.handle(
    new Request("https://voice.example.test/voice/twilio/setup?format=html"),
  );
  const text = await html.text();

  expect(html.headers.get("content-type")).toContain("text/html");
  expect(text).toContain("Demo Twilio setup");
  expect(text).toContain("TWILIO_PHONE_NUMBER");
});

test("createTwilioVoiceRoutes exposes a local telephony smoke test", async () => {
  const routes = createTwilioVoiceRoutes({
    synthetic: true,
    context: {},
    onComplete: async () => {},
    onTurn: async () => undefined,
    security: {
      authToken: TWILIO_AUTH_TOKEN,
      publicOrigin: TWILIO_PUBLIC_ORIGIN,
    },
    session: createVoiceMemoryStore({ synthetic: true }),
    setup: {
      requiredEnv: {
        TWILIO_AUTH_TOKEN: "present",
      },
    },
    smoke: {
      path: "/voice/twilio/smoke",
      title: "Demo smoke test",
    },
    stt: createFakeSTTAdapter([]),
    twiml: {
      path: "/voice/twilio",
      streamUrl: "wss://stream.example.test/twilio",
    },
    webhook: {
      path: "/voice/twilio/webhook",
      signingSecret: "secret",
      verificationUrl: "https://voice.example.test/voice/twilio/webhook",
    },
  });

  const response = await routes.handle(
    new Request("https://voice.example.test/voice/twilio/smoke"),
  );
  const report = await response.json();

  expect(report).toMatchObject({
    pass: true,
    provider: "twilio",
    twiml: {
      status: 200,
      streamUrl: "wss://stream.example.test/twilio",
    },
    webhook: {
      status: 200,
    },
  });
  expect(report.checks.map((check: { name: string }) => check.name)).toContain(
    "twiml",
  );
  expect(report.checks.map((check: { name: string }) => check.name)).toContain(
    "webhook",
  );

  const html = await routes.handle(
    new Request("https://voice.example.test/voice/twilio/smoke?format=html"),
  );
  const text = await html.text();

  expect(html.headers.get("content-type")).toContain("text/html");
  expect(text).toContain("Demo smoke test");
  expect(text).toContain("Pass");
});

test("twilio payload transcoding converts narrowband mulaw into voice PCM and back", () => {
  const inbound = encodeTwilioMulawBase64(
    new Int16Array([0, 2_000, -2_000, 5_000, -5_000]),
  );
  const pcm16 = transcodeTwilioInboundPayloadToPCM16(inbound);
  expect(pcm16.byteLength).toBeGreaterThan(10);

  const outbound = transcodePCMToTwilioOutboundPayload(
    pcm16,
    DEFAULT_PCM16_FORMAT,
  );
  expect(typeof outbound).toBe("string");
  expect(outbound.length).toBeGreaterThan(0);
});

test("twilio outbound payload pass-through preserves native mulaw telephony audio", () => {
  const rawMulawBytes = Uint8Array.from([0xff, 0x7f, 0x00, 0x80]);
  const outbound = transcodePCMToTwilioOutboundPayload(
    rawMulawBytes,
    DEFAULT_MULAW_FORMAT,
  );

  expect(outbound).toBe(Buffer.from(rawMulawBytes).toString("base64"));
});

test("twilio bridge forwards inbound media to the voice session and streams outbound audio back", async () => {
  const sentMessages: string[] = [];
  const receivedAudio: Uint8Array[] = [];
  const trace = createVoiceMemoryTraceEventStore();
  const bridge = createTwilioMediaStreamBridge(
    {
      close: () => {},
      send: (data) => {
        sentMessages.push(data);
      },
    },
    {
      synthetic: true,
      context: {},
      onComplete: async () => {},
      onTurn: async () => ({
        assistantText: "Copy that.",
      }),
      session: createVoiceMemoryStore({ synthetic: true }),
      stt: createFakeSTTAdapter(receivedAudio),
      trace,
      tts: createFakeTTSAdapter(),
      turnDetection: {
        transcriptStabilityMs: 0,
      },
    },
  );

  await bridge.handleMessage({
    event: "start",
    start: {
      callSid: "CA123",
      customParameters: {
        scenarioId: "telephony-intake",
        sessionId: "phone-session",
      },
      streamSid: "MZ123",
    },
    streamSid: "MZ123",
  });

  await bridge.handleMessage({
    event: "media",
    media: {
      payload: encodeTwilioMulawBase64(
        new Int16Array([500, -500, 1_500, -1_500, 2_500, -2_500]),
      ),
      track: "inbound",
    },
    streamSid: "MZ123",
  });

  await waitFor(() => {
    const outbound = sentMessages.map((message) => JSON.parse(message));
    return outbound.some((message) => message.event === "media");
  });

  expect(bridge.getSessionId()).toBe("phone-session");
  expect(bridge.getStreamSid()).toBe("MZ123");
  expect(receivedAudio.length).toBe(1);
  expect(receivedAudio[0]!.byteLength).toBeGreaterThan(12);

  const outbound = sentMessages.map((message) => JSON.parse(message));
  expect(outbound.some((message) => message.event === "media")).toBe(true);
  expect(outbound.some((message) => message.event === "mark")).toBe(true);

  await bridge.handleMessage({
    event: "media",
    media: {
      payload: encodeTwilioMulawBase64(new Int16Array([200, -200, 200, -200])),
      track: "inbound",
    },
    streamSid: "MZ123",
  });

  await waitFor(() => {
    const outbound = sentMessages.map((message) => JSON.parse(message));
    return outbound.some((message) => message.event === "clear");
  });
  const refreshed = sentMessages.map((message) => JSON.parse(message));
  expect(refreshed.some((message) => message.event === "clear")).toBe(true);

  await bridge.handleMessage({
    event: "stop",
    stop: {
      callSid: "CA123",
    },
    streamSid: "MZ123",
  });
  const telephonyMediaEvents = await trace.list({
    type: "client.telephony_media",
  });
  expect(telephonyMediaEvents.map((event) => event.payload.event)).toEqual(
    expect.arrayContaining(["start", "media", "mark", "clear", "stop"]),
  );
  expect(
    telephonyMediaEvents.filter(
      (event) =>
        event.payload.event === "media" &&
        event.payload.direction !== "outbound",
    ),
  ).toHaveLength(2);
  expect(
    telephonyMediaEvents.some(
      (event) =>
        event.payload.event === "media" &&
        event.payload.direction === "outbound",
    ),
  ).toBe(true);
  expect(
    telephonyMediaEvents.some(
      (event) =>
        event.payload.event === "clear" &&
        event.payload.direction === "outbound",
    ),
  ).toBe(true);
  expect(telephonyMediaEvents[0]).toMatchObject({
    payload: {
      carrier: "twilio",
      streamId: "MZ123",
    },
    scenarioId: "telephony-intake",
    sessionId: "phone-session",
  });
});

test("twilio bridge can emit a compact call review artifact on close", async () => {
  const sentMessages: string[] = [];
  const receivedAudio: Uint8Array[] = [];
  let reviewArtifact:
    | {
        summary: {
          pass: boolean;
          turnCount?: number;
        };
        transcript: {
          actual: string;
        };
        timeline: Array<{
          event: string;
          source: string;
        }>;
      }
    | undefined;

  const bridge = createTwilioMediaStreamBridge(
    {
      close: () => {},
      send: (data) => {
        sentMessages.push(data);
      },
    },
    {
      synthetic: true,
      context: {},
      onComplete: async () => {},
      onTurn: async () => ({
        assistantText: "Copy that.",
      }),
      review: {
        onArtifact: async (artifact) => {
          reviewArtifact = artifact;
        },
        title: "Phone call",
      },
      session: createVoiceMemoryStore({ synthetic: true }),
      stt: createFakeSTTAdapter(receivedAudio),
      tts: createFakeTTSAdapter(),
      turnDetection: {
        transcriptStabilityMs: 0,
      },
    },
  );

  await bridge.handleMessage({
    event: "start",
    start: {
      callSid: "CA123",
      customParameters: {
        sessionId: "phone-session-review",
      },
      streamSid: "MZ123",
    },
    streamSid: "MZ123",
  });

  await bridge.handleMessage({
    event: "media",
    media: {
      payload: encodeTwilioMulawBase64(
        new Int16Array([500, -500, 1_500, -1_500, 2_500, -2_500]),
      ),
      track: "inbound",
    },
    streamSid: "MZ123",
  });

  await waitFor(() => {
    const outbound = sentMessages.map((message) => JSON.parse(message));
    return outbound.some((message) => message.event === "media");
  });
  await bridge.close("test-complete");
  await waitFor(() => reviewArtifact !== undefined, 300);

  expect(reviewArtifact?.summary.pass).toBe(true);
  expect(reviewArtifact?.summary.turnCount).toBe(1);
  expect(reviewArtifact?.transcript.actual).toBe("hello from the phone");
  expect(
    reviewArtifact?.timeline.some(
      (entry) => entry.source === "turn" && entry.event === "commit",
    ),
  ).toBe(true);
  expect(
    reviewArtifact?.timeline.some(
      (entry) => entry.source === "twilio" && entry.event === "media",
    ),
  ).toBe(true);
});

test("runVoiceTelephonyMediaOperationsSmoke proves operations-record inbound and outbound carrier media", async () => {
  const trace = createVoiceMemoryTraceEventStore();
  const report = await runVoiceTelephonyMediaOperationsSmoke({
    operationsRecordHref: ({ sessionId }) => `/ops/${sessionId}`,
    sessionId: "telephony-media-ops-core",
    store: trace,
    streamSid: "MZ-core-smoke",
  });

  expect(report.ok).toBe(true);
  expect(report.issues).toEqual([]);
  expect(report.operationsRecordHref).toBe("/ops/telephony-media-ops-core");
  expect(report.sentEvents).toEqual(expect.arrayContaining(["media", "clear"]));
  expect(report.telephonyMedia).toMatchObject({
    carriers: ["twilio"],
    clears: 1,
    inbound: 2,
    media: 3,
    outbound: 3,
    starts: 1,
    stops: 1,
    streamIds: ["MZ-core-smoke"],
    total: 7,
  });
  expect(report.telephonyMedia.audioBytes).toBeGreaterThan(0);
  expect(report.operationsRecord.telephonyMedia.total).toBe(7);
});
