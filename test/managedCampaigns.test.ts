import { expect, test } from "bun:test";
import { SQL } from "bun";
import { providerBudgetPostgresSchemaSql } from "@absolutejs/billing/provider-budget";
import {
  campaignLedgerDDL,
  managedVoiceCampaigns,
  postgresCampaignLedger,
  voiceCarrierGateway,
  syntheticCampaignGateway,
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
  const gateway = syntheticCampaignGateway({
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
    operations: { overdueMs: 1000, alert: async () => {} },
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
  const enroll = async (call: CampaignCall) => {
    const { to, recipient, purpose, expires, zone, startHour, endHour } = call;
    await app.change(
      await app.policyRevision(),
      {
        kind: "consent",
        to,
        recipient,
        purpose,
        expires,
        zone,
        startHour,
        endHour,
        version: call.consentRevision,
        allowed: true,
      },
      proof,
    );
    await app.change(
      await app.policyRevision(),
      { kind: "dnc", to, blocked: false, expires },
      proof,
    );
    await app.change(
      await app.policyRevision(),
      { kind: "grant", call },
      proof,
    );
  };
  const terms = {
    kind: "terms" as const,
    version: c.terms,
    account,
    route: carrier,
    from: c.from,
    instructions: c.instructions,
    budget: c.budget,
    period: c.period,
    maximumSeconds: c.maximumSeconds,
    maximumMicros: c.maximumMicros,
    expires: c.expires,
    bindingAllInUSD: true as const,
  };
  await app.change(0, terms, proof);
  await enroll(c);
  const restart = () => managedVoiceCampaigns(host);
  const budget = () =>
    db`SELECT status,actual FROM billing_provider.requests WHERE scope=${tenant}`;
  return {
    db,
    c,
    state,
    app,
    providerId,
    restart,
    budget,
    host,
    enroll,
    terms,
  };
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
    const { db, app, c, host, restart, enroll } = await fixture();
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
      const second = {
        ...c,
        to: "+12025550114",
        recipient: "two",
        key: "two",
        grant: "two",
      };
      await enroll(second);
      await app.enqueue(second);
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
    await db`UPDATE billing_provider.policies SET max_micros=50 WHERE scope=${c.tenant}`;
    await app.enqueue(c);
    await expect(app.dispatch(c.key)).rejects.toThrow();
    expect((await budget()).length).toBe(0);
    expect(state.calls).toBe(0);
  } finally {
    await db.close();
  }
});
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
for (const carrier of ["twilio", "telnyx", "plivo"] as const)
  pg(carrier + " signed callbacks and independent final evidence", async () => {
    const { host, c, providerId, db, budget } = await fixture(carrier);
    try {
      const webhookURL = "https://voice.example.invalid/hooks/" + carrier;
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const callId = carrier === "twilio" ? providerId : crypto.randomUUID();
      let posts = 0,
        reads = 0,
        lie = true;
      host.gateway = voiceCarrierGateway({
        ...c,
        carrier,
        credential: "test",
        bindingAllInCeiling: true,
        webhookURL,
        synthetic: true,
        publicKey: publicKey
          .export({ format: "der", type: "spki" })
          .subarray(-32)
          .toString("base64"),
        plivoMapping: async () => callId,
        statement: async (_, r) => ({
          ...r,
          tenant: c.tenant,
          terms: c.terms,
          route: carrier,
          account: c.account,
          from: c.from,
          to: c.to,
          currency: "USD",
          allCharges: true,
          callId,
          status: "completed",
          actualMicros: 35,
          carrierMicros: 25,
          verifiedAt: Date.now(),
          evidence: "all charges",
          seconds: 4,
          hangupCause: "End Of XML Instructions",
        }),
        async transport(url, init) {
          expect(init.redirect).toBe("error");
          if (init.method === "GET") {
            reads++;
            const seconds = lie ? 5 : 4;
            return Response.json({
              sid: providerId,
              account_sid: c.account,
              from: c.from,
              to: c.to,
              direction: "outbound-api",
              status: "completed",
              duration: String(seconds),
              price: "-0.000025",
              price_unit: "USD",
              call_uuid: callId,
              call_direction: "outbound",
              from_number: c.from.slice(1),
              to_number: c.to.slice(1),
              call_duration: seconds,
              total_amount: "0.000025",
              hangup_cause_name: "End Of XML Instructions",
              data: {
                call_control_id: providerId,
                call_leg_id: callId,
                is_alive: false,
                call_duration: seconds,
              },
            });
          }
          posts++;
          expect(decodeURIComponent(String(init.body))).toContain(webhookURL);
          return Response.json({
            sid: providerId,
            from: c.from,
            to: c.to,
            account_sid: c.account,
            request_uuid: providerId,
            data: { call_control_id: providerId },
          });
        },
      });
      const app = managedVoiceCampaigns(host);
      await app.enqueue(c);
      await app.dispatch(c.key);
      function hook(tamper = false, conflict = false) {
        const nonce = "nonce123",
          stamp = String(Math.floor(Date.now() / 1000));
        const twilio = carrier === "twilio";
        const form = new URLSearchParams(
          twilio
            ? {
                AccountSid: c.account,
                CallSid: providerId,
                SequenceNumber: "1",
                CallStatus: conflict ? "busy" : "completed",
              }
            : {
                RequestUUID: providerId,
                CallUUID: callId,
                CallStatus: conflict ? "busy" : "completed",
              },
        );
        const params = [...form.keys()]
          .sort()
          .map((k) => k + form.get(k))
          .join("");
        const headers = new Headers({
          "content-type": "application/x-www-form-urlencoded",
        });
        let body = form.toString();
        if (carrier === "telnyx") {
          headers.set("content-type", "application/json");
          body = JSON.stringify({
            data: {
              id: "evt",
              event_type: conflict ? "call.initiated" : "call.hangup",
              payload: { call_control_id: providerId },
            },
          });
          headers.set("telnyx-timestamp", stamp);
          headers.set(
            "telnyx-signature-ed25519",
            sign(null, Buffer.from(stamp + "|" + body), privateKey).toString(
              "base64",
            ),
          );
        } else if (twilio)
          headers.set(
            "x-twilio-signature",
            createHmac("sha1", "test")
              .update(webhookURL + params)
              .digest("base64"),
          );
        else {
          headers.set("x-plivo-signature-v3-nonce", nonce);
          headers.set(
            "x-plivo-signature-v3",
            createHmac("sha256", "test")
              .update(webhookURL + "." + params + "." + nonce)
              .digest("base64"),
          );
        }
        return new Request(webhookURL, {
          method: "POST",
          headers,
          body: body + (tamper ? "x" : ""),
        });
      }
      await expect(app.ingest(hook(true))).rejects.toThrow();
      expect((await app.ingest(hook())).duplicate).toBe(false);
      expect((await managedVoiceCampaigns(host).ingest(hook())).duplicate).toBe(
        true,
      );
      await expect(app.ingest(hook(false, true))).rejects.toThrow();
      expect((await budget())[0].status).toBe("reserved");
      await expect(app.reconcile(c.key)).rejects.toThrow();
      lie = false;
      const task = app.scheduleTask(c.tenant, "jobs");
      const slot = {
        tenant: c.tenant,
        id: "jobs",
        configuration: "v1",
        generation: 1,
        key: "work",
        due: Date.now(),
        expires: c.expires,
      };
      const dispatch = {
        ...slot,
        input: await task.prepare(slot),
        signal: new AbortController().signal,
        authorize: async () => {},
      };
      expect(await task.lookup(dispatch)).toBe("unknown");
      await task.execute(dispatch);
      expect(await task.lookup(dispatch)).toBe("complete");
      expect((await app.inspect(c.key))?.stage).toBe("settled");
      expect(Number((await budget())[0].actual)).toBe(35);
      expect(posts).toBe(1);
      expect(reads).toBe(2);
    } finally {
      await db.close();
    }
  });
