import { expect, test } from "bun:test";
import { SQL, type TransactionSQL } from "bun";
import {
  managedVoiceDiagnostics,
  managedVoiceDiagnosticRoutes,
  postgresVoiceDiagnostics,
  voiceDiagnosticsDDL,
  type DiagnosticAuthority,
  createVoiceMemoryTraceEventStore,
  createVoiceMemoryAuditEventStore,
  createVoiceScopedTraceEventStore,
  createVoiceScopedAuditEventStore,
  createVoiceZeroDataRetentionPolicy,
  scrubVoiceTraceForZeroDataRetention,
  scrubVoiceTurnForZeroDataRetention,
  applyVoiceDataRetentionPolicy,
} from "../src";

test("scope survives mutation, direct lookup and conflicting append", async () => {
  const t = createVoiceMemoryTraceEventStore(),
    a = createVoiceMemoryAuditEventStore();
  const filter = { sessionId: "a" };
  const trace = createVoiceScopedTraceEventStore(t, filter),
    audit = createVoiceScopedAuditEventStore(a, filter);
  filter.sessionId = "b";
  const foreign = { sessionId: "b", id: "other", at: 1, payload: {} };
  await t.append({ ...foreign, type: "turn.cost" });
  await a.append({ ...foreign, type: "provider.call", action: "call" });
  for (const store of [trace, audit]) {
    expect(await store.get("other")).toBeUndefined();
    await expect(
      store.append({ ...foreign, type: "turn.cost" } as never),
    ).rejects.toThrow();
    await expect(
      store.append({ ...foreign, sessionId: "a", type: "turn.cost" } as never),
    ).rejects.toThrow();
  }
  await expect(trace.remove("other")).rejects.toThrow();
  expect(await t.get("other")).toBeDefined();
  await expect(
    applyVoiceDataRetentionPolicy({ traces: t, before: 5 }),
  ).rejects.toThrow();
});
test("strict evidence excludes nested fields and arbitrary tool output", () => {
  const policy = createVoiceZeroDataRetentionPolicy({ mode: "strict" });
  expect(() =>
    createVoiceZeroDataRetentionPolicy({
      mode: "strict",
      retain: { recordings: true },
    }),
  ).toThrow();
  const metadata = { secret: "private" };
  const trace = scrubVoiceTraceForZeroDataRetention(
    {
      metadata,
      payload: { nested: [metadata] },
      at: 1,
      sessionId: "s",
      type: "turn.cost",
    },
    policy,
  );
  const turn = scrubVoiceTurnForZeroDataRetention(
    {
      text: "private",
      id: "id",
      committedAt: 1,
      transcripts: [
        { text: "private", id: "id", isFinal: true, speaker: "private" },
      ],
      result: metadata,
    },
    policy,
  );
  expect(JSON.stringify({ trace, turn })).not.toContain("private");
});
const pg = process.env.RECORD_TEST_URL ? test : test.skip;
const proof = { reason: "cutover", evidence: "review-1" };
const event = {
  at: 1,
  kind: "audit",
  durationMs: 60,
  outcome: "success",
  metadata: "private",
} as const;
async function fixture() {
  const db = new SQL(process.env.RECORD_TEST_URL!);
  await db.unsafe(voiceDiagnosticsDDL);
  const scope = {
    tenant: crypto.randomUUID(),
    session: "session",
    actor: "actor",
    purpose: "ops",
    account: "acct",
    revision: "v1",
  };
  const flags = {
    live: true,
    review: true,
    complete: true,
    removed: true,
    stopped: true,
    sends: 0,
    deletes: 0,
    revision: "v1",
    lost: false,
  };
  const host: DiagnosticAuthority<TransactionSQL> = {
    ledger: postgresVoiceDiagnostics(db),
    strict: true,
    sinks: ["ops"],
    codec: {
      seal: async (k, s) => {
        expect(s).not.toContain("private");
        return k + Buffer.from(s).toString("base64");
      },
      open: async (k, b) => {
        expect(b.startsWith(k)).toBe(true);
        return Buffer.from(b.slice(k.length), "base64").toString();
      },
    },
    authorize: async (_, s) => flags.live && s.actor === scope.actor,
    review: async () => flags.review,
    inventory: async () => ({
      complete: flags.complete as true,
      copies: [{ owner: "sessions", ref: "ref", revision: flags.revision }],
    }),
    send: async (_, d, e) => {
      flags.sends++;
      expect(e).not.toHaveProperty("metadata");
      if (flags.lost) throw Error("lost");
    },
    acceptance: async (_, d) => ({ id: d.id, proof: "accepted" }),
    stopped: async () => flags.stopped,
    erase: async () => {
      flags.deletes++;
    },
    deletion: async (_, w) => ({
      id: w.id,
      removed: flags.removed as true,
      proof: "deleted",
    }),
  };
  return {
    db,
    scope,
    host,
    flags,
    store: managedVoiceDiagnostics(host)(scope),
  };
}
pg(
  "offline migration fences old delivery and exports only approved fields",
  async () => {
    const { store, db, scope, flags, host } = await fixture();
    try {
      await expect(store.append("old", event)).rejects.toThrow();
      await store.adopt("old", event, proof);
      await store.quarantine("unknown", proof);
      await expect(store.activate(0, proof)).rejects.toThrow();
      await store.activate(2, proof);
      expect((await store.inventory()).deliveries).toHaveLength(0);
      await expect(store.append("unknown", event)).rejects.toThrow();
      await expect(store.append("old", event)).rejects.toThrow();
      await expect(
        managedVoiceDiagnostics(host)({ ...scope, actor: "wrong" }).list(),
      ).rejects.toThrow();
      await expect(
        managedVoiceDiagnostics(host)({ ...scope, tenant: "wrong" }).list(),
      ).rejects.toThrow();
      const routes = managedVoiceDiagnosticRoutes(host, async () => scope);
      const get = (q = "") =>
        routes.handle(new Request("http://localhost/voice/diagnostics" + q));
      const r = await get();
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual([
        { kind: "audit", outcome: "success", at: 1, durationMs: 60 },
      ]);
      expect((await get("?redact=false")).status).toBe(403);
      flags.live = false;
      expect((await get()).status).toBe(403);
    } finally {
      await db.close();
    }
  },
);
pg(
  "one send, lookup after lost ack, atomic local deletion and independent receipts",
  async () => {
    const { store, flags, db } = await fixture();
    try {
      await store.activate(0, proof);
      await store.append("one", event);
      const id = (await store.inventory()).deliveries[0]!.id;
      flags.lost = true;
      await Promise.allSettled([store.deliver(id), store.deliver(id)]);
      expect(flags.sends).toBe(1);
      await expect(store.deliver(id)).rejects.toThrow();
      await store.deliver(id, true);
      expect(flags.sends).toBe(1);
      const plan = () => store.plan(100, Date.now() + 60000);
      const stale = await plan();
      flags.revision = "v2";
      await expect(store.apply(stale, proof)).rejects.toThrow();
      const before = await plan();
      await store.append("two", event);
      await expect(store.apply(before, proof)).rejects.toThrow();
      flags.complete = false;
      await expect(plan()).rejects.toThrow();
      flags.complete = true;
      const p = await plan();
      flags.review = false;
      await expect(store.apply(p, proof)).rejects.toThrow();
      expect(await store.list()).toHaveLength(2);
      flags.review = true;
      expect(
        (
          await Promise.all([store.apply(p, proof), store.apply(p, proof)])
        ).sort(),
      ).toEqual([0, 2]);
      expect((await store.inventory()).deliveries).toHaveLength(0);
      expect(await store.list()).toHaveLength(0);
      await expect(store.append("one", event)).rejects.toThrow();
      const { work } = await store.status(p.id);
      expect(work.length).toBe(2);
      flags.removed = false;
      await expect(store.remove(p.id, work[0]!.id)).rejects.toThrow();
      flags.removed = true;
      await expect(store.remove(p.id, work[0]!.id)).rejects.toThrow();
      await store.remove(p.id, work[0]!.id, proof);
      expect((await store.status(p.id)).complete).toBe(false);
      await store.remove(p.id, work[1]!.id);
      expect(flags.deletes).toBe(2);
      expect((await store.status(p.id)).complete).toBe(true);
    } finally {
      await db.close();
    }
  },
);
