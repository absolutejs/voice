import { test, expect } from "bun:test";
import { SQL } from "bun";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import {
  managedVoiceInbound,
  postgresInboundLedger,
  inboundVoiceDDL,
  type InboundVoiceHost,
} from "../src/telephony/inbound";
import {
  createTwilioVoiceRoutes,
  createTwilioMediaStreamBridge,
} from "../src/telephony/twilio";
import { createVoiceTelephonyWebhookHandler } from "../src/core/telephonyOutcome";
const pg = process.env.RECORD_TEST_URL ? test : test.skip;
const review = {
  operator: "ops",
  stopped: true as const,
  reason: "offline inventory",
  evidence: "report",
};
test("live entry points require managed authority", () => {
  for (const f of [
    () => createTwilioVoiceRoutes({} as never),
    () => createTwilioMediaStreamBridge({} as never, {} as never),
    () => createVoiceTelephonyWebhookHandler({} as never),
  ])
    expect(f).toThrow();
});
async function fixture(
  provider: "twilio" | "plivo" | "telnyx" = "twilio",
  defer = false,
) {
  const db = new SQL(process.env.RECORD_TEST_URL!);
  await db.unsafe(inboundVoiceDDL);
  const scope = {
    provider,
    tenant: crypto.randomUUID(),
    call: "call",
    session: "session",
    account: "acct",
    destination: "+15551112222",
  };
  const key = await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  const ledger = postgresInboundLedger(db, {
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
  const state = {
    count: 0,
    ok: true,
    live: true,
    frames: 0,
    closed: 0,
    stops: 0,
    aborts: 0,
    spend: true,
    id: "event",
    jobs: [] as { ref: string }[],
  };
  const pair = generateKeyPairSync("ed25519");
  const secret =
    provider === "telnyx"
      ? pair.publicKey
          .export({ type: "spki", format: "der" })
          .subarray(-32)
          .toString("base64")
      : "secret";
  const config: InboundVoiceHost<import("bun").TransactionSQL> = {
    ...scope,
    synthetic: true,
    secret,
    answerURL: "https://test/answer",
    webhookURL: "https://test/hook",
    streamURL: "wss://test/live",
    ledger,
    async authorize() {
      return true;
    },
    async resolve() {
      return { ...scope, id: state.id };
    },
    async review() {
      return true;
    },
    async approve() {
      return { grant: crypto.randomUUID(), expires: Date.now() + 10000 };
    },
    async apply() {
      state.count++;
      return { evidence: "proof" };
    },
    async verifyResult() {
      return state.ok;
    },
    queue: defer
      ? {
          protectedJobs: { durable: true },
          async enqueue(i) {
            state.jobs.push(i.payload);
          },
        }
      : undefined,
    async verifyUpgrade() {
      return {
        ...scope,
        verified: true,
        stream: "stream",
        grant: "grant",
        issued: Date.now(),
        expires: Date.now() + 10000,
        deadline: Date.now() + 30000,
        maximumMicros: 10,
        reservation: "res",
        direction: "inbound",
      };
    },
    async verifySpend() {
      return state.spend;
    },
    live() {
      return state.live;
    },
    async open(g, s, signal) {
      signal.addEventListener("abort", () => state.aborts++);
      return {
        async close() {},
        async handleMessage() {
          state.frames++;
        },
      };
    },
    async terminate() {
      state.stops++;
    },
    async settlement(g, digest) {
      return {
        final: true,
        digest,
        reservation: g.reservation,
        evidence: "final",
        actualMicros: 5,
      };
    },
  };
  const api = managedVoiceInbound(config);
  function request(value = "ok", answer = false) {
    const url = answer ? config.answerURL : config.webhookURL;
    const params = {
      AccountSid: scope.account,
      [provider === "twilio" ? "CallSid" : "CallUUID"]: scope.call,
      Status: value,
    };
    const text = Object.keys(params)
      .sort()
      .map((k) => k + params[k])
      .join("");
    const pl = provider === "plivo";
    if (provider === "telnyx") {
      const body = JSON.stringify({
        data: {
          event_type: "call.initiated",
          id: state.id,
          payload: { call_control_id: scope.call, value },
        },
      });
      const ts = String(Math.floor(Date.now() / 1000));
      return new Request(url, {
        method: "POST",
        body,
        headers: {
          "content-type": "application/json",
          "telnyx-timestamp": ts,
          "telnyx-signature-ed25519": sign(
            null,
            Buffer.from(ts + "|" + body),
            pair.privateKey,
          ).toString("base64"),
        },
      });
    }
    const sig = createHmac(pl ? "sha256" : "sha1", secret)
      .update(pl ? url + "." + text + ".nonce" : url + text)
      .digest("base64");
    return new Request(url, {
      method: "POST",
      body: new URLSearchParams(params),
      headers: pl
        ? { "x-plivo-signature-v3": sig, "x-plivo-signature-v3-nonce": "nonce" }
        : { "x-twilio-signature": sig },
    });
  }
  function socket() {
    return api.stream(
      {
        send() {},
        close() {
          state.closed++;
        },
      },
      new Headers({
        "x-twilio-signature": createHmac("sha1", secret)
          .update(config.streamURL)
          .digest("base64"),
      }),
    );
  }
  return { api, config, request, state, db, socket, scope };
}
for (const provider of ["twilio", "telnyx", "plivo"] as const)
  pg(
    provider + " authenticates, fences migration and serializes retries",
    async () => {
      const { api, db, request, state } = await fixture(provider);
      try {
        await expect(api.receive(request())).rejects.toThrow();
        await api.adopt(["old"], review);
        await expect(api.adopt([], review)).rejects.toThrow();
        state.id = "old";
        await expect(api.receive(request())).rejects.toThrow();
        state.id = "new";
        const bad = request();
        bad.headers.delete(
          provider === "twilio"
            ? "x-twilio-signature"
            : provider === "plivo"
              ? "x-plivo-signature-v3"
              : "telnyx-signature-ed25519",
        );
        await expect(api.receive(bad)).rejects.toThrow();
        await expect(api.receive(request("x".repeat(70000)))).rejects.toThrow();
        await Promise.allSettled([
          api.receive(request()),
          api.receive(request()),
        ]);
        const r = await api.receive(request());
        expect(await api.lookup(r.ref)).toEqual({
          status: "confirmed",
          evidence: "proof",
        });
        await expect(api.receive(request("changed"))).rejects.toThrow();
        expect(state.count).toBe(1);
      } finally {
        await db.close();
      }
    },
  );
pg(
  "deferred effects remain fenced through lost confirmation and review",
  async () => {
    const { api, db, request, state, scope } = await fixture("twilio", true);
    try {
      await api.adopt([], review);
      const { ref } = await api.receive(request());
      expect(state.jobs).toEqual([{ ref }]);
      const ctx = {
        operation: {
          tenant: scope.tenant,
          kind: "voiceInbound",
          businessKey: ref,
        },
        signal: new AbortController().signal,
      };
      state.ok = false;
      await expect(api.worker({ ref }, ctx)).rejects.toThrow();
      state.ok = true;
      await expect(api.worker({ ref }, ctx)).rejects.toThrow();
      expect(await api.lookup(ref)).toEqual({ status: "unknown" });
      await api.resolve(ref, { evidence: "verified" }, review);
      await api.worker({ ref }, ctx);
      expect(state.count).toBe(1);
    } finally {
      await db.close();
    }
  },
);
for (const mode of ["duplicate", "wrong", "revoked", "spend", "malformed"])
  pg("stream fences " + mode, async () => {
    const { api, db, state, socket } = await fixture();
    try {
      await api.adopt([], review);
      const start = {
        event: "start",
        streamSid: "stream",
        sequenceNumber: "1",
        start: {
          accountSid: "acct",
          streamSid: "stream",
          callSid: "call",
          mediaFormat: {
            encoding: "audio/x-mulaw",
            sampleRate: 8000,
            channels: 1,
          },
        },
      };
      const s = socket();
      state.spend = mode !== "spend";
      await s.handleMessage(start);
      if (!state.spend) {
        expect(state.frames).toBe(0);
        expect(state.closed).toBe(1);
        return;
      }
      await socket().handleMessage(start);
      expect(state.frames).toBe(1);
      const media = {
        event: "media",
        streamSid: "stream",
        sequenceNumber: "2",
        media: { track: "inbound", payload: "AA==", timestamp: "0" },
      };
      await s.handleMessage(media);
      state.live = mode !== "revoked";
      await s.handleMessage(
        mode === "duplicate"
          ? media
          : mode === "malformed"
            ? "{"
            : {
                ...media,
                media: { ...media.media, timestamp: "20" },
                streamSid: mode === "wrong" ? "other" : "stream",
                sequenceNumber: "3",
              },
      );
      expect(state.frames).toBe(2);
      expect(state.aborts).toBe(1);
      expect(await api.supervise()).toEqual([]);
      expect(state.stops).toBe(1);
    } finally {
      await db.close();
    }
  });
pg(
  "managed route preserves socket identity and stops on disconnect",
  async () => {
    const { api, db, state } = await fixture();
    await api.adopt([], review);
    const app = createTwilioVoiceRoutes({ inbound: api });
    app.listen({ hostname: "127.0.0.1", port: 0 });
    try {
      const ws = new WebSocket("ws://127.0.0.1:" + app.server?.port + "/live", {
        headers: {
          "x-twilio-signature": createHmac("sha1", "secret")
            .update("wss://test/live")
            .digest("base64"),
        },
      });
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(Error("upgrade failed"));
      });
      ws.send(
        JSON.stringify({
          event: "start",
          sequenceNumber: "1",
          streamSid: "stream",
          start: {
            accountSid: "acct",
            streamSid: "stream",
            callSid: "call",
            mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000 },
          },
        }),
      );
      ws.send(
        JSON.stringify({
          event: "media",
          sequenceNumber: "2",
          streamSid: "stream",
          media: { track: "inbound", timestamp: "0", payload: "AQ==" },
        }),
      );
      for (let i = 0; i < 100 && state.frames < 2; i++) await Bun.sleep(10);
      ws.close();
      for (let i = 0; i < 100 && !state.stops; i++) await Bun.sleep(10);
      expect(state.frames).toBe(2);
      expect(state.stops).toBe(1);
    } finally {
      await app.stop(true);
      await db.close();
    }
  },
);
for (const p of ["plivo", "telnyx"] as const)
  pg(p + " admits bound media and closes on a changed stream", async () => {
    const { api, db, state, socket } = await fixture(p);
    try {
      await api.adopt([], review);
      const s = socket(),
        tel = p === "telnyx";
      await s.handleMessage(
        tel
          ? {
              event: "start",
              sequence_number: "1",
              stream_id: "stream",
              start: {
                call_control_id: "call",
                to: "+15551112222",
                media_format: {
                  encoding: "PCMU",
                  sample_rate: 8000,
                  channels: 1,
                },
              },
            }
          : {
              event: "start",
              sequenceNumber: 1,
              start: {
                callId: "call",
                streamId: "stream",
                mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000 },
              },
            },
      );
      for (const i of [2, 3]) {
        const stream = i === 2 ? "stream" : "other";
        await s.handleMessage({
          event: "media",
          ...(tel
            ? { sequence_number: String(i), stream_id: stream }
            : { sequenceNumber: i, streamId: stream }),
          media: {
            track: "inbound",
            timestamp: String(Date.now() + i),
            payload: "AQ==",
          },
        });
      }
      expect(state.frames).toBe(2);
      expect(state.aborts).toBe(1);
      await api.supervise();
    } finally {
      await db.close();
    }
  });