pg(
  "withdrawal stops only affected active calls, blocks stale grants and survives restart",
  async () => {
    const { app, c, state, enroll, restart, db, host } = await fixture();
    try {
      const second = {
        ...c,
        recipient: "second",
        key: "two",
        grant: "two",
        to: "+12025550199",
      };
      await enroll(second);
      await app.enqueue(c);
      await app.enqueue(second);
      await app.dispatch(c.key);
      const rev = await app.policyRevision();
      const block = {
        kind: "dnc" as const,
        to: c.to,
        blocked: true,
        expires: c.expires,
      };
      await app.change(rev, block, proof);
      expect(state.stops).toBe(1);
      expect((await restart().inspect("two"))?.stage).toBe("queued");
      await expect(
        app.change(rev, { ...block, blocked: false }, proof),
      ).rejects.toThrow();
      await expect(
        app.change(
          rev + 1,
          { kind: "grant", call: { ...c, grant: "next", key: "next" } },
          proof,
        ),
      ).rejects.toThrow();
      const incidents: string[] = [];
      host.operations.alert = async (i) => {
        incidents.push(i.reason);
      };
      state.final = false;
      await restart().sweep(c.tenant);
      expect(incidents).toEqual(["termination"]);
      state.final = true;
      await restart().sweep(c.tenant);
      expect((await app.inspect(c.key))?.stage).toBe("settled");
      expect(state.stops).toBe(1);
      expect(state.calls).toBe(1);
    } finally {
      await db.close();
    }
  },
);
pg(
  "revision conflicts, immutable pricing, expired approval and permanent cancellation",
  async () => {
    const { db, c, app, terms, restart, state } = await fixture();
    try {
      await app.enqueue(c);
      const rev = await app.policyRevision();
      await expect(
        app.change(rev, { ...terms, maximumMicros: 80 }, proof),
      ).rejects.toThrow();
      await expect(
        app.change(rev, { ...terms, version: "expired", expires: 1 }, proof),
      ).rejects.toThrow();
      const results = await Promise.allSettled(
        [app, restart()].map((worker) =>
          worker.change(
            rev,
            {
              kind: "revoke-terms",
              account: c.account,
              route: terms.route,
              version: c.terms,
            },
            proof,
          ),
        ),
      );
      expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
      expect((await restart().dispatch(c.key)).stage).toBe("canceled");
      expect(state.calls).toBe(0);
    } finally {
      await db.close();
    }
  },
);
pg(
  "upgrade requires exact reviewed inventory and never revives legacy queued work",
  async () => {
    const { app, c, host, db, state } = await fixture();
    try {
      await app.enqueue(c);
      await host.ledger.transaction(c.tenant, async (_tx, _budget, s, save) => {
        delete s!.operations;
        save(s!);
      });
      await expect(app.dispatch(c.key)).rejects.toThrow();
      const inventory = await app.upgradeInventory();
      await expect(
        app.upgrade({ writersStopped: true, digest: "a".repeat(64) }, proof),
      ).rejects.toThrow();
      await app.upgrade(
        { writersStopped: true, digest: inventory.digest },
        proof,
      );
      expect((await app.dispatch(c.key)).stage).toBe("canceled");
      await expect(
        app.upgrade({ writersStopped: true, digest: inventory.digest }, proof),
      ).rejects.toThrow();
      expect(state.calls).toBe(0);
    } finally {
      await db.close();
    }
  },
);
pg(
  "consent withdrawal cancels queued work even after a later opt-in",
  async () => {
    const { app, c, db, state } = await fixture();
    try {
      await app.enqueue(c);
      const { to, recipient, purpose, expires, zone, startHour, endHour } = c;
      const p = {
        kind: "consent" as const,
        to,
        recipient,
        purpose,
        expires,
        zone,
        startHour,
        endHour,
      };
      await app.change(4, { ...p, version: "v2", allowed: false }, proof);
      await app.change(5, { ...p, version: "v3", allowed: true }, proof);
      expect(await app.decisions(4)).toHaveLength(2);
      expect((await app.dispatch(c.key)).stage).toBe("canceled");
      expect(state.calls).toBe(0);
    } finally {
      await db.close();
    }
  },
);
