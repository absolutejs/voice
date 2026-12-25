import { expect, test } from "bun:test";
import { SQL } from "bun";
import { providerBudgetPostgresSchemaSql } from "@absolutejs/billing/provider-budget";
import {
  campaignLedgerDDL,
  managedVoiceCampaigns,
  postgresCampaignLedger,
  voiceCarrierGateway,
  type CampaignCall,
  type CampaignHost,
} from "../src/core/managedCampaigns";
import { createVoiceCampaign } from "../src/core/campaign";
import { createVoiceTwilioCampaignDialer } from "../src/core/campaignDialers";
const pg = process.env.RECORD_TEST_URL ? test : test.skip;
const proof = { operator: "reviewer", reason: "verified", evidence: "audit" };
const inventory = {
  writersStopped: true as const,
  digest: "a".repeat(64),
  keys: ["old"],
};
test("legacy entry points require explicit offline fixtures", async () => {
  expect(() => createVoiceCampaign({} as never)).toThrow();
  await expect(
    createVoiceTwilioCampaignDialer({
      fetch: async () => Response.json({}),
    } as never)({} as never),
  ).rejects.toThrow();
});
async function fixture(carrier: "twilio" | "telnyx" | "plivo" = "twilio") {
  const db = new SQL(process.env.RECORD_TEST_URL!);
  const tenant = crypto.randomUUID(),
    account = carrier === "twilio" ? "AC" + "1".repeat(32) : "account";
  const c: CampaignCall = {
    tenant,
    account,
    actor: "reviewer",
    campaign: "batch",
    grant: "grant",
    key: "one",
    recipient: "recipient",
    purpose: "approved",
    consentRevision: "v1",
    from: "+12025550111",
    to: "+12025550112",
    zone: "UTC",
    startHour: 0,
    endHour: 24,
    expires: Date.now() + 60000,
    terms: "price-v1",
    route: carrier,
    maximumMicros: 100,
    maximumSeconds: 20,
    period: "day",
    budget: tenant,
    instructions:
      carrier === "telnyx" ? "123" : "https://example.invalid/approved",
  };
  await db.unsafe(campaignLedgerDDL + providerBudgetPostgresSchemaSql());
  await db`INSERT INTO billing_provider.policies VALUES (${tenant},'day',10,200)`;
  const key = await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  const alg = (context: string, iv: Uint8Array<ArrayBuffer>) => ({
    name: "AES-GCM",
    iv,
    additionalData: new TextEncoder().encode(context),
  });
  const state = {
    allowed: true,
    lose: false,
    missing: false,
    failCommit: false,
    lie: false,
    final: true,
    calls: 0,
    stops: 0,
    auth: true,
    rev: "v1",
    approved: true,
  };
  const ledger = postgresCampaignLedger(db, {
    async seal(ctx, text) {
      if (state.failCommit && text.includes('"stage":"accepted"'))
        throw Error("disconnected");
      const iv = crypto.getRandomValues(new Uint8Array(12));
      return Buffer.concat([
        iv,
        Buffer.from(
          await crypto.subtle.encrypt(
            alg(ctx, iv),
            key,
            new TextEncoder().encode(text),
          ),
        ),
      ]).toString("base64");
    },
    async open(ctx, str) {
      const b = Uint8Array.from(Buffer.from(str, "base64"));
      return new TextDecoder().decode(
        await crypto.subtle.decrypt(alg(ctx, b.slice(0, 12)), key, b.slice(12)),
      );
    },
  });
  const providerId =
    carrier === "twilio"
      ? "CA" + "b".repeat(32)
      : carrier === "plivo"
        ? crypto.randomUUID()
        : "v3:abc123456789";
  const gateway = voiceCarrierGateway({
    ...c,
    carrier,
    bindingAllInCeiling: true,
    credential: "test",
    synthetic: true,
    async transport(url, init) {
      if (
        url.includes("actions/hangup") ||
        url.includes("/CA" + "b".repeat(32)) ||
        init.method === "DELETE"
      ) {
        state.stops++;
        return new Response();
      }
      state.calls++;
      expect(init.redirect).toBe("error");
      expect(String(init.body)).toContain(
        carrier === "twilio"
          ? "TimeLimit=20"
          : carrier === "plivo"
            ? '"time_limit":20'
            : '"time_limit_secs":20',
      );
      if (state.lose) throw Error("private data");
      return Response.json(
        state.missing
          ? {}
          : {
              sid: providerId,
              request_uuid: providerId,
              data: { call_control_id: providerId },
              account_sid: account,
              from: c.from,
              to: c.to,
            },
      );
    },
    async active() {
      return {
        providerId,
        account,
        state: "connected",
        callId: crypto.randomUUID(),
      };
    },
    async evidence(call, r) {
      return state.final
        ? {
            ...r,
            account,
            from: c.from,
            to: state.lie ? "other" : call.to,
            route: carrier,
            allCharges: true,
            currency: "USD",
            actualMicros: 20,
            seconds: 4,
            status: "completed",
            evidence: "lookup",
          }
        : undefined;
    },
  });
  const host: CampaignHost<import("bun").TransactionSQL> = {
    ledger,
    gateway,
    maxConcurrent: 2,
    maxStartsPerMinute: 10,
    identity: async () => ({ tenant, actor: "reviewer" }),
    authorize: async () => state.auth,
    review: async () => state.approved,
    permission: async (_, x) => ({
      recipient: x.recipient,
      purpose: x.purpose,
      to: x.to,
      allowed: true,
      unsuppressed: state.allowed as true,
      capEnforced: true,
      windowOpen: true,
      validUntil: c.expires,
      consentRevision: state.rev,
    }),
  };
  const app = managedVoiceCampaigns(host);
  await app.adopt(inventory, proof);
  const restart = () => managedVoiceCampaigns(host);
  const budget = () =>
    db`SELECT status,actual FROM billing_provider.requests WHERE scope=${tenant}`;
  return { db, c, state, app, providerId, restart, budget, host };
}
for (const carrier of ["twilio", "telnyx", "plivo"] as const)
  pg(
    carrier +
      " durable single dispatch, termination and separate verified settlement",
    async () => {
      const { db, c, state, app, restart, budget, host } =
        await fixture(carrier);
      try {
        const e = await app.enqueue(c);
        await expect(
          host.gateway.submit(c, e.digest, new AbortController().signal),
        ).rejects.toThrow();
        await Promise.all([app.dispatch(c.key), restart().dispatch(c.key)]);
        expect(state.calls).toBe(1);
        expect((await app.inspect(c.key))?.stage).toBe("accepted");
        await app.cancel(c.campaign);
        await restart().cancel(c.campaign);
        expect(state.stops).toBe(1);
        state.lie = true;
        await expect(app.reconcile(c.key)).rejects.toThrow();
        state.lie = false;
        state.final = false;
        expect((await app.reconcile(c.key)).stage).toBe("accepted");
        state.final = true;
        expect((await restart().reconcile(c.key)).stage).toBe("settled");
        expect(Number((await budget())[0].actual)).toBe(20);
        await app.dispatch(c.key);
        expect(state.calls).toBe(1);
      } finally {
        await db.close();
      }
    },
  );
