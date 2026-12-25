import { createHash } from "node:crypto";
import type { SQL, TransactionSQL } from "bun";
import { Elysia } from "elysia";

export type DiagnosticScope = {
  tenant: string;
  account: string;
  session: string;
  actor: string;
  purpose: string;
  revision: string;
};
export type DiagnosticEvent = {
  kind: "trace" | "audit";
  outcome: "success" | "failure" | "pending";
  at: number;
  durationMs: number;
};
export type DiagnosticCopy = {
  owner: "sessions" | "campaigns" | "reviews" | "tasks" | "sink";
  ref: string;
  revision: string;
};
type Review = { reason: string; evidence: string };
type Delivery = {
  id: string;
  sink: string;
  event: string;
  authorization: string;
  state: "pending" | "started" | "accepted";
  receipt?: string;
};
type Removal = {
  id: string;
  copy: DiagnosticCopy;
  state: "pending" | "started" | "removed";
  proof?: string;
};
type Plan = {
  id: string;
  expires: number;
  cutoff: number;
  revision: number;
  events: string[];
  copies: DiagnosticCopy[];
};
type State = {
  active?: boolean;
  strict: boolean;
  version: number;
  records: Record<string, DiagnosticEvent>;
  fences: Record<string, string>;
  queue: Record<string, Delivery>;
  jobs: Record<string, Removal[]>;
  audit: { action: string; actor: string; at: number; binding: string }[];
};
export interface DiagnosticLedger<T> {
  transaction<R>(
    key: string,
    fn: (tx: T, box: string | null, save: (box: string) => void) => Promise<R>,
  ): Promise<R>;
}
export const voiceDiagnosticsDDL =
  "CREATE TABLE IF NOT EXISTS voice_diagnostics_v1 (id text PRIMARY KEY, box text)";
export function postgresVoiceDiagnostics(
  db: SQL,
): DiagnosticLedger<TransactionSQL> {
  return {
    async transaction<R>(
      key: string,
      fn: (
        tx: TransactionSQL,
        box: string | null,
        save: (box: string) => void,
      ) => Promise<R>,
    ) {
      return (await db.begin(async (tx) => {
        await tx`INSERT INTO voice_diagnostics_v1(id) VALUES(${key}) ON CONFLICT DO NOTHING`;
        const [row] =
          await tx`SELECT box FROM voice_diagnostics_v1 WHERE id=${key} FOR UPDATE`;
        let next: string | undefined;
        const result = await fn(tx, row.box, (value) => {
          next = value;
        });
        if (next !== undefined)
          await tx`UPDATE voice_diagnostics_v1 SET box=${next} WHERE id=${key}`;
        return result;
      })) as R;
    },
  };
}
type Phase =
  | "activate"
  | "read"
  | "append"
  | "inventory"
  | "plan"
  | "apply"
  | "send"
  | "confirm"
  | "erase"
  | "verify"
  | "review"
  | "adopt"
  | "quarantine";
export interface DiagnosticAuthority<T> {
  ledger: DiagnosticLedger<T>;
  codec: {
    seal: (key: string, text: string) => Promise<string>;
    open: (key: string, box: string) => Promise<string>;
  };
  strict: boolean;
  sinks: string[];
  authorize: (
    tx: T,
    scope: DiagnosticScope,
    phase: Phase,
    binding: string,
  ) => Promise<boolean>;
  review: (
    tx: T,
    scope: DiagnosticScope,
    phase: Phase,
    binding: string,
    proof: Review,
  ) => Promise<boolean>;
  inventory: (
    tx: T,
    scope: DiagnosticScope,
    cutoff: number,
  ) => Promise<{ complete: true; copies: DiagnosticCopy[] }>;
  send: (
    scope: DiagnosticScope,
    delivery: Delivery,
    event: DiagnosticEvent,
  ) => Promise<void>;
  acceptance: (
    scope: DiagnosticScope,
    delivery: Delivery,
    event: DiagnosticEvent,
  ) => Promise<{ id: string; proof: string }>;
  stopped: (scope: DiagnosticScope, work: Removal) => Promise<boolean>;
  erase: (scope: DiagnosticScope, work: Removal) => Promise<void>;
  deletion: (
    scope: DiagnosticScope,
    work: Removal,
  ) => Promise<{ id: string; removed: true; proof: string }>;
}
const hash = (...values: unknown[]) =>
  createHash("sha256").update(JSON.stringify(values)).digest("hex");
