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
import {
  managedVoiceRouting,
  postgresVoiceRouteStore,
  voiceRoutingDDL,
} from "../src/spend";
import { createCachedTTS, createVoiceProviderRouter } from "../src/index";
test("fixture routes require explicit opt-in", () => {
  expect(() => createCachedTTS({} as any, {} as any)).toThrow();
  expect(() => createVoiceProviderRouter({} as any)).toThrow();
});
async function harness() {
  const { db, g, api, verify } = await setup();
  verify();
  await db.unsafe(voiceRoutingDDL);
  const t = {
    tenant: g.tenant,
    actor: g.actor,
    session: g.session,
    account: g.account,
    revision: g.revision,
    approval: "a",
    operation: "o",
    timeoutMs: 3000,
    expiresAt: g.deadline,
    model: "m",
    settings: {},
  };
  const plan = {
    text: "hello",
    voice: "v",
    grant: g,
    format: {
      container: "raw" as const,
      encoding: "mulaw" as const,
      sampleRateHz: 8000,
      channels: 1 as const,
    },
  };
  let calls = 0,
    live = true,
    fail = false,
    slow = false;
  const host = {
    providers: api,
    store: postgresVoiceRouteStore(db),
    live: () => live,
    authorize: async () => true,
    review: async () => true,
    verify: async (r: any, digest: string) => ({
      complete: true as const,
      digest,
      binding: r.binding,
      evidence: "ok",
    }),
    codec: {
      async seal(_: string, v: string) {
        if (fail) throw Error("storage");
        return "protected" + v;
      },
      async open(_: string, v: string) {
        return v.slice(9);
      },
    },
  };
  const service = managedVoiceRouting(host);
  const make = () =>
    voiceProviderAdapter(
      "neets",
      () => ({
        kind: "tts" as const,
        open: () => {
          let audio: any;
          return {
            on: (k: string, fn: any) => {
              if (k === "audio") audio = fn;
              return () => {};
            },
            close: async () => {},
            send: async () => {
              calls++;
              if (slow) await Bun.sleep(1200);
              for (const x of [3, 4])
                await audio({
                  chunk: new Uint8Array([x]),
                  format: plan.format,
                });
            },
          };
        },
      }),
      config,
    );
  const out: number[] = [];
  const play = (
    ticket = t,
    p = plan,
    cb = (e: any) => {
      out.push(e.chunk[0]);
      e.chunk[0] = 99;
    },
  ) => service.render(ticket, p, make, cb, new AbortController().signal);
  return {
    db,
    host,
    play,
    service,
    t,
    plan,
    out,
    count: () => calls,
    deny: () => (live = false),
    fail: () => (fail = true),
    delay: () => (slow = true),
  };
}
const proof = {
  stopped: true as const,
  operator: "operator",
  evidence: "evidence",
  reason: "reviewed",
};
pg("one render per claim, exact playback, revocation and purge", async () => {
  const h = await harness();
  try {
    await Promise.allSettled([h.play(), h.play()]);
    expect(h.count()).toBe(1);
    h.out.length = 0;
    await h.play();
    expect(h.out).toEqual([3, 4]);
    await expect(h.play(h.t, { ...h.plan, text: "changed" })).rejects.toThrow();
    await expect(h.play(h.t, h.plan, () => h.deny())).rejects.toThrow();
    await h.service.purge(h.t);
    await expect(h.play()).rejects.toThrow();
    expect(h.count()).toBe(1);
  } finally {
    await h.db.close();
  }
});
pg(
  "cutover quarantines old IDs and a failed protected commit cannot redial",
  async () => {
    const h = await harness();
    try {
      await h.service.review(h.t, "quarantine", proof);
      await expect(h.play()).rejects.toThrow();
      expect(h.count()).toBe(0);
      h.t.operation = "fresh";
      h.t.approval = "b";
      h.fail();
      await expect(h.play()).rejects.toThrow();
      await expect(h.play()).rejects.toThrow();
      expect(h.count()).toBe(1);
      expect(h.out).toEqual([]);
    } finally {
      await h.db.close();
    }
  },
);
pg("timeout drops late audio and prevents automatic replay", async () => {
  const h = await harness();
  try {
    h.delay();
    h.t.timeoutMs = 800;
    await expect(h.play()).rejects.toThrow();
    await Bun.sleep(600);
    await expect(h.play()).rejects.toThrow();
    expect(h.count()).toBe(1);
    expect(h.out).toEqual([]);
  } finally {
    await h.db.close();
  }
});
pg(
  "shared fixed prompts require an exact binding and per-reader permission",
  async () => {
    const h = await harness();
    try {
      const t = { ...h.t, fixedPrompt: "welcome" };
      await h.play(t);
      const reader = { ...t, actor: "second", session: "another" };
      const p = {
        ...h.plan,
        grant: {
          ...h.plan.grant,
          actor: reader.actor,
          session: reader.session,
          grantId: "another",
        },
      };
      await h.play(reader, p);
      await expect(
        h.play({ ...reader, revision: "changed" }, p),
      ).rejects.toThrow();
      await expect(h.play(reader, { ...p, voice: "next" })).rejects.toThrow();
      await expect(
        h.play({ ...reader, operation: "new" }, p),
      ).rejects.toThrow();
      expect(h.count()).toBe(1);
    } finally {
      await h.db.close();
    }
  },
);
pg(
  "a model gateway without a verified callback cannot succeed or replay",
  async () => {
    const h = await harness();
    try {
      let calls = 0;
      const path = {
        grant: {
          scope: h.t.tenant,
          period: "today",
          authorizationId: "auth",
          runId: "run",
          maxMicros: 1,
          maxRequests: 1,
          expiresAt: h.t.expiresAt,
          maxOutputTokens: 12,
        },
        input: "test",
        gateway: {
          run: async () => {
            calls++;
            return "hello";
          },
        },
      };
      const send = () =>
        h.service.model(h.t, path, new AbortController().signal);
      await expect(send()).rejects.toThrow();
      await expect(send()).rejects.toThrow();
      expect(calls).toBe(1);
    } finally {
      await h.db.close();
    }
  },
);
