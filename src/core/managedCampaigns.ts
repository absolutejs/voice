import {
  createHash,
  createPublicKey,
  createHmac,
  verify,
  timingSafeEqual,
} from "node:crypto";
import type { SQL, TransactionSQL } from "bun";
import { createProviderBudget } from "@absolutejs/billing/provider-budget";

export type CampaignActor = { tenant: string; actor: string };
export type CampaignCall = CampaignActor & {
  campaign: string;
  key: string;
  grant: string;
  recipient: string;
  purpose: string;
  consentRevision: string;
  to: string;
  from: string;
  zone: string;
  startHour: number;
  endHour: number;
  route: string;
  account: string;
  terms: string;
  instructions: string;
  expires: number;
  maximumSeconds: number;
  maximumMicros: number;
  budget: string;
  period: string;
};
export type CampaignReceipt = { providerId: string; requestDigest: string };
export type CampaignFinal = CampaignReceipt & {
  status: "completed" | "busy" | "no-answer" | "failed" | "canceled";
  actualMicros: number;
  seconds: number;
  evidence: string;
};
type Review = { operator: string; reason: string; evidence: string };
type Entry = {
  call: CampaignCall;
  digest: string;
  stage:
    | "queued"
    | "started"
    | "accepted"
    | "settled"
    | "canceled"
    | "no-effect";
  started?: number;
  receipt?: CampaignReceipt;
  final?: CampaignFinal;
  review?: Review;
  stop?: boolean;
  terminationRequested?: boolean;
};
type State = {
  operations?: History;
  entries: Entry[];
  closed: string[];
  inventory: { digest: string; keys: string[]; review: Review };
};
type Billing = Pick<
  ReturnType<typeof createProviderBudget>,
  "reserve" | "settle"
>;
export interface CampaignLedger<T> {
  // Serialize the entire tenant. Changes and Billing must commit together. Never retry the callback.
  transaction<R>(
    tenant: string,
    fn: (
      tx: T,
      billing: Billing,
      state: State | undefined,
      save: (next: State) => void,
    ) => Promise<R>,
  ): Promise<R>;
}
export const campaignLedgerDDL = `CREATE TABLE IF NOT EXISTS voice_campaign_ledger_v1(tenant_hash text primary key,revision bigint not null default 0,protected_state text);`;
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Campaign operation blocked");
}
const hash = (x: unknown) =>
  createHash("sha256").update(JSON.stringify(x)).digest("hex");
const id = (s: unknown) =>
  typeof s === "string" &&
  s.trim() === s &&
  s.length > 0 &&
  s.length <= 256 &&
  !/[\x00-\x1f]/.test(s);
const positive = (v: number) => Number.isSafeInteger(v) && v > 0;
export function postgresCampaignLedger(
  db: SQL,
  codec: {
    seal: (context: string, text: string) => Promise<string>;
    open: (context: string, box: string) => Promise<string>;
  },
  schema = "billing_provider",
): CampaignLedger<TransactionSQL> {
  return {
    async transaction<R>(
      tenant: string,
      fn: (
        tx: TransactionSQL,
        billing: Billing,
        state: State | undefined,
        save: (next: State) => void,
      ) => Promise<R>,
    ) {
      const key = hash(["campaign", tenant]);
      return (await db.begin(async (tx) => {
        await tx`INSERT INTO voice_campaign_ledger_v1(tenant_hash) VALUES(${key}) ON CONFLICT DO NOTHING`;
        const [row] =
          await tx`SELECT revision::text,protected_state FROM voice_campaign_ledger_v1 WHERE tenant_hash=${key} FOR UPDATE`;
        const revision = BigInt(row.revision);
        check(
          revision === 0n
            ? row.protected_state === null
            : !!row.protected_state,
        );
        const state =
          revision === 0n
            ? undefined
            : (JSON.parse(
                await codec.open(key + "/" + revision, row.protected_state),
              ) as State);
        if (revision)
          check(
            state &&
              Array.isArray(state.entries) &&
              state.inventory &&
              state.entries.every(
                (e) =>
                  e.call.tenant === tenant &&
                  hash(normalize(e.call)) === e.digest,
              ),
          );
        const query = async (q: string, args: readonly unknown[]) => ({
          rows: (await tx.unsafe(q, [...args] as never[])) as unknown as Record<
            string,
            unknown
          >[],
        });
        const billing = createProviderBudget(
          { query, transaction: (run) => run({ query }) },
          schema,
        );
        let next: State | undefined;
        const result = await fn(tx, billing, state, (s) => {
          next = s;
        });
        if (next) {
          const context = key + "/" + (revision + 1n),
            raw = JSON.stringify(next);
          check(Buffer.byteLength(raw) <= 16 * 1024 * 1024);
          const box = await codec.seal(context, raw);
          check(
            typeof box === "string" &&
              box.length > 0 &&
              box !== raw &&
              (await codec.open(context, box)) === raw,
          );
          await tx`UPDATE voice_campaign_ledger_v1 SET revision=revision+1,protected_state=${box} WHERE tenant_hash=${key}`;
        }
        return result;
      })) as R;
    },
  };
}

type Operation =
  | "policy"
  | "webhook"
  | "supervise"
  | "adopt"
  | "enqueue"
  | "dispatch"
  | "inspect"
  | "cancel"
  | "lookup"
  | "review"
  | "terminate";
