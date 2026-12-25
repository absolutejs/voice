import { test, expect } from "bun:test";
import { SQL } from "bun";
import { providerBudgetPostgresSchemaSql } from "@absolutejs/billing/provider-budget";
import {
  voiceProviderDDL,
  managedVoiceProviders,
  postgresVoiceProviderLedger,
  voiceProviderAdapter,
  voiceProviderConfigDigest,
  voiceProviderSocket,
  voiceProviderGrpc,
  type VoiceProviderGrant,
} from "../src/spend";
const pg = process.env.RECORD_TEST_URL ? test : test.skip;
const config = { voice: "fixture" };
const options = { sessionId: "s" };
function raw(cfg: any) {
  return {
    kind: "tts",
    open() {
      return {
        on() {},
        async close() {},
        async send(text: string) {
          const response = await cfg.fetch("https://api.neets.ai/v1/tts", {
            method: "POST",
            body: text,
          });
          return response.text();
        },
      };
    },
  };
}
async function setup(provider = "neets") {
  const db = new SQL(process.env.RECORD_TEST_URL!);
  await db.unsafe(voiceProviderDDL + ";" + providerBudgetPostgresSchemaSql());
  const tenant = crypto.randomUUID();
  await db`INSERT INTO billing_provider.policies VALUES (${tenant},'today',100,1000)`;
  const g: VoiceProviderGrant = {
    tenant,
    actor: "actor",
    session: "s",
    account: "account",
    revision: "r1",
    grantId: "first",
    provider,
    deadline: Date.now() + 60000,
    enforced: true,
    maxOperations: 100,
    configDigest: voiceProviderConfigDigest(provider, config),
    cost: {
      kind: "standalone",
      budget: tenant,
      period: "today",
      maximumMicros: 10,
    },
  };
  let allowed = true,
    final = false;
  const api = managedVoiceProviders({
    ledger: postgresVoiceProviderLedger(db),
    async authorize(t, g, op) {
      return allowed || ["settle", "inspect"].includes(op.phase);
    },
    live: () => true,
    async statement(grant, chain) {
      const r = await api.inspect(grant);
      return {
        allCharges: final as true,
        binding: r.binding,
        operations: chain,
        actualMicros: 3,
        evidence: "invoice",
        outcome: "fulfilled" as const,
        stopped: true as const,
      };
    },
    async review() {
      return true;
    },
  });
  return {
    db,
    g,
    api,
    revoke() {
      allowed = false;
    },
    verify() {
      final = true;
    },
    make() {
      return api.bind(g, () => voiceProviderAdapter(provider, raw, config));
    },
  };
}
test("reject unbound and fixture transport", () => {
  expect(() => voiceProviderAdapter("neets", raw, config).open()).toThrow();
  expect(() => voiceProviderSocket("ws://fixture.invalid")).toThrow();
});
pg(
  "one admission, no resend after revoke, independent statement required",
  async () => {
    const { api, g, db, make, revoke, verify } = await setup();
    try {
      const a = make() as any;
      const [x, y] = await Promise.allSettled([
        a.open(options),
        a.open(options),
      ]);
      expect([x, y].filter((x) => x.status === "fulfilled")).toHaveLength(1);
      const s = (x.status === "fulfilled" ? x : (y as any)).value;
      revoke();
      await expect(s.send("blocked")).rejects.toThrow();
      await s.close();
      expect((await api.inspect(g)).state).toBe("held");
      await expect(api.reconcile(g)).rejects.toThrow();
      verify();
      await api.reconcile(g);
      await api.reconcile(g);
      expect(
        (
          await db`SELECT actual FROM billing_provider.requests WHERE scope=${g.tenant}`
        )[0].actual,
      ).toEqual("3");
      await expect(a.open(options)).rejects.toThrow();
    } finally {
      await db.close();
    }
  },
);
pg(
  "active cancellation fences late output and disables redirect following",
  async () => {
    const { api, g, db, make } = await setup(),
      old = globalThis.fetch;
    try {
      const c = new AbortController();
      const called = Promise.withResolvers<void>(),
        end = Promise.withResolvers<void>();
      let sends = 0,
        aborted = false;
      globalThis.fetch = (async (u: URL, init: RequestInit) => {
        sends++;
        expect(init.redirect).toBe("error");
        init.signal!.addEventListener("abort", () => {
          aborted = true;
        });
        called.resolve();
        await end.promise;
        const r = new Response("late");
        Object.defineProperty(r, "url", { value: u.href });
        return r;
      }) as unknown as typeof fetch;
      const s = await (make() as any).open({ ...options, signal: c.signal });
      const work = s.send("hello");
      await called.promise;
      c.abort();
      end.resolve();
      await expect(work).rejects.toThrow();
      await s.close();
      expect(aborted).toBe(true);
      await expect(s.send("again")).rejects.toThrow();
      expect(sends).toBe(1);
      expect((await api.inspect(g)).sequence).toBe(2);
    } finally {
      globalThis.fetch = old;
      await db.close();
    }
  },
);
pg(
  "legacy fences, changed credentials, wrong account scope, and disabled routes",
  async () => {
    const { api, db, g, make } = await setup();
    try {
      expect(() =>
        api.bind(g, () =>
          voiceProviderAdapter("neets", raw, { voice: "other" }),
        ),
      ).toThrow();
      expect(() =>
        api.bind(g, () => voiceProviderAdapter("lmnt", raw, config)),
      ).toThrow();
      await expect(
        (make() as any).open({ sessionId: "other" }),
      ).rejects.toThrow();
      await api.quarantine(g, {
        operator: "one",
        reason: "cutover",
        evidence: "check",
        stopped: true,
      });
      await expect((make() as any).open(options)).rejects.toThrow();
      await expect(api.inspect({ ...g, account: "other" })).rejects.toThrow();
    } finally {
      await db.close();
    }
  },
);
pg("outer grant shares reservation without settling it", async () => {
  const { api, db, g, make, verify } = await setup();
  try {
    const request = {
      id: "outer",
      scope: g.tenant,
      period: "today",
      maximumMicros: 12,
      requestDigest: "outer-digest",
    };
    const store = postgresVoiceProviderLedger(db);
    await db.begin(async (t) => {
      await store.budget(t).reserve(request);
    });
    g.cost = { kind: "outer", request };
    const s = await (make() as any).open(options);
    await s.close();
    verify();
    await api.reconcile(g);
    expect(await db.begin((t) => store.budget(t).held(request))).toBe(true);
    expect(
      await db`SELECT id FROM billing_provider.requests WHERE scope=${g.tenant}`,
    ).toHaveLength(1);
  } finally {
    await db.close();
  }
});
for (const provider of ["assemblyai", "googleSpeechStream"])
  pg("deny unapproved stream origin " + provider, async () => {
    const { api, g, db } = await setup(provider);
    try {
      const adapter = api.bind(g, () =>
        voiceProviderAdapter(
          provider,
          () => ({
            kind: "stt",
            async open() {
              if (provider === "assemblyai")
                voiceProviderSocket("wss://unapproved.invalid");
              else await voiceProviderGrpc("unapproved.invalid", "/");
            },
          }),
          config,
        ),
      );
      await expect((adapter as any).open(options)).rejects.toThrow();
    } finally {
      await db.close();
    }
  });