import { providerBudgetPostgresSchemaSql } from "@absolutejs/billing/provider-budget";
import {
  inboundPostgresBudget,
  type CarrierOperations,
} from "../src/telephony/carrierOps";
test("raw host callbacks cannot enable a live account", () => {
  expect(() =>
    managedVoiceInbound({
      provider: "twilio",
      verifyUpgrade: async () => ({}),
    } as never),
  ).toThrow();
});
async function managed(p: "twilio" | "telnyx" | "plivo") {
  const { db, scope, state, config, request } = await fixture(p);
  scope.call =
    p === "twilio"
      ? "CA" + "1".repeat(32)
      : p === "plivo"
        ? crypto.randomUUID()
        : "v2:123456789";
  const { tenant, account, call, destination } = scope,
    from = "+15551117777",
    leg = "leg";
  await db.unsafe(providerBudgetPostgresSchemaSql());
  await db`INSERT INTO billing_provider.policies VALUES (${tenant},'today',1,100)`;
  const v = {
    grant: "",
    final: false,
    approved: true,
    fee: 10,
    valid: true,
    stops: 0,
    lost: false,
    opened: 0,
    alerts: 0,
    wrong: false,
  };
  const budget = async () =>
    db`SELECT status,actual,maximum FROM billing_provider.requests WHERE scope=${tenant}`;
  const operations: CarrierOperations<import("bun").TransactionSQL> = {
    credential: "example",
    budget: (tx) => inboundPostgresBudget(tx),
    async current() {
      return v.valid;
    },
    async contract() {
      return {
        wholeCallUSD: true,
        carrierEnforced: true,
        direction: "inbound",
        version: "one",
        leg,
        from,
        started: Date.now() - 1000,
        verifiedAt: Date.now(),
        expires: Date.now() + (v.approved ? 90000 : -1),
        maximumMicros: 100,
        maximumSeconds: 60,
        budget: tenant,
        period: "today",
      };
    },
    async alert() {
      v.alerts++;
    },
    async statement({ grant }) {
      if (v.final)
        return {
          tenant,
          account,
          provider: p,
          call,
          from,
          destination,
          leg,
          version: "one",
          reservation: grant.reservation,
          actualMicros: v.fee,
          carrierMicros: 5,
          seconds: 5,
          currency: "USD",
          verifiedAt: Date.now(),
          evidence: "invoice",
          allCharges: true,
          final: true,
        };
    },
  };
  const make = () =>
    managedVoiceInbound({
      ...config,
      operations,
      synthetic: true,
      transport: (async (url: string, init: RequestInit) => {
        if (init.method !== "GET") {
          v.stops++;
          if (v.lost) throw Error("lost");
          return new Response(null, { status: 204 });
        }
        const key = v.wrong ? "other" : call;
        return Response.json(
          p === "twilio"
            ? {
                account_sid: account,
                sid: key,
                direction: "inbound",
                from,
                to: destination,
                status: v.final ? "completed" : "in-progress",
                price_unit: "USD",
                duration: "5",
                price: "-0.000005",
              }
            : p === "plivo"
              ? {
                  call_uuid: key,
                  ...(v.final
                    ? {
                        call_direction: "inbound",
                        from_number: from.slice(1),
                        to_number: destination.slice(1),
                        call_duration: 5,
                        hangup_cause_name: "normal",
                        total_amount: "0.000005",
                      }
                    : {
                        direction: "inbound",
                        from: from.slice(1),
                        to: destination.slice(1),
                        call_status: "in-progress",
                      }),
                }
              : {
                  data: {
                    call_leg_id: leg,
                    call_control_id: key,
                    is_alive: !v.final,
                    call_duration: 5,
                  },
                },
        );
      }) as unknown as typeof fetch,
      async apply(e, d, s, ticket) {
        expect((await budget())[0].status).toBe("reserved");
        v.opened++;
        v.grant = ticket!.grant;
        return { xml: "<Response/>", evidence: "accepted" };
      },
    });
  const api = make();
  await api.adopt(["old"], review);
  const answer = () => api.receive(request("ok", true), "answer");
  const start = async (token = v.grant) => {
    const s = api.stream(
      { close() {}, send() {} },
      new Headers({
        "x-telnyx-streaming-auth-token": token,
        "x-twilio-signature": createHmac("sha1", "secret")
          .update("wss://test/live")
          .digest("base64"),
      }),
    );
    const format = { encoding: "audio/x-mulaw", sampleRate: 8000 };
    await s.handleMessage({
      event: "start",
      ...(p === "twilio"
        ? {
            sequenceNumber: 1,
            streamSid: "stream",
            start: {
              accountSid: account,
              callSid: call,
              streamSid: "stream",
              mediaFormat: format,
              customParameters: { voiceGrant: token },
            },
          }
        : p === "plivo"
          ? {
              sequenceNumber: 1,
              extra_headers: "voiceGrant=" + token,
              start: { callId: call, streamId: "stream", mediaFormat: format },
            }
          : {
              sequence_number: 1,
              stream_id: "stream",
              start: {
                call_control_id: call,
                media_format: { encoding: "PCMU", sample_rate: 8000 },
                custom_parameters: { voiceGrant: token },
              },
            }),
    });
    return s;
  };
  return { api, config, scope, db, v, answer, start, budget, make, state };
}
for (const p of ["twilio", "telnyx", "plivo"] as const)
  pg(
    p +
      " reserves before answer, binds a single admission and settles from two sources",
    async () => {
      const { db, v, answer, start, budget, make, state } = await managed(p);
      try {
        v.approved = false;
        await expect(answer()).rejects.toThrow();
        expect((await budget()).length).toBe(0);
        v.approved = true;
        await answer();
        await answer();
        expect(v.opened).toBe(1);
        await start("wrong");
        v.wrong = true;
        await start();
        expect(state.frames).toBe(0);
        v.wrong = false;
        await start();
        await start();
        expect(state.frames).toBe(1);
        await expect(answer()).rejects.toThrow();
        const restart = make(),
          key = (await restart.inventory()).streams[0]!.key;
        v.valid = false;
        await restart.supervise();
        expect(v.stops).toBe(1);
        expect((await budget())[0].status).toBe("reserved");
        v.final = true;
        v.wrong = true;
        await expect(restart.reconcile(key)).rejects.toThrow();
        v.wrong = false;
        await Promise.all([restart.reconcile(key), restart.reconcile(key)]);
        expect(Number((await budget())[0].actual)).toBe(10);
      } finally {
        await db.close();
      }
    },
  );