export interface CampaignGateway {
  // Submit synchronously starts exactly one bounded request with no hidden retry.
  submit(
    call: CampaignCall,
    digest: string,
    signal: AbortSignal,
  ): Promise<CampaignReceipt>;
  lookup(
    call: CampaignCall,
    receipt: CampaignReceipt,
  ): Promise<CampaignFinal | undefined>;
  terminate?(call: CampaignCall, receipt: CampaignReceipt): Promise<void>;
}
export interface CampaignHost<T> {
  ledger: CampaignLedger<T>;
  identity(): Promise<CampaignActor>;
  authorize(
    tx: T,
    who: CampaignActor,
    op: Operation,
    detail: unknown,
  ): Promise<boolean>;
  // Lock current authorization, enrollment, grant and suppression through dispatch.
  permission(
    tx: T,
    call: CampaignCall,
    digest: string,
  ): Promise<{
    consentRevision: string;
    recipient: string;
    to: string;
    purpose: string;
    allowed: true;
    unsuppressed: true;
    windowOpen: true;
    capEnforced: true;
    validUntil: number;
  }>;
  review(
    tx: T,
    who: CampaignActor,
    detail: unknown,
    proof: Review,
  ): Promise<boolean>;
  gateway: CampaignGateway;
  operations: VoiceOperations;
  maxConcurrent: number;
  maxStartsPerMinute: number;
}
const fields = [
  "tenant",
  "actor",
  "campaign",
  "key",
  "grant",
  "recipient",
  "purpose",
  "consentRevision",
  "to",
  "from",
  "zone",
  "route",
  "account",
  "terms",
  "instructions",
  "budget",
  "period",
] as const;
function normalize(input: CampaignCall) {
  const c = structuredClone(input);
  check(
    fields.every((k) => Object.hasOwn(c, k) && id(c[k])) &&
      Object.keys(c).length === fields.length + 5,
  );
  check([c.to, c.from].every((x) => /^\+[1-9]\d{6,14}$/.test(x)));
  check(
    positive(c.maximumSeconds) &&
      c.maximumSeconds <= 3600 &&
      positive(c.maximumMicros) &&
      positive(c.expires),
  );
  check(
    Number.isInteger(c.startHour) &&
      Number.isInteger(c.endHour) &&
      c.startHour >= 0 &&
      c.endHour <= 24 &&
      c.startHour < c.endHour,
  );
  return Object.fromEntries(
    Object.entries(c).sort(([a], [b]) => (a < b ? -1 : 1)),
  ) as CampaignCall;
}
function windowOpen(c: CampaignCall, now: number) {
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: c.zone,
      hourCycle: "h23",
      hour: "2-digit",
    }).format(now),
  );
  return hour >= c.startHour && hour < c.endHour;
}
const request = (e: Entry) => ({
  scope: e.call.budget,
  period: e.call.period,
  id: hash(["voice", e.call.tenant, e.call.key]),
  requestDigest: e.digest,
  maximumMicros: e.call.maximumMicros,
});
const active = (e: Entry) => e.stage === "started" || e.stage === "accepted";
const grants = new WeakMap<CampaignCall, string>();
function authorized(c: CampaignCall, d: string) {
  const g = grants.get(c);
  grants.delete(c);
  return typeof d === "string" && g === d;
}
function ending(c: CampaignCall, r: CampaignReceipt) {
  return authorized(c, hash(r));
}
export type CampaignPolicy =
  | {
      kind: "consent";
      to: string;
      recipient: string;
      purpose: string;
      version: string;
      allowed: boolean;
      expires: number;
      zone: string;
      startHour: number;
      endHour: number;
    }
  | { kind: "dnc"; to: string; blocked: boolean; expires: number }
  | {
      kind: "terms";
      account: string;
      route: Carrier;
      version: string;
      from: string;
      instructions: string;
      budget: string;
      period: string;
      maximumSeconds: number;
      maximumMicros: number;
      expires: number;
      bindingAllInUSD: true;
    }
  | { kind: "revoke-terms"; account: string; route: Carrier; version: string }
  | { kind: "grant"; call: CampaignCall }
  | { kind: "revoke-grant"; grant: string };
type Decision = { change: CampaignPolicy; review: Review; at: number };
type History = {
  log: Decision[];
  hooks: { key: string; fingerprint: string; digest: string }[];
  cursors: Record<string, number>;
  completed: string[];
  migration?: Review;
};
function history(s: State): History {
  check(s.operations);
  return s.operations;
}
function initialize(s: State): History {
  return (s.operations = { log: [], hooks: [], cursors: {}, completed: [] });
}
function validatePolicy(p: CampaignPolicy, tenant: string) {
  const phone = (x: string) =>
    typeof x === "string" && /^\+[1-9]\d{6,14}$/.test(x);
  switch (p.kind) {
    case "consent":
      check(
        phone(p.to) &&
          id(p.version) &&
          id(p.purpose) &&
          id(p.recipient) &&
          typeof p.allowed === "boolean" &&
          positive(p.expires) &&
          id(p.zone) &&
          Number.isInteger(p.startHour) &&
          Number.isInteger(p.endHour) &&
          p.startHour >= 0 &&
          p.endHour <= 24 &&
          p.startHour < p.endHour,
      );
      break;
    case "dnc":
      check(
        phone(p.to) && typeof p.blocked === "boolean" && positive(p.expires),
      );
      break;
    case "terms":
      check(
        phone(p.from) &&
          id(p.instructions) &&
          id(p.budget) &&
          id(p.period) &&
          positive(p.maximumMicros) &&
          positive(p.maximumSeconds) &&
          p.maximumSeconds <= 3600 &&
          p.bindingAllInUSD === true &&
          positive(p.expires) &&
          p.expires > Date.now(),
      );
    // fall through
    case "revoke-terms":
      check(
        ["twilio", "telnyx", "plivo"].includes(p.route) &&
          id(p.account) &&
          id(p.version),
      );
      break;
    case "grant":
      check(normalize(p.call).tenant === tenant);
      break;
    case "revoke-grant":
      check(id(p.grant));
      break;
    default:
      throw Error("Unknown policy");
  }
}
function current(s: State, c: CampaignCall) {
  const events = history(s).log;
  let consent = false,
    clear = false,
    pricing = false,
    grant = false;
  const now = Date.now();
  for (const { change: p } of events) {
    switch (p.kind) {
      case "consent":
        if (
          p.to === c.to &&
          p.recipient === c.recipient &&
          p.purpose === c.purpose
        ) {
          consent =
            p.allowed &&
            p.version === c.consentRevision &&
            p.expires > now &&
            p.zone === c.zone &&
            p.startHour === c.startHour &&
            p.endHour === c.endHour;
          grant = false;
        }
        break;
      case "dnc":
        if (p.to === c.to) {
          clear = !p.blocked && p.expires > now;
          grant = false;
        }
        break;
      case "terms":
        if (p.account === c.account && p.route === c.route) {
          pricing =
            p.version === c.terms &&
            p.expires > now &&
            p.maximumMicros === c.maximumMicros &&
            p.maximumSeconds === c.maximumSeconds &&
            p.from === c.from &&
            p.instructions === c.instructions &&
            p.budget === c.budget &&
            p.period === c.period;
          grant = false;
        }
        break;
      case "revoke-terms":
        if (
          p.route === c.route &&
          p.account === c.account &&
          p.version === c.terms
        )
          pricing = false;
        break;
      case "grant":
        if (p.call.grant === c.grant)
          grant = hash(normalize(p.call)) === hash(normalize(c));
        break;
      case "revoke-grant":
        if (p.grant === c.grant) grant = false;
        break;
    }
  }
  return consent && clear && pricing && grant && c.expires > now;
}
function applyChange(
  s: State,
  p: CampaignPolicy,
  proof: Review,
  tenant: string,
) {
  const log = history(s).log;
  validatePolicy(p, tenant);
  for (const { change: x } of log) {
    if (
      p.kind === "consent" &&
      x.kind === "consent" &&
      p.to === x.to &&
      p.recipient === x.recipient &&
      p.purpose === x.purpose
    )
      check(p.version !== x.version);
    if (
      p.kind === "terms" &&
      (x.kind === "terms" || x.kind === "revoke-terms") &&
      p.account === x.account &&
      p.route === x.route
    )
      check(p.version !== x.version);
    if (p.kind === "grant") {
      if (x.kind === "grant")
        check(p.call.grant !== x.call.grant && p.call.key !== x.call.key);
      if (x.kind === "revoke-grant") check(p.call.grant !== x.grant);
    }
  }
  if (p.kind === "grant")
    check(
      !s.inventory.keys.includes(hash(p.call.key)) &&
        !s.closed.includes(p.call.campaign) &&
        !s.entries.some(
          (e) => e.call.key === p.call.key || e.call.grant === p.call.grant,
        ),
    );
  log.push({ change: p, review: proof, at: Date.now() });
  if (p.kind === "grant") check(current(s, p.call));
}
function invalidate(s: State) {
  const pending: Entry[] = [];
  for (const e of s.entries) {
    if (e.stage !== "queued" && !active(e)) continue;
    if (current(s, e.call)) continue;
    if (e.stage === "queued") e.stage = "canceled";
    else {
      e.stop = true;
      pending.push(e);
    }
  }
  return pending;
}
const profilesById = new WeakMap<CampaignGateway, string>();
const profiles = new WeakMap<
  CampaignGateway,
  (call: CampaignCall) => boolean
