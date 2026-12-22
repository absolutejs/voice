import { describe, expect, test } from "bun:test";
import { classifyVoiceFailure, markVoiceFailure, voiceHttpError } from "../src";
import { voiceFailureKind } from "../src/core/healthLog";

describe("classifyVoiceFailure", () => {
  test("statuses", () => {
    expect(classifyVoiceFailure({ status: 401 })).toBe("credentials");
    expect(classifyVoiceFailure({ status: 403 })).toBe("credentials");
    expect(classifyVoiceFailure({ status: 402 })).toBe("allowance");
    expect(classifyVoiceFailure({ status: 429 })).toBe("busy");
    expect(classifyVoiceFailure({ status: 504 })).toBe("timeout");
    expect(classifyVoiceFailure({ status: 503 })).toBe("down");
    expect(classifyVoiceFailure({ status: 422 })).toBe("refused");
  });

  test("the provider's words beat the status", () => {
    expect(
      classifyVoiceFailure({
        status: 429,
        text: '{"error":{"code":"insufficient_quota"}}',
      }),
    ).toBe("allowance");
    expect(classifyVoiceFailure({ status: 403, text: "quota_exceeded" })).toBe(
      "allowance",
    );
    expect(classifyVoiceFailure({ text: "Invalid API key" })).toBe(
      "credentials",
    );
    expect(classifyVoiceFailure({ text: "rate limit reached" })).toBe("busy");
  });

  test("close codes and network errors", () => {
    expect(classifyVoiceFailure({ closeCode: 1011 })).toBe("down");
    expect(classifyVoiceFailure({ closeCode: 1013 })).toBe("busy");
    expect(
      classifyVoiceFailure({ closeCode: 4001, text: "Not Authorized" }),
    ).toBe("credentials");
    expect(classifyVoiceFailure({ text: "fetch failed" })).toBe("down");
    expect(classifyVoiceFailure({ text: "something odd" })).toBe("error");
  });

  test("the status of a refused WebSocket upgrade", () => {
    expect(
      classifyVoiceFailure({
        closeCode: 1006,
        text: "WebSocket connection to 'wss://x/' failed: Expected 101 status code: 401",
      }),
    ).toBe("credentials");
    expect(
      classifyVoiceFailure({ text: "Unexpected server response: 402" }),
    ).toBe("allowance");
    expect(
      classifyVoiceFailure({ text: "Expected 101 status code: 503" }),
    ).toBe("down");
  });
});

describe("markVoiceFailure", () => {
  test("sets a hidden kind the health log reads, keeping the error", () => {
    const original = new Error("401 Unauthorized");
    const marked = markVoiceFailure(original);
    expect(marked).toBe(original);
    expect(voiceFailureKind(marked)).toBe("credentials");
    expect(Object.keys(marked)).not.toContain("voiceFailure");
  });

  test("never overrides a kind already set, and wraps non-errors", () => {
    const named = Object.assign(new Error("401"), { voiceFailure: "busy" });
    expect(voiceFailureKind(markVoiceFailure(named))).toBe("busy");
    const wrapped = markVoiceFailure("ECONNREFUSED");
    expect(wrapped).toBeInstanceOf(Error);
    expect(voiceFailureKind(wrapped)).toBe("down");
  });

  test("an error's code counts", () => {
    const error = Object.assign(new Error("connect failed"), {
      code: "ECONNRESET",
    });
    expect(voiceFailureKind(markVoiceFailure(error))).toBe("down");
  });
});

test("voiceHttpError", () => {
  const error = voiceHttpError(
    "LMNT",
    { status: 402, statusText: "Payment Required" },
    "out of characters",
  );
  expect(error.message).toBe(
    "LMNT returned 402 Payment Required: out of characters",
  );
  expect(error.status).toBe(402);
  expect(voiceFailureKind(error)).toBe("allowance");
});