pg("aborted socket discards frames before the transport opens", async () => {
  const old = globalThis.WebSocket;
  const { api, g, db } = await setup("assemblyai");
  let sent = 0,
    ws: EventTarget | undefined;
  try {
    globalThis.WebSocket = class extends EventTarget {
      readyState = 1;
      constructor() {
        super();
        ws = this;
      }
      send() {
        sent++;
      }
      close() {}
    } as never;
    const a = api.bind(g, () =>
      voiceProviderAdapter(
        "assemblyai",
        () => ({
          kind: "stt",
          open() {
            const s = voiceProviderSocket(
              "wss://streaming.assemblyai.com/v3/ws",
            );
            s.addEventListener("open", () => s.send("audio"));
            return {
              close() {
                s.close();
              },
            };
          },
        }),
        config,
      ),
    );
    const c = new AbortController();
    const session = await (a as any).open({ ...options, signal: c.signal });
    for (let i = 0; i < 50 && !ws; i++) await Bun.sleep(5);
    expect(ws).toBeDefined();
    c.abort();
    ws!.dispatchEvent(new Event("open"));
    await session.close();
    expect(sent).toBe(0);
  } finally {
    globalThis.WebSocket = old;
    await db.close();
  }
});
pg("pinned WebSocket runtime never follows redirects", async () => {
  let redirected = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/redirected") {
        redirected++;
        return new Response("denied", { status: 403 });
      }
      return new Response(null, {
        status: Number(path.slice(1)),
        headers: { location: "ws://127.0.0.1:" + server.port + "/redirected" },
      });
    },
  });
  try {
    for (const code of [301, 302, 303, 307, 308]) {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket("ws://127.0.0.1:" + server.port + "/" + code);
        const t = setTimeout(() => reject(Error("timeout")), 700);
        ws.addEventListener("close", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    expect(redirected).toBe(0);
  } finally {
    server.stop(true);
  }
});