>();
const liveGateways = new WeakSet<CampaignGateway>();
const verifiedCampaigns = new WeakSet<object>();
export function isLiveCampaignAuthority(value: object) {
  return verifiedCampaigns.has(value);
}
const builtins = new WeakSet<CampaignGateway>();
const fixtures = new WeakSet<CampaignGateway>();
export type VoiceOperations = {
  alert: (incident: {
    tenant: string;
    digest: string;
    reason: "unresolved" | "late" | "termination" | "overrun";
    id: string;
  }) => Promise<void>;
  overdueMs: number;
};

const running = new Map<string, AbortController>();
export function managedVoiceCampaigns<T>(host: CampaignHost<T>) {
  const gateway = host.gateway;
  const matches = (c: CampaignCall) =>
    profiles.get(gateway)?.(c) ?? fixtures.has(gateway);
  check(
    host.operations &&
      positive(host.operations.overdueMs) &&
      host.operations.overdueMs <= 86400000 &&
      typeof host.operations.alert === "function",
  );
  check(builtins.has(gateway) || fixtures.has(gateway));
  check(positive(host.maxConcurrent) && positive(host.maxStartsPerMinute));
  async function run<R>(
    op: Operation,
    key: string,
    detail: unknown,
    fn: (ctx: {
      tx: T;
      who: CampaignActor;
      billing: Billing;
      s: State;
      e: Entry | undefined;
      save: (s: State) => void;
    }) => Promise<R>,
    tenant?: string,
  ) {
    try {
      const who = structuredClone(await host.identity());
      check(
        id(who.tenant) &&
          id(who.actor) &&
          (!tenant || who.tenant === tenant) &&
          id(key),
      );
      return await host.ledger.transaction(
        who.tenant,
        async (tx, billing, state, save) => {
          check(op === "adopt" ? !state : state);
          const s = state ?? {
            closed: [],
            entries: [],
            inventory: {
              digest: "",
              keys: [],
              review: { operator: "", reason: "", evidence: "" },
            },
          };
          const e = s.entries.find((x) => x.call.key === key);
          check(
            (await host.authorize(
              tx,
              structuredClone(who),
              op,
              structuredClone({ key, entry: e, detail }),
            )) === true,
          );
          return structuredClone(await fn({ tx, billing, who, s, e, save }));
        },
      );
    } catch {
      throw Error("Campaign operation blocked or unresolved");
    }
  }
  async function allow(tx: T, c: CampaignCall, digest: string, s: State) {
    check(matches(c) && current(s, c));
    const a = await host.permission(tx, structuredClone(c), digest);
    const now = Date.now();
    check(
      current(s, c) &&
        a.allowed === true &&
        a.unsuppressed === true &&
        a.capEnforced === true &&
        a.windowOpen === true &&
        a.to === c.to &&
        a.recipient === c.recipient &&
        a.consentRevision === c.consentRevision &&
        a.purpose === c.purpose &&
        positive(a.validUntil) &&
        now < Math.min(c.expires, a.validUntil) &&
        windowOpen(c, now),
    );
  }
  async function audit(
    tx: T,
    who: CampaignActor,
    detail: unknown,
    proof: Review,
  ) {
    check(
      who.actor === proof.operator &&
        id(proof.reason) &&
        id(proof.evidence) &&
        (await host.review(
          tx,
          structuredClone(who),
          structuredClone(detail),
          structuredClone(proof),
        )) === true,
    );
  }
  function unique(s: State, e: Entry, r: CampaignReceipt) {
    check(
      r.requestDigest === e.digest &&
        id(r.providerId) &&
        !s.entries.some(
          (x) =>
            x !== e &&
            x.call.account === e.call.account &&
            x.call.route === e.call.route &&
            x.receipt?.providerId === r.providerId,
        ),
    );
  }
  async function terminate(tenant: string, key: string) {
    if (!gateway.terminate) throw Error("Termination unavailable");
    const pending = await run(
      "terminate",
      key,
      null,
      async ({ e, s, save }) => {
        if (
          !e?.stop ||
          e.stage !== "accepted" ||
          !e.receipt ||
          !matches(e.call) ||
          e.terminationRequested
        )
          return;
        e.terminationRequested = true;
        save(s);
        return { call: e.call, receipt: e.receipt };
      },
      tenant,
    );
    if (pending) grants.set(pending.call, hash(pending.receipt));
    if (pending)
      await gateway.terminate(pending.call, pending.receipt).catch(() => {
        throw Error("Termination unresolved");
      });
  }
  async function stopAffected(tenant: string, entries: Entry[]) {
    for (const e of entries) running.get(request(e).id)?.abort();
    const failed: string[] = [];
    for (const e of entries)
      if (e.stage === "accepted") {
        try {
          await terminate(tenant, e.call.key);
        } catch {
          failed.push(e.digest);
        }
      }
    return failed;
  }
  const api = {
    async upgradeInventory() {
      return run(
        "policy",
        "inventory",
        { action: "inventory" },
        async ({ s }) => {
          check(!s.operations);
          return { digest: hash(s), records: s.entries.length };
        },
      );
    },
    async upgrade(
      input: { digest: string; writersStopped: true },
      review: Review,
    ) {
      const inventory = structuredClone(input),
        proof = structuredClone(review);
      const result = await run(
        "policy",
        "inventory",
        { action: "upgrade", inventory },
        async ({ s, tx, who, save }) => {
          check(
            !s.operations &&
              inventory.writersStopped === true &&
              inventory.digest === hash(s),
          );
          await audit(
            tx,
            who,
            { action: "upgrade", tenant: who.tenant, inventory },
            proof,
          );
          initialize(s).migration = proof;
          const affected = invalidate(s);
          save(s);
          return { tenant: who.tenant, affected };
        },
      );
      return stopAffected(result.tenant, result.affected);
    },
    async decisions(after: number) {
      check(Number.isSafeInteger(after) && after >= 0);
      return run(
        "policy",
        "history",
        { action: "read", after },
        async ({ s }) => history(s).log.slice(after, after + 100),
      );
    },
    async policyRevision() {
      return run(
        "policy",
        "history",
        null,
        async ({ s }) => history(s).log.length,
      );
    },
    async change(expected: number, input: CampaignPolicy, review: Review) {
      const p = structuredClone(input),
        proof = structuredClone(review);
      const result = await run(
        "policy",
        "history",
        { p, expected },
        async ({ s, tx, who, save }) => {
          check(history(s).log.length === expected);
          await audit(tx, who, { tenant: who.tenant, expected, p }, proof);
          applyChange(s, p, proof, who.tenant);
          const affected = invalidate(s);
          save(s);
          return { tenant: who.tenant, affected };
        },
      );
      return {
        revision: expected + 1,
        terminationFailures: await stopAffected(result.tenant, result.affected),
      };
    },
    async ingest(request: Request) {
      try {
        const read = hookReaders.get(gateway);
        check(read);
        const event = await read(request);
        const key = await run(
          "webhook",
          event.key,
          event,
          async ({ s, save }) => {
            const hooks = history(s).hooks,
              prior = hooks.find((x) => x.key === event.key);
            const entry = s.entries.find(
              (e) =>
                e.call.route === event.route &&
                e.call.account === event.account &&
                e.receipt?.providerId === event.providerId,
            );
            check(entry);
            if (prior)
              check(
                prior.fingerprint === event.fingerprint &&
                  prior.digest === entry.digest,
              );
            else {
              hooks.push({
                key: event.key,
                fingerprint: event.fingerprint,
                digest: entry.digest,
              });
              save(s);
            }
            return { duplicate: !!prior, digest: entry.digest };
          },
          event.tenant,
        );
        return key;
      } catch {
        throw Error("Carrier notification rejected");
      }
    },
    async sweep(
      tenant: string,
      signal?: AbortSignal,
      reauthorize?: () => Promise<void>,
    ) {
      check(id(tenant) && !signal?.aborted);
      await reauthorize?.();
      const batch = await run(
        "supervise",
        "sweep",
        null,
        async ({ s, save }) => {
          const ops = history(s),
            affected = invalidate(s);
          const entries = s.entries.filter(
            (e) =>
              matches(e.call) &&
              (active(e) ||
                (e.final &&
                  (e.final.actualMicros > e.call.maximumMicros ||
                    e.final.seconds > e.call.maximumSeconds))),
          );
          const profile = profilesById.get(gateway) ?? "fixture";
          const start =
            (ops.cursors[profile] ?? 0) % Math.max(entries.length, 1);
          const work = [
            ...entries.slice(start),
            ...entries.slice(0, start),
          ].slice(0, 25);
          ops.cursors[profile] = start + work.length;
          save(s);
          return { work, affected };
        },
        tenant,
      );
      check(!signal?.aborted);
      await reauthorize?.();
      const failures = await stopAffected(tenant, batch.affected);
      let unresolved = 0;
      for (const entry of batch.work) {
        check(!signal?.aborted);
        await reauthorize?.();
        let e = entry;
        if (e.stage === "accepted")
          try {
            e = await api.reconcile(e.call.key, tenant);
          } catch {
            /* Preserve the claim for the next authorized lookup. */
          }
        if (active(e)) unresolved++;
        const reason:
          | "overrun"
          | "termination"
          | "unresolved"
          | "late"
          | undefined = e.final
          ? e.final.actualMicros > e.call.maximumMicros ||
            e.final.seconds > e.call.maximumSeconds
            ? "overrun"
            : undefined
          : e.stop
            ? "termination"
            : e.stage === "started"
              ? "unresolved"
              : Date.now() - e.started! >= host.operations.overdueMs
                ? "late"
                : undefined;
        if (reason) {
          const incident = {
            tenant,
            digest: e.digest,
            reason,
            id: hash([tenant, e.digest, reason]),
          } as const;
          await host.operations.alert(incident);
        }
      }
      return {
        checked: batch.work.length,
        unresolved,
        terminationFailures: failures,
      };
    },
    scheduleTask(tenant: string, schedule: string) {
      check(id(tenant) && id(schedule));
      type Occ = {
        tenant: string;
        id: string;
        key: string;
        configuration: string;
        generation: number;
        due: number;
        expires: number;
      };
      function binding(o: Occ) {
        check(o.tenant === tenant && o.id === schedule);
        return hash([
          "voice-reconciliation",
          tenant,
          schedule,
          o.key,
          o.configuration,
          o.generation,
          o.due,
          o.expires,
        ]);
      }
      return {
        prepare: async (o: Occ) => binding(o),
        async execute(
          o: Occ & {
            input: string;
            signal: AbortSignal;
            authorize(): Promise<void>;
          },
        ) {
          const digest = binding(o);
          check(o.input === digest);
          await api.sweep(tenant, o.signal, () => o.authorize());
          await o.authorize();
          check(!o.signal.aborted);
          await run(
            "supervise",
            digest,
            null,
            async ({ s, save }) => {
              const ops = history(s);
              if (!ops.completed.includes(digest)) {
                ops.completed.push(digest);
                ops.completed = ops.completed.slice(-1024);
                save(s);
              }
            },
            tenant,
          );
        },
        async lookup(
          o: Occ & { input: string },
        ): Promise<"complete" | "unknown"> {
          const digest = binding(o);
          check(o.input === digest);
          return run(
            "supervise",
            digest,
            null,
            async ({ s }): Promise<"complete" | "unknown"> =>
              history(s).completed.includes(digest) ? "complete" : "unknown",
            tenant,
          );
        },
      };
    },

    adopt(
      inventory: { digest: string; keys: string[]; writersStopped: true },
      proof: Review,
    ) {
      const i = structuredClone(inventory),
        p = structuredClone(proof);
      return run("adopt", "inventory", i, async ({ tx, who, s, save }) => {
        check(
          i.writersStopped === true &&
            /^[a-f0-9]{64}$/.test(i.digest) &&
            i.keys.every(id) &&
            new Set(i.keys).size === i.keys.length,
        );
        await audit(tx, who, i, p);
        initialize(s);
        s.inventory = {
          digest: i.digest,
          keys: i.keys.map((k) => hash(k)),
          review: p,
        };
        save(s);
      });
    },
    enqueue(input: CampaignCall) {
      const c = normalize(input),
        digest = hash(c);
      return run("enqueue", c.key, c, async ({ tx, who, s, e, save }) => {
        check(who.actor === c.actor && who.tenant === c.tenant);
        if (e) {
          check(e.digest === digest);
          return e;
        }
        check(
          !s.inventory.keys.includes(hash(c.key)) &&
            !s.closed.includes(c.campaign) &&
            !s.entries.some((x) => x.call.grant === c.grant),
        );
        await allow(tx, c, digest, s);
        const entry: Entry = { call: c, digest, stage: "queued" };
        s.entries.push(entry);
        save(s);
        return entry;
      });
    },
    inspect(key: string) {
      return run("inspect", key, null, async ({ e }) => e);
    },
    async dispatch(key: string) {
      const claim = await run(
        "dispatch",
        key,
        null,
        async ({ tx, billing, e, s, save }) => {
          check(e);
          if (e.stage !== "queued") return { existing: e };
          check(!s.closed.includes(e.call.campaign));
          check(
            s.entries.filter(active).length < host.maxConcurrent &&
              s.entries.filter(
                (x) =>
                  x.started !== undefined && x.started > Date.now() - 60000,
              ).length < host.maxStartsPerMinute,
          );
          check(!s.entries.some((x) => active(x) && x.call.to === e.call.to));
          await allow(tx, e.call, e.digest, s);
          check((await billing.reserve(request(e))) === true);
          e.stage = "started";
          e.started = Date.now();
          save(s);
          return { entry: e };
        },
      );
      if (claim.existing) return claim.existing;
      const { call, digest } = claim.entry!,
        controller = new AbortController(),
        token = request(claim.entry!).id;
      running.set(token, controller);
      let reply: Promise<CampaignReceipt | undefined> | undefined;
      try {
        // The start and budget are durable before this second transaction. Keep authorization
        // locked through initiation only. A commit error here never makes the claim runnable.
        await run(
          "dispatch",
          key,
          digest,
          async ({ tx, e, s }) => {
            check(
              e?.stage === "started" &&
                !e.stop &&
                e.digest === digest &&
                !s.closed.includes(call.campaign),
            );
            await allow(tx, call, digest, s);
            check(
              Date.now() - e.started! < 15000 &&
                Date.now() >= e.started! &&
                !controller.signal.aborted,
            );
            const outbound = structuredClone(call);
            grants.set(outbound, digest);
            reply = gateway
              .submit(outbound, digest, controller.signal)
              .catch(() => undefined);
          },
          call.tenant,
        );
        const r = structuredClone(await reply);
        check(r);
        const accepted = await run(
          "lookup",
          key,
          r,
          async ({ e, s, save }) => {
            check(e?.stage === "started" && e.digest === digest);
            unique(s, e, r);
            e.receipt = {
              providerId: r.providerId,
              requestDigest: r.requestDigest,
            };
            e.stage = "accepted";
            save(s);
            return e;
          },
          call.tenant,
        );
        if (accepted.stop) await terminate(call.tenant, key);
        return accepted;
      } catch {
        throw Error("Campaign call unresolved. Reconcile before proceeding");
      } finally {
        running.delete(token);
      }
    },
    async stopCall(key: string, tenant: string, providerId: string) {
      const entry = await run(
        "cancel",
        key,
        { providerId },
        async ({ s, e, save }) => {
          check(e && e.receipt?.providerId === providerId);
          if (active(e)) e.stop = true;
          save(s);
          return e;
        },
        tenant,
      );
      return stopAffected(tenant, [entry]);
    },
    async cancel(campaign: string) {
      const batch = await run(
        "cancel",
        campaign,
        { campaign },
        async ({ who, s, save }) => {
          if (!s.closed.includes(campaign)) s.closed.push(campaign);
          const entries = s.entries.filter((e) => e.call.campaign === campaign);
          for (const e of entries) {
            if (e.stage === "queued") e.stage = "canceled";
            if (active(e)) e.stop = true;
          }
          save(s);
          return { tenant: who.tenant, entries: entries.filter(active) };
        },
      );
      for (const e of batch.entries) running.get(request(e).id)?.abort();
      const results = await Promise.allSettled(
        batch.entries.map((e) => terminate(batch.tenant, e.call.key)),
      );
      return {
        unresolved: batch.entries.map((e) => e.call.key),
        terminationFailures: results.filter((x) => x.status === "rejected")
          .length,
      };
    },
    async reconcile(key: string, expectedTenant?: string) {
      const prior = await run(
        "lookup",
        key,
        null,
        async ({ e }) => {
          check(e);
          return e;
        },
        expectedTenant,
      );
      if (prior.stage !== "accepted" || !prior.receipt) return prior;
      if (prior.stop) await terminate(prior.call.tenant, key).catch(() => {});
      const f = structuredClone(
        await gateway
          .lookup(structuredClone(prior.call), structuredClone(prior.receipt))
          .catch(() => {
            throw Error("Carrier lookup unavailable");
          }),
      );
      if (!f) return prior;
      check(
        f.requestDigest === prior.digest &&
          f.providerId === prior.receipt.providerId &&
          id(f.evidence) &&
          ["completed", "failed", "canceled", "busy", "no-answer"].includes(
            f.status,
          ) &&
          positive(f.seconds + 1) &&
          positive(f.actualMicros + 1) &&
          Number.isSafeInteger(f.seconds) &&
          Number.isSafeInteger(f.actualMicros),
      );
      return run(
        "lookup",
        key,
        f,
        async ({ billing, s, e, save }) => {
          check(
            e?.stage === "accepted" &&
              e.digest === prior.digest &&
              e.receipt?.providerId === f.providerId,
          );
          await billing.settle(request(e), "fulfilled", f.actualMicros);
          const {
            providerId,
            requestDigest,
            status,
            seconds,
            actualMicros,
            evidence,
          } = f;
          e.final = {
            providerId,
            requestDigest,
            status,
            seconds,
            actualMicros,
            evidence,
          };
          e.stage = "settled";
          save(s);
          return e;
        },
        prior.call.tenant,
      );
    },
    review(
      key: string,
      decision: {
        stopped: true;
        digest: string;
        outcome: "no-effect" | CampaignReceipt;
      },
      proof: Review,
    ) {
      const d = structuredClone(decision),
        p = structuredClone(proof);
      return run("review", key, d, async ({ who, tx, billing, s, e, save }) => {
        check(
          e?.stage === "started" &&
            d.stopped === true &&
            d.digest === e.digest &&
            !running.has(request(e).id),
        );
        await audit(tx, who, { entry: e, decision: d }, p);
        if (d.outcome === "no-effect") {
          await billing.settle(request(e), "rejected", 0);
          e.stage = "no-effect";
        } else {
          unique(s, e, d.outcome);
          e.receipt = {
            providerId: d.outcome.providerId,
            requestDigest: d.outcome.requestDigest,
          };
          e.stage = "accepted";
        }
        e.review = p;
        save(s);
        return e;
      });
    },
  };
  if (liveGateways.has(gateway)) {
    verifiedCampaigns.add(api);
    Object.freeze(api);
  }
  return api;
}

