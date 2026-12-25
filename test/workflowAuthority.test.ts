import { test, expect } from "bun:test";
import { createHmac } from "node:crypto";
import { SQL, type TransactionSQL } from "bun";
import {
  voiceWorkflowDDL,
  postgresVoiceWorkflows,
  managedVoiceWorkflows,
  managedVoiceWorkflowConsole,
  managedVoiceWorkflowWebhook,
  syntheticWorkflowVendor,
  type WorkflowRecord,
  type WorkflowAuthority,
  type WorkflowVendor,
  buildVoicePostCallAnalysisReport,
} from "../src";

const proof = { reason: "checked", evidence: "ref-1" };
const data: WorkflowRecord = {
  id: "business",
  at: 100,
  outcome: "failed",
  summary: "private-summary",
  intents: [{ kind: "task", title: "Follow up", due: 200, route: "operator" }],
};
const pg = process.env.RECORD_TEST_URL ? test : test.skip;
async function fixture() {
  const db = new SQL(process.env.RECORD_TEST_URL!);
  await db.unsafe(voiceWorkflowDDL);
  const scope = {
    tenant: crypto.randomUUID(),
    account: "acct",
    session: "s",
    actor: "operator",
    revision: "v1",
    purpose: "ops",
  };
  const flags = {
    review: true,
    live: true,
    lost: false,
    dispatch: true,
    grant: "",
    calls: 0,
    lookups: 0,
    fail: false,
  };
  const host: WorkflowAuthority<TransactionSQL> = {
    ledger: postgresVoiceWorkflows(db),
    codec: {
      seal: async (k, s) => {
        if (flags.fail) throw Error("save failed");
        return k + Buffer.from(s).toString("base64");
      },
      open: async (k, b) => {
        expect(b.startsWith(k)).toBe(true);
        return Buffer.from(b.slice(k.length), "base64").toString();
      },
    },
    authorize: async (_, s, action) =>
      flags.live &&
      s.actor === scope.actor &&
      (action !== "dispatch" || flags.dispatch),
    review: async () => flags.review,
    stopped: async () => true,
    grant: async () => true,
    submit: async (a, current) => {
      await current();
      flags.grant = a.grant;
      flags.calls++;
      if (flags.lost) throw Error("lost");
      return "provider-1";
    },
    lookup: async (a, current) => {
      await current();
      flags.lookups++;
      return { attempt: a.id, evidence: "proof", providerId: a.providerId! };
    },
  };
  const api = managedVoiceWorkflows(host)(scope);
  const prepare = async (record = data) => {
    await api.activate(0, proof);
    await api.commit(record);
    await api.decide(2, "approved");
    return (await api.view()).jobs[0]!.id;
  };
  return { db, host, api, flags, scope, prepare };
}
test("similarly named sessions never select a review by prefix", async () => {
  const result = await buildVoicePostCallAnalysisReport({
    sessionId: "base",
    reviews: [{ id: "base:secondary:review" } as never],
  });
  expect(result.review).toBeUndefined();
});
pg(
  "protected commit rolls back, rejects changed retries and concurrent decisions, and binds tenant",
  async () => {
    const { api, flags, host, scope, db } = await fixture();
    try {
      await api.activate(0, proof);
      flags.fail = true;
      await expect(api.commit(data)).rejects.toThrow();
      flags.fail = false;
      expect((await api.view()).jobs).toHaveLength(0);
      await Promise.all([api.commit(data), api.commit(data)]);
      expect((await api.view()).version).toBe(2);
      await expect(api.commit({ ...data, summary: "other" })).rejects.toThrow();
      await expect(
        managedVoiceWorkflows(host)({ ...scope, tenant: "other" }).review(),
      ).rejects.toThrow();
      const results = await Promise.allSettled([
        api.decide(2, "approved"),
        api.decide(2, "rejected"),
      ]);
      expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
      flags.live = false;
      await expect(api.review()).rejects.toThrow();
    } finally {
      await db.close();
    }
  },
);
pg(
  "SLA follow-up and assignment use a shared revision. Revocation blocks dispatch",
  async () => {
    const { api, flags, db, prepare } = await fixture();
    try {
      const id = await prepare();
      await api.change(3, id, "escalate", "supervisor");
      await expect(
        api.change(3, id, "escalate", "supervisor"),
      ).rejects.toThrow();
      await expect(
        api.change(4, id, "escalate", "supervisor"),
      ).rejects.toThrow();
      expect((await api.view()).jobs).toHaveLength(2);
      flags.dispatch = false;
      await expect(api.dispatch(4, id, "grant")).rejects.toThrow();
      expect(flags.calls).toBe(0);
      expect((await api.view()).jobs[0]!.state).toBe("started");
    } finally {
      await db.close();
    }
  },
);
pg(
  "uncertainty is fenced, reviewed no effect requires a new grant, retention preserves replay fences",
  async () => {
    const { api, flags, db, prepare } = await fixture();
    try {
      const id = await prepare();
      flags.lost = true;
      await Promise.allSettled([
        api.dispatch(3, id, "g1"),
        api.dispatch(3, id, "g2"),
      ]);
      expect(flags.calls).toBe(1);
      await expect(api.dispatch(4, id, "other")).rejects.toThrow();
      await expect(api.reconcile(id)).rejects.toThrow();
      await expect(api.retention(500)).rejects.toThrow();
      flags.review = false;
      await expect(api.resolve(4, id, "no-effect", proof)).rejects.toThrow();
      flags.review = true;
      flags.lost = false;
      await api.resolve(4, id, "no-effect", proof);
      const used = (await api.inventory()).fences;
      expect(used).toBe(2);
      await expect(api.dispatch(5, id, flags.grant)).rejects.toThrow();
      const copies = await api.retention(500);
      const success = await api.dispatch(5, id, "fresh");
      expect(await api.reconcile(id)).toEqual(success);
      expect(flags.calls).toBe(2);
      await expect(api.purge(copies[0]!, proof)).rejects.toThrow();
      const current = await api.retention(500);
      expect(current).toHaveLength(2);
      await api.purge(current[0]!, proof);
      await expect(api.review()).rejects.toThrow();
      await expect(api.commit(data)).rejects.toThrow();
      expect((await api.inventory()).fences).toBe(3);
    } finally {
      await db.close();
    }
  },
);
pg("lost settlement commits recover from the exact captured ID", async () => {
  const { api, flags, host, db, prepare } = await fixture();
  try {
    const id = await prepare();
    const original = host.lookup;
    host.lookup = async (...args) => {
      const receipt = await original(...args);
      flags.fail = true;
      return receipt;
    };
    await expect(api.dispatch(3, id, "g1")).rejects.toThrow();
    flags.fail = false;
    host.lookup = original;
    expect((await api.reconcile(id)).providerId).toBe("provider-1");
    expect(flags.calls).toBe(1);
  } finally {
    await db.close();
  }
});
pg("offline adoption holds old effects and quarantines unknowns", async () => {
  const { api, db, flags } = await fixture();
  try {
    await api.quarantine("legacy", proof);
    await expect(api.adopt({ ...data, id: "legacy" }, proof)).rejects.toThrow();
    await api.adopt(data, proof);
    await api.activate(2, proof);
    await api.decide(3, "approved");
    const job = (await api.view()).jobs[0]!;
    expect(job.state).toBe("held");
    await expect(api.dispatch(4, job.id, "new")).rejects.toThrow();
    await api.resolve(4, job.id, "confirm", proof, "verified");
    expect(flags.calls).toBe(0);
    expect((await api.retention(200)).length).toBe(2);
  } finally {
    await db.close();
  }
});
pg(
  "bounded authenticated intake accepts once and console rejects stale and cross-origin changes",
  async () => {
    const { api, db, host, scope, flags } = await fixture();
    try {
      await api.activate(0, proof);
      await api.commit(data);
      const secret = "s".repeat(32);
      const receiver = managedVoiceWorkflowWebhook(host, async () => ({
        scope,
        source: "source",
        route: "r",
        secret,
      }));
      const event = {
        tenant: scope.tenant,
        account: "acct",
        session: "s",
        source: "source",
        id: "event",
        at: 1,
        type: "call.completed",
      };
      const post = (body: string, valid = true) => {
        const timestamp = String(Date.now());
        return receiver(
          new Request("https://app.test/hook", {
            method: "POST",
            body,
            headers: {
              "content-type": "application/json",
              "x-absolutejs-timestamp": timestamp,
              "x-absolutejs-signature": valid
                ? "sha256=" +
                  createHmac("sha256", secret)
                    .update(timestamp + "." + body)
                    .digest("hex")
                : "bad",
            },
          }),
        );
      };
      const raw = JSON.stringify(event);
      expect((await post(raw, false)).status).toBe(403);
      expect((await post(raw + " ".repeat(16384))).status).toBe(403);
      expect((await post(raw)).status).toBe(200);
      expect(await (await post(raw)).json()).toMatchObject({
        state: "duplicate",
      });
      expect((await post(JSON.stringify({ ...event, at: 2 }))).status).toBe(
        403,
      );
      expect((await api.view()).jobs).toHaveLength(2);
      const origin = "https://app.test";
      const consoleRoute = managedVoiceWorkflowConsole(host, {
        origin,
        verify: async () => scope,
      });
      const get = () => consoleRoute(new Request(origin));
      expect(await (await get()).text()).toContain("Post-call review");
      const change = (from: string) =>
        consoleRoute(
          new Request(origin, {
            method: "POST",
            headers: {
              origin: from,
              "x-voice-console": "1",
              "content-type": "application/json",
            },
            body: JSON.stringify({ version: 3, action: "approved" }),
          }),
        );
      expect((await change("https://other.test")).status).toBe(403);
      expect((await change(origin)).status).toBe(200);
      expect((await change(origin)).status).toBe(403);
      flags.live = false;
      expect((await get()).status).toBe(403);
    } finally {
      await db.close();
    }
  },
);
for (const kind of ["hubspot", "linear", "zendesk", "update"] as const)
  pg(kind + " requires matching authenticated readback", async () => {
    const { api, db, host, prepare } = await fixture();
    try {
      const destination: WorkflowVendor["destination"] =
        kind === "linear"
          ? { kind, team: "team" }
          : kind === "hubspot"
            ? { kind }
            : { kind: "zendesk", subdomain: "demo" };
      const config = {
        account: "acct",
        route: "r",
        destination,
        credential: async () => ({
          token: "fake",
          account: "acct",
          route: "r",
          expires: Date.now() + 60000,
        }),
      };
      let sent = 0,
        bad = true,
        object: any;
      const provider = syntheticWorkflowVendor(config, async (url, init) => {
        expect(init.redirect).toBe("error");
        const body = init.body ? JSON.parse(String(init.body)) : null;
        if (body && !body.variables?.id) {
          sent++;
          if (kind === "linear") {
            object = {
              id: "123",
              ...body.variables.input,
              team: { id: "team" },
            };
            return Response.json({
              data: { issueCreate: { success: true, issue: object } },
            });
          }
          if (kind === "hubspot") {
            object = { id: "123", archived: false, ...body };
            return Response.json(object);
          }
          if (kind === "update") {
            expect(init.method).toBe("PUT");
            expect(body.ticket.safe_update).toBe(true);
          }
          object = {
            id: 123,
            ...body.ticket,
            description: body.ticket.comment?.body,
            updated_at: "2026-01-02T00:00:00Z",
          };
          return Response.json({ ticket: object });
        }
        const obj = bad ? { ...object, id: "999" } : object;
        return Response.json(
          kind === "hubspot"
            ? obj
            : kind === "linear"
              ? { data: { issue: obj } }
              : { ticket: obj },
        );
      });
      Object.assign(host, provider);
      const id = await prepare({
        ...data,
        intents: [
          {
            kind: "sink",
            title: "Check",
            due: 1000,
            route: "r",
            ...(kind === "update"
              ? { update: { ticket: "123", stamp: "2026-01-01T00:00:00Z" } }
              : {}),
          },
        ],
      });
      await expect(api.dispatch(3, id, "grant")).rejects.toThrow();
      bad = false;
      expect((await api.reconcile(id)).providerId).toBe("123");
      expect(sent).toBe(1);
    } finally {
      await db.close();
    }
  });
