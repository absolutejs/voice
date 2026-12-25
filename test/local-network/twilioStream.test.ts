import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { createVoiceMemoryStore, createTwilioVoiceRoutes } from "../../src";

test("Twilio streams verify the upgrade request before opening a voice session", async () => {
  const authToken = "fixture-token";
  const accountSid = "AC" + "1".repeat(32);
  const streamPath = "/voice/stream";
  const signature = createHmac("sha1", authToken)
    .update("wss://voice.example.test" + streamPath)
    .digest("base64");
  const sessions: string[] = [];
  const app = createTwilioVoiceRoutes({
    synthetic: true,
    security: {
      authToken,
      expectedAccountSid: accountSid,
      publicOrigin: "https://voice.example.test",
    },
    streamPath,
    session: createVoiceMemoryStore({ synthetic: true }),
    context: {},
    stt: {
      kind: "stt",
      open: () => ({
        close: async () => {},
        on: () => () => {},
        send: async () => {},
      }),
    },
    onCallStart: async ({ session }) => {
      sessions.push(session.id);
    },
    onComplete: async () => {},
    onTurn: async () => undefined,
  });
  app.listen({ hostname: "127.0.0.1", port: 0 });
  try {
    for (const valid of [false, true]) {
      const ws = new WebSocket(
        `ws://127.0.0.1:${app.server?.port}${streamPath}`,
        { headers: { "x-twilio-signature": valid ? signature : "invalid" } },
      );
      try {
        let closed: number | undefined;
        ws.addEventListener("close", (e) => {
          closed = e.code;
        });
        await new Promise<void>((resolve, reject) => {
          ws.onopen = () => resolve();
          ws.onerror = () => reject(new Error("upgrade failed"));
        });
        ws.send(
          JSON.stringify({
            event: "connected",
            protocol: "Call",
            version: "1.0.0",
          }),
        );
        ws.send(
          JSON.stringify({
            event: "start",
            start: {
              accountSid,
              streamSid: "MZ123",
              callSid: "CA123",
              customParameters: { sessionId: "test-call" },
            },
          }),
        );
        for (
          let i = 0;
          i < 100 && closed === undefined && !sessions.length;
          i++
        )
          await Bun.sleep(10);
        expect(closed).toBe(valid ? undefined : 4403);
        expect(sessions).toEqual(valid ? ["test-call"] : []);
      } finally {
        ws.close();
      }
    }
  } finally {
    app.server?.stop(true);
  }
});
