import { afterEach, describe, expect, test } from "bun:test";
import {
  recordVoiceFailure,
  recordVoiceNotice,
  recordVoiceSuccess,
  watchVoiceSessionStore,
} from "../src/core/healthLog";
import { createInMemoryVoiceCallQuota } from "../src/core/callQuota";
import { clearVoiceHealthLog, createVoiceHealthChecks } from "../src/health";

const MINUTE = 60_000;
const start = 1_000_000_000_000;
let clock = start;
const now = () => clock;

/* Checks made long ago, so the startup grace is over unless a test says not. */
const checksAt = (
  options: Parameters<typeof createVoiceHealthChecks>[0] = {},
) => {
  const created = clock;
  clock = created;
  const checks = createVoiceHealthChecks({ graceMs: 0, now, ...options });

  return async (name: string) => {
    const check = checks.find((entry) => entry.name === name);
    if (!check) throw new Error(`no check ${name}`);

    return check.check();
  };
};

afterEach(() => {
  clearVoiceHealthLog();
  clock = start;
});

describe("createVoiceHealthChecks", () => {
  test("every check is described, named voice_*, and public ones carry the group", () => {
    const checks = createVoiceHealthChecks({ group: "Voice", now });
    expect(checks.map((check) => check.name)).toEqual([
      "voice_speech_input",
      "voice_speech_output",
      "voice_replies",
      "voice_calls",
      "voice_session_setup",
      "voice_session_store",
      "voice_telephony",
      "voice_deliveries",
      "voice_quota",
    ]);
    for (const check of checks) {
      expect(check.describe?.source).toBe("@absolutejs/voice");
      expect(check.describe?.title.length).toBeGreaterThan(0);
      if (check.describe?.audience === "public")
        expect(check.describe.group).toBe("Voice");
      else expect(check.describe?.group).toBeUndefined();
    }
  });

  test("quiet is not broken: a process with no calls passes every check", async () => {
    const checks = createVoiceHealthChecks({ graceMs: 0, now });
    const results = await Promise.all(checks.map((check) => check.check()));
    expect(results.every((result) => result.status === "pass")).toBe(true);
  });

  test("scattered failures among quick successes are not in a row", async () => {
    const run = checksAt();
    for (let index = 0; index < 3; index += 1) {
      const when = clock - 1_000 + index * 10;
      recordVoiceSuccess("speech_input", undefined, when);
      recordVoiceFailure(
        "speech_input",
        "error",
        new Error("socket reset"),
        undefined,
        when + 5,
      );
    }
    expect((await run("voice_speech_input")).status).toBe("warn");
  });

  test("speech input: a failure among successes warns, three in a row fail with the provider's words", async () => {
    const run = checksAt();
    recordVoiceSuccess("speech_input", undefined, clock - 3_000);
    recordVoiceFailure(
      "speech_input",
      "error",
      new Error("socket reset"),
      undefined,
      clock - 2_000,
    );
    expect((await run("voice_speech_input")).status).toBe("warn");
    recordVoiceFailure(
      "speech_input",
      "deaf",
      "no transcript",
      undefined,
      clock - 1_000,
    );
    recordVoiceFailure(
      "speech_input",
      "open-failed",
      new Error("401 invalid API key"),
      undefined,
      clock,
    );
    const failed = await run("voice_speech_input");
    expect(failed.status).toBe("fail");
    expect(failed.message).toContain("3 failures in a row");
    expect(failed.message).toContain("401 invalid API key");
    expect(failed.observed?.["failuresInRow"]).toBe(3);
  });

  test("a success after failures clears the run of failures", async () => {
    const run = checksAt();
    for (const offset of [4_000, 3_000, 2_000])
      recordVoiceFailure(
        "speech_output",
        "error",
        "busy",
        undefined,
        clock - offset,
      );
    recordVoiceSuccess("speech_output", undefined, clock);
    expect((await run("voice_speech_output")).status).toBe("warn");
  });

  test("failures older than the window are forgotten", async () => {
    const run = checksAt({ windowMs: 5 * MINUTE });
    for (const offset of [9, 8, 7])
      recordVoiceFailure(
        "calls",
        "failed",
        "boom",
        undefined,
        clock - offset * MINUTE,
      );
    expect((await run("voice_calls")).status).toBe("pass");
  });

  test("startup grace: a failing check passes with what it would be", async () => {
    const checks = createVoiceHealthChecks({ graceMs: 2 * MINUTE, now });
    for (const offset of [3, 2, 1])
      recordVoiceFailure(
        "replies",
        "turn-failed",
        "model down",
        undefined,
        clock - offset,
      );
    const check = checks.find((entry) => entry.name === "voice_replies");
    const result = await check?.check();
    expect(result?.status).toBe("pass");
    expect(result?.message).toStartWith("Starting:");
    expect(result?.observed?.["wouldBe"]).toBe("fail");
    clock += 3 * MINUTE;
    expect((await check?.check())?.status).toBe("fail");
  });

  test("session setup counts refused sign-ins without failing on them", async () => {
    const run = checksAt();
    for (let index = 0; index < 5; index += 1)
      recordVoiceNotice("session_setup", "refused", undefined, clock - index);
    const result = await run("voice_session_setup");
    expect(result.status).toBe("pass");
    expect(result.observed?.["refused"]).toBe(5);
  });

  test("telephony: stray bad signatures warn; nothing but rejections fails and names the carrier", async () => {
    const run = checksAt();
    recordVoiceSuccess("telephony", { carrier: "Twilio" }, clock - 5_000);
    recordVoiceFailure(
      "telephony",
      "rejected",
      "invalid signature",
      { carrier: "Twilio" },
      clock - 4_000,
    );
    expect((await run("voice_telephony")).status).toBe("warn");
    for (const offset of [3_000, 2_000])
      recordVoiceFailure(
        "telephony",
        "rejected",
        "invalid signature",
        { carrier: "Twilio" },
        clock - offset,
      );
    const failed = await run("voice_telephony");
    expect(failed.status).toBe("fail");
    expect(failed.message).toContain("Twilio");
    expect(failed.message).toContain("signing secret");
  });

  test("quota refusals warn with the reason and never fail", async () => {
    const quota = createInMemoryVoiceCallQuota({
      tiers: [{ customerId: "acme", reservedConcurrent: 1 }],
    });
    const run = checksAt();
    expect((await quota.reserve({ callId: "a", customerId: "acme" })).ok).toBe(
      true,
    );
    for (const callId of ["b", "c", "d", "e"])
      expect((await quota.reserve({ callId, customerId: "acme" })).ok).toBe(
        false,
      );
    const result = await run("voice_quota");
    expect(result.status).toBe("warn");
    expect(result.message).toContain("4 calls turned away");
    expect(result.message).toContain("concurrency-exceeded");
  });

  test("the session store: every store a session uses is watched, and three refused writes fail", async () => {
    const run = checksAt();
    const store = watchVoiceSessionStore({
      get: async () => undefined,
      getOrCreate: async () => ({}),
      set: async () => {
        throw new Error("connection refused");
      },
    });
    for (let index = 0; index < 3; index += 1)
      await expect(store.set("call-1", undefined as never)).rejects.toThrow(
        "connection refused",
      );
    const result = await run("voice_session_store");
    expect(result.status).toBe("fail");
    expect(result.message).toContain("connection refused");
    expect(watchVoiceSessionStore(store)).toBe(store);
  });

  test("exclude leaves a check out and describe overrides its words", () => {
    const checks = createVoiceHealthChecks({
      describe: { voice_calls: { audience: "team", title: "Dictation" } },
      exclude: ["voice_telephony", "voice_quota"],
      now,
    });
    expect(checks.map((check) => check.name)).not.toContain("voice_telephony");
    const calls = checks.find((check) => check.name === "voice_calls");
    expect(calls?.describe).toMatchObject({
      audience: "team",
      title: "Dictation",
    });
  });

  test("successes from a busy stream are spaced, so they can't push failures out of the log", async () => {
    const run = checksAt();
    recordVoiceFailure(
      "speech_input",
      "error",
      "blip",
      undefined,
      clock - 2_000,
    );
    for (let index = 0; index < 2_000; index += 1)
      recordVoiceSuccess("speech_input", undefined, clock - 1_000 + index / 10);
    const result = await run("voice_speech_input");
    expect(result.status).toBe("warn");
    expect(result.observed?.["failures"]).toBe(1);
  });
});
