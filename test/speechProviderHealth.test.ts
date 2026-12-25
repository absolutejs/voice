import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createVoiceMemoryStore, createVoiceSession } from "../src";
import {
  recordVoiceFailure,
  recordVoiceSuccess,
  voiceFailureKind,
} from "../src/core/healthLog";
import { clearVoiceHealthLog, createVoiceHealthChecks } from "../src/health";
import type { STTAdapter, VoiceSocket } from "../src/core/types";
import { delegateVoice } from "../src/spend";

const start = 1_000_000_000_000;
let clock = start;
const now = () => clock;

const run = async (name: string) => {
  const check = createVoiceHealthChecks({ graceMs: 0, now }).find(
    (entry) => entry.name === name,
  );
  if (!check) throw new Error(`no check ${name}`);
  return check.check();
};

const refusedKey = () =>
  Object.assign(new Error("401 Unauthorized"), { voiceFailure: "credentials" });

// Other files' events are timestamped at real time, newer than this clock.
beforeEach(() => clearVoiceHealthLog());

afterEach(() => {
  clearVoiceHealthLog();
  clock = start;
});

describe("speech providers judged by name", () => {
  test("a refused key fails at once, naming the provider", async () => {
    recordVoiceFailure(
      "speech_input",
      "open-failed",
      refusedKey(),
      {
        provider: "deepgram",
      },
      clock - 1_000,
    );
    const result = await run("voice_speech_input");
    expect(result.status).toBe("fail");
    expect(result.message).toContain("Speech recognition failed (deepgram)");
    expect(result.message).toContain("refuses the app's credentials");
    expect(result.observed?.providers).toEqual({ deepgram: "fail" });
  });

  test("used-up credit fails at once; an ordinary error only warns", async () => {
    recordVoiceFailure(
      "speech_output",
      "open-failed",
      Object.assign(new Error("quota"), { voiceFailure: "allowance" }),
      { provider: "elevenlabs" },
      clock - 1_000,
    );
    expect((await run("voice_speech_output")).message).toContain(
      "credit or quota is used up",
    );
    clearVoiceHealthLog();
    recordVoiceFailure(
      "speech_output",
      "send-failed",
      new Error("reset"),
      {
        provider: "elevenlabs",
      },
      clock - 1_000,
    );
    expect((await run("voice_speech_output")).status).toBe("warn");
  });

  test("a failing provider isn't hidden by a working one", async () => {
    for (let index = 0; index < 5; index += 1)
      recordVoiceSuccess(
        "speech_input",
        { provider: "assemblyai" },
        clock - 10_000 + index * 1_500,
      );
    for (let index = 0; index < 3; index += 1)
      recordVoiceFailure(
        "speech_input",
        "error",
        new Error("socket closed"),
        {
          provider: "deepgram",
        },
        clock - 5_000 + index * 100,
      );
    const result = await run("voice_speech_input");
    expect(result.status).toBe("fail");
    expect(result.message).toContain("(deepgram)");
    expect(result.observed?.providers).toEqual({
      assemblyai: "pass",
      deepgram: "fail",
    });
  });

  test("a recovered provider passes", async () => {
    recordVoiceFailure(
      "speech_input",
      "open-failed",
      refusedKey(),
      {
        provider: "deepgram",
      },
      clock - 2_000,
    );
    recordVoiceSuccess("speech_input", { provider: "deepgram" }, clock - 1_000);
    expect((await run("voice_speech_input")).status).not.toBe("fail");
  });

  test("the hint is read on the error or its cause, and unknown values are ignored", () => {
    expect(voiceFailureKind(refusedKey())).toBe("credentials");
    expect(
      voiceFailureKind(new Error("wrapped", { cause: refusedKey() })),
    ).toBe("credentials");
    expect(
      voiceFailureKind(Object.assign(new Error("x"), { voiceFailure: "nope" })),
    ).toBeUndefined();
    expect(voiceFailureKind("text")).toBeUndefined();
  });
});

describe("a session names its adapter", () => {
  test("an STT adapter that fails to open is recorded under its name", async () => {
    // Marked as paying its own way, so the spend guard lets it open.
    const adapter: STTAdapter = delegateVoice({
      kind: "stt",
      name: "acme-speech",
      open: () => {
        throw refusedKey();
      },
    });
    const socket: VoiceSocket = { close: async () => {}, send: async () => {} };
    const session = createVoiceSession({
      synthetic: true,
      context: {},
      id: "session-provider-health",
      logger: {},
      reconnect: {
        maxAttempts: 1,
        strategy: "resume-last-turn",
        timeout: 5_000,
      },
      route: { onComplete: async () => {}, onTurn: async () => {} },
      socket,
      store: createVoiceMemoryStore({ synthetic: true }),
      stt: adapter,
      sttLifecycle: "continuous",
      turnDetection: {
        silenceMs: 20,
        speechThreshold: 0.01,
        transcriptStabilityMs: 5,
      },
    });
    await session.connect(socket).catch(() => undefined);
    // The adapter opens with the first audio.
    await session.receiveAudio(new Uint8Array(320)).catch(() => undefined);
    const check = createVoiceHealthChecks({ graceMs: 0 }).find(
      (entry) => entry.name === "voice_speech_input",
    );
    const result = await check!.check();
    expect(result.status).toBe("fail");
    expect(result.message).toContain("(acme-speech)");
  });
});
