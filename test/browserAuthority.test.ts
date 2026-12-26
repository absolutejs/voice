import { encodeFrame } from "../src/core/captureProtocol";
import { test, expect } from "bun:test";
import { SQL } from "bun";
import {
  browserVoiceDDL,
  managedBrowserVoice,
  postgresBrowserVoiceLedger,
  type BrowserVoiceHost,
  type BrowserVoiceScope,
  voice,
  createVoiceLiveMonitorRoutes,
  createVoiceSession,
} from "../src";
import { providerBudgetPostgresSchemaSql } from "@absolutejs/billing/provider-budget";
const pg = process.env.RECORD_TEST_URL ? test : test.skip;
const origin = "https://voice.test";
const proof = {
  operator: "operator",
  reason: "review",
  evidence: "audit",
  stopped: true as const,
};
test("unguarded legacy entry points require fixtures", () => {
  expect(() => voice({} as never)).toThrow();
  expect(() => createVoiceSession({} as never)).toThrow();
  expect(() => createVoiceLiveMonitorRoutes({} as never)).toThrow();
});
async function fixture(delay = false) {
  const gate = Promise.withResolvers<void>();
  const db = new SQL(process.env.RECORD_TEST_URL!);
  await db.unsafe(browserVoiceDDL + ";" + providerBudgetPostgresSchemaSql());
  const tenant = crypto.randomUUID();
  await db`INSERT INTO billing_provider.policies VALUES (${tenant},'today',10,1000)`;
  const key = await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  const ledger = postgresBrowserVoiceLedger(db, {
    async seal(c, text) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      return Buffer.concat([
        iv,
        Buffer.from(
          await crypto.subtle.encrypt(
            { name: "AES-GCM", iv, additionalData: Buffer.from(c) },
            key,
            Buffer.from(text),
          ),
        ),
      ]).toString("base64");
    },
    async open(c, box) {
      const b = Buffer.from(box, "base64");
      return Buffer.from(
        await crypto.subtle.decrypt(
          {
            name: "AES-GCM",
            iv: b.subarray(0, 12),
            additionalData: Buffer.from(c),
          },
          key,
          b.subarray(12),
        ),
      ).toString();
    },
  });
  const scope = {
    tenant,
    actor: "speaker",
    account: "account",
    device: "device",
    revision: "one",
    session: "same",
  };
  const state = {
    gate,
    signal: undefined as AbortSignal | undefined,
    reconciled: false,
    allowed: true,
    stopped: true,
    verify: true,
    frames: 0,
    overlap: true,
    firstSample: 0,
    turns: 0,
    closed: 0,
    opens: 0,
    controls: 0,
    events: new Map<string, Function>(),
  };
  const host: BrowserVoiceHost<import("bun").TransactionSQL> = {
    capture: {
      policy: async () => ({ platform: "browser" }),
      consume: async (_tx, _who, op) => {
        if (op.browserProof !== "verified") throw Error("Denied");
        return { expiresAt: Date.now() + 90000 };
      },
      overlap: async () => {
        if (!state.overlap) throw Error("Denied");
        return { id: "mix", expiresAt: Date.now() + 10000 };
      },
    },
    origin,
    path: "/voice",
    ledger,
    async identify(headers, session) {
      return {
        ...scope,
        tenant: headers.get("tenant") ?? tenant,
        actor: headers.get("actor") ?? scope.actor,
        session,
      };
    },
    async authorize(t, who, phase, detail) {
      return phase === "close" || phase === "inspect" || state.allowed;
    },
    async history(t, who, prior) {
      return (
        prior ?? {
          assistant: "a",
          subject: who.actor,
          consent: "yes",
          expiresAt: Date.now() + 120000,
        }
      );
    },
    async approve(t, who) {
      return {
        cost:
          who.tenant === tenant
            ? {
                kind: "paid",
                budget: tenant,
                period: "today",
                maximumMicros: 100,
                enforced: true,
              }
            : { kind: "local", maximumMicros: 0 },
        deadline: Date.now() + 120000,
      };
    },
    live() {
      return state.allowed;
    },
    async providers() {
      return {
        stt: {
          kind: "stt",
          open() {
            state.opens++;
            return {
              on(event, fn) {
                state.events.set(event, fn);
                return () => {};
              },
              async close() {},
              async send(audio) {
                state.firstSample = new DataView(
                  new Uint8Array(audio).buffer,
                ).getInt16(0, true);
                state.frames++;
              },
            };
          },
        },
      };
    },
    async turnKey() {
      return "business";
    },
    async reconcileInterruption() {
      return state.reconciled;
    },
    async turn(b, t, k, signal) {
      state.signal = signal;
      if (delay) await gate.promise;
      state.turns++;
      return {
        evidence: "provider",
        result: { assistantText: "protected answer" },
      };
    },
    async verify(t, b, r) {
      if (r.kind !== "turn") state.controls++;
      return state.verify;
    },
    async stopped() {
      return state.stopped;
    },
    async statement(b) {
      return {
        reservation: b.reservation,
        allCharges: true,
        final: true,
        actualMicros: 3,
        evidence: "statement",
      };
    },
    async review() {
      return true;
    },
  };
  const api = managedBrowserVoice(host);
  async function grant(
    mode: "speaker" | "audio" | "control" | "transcript" = "speaker",
    opts: Record<string, string> = {},
    resume = "",
  ) {
    const headers = new Headers({ origin, ...opts });
    const res = await api.issue(
      new Request(origin + "/voice/grant?resume=" + resume, {
        method: "POST",
        headers,
      }),
      "same",
      mode,
    );
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toContain("HttpOnly; Secure; SameSite=Strict");
    headers.set("cookie", cookie.split(";")[0]!);
    return headers;
  }
  const messages: unknown[] = [];
  const socket = {
    send(data: unknown) {
      messages.push(data);
    },
    close() {
      state.closed++;
    },
  };
  const connect = async () => {
    const c = api.open(await grant(), "same", socket);
    await c.ready;
    return c;
  };
  async function say(c: Awaited<ReturnType<typeof connect>>) {
    await state.events.get("final")!({
      receivedAt: Date.now(),
      transcript: { id: "transcript", text: "hello", isFinal: true },
      type: "final",
    });
    await c.receive({ type: "end_turn" });
  }
  const find = (type: string) =>
    messages
      .filter((m) => typeof m === "string")
      .map((m) => JSON.parse(m as string))
      .filter((m) => m.type === type)
      .at(-1);
  async function admit(
    c: Awaited<ReturnType<typeof connect>>,
    previous: string | null = null,
    proof = "verified",
  ) {
    const id = crypto.randomUUID();
    const claim = {
      requestId: id,
      sessionId: "same",
      connectionId: find("voice_state").connectionId,
      deviceId: id,
      registration: id,
      kind: "microphone",
      previous,
    };
    await c.receive({ ...claim, type: "capture_request", proof });
    const g = find("capture_grant");
    if (g?.requestId !== id) return "";
    await c.receive({ ...claim, type: "capture_activate", grant: g.grant });
    return g.grant as string;
  }
  return {
    db,
    api,
    scope,
    host,
    grant,
    state,
    socket,
    connect,
    say,
    messages,
    admit,
  };
}
pg(
  "one holder across replicas, same ID isolated by tenant, live revocation fences audio",
  async () => {
    const f = await fixture();
    const { api, scope, db, state, socket, host, grant } = f;
    try {
      await expect(
        grant("speaker", { origin: "https://other.test" }),
      ).rejects.toThrow();
      const h = await grant();
      const a = api.open(h, "same", socket);
      await a.ready;
      const aid = await f.admit(a);
      await expect(
        managedBrowserVoice(host).open(h, "same", socket).ready,
      ).rejects.toThrow();
      await expect(grant("speaker", { actor: "other" })).rejects.toThrow();
      const b = api.open(
        await grant("speaker", { tenant: "another" }),
        "same",
        socket,
      );
      await b.ready;
      await a.receive(encodeFrame(aid, 1, new Uint8Array(320)));
      await b.receive(encodeFrame(await f.admit(b), 1, new Uint8Array(320)));
      expect(state.frames).toBe(2);
      state.allowed = false;
      await a.receive(encodeFrame(aid, 2, new Uint8Array(320)));
      expect(state.frames).toBe(2);
      await b.close();
      expect((await api.inspect(scope)).active).toBeUndefined();
    } finally {
      await db.close();
    }
  },
);
pg("unknown turn blocks reconnect and settlement until reviewed", async () => {
  const { api, scope, db, state, grant, connect, say } = await fixture();
  try {
    const c = await connect();
    state.verify = false;
    await say(c);
    await c.close();
    expect(state.turns).toBe(1);
    await expect(grant()).rejects.toThrow();
    await expect(api.settle(scope)).rejects.toThrow();
    const prior = await api.inspect(scope);
    expect(prior.unresolved.length).toBe(1);
    state.verify = true;
    await api.recover(scope, prior.digest, proof, [
      { ...prior.unresolved[0]!, noEffect: true, evidence: "reviewed" },
    ]);
    const next = await connect();
    await next.close();
    expect(state.turns).toBe(1);
    await api.settle(scope);
    expect(
      (
        await db`SELECT actual FROM billing_provider.requests WHERE scope=${scope.tenant}`
      )[0].actual.toString(),
    ).toBe("3");
  } finally {
    await db.close();
  }
});
pg(
  "committed history resumes without replay, monitor scopes and state",
  async () => {
    const { db, api, state, grant, connect, say, messages, admit } =
      await fixture();
    try {
      const c = await connect();
      const audio: unknown[] = [],
        socket = {
          send(v: unknown) {
            audio.push(v);
          },
          close() {},
        };
      const observer = api.open(
        await grant("audio", { actor: "viewer" }),
        "same",
        socket,
        "audio",
      );
      await observer.ready;
      const control = api.open(
        await grant("control", { actor: "operator" }),
        "same",
        socket,
        "control",
      );
      await control.ready;
      expect(JSON.stringify(audio)).toContain("voice_state");
      await c.receive(encodeFrame(await admit(c), 1, new Uint8Array(320)));
      await say(c);
      await c.close();
      await observer.close();
      await control.close();
      expect(audio.length).toBeGreaterThan(0);
      expect(JSON.stringify(audio)).not.toContain("hello");
      messages.length = 0;
      const resumed = await connect();
      expect(JSON.stringify(messages)).toContain("hello");
      expect(state.turns).toBe(1);
      await resumed.close();
    } finally {
      await db.close();
    }
  },
);
pg("migration tombstones and reviewed abandoned holder", async () => {
  const { db, api, state, scope, grant, connect } = await fixture();
  try {
    await api.adopt({ ...scope, session: "blocked" }, null, ["old"], proof);
    await expect(
      api.issue(
        new Request(origin, { method: "POST", headers: { origin } }),
        "blocked",
      ),
    ).rejects.toThrow();
    const c = await connect();
    state.stopped = false;
    await c.close();
    await expect(grant()).rejects.toThrow();
    const inventory = await api.inspect(scope);
    await expect(
      api.recover(scope, inventory.digest, proof, []),
    ).rejects.toThrow();
    state.stopped = true;
    await api.recover(scope, inventory.digest, proof, []);
    await expect(grant("speaker", { actor: "enemy" })).rejects.toThrow();
  } finally {
    await db.close();
  }
});
pg(
  "loopback route reads upgrade context and refuses a reused cookie",
  async () => {
    const { db, api, state } = await fixture();
    const app = voice({ browser: api }).use(
      createVoiceLiveMonitorRoutes({ browser: api }),
    );
    app.listen({ hostname: "127.0.0.1", port: 0 });
    try {
      const host = "127.0.0.1:" + app.server!.port;
      const r = await fetch("http://" + host + "/voice/grant?sessionId=same", {
        method: "POST",
        headers: { origin },
      });
      expect(r.status).toBe(204);
      const headers = {
        origin,
        cookie: r.headers.get("set-cookie")!.split(";")[0]!,
      };
      const ws = new WebSocket("ws://" + host + "/voice?sessionId=same", {
        headers,
      });
      ws.onmessage = (e) => {
        const m = JSON.parse(e.data);
        const base = {
          requestId: "test",
          sessionId: "same",
          connectionId: m.connectionId,
        };
        if (m.type === "voice_state")
          ws.send(
            JSON.stringify({
              ...base,
              type: "capture_request",
              deviceId: "mic",
              registration: "mic",
              kind: "microphone",
              proof: "verified",
              previous: null,
            }),
          );
        if (m.type === "capture_grant")
          ws.send(
            JSON.stringify({
              ...base,
              type: "capture_activate",
              grant: m.grant,
            }),
          );
        if (m.type === "capture_active")
          ws.send(encodeFrame(m.grant, 1, new Uint8Array(320)));
      };
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(Error("upgrade"));
      });

      for (let i = 0; i < 100 && !state.frames; i++) await Bun.sleep(10);
      expect(state.frames).toBe(1);
      const second = new WebSocket("ws://" + host + "/voice?sessionId=same", {
        headers,
      });
      await new Promise<void>((resolve) => {
        second.onclose = () => resolve();
      });
      expect(ws.readyState).toBe(1);
      ws.close();
      await Bun.sleep(100);
    } finally {
      await app.stop(true);
      await db.close();
    }
  },
);

