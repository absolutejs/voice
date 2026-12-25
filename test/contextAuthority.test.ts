import { test, expect } from "bun:test";
import { SQL } from "bun";
import {
  managedVoiceMemory,
  postgresVoiceMemoryLedger,
  voiceMemoryDDL,
  createVoiceAgent,
  createVoiceSessionRecord,
  createVoiceMemoryAssistantMemoryStore,
  createVoiceRAGTool,
  buildVoiceCallerMemoryNamespace as ns,
} from "../src";
const pg = process.env.RECORD_TEST_URL ? test : test.skip;
const proof = { operator: "operator", reason: "verified", evidence: "review" };
test("typed caller identities and fixture-only memory", async () => {
  expect(ns({ externalId: "A B" })).not.toBe(ns({ externalId: "a-b" }));
  expect(ns({ externalId: "123" })).not.toBe(ns({ phone: "123" }));
  expect(() =>
    createVoiceMemoryAssistantMemoryStore(undefined as never),
  ).toThrow();
  expect(() => createVoiceRAGTool({ search: () => [] })).toThrow();
  const raw = createVoiceMemoryAssistantMemoryStore({ synthetic: true });
  await raw.set({
    assistantId: "a",
    namespace: "b:c",
    key: "d",
    value: "test",
  });
  expect(
    await raw.get({ assistantId: "a", namespace: "b", key: "c:d" }),
  ).toBeUndefined();
});
async function fixture() {
  const db = new SQL(process.env.RECORD_TEST_URL!);
  await db.unsafe(voiceMemoryDDL);
  const scope = {
    tenant: crypto.randomUUID(),
    assistant: "agent",
    account: "acct",
    actor: "u",
    subject: "user",
    revision: "v1",
    consent: "c",
    session: "s",
  };
  const expiresAt = Date.now() + 60000;
  const state = { allowed: true, sourceCalls: 0, drift: false, loss: false };
  const ledger = postgresVoiceMemoryLedger(db);
  const api = managedVoiceMemory({
    ledger: {
      async transaction(id, fn) {
        const r = await ledger.transaction(id, fn);
        if (state.loss) {
          state.loss = false;
          throw Error("lost reply");
        }
        return r;
      },
    },
    maxAgeMs: 90000,
    codec: {
      async seal(ctx, text) {
        return ctx + Buffer.from(text).toString("base64");
      },
      async open(ctx, box) {
        if (!box.startsWith(ctx)) throw Error();
        return Buffer.from(box.slice(ctx.length), "base64").toString();
      },
    },
    async authorize(_, who, phase) {
      return phase === "purge" || (state.allowed && who.revision === "v1");
    },
    live: () => state.allowed,
    async review(_, who, detail, p) {
      return p.evidence === "review";
    },
    async search() {
      return ["hit"];
    },
    async source(_, id) {
      state.sourceCalls++;
      return {
        id,
        expiresAt,
        text: "approved",
        revision: state.drift && state.sourceCalls > 2 ? "changed" : "source1",
      };
    },
  });
  const change = {
    key: "private",
    expected: 0,
    operation: "one",
    value: {
      kind: "turn" as const,
      text: "fixture-content",
      expiresAt,
      provenance: "source",
    },
  };
  return { db, scope, state, api, mem: api.bind(scope), change };
}
pg(
  "protected exact replay after lost commit, competing revisions and isolation",
  async () => {
    const { db, scope, state, api, mem, change } = await fixture();
    try {
      state.loss = true;
      await expect(mem.write(change)).rejects.toThrow();
      expect(await mem.write(change)).toBe(1);
      await expect(mem.write({ ...change, key: "other" })).rejects.toThrow();
      for (const k of ["tenant", "account", "assistant", "subject"]) {
        expect(
          await api.bind({ ...scope, [k]: "other" }).read(change.key),
        ).toBeUndefined();
      }
      const a = api.bind({ ...scope, subject: null });
      await a.write(change);
      expect(
        await api
          .bind({ ...scope, subject: null, session: "other" })
          .read(change.key),
      ).toBeUndefined();
      const results = await Promise.allSettled(
        ["2", "3"].map((operation) =>
          mem.write({ ...change, operation, expected: 1 }),
        ),
      );
      expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
      await expect(mem.write(change)).rejects.toThrow();
      const other = api.bind({ ...scope, session: "other" });
      expect((await other.read(change.key))?.revision).toBe(2);
      state.allowed = false;
      await expect(other.read(change.key)).rejects.toThrow();
      expect(await mem.purge(proof)).toBe(1);
      state.allowed = true;
      await expect(mem.read(change.key)).rejects.toThrow();
      const rows = await db`select state::text from voice_context_v1`;
      expect(JSON.stringify(rows)).not.toContain("fixture-content");
    } finally {
      await db.close();
    }
  },
);
pg(
  "offline adoption, quarantine, expiry, source drift and anonymous history",
  async () => {
    const { db, state, mem, change } = await fixture();
    try {
      await mem.quarantine("blocked", proof);
      await expect(
        mem.write({ ...change, operation: "blocked" }),
      ).rejects.toThrow();
      await expect(
        mem.write(change, { ...proof, evidence: "unknown" }),
      ).rejects.toThrow();
      await mem.write(change, proof);
      const c = await mem.context("turn", ["private"]);
      expect(c.history[0]?.attachments).toBeUndefined();
      expect(await c.search("query")).toContain("approved");
      state.drift = true;
      await expect(c.check()).rejects.toThrow();
      await mem.write({
        ...change,
        operation: "temp",
        key: "temp",
        value: { ...change.value, expiresAt: Date.now() + 300 },
      });
      await Bun.sleep(340);
      expect(await mem.read("temp")).toBeUndefined();
      expect(await mem.purge()).toBe(1);
    } finally {
      await db.close();
    }
  },
);
pg(
  "agent does not send stale retrieved content or raw historical attachments",
  async () => {
    const { db, mem, state } = await fixture();
    try {
      let attempts = 0;
      state.drift = true;
      const agent = createVoiceAgent({
        id: "agent",
        contextAccess: ({ turnId }) => mem.context(turnId, []),
        model: {
          generate: ({ messages, session }) => {
            attempts++;
            expect(session.turns).toHaveLength(0);
            expect(messages).toHaveLength(1);
            return {
              toolCalls: [
                {
                  name: "searchKnowledgeBase",
                  args: { query: "q" },
                  id: "lookup",
                },
              ],
            };
          },
        },
      });
      const session = createVoiceSessionRecord("s");
      session.turns = [
        {
          committedAt: 1,
          id: "old",
          transcripts: [],
          text: "stale",
          attachments: [
            { kind: "image", data: "private", mediaType: "image/png" },
          ],
        },
      ];
      await expect(
        agent.run({
          session,
          context: {},
          api: {} as never,
          turn: { id: "new", committedAt: 2, text: "current", transcripts: [] },
        }),
      ).rejects.toThrow();
      expect(attempts).toBe(1);
      expect(state.sourceCalls).toBeGreaterThan(2);
    } finally {
      await db.close();
    }
  },
);
pg(
  "summary writes need provenance review and historical attachments need turn approval",
  async () => {
    const { db, mem, change } = await fixture();
    try {
      const summary = {
        ...change,
        value: { ...change.value, kind: "summary" as const },
      };
      await expect(mem.write(summary)).rejects.toThrow();
      await expect(
        mem.write(summary, { ...proof, evidence: "unverified" }),
      ).rejects.toThrow();
      await mem.write(summary, proof);
      await mem.write({ ...change, key: "previous", operation: "previous" });
      const c = await mem.context("current", ["previous"], undefined, true);
      expect(c.history[0]?.attachments).toBeUndefined();
      await mem.write({
        ...change,
        key: "previous",
        operation: "replace",
        expected: 1,
      });
      await expect(c.check()).rejects.toThrow();
    } finally {
      await db.close();
    }
  },
);