pg(
  "lost hangup stays fenced across workers until exact reviewed retry",
  async () => {
    const { db, v, answer, api, make, budget } = await managed("twilio");
    try {
      await answer();
      const key = (await api.inventory()).streams[0]!.key;
      v.lost = true;
      await expect(api.stop(key)).rejects.toThrow();
      await make().supervise();
      expect(v.stops).toBe(1);
      v.lost = false;
      v.wrong = true;
      await expect(api.retryTermination(key, 1, review)).rejects.toThrow();
      v.wrong = false;
      await Promise.allSettled([
        api.retryTermination(key, 1, review),
        make().retryTermination(key, 1, review),
      ]);
      expect(v.stops).toBe(2);
      await expect(api.retryTermination(key, 2, review)).rejects.toThrow();
      v.fee = 120;
      v.final = true;
      await api.reconcile(key);
      expect(Number((await budget())[0].actual)).toBe(120);
      expect(v.alerts).toBeGreaterThan(0);
    } finally {
      await db.close();
    }
  },
);
pg(
  "reviewed 0.6 activation preserves legacy fences and blocks open streams",
  async () => {
    const { api, config, db, answer, state, scope } = await managed("twilio");
    try {
      const change = async (open: boolean) =>
        config.ledger.transaction(scope.tenant, async (tx, s, save) => {
          delete s!.activation;
          s!.streams = open
            ? [
                {
                  binding: {} as never,
                  digest: "prior",
                  stage: "live",
                  heartbeat: 0,
                },
              ]
            : [];
          save(s!);
        });
      await change(true);
      const old = await api.cutoverInventory();
      expect(old.open).toEqual(["prior"]);
      await expect(api.activate(old.digest, review)).rejects.toThrow();
      await change(false);
      await expect(api.activate(old.digest, review)).rejects.toThrow();
      await expect(answer()).rejects.toThrow();
      await api.activate((await api.cutoverInventory()).digest, review);
      state.id = "old";
      await expect(answer()).rejects.toThrow();
      state.id = "new";
      await answer();
      expect((await api.inventory()).streams[0]?.grant.grant).toBe("redacted");
    } finally {
      await db.close();
    }
  },
);
pg("reservation change fences a waiting stream before admission", async () => {
  const { api, scope, db, answer, start, state } = await managed("plivo");
  try {
    await answer();
    await db`UPDATE billing_provider.requests SET status='unknown' WHERE scope=${scope.tenant}`;
    await start();
    expect(state.frames).toBe(0);
    await api.supervisionWorker(
      { tenant: scope.tenant, provider: "plivo", account: scope.account },
      {
        signal: new AbortController().signal,
        operation: { tenant: scope.tenant, kind: "voiceSupervision" },
      },
    );
    expect((await api.inventory()).streams[0]?.stage).toBe("stopping");
  } finally {
    await db.close();
  }
});