function check(ok: unknown): asserts ok {
  if (ok !== true) throw Error("Diagnostic operation denied");
}
function ref(value: string) {
  check(
    !Object.hasOwn(Object.prototype, value) &&
      typeof value === "string" &&
      /^[a-zA-Z0-9._:-]{1,160}$/.test(value),
  );
  return value;
}
function time(value: number) {
  check(Number.isSafeInteger(value) && value >= 0);
  return value;
}
function project({
  kind,
  outcome,
  at,
  durationMs,
}: DiagnosticEvent): DiagnosticEvent {
  check(
    ["trace", "audit"].includes(kind) &&
      ["success", "failure", "pending"].includes(outcome) &&
      time(at) <= Date.now() &&
      time(durationMs) <= 86400000,
  );
  return { kind, outcome, at, durationMs };
}
function target({ owner, ref: key, revision }: DiagnosticCopy): DiagnosticCopy {
  check(["sessions", "campaigns", "reviews", "tasks", "sink"].includes(owner));
  return { owner, ref: ref(key), revision: ref(revision) };
}
function ordered(copies: DiagnosticCopy[]) {
  check(copies.length <= 4096);
  const rows = copies
    .map(target)
    .sort((a, b) => hash(a).localeCompare(hash(b)));
  check(
    new Set(rows.map((r) => hash(r.owner, r.ref, r.revision))).size ===
      rows.length,
  );
  return rows;
}
// Only operational projections enter the ledger, even when strict mode is off.
export function managedVoiceDiagnostics<T>(host: DiagnosticAuthority<T>) {
  const { ledger, codec, strict } = host;
  check(
    typeof strict === "boolean" &&
      host.sinks.length <= 16 &&
      !!ledger &&
      !!codec,
  );
  if (strict)
    check(
      Object.keys(host).every((k) =>
        [
          "ledger",
          "codec",
          "strict",
          "sinks",
          "authorize",
          "review",
          "inventory",
          "send",
          "acceptance",
          "stopped",
          "erase",
          "deletion",
        ].includes(k),
      ),
    );
  const sinks = host.sinks.map(ref).sort();
  check(new Set(sinks).size === sinks.length);
  return (input: DiagnosticScope) => {
    const scope = Object.freeze({
      tenant: ref(input.tenant),
      account: ref(input.account),
      session: ref(input.session),
      actor: ref(input.actor),
      purpose: ref(input.purpose),
      revision: ref(input.revision),
    });
    const key = hash(scope.tenant, scope.account, scope.session);
    async function run<R>(
      phase: Phase,
      binding: string,
      fn: (state: State, tx: T) => Promise<R>,
      proof?: Review,
      deadline?: number,
    ) {
      const review = proof && {
        reason: ref(proof.reason),
        evidence: ref(proof.evidence),
      };
      return ledger.transaction(key, async (tx, box, save) => {
        const live = async () =>
          check(await host.authorize(tx, scope, phase, binding));
        await live();
        const state: State =
          box === null
            ? {
                strict,
                version: 0,
                records: {},
                fences: {},
                queue: {},
                jobs: {},
                audit: [],
              }
            : JSON.parse(await codec.open(key, box));
        check(state.strict === strict);
        if (phase === "adopt" || phase === "quarantine" || phase === "activate")
          check(!state.active);
        else if (phase !== "inventory") check(state.active);
        if (
          ["activate", "adopt", "quarantine", "apply", "review"].includes(phase)
        ) {
          check(
            !!review && (await host.review(tx, scope, phase, binding, review)),
          );
        }
        const result = await fn(state, tx);
        if (!["read", "inventory", "plan"].includes(phase)) {
          state.audit.push({
            action: phase,
            actor: hash(scope),
            at: Date.now(),
            binding: hash(binding, review),
          });
          const clear = JSON.stringify(state);
          check(Buffer.byteLength(clear) <= 16 * 1024 * 1024);
          const sealed = await codec.seal(key, clear);
          check(
            typeof sealed === "string" &&
              sealed.length > 0 &&
              sealed !== clear &&
              (await codec.open(key, sealed)) === clear,
          );
          save(sealed);
        }
        await live();
        if (deadline !== undefined) check(Date.now() < deadline);
        return structuredClone(result);
      });
    }
    function ingest(
      id: string,
      event: DiagnosticEvent | undefined,
      phase: "append" | "adopt" | "quarantine",
      proof?: Review,
    ) {
      const row = event && project(event);
      const k = hash(key, ref(id));
      const binding = hash(
        k,
        scope,
        row,
        phase,
        phase === "append" ? sinks : [],
      );
      return run(
        phase,
        binding,
        async (s) => {
          if (s.fences[k]) {
            check(s.fences[k] === binding && !!s.records[k]);
            return k;
          }
          s.fences[k] = binding;
          s.version++;
          if (row) s.records[k] = row;
          if (phase === "append")
            for (const sink of sinks) {
              const id = hash(key, sink, binding);
              s.queue[id] = {
                id,
                sink,
                event: k,
                authorization: hash(scope),
                state: "pending",
              };
            }
          return k;
        },
        proof,
      );
    }
    async function snapshot(
      s: State,
      tx: T,
      cutoff: number,
      expires: number,
    ): Promise<Plan> {
      check(
        time(cutoff) <= Date.now() &&
          time(expires) > Date.now() &&
          expires <= Date.now() + 900000,
      );
      check(
        Object.values(s.jobs).every((group) =>
          group.every((w) => w.state === "removed" && !!w.proof),
        ),
      );
      const inv = await host.inventory(tx, scope, cutoff);
      check(inv.complete);
      const events = Object.keys(s.records)
        .filter((id) => s.records[id]!.at <= cutoff)
        .sort();
      const selected = new Set(events);
      const sent = Object.values(s.queue)
        .filter((d) => selected.has(d.event) && d.state !== "pending")
        .map((d) => ({ owner: "sink" as const, ref: d.sink, revision: d.id }));
      const copies = ordered([...inv.copies, ...sent]);
      return {
        id: hash(
          key,
          scope.purpose,
          scope.revision,
          s.version,
          cutoff,
          expires,
          events,
          copies,
        ),
        revision: s.version,
        cutoff,
        expires,
        events,
        copies,
      };
    }
    function status(plan: string) {
      return run("inventory", ref(plan), async (s) => {
        const work = s.jobs[plan];
        check(Array.isArray(work));
        return {
          work,
          complete: work.every((w) => w.state === "removed" && !!w.proof),
        };
      });
    }
    return {
      activate: (expectedVersion: number, proof: Review) =>
        run(
          "activate",
          hash(key, expectedVersion, sinks, strict),
          async (s) => {
            check(s.version === expectedVersion);
            s.active = true;
            s.version++;
          },
          proof,
        ),
      append: (id: string, event: DiagnosticEvent) => {
        check(!!event);
        return ingest(id, event, "append");
      },
      adopt: (id: string, event: DiagnosticEvent, proof: Review) => {
        check(!!event);
        return ingest(id, event, "adopt", proof);
      },
      quarantine: (id: string, proof: Review) =>
        ingest(id, undefined, "quarantine", proof),
      list: (limit = 100) =>
        run("read", hash(limit), async (s) => {
          check(time(limit) <= 250);
          return Object.values(s.records)
            .map(project)
            .sort((a, b) => b.at - a.at)
            .slice(0, limit);
        }),
      inventory: () =>
        run("inventory", key, async (s) => ({
          active: !!s.active,
          version: s.version,
          events: Object.keys(s.records),
          deliveries: Object.values(s.queue),
          plans: Object.keys(s.jobs),
          audit: s.audit.slice(-250),
        })),
      async deliver(id: string, lookupOnly = false) {
        const claim = await run(
          lookupOnly ? "confirm" : "send",
          ref(id),
          async (s) => {
            const d = s.queue[id];
            check(!!d && sinks.includes(d.sink));
            if (d.state === "accepted") return;
            check(lookupOnly ? d.state === "started" : d.state === "pending");
            if (!lookupOnly) {
              check(d.authorization === hash(scope));
              d.state = "started";
              s.version++;
            }
            return { d, event: project(s.records[d.event]!) };
          },
        );
        if (!claim) return;
        const { d, event } = claim;
        if (!lookupOnly) {
          await run("send", id, async (s) => {
            check(s.queue[id]?.state === "started");
          });
          await host.send(scope, structuredClone(d), structuredClone(event));
        }
        await run("confirm", id, async (s) => {
          check(s.queue[id]?.state === "started");
        });
        const receipt = await host.acceptance(scope, d, event);
        check(receipt.id === id);
        const proof = hash(ref(receipt.proof));
        await run("confirm", id, async (s) => {
          const item = s.queue[id];
          check(item?.state === "started");
          item.receipt = proof;
          item.state = "accepted";
          s.version++;
        });
      },
      plan: (cutoff: number, expires: number) =>
        run("plan", hash(cutoff, expires), (s, tx) =>
          snapshot(s, tx, cutoff, expires),
        ),
      apply: ({ id, cutoff, expires }: Plan, proof: Review) =>
        run(
          "apply",
          ref(id),
          async (s, tx) => {
            if (Array.isArray(s.jobs[id])) return 0;
            const current = await snapshot(s, tx, cutoff, expires);
            check(current.id === id && Date.now() < expires);
            for (const k of current.events) delete s.records[k];
            for (const d of Object.values(s.queue))
              if (!s.records[d.event]) delete s.queue[d.id];
            s.jobs[id] = current.copies.map((copy) => ({
              copy,
              id: hash(id, copy),
              state: "pending",
            }));
            s.version++;
            return current.events.length;
          },
          proof,
          expires,
        ),
      status,
      async remove(plan: string, id: string, review?: Review) {
        const binding = hash(ref(plan), ref(id));
        const work = await run(
          review ? "review" : "erase",
          binding,
          async (s) => {
            const item = s.jobs[plan]?.find((x) => x.id === id);
            check(!!item && item.state === (review ? "started" : "pending"));
            item.state = "started";
            s.version++;
            return item;
          },
          review,
        );
        check(await host.stopped(scope, structuredClone(work)));
        if (!review) {
          await run("erase", binding, async (s) => {
            check(
              s.jobs[plan]?.some((w) => w.id === id && w.state === "started"),
            );
          });
          await host.erase(scope, structuredClone(work));
        }
        await run("verify", binding, async (s) => {
          check(
            s.jobs[plan]?.some((w) => w.id === id && w.state === "started"),
          );
        });
        const result = await host.deletion(scope, work);
        check(result.id === id && result.removed);
        const proof = hash(ref(result.proof));
        await run("verify", binding, async (s) => {
          const item = s.jobs[plan]?.find((x) => x.id === id);
          check(item?.state === "started");
          item.state = "removed";
          item.proof = proof;
          s.version++;
        });
      },
    };
  };
}
export function managedVoiceDiagnosticRoutes<T>(
  host: DiagnosticAuthority<T>,
  verify: (request: Request) => Promise<DiagnosticScope>,
) {
  const open = managedVoiceDiagnostics(host);
  return new Elysia().get("/voice/diagnostics", async ({ request, set }) => {
    set.headers["cache-control"] = "no-store";
    try {
      check(!new URL(request.url).search);
      return await open(await verify(request)).list();
    } catch {
      set.status = 403;
      return { error: "Denied" };
    }
  });
}
