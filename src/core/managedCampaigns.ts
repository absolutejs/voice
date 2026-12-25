import { createHash } from "node:crypto";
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
const running = new Map<string, AbortController>();
export function managedVoiceCampaigns<T>(host: CampaignHost<T>) {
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
  async function allow(tx: T, c: CampaignCall, digest: string) {
    const a = await host.permission(tx, structuredClone(c), digest);
    const now = Date.now();
    check(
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
    if (!host.gateway.terminate) throw Error("Termination unavailable");
    const pending = await run(
      "terminate",
      key,
      null,
      async ({ e, s, save }) => {
        if (
          !e?.stop ||
          e.stage !== "accepted" ||
          !e.receipt ||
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
      await host.gateway.terminate(pending.call, pending.receipt).catch(() => {
        throw Error("Termination unresolved");
      });
  }
  return {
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
        await allow(tx, c, digest);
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
          await allow(tx, e.call, e.digest);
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
            await allow(tx, call, digest);
            check(
              Date.now() - e.started! < 15000 &&
                Date.now() >= e.started! &&
                !controller.signal.aborted,
            );
            const outbound = structuredClone(call);
            grants.set(outbound, digest);
            reply = host.gateway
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
    async reconcile(key: string) {
      const prior = await run("lookup", key, null, async ({ e }) => {
        check(e);
        return e;
      });
      if (prior.stage !== "accepted" || !prior.receipt) return prior;
      if (prior.stop) await terminate(prior.call.tenant, key).catch(() => {});
      const f = structuredClone(
        await host.gateway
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
const valid = (p: Carrier, x: unknown): x is string =>
  typeof x === "string" &&
  (p === "twilio"
    ? /^CA[a-fA-F0-9]{32}$/.test(x)
    : p === "telnyx"
      ? /^v[0-9]:[A-Za-z0-9_+=/-]{8,200}$/.test(x)
      : uuid(x));
async function json(response: Response) {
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
  options: Authority &
    (
      | { synthetic: true; transport: Transport }
      | { synthetic?: false; transport?: never }
    ),
): CampaignGateway {
  const {
    carrier: p,
    account,
    credential,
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
              TimeLimit: String(maximumSeconds),
            }).toString()
          : JSON.stringify(
              p === "plivo"
                ? {
                    from,
                    to: c.to,
                    answer_url: instructions,
                    time_limit: maximumSeconds,
                  }
                : {
                    from,
                    to: c.to,
                    connection_id: instructions,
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