type Carrier = "twilio" | "telnyx" | "plivo";
type Authority = {
  carrier: Carrier;
  account: string;
  credential: string;
  terms: string;
  expires: number;
  // An operator-reviewed call-control configuration or HTTPS answer endpoint.
  instructions: string;
  tenant: string;
  from: string;
  maximumSeconds: number;
  maximumMicros: number;
  bindingAllInCeiling: true;
  // Trusted adapter to the independent, authenticated account and billing record.
  evidence(
    call: CampaignCall,
    r: CampaignReceipt,
  ): Promise<
    | (CampaignFinal & {
        account: string;
        from: string;
        to: string;
        route: string;
        currency: "USD";
        allCharges: true;
      })
    | undefined
  >;
  active(
    call: CampaignCall,
    r: CampaignReceipt,
  ): Promise<
    | {
        providerId: string;
        account: string;
        state: "queued" | "connected";
        callId: string;
      }
    | undefined
  >;
};
type Transport = (url: string, options: RequestInit) => Promise<Response>;
function requireValue(ok: unknown): asserts ok {
  if (!ok) throw Error("Unverified carrier evidence");
}
const uuid = (s: string) =>
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(s);
export const valid = (p: Carrier, x: unknown): x is string =>
  typeof x === "string" &&
  (p === "twilio"
    ? /^CA[a-fA-F0-9]{32}$/.test(x)
    : p === "telnyx"
      ? /^v[0-9]:[A-Za-z0-9_+=/-]{8,200}$/.test(x)
      : uuid(x));