for (const mode of ["lose", "failCommit", "missing"] as const)
  pg(mode + " never redials or releases spend on uncertainty", async () => {
    const { db, c, state, app, restart, budget, providerId } = await fixture();
    try {
      const { digest } = await app.enqueue(c);
      state[mode] = true;
      await expect(app.dispatch(c.key)).rejects.toThrow("unresolved");
      state[mode] = false;
      expect((await restart().dispatch(c.key)).stage).toBe("started");
      expect((await budget())[0].status).toBe("reserved");
      const decision = {
        stopped: true as const,
        digest,
        outcome: { providerId, requestDigest: digest },
      };
      state.approved = false;
      await expect(app.review(c.key, decision, proof)).rejects.toThrow();
      state.approved = true;
      await app.review(c.key, decision, proof);
      expect((await restart().reconcile(c.key)).stage).toBe("settled");
      expect(state.calls).toBe(1);
    } finally {
      await db.close();
    }
  });
pg(
  "offline fences, revocation, cancellation and payload protection",
  async () => {
    const { db, c, state, app, budget } = await fixture();
    try {
      await expect(app.adopt(inventory, proof)).rejects.toThrow();
      await expect(app.enqueue({ ...c, key: "old" })).rejects.toThrow();
      await app.enqueue(c);
      await expect(app.enqueue({ ...c, to: "+12025550113" })).rejects.toThrow();
      await expect(app.enqueue({ ...c, key: "other" })).rejects.toThrow();
      state.allowed = false;
      await expect(app.dispatch(c.key)).rejects.toThrow();
      state.allowed = true;
      state.rev = "v2";
      await expect(app.dispatch(c.key)).rejects.toThrow();
      await app.cancel(c.campaign);
      expect((await app.dispatch(c.key)).stage).toBe("canceled");
      expect(state.calls).toBe(0);
      expect((await budget()).length).toBe(0);
      state.auth = false;
      await expect(app.inspect(c.key)).rejects.toThrow();
      expect(
        JSON.stringify(await db`SELECT * FROM voice_campaign_ledger_v1`),
      ).not.toContain(c.to);
    } finally {
      await db.close();
    }
  },
);
pg("durable approval fence on reviewed no effect", async () => {
  const { db, c, state, app, budget } = await fixture();
  try {
    const { digest } = await app.enqueue(c);
    state.lose = true;
    await expect(app.dispatch(c.key)).rejects.toThrow();
    await app.review(
      c.key,
      { stopped: true, digest, outcome: "no-effect" },
      proof,
    );
    expect((await budget())[0].status).toBe("rejected");
    await expect(app.enqueue({ ...c, key: "new" })).rejects.toThrow();
    expect((await app.dispatch(c.key)).stage).toBe("no-effect");
    expect(state.calls).toBe(1);
  } finally {
    await db.close();
  }
});
pg(
  "cancellation signals the in-flight worker and blocks the next recipient",
  async () => {
    const { db, app, c, host, restart } = await fixture();
    try {
      const started = Promise.withResolvers<void>();
      let count = 0;
      host.gateway.submit = async (_c, digest, signal) => {
        count++;
        started.resolve();
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        return { providerId: "CA" + "b".repeat(32), requestDigest: digest };
      };
      await app.enqueue(c);
      await app.enqueue({
        ...c,
        to: "+12025550114",
        recipient: "two",
        key: "two",
        grant: "two",
      });
      const sent = app.dispatch(c.key);
      await started.promise;
      await restart().cancel(c.campaign);
      await sent;
      expect((await app.dispatch("two")).stage).toBe("canceled");
      expect(count).toBe(1);
      expect((await app.inspect(c.key))?.stop).toBe(true);
    } finally {
      await db.close();
    }
  },
);
pg(
  "revocation between reservation and dispatch holds the unconfirmed start",
  async () => {
    const { db, c, app, state, host, budget } = await fixture();
    try {
      await app.enqueue(c);
      const permission = host.permission;
      let n = 0;
      host.permission = async (...args) => {
        if (++n === 2) state.allowed = false;
        return permission(...args);
      };
      await expect(app.dispatch(c.key)).rejects.toThrow();
      expect(state.calls).toBe(0);
      expect((await budget())[0].status).toBe("reserved");
      expect((await app.dispatch(c.key)).stage).toBe("started");
    } finally {
      await db.close();
    }
  },
);
pg("a closed local window or exhausted budget cannot start calls", async () => {
  const { db, c, app, state, budget } = await fixture();
  try {
    const h = (new Date().getUTCHours() + 3) % 24;
    await expect(
      app.enqueue({ ...c, startHour: h, endHour: h + 1 }),
    ).rejects.toThrow();
    await app.enqueue({ ...c, maximumMicros: 201 });
    await expect(app.dispatch(c.key)).rejects.toThrow();
    expect((await budget()).length).toBe(0);
    expect(state.calls).toBe(0);
  } finally {
    await db.close();
  }
});