pg("revocation strips content and retains unresolved turn fences", async () => {
  const { api, scope, db, state, connect, say, host } = await fixture();
  try {
    const c = await connect();
    state.verify = false;
    await say(c);
    await c.close();
    const before = await api.inspect(scope);
    await api.invalidate(scope);
    expect((await api.inspect(scope)).unresolved).toEqual(before.unresolved);
    const key = require("node:crypto")
      .createHash("sha256")
      .update(JSON.stringify(["browser", scope.tenant, scope.session]))
      .digest("hex");
    await host.ledger.transaction(key, async (_, row) => {
      expect(row?.purged).toBeTruthy();
      expect(row?.snapshot).toBeUndefined();
      expect(row?.receipts.some((x) => x.turn || x.result)).toBe(false);
    });
  } finally {
    await db.close();
  }
});
pg(
  "reviewed legacy browser upgrade denies stale evidence and prevents reuse after quarantine",
  async () => {
    const { api, scope, db, host, grant } = await fixture();
    try {
      await grant();
      const key = require("node:crypto")
        .createHash("sha256")
        .update(JSON.stringify(["browser", scope.tenant, scope.session]))
        .digest("hex");
      await host.ledger.transaction(key, async (_, row, save) => {
        row!.version = 3;
        delete row!.history;
        save(row!);
      });
      await expect(grant()).rejects.toThrow();
      const expected = (await api.inspect(scope)).digest;
      const p = {
        operator: "operator",
        evidence: "proof",
        reason: "legacy",
        stopped: true as const,
      };
      await expect(
        api.upgradeHistory(scope, "stale", p, "adopt"),
      ).rejects.toThrow();
      await api.upgradeHistory(scope, expected, p, "quarantine");
      await expect(grant()).rejects.toThrow();
      await expect(
        api.upgradeHistory(scope, expected, p, "adopt"),
      ).rejects.toThrow();
    } finally {
      await db.close();
    }
  },
);