export async function json(response: Response) {
  const reader = response.body?.getReader();
  requireValue(reader);
  const bytes = new Uint8Array(65536);
  let offset = 0;
  try {
    for (let i = 0; i < 1024; i++) {
      const { done, value } = await reader.read();
      if (done)
        return JSON.parse(
          new TextDecoder("utf8", { fatal: true }).decode(
            bytes.subarray(0, offset),
          ),
        );
      requireValue(value.length + offset <= bytes.length);
      bytes.set(value, offset);
      offset += value.length;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  throw Error("Carrier response limit");
}
export function voiceCarrierGateway(
  input: VerifiedOptions &
    (
      | { synthetic: true; transport: Transport }
      | { synthetic?: false; transport?: never }
    ),
): CampaignGateway {
  const options = {
    ...input,
    ...lookupSource(
      input,
      input.synthetic ? input.transport : globalThis.fetch,
    ),
  };
  const gateway = makeGateway(options);
  const { account, carrier, tenant, terms, from, instructions } = options;
  profilesById.set(
    gateway,
    hash([tenant, carrier, account, terms, from, instructions]),
  );
  profiles.set(
    gateway,
    (c) =>
      c.tenant === tenant &&
      c.account === account &&
      c.route === carrier &&
      c.terms === terms &&
      c.from === from &&
      c.instructions === instructions,
  );
  hookReaders.set(gateway, webhookReader(input));
  if (!input.synthetic) liveGateways.add(gateway);
  builtins.add(gateway);
  return Object.freeze(gateway);
}
export function syntheticCampaignGateway(
  options: Authority & { synthetic: true; transport: Transport },
) {
  check(options.synthetic === true);
  const gateway = makeGateway(options);
  fixtures.add(gateway);
  return gateway;
}
function makeGateway(
  options: Authority & { webhookURL?: string } & (
      | { synthetic: true; transport: Transport }
      | { synthetic?: false; transport?: never }
    ),
): CampaignGateway {
  const {
    carrier: p,
    account,
    credential,
    webhookURL,
    terms,
    expires,
    instructions,
    tenant,
    from,
    maximumSeconds,
    maximumMicros,
    bindingAllInCeiling,
    evidence,
    active,
  } = options;
  requireValue(
    ["twilio", "telnyx", "plivo"].includes(p) &&
      typeof credential === "string" &&
      /^[!-~]{1,512}$/.test(credential) &&
      /^[a-zA-Z0-9_-]{1,128}$/.test(account) &&
      bindingAllInCeiling === true &&
      Number.isSafeInteger(expires) &&
      Number.isSafeInteger(maximumMicros) &&
      Number.isSafeInteger(maximumSeconds),
  );
  if (p === "twilio") requireValue(/^AC[a-fA-F0-9]{32}$/.test(account));
  if (p === "telnyx") requireValue(/^\d{1,32}$/.test(instructions));
  else {
    const u = new URL(instructions);
    requireValue(
      u.protocol === "https:" &&
        !u.username &&
        !u.password &&
        !u.search &&
        !u.hash &&
        u.href === instructions,
    );
  }
  requireValue(typeof evidence === "function" && typeof active === "function");
  if (options.synthetic !== true) requireValue(options.transport === undefined);
  const send: Transport =
    options.synthetic === true ? options.transport : globalThis.fetch;
  requireValue(
    typeof send === "function" &&
      (!options.synthetic || send !== globalThis.fetch),
  );
  const base =
    p === "twilio"
      ? "https://api.twilio.com/2010-04-01/Accounts/" + account + "/Calls"
      : p === "telnyx"
        ? "https://api.telnyx.com/v2/calls"
        : "https://api.plivo.com/v1/Account/" + account + "/";
  const headers = {
    authorization:
      p === "telnyx"
        ? "Bearer " + credential
        : "Basic " + Buffer.from(account + ":" + credential).toString("base64"),
    "content-type":
      p === "twilio" ? "application/x-www-form-urlencoded" : "application/json",
  };
  function match(c: CampaignCall) {
    requireValue(
      c.route === p &&
        c.tenant === tenant &&
        c.account === account &&
        c.from === from &&
        c.terms === terms &&
        c.instructions === instructions &&
        /^\+[1-9]\d{6,14}$/.test(c.to) &&
        /^\+[1-9]\d{6,14}$/.test(c.from),
    );
  }
  // Only the managed runtime can supply the dispatch capability.
  return {
    async submit(c, digest, signal) {
      match(c);
      requireValue(
        authorized(c, digest) &&
          hash(c) === digest &&
          !signal.aborted &&
          Date.now() < Math.min(c.expires, expires) &&
          c.maximumMicros === maximumMicros &&
          c.maximumSeconds === maximumSeconds,
      );
      const body =
        p === "twilio"
          ? new URLSearchParams({
              From: from,
              To: c.to,
              Url: instructions,
              ...(webhookURL
                ? { StatusCallback: webhookURL, StatusCallbackMethod: "POST" }
                : {}),
              TimeLimit: String(maximumSeconds),
            }).toString()
          : JSON.stringify(
              p === "plivo"
                ? {
                    from,
                    to: c.to,
                    answer_url: instructions,
                    hangup_url: webhookURL,
                    hangup_method: "POST",
                    time_limit: maximumSeconds,
                  }
                : {
                    from,
                    to: c.to,
                    connection_id: instructions,
                    webhook_url: webhookURL,
                    time_limit_secs: maximumSeconds,
                    command_id: digest,
                  },
            );
      try {
        const res = await send(
          base + (p === "twilio" ? ".json" : p === "plivo" ? "Call/" : ""),
          {
            method: "POST",
            headers: { ...headers },
            body,
            redirect: "error",
            signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
          },
        );
        if (!res.ok || res.redirected) {
          void res.body?.cancel().catch(() => {});
          throw Error();
        }
        const result = await json(res);
        if (p === "twilio")
          requireValue(
            result.account_sid === account &&
              result.to === c.to &&
              result.from === c.from,
          );
        const providerId =
          p === "twilio"
            ? result.sid
            : p === "plivo"
              ? result.request_uuid
              : result.data?.call_control_id;
        requireValue(valid(p, providerId));
        return { providerId, requestDigest: digest };
      } catch {
        throw Error("Call submission unresolved");
      }
    },
    async lookup(c, r) {
      match(c);
      requireValue(valid(p, r.providerId));
      const f = await evidence(structuredClone(c), structuredClone(r));
      if (!f) return;
      requireValue(
        f.route === p &&
          f.account === account &&
          f.from === from &&
          f.to === c.to &&
          f.currency === "USD" &&
          f.allCharges === true &&
          f.providerId === r.providerId &&
          f.requestDigest === r.requestDigest,
      );
      const {
        providerId,
        requestDigest,
        status,
        actualMicros,
        seconds,
        evidence: ref,
      } = f;
      return {
        providerId,
        requestDigest,
        status,
        actualMicros,
        seconds,
        evidence: ref,
      };
    },
    async terminate(c, r) {
      match(c);
      requireValue(ending(c, r) && valid(p, r.providerId));
      const a = await active(structuredClone(c), structuredClone(r));
      requireValue(a);
      requireValue(
        a.providerId === r.providerId &&
          a.account === account &&
          (a.state === "connected" || a.state === "queued"),
      );
      const queued = a.state === "queued";
      if (p === "plivo") requireValue(uuid(a.callId));
      const path =
        p === "twilio"
          ? "/" + r.providerId + ".json"
          : p === "telnyx"
            ? "/" + encodeURIComponent(r.providerId) + "/actions/hangup"
            : queued
              ? "Request/" + r.providerId + "/"
              : "Call/" + a.callId + "/";
      const res = await send(base + path, {
        headers: { ...headers },
        method: p === "plivo" ? "DELETE" : "POST",
        body:
          p === "twilio"
            ? "Status=" + (queued ? "canceled" : "completed")
            : p === "telnyx"
              ? JSON.stringify({ command_id: r.requestDigest.slice(0, 32) })
              : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      void res.body?.cancel().catch(() => {});
      requireValue(res.ok && !res.redirected);
    },
  };
}

export type VoiceCarrierStatement = CampaignFinal & {
  tenant: string;
  account: string;
  route: string;
  from: string;
  to: string;
  currency: "USD";
  allCharges: true;
  hangupCause?: string;
  callId: string;
  terms: string;
  verifiedAt: number;
  carrierMicros: number;
};
type VerifiedSource = {
  webhookURL: string;
  // Base64 Ed25519 public key for Telnyx. Twilio and Plivo use account auth tokens.
  publicKey?: string;
  statement: (
    call: CampaignCall,
    receipt: CampaignReceipt,
  ) => Promise<VoiceCarrierStatement | undefined>;
  // Independent request UUID to call UUID verification for Plivo.
  plivoMapping?: (
    call: CampaignCall,
    receipt: CampaignReceipt,
  ) => Promise<string | undefined>;
};
type VerifiedOptions = Omit<Authority, "active" | "evidence"> & VerifiedSource;
type Hook = {
  tenant: string;
  account: string;
  route: Carrier;
  providerId: string;
  key: string;
  fingerprint: string;
};
const hookReaders = new WeakMap<
  CampaignGateway,
  (r: Request) => Promise<Hook>
>();
async function bodyBytes(r: Request) {
  const reader = r.body?.getReader();
  check(reader && Number(r.headers.get("content-length") ?? 0) <= 65536);
  const bytes = Buffer.alloc(65536);
  let offset = 0;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => reject(Error("Webhook timeout")), 5000);
  });
  try {
    for (let i = 0; i < 1024; i++) {
      const { value, done } = await Promise.race([reader.read(), deadline]);
      if (done) return bytes.subarray(0, offset);
      check(value.length + offset <= bytes.length);
      bytes.set(value, offset);
      offset += value.length;
    }
  } finally {
    clearTimeout(timeout);
    void reader.cancel().catch(() => {});
  }
  throw Error("Webhook limit");
}
function webhookReader(o: VerifiedOptions) {
  const {
    tenant,
    account,
    carrier: route,
    webhookURL,
    publicKey,
    credential,
  } = o;
  const url = new URL(webhookURL);
  check(
    url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.hash &&
      !url.search &&
      url.href === webhookURL,
  );
  const key =
    route === "telnyx"
      ? createPublicKey({
          format: "der",
          type: "spki",
          key: Buffer.concat([
            Buffer.from("302a300506032b6570032100", "hex"),
            Buffer.from(publicKey ?? "", "base64"),
          ]),
        })
      : undefined;
  return async (r: Request): Promise<Hook> => {
    check(r.url === webhookURL && r.method === "POST");
    const bytes = await bodyBytes(r);
    const type = r.headers.get("content-type")?.split(";")[0]?.trim();
    const h = (k: string) => r.headers.get(k) ?? "";
    let providerId: string, event: string;
    const raw = new TextDecoder("utf8", { fatal: true }).decode(bytes);
    if (route === "telnyx") {
      const stamp = h("telnyx-timestamp");
      check(
        type === "application/json" &&
          key &&
          /^\d{10}$/.test(stamp) &&
          Math.abs(Date.now() - Number(stamp) * 1000) <= 300000,
      );
      const sig = h("telnyx-signature-ed25519");
      check(
        /^[a-zA-Z0-9+/]{86}==$/.test(sig) &&
          verify(
            null,
            Buffer.concat([Buffer.from(stamp + "|"), bytes]),
            key,
            Buffer.from(sig, "base64"),
          ),
      );
      const data = JSON.parse(raw).data;
      check(data.event_type?.startsWith("call.") && id(data.id));
      providerId = data.payload.call_control_id;
      event = data.id;
    } else {
      check(
        type === "application/x-www-form-urlencoded" &&
          !/%(?![\da-f]{2})/i.test(raw),
      );
      const form = new URLSearchParams(raw),
        names = [...form.keys()].sort();
      check(
        names.length <= 128 &&
          new Set(names).size === names.length &&
          names.every((k) => /^[A-Za-z0-9_.-]+$/.test(k)),
      );
      const params = names.map((k) => k + form.get(k)).join("");
      const twilio = route === "twilio",
        nonce = h("x-plivo-signature-v3-nonce");
      if (!twilio) check(/^[a-zA-Z0-9_-]{1,128}$/.test(nonce));
      const signed = twilio
        ? webhookURL + params
        : webhookURL + "." + params + "." + nonce;
      const expected = createHmac(twilio ? "sha1" : "sha256", credential)
        .update(signed)
        .digest("base64");
      const got = h(twilio ? "x-twilio-signature" : "x-plivo-signature-v3");
      check(
        Buffer.byteLength(got) === expected.length &&
          timingSafeEqual(Buffer.from(expected), Buffer.from(got)),
      );
      if (twilio) check(form.get("AccountSid") === account);
      providerId = form.get(twilio ? "CallSid" : "RequestUUID") ?? "";
      event = twilio ? (form.get("SequenceNumber") ?? hash(params)) : nonce;
      check(id(event));
    }
    check(valid(route, providerId));
    return {
      tenant,
      account,
      route,
      providerId,
      key: hash([
        tenant,
        account,
        route,
        route === "twilio" ? providerId : "",
        event,
      ]),
      fingerprint: hash(raw),
    };
  };
}
export function micros(raw: unknown, negative = false) {
  check(
    typeof raw === "string" &&
      /^\d+(\.\d{1,6})?$/.test(negative ? raw.replace(/^-/, "") : raw),
  );
  const [integer, part = ""] = raw.replace(/^-/, "").split(".");
  const amount = Number(integer) * 1000000 + Number(part.padEnd(6, "0"));
  check(
    Number.isSafeInteger(amount) &&
      (!negative || amount === 0 || raw.startsWith("-")),
  );
  return amount;
}
function lookupSource(o: VerifiedOptions, send: Transport) {
  const {
    carrier: p,
    credential,
    account,
    tenant,
    statement,
    plivoMapping,
  } = o;
  check(
    typeof statement === "function" &&
      (p !== "plivo" || typeof plivoMapping === "function"),
  );
  async function get(r: CampaignReceipt, callId: string, live: boolean) {
    check(valid(p, r.providerId));
    if (p === "plivo") check(uuid(callId));
    const url =
      p === "twilio"
        ? "https://api.twilio.com/2010-04-01/Accounts/" +
          account +
          "/Calls/" +
          r.providerId +
          ".json"
        : p === "telnyx"
          ? "https://api.telnyx.com/v2/calls/" +
            encodeURIComponent(r.providerId)
          : "https://api.plivo.com/v1/Account/" +
            account +
            "/Call/" +
            callId +
            "/" +
            (live ? "?live=true" : "");
    const res = await send(url, {
      method: "GET",
      headers: {
        authorization:
          p === "telnyx"
            ? "Bearer " + credential
            : "Basic " +
              Buffer.from(account + ":" + credential).toString("base64"),
      },
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (res.status !== 200 || res.redirected) {
      void res.body?.cancel().catch(() => {});
      throw Error("No verified call");
    }
    const data = await json(res);
    if (p === "twilio")
      check(
        data.account_sid === account &&
          data.sid === r.providerId &&
          data.direction === "outbound-api",
      );
    if (p === "plivo") check(data.call_uuid === callId);
    if (p === "telnyx")
      check(
        data.data?.call_control_id === r.providerId &&
          data.data.call_leg_id === callId &&
          typeof data.data.is_alive === "boolean",
      );
    return data;
  }
  const source: Pick<Authority, "active" | "evidence"> = {
    async active(c, r) {
      const providerId = r.providerId;
      if (p === "telnyx") {
        // The control ID from the authenticated dial response is the hangup target.
        return { account, providerId, callId: providerId, state: "connected" };
      }
      if (p === "plivo") {
        const callId = await plivoMapping!(c, r);
        if (!callId)
          return { account, providerId, callId: providerId, state: "queued" };
        check(uuid(callId));
        await get(r, callId, true);
        return { account, providerId, callId, state: "connected" };
      }
      const d = await get(r, providerId, true);
      check(
        d.to === c.to &&
          d.from === c.from &&
          ["queued", "ringing", "in-progress"].includes(d.status),
      );
      return {
        account,
        providerId,
        callId: providerId,
        state: d.status === "in-progress" ? "connected" : "queued",
      };
    },
    async evidence(c, r) {
      const f = structuredClone(
        await statement(structuredClone(c), structuredClone(r)),
      );
      if (!f) return;
      check(
        f.tenant === tenant &&
          f.account === account &&
          f.route === p &&
          f.providerId === r.providerId &&
          f.requestDigest === r.requestDigest &&
          f.terms === c.terms &&
          f.from === c.from &&
          f.to === c.to &&
          f.currency === "USD" &&
          f.allCharges === true &&
          Number.isSafeInteger(f.carrierMicros) &&
          f.carrierMicros >= 0 &&
          f.actualMicros >= f.carrierMicros &&
          positive(f.verifiedAt) &&
          f.verifiedAt <= Date.now() &&
          Date.now() - f.verifiedAt <= 300000,
      );
      check(id(f.callId));
      if (p === "plivo")
        check(
          (await plivoMapping!(structuredClone(c), structuredClone(r))) ===
            f.callId,
        );
      const d = await get(r, f.callId, false);
      if (p === "twilio")
        check(
          f.callId === r.providerId &&
            d.to === c.to &&
            d.from === c.from &&
            d.status === f.status &&
            d.price_unit === "USD" &&
            micros(d.price, true) === f.carrierMicros &&
            String(f.seconds) === d.duration,
        );
      else if (p === "plivo") {
        check(
          d.call_direction === "outbound" &&
            d.from_number === c.from.slice(1) &&
            d.to_number === c.to.slice(1) &&
            id(d.hangup_cause_name) &&
            d.call_duration === f.seconds &&
            micros(d.total_amount) === f.carrierMicros,
        );
        check((f as VoiceCarrierStatement).hangupCause === d.hangup_cause_name);
      } else check(!d.data.is_alive && d.data.call_duration === f.seconds);
      return f;
    },
  };
  return source;
}
