import { expect, test } from "bun:test";
import { createVoiceMemoryStore, voice } from "../src";

const setup = (authorize: () => boolean | Promise<boolean>) => {
  const app = voice({
    synthetic: true,
    authorizeConnection: authorize,
    onTurn: () => {},
    path: "/voice",
    session: createVoiceMemoryStore({ synthetic: true }),
    stt: {
      kind: "stt",
      open: () => ({
        close: async () => {},
        on: () => () => {},
        send: async () => {},
      }),
    },
  });
  const hooks = app.routes.find((route) => route.path === "/voice")!
    .hooks as unknown as {
    open: (socket: object) => void;
    close: (socket: object, code: number, reason: string) => Promise<void>;
    message: (socket: object, data: unknown) => Promise<void>;
  };
  const closes: { code: number; reason: string }[] = [];
  const raw = { readyState: 1 };
  const socket = {
    raw,
    data: {
      query: { sessionId: "shutdown-test" },
      request: new Request("http://localhost/voice?sessionId=shutdown-test"),
    },
    send: () => {},
    close: (code: number, reason: string) => {
      closes.push({ code, reason });
      raw.readyState = 2;
    },
  };

  return { hooks, socket, closes };
};

for (const frame of [
  new Uint8Array([0, 0]),
  JSON.stringify({ type: "ping" }),
]) {
  test(`late ${typeof frame === "string" ? "ping" : "audio"} preserves normal shutdown`, async () => {
    const { hooks, socket, closes } = setup(() => true);
    hooks.open(socket);
    await Bun.sleep(20);
    await hooks.message(socket, JSON.stringify({ type: "ping" }));
    expect(closes).toEqual([]);
    socket.close(1000, "intake-save-for-later");
    await hooks.message(socket, frame);
    expect(closes).toEqual([{ code: 1000, reason: "intake-save-for-later" }]);
    await hooks.close(socket, 1000, "intake-save-for-later");
    socket.raw.readyState = 3;
    await hooks.message(socket, frame);
    expect(closes).toHaveLength(1);
  });
}

test("closing while authorization is pending does not become unauthorized", async () => {
  const pending = Promise.withResolvers<boolean>();
  const { hooks, socket, closes } = setup(() => pending.promise);
  hooks.open(socket);
  const message = hooks.message(socket, new Uint8Array([0, 0]));
  socket.close(1000, "cancelled");
  pending.resolve(false);
  await message;
  expect(closes).toEqual([{ code: 1000, reason: "cancelled" }]);
});

test("a live unauthorized socket is still rejected", async () => {
  const { hooks, socket, closes } = setup(() => false);
  hooks.open(socket);
  await Bun.sleep(1);
  expect(closes).toEqual([{ code: 4401, reason: "unauthorized" }]);
});