for (const kind of ["interrupt", "pause", "end", "close"] as const)
  pg("preempt delayed turn with " + kind, async () => {
    const { connect, api, grant, state, db, scope, say, messages } =
      await fixture(true);
    try {
      const c = await connect();
      const ctrl = api.open(
        await grant("control", { actor: "operator" }),
        "same",
        {
          send(data) {
            messages.push(data);
          },
          close() {},
        },
        "control",
      );
      await ctrl.ready;
      const work = say(c).catch(() => {});
      for (let i = 0; !state.signal && i < 300; i++) await Bun.sleep(10);
      expect(state.signal).toBeDefined();
      const events = () =>
        messages
          .filter((x) => typeof x === "string")
          .map((x) => JSON.parse(x as string));
      const current = events()
        .filter((x) => x.type === "voice_state" && x.turnId)
        .at(-1);
      expect(current.turnId).toBeTruthy();
      const cmd = (kind === "end" || kind === "pause" ? ctrl : c).receive({
        ...current,
        type: kind,
        requestId: "command",
      });
      for (let i = 0; !state.signal!.aborted && i < 150; i++)
        await Bun.sleep(10);
      expect(state.signal!.aborted).toBe(true);
      state.gate.resolve();
      await Promise.allSettled([work, cmd, c.close()]);
      expect(JSON.stringify(messages)).not.toContain("protected answer");
      expect(state.turns).toBe(1);
      const report = await api.inspect(scope);
      expect(report.held).toBe(true);
      expect(report.unresolved).toHaveLength(1);
      await expect(grant()).rejects.toThrow();
      if (kind !== "close") {
        expect(
          events().filter((x) => x.type === "voice_stop_ack"),
        ).toHaveLength(1);
        expect(report.interruption?.turnId).toBe(current.turnId);
        const outcomes = [
          { ...report.unresolved[0]!, noEffect: true, evidence: "verified" },
        ];
        await expect(
          api.recover(scope, report.digest, proof, outcomes),
        ).rejects.toThrow();
        state.reconciled = true;
        await api.recover(scope, report.digest, proof, outcomes);
        await expect(grant()).rejects.toThrow();
        if (kind === "end")
          await expect(grant("speaker", {}, "command")).rejects.toThrow();
        else {
          const next = api.open(await grant("speaker", {}, "command"), "same", {
            send() {},
            close() {},
          });
          await next.ready;
          await next.close();
        }
      }
    } finally {
      state.gate.resolve();
      await db.close();
    }
  });
pg("stale monitor cannot end a different connection", async () => {
  const { api, db, scope, connect, grant, state } = await fixture();
  try {
    const c = await connect();
    const control = api.open(
      await grant("control", { actor: "operator" }),
      "same",
      { send() {}, close() {} },
      "control",
    );
    await control.ready;
    await control.receive({
      type: "end",
      sessionId: "same",
      connectionId: "stale",
      turnId: null,
      requestId: "stale",
    });
    expect(state.controls).toBe(0);
    expect((await api.inspect(scope)).active).toBeDefined();
    await c.close();
  } finally {
    await db.close();
  }
});

for (const scenario of ["raw", "replay", "gap", "unverified", "overlap", "mix"])
  pg("managed capture " + scenario, async () => {
    const { connect, state, db, admit } = await fixture();
    try {
      const c = await connect();
      const pcm = (v: number) =>
        new Uint8Array(new Int16Array(160).fill(v).buffer);
      if (scenario === "raw") await c.receive(pcm(42));
      else {
        const a = await admit(
          c,
          null,
          scenario === "unverified" ? "bad" : "verified",
        );
        if (scenario === "unverified") expect(a).toBe("");
        if (scenario === "gap") await c.receive(encodeFrame(a, 2, pcm(42)));
        if (scenario === "replay") {
          await c.receive(encodeFrame(a, 1, pcm(42)));
          await c.receive(encodeFrame(a, 1, pcm(42)));
        }
        if (scenario === "overlap" || scenario === "mix") {
          state.overlap = scenario === "mix";
          const b = await admit(c, a);
          if (state.overlap) {
            await c.receive(encodeFrame(a, 1, pcm(1200)));
            expect(state.frames).toBe(0);
            await c.receive(encodeFrame(b, 1, pcm(-1200)));
            expect(state.firstSample).toBe(0);
          } else expect(b).toBe("");
        }
      }
      expect(state.frames).toBe(["mix", "replay"].includes(scenario) ? 1 : 0);
      await c.close();
    } finally {
      await db.close();
    }
  });
